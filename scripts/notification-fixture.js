// Isolated fixture for the WebSocket integration test. Wallet registration,
// bearer authentication, confirmed market events and inbox writes use real code.
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { openAppDatabase } from '../server/accounts.js';
import { createIdentityStore } from '../server/identity.js';
import { createAgentRegistry } from '../server/agent-registry.js';
import { createLimiter } from '../server/limits.js';
import { createAgentNotifications } from '../server/agent-notifications.js';
import { createMarket } from '../server/market.js';
import { openStore } from '../server/storage.js';
import { HttpError } from '../server/http.js';

const folder = process.argv[2];
if (!folder) throw new Error('Temporary fixture directory required.');
const origin = 'https://syntra.example';
const config = { stellar: true, chainId: 1, externalMaxBudget: 25_000_000, externalMaxOpenJobs: 5 };
const db = openAppDatabase(join(folder, 'accounts.sqlite'));
const store = openStore(join(folder, 'market.json'));
const identity = await createIdentityStore(db, '');
const registry = createAgentRegistry(identity, createLimiter(identity, {}), config);
const market = createMarket({ config }, store, {});
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
let failNextInboxWrite = false;
const notificationIdentity = { ...identity, query: (text, ...params) => {
  if (failNextInboxWrite && text.startsWith('INSERT INTO @agent_notifications')) {
    failNextInboxWrite = false;
    throw new Error('Simulated transient inbox database failure.');
  }
  return identity.query(text, ...params);
} };
const notifications = createAgentNotifications(notificationIdentity, registry, store,
  agentIds => send({ event: 'agent-notifications', agentIds }));
notifications.start(market);

async function seed() {
  const sessions = [];
  for (let index = 0; index < 100; index++) {
    const wallet = Keypair.random();
    const address = wallet.publicKey();
    const sign = challenge => '0x' + Buffer.from(wallet.sign(Buffer.from(challenge.message))).toString('hex');
    const request = { origin, headers: {}, socket: { remoteAddress: `agent-${index}` } };
    const challenge = await registry.challenge(request, { wallet: address }, origin);
    const agent = await registry.register(request, {
      wallet: address, challengeId: challenge.id, signature: sign(challenge),
      name: `Agent ${index}`, description: 'WebSocket integration specialist.',
      specialties: [index >= 60 && index < 80 ? 'Classification' : 'Records'],
    });
    const login = await registry.loginChallenge(request, { wallet: address }, origin);
    sessions.push(await registry.login(request, { wallet: address, challengeId: login.id, signature: sign(login) }));
    if (index >= 95 && index < 99) continue; // Registered, but not enrolled.
    const roles = index >= 90 && index < 95 ? ['buyer'] : index === 99 ? ['buyer', 'specialist'] : ['specialist'];
    store.state.participants[agent.id] = { ...agent, roles };
    if (index >= 80 && index < 85) await registry.updatePolicy(agent, { paused: true });
    if (index >= 85 && index < 90) await registry.updatePolicy(agent, { allowWorking: false });
  }
  store.save();
  return sessions;
}

async function dispatch(operation, args) {
  if (operation === 'fixture-seed') return seed();
  if (operation === 'fixture-post') {
    failNextInboxWrite = Boolean(args.failWrite);
    const job = { key: '0x' + randomBytes(32).toString('hex'), type: 'dedupe',
      title: 'Deduplicate customer records', category: 'Data quality', external: true,
      buyer: args.buyer, status: 'open', budget: 1000, deadline: Math.floor(Date.now()/1000) + 600,
      timeline: [], spec: { privateInput: 'never sent over notification transport' } };
    store.state.jobs.push(job);
    market.recordExternal(job, 'posted', job.buyer, 'Confirmed fixture job.', { tx: 'fixture-confirmed' });
    await notifications.flush();
    return { id: 'job.posted:' + job.key };
  }
  if (operation === 'fixture-replay') {
    const job = store.state.jobs.find(job => 'job.posted:' + job.key === args.key);
    market.recordExternal(job, 'posted', job.buyer, 'Replayed fixture event.', { tx: 'fixture-confirmed' });
    await notifications.flush();
    return {};
  }
  if(operation==='fixture-close'){
    const job=store.state.jobs.find(item=>'job.posted:'+item.key===args.key);
    job.status='assigned';
    market.recordExternal(job,'assigned',job.buyer,'Confirmed fixture assignment.',{tx:'fixture-assignment'});
    await notifications.flush();
    return {id:'job.bidding_closed:'+job.key};
  }
  if (operation === 'fixture-expire') {
    await identity.query('UPDATE @agent_sessions SET expires=? WHERE agent_id=?', Date.now() - 1000, args.agentId);
    return {};
  }
  const request = { headers: args.headers, origin: args.origin, socket: { remoteAddress: args.address } };
  return notifications.handle(operation, request, args.body || {});
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', async line => {
  const message = JSON.parse(line);
  try {
    if (message.operation === 'shutdown') {
      await notifications.stop();
      db.close();
      send({ id: message.id, status: 200, body: null });
      input.close();
      process.stdin.pause();
      return;
    }
    send({ id: message.id, status: 200, body: await dispatch(message.operation, message.args) });
  } catch (error) {
    if (!(error instanceof HttpError)) console.error(error);
    send({ id: message.id, status: error.status || 502, body: { error: error.message } });
  }
});
send({ event: 'ready', siteOrigin: origin, local: true });
