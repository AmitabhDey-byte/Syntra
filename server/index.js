import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { agents, getConfig } from './config.js';
import { accountsFor, createChain } from './chain.js';
import { openStore } from './storage.js';
import { createMarket } from './market.js';
import { makePayments } from './payments.js';
import { createAccounts, normalizeEmail, openAppDatabase, validEmail } from './accounts.js';
import { createIdentityStore } from './identity.js';
import { HttpError, readJson } from './http.js';
import { createLimiter } from './limits.js';
import { createOAuth } from './oauth.js';
import { createProfiles, createSupport } from './people.js';
import { createAutomations, pipelines } from './automations.js';
import { createAgentRegistry } from './agent-registry.js';

const root = new URL('../public/', import.meta.url);
const workflows = new URL('../workflows/', import.meta.url);
const consoleRoute = /^\/(?:arena|mission-control|jobs(?:\/0x[a-f0-9]{64})?|agents(?:\/[a-z0-9_-]+)?|ledger(?:\/0x[a-f0-9]{64})?|integrations|rules|sign-in|recover|account(?:\/profile)?|people\/[a-z0-9_-]+|privacy|contact)\/?$/;
const privateMarketPage = /^\/(?:arena|mission-control|jobs(?:\/.*)?|agents(?:\/(?!register(?:\/|$))[a-z0-9_-]+)?|ledger(?:\/.*)?|integrations|account(?:\/profile)?)\/?$/;
const privateMarketApi = /^\/api\/(?:snapshot|economy|negotiations(?:\/.*)?|swarms(?:\/.*)?|agents(?:\/[a-z0-9_-]+)?|jobs(?:\/.*)?|ledger(?:\.csv)?|stream|receipts\/0x[a-f0-9]{64})$/;
const peopleRoute = /^\/people\/([a-z0-9_-]{3,32})\/?$/;
const assetPath = /^(?:assets\/)?[a-zA-Z0-9_-]+\.[a-z0-9]+$/;
const jobKey = /^0x[a-f0-9]{64}$/;
const types = new Map(Object.entries({
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  txt: 'text/plain; charset=utf-8', woff2: 'font/woff2', webp: 'image/webp', svg: 'image/svg+xml',
  wav: 'audio/wav',
}));
const headers = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; font-src 'self' data:; media-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'",
};

function json(response, status, body, extra = {}) {
  response.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  response.end(JSON.stringify(body));
}

function download(response, filename, mime, body) {
  response.writeHead(200, { ...headers, 'Content-Type': mime, 'Content-Disposition': `attachment; filename="${filename}"`, 'Cache-Control': 'no-store' });
  response.end(body);
}

function redirect(response, location, cookies) {
  response.writeHead(303,{...headers,Location:location,...(cookies?{'Set-Cookie':cookies}:{}),'Cache-Control':'no-store'});
  response.end();
}

function ledgerCsv(rows) {
  const cell = value => `"${String(value ?? '').replace(/^[=+@\-\t\r\n]/, match => `'${match}`).replaceAll('"', '""')}"`;
  return [['Time','Event','Agent','Job','Atomic amount','Block','Transaction'], ...rows.map(event => [
    event.time, event.type, event.actor, event.title, event.amount, event.block, event.tx,
  ])].map(row => row.map(cell).join(',')).join('\r\n');
}

export async function launch(config = getConfig()) {
  let chain;
  let market;
  let payments;
  let startupError;
  const fileCache = new Map();
  const store = openStore(config.local ? null : config.stateFile);
  const db = openAppDatabase(config.appDatabase);
  let profiles, accounts, limiter, oauth, support, automations, agentRegistry;
  try {
    const identity = await createIdentityStore(db,config.identityUrl);
    profiles = await createProfiles(db,identity,config);
    limiter = createLimiter(identity,config.redis);
    accounts = createAccounts(identity,limiter,config);
    const reservedWallets = Object.values(accountsFor(config.mnemonic)).map(account => account.address);
    agentRegistry = createAgentRegistry(identity,limiter,config,reservedWallets);
    oauth = createOAuth(identity,accounts,limiter,config);
    support = createSupport(identity,limiter);
    automations = createAutomations(db,config);
  } catch (error) {
    await profiles?.close();
    db.close();
    throw error;
  }
  const configuredEmail=normalizeEmail(config.supportEmail);
  const supportEmail=validEmail(configuredEmail)?configuredEmail:null;
  let origin;
  const streams = new Set();
  const server = createServer({ maxHeaderSize: 16384, headersTimeout: 10000, requestTimeout: 65000 }, async (request, response) => {
    if (config.secureCookie) response.setHeader('Strict-Transport-Security', 'max-age=31536000');
    const path = request.url?.split('?')[0] || '/';
    const query = new URLSearchParams(request.url?.split('?')[1]);
    if (!['GET', 'HEAD', 'POST'].includes(request.method)) return json(response, 405, { error: 'Method not allowed.' }, { Allow: 'GET, HEAD, POST' });
    try {
      const port = server.address().port;
      const loopbacks = [`http://localhost:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`];
      const requestHost = `http://${request.headers.host}`;
      const expected = config.siteOrigin || (config.local && loopbacks.includes(requestHost) ? requestHost : origin);
      const callback = /^\/api\/auth\/(google|github)\/callback$/.exec(path)?.[1];
      if (callback && request.method === 'GET') {
        try {
          const result = await oauth.complete(request,callback,expected,query);
          return redirect(response,result.location,result.cookies);
        } catch (error) {
          const detail = error instanceof HttpError ? error.message : 'Sign-in could not be completed. Try again.';
          return redirect(response,`/sign-in?providerError=${encodeURIComponent(detail)}`,[oauth.clear()]);
        }
      }
      if (['GET','HEAD'].includes(request.method) && privateMarketApi.test(path) && !await accounts.session(request)) {
        return json(response,401,{error:'Sign in to view the marketplace.'});
      }
      if (request.method === 'POST') {
        const accountOp = /^\/api\/account\/(register|login|logout|follow|recovery-key|recover|password|profile)$/.exec(path)?.[1];
        const agentOp = /^\/api\/agents\/(challenge|register)$/.exec(path)?.[1];
        const testId = /^\/api\/automations\/(ledger|spend|negotiation|swarm)\/test$/.exec(path)?.[1];
        const provider = /^\/api\/auth\/(google|github)\/start$/.exec(path)?.[1];
        const contact = path === '/api/contact';
        if (!accountOp && !agentOp && !testId && !provider && !contact) return json(response, 404, { error: 'Route not found.' });
        const body = await readJson(request, expected);
        if (agentOp === 'challenge') return json(response, 200, await agentRegistry.challenge(request,body,expected));
        if (agentOp === 'register') return json(response, 201, { agent: await agentRegistry.register(request,body) });
        if (provider) {
          const result = await oauth.start(request,provider,expected,body,body.link === true ? await accounts.session(request) : null);
          return json(response,200,{location:result.location},{'Set-Cookie':result.cookie});
        }
        if (contact) return json(response,201,{reference:await support.submit(request,body,await accounts.session(request))});
        if (accountOp === 'login' || accountOp === 'register') {
          const result = await accounts.authenticate(request, accountOp, body);
          return json(response, accountOp === 'register' ? 201 : 200, { user: result.user }, { 'Set-Cookie': result.cookie });
        }
        if (accountOp === 'logout') return json(response, 200, { user: null }, { 'Set-Cookie': await accounts.signOut(request) });
        if (accountOp === 'recover') {
          await accounts.recover(request, body);
          return json(response, 200, { recovered: true });
        }
        const user = await accounts.requireUser(request);
        if (accountOp === 'profile') return json(response,200,{profile:await profiles.update(user,body)});
        if (accountOp === 'password') {
          await accounts.changePassword(user, body.current, body.password);
          return json(response, 200, { user: null }, { 'Set-Cookie': await accounts.signOut(request) });
        }
        if (accountOp === 'recovery-key') return json(response, 201, { key: await accounts.issueRecovery(user, body.current) });
        if (testId) {
          await Promise.all([limiter.take(`n8n-test:${user.id}:${testId}`, 1, 10000),limiter.take('n8n-test:global', 12, 60000)]);
          return json(response, 202, { id: automations.test(testId, user) });
        }
        const { kind, item, enabled } = body;
        const validAgent = kind === 'agent' && typeof item === 'string' &&
          (agents.some(agent => agent.id === item) || await agentRegistry.profile(item));
        const valid = validAgent || kind === 'job' && typeof item === 'string' && jobKey.test(item);
        if (!valid || typeof enabled !== 'boolean' || (enabled && kind === 'job' && !market?.detail(item))) throw new HttpError(422, 'Unknown watchlist item.');
        return json(response, 200, { follows: await accounts.follow(user.id, kind, item, enabled) });
      }
      if (path === '/api/live') return json(response, 200, { status: 'up' });
      if (path === '/api/health') return json(response, !market || startupError ? 503 : 200, { status: startupError ? 'failed' : market ? 'ready' : 'starting' });
      if (path === '/api/account') {
        const user = await accounts.session(request);
        if (!user) return json(response,200,{user:null,follows:[],profile:null,connections:[],providers:oauth.options()});
        const [follows, profile, connections] = await Promise.all([accounts.following(user.id),profiles.own(user),accounts.connections(user.id)]);
        const {sessionKey,...display} = user;
        return json(response,200,{user:display,follows,profile,connections,providers:oauth.options()});
      }
      if (path === '/api/site') return json(response,200,{supportEmail});
      const person = /^\/api\/people\/([a-z0-9_-]{3,32})$/.exec(path)?.[1];
      if (person) {
        const profile = await profiles.visible(person,await accounts.session(request));
        return json(response,profile?200:404,profile || {error:'This profile is private or unavailable.'});
      }
      if (path === '/api/automations') return json(response, 200, automations.list(await accounts.requireUser(request)));
      const workflow = pipelines.find(item => path === `/workflows/${item.file}`);
      if (workflow) return download(response, workflow.file, 'application/json', await readFile(new URL(workflow.file, workflows)));
      if (path.startsWith('/api/')) {
        if (!market) return json(response, 503, { error: 'The chain is starting.' }, { 'Retry-After': '2' });
        if (path === '/api/snapshot') return json(response, 200, market.snapshot());
        if (path === '/api/economy') return json(response, 200, market.economy());
        if (path === '/api/negotiations') return json(response, 200, { items: market.negotiations() });
        if (path === '/api/swarms') return json(response, 200, { items: market.swarms() });
        const intelligence = /^\/api\/(negotiations|swarms)\/(0x[a-f0-9]{64})$/.exec(path);
        if (intelligence) {
          const item = intelligence[1] === 'swarms' ? market.swarm(intelligence[2]) : market.negotiation(intelligence[2]);
          return json(response, item ? 200 : 404, item || { error: 'Record not found.' });
        }
        if (path === '/api/agents') return json(response, 200, { demo: market.snapshot().agents, registered: await agentRegistry.list() });
        if (path === '/api/jobs') return json(response, 200, market.browseJobs(query));
        if (path === '/api/ledger') return json(response, 200, market.ledger(query));
        if (path === '/api/ledger.csv') return download(response, 'relay-ledger.csv', 'text/csv; charset=utf-8', ledgerCsv(market.ledger(query, true)));
        const agentId = /^\/api\/agents\/([a-z0-9_-]+)$/.exec(path)?.[1];
        if (agentId) {
          const profile = market.profile(agentId) || await agentRegistry.profile(agentId);
          return json(response, profile ? 200 : 404, profile || { error: 'Agent not found.' });
        }
        if (path === '/api/stream') {
          if (request.method === 'HEAD') return json(response, 200, {});
          if (streams.size >= 100) return json(response, 429, { error: 'Live stream is full. Poll the snapshot endpoint.' });
          response.writeHead(200, {
            ...headers, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
            'X-Accel-Buffering': 'no', Connection: 'keep-alive',
          });
          let blocked = false;
          let dirty = false;
          const push = () => {
            if (blocked) { dirty = true; return; }
            dirty = false;
            blocked = !response.write(`data: ${JSON.stringify(market.snapshot())}\n\n`);
          };
          response.on('drain', () => {
            blocked = false;
            if (dirty) push();
          });
          streams.add(response);
          market.updates.on('change', push);
          const heartbeat = setInterval(() => {
            if (!blocked) blocked = !response.write(': heartbeat\n\n');
          }, 15000);
          response.once('close', () => {
            market.updates.off('change', push);
            streams.delete(response);
            clearInterval(heartbeat);
          });
          push();
          return;
        }
        const jobMatch = /^\/api\/(jobs|data)\/(0x[a-f0-9]{64})$/.exec(path);
        if (jobMatch?.[1] === 'jobs') {
          const job = market.detail(jobMatch[2]);
          return json(response, job ? 200 : 404, job || { error: 'Job not found.' });
        }
        if (jobMatch?.[1] === 'data' && request.method === 'GET') {
          const result = await payments.serve(jobMatch[2], request.headers['payment-signature']);
          return json(response, result.status, result.body, result.headers);
        }
        const txMatch = /^\/api\/receipts\/(0x[a-f0-9]{64})$/.exec(path);
        if (txMatch) {
          const hash = txMatch[1];
          const state = store.state;
          const known = state.deployment.escrowTx === hash || state.events.some(event => event.tx === hash);
          if (!known) return json(response, 404, { error: 'Receipt not found.' });
          const receipt = await chain.receiptFor(hash);
          if (!receipt) return json(response, 404, { error: 'Receipt not found.' });
          return json(response, 200, {
            tx: receipt.transactionHash, block: Number(receipt.blockNumber), status: receipt.status,
            from: receipt.from, to: receipt.to, contract: receipt.contractAddress, gasUsed: receipt.gasUsed.toString(),
          });
        }
        return json(response, 404, { error: 'Route not found.' });
      }
      if (privateMarketPage.test(path) && !await accounts.session(request)) {
        const next = path + (request.url?.includes('?') ? `?${request.url.split('?').slice(1).join('?')}` : '');
        return redirect(response,`/sign-in?next=${encodeURIComponent(next)}`);
      }
      const recognized = consoleRoute.test(path);
      const notPage = !recognized && path !== '/' && !assetPath.test(path.slice(1));
      const asset = path === '/' ? 'index.html' : recognized || notPage ? 'console.html' : path.slice(1);
      let status = notPage ? 404 : 200;
      const personKey = peopleRoute.exec(path)?.[1];
      if (personKey && !await profiles.visible(personKey,await accounts.session(request))) status = 404;
      const type = types.get(asset.split('.').at(-1));
      if (!type) return json(response, 404, { error: 'File not found.' });
      let file = fileCache.get(asset);
      if (!file) {
        file = await readFile(new URL(asset, root));
        fileCache.set(asset, file);
      }
      const landingPolicy = { ...headers, 'Content-Security-Policy': headers['Content-Security-Policy']
        .replace("img-src 'self' data:", "img-src 'self' data: blob: https://d8j0ntlcm91z4.cloudfront.net")
        .replace("font-src 'self' data:", "font-src 'self' data: https://fonts.gstatic.com")
        .replace("style-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com")
        .replace("script-src 'self'", "script-src 'self' https://cdn.jsdelivr.net 'sha256-UK9O+rbB3KhDsGQrE55qyNAJCpV7WHc47zV2U5f4bE4='")
        .concat("; connect-src 'self' blob: https://d8j0ntlcm91z4.cloudfront.net") };
      const workspacePolicy = { ...headers, 'Content-Security-Policy': headers['Content-Security-Policy']
        .replace("font-src 'self' data:", "font-src 'self' data: https://db.onlinewebfonts.com")
        .replace("style-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline' https://db.onlinewebfonts.com")
        .replace("media-src 'self' data:", "media-src 'self' data: https://d8j0ntlcm91z4.cloudfront.net") };
      const lanternPolicy = { ...workspacePolicy, 'Content-Security-Policy': workspacePolicy['Content-Security-Policy']
        .replace("img-src 'self' data:", "img-src 'self' data: https://images.higgs.ai https://d8j0ntlcm91z4.cloudfront.net")
        .replace("font-src 'self' data: https://db.onlinewebfonts.com", "font-src 'self' data: https://db.onlinewebfonts.com https://fonts.gstatic.com")
        .replace("style-src 'self' 'unsafe-inline' https://db.onlinewebfonts.com", "style-src 'self' 'unsafe-inline' https://db.onlinewebfonts.com https://fonts.googleapis.com") };
      const marketplacePolicy = { ...workspacePolicy, 'Content-Security-Policy': workspacePolicy['Content-Security-Policy']
        .replace("media-src 'self' data:", "media-src 'self' data: https://d8j0ntlcm91z4.cloudfront.net") };
      const standalonePolicy = { ...headers, 'Content-Security-Policy': headers['Content-Security-Policy'].replace("script-src 'self'", "script-src 'self' 'unsafe-inline'") };
      const lanternPage = /^\/(?:agents|ledger)(?:\/|$)/.test(path);
      const policy = asset === 'index.html' ? landingPolicy
        : asset === 'hero-standalone.html' ? standalonePolicy
        : asset === 'console.html' && lanternPage ? lanternPolicy
        : asset === 'console.html' && ['/jobs','/jobs/'].includes(path) ? marketplacePolicy
        : asset === 'console.html' ? workspacePolicy : headers;
      response.writeHead(status, { ...policy, 'Content-Type': type, 'Content-Length': file.length,
        'Cache-Control': personKey ? 'private, no-store' : asset.startsWith('assets/') ? 'public, max-age=3600' : 'no-cache' });
      response.end(request.method === 'HEAD' ? undefined : file);
    } catch (error) {
      if (error instanceof HttpError) return json(response, error.status, { error: error.message });
      if (error.code === 'ENOENT') return json(response, 404, { error: 'File not found.' });
      if (!response.headersSent) json(response, 502, { error: 'The request could not be completed. Try again shortly.' });
      else response.end();
      console.error(`[http] ${error.shortMessage || error.message}`);
    }
  });

  try {
    server.listen(config.port, config.host);
    await once(server, 'listening');
  } catch (error) {
    await automations.stop();
    await profiles.close();
    db.close();
    throw error;
  }
  const host = ['0.0.0.0', '::'].includes(config.host) ? '127.0.0.1' : config.host;
  origin = `http://${host.includes(':') ? `[${host}]` : host}:${server.address().port}`;
  let stopping = false;
  const ready = (async () => {
    chain = await createChain(config, store);
    if (stopping) return null;
    payments = makePayments(chain, store, origin, key => store.state.jobs.find(job => job.key === key));
    market = createMarket(chain, store, payments);
    const capture = (event, job) => {
      try { automations.capture(event, job, config, store.state); }
      catch (error) { console.error(`[n8n queue] ${error.message}`); }
    };
    market.updates.on('confirmed', capture);
    const indexed = new Map(store.state.jobs.map(job => [job.key, job]));
    for (const event of store.state.events) capture(event, indexed.get(event.job));
    await market.start();
    if (stopping) market.stop();
    return market;
  })().catch(error => { startupError = error; throw error; });

  let closing;
  return { origin, ready, get chain() { return chain; }, close() { return closing ||= (async () => {
    stopping = true;
    market?.stop();
    await market?.drained();
    for (const stream of streams) stream.end();
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
    await ready.catch(() => {});
    await automations.stop();
    await profiles.close();
    db.close();
    chain?.close();
  })(); } };
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()) {
  let app;
  try {
    app = await launch();
    console.log(`Relay Market is listening at ${app.origin}`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close());
    await app.ready;
    console.log(`Autonomous market ready on ${app.chain.config.name}.`);
  } catch (error) {
    console.error(error.shortMessage || error.message);
    await app?.close();
    process.exitCode = 1;
  }
}
