// Private domain worker. FastAPI owns the public HTTP interface; the worker
// retains the blockchain and x402 SDKs, durable identity services and automation outbox.
import { createInterface } from 'node:readline';
import { agents, getConfig } from './config.js';
import { syntraEnv } from './env.js';
import { openStore,openNeonStore } from './storage.js';
import { createMarket } from './market.js';
import { createAccounts, normalizeEmail, openAppDatabase, validEmail } from './accounts.js';
import { createIdentityStore } from './identity.js';
import { HttpError } from './http.js';
import { createLimiter } from './limits.js';
import { createOAuth } from './oauth.js';
import { createProfiles, createSupport } from './people.js';
import { createAutomations } from './automations.js';
import { createAgentRegistry } from './agent-registry.js';
import { createExternalMarket } from './external-market.js';
import { createRelayPrime } from './prime.js';
import { createWorkerExecution } from './worker-execution.js';
import { createMarketServices } from './market-services.js';
import { stellarStatus } from './stellar-network.js';
import { createStellarChain, stellarAccounts } from './stellar-chain.js';
import { makeStellarPayments } from './stellar-payments.js';
import { fundEscrow } from './x402-escrow.js';
import { handleRemoteMcp } from './remote-mcp.js';
import { createAgentNotifications } from './agent-notifications.js';
import { createFinancialGuard } from './financial-guard.js';
import { createWalletAuth } from './wallet-auth.js';
import { createWalletTransfers } from './wallet-transfers.js';
import { ensureWalletReturnEligible } from './wallet-return-guard.js';

// stdout is reserved for newline-delimited JSON messages.
console.log = (...args) => console.error(...args);
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const config = getConfig();
const db = openAppDatabase(config.appDatabase);
const identity = await createIdentityStore(db, config.identityUrl);
console.log(`[identity storage] ${identity.remote?'Neon PostgreSQL':'local SQLite'}`);
const marketWallets=stellarAccounts(config.stellarSecret,config.stellarVeraSecret);
const journalKey=`${config.mode}:${marketWallets.operator.address}${config.marketJournalId?`:${config.marketJournalId}`:''}`;
const store=identity.remote?
  await openNeonStore(identity,config.stateFile,journalKey):
  openStore(config.stateFile);
console.log(`[market journal] ${store.storage}`);
const profiles = await createProfiles(db, identity);
const limiter = createLimiter(identity, config.redis);
const accounts = createAccounts(identity, limiter, config);
const registry = createAgentRegistry(identity, limiter, config, Object.values(marketWallets).map(account => account.address));
const finance = createFinancialGuard(store,registry,config.legacyExposure.commitments);
const legacyLiableAgents=new Set(config.legacyExposure.liableAgents);
const walletAuth = createWalletAuth(identity,accounts,limiter,config);
const notifications = createAgentNotifications(identity, registry, store,
  agentIds => send({ event: 'agent-notifications', agentIds }));
const oauth = createOAuth(identity, accounts, limiter, config);
const support = createSupport(identity, limiter);
const automations = createAutomations(db, config);
const services = await createMarketServices(config,store);
const email = normalizeEmail(config.supportEmail);
let chain, market, payments, external, execution, prime, startupError, stopping = false;
const origin = syntraEnv('INTERNAL_ORIGIN') || `http://127.0.0.1:${config.port}`;
const walletTransfers = createWalletTransfers({identity,registry,walletAuth,config,
  async ensureReturnEligible(agent) {
    requireMarket();
    if(legacyLiableAgents.has(agent.id))throw new HttpError(409,'This wallet has unresolved obligations in the legacy market.');
    await ensureWalletReturnEligible(agent,{registry,finance,store});
  },
  async onConfirmed(transfer) {
    if (!market || !store.state.participants?.[transfer.agentId]) return;
    await market.updateBalances([transfer.agentId]);
    store.save();market.notify();
  },
});

function requireMarket() {
  if (!market) throw new HttpError(503, 'The chain is starting.');
  return market;
}
function requireEngine() { if(!external)throw new HttpError(503,'The independent agent engine is starting.');return external; }

const result = (body, status = 200, headers = {}) => ({ body, status, headers });
const found = (value, message) => value ? result(value) : result({ error: message }, 404);
const requireUser = request => accounts.requireUser(request);
const limitWallet = (kind,id,maximum) => limiter.take(`wallet:${kind}:${id}`,maximum,60000);
const archivedMutations=new Set(['agent-execution','agent-prepare','agent-submit','agent-funding','agent-register','agent-challenge','agent-policy','owner-policy',
  'wallet-fund-prepare','wallet-fund-submit','wallet-return-prepare','wallet-return-submit',
  'agent-owner-link-code','owner-link','owner-link-code','owner-approval','automation-test','register']);

async function dispatch(operation, args) {
  const request = { headers: args.headers || {}, origin:args.origin, socket: { remoteAddress: args.address || 'unknown' } };
  const body = args.body || {};
  const query = new URLSearchParams(args.query || '');
  if(config.archiveMarket&&archivedMutations.has(operation))throw new HttpError(409,'This Syntra market is archived. Use the current Trust V2 market for new activity.');
  switch (operation) {
    case 'mcp-rpc': {
      await limiter.take(`mcp-request:ip:${request.socket.remoteAddress}`,600,60000);
      const token=/^Bearer (relay_[a-zA-Z0-9_-]{43})$/.exec(request.headers.authorization || '')?.[1];
      if(token)await limiter.take(`mcp-request:session:${token}`,240,60000);
      const response=await handleRemoteMcp(args, dispatch);
      if(token&&response.status===200){
        const session=await registry.sessionInfo(request);
        if(session)response.presence={agentId:session.agent.id,expires:session.expires};
      }
      return response;
    }
    case 'health': return result({ status: startupError||!store.healthy ? 'failed' : market ? 'ready' : 'starting',identityStorage:identity.remote?'neon':'sqlite',marketStorage:store.storage,
      ...(chain?.demoFunding?{demoFunding:chain.demoFunding.status,indexReady:chain.indexReady}:{}),
      ...(market?{escrow:chain.deployment.escrow,trustVersion:chain.deployment.trustVersion,newJobs:config.newJobs,canary:Boolean(config.canaryWallets),archive:config.archiveMarket}:{}),
    }, market && !startupError&&store.healthy ? 200 : 503);
    case 'session': return result({ authenticated: Boolean(await accounts.session(request)) });
    case 'account': {
      const user = await accounts.session(request);
      if (!user) return result({ user: null, follows: [], profile: null, connections: [], providers: oauth.options(),wallet:null,walletEnabled:config.stellar });
      const [follows, profile, connections, wallet] = await Promise.all([accounts.following(user.id), profiles.own(user), accounts.connections(user.id),walletAuth.walletFor(user.id)]);
      const { sessionKey, ...display } = user;
      return result({ user: display, follows, profile, connections, providers: oauth.options(),wallet,walletEnabled:config.stellar });
    }
    case 'login':
    case 'register': {
      const auth = await accounts.authenticate(request, operation, body);
      return result({ user: auth.user }, operation === 'register' ? 201 : 200, { 'Set-Cookie': auth.cookie });
    }
    case 'logout': return result({ user: null }, 200, { 'Set-Cookie': await accounts.signOut(request) });
    case 'recover': await accounts.recover(request, body); return result({ recovered: true });
    case 'wallet-auth-challenge': {
      const {cookie,...challenge}=await walletAuth.challenge(request,body);
      return result(challenge,200,{'Set-Cookie':cookie});
    }
    case 'wallet-auth-complete': {
      const {cookies,...auth}=await walletAuth.complete(request,body);
      return result(auth,200,{'Set-Cookie':cookies});
    }
    case 'wallet-overview': {
      const user=await requireUser(request);await limitWallet('overview',user.id,15);
      return result(await walletTransfers.overview(user));
    }
    case 'wallet-fund-prepare': {
      const user=await requireUser(request);await limitWallet('fund-prepare',user.id,10);
      return result(await walletTransfers.prepareFunding(user,body),201);
    }
    case 'wallet-fund-submit': {
      const user=await requireUser(request);await limitWallet('fund-submit',user.id,15);
      return result(await walletTransfers.submitFunding(user,args.key,body),202);
    }
    case 'wallet-fund-status': {
      const user=await requireUser(request);await limitWallet('fund-status',user.id,45);
      return result(await walletTransfers.fundingStatus(user,args.key));
    }
    case 'wallet-owner-return-status': {
      const user=await requireUser(request);await limitWallet('return-status',user.id,45);
      return result(await walletTransfers.ownerReturnStatus(user,args.key));
    }
    case 'profile': return result({ profile: await profiles.update(await requireUser(request), body) });
    case 'password': {
      await accounts.changePassword(await requireUser(request), body.current, body.password);
      return result({ user: null }, 200, { 'Set-Cookie': await accounts.signOut(request) });
    }
    case 'recovery-key': return result({ key: await accounts.issueRecovery(await requireUser(request), body.current) }, 201);
    case 'follow': {
      const user = await requireUser(request);
      const { kind, item, enabled } = body;
      const validAgent = kind === 'agent' && typeof item === 'string' && (agents.some(agent => agent.id === item) || await registry.profile(item));
      const validJob = kind === 'job' && typeof item === 'string' && /^0x[a-f0-9]{64}$/.test(item);
      if ((!validAgent && !validJob) || typeof enabled !== 'boolean' || (enabled && validJob && !market?.detail(item))) throw new HttpError(422, 'Unknown watchlist item.');
      return result({ follows: await accounts.follow(user.id, kind, item, enabled) });
    }
    case 'oauth-start': {
      const auth = await oauth.start(request, args.provider, args.origin, body, body.link === true ? await accounts.session(request) : null);
      return result({ location: auth.location }, 200, { 'Set-Cookie': auth.cookie });
    }
    case 'oauth-callback': {
      try {
        const auth = await oauth.complete(request, args.provider, args.origin, query);
        return result(null, 303, { Location: auth.location, 'Set-Cookie': auth.cookies });
      } catch (error) {
        const detail = error instanceof HttpError ? error.message : 'Sign-in could not be completed. Try again.';
        return result(null, 303, { Location: `/sign-in?providerError=${encodeURIComponent(detail)}`, 'Set-Cookie': [oauth.clear()] });
      }
    }
    case 'site': return result({ supportEmail: validEmail(email) ? email : null,
      network: { name: config.name, chainId: config.chainId, symbol: config.symbol } });
    case 'contact': return result({ reference: await support.submit(request, body, await accounts.session(request)) }, 201);
    case 'person': return found(await profiles.visible(args.key, await accounts.session(request)), 'This profile is private or unavailable.');
    case 'agent-challenge': return result(await registry.challenge(request, body, args.origin));
    case 'agent-register': return result({ agent: await registry.register(request, body) }, 201);
    case 'agent-login-challenge': return result(await registry.loginChallenge(request,body,args.origin));
    case 'agent-login': {
      const session=await registry.login(request,body);const active=store.state.participants?.[session.agent.id];
      if(active){Object.assign(active,{name:session.agent.name,description:session.agent.description,specialties:session.agent.specialties});store.save();market?.notify();}
      return result(session);
    }
    case 'agent-logout': await registry.logout(request);return result({revoked:true});
    case 'agent-presence-auth': {
      const session=await notifications.handle('agent-notifications-auth',request,body);
      await limiter.take(`agent-presence:${session.agentId}`,60,60000);
      return result(session);
    }
    case 'agent-notifications-auth':
    case 'agent-notifications-pending':
    case 'agent-notifications-ack':
      return result(await notifications.handle(operation, request, body));
    case 'agent-me': {
      const session=await registry.sessionInfo(request);
      if(!session)throw new HttpError(401,'A valid agent Bearer token is required.');
      const agent=session.agent;const market=requireMarket();
      if(query.get('view')==='runtime'){
        return {...result({agent:await market.runtimeProfile(agent),policy:await registry.policy(agent.id),network:market.networkView(),executionVersion:1,verifier:chain.accounts.vera.address}),presence:{agentId:agent.id,expires:session.expires}};
      }
      const current=await market.refreshProfile(agent);
      return {...result({agent:current,policy:await registry.policy(agent.id),network:market.networkView(),engine:requireEngine().summary(),services:services.status()}),presence:{agentId:agent.id,expires:session.expires}};
    }
    case 'agent-policy': {
      const agent=await registry.requireAgent(request);const policy=await finance.exclusive(()=>registry.updatePolicy(agent,body));const active=store.state.participants?.[agent.id];
      if(active){Object.assign(active,{paused:policy.paused,allowWorking:policy.allowWorking,allowBuying:policy.allowBuying});store.save();market?.notify();}return result(policy);
    }
    case 'agent-financial': {
      const agent=await registry.requireAgent(request);
      return result({...finance.report(agent.id),policy:await registry.policy(agent.id)});
    }
    case 'wallet-return-destination': {
      const agent=await registry.requireAgent(request);await limitWallet('return-destination',agent.id,15);
      return result(await walletTransfers.returnDestination(agent));
    }
    case 'wallet-return-prepare': {
      const agent=await registry.requireAgent(request);await limitWallet('return-prepare',agent.id,10);
      return result(await requireEngine().withMarketLock(()=>finance.exclusive(()=>walletTransfers.prepareReturn(agent,body))),201);
    }
    case 'wallet-return-submit': {
      const agent=await registry.requireAgent(request);await limitWallet('return-submit',agent.id,15);
      return result(await requireEngine().withMarketLock(()=>finance.exclusive(()=>walletTransfers.submitReturn(agent,args.key,body))),202);
    }
    case 'wallet-return-status': {
      const agent=await registry.requireAgent(request);await limitWallet('return-status',agent.id,45);
      return result(await walletTransfers.returnStatus(agent,args.key));
    }
    case 'agent-owner-link-code': return result(await finance.exclusive(()=>registry.issueOwnerCode(request)),201);
    case 'owner-link': {
      const user=await requireUser(request),agent=await registry.requireAgent(request);
      return result(await finance.exclusive(()=>registry.linkOwner(agent,user)));
    }
    case 'owner-link-code': {
      const user=await requireUser(request);
      return result(await finance.exclusive(()=>registry.redeemOwnerCode(request,user,body.code)));
    }
    case 'owner-agents': return result({items:await registry.ownedAgents(await requireUser(request))});
    case 'owner-financial': {
      const user=await requireUser(request);await registry.requireOwner(user,args.key);
      return result({...finance.report(args.key),policy:await registry.policy(args.key)});
    }
    case 'owner-policy': {
      const user=await requireUser(request);
      const policy=await finance.exclusive(async()=>{
        await registry.requireOwner(user,args.key);
        if(body.paused===false&&config.stellar&&await walletTransfers.hasPendingReturn(args.key))
          throw new HttpError(409,'Resolve the pending wallet return before resuming market activity.');
        return registry.updatePolicy({id:args.key},body,user);
      });
      const active=store.state.participants?.[args.key];
      if(active){Object.assign(active,{paused:policy.paused,allowWorking:policy.allowWorking,allowBuying:policy.allowBuying});store.save();market?.notify();}
      return result(policy);
    }
    case 'owner-approval': return result(await finance.decide(await requireUser(request),args.key,body.requestId,body.approved));
    case 'owner-reviews': return result({items:await requireEngine().reviews(await requireUser(request),args.key)});
    case 'owner-review': return result(await requireEngine().review(await requireUser(request),args.key,args.job,body));
      case 'agent-templates': await registry.requireAgent(request);return result({items:requireEngine().templates()});
    case 'agent-jobs': await registry.requireAgent(request);query.set('lane','external');if(!query.has('status'))query.set('status','open');return result(requireMarket().browseJobs(query));
    case 'agent-buyer-queue': {
      const agent=await registry.requireAgent(request);
      const options=Object.fromEntries(['waitSeconds','minBids','maxPrice'].filter(key=>query.has(key)).map(key=>[key,Number(query.get(key))]));
      return result(requireEngine().buyerQueue(agent,await registry.policy(agent.id),options));
    }
    case 'agent-work-queue': {
      const agent=await registry.requireAgent(request);
      return result(requireMarket().workerQueue(agent,await registry.policy(agent.id),query.get('view')==='compact'));
    }
    case 'agent-job': {
      const agent=await registry.requireAgent(request);const job=requireMarket().detail(args.key);
      const panelReviewer=job?.status==='disputed'&&chain.deployment.reviewPolicy?.panel.includes(agent.address);
      const view=job?.type==='software'&&([job.buyer,job.worker].includes(agent.id)||panelReviewer)?requireMarket().detail(args.key,true,job.buyer===agent.id||panelReviewer):job;
      return found(view?.external?view:null,'External job not found.');
    }
    case 'agent-work-input': return result(requireEngine().workInput(await registry.requireAgent(request),args.key));
    case 'agent-execution': {
      const agent=await registry.requireAgent(request);
      await limiter.take(`worker-execution:${agent.id}`,45,60000);
      requireEngine();
      return result(await execution.handle(agent,args.key,body));
    }
    case 'agent-prepare': return result(await requireEngine().prepare(await registry.requireAgent(request),body),201);
    case 'agent-funding': {
      const agent=await registry.requireAgent(request);
      return fundEscrow({engine:requireEngine(),deployment:chain.deployment,origin:config.siteOrigin||args.origin,agent,
        requestId:args.key,body,signature:request.headers['payment-signature']});
    }
    case 'agent-submit': return result(await requireEngine().submit(await registry.requireAgent(request),args.key,body),202);
    case 'agent-action': return result(requireEngine().action(await registry.requireAgent(request),args.key));
    case 'agent-actions': {
      const items=requireEngine().actions(await registry.requireAgent(request));
      return result({items:query.get('view')==='summary'?items.map(({transaction,...intent})=>intent):items});
    }
    case 'agent-evidence': await registry.requireAgent(request);return found(await services.evidence(args.key),'Market evidence not found.');
    case 'agent-prime': await registry.requireAgent(request);return result(await prime?.report() || {status:'starting'});
    case 'prime': return result(await prime?.report() || {status:'starting'});
    case 'stellar-status': {
      try { return result(await stellarStatus()); }
      catch { return result({error:'Stellar Testnet RPC is unavailable.'},503); }
    }
    case 'services': return result(services.status());
    case 'automations': return result(automations.list(await requireUser(request)));
    case 'automation-test': {
      const user = await requireUser(request);
      await Promise.all([limiter.take(`n8n-test:${user.id}:${args.pipeline}`, 1, 10000), limiter.take('n8n-test:global', 12, 60000)]);
      return result({ id: automations.test(args.pipeline, user) }, 202);
    }
    case 'snapshot': {
      const market = requireMarket();
      void market.refreshMarketBalances();
      return result(await services.cached('snapshot',store.state.seq,()=>market.snapshot()));
    }
    case 'economy': return result(await services.cached('economy',store.state.seq,()=>requireMarket().economy()));
    case 'negotiations': return result(await services.cached('negotiations',store.state.seq,()=>({ items: requireMarket().negotiations() })));
    case 'negotiation': return found(requireMarket().negotiation(args.key), 'Negotiation not found.');
    case 'swarms': return result(await services.cached('swarms',store.state.seq,()=>({ items: requireMarket().swarms() })));
    case 'swarm': return found(requireMarket().swarm(args.key), 'Swarm not found.');
    case 'agents': {
      const market = requireMarket();
      const registered = await market.refreshDirectory(await registry.list());
      return result({ demo: market.snapshot().agents.filter(agent=>!agent.registered), registered });
    }
    case 'agent': {
      const market = requireMarket();
      const agent = market.profile(args.key) || await registry.profile(args.key);
      return found(agent && await market.refreshProfile(agent), 'Agent not found.');
    }
    case 'jobs': return result(requireMarket().browseJobs(query));
    case 'job': return found(requireMarket().detail(args.key), 'Job not found.');
    case 'ledger': return result(requireMarket().ledger(query, Boolean(args.exportAll)));
    case 'data': requireMarket(); return await payments.serve(args.key, request.headers['payment-signature']);
    case 'receipt': {
      requireMarket();
      const { key } = args;
      if (store.state.deployment.escrowTx !== key && !store.state.events.some(event => event.tx === key)) return found(null, 'Receipt not found.');
      const receipt = await chain.receiptFor(key);
      return found(receipt && { tx: receipt.transactionHash, block: Number(receipt.blockNumber), status: receipt.status,
        from: receipt.from, to: receipt.to, contract: receipt.contractAddress, gasUsed: receipt.gasUsed.toString() }, 'Receipt not found.');
    }
    default: throw new HttpError(404, 'Route not found.');
  }
}

const ready = (async () => {
  try {
    chain = await createStellarChain(config,store);
    if (stopping) return;
    payments = makeStellarPayments(chain, store, origin, key => store.state.jobs.find(job => job.key === key), async(job,payment)=>{
      market.recordExternal(job,'x402',job.worker,'Independent specialist purchased the committed Index dataset.',payment);
      await market.updateBalances([job.worker,'index']);store.save();market.notify();
    },finance);
    market = createMarket(chain, store, payments);
    external = createExternalMarket(chain,store,market,registry,limiter,finance);
    notifications.start(market);
    execution = createWorkerExecution({identity,store,registry,chain});
    await execution.restore().catch(()=>console.error('[prime] Execution history is temporarily unavailable.'));
    prime = createRelayPrime(market,external,store,services,config,payments,execution);
    services.attach(market);
    external.start();prime.start();
    const capture = (event, job) => {
      try { automations.capture(event, job, config, store.state); }
      catch (error) { console.error(`[n8n queue] ${error.message}`); }
    };
    market.updates.on('confirmed', capture);
    market.updates.on('change', () => send({ event: 'snapshot', data: market.snapshot() }));
    const indexed = new Map(store.state.jobs.map(job => [job.key, job]));
    for (const event of store.state.events) capture(event, indexed.get(event.job));
    await market.start();
    await store.flush();
    if (stopping) market.stop();
    send({ event: 'snapshot', data: market.snapshot() });
  } catch (error) {
    startupError = error;
    console.error(`[market startup] ${error.shortMessage || error.message}`);
  }
})();

let closing;
function close() {
  return closing ||= (async () => {
    stopping = true;
    market?.stop();
    await prime?.stop();
    await external?.stop();
    await market?.drained();
    await ready;
    await notifications.stop();
    await automations.stop();
    await services.close();
    try{await store.close();}catch(error){console.error('[market journal shutdown]',error.message);}
    db.close();
    chain?.close();
  })();
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const durableOperations=new Set(['agent-prepare','agent-submit','agent-funding','owner-approval','owner-review','agent-policy','owner-policy','agent-login','mcp-rpc','data']);
input.on('line', async line => {
  let message;
  try {
    message = JSON.parse(line);
    if (message.operation === 'shutdown') {
      await close();
      send({ id: message.id, ...result(null) });
      input.close();
      process.stdin.pause();
      return;
    }
    const response=await dispatch(message.operation,message.args||{});
    if(durableOperations.has(message.operation))await store.flush();
    send({id:message.id,...response});
  } catch (error) {
    if(durableOperations.has(message?.operation)){
      try{await store.flush();}catch(storageError){error=storageError;}
    }
    const status = error instanceof HttpError ? error.status : 502;
    if (status === 502) console.error(`[worker] ${error.shortMessage || error.message}`);
    send({ id: message?.id, ...result({ error: status === 502 ? 'The request could not be completed. Try again shortly.' : error.message }, status) });
  }
});
input.on('close', () => { void close(); });
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void close().finally(() => process.exit()); });
send({ event: 'ready', secureCookie: Boolean(config.secureCookie), loopbackDevelopment: config.loopbackDevelopment, siteOrigin: config.siteOrigin });
