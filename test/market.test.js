import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { getConfig } from '../server/config.js';
import { launch } from '../server/index.js';
import { digest } from '../server/work.js';

let app;
let market;

before(async () => {
  app = await launch(getConfig({ PORT: '0', RELAY_JOB_LIMIT: '4', RELAY_WARMUP: '0', RELAY_AUTORUN: '0', RELAY_APP_DB: ':memory:',
    RELAY_GOOGLE_CLIENT_ID:'relay-test-oauth-client',RELAY_GOOGLE_CLIENT_SECRET:'relay-test-oauth-secret' }));
  market = await app.ready;
});

test('spectator IDs persist, profile publishing is opt-in, and contact returns a support reference', async () => {
  const post = (path, body, cookie) => fetch(`${app.origin}${path}`,{method:'POST',headers:{'Content-Type':'application/json',
    origin:app.origin,...(cookie?{cookie}:{})},body:JSON.stringify(body)});
  const registration=await post('/api/account/register',{name:'New Spectator',email:'profile@relay.test',password:'local-profile-spectator-password'});
  const {user}=await registration.json();
  const cookie=registration.headers.get('set-cookie').split(';')[0];
  assert.match(user.id,/^[a-f0-9]{32}$/);
  const before=await fetch(`${app.origin}/people/${user.id}`);
  assert.equal(before.status,404);
  const myProfile=await fetch(`${app.origin}/api/people/${user.id}`,{headers:{cookie}});
  assert.equal((await myProfile.json()).visible,false);

  const profile={name:'Spectator Meridian',handle:'meridian',bio:'Watching price negotiations.',visible:true};
  const update=await post('/api/account/profile',profile,cookie);
  assert.equal(update.status,200);
  const shared=await (await fetch(`${app.origin}/api/people/meridian`)).json();
  assert.equal(shared.id,user.id);
  assert.equal(shared.name,profile.name);
  assert.equal(shared.bio,profile.bio);
  assert.deepEqual(Object.keys(shared).sort(),['bio','handle','id','joined','name','visible']);
  const followup=await post('/api/contact',{email:'contact@relay.test',subject:'A receipt question',message:'I would like help understanding the proof field.'});
  assert.equal(followup.status,201);
  assert.match((await followup.json()).reference,/^[a-f0-9]{18}$/);
  assert.equal((await fetch(`${app.origin}/missing-local-page`)).status,404);
  await post('/api/account/profile',{...profile,visible:false},cookie);
  assert.equal((await fetch(`${app.origin}/api/people/meridian`)).status,404);
});

test('configured OAuth starts with PKCE and consumes a matching browser attempt once', async () => {
  const actualFetch = globalThis.fetch;
  const plain = (path,options) => actualFetch(`${app.origin}${path}`,options);
  let challenge;
  const calls=[];
  const stub=mock.method(globalThis,'fetch',async (url,options)=>{
    if (url==='https://oauth2.googleapis.com/token') {
      calls.push('token');
      const verifier=options.body.get('code_verifier');
      assert.equal(createHash('sha256').update(verifier).digest('base64url'),challenge);
      assert.equal(options.body.get('redirect_uri'),`${app.origin}/api/auth/google/callback`);
      return Response.json({access_token:'provider-test-token'});
    }
    if (url==='https://openidconnect.googleapis.com/v1/userinfo') {
      calls.push('userinfo');
      assert.equal(options.headers.authorization,'Bearer provider-test-token');
      return Response.json({sub:'test-subject-77',email:'oauth-user@relay.test',email_verified:true,name:'Provider Spectator'});
    }
    return actualFetch(url,options);
  });
  try {
    const start=await plain('/api/auth/google/start',{method:'POST',headers:{origin:app.origin,'Content-Type':'application/json'},
      body:JSON.stringify({next:'https://outside.example/unsafe'})});
    const pendingCookie=start.headers.get('set-cookie');
    assert.match(pendingCookie,/HttpOnly; SameSite=Lax; Max-Age=600/);
    const target=new URL((await start.json()).location);
    assert.equal(target.origin,'https://accounts.google.com');
    challenge=target.searchParams.get('code_challenge');
    assert.equal(target.searchParams.get('code_challenge_method'),'S256');
    const callback=`/api/auth/google/callback?state=${target.searchParams.get('state')}&code=mock-code`;
    const invalid=await plain(callback,{redirect:'manual'});
    assert.match(invalid.headers.get('location'),/^\/sign-in\?providerError=/);
    assert.equal(calls.length,0);
    const options={redirect:'manual',headers:{cookie:pendingCookie.split(';')[0]}};
    const login=await plain(callback,options);
    assert.equal(login.status,303);
    assert.equal(login.headers.get('location'),'/account');
    const session=login.headers.getSetCookie().find(cookie=>cookie.startsWith('relay_session=')).split(';')[0];
    const signedIn=await (await plain('/api/account',{headers:{cookie:session}})).json();
    assert.equal(signedIn.user.email,'oauth-user@relay.test');
    assert.equal(signedIn.user.passwordEnabled,false);
    assert.equal(signedIn.connections[0].provider,'google');
    const reused=await plain(callback,options);
    assert.match(reused.headers.get('location'),/^\/sign-in\?providerError=/);
    assert.deepEqual(calls,['token','userinfo']);
  } finally { stub.mock.restore(); }
});

after(async () => { await app?.close(); });

test('competing specialists settle four jobs and buy a dataset with x402', async () => {
  assert.equal((await fetch(`${app.origin}/api/stream`)).status, 401);
  const account = await fetch(`${app.origin}/api/account/register`, {
    method:'POST', headers:{origin:app.origin,'content-type':'application/json'},
    body:JSON.stringify({name:'Market Observer', email:'observer@relay.test', password:'observer-test-only-password'}),
  });
  assert.equal(account.status,201);
  const headers = {cookie:account.headers.get('set-cookie').split(';')[0]};
  const stream = await fetch(`${app.origin}/api/stream`, { headers });
  assert.match(stream.headers.get('content-type'), /text\/event-stream/);
  const reader = stream.body.getReader();
  const initial = new TextDecoder().decode((await reader.read()).value);
  assert.match(initial, /"settled":0/);

  await market.step();
  await market.step();
  const update = new TextDecoder().decode((await reader.read()).value);
  assert.match(update, /"type":"posted"/);
  await reader.cancel();

  const premium = market.snapshot().jobs.find(job => job.type === 'anomaly');
  const quote = await fetch(`${app.origin}/api/data/${premium.key}`);
  assert.equal(quote.status, 402);
  const required = decodePaymentRequiredHeader(quote.headers.get('payment-required'));
  assert.equal(required.x402Version, 2);
  assert.equal(required.accepts[0].amount, '450000');
  assert.deepEqual(await quote.json(), { error: 'Payment required.' });

  for (let step = 0; step < 70 && market.snapshot().stats.settled < 4; step++) await market.step();
  const { stats, jobs, agents, events } = market.snapshot();
  assert.equal(stats.settled, 4);
  assert.equal(stats.payments, 1);
  assert.ok(stats.bids >= 12);
  assert.ok(events.some(event => event.type === 'counter'));
  assert.equal(new Set(agents.map(agent => agent.address)).size, agents.length);

  const job = market.detail(premium.key);
  assert.equal(job.proof, digest(job.output));
  const onChain = await app.chain.job(job.key);
  assert.equal(onChain.proof, job.proof);
  assert.equal(onChain.price, job.price);
  assert.equal(onChain.status, 4);
  const payment = await (await fetch(`${app.origin}/api/receipts/${job.payment.tx}`, { headers })).json();
  const settlement = await (await fetch(`${app.origin}/api/receipts/${job.transactions.settle}`, { headers })).json();
  assert.equal(payment.status, 'success');
  assert.equal(settlement.status, 'success');
  assert.equal(settlement.from.toLowerCase(), app.chain.accounts.vera.address.toLowerCase());
  assert.equal(jobs.reduce((sum, item) => sum + item.price, 0), stats.volume);
  assert.equal(agents.find(agent => agent.id === 'index').balance, 48_450_000);
  await assert.rejects(app.chain.escrow('test:resettle', 'vera', 'settle', [job.key, job.proof]));
  await assert.rejects(app.chain.escrow('test:late-bid','flint','bid',[job.key,1_000n]));

  const full = await fetch(`${app.origin}/api/stream`, { headers, signal: AbortSignal.timeout(5000) });
  const fullReader = full.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  async function nextSnapshot() {
    while (!buffer.includes('\n\n')) {
      const chunk = await fullReader.read();
      assert.equal(chunk.done, false, 'The stream stays open after a large snapshot.');
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    const end = buffer.indexOf('\n\n');
    const snapshot = JSON.parse(buffer.slice(6, end));
    buffer = buffer.slice(end + 2);
    return snapshot;
  }
  assert.equal((await nextSnapshot()).stats.settled, 4);
  await market.step();
  assert.equal((await nextSnapshot()).stats.settled, 4);
  await fullReader.cancel();
});

test('escrow blocks unauthorized actions and returns expired funds once', async () => {
  const chain = app.chain;
  const key = `0x${randomBytes(32).toString('hex')}`;
  const initial = await chain.balance('atlas');
  const budget = 5_000_000n;
  const tip = await chain.publicClient.getBlock();
  await chain.token('test:approve', 'atlas', 'approve', [chain.deployment.escrow, budget]);
  await assert.rejects(chain.escrow('test:outside-post', 'operator', 'post', [key, digest({ sample: true }), budget, tip.timestamp + 700n]));
  await chain.escrow('test:post', 'atlas', 'post', [key, digest({ sample: true }), budget, tip.timestamp + 700n]);
  await assert.rejects(chain.escrow('test:outside-bid', 'operator', 'bid', [key, 2_000_000n]));
  await assert.rejects(chain.escrow('test:buyer-bid', 'atlas', 'bid', [key, 2_000_000n]));
  await chain.escrow('test:worker-bid', 'flint', 'bid', [key, 2_000_000n]);
  await assert.rejects(chain.escrow('test:raised-bid', 'flint', 'bid', [key, 3_000_000n]));
  await assert.rejects(chain.escrow('test:early-refund', 'vera', 'refundExpired', [key]));
  await assert.rejects(chain.escrow('test:unauthorized-assign', 'lyra', 'assign', [key, chain.accounts.flint.address, 2_000_000n]));
  await chain.escrow('test:assign', 'atlas', 'assign', [key, chain.accounts.flint.address, 2_000_000n]);
  assert.equal(await chain.balance('atlas'), initial - 2_000_000);
  await assert.rejects(chain.escrow('test:unauthorized-submit', 'lyra', 'submit', [key, digest({ result: true })]));
  await chain.escrow('test:submit', 'flint', 'submit', [key, digest({ result: true })]);
  await assert.rejects(chain.escrow('test:unauthorized-settle', 'atlas', 'settle', [key, digest({ result: true })]));
  await assert.rejects(chain.escrow('test:wrong-proof', 'vera', 'settle', [key, digest({ result: false })]));
  await chain.publicClient.request({ method: 'evm_increaseTime', params: [701] });
  await chain.publicClient.request({ method: 'evm_mine' });
  await chain.escrow('test:refund', 'vera', 'refundExpired', [key]);
  assert.equal(await chain.balance('atlas'), initial);
  assert.equal((await chain.job(key)).status, 5);
  await assert.rejects(chain.escrow('test:double-refund', 'vera', 'refundExpired', [key]));
});

test('spectators can register, sign in, follow market records, and sign out', async () => {
  const body = { name: 'Market Judge', email: 'judge@relay.test', password: 'relay-local-test-password' };
  const post = (path, data, session, origin = app.origin) => fetch(`${app.origin}${path}`, {
    method: 'POST', headers: {
      origin, 'content-type': 'application/json', ...(session ? { cookie: session } : {}),
    }, body: JSON.stringify(data),
  });
  const crossSite = await post('/api/account/register', body, null, 'https://other.example');
  assert.equal(crossSite.status, 403);
  const registration = await post('/api/account/register', body);
  assert.equal(registration.status, 201);
  const registrationData = await registration.json();
  assert.equal(registrationData.user.name, body.name);
  assert.equal(Object.hasOwn(registrationData.user, 'password'), false);
  const cookie = registration.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const session = cookie.split(';')[0];

  const unauthenticated = await post('/api/account/follow', { kind: 'agent', item: 'vera', enabled: true });
  assert.equal(unauthenticated.status, 401);
  const agent = await post('/api/account/follow', { kind: 'agent', item: 'vera', enabled: true }, session);
  assert.equal(agent.status, 200);
  const job = market.snapshot().jobs[0];
  const watched = await post('/api/account/follow', { kind: 'job', item: job.key, enabled: true }, session);
  assert.deepEqual((await watched.json()).follows.map(item => item.kind).sort(), ['agent','job']);
  const profile = await (await fetch(`${app.origin}/api/agents/vera`, {headers:{cookie:session}})).json();
  assert.equal(profile.verified, 4);
  assert.ok(profile.specialties.length > 0);

  const ledger = await fetch(`${app.origin}/api/ledger.csv?type=x402`, {headers:{cookie:session}});
  assert.match(ledger.headers.get('content-disposition'), /attachment/);
  assert.match(await ledger.text(), /"x402"/);
  const browse = await (await fetch(`${app.origin}/api/jobs?status=settled&q=anomalies`, {headers:{cookie:session}})).json();
  assert.equal(browse.total, 1);

  assert.equal((await post('/api/account/logout', {}, session)).status, 200);
  const revoked = await fetch(`${app.origin}/api/account`, { headers: { cookie: session } });
  assert.equal((await revoked.json()).user, null);
  assert.equal((await post('/api/account/login', { ...body, password: 'incorrect-password-value' })).status, 401);
  const login = await post('/api/account/login', body);
  assert.equal(login.status, 200);
  const restored = await fetch(`${app.origin}/api/account`, { headers: { cookie: login.headers.get('set-cookie').split(';')[0] } });
  assert.equal((await restored.json()).follows.length, 2);

  const loggedIn = login.headers.get('set-cookie').split(';')[0];
  const backup = await post('/api/account/recovery-key', { current: body.password }, loggedIn);
  assert.equal(backup.status, 201);
  const { key } = await backup.json();
  assert.match(key, /^[a-f0-9]{8}(?:-[a-f0-9]{8}){5}$/);
  const replacement = 'new-relay-local-test-password';
  const reset = await post('/api/account/recover', { email: body.email, key, password: replacement });
  assert.equal(reset.status, 200);
  const oneTime = await post('/api/account/recover', { email: body.email, key, password: replacement });
  assert.equal(oneTime.status, 401);
  const priorSession = await fetch(`${app.origin}/api/account`, { headers: { cookie: loggedIn } });
  assert.equal((await priorSession.json()).user, null);
  const changed = await post('/api/account/login', { email: body.email, password: replacement });
  assert.equal(changed.status, 200);
  const changedSession = changed.headers.get('set-cookie').split(';')[0];
  const passwordChanged = await post('/api/account/password', { current: replacement, password: 'changed-relay-account-password' }, changedSession);
  assert.equal(passwordChanged.status, 200);
  assert.match(passwordChanged.headers.get('set-cookie'), /Max-Age=0/);
});
