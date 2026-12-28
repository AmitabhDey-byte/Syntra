import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Account,Address,Contract,Networks,StrKey,TransactionBuilder,rpc,scValToNative,xdr } from '@stellar/stellar-sdk';

const amount = value => {
  if(typeof value==='bigint'&&value>=0n)return value;
  if(Number.isSafeInteger(value)&&value>=0)return BigInt(value);
  throw new Error('Invalid escrow amount.');
};
const statuses={open:1,assigned:2,submitted:3,settled:4,refunded:5,disputed:6,blocked:7};
const pending=new Set(['prepared','queued','broadcast','retrying']);

export async function auditEscrow(journal, reader) {
  const {deployment,seq,jobs}=journal;
  if(journal.protocol!==1||!Number.isSafeInteger(seq)||!Array.isArray(jobs)||!deployment?.escrow)throw new Error('Invalid authoritative market checkpoint.');
  const keys=new Set();
  for(const job of jobs){
    if(!/^0x[0-9a-f]{64}$/.test(job.key)||keys.has(job.key)||!(job.status in statuses)&&!['preparing','skipped'].includes(job.status))throw new Error('Invalid job in market checkpoint.');
    keys.add(job.key);
  }
  const balanceBefore=amount(await reader.balance());
  const details=[];
  let expected=0n;
  for(let index=0;index<jobs.length;index+=3){
    const batch=await Promise.all(jobs.slice(index,index+3).map(async job=>{
      const expectedStatus=statuses[job.status]??0;
      const chain=await reader.job(job.key);
      const status=Number(chain?.status??0);
      const issues=[];
      if(status!==expectedStatus)issues.push('state-mismatch');
      let held=0n;
      if([1,7].includes(status))held=amount(chain.budget);
      if([2,3,6].includes(status))held=amount(chain.price);
      if(chain){
        if(chain.budget!==undefined&&amount(chain.budget)!==amount(job.budget))issues.push('budget-mismatch');
        if(chain.price!==undefined&&amount(chain.price)!==amount(job.price??0))issues.push('price-mismatch');
        if(job.proof&&job.proof!==chain.proof)issues.push('proof-mismatch');
        if([4,5].includes(status)){
          const hash=job.transactions?.[status===4?'settle':'refund'];
          if(!/^0x[a-f0-9]{64}$/.test(hash??'')||!await reader.confirmed(hash,job.key,status))issues.push('terminal-receipt-unverified');
        }
      }
      return {job:job.key,number:job.number??null,journalStatus:job.status,chainStatus:status,reviewDeadline:Number(chain?.review_deadline??0),held:held.toString(),issues};
    }));
    for(const item of batch){details.push(item);expected+=BigInt(item.held)*10n;}
  }
  const balanceAfter=amount(await reader.balance());
  const agentActions=Object.values(journal.agentIntents??{}).filter(intent=>pending.has(intent.status)||intent.financialUncertain||intent.bidReceiptPending).length;
  const reservations=Object.values(journal.financialCommitments??{}).filter(entry=>entry.phase==='reserved').length;
  const datasetPayments=Object.values(journal.paymentReservations??{}).filter(entry=>['reserved','pending'].includes(entry.state)||entry.state==='settled'&&!entry.finalized).length;
  const operatorTransactions=Object.values(journal.operations??{}).filter(entry=>!['confirmed','failed','expired'].includes(entry.status)).length;
  const balancesMatch=balanceBefore===balanceAfter&&balanceAfter===expected;
  const jobsMatch=details.every(job=>job.issues.length===0);
  return {escrow:deployment.escrow,journalSequence:seq,balancesMatch,jobsMatch,
    expectedStroops:expected.toString(),balanceBeforeStroops:balanceBefore.toString(),balanceAfterStroops:balanceAfter.toString(),
    pending:{agentActions,reservations,datasetPayments,operatorTransactions},jobs:details,
    escrowDrained:balancesMatch&&jobsMatch&&balanceAfter===0n&&details.every(job=>[0,4,5].includes(job.chainStatus))&&
      !agentActions&&!reservations&&!datasetPayments&&!operatorTransactions};
}

async function run(file) {
  if(!file)throw new Error('Usage: node scripts/audit-stellar-escrow.js path/to/authoritative-journal.json');
  const journal=JSON.parse(readFileSync(file,'utf8'));
  const {escrow,token,operator}=journal.deployment??{};
  if(!StrKey.isValidContract(escrow)||!StrKey.isValidContract(token)||!StrKey.isValidEd25519PublicKey(operator))throw new Error('The checkpoint must name the escrow, settlement asset and public Stellar operator.');
  const server=new rpc.Server('https://soroban-testnet.stellar.org',{timeout:10_000});
  if((await server.getNetwork()).passphrase!==Networks.TESTNET)throw new Error('Audit is Testnet-only.');
  const source=await server.getAccount(operator);
  async function read(address,fn,args){
    // Each simulation gets its own copy of the public account sequence.
    const account=new Account(source.accountId(),source.sequenceNumber());
    const tx=new TransactionBuilder(account,{fee:'1000',networkPassphrase:Networks.TESTNET})
      .addOperation(new Contract(address).call(fn,...args)).setTimeout(30).build();
    const result=await server.simulateTransaction(tx);
    if(!rpc.Api.isSimulationSuccess(result)||!result.result)throw new Error(`Stellar read failed for ${fn}.`);
    return scValToNative(result.result.retval);
  }
  const report=await auditEscrow(journal,{
    balance:()=>read(token,'balance',[new Address(escrow).toScVal()]),
    async job(key){
      const job=await read(escrow,'get_job',[xdr.ScVal.scvBytes(Buffer.from(key.slice(2),'hex'))]);
      return job?{...job,proof:`0x${Buffer.from(job.proof).toString('hex')}`}:null;
    },
    async confirmed(hash,key,status){
      const response=await fetch(`https://horizon-testnet.stellar.org/transactions/${hash.slice(2)}`,{signal:AbortSignal.timeout(10_000),redirect:'error'});
      if(!response.ok)return false;
      const receipt=await response.json();
      if(receipt.successful!==true||receipt.hash!==hash.slice(2))return false;
      const envelope=TransactionBuilder.fromXDR(receipt.envelope_xdr,Networks.TESTNET);
      if(`0x${Buffer.from(envelope.hash()).toString('hex')}`!==hash)return false;
      const tx=envelope.innerTransaction||envelope;
      const methods=status===4?['settle','settle_with_report','vote_dispute','vote_dispute_partial']:['refund_expired','reject','cancel_blocked','vote_dispute'];
      return tx.operations.some(operation=>{
        if(operation.type!=='invokeHostFunction'||operation.func.type!=='hostFunctionTypeInvokeContract')return false;
        const invocation=operation.func.invokeContract;
        return Address.fromScAddress(invocation.contractAddress).toString()===escrow&&methods.includes(invocation.functionName.toString())&&
          invocation.args[1]?.toXDR('hex')===xdr.ScVal.scvBytes(Buffer.from(key.slice(2),'hex')).toXDR('hex');
      });
    },
  });
  console.log(JSON.stringify(report,null,2));
  if(!report.escrowDrained)process.exitCode=2;
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{await run(process.argv[2]);}
  catch{console.error('Escrow audit could not be completed. Check the protected journal file and Testnet RPC availability.');process.exitCode=1;}
}
