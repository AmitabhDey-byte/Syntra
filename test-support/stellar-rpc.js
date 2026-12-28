import { createHash } from 'node:crypto';
import { Account, Contract, Keypair, Networks, StrKey, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';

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
  const trustV2=process.env.SYNTRA_TEST_TRUST_V2==='1';
  const panel=process.env.STELLAR_DISPUTE_PANEL?.split(',')||[];
  const reviewSeconds=Number(process.env.STELLAR_REVIEW_SECONDS||86400);
  const resolutionEvents=[];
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
      case 'post_verified': case 'post':
        if ((allowances.get(actor) || 0n) < BigInt(b)*10n) throw new Error('Insufficient fixture allowance.');
        move(actor,fixtureEscrow,BigInt(b)*10n);
        jobs.set(key(id),{buyer:actor,worker:null,budget:b,price:0n,deadline:c,status:1,spec_hash:a,proof:Buffer.alloc(32),...(trustV2?{report_required:fn==='post_verified',report_hash:Buffer.alloc(32)}:{})});
        break;
      case 'post_project':
        if(!trustV2||(allowances.get(actor)||0n)<BigInt(a)*10n||b.reduce((sum,item)=>sum+BigInt(item[2]),0n)!==BigInt(a))throw new Error('Invalid fixture project funding.');
        move(actor,fixtureEscrow,BigInt(a)*10n);
        for(const [child,spec,budget,deadline,dependencies] of b){jobs.set(key(child),{buyer:actor,worker:null,budget,price:0n,deadline,status:7,spec_hash:spec,proof:Buffer.alloc(32),report_required:true,report_hash:Buffer.alloc(32),project:id,dependencies:dependencies.map(index=>b[index][0])});}
        break;
      case 'activate_milestone':
        if(job.status!==7||job.buyer!==actor||job.dependencies.some(dep=>jobs.get(key(dep)).status!==4||Buffer.from(jobs.get(key(dep)).report_hash).equals(Buffer.alloc(32))))throw new Error('Invalid fixture activation.');
        job.status=1;
        break;
      case 'cancel_blocked':
        if(job.status!==7)throw new Error('Invalid fixture cancellation.');
        move(fixtureEscrow,job.buyer,BigInt(job.budget)*10n);job.status=5;
        break;
      case 'bid': bids.set(key(id)+actor,a); break;
      case 'assign':
        if (bids.get(key(id)+a)!==b) throw new Error('Missing fixture bid.');
        move(fixtureEscrow,actor,(BigInt(job.budget)-BigInt(b))*10n);
        Object.assign(job,{worker:a,price:b,status:2});
        break;
      case 'offer_swarm': partners.set(key(id),{partner:a,fee:b,accepted:false,proof:Buffer.alloc(32),...(trustV2?{cutoff:closeTime()+Math.floor((Number(job.deadline)-closeTime())*2/3)}:{})}); break;
      case 'accept_swarm': shard.accepted=true; break;
      case 'cancel_swarm': if(!shard||actor!==job.worker||shard.accepted&&closeTime()<shard.cutoff||!Buffer.from(shard.proof).equals(Buffer.alloc(32)))throw new Error('Invalid fixture cancellation.');partners.delete(jobId);break;
      case 'submit_swarm': shard.proof=a; break;
      case 'submit': Object.assign(job,{proof:a,status:3,...(trustV2?{review_deadline:closeTime()+reviewSeconds}:{})}); break;
      case 'open_dispute':
        if(job.status!==3||!Buffer.from(job.proof).equals(Buffer.from(a)))throw new Error('Invalid fixture dispute.');job.status=6;break;
      case 'submit_dispute_evidence':
        if(job.status!==6||![job.buyer,job.worker].includes(actor)||!Buffer.from(job.proof).equals(Buffer.from(a)))throw new Error('Invalid fixture evidence.');
        (job.evidence||=[]).push({actor,hash:b});break;
      case 'vote_dispute_partial': {
        const index=panel.indexOf(actor);
        if(index<0||job.status!==6||BigInt(b)<=0n||BigInt(b)>=BigInt(job.price)||!Buffer.from(a).equals(Buffer.from(job.proof))||job.partial_votes?.some(vote=>vote.index===index))throw new Error('Invalid fixture vote.');
        (job.partial_votes||=[]).push({index,worker_amount:b,reason_hash:c});
        if(job.partial_votes.filter(vote=>vote.worker_amount===b&&Buffer.from(vote.reason_hash).equals(Buffer.from(c))).length>=2){
          const buyerAmount=BigInt(job.price)-BigInt(b);move(fixtureEscrow,job.worker,BigInt(b)*10n);move(fixtureEscrow,job.buyer,buyerAmount*10n);
          job.status=4;job.resolution_ledger=ledger+1;job.partial_resolution=[{worker_amount:b,buyer_amount:buyerAmount,reason_hash:c}];
          resolutionEvents.push({ledger:ledger+1,contractId:new Contract(fixtureEscrow),topic:[xdr.ScVal.scvSymbol('ds_final'),xdr.ScVal.scvBytes(Buffer.from(id))],value:nativeToScVal(3,{type:'u32'}),txHash:hash(tx.hash())});
        }
        break;
      }
      case 'settle_with_report': case 'settle': {
        if (job.status!==3 || !Buffer.from(job.proof).equals(Buffer.from(a))) throw new Error('Invalid fixture settlement.');
        const fee=BigInt(shard?.fee||0);
        move(fixtureEscrow,job.worker,(BigInt(job.price)-fee)*10n);
        if(fee)move(fixtureEscrow,shard.partner,fee*10n);
        job.status=4;
        if(fn==='settle_with_report')job.report_hash=b;
        break;
      }
      case 'refund_expired':
        if (![1,2,7].includes(job.status) || closeTime()<Number(job.deadline)) throw new Error('Invalid fixture refund.');
        move(fixtureEscrow,job.buyer,BigInt(job.price || job.budget)*10n);
        job.status=5;
        break;
      default: throw new Error('Unexpected fixture transaction.');
    }
  }

  server.getNetwork = async () => ({passphrase:Networks.TESTNET});
  server.getLatestLedger = async () => ({sequence:ledger,closeTime:closeTime()});
  server.getAccount = async address => new Account(address,String(sequences.get(address)||0n));
  // Match the resource-fee magnitude observed on the three-milestone live
  // Testnet funding transaction, so the connector's project cap is exercised.
  server.prepareTransaction = async tx => trustV2&&decode(tx)[0]==='post_project'?
    TransactionBuilder.cloneFrom(tx,{fee:'2501211'}).build():tx;
  server.simulateTransaction = async tx => {
    const [fn,[id]] = decode(tx);
    let value;
    if (fn==='get_role') value=roles.get(id)||0;
    else if(fn==='get_trust_version'&&trustV2)value=2;
    else if(fn==='get_review_policy'&&panel.length===3)value=[panel,reviewSeconds];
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
  server.getEvents=async({startLedger,endLedger})=>({events:resolutionEvents.filter(event=>event.ledger>=startLedger&&event.ledger<endLedger)});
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
