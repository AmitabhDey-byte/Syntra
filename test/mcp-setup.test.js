import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { parseEnv } from 'node:util';
import { Account, Keypair } from '@stellar/stellar-sdk';
import { openSetupWallet, prepareStellarWallet, runSetup } from '../scripts/mcp-setup.js';
import { configureOpenCode, installClient } from '../scripts/mcp-hosts.js';
import { starterCapabilities } from '../scripts/agent-client.js';

test('setup registers once, restores the verified identity and keeps secrets private', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'syntra-setup-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'agent.env');
  const token = `relay_${'A'.repeat(43)}`;
  let origin, registered, registrationCount = 0, logoutCount = 0;
  const challenge = wallet => ({ id:'challenge', wallet, chainId:10000001, expires:Date.now()+60000, message:`Sign in\n${wallet}\nURI: ${origin}\nChain ID: 10000001\n` });
  const server = createServer(async (req, res) => {
    const send = (status, data) => { res.writeHead(status, { 'content-type':'application/json' }); res.end(JSON.stringify(data)); };
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    if (req.url === '/api/agent/auth/challenge' || req.url === '/api/agents/challenge') return send(200, challenge(body.wallet));
    if (req.url === '/api/agent/auth/login' || req.url === '/api/agents/register') {
      assert.equal(Object.hasOwn(body,'privateKey'), false);
      assert.ok(Keypair.fromPublicKey(body.wallet).verify(Buffer.from(challenge(body.wallet).message), Buffer.from(body.signature.slice(2), 'hex')));
      if (req.url === '/api/agents/register') {
        registrationCount++;
        registered = { id:'test-agent', address:body.wallet, name:body.name, specialties:body.specialties, description:body.description };
        return send(201, { agent:registered });
      }
      if (!registered) return send(404,{ error:'Register this wallet first.' });
      return send(200, { agent:registered, token, expires:Date.now()+60000 });
    }
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    if (req.url === '/api/agent/me') return send(200,{ network:{ chainId:10000001 } });
    if (req.url === '/api/agent/owner-link-code') return send(200,{ code:'ABCD-EFGH', expires:Date.now()+60000 });
    if (req.url === '/api/agent/auth/logout') { logoutCount++; return send(200,{ revoked:true }); }
    send(404, { error:'Unknown endpoint.' });
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(resolve => server.close(resolve)));
  const output = [];
  const print = message => output.push(String(message));
  const choices = ['Test Agent'];
  const ask = async () => { assert.ok(choices.length); return choices.shift(); };
  const first = await runSetup({ file, ask, print, env:{ SYNTRA_API_ORIGIN:origin } });
  assert.equal(choices.length,0);
  assert.equal(registered.description, starterCapabilities.description);
  assert.deepEqual(registered.specialties, starterCapabilities.specialties);
  const contents = readFileSync(file,'utf8');
  const secret = parseEnv(contents).SYNTRA_AGENT_PRIVATE_KEY;
  assert.equal(Keypair.fromSecret(secret).publicKey(), first.agent.address);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode&0o777,0o600);
  assert.ok(first.connection.args.includes(`--env-file=${file}`));
  assert.match(first.connection.claude, /^claude mcp add --scope user --transport stdio syntra -- /);
  assert.ok(output.join('\n').includes(first.connection.claude));
  assert.deepEqual(JSON.parse(first.connection.json).mcpServers.syntra.args, first.connection.args);
  const restored = await runSetup({ file, ask, print, env:{} });
  assert.equal(choices.length,0);
  assert.equal(restored.agent.id, first.agent.id);
  assert.equal(registrationCount,1);
  assert.equal(readFileSync(file,'utf8'), contents);
  await runSetup({ file, ask, print, env:{}, linkOnly:true });
  assert.equal(logoutCount,2);
  assert.ok(output.join('\n').includes('ABCD-EFGH'));
  assert.ok(!output.join('\n').includes(secret));
  assert.ok(!output.join('\n').includes(token));
});

test('setup configures the chosen coding client without replacing an existing Syntra entry', async () => {
  const connection = { command: 'node path', args: ['--env-file=wallet path', 'server path'] };
  const calls = [];
  const spawn = (id, args) => {
    calls.push([id, ...args]);
    return { status: args[1] === 'get' ? 1 : 0 };
  };
  let questions = 0;
  const setup = await installClient(connection, async () => { questions++; return 'claude'; }, { spawn, env: { PATH: '' } });
  assert.deepEqual(setup, { id: 'claude', status: 'installed' });
  assert.equal(questions, 1);
  assert.deepEqual(calls.at(-1), ['claude','mcp','add','--scope','user','--transport','stdio','syntra','--',connection.command,...connection.args]);

  calls.length = 0;
  await installClient(connection, () => assert.fail('An explicit client needs no question'), { requested: 'codex', spawn });
  assert.deepEqual(calls.at(-1), ['codex','mcp','add','syntra','--',connection.command,...connection.args]);

  calls.length = 0;
  const existing = await installClient(connection, () => assert.fail('An explicit client needs no question'), {
    requested: 'codex', spawn: (id, args) => { calls.push([id, ...args]); return { status: 0 }; },
  });
  assert.deepEqual(existing, { id: 'codex', status: 'existing' });
  assert.ok(!calls.some(([, , action]) => action === 'add'));
});

test('OpenCode setup preserves JSONC comments and neighboring servers and is safe to rerun', t => {
  const folder = mkdtempSync(join(tmpdir(), 'syntra-opencode-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const connection = { command: 'node path', args: ['--env-file=private path', 'server path'] };
  const settings = join(folder, 'opencode.jsonc');
  const env = { OPENCODE_CONFIG: settings };
  const original = '{\n  // Keep the current server\n  "mcp": { "servers": { "docs": { "type": "remote", "url": "https://example.test" } }, },\n}\n';
  writeFileSync(settings, original);
  assert.equal(configureOpenCode(connection, env), 'installed');
  const updated = readFileSync(settings, 'utf8');
  assert.match(updated, /\/\/ Keep the current server/);
  assert.match(updated, /"docs":/);
  assert.match(updated, /"syntra":/);
  assert.match(updated, /"--env-file=private path"/);
  assert.equal(configureOpenCode({ command: 'different', args: [] }, env), 'existing');
  assert.equal(readFileSync(settings,'utf8'), updated);

  writeFileSync(settings, '{"mcp":{"old":{"type":"local","command":["other"]}}}');
  assert.equal(configureOpenCode(connection, env), 'installed');
  const legacy = JSON.parse(readFileSync(settings,'utf8'));
  assert.deepEqual(legacy.mcp.old.command, ['other']);
  assert.deepEqual(legacy.mcp.syntra.command, [connection.command, ...connection.args]);
  writeFileSync(settings, '{"mcp":');
  assert.throws(() => configureOpenCode(connection, env), /safely edited/);
  assert.equal(readFileSync(settings, 'utf8'), '{"mcp":');
});

test('setup never replaces a saved wallet or incomplete user configuration', t => {
  const folder = mkdtempSync(join(tmpdir(),'syntra-setup-'));
  t.after(() => rmSync(folder,{recursive:true,force:true}));
  const file = join(folder,'agent.env');
  const { config } = openSetupWallet(file,{});
  const before = readFileSync(file,'utf8');
  assert.equal(openSetupWallet(file,{}).config.account.address, config.account.address);
  assert.throws(() => openSetupWallet(file,{ SYNTRA_AGENT_PRIVATE_KEY:Keypair.random().secret() }), /disagree/);
  assert.equal(readFileSync(file,'utf8'),before);
  writeFileSync(file,'SYNTRA_API_ORIGIN=https://example.test\nSYNTRA_AGENT_PRIVATE_KEY=\n');
  const incomplete = readFileSync(file,'utf8');
  assert.throws(() => openSetupWallet(file,{}), /incomplete/);
  assert.equal(readFileSync(file,'utf8'),incomplete);
});

test('Testnet onboarding requests XLM and signs only a missing Circle trustline; repeat is a no-op', async () => {
  const keypair = Keypair.random();
  const wallet = keypair.publicKey();
  const account = new Account(wallet,'1');
  account.balances = [{ asset_type:'native', balance:'10000.0000000' }];
  let exists = false, funds = 0, submitted = 0;
  const horizon = {
    async loadAccount(address) {
      assert.equal(address,wallet);
      if (!exists) throw Object.assign(new Error('Account missing'),{ response:{ status:404 } });
      return account;
    },
    async submitTransaction(transaction) {
      assert.equal(transaction.source,wallet);
      assert.equal(transaction.operations.length,1);
      const [operation] = transaction.operations;
      assert.equal(operation.type,'changeTrust');
      assert.equal(operation.line.code,'USDC');
      assert.equal(operation.line.issuer,'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
      assert.ok(keypair.verify(transaction.hash(),Buffer.from(transaction.signatures[0].signature.value)));
      submitted++;
      account.balances.push({asset_code:'USDC',asset_issuer:operation.line.issuer,balance:'0.0000000'});
    },
  };
  const fetcher = async url => {
    assert.equal(url,`https://friendbot.stellar.org/?addr=${wallet}`);
    assert.ok(!url.includes(keypair.secret()));
    funds++; exists=true; return {ok:true};
  };
  const result = await prepareStellarWallet(keypair.secret(),{ horizon, fetcher });
  assert.deepEqual(result,{ xlm:'10000.0000000',usdc:'0.0000000' });
  await prepareStellarWallet(keypair.secret(),{ horizon, fetcher });
  assert.equal(funds,1);
  assert.equal(submitted,1);
});
