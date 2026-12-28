import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Address, Asset, Contract, Horizon, Keypair, Networks, Operation, StrKey, TransactionBuilder, nativeToScVal, scValToNative, rpc, xdr } from '@stellar/stellar-sdk';
import { agents } from './config.js';
import { createStellarTransactions } from './stellar-transactions.js';

const passphrase = Networks.TESTNET;
const addr = value => new Address(value).toScVal();
const uint = value => nativeToScVal(Number(value), {type:'u32'});
const u64 = value => nativeToScVal(BigInt(value), {type:'u64'});
const amount = value => nativeToScVal(BigInt(value), {type:'i128'});
const bytes = value => xdr.ScVal.scvBytes(typeof value === 'string' ? Buffer.from(value.replace(/^0x/,''),'hex') : Buffer.from(value));
const vector = values => xdr.ScVal.scvVec(values);
const hex = value => `0x${Buffer.from(value).toString('hex')}`;
const usdcAsset = new Asset('USDC','GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
const demoTargets = agents.filter(agent=>['Buyer','Specialist'].includes(agent.role))
  .map(agent=>({id:agent.id,target:agent.role==='Buyer'?700000:100000}));

/** Seed only wallet balance deficits. The independent marketplace must remain
 * available if optional demonstration funding is unavailable. All amounts
 * here use the market's six-decimal atomic representation. */
export async function fundStellarDemo({enabled,usdc,deployment,prepare,balance,transfer,save}) {
  if(deployment.funded)return {status:'ready'};
  if(!enabled)return {status:'not-requested'};
  try {
    for(const agent of agents)await prepare(agent.id);
    if(usdc){
      const balances=await Promise.all(demoTargets.map(async({id,target})=>({id,target,current:await balance(id)})));
      if(balances.some(({current})=>!Number.isSafeInteger(current)||current<0))throw new Error('Could not establish demo wallet balances.');
      const topups=balances.map(({id,target,current})=>({id,amount:Math.max(0,target-current)})).filter(entry=>entry.amount>0);
      const required=topups.reduce((sum,entry)=>sum+entry.amount,0);
      if(required){
        const available=await balance('operator');
        if(!Number.isSafeInteger(available)||available<required)return {status:'paused',reason:'insufficient-operator-balance',required,available};
        for(const {id,amount} of topups)await transfer(id,amount);
        for(const {id,target} of balances){
          const confirmed=await balance(id);
          if(!Number.isSafeInteger(confirmed)||confirmed<target)return {status:'paused',reason:'demo-topup-not-confirmed'};
        }
      }
    }
    deployment.funded=true;save();
    return {status:'ready'};
  }catch(error){
    console.warn('[stellar demo funding]',error.shortMessage||error.message);
    return {status:'paused',reason:'demo-funding-unavailable'};
  }
}

export function stellarAccounts(secret,veraSecret) {
  const operator = Keypair.fromSecret(secret);
  const account = keypair => ({ address:keypair.publicKey(), keypair });
  const wallets={ operator:account(operator), ...Object.fromEntries(agents.map(agent => [agent.id, account(Keypair.fromRawEd25519Seed(
    createHmac('sha256', operator.rawSecretKey()).update(`syntra-stellar-testnet:${agent.id}`).digest()))])) };
  if(veraSecret){const vera=account(Keypair.fromSecret(veraSecret));if(Object.entries(wallets).some(([id,wallet])=>id!=='vera'&&wallet.address===vera.address))throw new Error('Vera must use a distinct service wallet.');wallets.vera=vera;}
  return wallets;
}

export async function createStellarChain(config, store, { deploymentOnly = false } = {}) {
  const {deployment}=store.state;
  if (config.requireExistingEscrow && !deployment.escrow) {
    throw new Error('This service requires a pre-existing escrow in its authoritative market journal.');
  }
  if(config.stellarEscrow && deployment.escrow && config.stellarEscrow!==deployment.escrow)throw new Error('Configured Stellar escrow conflicts with persisted market.');
  const server = new rpc.Server(config.rpc);
  const network = await server.getNetwork();
  if (network.passphrase !== passphrase) throw new Error('Configured Stellar RPC does not serve Testnet.');
  const accounts = stellarAccounts(config.stellarSecret,config.stellarVeraSecret);
  if (deployment.operator && deployment.operator !== accounts.operator.address) throw new Error('Saved Stellar state belongs to a different operator.');
  if (deployment.token && deployment.token !== config.stellarAsset) throw new Error('Saved Stellar market has a different settlement asset.');
  deployment.operator = accounts.operator.address;
  deployment.token = config.stellarAsset;
  const transactions=createStellarTransactions(server,store,accounts);
  async function ensureAccount(address) {
    try { return await server.getAccount(address); }
    catch (error) {
      if (!config.stellarFundDemo) throw new Error(`Fund Stellar Testnet account ${address} with XLM before starting.`,{cause:error});
      const response = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(address)}`,{signal:AbortSignal.timeout(30000)});
      if(!response.ok)throw new Error(`Friendbot could not fund ${address} (${response.status}).`);
      return server.getAccount(address);
    }
  }
  async function build(address, operation, soroban = true) {
    const account = await server.getAccount(address);
    const tx = new TransactionBuilder(account,{fee:'1000',networkPassphrase:passphrase}).addOperation(operation).setTimeout(120).build();
    return soroban ? server.prepareTransaction(tx) : tx;
  }
  const transact=(key,id,operation,soroban=true)=>transactions.transact(key,id,address=>build(address,operation,soroban));
  async function read(contract, fn, args) {
    const source=await server.getAccount(accounts.operator.address);
    const tx=new TransactionBuilder(source,{fee:'100',networkPassphrase:passphrase}).addOperation(new Contract(contract).call(fn,...args)).setTimeout(30).build();
    const sim=await server.simulateTransaction(tx);
    if(!rpc.Api.isSimulationSuccess(sim)||!sim.result)throw new Error(`Stellar contract read failed: ${fn}`);
    return scValToNative(sim.result.retval);
  }
  function encodeCall(actor, contract, fn, args) {
    if(contract==='token') {
      if(fn==='approve')return new Contract(deployment.token).call('approve',addr(actor),addr(args[0]),amount(BigInt(args[1])*10n),uint(lastLedger+2000));
      if(fn==='transfer')return new Contract(deployment.token).call('transfer',addr(actor),addr(args[0]),amount(BigInt(args[1])*10n));
      throw new Error(`Unsupported Stellar token action ${fn}`);
    }
    const id=fn==='enrollParticipant'?null:bytes(args[0]);
    const map={post:()=>['post',[id,bytes(args[1]),amount(args[2]),u64(args[3])]],postVerified:()=>['post_verified',[id,bytes(args[1]),amount(args[2]),u64(args[3])]],bid:()=>['bid',[id,amount(args[1])]],
      postProject:()=>['post_project',[id,amount(args[1]),vector(args[2].map(([child,spec,budget,deadline,dependencies])=>vector([bytes(child),bytes(spec),amount(budget),u64(deadline),vector(dependencies.map(uint))])))]],
      activateMilestone:()=>['activate_milestone',[id]],cancelMilestone:()=>['cancel_blocked',[id]],
      assign:()=>['assign',[id,addr(args[1]),amount(args[2])]],offerSwarm:()=>['offer_swarm',[id,addr(args[1]),amount(args[2])]],
      acceptSwarm:()=>['accept_swarm',[id]],cancelSwarm:()=>['cancel_swarm',[id]],submitSwarm:()=>['submit_swarm',[id,bytes(args[1])]],submit:()=>['submit',[id,bytes(args[1])]],
      settle:()=>['settle',[id,bytes(args[1])]],settleWithReport:()=>['settle_with_report',[id,bytes(args[1]),bytes(args[2])]],openDispute:()=>['open_dispute',[id,bytes(args[1])]],refundExpired:()=>['refund_expired',[id]],
      disputeEvidence:()=>['submit_dispute_evidence',[id,bytes(args[1]),bytes(args[2])]],
      voteDispute:()=>['vote_dispute',[id,bytes(args[1]),uint(args[2])]],voteDisputePartial:()=>['vote_dispute_partial',[id,bytes(args[1]),amount(args[2]),bytes(args[3])]],
      enrollParticipant:()=>['enroll',[uint(args[0]),u64(args[1]),bytes(args[2])]]};
    const [name,values]=map[fn]();
    return new Contract(deployment.escrow).call(name,addr(actor),...values);
  }
  let lastLedger=(await server.getLatestLedger()).sequence;
  async function operationFor(actor,contract,fn,args){
    if(contract==='token'&&fn==='approve')lastLedger=(await server.getLatestLedger()).sequence;
    return encodeCall(actor,contract,fn,args);
  }
  const balanceAddress = async address=>Number(BigInt(await read(deployment.token,'balance',[addr(address)]))/10n);
  const balance=id=>balanceAddress(accounts[id].address);
  async function token(key,id,fn,args){return transact(key,id,await operationFor(accounts[id].address,'token',fn,args));}
  async function escrow(key,id,fn,args){return transact(key,id,await operationFor(accounts[id].address,'escrow',fn,args));}

  await ensureAccount(accounts.operator.address);
  let horizon;
  const officialUsdc=deployment.token===usdcAsset.contractId(passphrase);
  async function prepareWallet(id,{trustline=officialUsdc}={}){
    const address=accounts[id].address;
    await ensureAccount(address);
    if(trustline){
      horizon ||= new Horizon.Server('https://horizon-testnet.stellar.org');
      const account=await horizon.loadAccount(address);
      if(!account.balances.some(line=>line.asset_code==='USDC'&&line.asset_issuer===usdcAsset.issuer)){
        if(!config.stellarFundDemo)throw new Error(`Stellar Testnet wallet ${id} requires a USDC trustline.`);
        await transact(`trust:${id}`,id,Operation.changeTrust({asset:usdcAsset}),false);
      }
    }
  }
  if(config.marketJournalId&&config.stellarEscrow&&!deployment.escrow)throw new Error('A new named market journal must bootstrap its own escrow. Retain the original journal for an existing configured contract.');
  if(config.stellarEscrow)deployment.escrow=config.stellarEscrow;
  if(!deployment.escrow){
    if (!config.disputePanel) throw new Error('Configure STELLAR_DISPUTE_PANEL before deploying a new Stellar escrow.');
    if (config.disputePanel.some(member=>Object.values(accounts).some(account=>account.address===member))) {
      throw new Error('Dispute panel wallets must be separate from all market and service wallets.');
    }
    const wasm=await readFile(new URL('../contracts/stellar/target/wasm32v1-none/release/syntra_escrow.wasm',import.meta.url))
      .catch(()=>readFile(new URL('../artifacts/syntra_escrow.wasm',import.meta.url)));
    const wasmHash=createHash('sha256').update(wasm).digest();
    await transact(`deploy:wasm:${wasmHash.toString('hex')}`,'operator',Operation.uploadContractWasm({wasm}));
    const role=title=>vector(agents.filter(agent=>agent.role===title).map(agent=>addr(accounts[agent.id].address)));
    const args=[addr(deployment.token),addr(accounts.operator.address),bytes(accounts.operator.keypair.rawPublicKey()),addr(accounts.vera.address),
      vector([role('Buyer'),role('Specialist')]),vector([vector(config.disputePanel.map(addr)),u64(config.reviewSeconds)])];
    const policy = {panel:config.disputePanel,reviewSeconds:config.reviewSeconds};
    if (deployment.pendingReviewPolicy && JSON.stringify(deployment.pendingReviewPolicy)!==JSON.stringify(policy)) {
      throw new Error('Pending escrow deployment belongs to a different review policy.');
    }
    deployment.pendingReviewPolicy = policy;
    store.save();
    const deployed=await transact('deploy:escrow','operator',Operation.createCustomContract({address:new Address(accounts.operator.address),wasmHash,salt:randomBytes(32),constructorArgs:args}));
    if(!StrKey.isValidContract(deployed.returnValue))throw new Error('Stellar deployment did not return a contract address.');
    deployment.escrow=deployed.returnValue;deployment.escrowTx=deployed.tx;deployment.trustVersion=2;store.save();
  }
  await read(deployment.escrow,'get_role',[addr(accounts.atlas.address)]);
  let trustVersion;
  try{trustVersion=Number(await read(deployment.escrow,'get_trust_version',[]));}
  catch(error){if(deployment.trustVersion===2||config.requireTrustV2)throw error;trustVersion=1;}
  if(![1,2].includes(trustVersion)||(deployment.trustVersion===2||config.requireTrustV2)&&trustVersion!==2)throw new Error('Unexpected Stellar escrow trust protocol.');
  if(config.stellarVeraSecret&&(trustVersion!==2||await read(deployment.escrow,'get_verifier',[])!==accounts.vera.address))throw new Error('Configured Vera wallet differs from the escrow verifier. Use a fresh Trust V2 deployment with the correct verifier.');
  deployment.trustVersion=trustVersion;
  if (config.disputePanel || deployment.reviewPolicy || deployment.pendingReviewPolicy) {
    const [panel,period] = await read(deployment.escrow,'get_review_policy',[]);
    const policy={panel,reviewSeconds:Number(period)};
    const expected=config.disputePanel?{panel:config.disputePanel,reviewSeconds:config.reviewSeconds}:deployment.reviewPolicy || deployment.pendingReviewPolicy;
    if (JSON.stringify(policy)!==JSON.stringify(expected)) throw new Error('The deployed escrow review policy differs from this market configuration.');
    deployment.reviewPolicy=policy;
    delete deployment.pendingReviewPolicy;
  }
  deployment.swarmSupport=true;deployment.externalSupport=true;store.save();
  if (deploymentOnly) {
    await store.flush?.({requireWriter:true});
    return { deployment };
  }
  // Vera and Index are used by independent agents even with the demo paused.
  await prepareWallet('vera',{trustline:false});
  let indexReady=false;
  try{await prepareWallet('index');indexReady=true;}
  catch(error){console.warn('[stellar index unavailable]',error.shortMessage||error.message);}
  const demoFunding=await fundStellarDemo({enabled:config.stellarFundDemo,usdc:officialUsdc,deployment,
    prepare:async id=>{
      if(id==='vera'||id==='index'&&indexReady)return;
      await prepareWallet(id);
      if(id==='index')indexReady=true;
    },balance,transfer:(id,value)=>token(`fund:${id}`,'operator','transfer',[accounts[id].address,BigInt(value)]),
    save:()=>store.save()});
  if(demoFunding.status==='paused')console.warn('[stellar demo funding paused]',JSON.stringify(demoFunding));
  else console.log('[stellar demo funding]',demoFunding.status);
  return {config,accounts,deployment,balance,balanceAddress,token,escrow,...transactions,close(){},supportsSwarm:true,supportsExternal:true,supportsTrustV2:trustVersion===2,demoFunding,indexReady,
    async ledgerTime(){return Number((await server.getLatestLedger()).closeTime);},
    async escrowBalanceStroops(){return BigInt(await read(deployment.token,'balance',[addr(deployment.escrow)]));},
    publicClient:{getTransactionReceipt:({hash})=>transactions.receiptFor(hash),getTransactionCount:async({address})=>BigInt((await server.getAccount(address)).sequenceNumber())},
    async enrollment(address,roles,expires){const permit=vector([addr(deployment.escrow),addr(address),uint(roles),u64(expires)]).toXDR();return Buffer.from(accounts.operator.keypair.sign(permit)).toString('hex');},
    async participant(address){const r=Number(await read(deployment.escrow,'get_role',[addr(address)]));return {buyer:!!(r&1),specialist:!!(r&2),external:!!(r&4),suspended:!!(r&8)};},
    async prepareExternal(address,contract,fn,args){const tx=await build(address,await operationFor(address,contract,fn,args));const {expiresAt,firstLedger}=await transactions.captureEnvelope(tx);return {network:'stellar:testnet',chainId:config.chainId,xdr:tx.toXDR(),nonce:tx.sequence,expiresAt,firstLedger,hash:hex(tx.hash())};},
    async validateExternal(raw,expected,address){const signed=TransactionBuilder.fromXDR(raw,passphrase);const unsigned=TransactionBuilder.fromXDR(expected.xdr,passphrase);
      if(signed.source!==address||hex(signed.hash())!==hex(unsigned.hash())||!signed.signatures.some(sig=>Keypair.fromPublicKey(address).verify(signed.hash(),sig.signature.value)))throw new Error('Signed Stellar transaction does not match prepared action.');return hex(signed.hash());},
    async job(key){const j=await read(deployment.escrow,'get_job',[bytes(key)]);if(!j)return {status:0};return {buyer:j.buyer,worker:j.worker||null,budget:Number(j.budget),price:Number(j.price),deadline:Number(j.deadline),status:Number(j.status),specHash:hex(j.spec_hash),proof:hex(j.proof),
      reviewDeadline:Number(j.review_deadline||0),payVotes:Number(j.pay_votes||0),refundVotes:Number(j.refund_votes||0),resolutionLedger:Number(j.resolution_ledger||0),
      reportRequired:j.report_required===true,reportHash:j.report_required?hex(j.report_hash):null,
      evidence:(j.evidence||[]).map(item=>({actor:item.actor,hash:hex(item.hash)})),partialVotes:(j.partial_votes||[]).map(item=>({index:Number(item.index),workerAmount:Number(item.worker_amount),reasonHash:hex(item.reason_hash)})),
      partialResolution:j.partial_resolution?.length?{workerAmount:Number(j.partial_resolution[0].worker_amount),buyerAmount:Number(j.partial_resolution[0].buyer_amount),reasonHash:hex(j.partial_resolution[0].reason_hash)}:null,
      project:j.project?hex(j.project):null,dependencies:(j.dependencies||[]).map(hex)};},
    async disputeReceipt(key,job) {
      const startLedger=job.resolutionLedger;
      const verdict=job.status===4?(job.partialResolution?3:1):job.status===5?2:0;
      if (!verdict || !Number.isSafeInteger(startLedger) || startLedger<=0) return null;
      const topics=[xdr.ScVal.scvSymbol('ds_final'),bytes(key)].map(topic=>topic.toXDR('base64'));
      const {events}=await server.getEvents({startLedger,endLedger:startLedger+1,filters:[{type:'contract',contractIds:[deployment.escrow],topics:[topics]}],limit:2});
      const matching=events.filter(event=>event.contractId?.contractId()===deployment.escrow &&
        event.ledger===startLedger && event.topic.length===topics.length &&
        event.topic.every((topic,i)=>topic.toXDR('base64')===topics[i]) &&
        scValToNative(event.value)===verdict && /^[a-f0-9]{64}$/i.test(event.txHash));
      if (matching.length!==1) return null;
      const receipt=await transactions.receiptFor(`0x${matching[0].txHash}`);
      return receipt?.status==='success' && receipt.blockNumber===startLedger ? receipt : null;
    },
    async swarm(key){const s=await read(deployment.escrow,'get_swarm',[bytes(key)]);return s ? {...s,fee:Number(s.fee),proof:hex(s.proof),cutoff:s.cutoff?Number(s.cutoff):null}:null;},
  };
}
