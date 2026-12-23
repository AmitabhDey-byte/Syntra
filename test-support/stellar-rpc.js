import { createHash } from 'node:crypto';
import { Account, Keypair, Networks, StrKey, nativeToScVal, rpc, scValToNative } from '@stellar/stellar-sdk';

export const fixtureRpc = 'https://syntra-rpc.invalid';
export const fixtureEscrow = StrKey.encodeContract(Buffer.alloc(32, 12));
export const fixtureAsset = StrKey.encodeContract(Buffer.alloc(32, 34));

export function installStellarFixture() {
  const server = rpc.Server.prototype;
  const sequences = new Map();
  const roles = new Map();
  const jobs = new Map();
  const bids = new Map();
  const partners = new Map();
  const receipts = new Map();
  const balances = new Map([[fixtureEscrow, 0n]]);
  const allowances = new Map();
  let ledger = 1000;
  const closeTime = () => Math.floor(Date.now() / 1000);
  const hash = value => Buffer.from(value).toString('hex');
  const balance = address => balances.get(address) ?? 500_000_000n;
  const move = (source, target, amount) => {
    if (amount < 0n || balance(source) < amount) throw new Error('Insufficient fixture balance.');
    balances.set(source,balance(source)-amount);
    balances.set(target,balance(target)+amount);
  };
  const decode = tx => {
    const operation = tx.operations[0].func.invokeContract;
    return [operation.functionName.toString(), operation.args.map(scValToNative)];
  };
  const key = id => hash(id);
  function mutate(tx) {
    const [fn,[actor, id, a, b, c]] = decode(tx);
    const jobId = ArrayBuffer.isView(id) ? key(id) : null;
    const job = jobs.get(jobId);
    const shard = job && partners.get(jobId);
    if (actor !== tx.source) throw new Error('Unexpected fixture actor.');
    switch (fn) {
      case 'enroll': roles.set(actor,Number(id)|4); break;
      case 'approve': allowances.set(actor,BigInt(a)); break;
      case 'post':
        if ((allowances.get(actor) || 0n) < BigInt(b)*10n) throw new Error('Insufficient fixture allowance.');
        move(actor,fixtureEscrow,BigInt(b)*10n);
        jobs.set(key(id),{buyer:actor,worker:null,budget:b,price:0n,deadline:c,status:1,spec_hash:a,proof:Buffer.alloc(32)});
        break;
      case 'bid': bids.set(key(id)+actor,a); break;
      case 'assign':
        if (bids.get(key(id)+a)!==b) throw new Error('Missing fixture bid.');
        move(fixtureEscrow,actor,(BigInt(job.budget)-BigInt(b))*10n);
        Object.assign(job,{worker:a,price:b,status:2});
        break;
      case 'offer_swarm': partners.set(key(id),{partner:a,fee:b,accepted:false,proof:Buffer.alloc(32)}); break;
      case 'accept_swarm': shard.accepted=true; break;
      case 'submit_swarm': shard.proof=a; break;
      case 'submit': Object.assign(job,{proof:a,status:3}); break;
      case 'settle': {
        if (job.status!==3 || !Buffer.from(job.proof).equals(Buffer.from(a))) throw new Error('Invalid fixture settlement.');
        const fee=BigInt(shard?.fee||0);
        move(fixtureEscrow,job.worker,(BigInt(job.price)-fee)*10n);
        if(fee)move(fixtureEscrow,shard.partner,fee*10n);
        job.status=4;
        break;
      }
      case 'refund_expired':
        if (![1,2].includes(job.status) || closeTime()<Number(job.deadline)) throw new Error('Invalid fixture refund.');
        move(fixtureEscrow,job.buyer,BigInt(job.price || job.budget)*10n);
        job.status=5;
        break;
      default: throw new Error('Unexpected fixture transaction.');
    }
  }

  server.getNetwork = async () => ({passphrase:Networks.TESTNET});
  server.getLatestLedger = async () => ({sequence:ledger,closeTime:closeTime()});
  server.getAccount = async address => new Account(address,String(sequences.get(address)||0n));
  server.prepareTransaction = async tx => tx;
  server.simulateTransaction = async tx => {
    const [fn,[id]] = decode(tx);
    let value;
    if (fn==='get_role') value=roles.get(id)||0;
    else if (fn==='get_job') value=jobs.get(key(id))||null;
    else if (fn==='get_swarm') value=partners.get(key(id))||null;
    else if (fn==='balance') value=balance(id);
    else throw new Error('Unexpected fixture simulation.');
    const contractValue = entry => nativeToScVal(entry);
    return {transactionData:{},result:{retval:contractValue(value)}};
  };
  server.getTransaction = async id => receipts.get(id) || {
    status:'NOT_FOUND',latestLedger:ledger,oldestLedger:1,latestLedgerCloseTime:closeTime(),
  };
  server.sendTransaction = async tx => {
    const fingerprint = hash(tx.hash());
    if (receipts.has(fingerprint)) return {status:'DUPLICATE'};
    const valid = tx.signatures.some(entry => Keypair.fromPublicKey(tx.source).verify(tx.hash(),entry.signature.value));
    if (!valid || BigInt(tx.sequence)!==(sequences.get(tx.source)||0n)+1n) return {status:'ERROR'};
    mutate(tx);
    sequences.set(tx.source,BigInt(tx.sequence));
    receipts.set(fingerprint,{status:'SUCCESS',ledger:++ledger,envelopeXdr:tx.toEnvelope()});
    return {status:'PENDING'};
  };
}

if (process.env.STELLAR_RPC_URL === fixtureRpc) {
  installStellarFixture();
  const transport = globalThis.fetch;
  const challenge = process.env.SYNTRA_TEST_OAUTH_CHALLENGE;
  globalThis.fetch = (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (challenge && url.href === 'https://oauth2.googleapis.com/token') {
      if (options.body.get('code') !== createHash('sha256').update(options.body.get('code_verifier')).digest('base64url')) throw new Error('Invalid fixture OAuth exchange.');
      return Promise.resolve(Response.json({access_token:'fixture-provider-token'}));
    }
    if (challenge && url.href === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return Promise.resolve(Response.json({sub:'test-subject-77',email:'oauth-user@relay.test',email_verified:true,name:'Provider Spectator'}));
    }
    if (!['localhost','127.0.0.1','::1'].includes(url.hostname)) throw new Error('Network requests are disabled in the Stellar test fixture.');
    return transport(input,options);
  };
}
