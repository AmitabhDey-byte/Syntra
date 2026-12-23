import {setTimeout as delay} from 'node:timers/promises';
import {Networks,TransactionBuilder,scValToNative,xdr} from '@stellar/stellar-sdk';

const passphrase=Networks.TESTNET;
const hashOf=tx=>`0x${Buffer.from(tx.hash()).toString('hex')}`;

function envelopeFields(tx) {
  return {source:tx.source,sequence:tx.sequence,expiresAt:Number(tx.timeBounds?.maxTime)*1000};
}

export function createStellarTransactions(server,store,accounts,{wait=delay}={}) {
  const {operations,deployment}=store.state;
  const queues=new Map();
  const legacyEnvelopes=new WeakMap();

  function withWallet(id,task) {
    const next=(queues.get(id)||Promise.resolve()).catch(()=>{}).then(task);
    queues.set(id,next);
    next.finally(()=>{if(queues.get(id)===next)queues.delete(id);}).catch(()=>{});
    return next;
  }

  async function captureEnvelope(tx) {
    const ledger=await server.getLatestLedger();
    return {...envelopeFields(tx),firstLedger:ledger.sequence};
  }

  async function inspectEnvelope(hash,{expiresAt,firstLedger}={}) {
    const result=await server.getTransaction(hash.replace(/^0x/,''));
    if(result.status==='SUCCESS'||result.status==='FAILED'){
      if(!Number.isSafeInteger(result.ledger)||result.ledger<=0)throw new Error('Stellar RPC returned an invalid transaction ledger.');
      const success=result.status==='SUCCESS';
      if(!result.envelopeXdr)throw new Error('Stellar RPC returned a transaction without its envelope.');
      const tx=TransactionBuilder.fromXDR(result.envelopeXdr.toXDR('base64'),passphrase);
      if(hashOf(tx)!==`0x${hash.replace(/^0x/,'').toLowerCase()}`)throw new Error('Stellar RPC returned a different transaction envelope.');
      return {status:success?'confirmed':'failed',receipt:{
        status:success?'success':'reverted',transactionHash:hash,blockNumber:result.ledger,from:tx?.source||null,
        to:deployment.escrow||null,contractAddress:deployment.escrow||null,gasUsed:0n,
        returnValue:result.returnValue?scValToNative(result.returnValue):null,
      },returnValueXdr:result.returnValue?.toXDR('base64')||null};
    }
    if(result.status!=='NOT_FOUND')throw new Error('Stellar RPC returned an unknown transaction status.');
    if(Number.isSafeInteger(expiresAt)&&expiresAt>0&&Number(result.latestLedgerCloseTime)*1000>expiresAt){
      const oldest=Number(result.oldestLedger), latest=Number(result.latestLedger);
      const covered=Number.isSafeInteger(firstLedger)&&firstLedger>0&&Number.isSafeInteger(oldest)&&oldest>0&&
        Number.isSafeInteger(latest)&&latest>firstLedger&&oldest<=latest&&oldest<=firstLedger+1;
      return {status:covered?'expired':'reconciliation-required',receipt:null};
    }
    return {status:'pending',receipt:null};
  }

  const receiptFor=async hash=>(await inspectEnvelope(hash)).receipt;

  async function sendExternal(raw) {
    await store.flush?.({requireWriter:true});
    const tx=TransactionBuilder.fromXDR(raw,passphrase);
    const result=await server.sendTransaction(tx);
    if(!['PENDING','DUPLICATE'].includes(result.status))throw new Error('Stellar RPC did not accept the submission.');
    const hash=hashOf(tx);
    if(result.hash&&result.hash.toLowerCase().replace(/^0x/,'')!==hash.slice(2))throw new Error('Stellar RPC returned a different submission hash.');
    return hash;
  }

  function entryEnvelope(entry) {
    if(entry.source)return entry;
    let fields=legacyEnvelopes.get(entry);
    if(!fields){
      fields={...envelopeFields(TransactionBuilder.fromXDR(entry.raw,passphrase)),firstLedger:entry.firstLedger};
      legacyEnvelopes.set(entry,fields);
    }
    return fields;
  }

  // A promise queue cannot guard a sequence after an ambiguous RPC response
  // or across a restart. Keep the hold in the same envelope records as recovery.
  async function requireWalletSequence(id) {
    const source=accounts[id].address;
    const outstanding=[...Object.values(operations),...Object.values(store.state.paymentReservations||{})]
      .filter(entry=>entry.raw&&!['confirmed','failed','expired','settled','released'].includes(entry.status||entry.state))
      .map(entryEnvelope).filter(entry=>entry.source===source);
    if(!outstanding.length)return;
    const account=await server.getAccount(source);
    const {closeTime}=await server.getLatestLedger();
    const used=BigInt(account.sequenceNumber());
    if(outstanding.some(entry=>BigInt(entry.sequence)>used&&
      (!entry.expiresAt||!(Number(closeTime)*1000>entry.expiresAt)))){
      throw new Error('This Stellar wallet has a signed transaction awaiting ledger reconciliation.');
    }
  }

  function confirmedResult(entry) {
    const returned=entry.returnValueXdr?scValToNative(xdr.ScVal.fromXDR(entry.returnValueXdr,'base64')):null;
    return {tx:entry.hash,block:entry.block,address:returned,returnValue:returned};
  }

  async function checkpointOutcome(entry,outcome) {
    if(!['confirmed','failed','expired'].includes(outcome.status))return;
    Object.assign(entry,{status:outcome.status,block:outcome.receipt?.blockNumber||null,returnValueXdr:outcome.returnValueXdr||null});
    store.save();
    await store.flush?.({requireWriter:true});
  }

  function transact(key,id,build) {
    return withWallet(id,async()=>{
      let entry=operations[key];
      if(entry?.status==='confirmed'){
        await store.flush?.({requireWriter:true});
        return confirmedResult(entry);
      }
      if(entry?.status==='failed')throw new Error(`Stellar transaction failed: ${entry.hash}`);
      let status=entry?.status;
      if(entry&&status!=='expired'){
        const outcome=await inspectEnvelope(entry.hash,entryEnvelope(entry));
        await checkpointOutcome(entry,outcome);
        status=outcome.status;
        if(status==='confirmed')return confirmedResult(entry);
        if(status==='failed')throw new Error(`Stellar transaction failed: ${entry.hash}`);
      }
      if(!entry||status==='expired'){
        await requireWalletSequence(id);
        const tx=await build(accounts[id].address);
        tx.sign(accounts[id].keypair);
        const previous=entry?[...(entry.previous||[]),entry.hash]:[];
        entry=operations[key]={...await captureEnvelope(tx),hash:hashOf(tx),raw:tx.toXDR(),status:'signed',previous};
        store.save();
      }
      const validity=entryEnvelope(entry);
      if(status==='reconciliation-required'||(validity.expiresAt&&Date.now()>validity.expiresAt)){
        throw new Error(`Stellar transaction requires ledger reconciliation: ${entry.hash}`);
      }
      let sendError;
      try{await sendExternal(entry.raw);}catch(error){sendError=error;}
      for(let i=0;i<(sendError?1:46);i++){
        if(i)await wait(1000);
        const outcome=await inspectEnvelope(entry.hash,validity);
        if(outcome.status==='pending')continue;
        await checkpointOutcome(entry,outcome);
        if(outcome.status==='confirmed')return confirmedResult(entry);
        if(outcome.status==='failed')throw new Error(`Stellar transaction failed: ${entry.hash}`);
        break;
      }
      throw new Error(`Stellar transaction awaiting confirmation: ${entry.hash}`,{cause:sendError});
    });
  }

  return {withWallet,requireWalletSequence,captureEnvelope,inspectEnvelope,receiptFor,sendExternal,transact};
}
