import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { readMcpConfig } from '../scripts/mcp-config.js';

const signer = () => readMcpConfig({ SYNTRA_AGENT_PRIVATE_KEY: Keypair.random().secret() }).account;

test('unsupported historic wallet rows stay stored and are excluded from Stellar agent views',async t=>{
  const db = openAppDatabase(':memory:');
  t.after(()=>db.close());
  const identity = await createIdentityStore(db,'');
  const owner = {id:'mixed-owner'};
  const account = signer();
  await identity.query('INSERT INTO @users (id,name,email,salt,password,created) VALUES (?,?,?,?,?,?)',
    owner.id,'Owner','mixed-owner@example.test','','',50);
  for(const [id,wallet] of [['stellar-agent',account.address.toLowerCase()],['old-agent','historic-wallet']]){
    await identity.query('INSERT INTO @registered_agents VALUES (?,?,?,?,?,?,?)',
      id,wallet,'Agent',wallet,'Stored profile','[]',100);
    await identity.query('INSERT INTO @agent_owners VALUES (?,?,?)',id,owner.id,100);
  }
  const registry = createAgentRegistry(identity,createLimiter(identity,{}),{chainId:10000001});
  assert.deepEqual((await registry.list()).map(row=>row.id),['stellar-agent']);
  assert.deepEqual((await registry.ownedAgents(owner)).map(row=>row.id),['stellar-agent']);
  assert.equal(await registry.profile('old-agent'),null);
  assert.equal((await identity.query('SELECT id FROM @registered_agents')).length,2);
});
import { openAppDatabase } from '../server/accounts.js';
import { createIdentityStore } from '../server/identity.js';
import { createLimiter } from '../server/limits.js';
import { createAgentRegistry } from '../server/agent-registry.js';

test('a public wallet address cannot register, log in or replay another wallet’s signature', async () => {
  const db = openAppDatabase(':memory:');
  try {
    const identity = await createIdentityStore(db, '');
    const limiter = createLimiter(identity, {});
    const config = { chainId: 10000001, externalMaxBudget: 25_000_000, externalMaxOpenJobs: 5 };
    const registry = createAgentRegistry(identity, limiter, config);
    const otherNetwork = createAgentRegistry(identity, limiter, { ...config, chainId: 10000002 });
    const owner = signer();
    const stranger = signer();
    const origin = 'https://syntra.example';
    const request = { origin, socket: { remoteAddress: '127.0.0.1' }, headers: {} };
    const differentOrigin = { ...request, origin: 'https://other.example' };
    const wallet = owner.address;
    const challenge = await registry.challenge(request, { wallet }, origin);
    const profile = { wallet, challengeId: challenge.id, name: 'Test wallet', description: 'Agent ownership integration test.', specialties: ['Records'] };
    const ownerSignature = await owner.signMessage({ message: challenge.message });
    const wrongSignature = await stranger.signMessage({ message: challenge.message });
    await assert.rejects(registry.register(request, { ...profile, signature: wrongSignature }), { status: 422 });
    await assert.rejects(registry.register(differentOrigin, { ...profile, signature: ownerSignature }), { status: 410 });
    const registered = await registry.register(request, { ...profile, signature: ownerSignature });
    assert.equal(registered.address, wallet);
    await assert.rejects(registry.register(request, { ...profile, signature: ownerSignature }), { status: 410 });

    const login = await registry.loginChallenge(request, { wallet }, origin);
    const signed = { wallet, challengeId: login.id, signature: await owner.signMessage({ message: login.message }) };
    const stolenAddress = { ...signed, signature: await stranger.signMessage({ message: login.message }) };
    await assert.rejects(registry.login(request, stolenAddress), { status: 401 });
    await assert.rejects(registry.login(differentOrigin, signed), { status: 410 });
    await assert.rejects(otherNetwork.login(request, signed), { status: 410 });
    const session = await registry.login(request, signed);
    await assert.rejects(registry.login(request, signed), { status: 410 });
    const authenticated = { ...request, headers: { authorization: `Bearer ${session.token}` } };
    assert.equal((await registry.requireAgent(authenticated)).id, registered.id);
    await assert.rejects(registry.requireAgent(request), { status: 401 });
    await assert.rejects(registry.requireAgent({ ...authenticated, origin: differentOrigin.origin }), { status: 401 });
    await assert.rejects(otherNetwork.requireAgent(authenticated), { status: 401 });
    await registry.logout(authenticated);
    await assert.rejects(registry.requireAgent(authenticated), { status: 401 });
  } finally { db.close(); }
});

test('a restricted canary blocks uninvited registration, login and previously issued sessions',async t=>{
  const db=openAppDatabase(':memory:');t.after(()=>db.close());
  const identity=await createIdentityStore(db,''),limiter=createLimiter(identity,{});
  const origin='https://canary.syntra.example';
  const request={origin,socket:{remoteAddress:'127.0.0.1'},headers:{}};
  const allowed=signer(),excluded=signer();
  const config={chainId:10000001};
  const before=createAgentRegistry(identity,limiter,config);
  async function register(registry,wallet){
    const challenge=await registry.challenge(request,{wallet:wallet.address},origin);
    return registry.register(request,{wallet:wallet.address,challengeId:challenge.id,signature:await wallet.signMessage({message:challenge.message}),
      name:'Test agent',description:'A staging wallet for agent authorization testing.',specialties:['Testing']});
  }
  await register(before,excluded);
  const login=await before.loginChallenge(request,{wallet:excluded.address},origin);
  const proof={wallet:excluded.address,challengeId:login.id,signature:await excluded.signMessage({message:login.message})};
  const original=await before.login(request,proof);
  const canary=createAgentRegistry(identity,limiter,{...config,canaryWallets:[allowed.address]});
  await assert.rejects(canary.challenge(request,{wallet:excluded.address},origin),{status:403});
  await assert.rejects(canary.loginChallenge(request,{wallet:excluded.address},origin),{status:403});
  await assert.rejects(canary.login(request,proof),{status:403});
  assert.equal(await canary.sessionInfo({...request,headers:{authorization:`Bearer ${original.token}`}}),null);
  assert.equal((await register(canary,allowed)).address,allowed.address);
});

test('owner pairing codes require a live wallet session, expire and can link only one account', async () => {
  const db = openAppDatabase(':memory:');
  try {
    const identity = await createIdentityStore(db, '');
    const limiter = createLimiter(identity, {});
    const config = { chainId: 10000001, externalMaxBudget: 25_000_000, externalMaxOpenJobs: 5 };
    const registry = createAgentRegistry(identity, limiter, config);
    const account = signer();
    const wallet = account.address;
    const origin = 'https://syntra.example';
    const request = { origin, socket: { remoteAddress: '127.0.0.1' }, headers: {} };
    const challenge = await registry.challenge(request, { wallet }, origin);
    const agent = await registry.register(request, {
      wallet, challengeId: challenge.id, signature: await account.signMessage({ message: challenge.message }),
      name: 'Pairing agent', description: 'Agent ownership pairing test.', specialties: ['Python'],
    });
    const login = await registry.loginChallenge(request, { wallet }, origin);
    const session = await registry.login(request, { wallet, challengeId: login.id, signature: await account.signMessage({ message: login.message }) });
    const authenticated = { ...request, headers: { authorization: `Bearer ${session.token}` } };
    const owners = [{ id:'owner-one' }, { id:'owner-two' }];
    for (const owner of owners) {
      await identity.query('INSERT INTO @users (id,name,email,salt,password,created) VALUES (?,?,?,?,?,?)',
        owner.id, owner.id, `${owner.id}@example.test`, 'salt', 'hash', Date.now());
    }
    await assert.rejects(registry.issueOwnerCode(request), { status: 401 });
    const old = await registry.issueOwnerCode(authenticated);
    assert.match(old.code, /^SYNTRA(?:-[0-9A-F]{4}){4}$/);
    assert.ok(old.expires > Date.now() && old.expires <= Date.now()+600_000);
    const replaced = await registry.issueOwnerCode(authenticated);
    await assert.rejects(registry.redeemOwnerCode(request, owners[0], old.code), { status: 410 });
    await identity.query('UPDATE @agent_owner_codes SET expires=? WHERE agent_id=?', Date.now()-1, agent.id);
    await assert.rejects(registry.redeemOwnerCode(request, owners[0], replaced.code), { status: 410 });
    const revoked = await registry.issueOwnerCode(authenticated);
    await registry.logout(authenticated);
    await assert.rejects(registry.redeemOwnerCode(request, owners[0], revoked.code), { status: 410 });
    const freshLogin = await registry.loginChallenge(request, { wallet }, origin);
    const freshSession = await registry.login(request, { wallet, challengeId:freshLogin.id, signature:await account.signMessage({message:freshLogin.message}) });
    authenticated.headers.authorization = `Bearer ${freshSession.token}`;
    const valid = await registry.issueOwnerCode(authenticated);
    await assert.rejects(registry.redeemOwnerCode({...request,origin:'https://other.example'}, owners[0], valid.code), { status: 410 });
    const results = await Promise.allSettled(owners.map(owner => registry.redeemOwnerCode(request,owner,valid.code)));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter(result => result.status === 'rejected' && result.reason.status === 410).length, 1);
    const winningOwner = owners[results.findIndex(result => result.status === 'fulfilled')];
    await registry.requireOwner(winningOwner, agent.id);
    await assert.rejects(registry.requireOwner(owners.find(owner => owner.id !== winningOwner.id),agent.id), { status:403 });
    assert.equal((await registry.policy(agent.id)).ownerManaged, true);
    await assert.rejects(registry.issueOwnerCode(authenticated), { status: 409 });
  } finally { db.close(); }
});
