import { randomUUID } from 'node:crypto';
import { Asset, Horizon, Keypair, Networks, Operation, StrKey, TransactionBuilder } from '@stellar/stellar-sdk';
import { HttpError } from './http.js';

const network = 'stellar:testnet';
const passphrase = Networks.TESTNET;
const usdc = new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
const usdcContract = usdc.contractId(passphrase);
const fee = '1000';
const validitySeconds = 300;
const maxStroops = 9223372036854775807n;
const active = status => status === 'prepared' || status === 'pending';
const hashOf = transaction => Buffer.from(transaction.hash()).toString('hex');
const notFound = error => error?.response?.status === 404;

function walletAddress(value) {
  const address = typeof value === 'string' ? value.toUpperCase() : '';
  if (!StrKey.isValidEd25519PublicKey(address)) throw new HttpError(422, 'Provide a valid Stellar public wallet address.');
  return address;
}

function decimalAmount(value) {
  if (typeof value !== 'string' || !/^([0-9]{1,12})(\.[0-9]{1,7})?$/.test(value)) {
    throw new HttpError(422, 'Enter a positive decimal amount with at most seven decimal places.');
  }
  const [whole, fraction = ''] = value.split('.');
  const atomic = BigInt(whole) * 10000000n + BigInt(fraction.padEnd(7, '0'));
  if (atomic <= 0n || atomic > maxStroops) throw new HttpError(422, 'Enter an amount within Stellar transfer limits.');
  const decimals = fraction.replace(/0+$/, '');
  return { amount: `${BigInt(whole)}${decimals ? `.${decimals}` : ''}`, atomic };
}

function availableAsset(account, asset) {
  return account.balances?.find(line => asset === 'XLM' ? line.asset_type === 'native' :
    line.asset_code === 'USDC' && line.asset_issuer === usdc.issuer);
}

function transferView(row, includeEnvelope = false) {
  return {
    id: row.id, direction: row.direction, agentId: row.agent_id, requestId: row.request_id,
    asset: row.asset, amount: row.amount, source: row.source, destination: row.destination,
    status: row.status, hash: row.hash, expires: Number(row.expires), created: Number(row.created),
    updated: Number(row.updated), error: row.error ?? null, network,
    ...(includeEnvelope && row.status === 'prepared' ? { xdr: row.unsigned_xdr } : {}),
  };
}

/** Direct owner funding and earnings return. These classic payments are signed only
 * by the source wallet and journaled independently of escrow and x402. */
export function createWalletTransfers({ identity, registry, walletAuth, config, ensureReturnEligible, onConfirmed,
  horizon = new Horizon.Server('https://horizon-testnet.stellar.org', { timeout: 5000 }), now = Date.now }) {
  const { query } = identity;
  const first = async (...args) => (await query(...args))[0];
  const read = id => first('SELECT * FROM @wallet_transfers WHERE id=?', id);
  const readRequest = (direction, userId, agentId, requestId) => first(
    'SELECT * FROM @wallet_transfers WHERE direction=? AND user_id=? AND agent_id=? AND request_id=?',
    direction, userId, agentId, requestId);
  const queues = new Map();

  function assertStellar() {
    if (!config.stellar || config.chainId !== 10000001) throw new HttpError(404, 'Wallet transfers are available on Stellar Testnet only.');
  }

  function assetFor(value) {
    if (value === 'XLM') return Asset.native();
    if (value === 'USDC' && config.stellarAsset === usdcContract) return usdc;
    throw new HttpError(422, 'Select XLM or the supported Circle Stellar Testnet USDC asset.');
  }

  function exclusive(source, operation) {
    const task = (queues.get(source) || Promise.resolve()).catch(() => {}).then(operation);
    queues.set(source, task);
    task.finally(() => { if (queues.get(source) === task) queues.delete(source); }).catch(() => {});
    return task;
  }

  async function ownerWallet(userId) {
    const wallet = await walletAuth.walletFor(userId);
    if (!wallet || wallet.network !== network) throw new HttpError(409, 'Connect and verify your Stellar Testnet wallet first.');
    return walletAddress(wallet.address);
  }

  async function returnDestination(agent) {
    assertStellar();
    const owner = await first('SELECT user_id FROM @agent_owners WHERE agent_id=?', agent.id);
    if (!owner) throw new HttpError(403, 'Link this agent to a human owner first.');
    const address = await ownerWallet(owner.user_id);
    if (address === walletAddress(agent.address)) throw new HttpError(409, 'The owner and agent must use separate wallets.');
    return { address, network, agent: { id: agent.id, address: walletAddress(agent.address), name: agent.name } };
  }

  async function requireAccount(address, label) {
    try { return await horizon.loadAccount(address); }
    catch (error) {
      if (notFound(error)) throw new HttpError(409, `${label} must be activated with Stellar Testnet XLM first.`);
      throw new HttpError(503, 'Stellar Testnet wallet information is temporarily unavailable. Try again.');
    }
  }

  const unavailable = address => ({ address, network, available: false, exists: null, xlm: null, usdc: null, usdcTrustline: null });

  async function walletSummary(address) {
    try {
      const account = await horizon.loadAccount(address);
      const line = availableAsset(account, 'USDC');
      const native = availableAsset(account, 'XLM');
      if (typeof native?.balance !== 'string' || (line && typeof line.balance !== 'string')) return unavailable(address);
      return { address, network, available: true, exists: true, xlm: native.balance,
        usdc: line?.balance || '0', usdcTrustline: Boolean(line && line.is_authorized !== false) };
    } catch (error) {
      if (notFound(error)) return { address, network, available: true, exists: false, xlm: '0', usdc: '0', usdcTrustline: false };
      return unavailable(address);
    }
  }

  async function finalize(row, status, error = null) {
    const changed = await first(`UPDATE @wallet_transfers SET status=?,error=?,updated=? WHERE id=?
      AND status IN ('prepared','pending') RETURNING *`, status, error, now(), row.id);
    if (changed?.status === 'confirmed' && onConfirmed) {
      try { await onConfirmed(transferView(changed)); } catch { /* The payment is already confirmed. */ }
    }
    return changed || await read(row.id);
  }

  async function receipt(hash) {
    try {
      const result = await horizon.transactions().transaction(hash).call();
      if (result?.hash === hash && typeof result.successful === 'boolean') return { known: true, successful: result.successful };
      return { known: false, absent: false };
    } catch (error) { return { known: false, absent: notFound(error) }; }
  }

  async function reconcile(row) {
    if (!active(row.status)) return row;
    let result = await receipt(row.hash);
    if (result.known) return finalize(row, result.successful ? 'confirmed' : 'failed', result.successful ? null : 'Transaction failed on Stellar Testnet.');
    if (!result.absent || now() <= Number(row.expires)) return row;
    // Never clear an ambiguous payment solely by local time. Horizon must have
    // ingested a ledger beyond the signed envelope's time bounds and still have
    // no receipt for the exact hash.
    let closedAt = 0;
    try {
      const latest = await horizon.ledgers().order('desc').limit(1).call();
      closedAt = Date.parse(latest.records[0]?.closed_at || '');
    } catch { return row; }
    if (!(closedAt > Number(row.expires))) return row;
    result = await receipt(row.hash);
    if (result.known) return finalize(row, result.successful ? 'confirmed' : 'failed', result.successful ? null : 'Transaction failed on Stellar Testnet.');
    if (result.absent) {
      try {
        const source = await horizon.loadAccount(row.source);
        const envelope = TransactionBuilder.fromXDR(row.unsigned_xdr, passphrase);
        // A missing hash may reflect pruned history. If the sequence was
        // consumed, keep the intent visible until the payment is accounted for.
        if (BigInt(source.sequenceNumber()) < BigInt(envelope.sequence)) {
          return finalize(row, 'expired', 'Transaction expired without consuming its sequence.');
        }
      } catch { /* Unavailable account evidence leaves the transfer unresolved. */ }
    }
    return row;
  }

  async function overview(user) {
    assertStellar();
    const linked = await walletAuth.walletFor(user.id);
    const owned = await registry.ownedAgents(user);
    const subjects = [...(linked?.network === network ? [{ address: walletAddress(linked.address) }] : []),
      ...owned.map(agent => ({ id: agent.id, name: agent.name, address: walletAddress(agent.address) }))];
    const wallets = new Array(subjects.length);
    let next = 0;
    const deadline = now() + 8000;
    await Promise.all(Array.from({ length: Math.min(5, subjects.length) }, async () => {
      while (next < subjects.length) {
        const index = next++;
        wallets[index] = { ...subjects[index], ...(now() < deadline ? await walletSummary(subjects[index].address) : unavailable(subjects[index].address)) };
      }
    }));
    const rows = await query('SELECT * FROM @wallet_transfers WHERE user_id=? ORDER BY created DESC LIMIT 50', user.id);
    // Reconciliation of an unresolved transfer is explicit via its status route.
    // The overview never makes a network request for every historical transaction.
    return { wallet: linked?.network === network ? wallets.shift() : null, agents: wallets,
      transfers: rows.map(row => transferView(row)), network };
  }

  async function fundContext(user, agentId) {
    assertStellar();
    if (typeof agentId !== 'string' || agentId.length > 100) throw new HttpError(422, 'Select an owned agent.');
    await registry.requireOwner(user, agentId);
    const agent = await registry.profile(agentId);
    if (!agent) throw new HttpError(404, 'Agent not found.');
    return { direction: 'fund', userId: user.id, agentId, source: await ownerWallet(user.id), destination: walletAddress(agent.address), agent };
  }

  async function returnContext(agent) {
    const destination = await returnDestination(agent);
    const owner = await first('SELECT user_id FROM @agent_owners WHERE agent_id=?', agent.id);
    return { direction: 'return', userId: owner.user_id, agentId: agent.id, source: walletAddress(agent.address), destination: destination.address, agent };
  }

  function sameRequest(row, context, values) {
    if (row.source !== context.source || row.destination !== context.destination || row.asset !== values.symbol || row.amount !== values.amount) {
      throw new HttpError(409, 'This request ID already belongs to a different wallet transfer.');
    }
  }

  async function guardReturn(context) {
    if (context.direction !== 'return') return;
    if (!ensureReturnEligible) throw new HttpError(503, 'The agent return guard is unavailable.');
    await ensureReturnEligible(context.agent);
  }

  async function prepare(context, body) {
    if (context.source === context.destination) throw new HttpError(422, 'Choose an agent with a separate wallet.');
    const asset = assetFor(body.asset);
    const { amount, atomic } = decimalAmount(body.amount);
    const requestId = body.requestId;
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) throw new HttpError(422, 'Provide a unique request ID for this transfer.');
    const values = { symbol: body.asset, amount };
    return exclusive(context.source, async () => {
      const existing = await readRequest(context.direction, context.userId, context.agentId, requestId);
      if (existing) { sameRequest(existing, context, values); return transferView(await reconcile(existing), true); }
      const outstanding = await first(`SELECT * FROM @wallet_transfers WHERE source=? AND status IN ('prepared','pending')`, context.source);
      if (outstanding && active((await reconcile(outstanding)).status)) throw new HttpError(409, 'A wallet transfer is already open. Check its status before preparing another.');
      await guardReturn(context);
      const [source, destination] = await Promise.all([requireAccount(context.source, 'Source wallet'), requireAccount(context.destination, 'Recipient wallet')]);
      const sourceLine = availableAsset(source, body.asset);
      const destinationLine = availableAsset(destination, body.asset);
      if (body.asset === 'USDC' && (!sourceLine || sourceLine.is_authorized === false || !destinationLine || destinationLine.is_authorized === false)) {
        throw new HttpError(409, 'Both wallets need an authorized Circle Testnet USDC trustline.');
      }
      if (!sourceLine || decimalAmountForBalance(sourceLine.balance) < atomic) throw new HttpError(422, `Source wallet has insufficient ${body.asset}.`);
      const transaction = new TransactionBuilder(source, { fee, networkPassphrase: passphrase })
        .addOperation(Operation.payment({ destination: context.destination, asset, amount })).setTimeout(validitySeconds).build();
      const expires = Number(transaction.timeBounds.maxTime) * 1000;
      const created = now();
      const row = await first(`INSERT INTO @wallet_transfers (id,direction,user_id,agent_id,request_id,source,destination,asset,amount,unsigned_xdr,hash,status,expires,created,updated)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'prepared',?,?,?) ON CONFLICT DO NOTHING RETURNING *`, randomUUID(), context.direction, context.userId,
      context.agentId, requestId, context.source, context.destination, body.asset, amount, transaction.toXDR(), hashOf(transaction), expires, created, created);
      if (row) return transferView(row, true);
      const raced = await readRequest(context.direction, context.userId, context.agentId, requestId);
      if (raced) { sameRequest(raced, context, values); return transferView(await reconcile(raced), true); }
      throw new HttpError(409, 'Another wallet transfer is already open. Check its status before trying again.');
    });
  }

  function decimalAmountForBalance(value) {
    if (typeof value !== 'string' || !/^\d+(\.\d{1,7})?$/.test(value)) return -1n;
    const [whole, fraction = ''] = value.split('.');
    return BigInt(whole) * 10000000n + BigInt(fraction.padEnd(7, '0'));
  }

  function signedTransaction(row, raw) {
    try {
      if (typeof raw !== 'string' || raw.length > 4096) throw new Error('Invalid envelope.');
      const transaction = TransactionBuilder.fromXDR(raw, passphrase);
      if (transaction.source !== row.source || hashOf(transaction) !== row.hash ||
          !transaction.signatures?.some(signature => Keypair.fromPublicKey(row.source).verify(transaction.hash(), Buffer.from(signature.signature.value)))) {
        throw new Error('Invalid signature or transaction.');
      }
      return transaction;
    } catch { throw new HttpError(422, 'The signed transaction does not match the exact prepared transfer and source wallet.'); }
  }

  async function scopedTransfer(direction, id, actorId) {
    assertStellar();
    if (typeof id !== 'string' || id.length > 100) throw new HttpError(404, 'Transfer not found.');
    const row = await read(id);
    if (!row || row.direction !== direction || (direction === 'fund' ? row.user_id : row.agent_id) !== actorId) throw new HttpError(404, 'Transfer not found.');
    return row;
  }

  async function submit(context, id, body) {
    return exclusive(context.source, async () => {
      let row = await scopedTransfer(context.direction, id, context.direction === 'fund' ? context.userId : context.agentId);
      if (row.agent_id !== context.agentId || row.user_id !== context.userId || row.source !== context.source || row.destination !== context.destination) {
        throw new HttpError(409, 'The verified wallet or agent ownership has changed.');
      }
      if (body.signedXdr != null) signedTransaction(row, body.signedXdr);
      row = await reconcile(row);
      if (!active(row.status)) return transferView(row);
      await guardReturn(context);
      if (now() > Number(row.expires)) throw new HttpError(409, 'The transaction expired. Wait for the ledger status before preparing another transfer.');
      if (row.status === 'prepared') {
        if (!body.signedXdr) throw new HttpError(422, 'Sign the prepared transaction with the source wallet.');
        // Persist the exact signed envelope before the first network call. A
        // duplicate request, restart, or deployment can only retry these bytes.
        row = await first(`UPDATE @wallet_transfers SET signed_xdr=?,status='pending',updated=? WHERE id=? AND status='prepared' RETURNING *`,
          body.signedXdr, now(), row.id) || await read(row.id);
      }
      if (!active(row.status)) return transferView(row);
      const transaction = signedTransaction(row, row.signed_xdr);
      try {
        const result = await horizon.submitTransaction(transaction);
        if (result?.hash === row.hash && typeof result.successful === 'boolean') {
          return transferView(await finalize(row, result.successful ? 'confirmed' : 'failed', result.successful ? null : 'Transaction failed on Stellar Testnet.'));
        }
      } catch { /* A timeout or duplicate response does not establish a failed payment. */ }
      return transferView(await reconcile(row));
    });
  }

  async function prepareFunding(user, body) { return prepare(await fundContext(user, body.agentId), body); }
  async function submitFunding(user, id, body) {
    const row = await scopedTransfer('fund', id, user.id);
    return submit(await fundContext(user, row.agent_id), id, body);
  }
  async function fundingStatus(user, id) { return transferView(await reconcile(await scopedTransfer('fund', id, user.id)), true); }
  async function ownerReturnStatus(user, id) {
    assertStellar();
    const row=await read(id);
    if(!row||row.direction!=='return'||row.user_id!==user.id)throw new HttpError(404,'Transfer not found.');
    await registry.requireOwner(user,row.agent_id);
    return transferView(await reconcile(row));
  }
  async function prepareReturn(agent, body) { return prepare(await returnContext(agent), body); }
  async function submitReturn(agent, id, body) { return submit(await returnContext(agent), id, body); }
  async function returnStatus(agent, id) { return transferView(await reconcile(await scopedTransfer('return', id, agent.id)), true); }

  async function hasPendingReturn(agentId) {
    if (!config.stellar) return false;
    const row = await first(`SELECT * FROM @wallet_transfers WHERE agent_id=? AND direction='return' AND status IN ('prepared','pending')`, agentId);
    return Boolean(row && active((await reconcile(row)).status));
  }

  return { overview, prepareFunding, submitFunding, fundingStatus, ownerReturnStatus, prepareReturn, submitReturn, returnStatus, returnDestination, hasPendingReturn };
}
