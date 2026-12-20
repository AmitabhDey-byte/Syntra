import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { openAppDatabase } from '../server/accounts.js';
import { createIdentityStore } from '../server/identity.js';
import { createLimiter } from '../server/limits.js';
import { createAgentRegistry } from '../server/agent-registry.js';

test('a public wallet address cannot register, log in or replay another wallet’s signature', async () => {
  const db = openAppDatabase(':memory:');
  try {
    const identity = await createIdentityStore(db, '');
    const limiter = createLimiter(identity, {});
    const config = { chainId: 31337, externalMaxBudget: 25_000_000, externalMaxOpenJobs: 5 };
    const registry = createAgentRegistry(identity, limiter, config);
    const otherNetwork = createAgentRegistry(identity, limiter, { ...config, chainId: 84532 });
    const owner = privateKeyToAccount(generatePrivateKey());
    const stranger = privateKeyToAccount(generatePrivateKey());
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
