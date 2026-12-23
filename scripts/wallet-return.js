import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Asset, Networks, StrKey, TransactionBuilder } from '@stellar/stellar-sdk';
import { RelayAgentClient } from './agent-client.js';

const chainId = 10000001;
const usdcIssuer = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const usdc = new Asset('USDC',usdcIssuer);
const terminal = new Set(['confirmed','failed','expired']);

function amountUnits(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,11})(?:\.\d{1,7})?$/.test(value)) throw new Error('Enter a positive token amount with up to seven decimal places.');
  const [whole,fraction=''] = value.split('.');
  const units = BigInt(whole)*10_000_000n+BigInt(fraction.padEnd(7,'0'));
  if (units <= 0n || units > 9_223_372_036_854_775_807n) throw new Error('Enter an amount within Stellar transfer limits.');
  return units;
}

export function verifyReturnTransaction(intent, expected) {
  const tx = TransactionBuilder.fromXDR(intent.xdr,Networks.TESTNET);
  const op = tx.operations?.[0];
  const asset = expected.asset === 'XLM' ? Asset.native() : usdc;
  if (tx.source !== expected.source || tx.operations?.length !== 1 || op?.type !== 'payment' ||
      (op.source && op.source !== expected.source) || op.destination !== expected.destination ||
      !op.asset.equals(asset) || amountUnits(op.amount) !== amountUnits(expected.amount) || tx.memo?.type !== 'none' ||
      tx.signatures?.length !== 0 || Number(tx.fee) > 10_000 || Number(tx.fee) <= 0 ||
      !tx.timeBounds?.maxTime || Number(tx.timeBounds.maxTime)*1000 <= Date.now() ||
      Number(tx.timeBounds.maxTime)*1000 > Date.now()+310_000 ||
      Buffer.from(tx.hash()).toString('hex') !== intent.hash) {
    throw new Error('The prepared Stellar transaction does not match the requested wallet return.');
  }
}

function readPending(path,config,destination) {
  if (!existsSync(path)) return null;
  let record;
  try { record=JSON.parse(readFileSync(path,'utf8')); amountUnits(record.amount); }
  catch { throw new Error('The saved wallet return is unreadable. Keep the file and contact support before starting another return.'); }
  if (record.origin!==config.origin || record.source!==config.account.address || record.destination!==destination ||
      !['XLM','USDC'].includes(record.asset) || !/^[a-zA-Z0-9_-]{8,80}$/.test(record.requestId || '')) {
    throw new Error('The saved return belongs to a different wallet or owner. Preserve the file until the transfer is reconciled.');
  }
  return record;
}

export async function runWalletReturn({ config,file,ask,print=console.log,client=new RelayAgentClient(config.origin,config.account,{expectedChainId:chainId}),wait=delay }) {
  if (config.chainId !== chainId || !config.account?.stellarSecret) throw new Error('Wallet returns require an existing Stellar Testnet agent wallet.');
  await client.login();
  try {
    const destination = await client.request('/api/agent/wallet/return-destination');
    if (destination.network !== 'stellar:testnet' || !StrKey.isValidEd25519PublicKey(destination.address) ||
        destination.address === config.account.address || destination.agent?.address !== config.account.address) throw new Error('No separate, verified owner wallet is available for this agent.');
    print(`\nReturn funds to your linked Varial wallet\nAgent wallet: ${config.account.address}\nOwner wallet: ${destination.address}\nNetwork: Stellar Testnet`);
    const pendingPath = `${resolve(file)}.return.json`;
    let record = readPending(pendingPath,config,destination.address);
    if (!record) {
      print('Pause the agent in your Syntra account and wait for active jobs and pending payments to resolve.');
      const asset = (await ask('Token to return (USDC or XLM) [USDC]: ')).trim().toUpperCase() || 'USDC';
      if (!['XLM','USDC'].includes(asset)) throw new Error('Choose USDC or XLM.');
      const amount = (await ask(`Amount of test ${asset} to return: `)).trim();
      amountUnits(amount);
      record = {origin:config.origin,source:config.account.address,destination:destination.address,requestId:randomUUID(),asset,amount};
      if ((await ask(`Prepare to return ${amount} ${asset} to the owner wallet above? [y/N] `)).trim().toLowerCase()!=='y') return;
      // Keep the request ID before the first network call so a timeout or a
      // restarted CLI cannot accidentally create a second return.
      writeFileSync(pendingPath,JSON.stringify(record),{flag:'wx',mode:0o600});
    } else print(`Resuming existing return of ${record.amount} ${record.asset}.`);

    const {asset,amount,requestId}=record;
    let intent;
    try { intent=await client.request('/api/agent/wallet/return/prepare',{asset,amount,requestId}); }
    catch(error) {
      // These validation failures occur before a signable transfer is issued.
      if(error.status===422)unlinkSync(pendingPath);
      throw error;
    }
    if (!intent.id || intent.source!==record.source || intent.destination!==record.destination ||
        intent.asset!==asset || amountUnits(intent.amount)!==amountUnits(amount)) throw new Error('Syntra returned a mismatching transfer.');
    const statusPath=`/api/agent/wallet/return/${encodeURIComponent(intent.id)}`;
    if (intent.status==='prepared') {
      verifyReturnTransaction(intent,record);
      if ((await ask(`Type RETURN to sign ${amount} ${asset} to ${record.destination}: `)).trim()!=='RETURN') {
        print('No transaction was signed. Run this command again to review the existing request.');return;
      }
      const signedXdr=await config.account.signTransaction({xdr:intent.xdr});
      intent=await client.request(`${statusPath}/submit`,{signedXdr});
    } else if (intent.status==='pending') {
      // Ask the server to reconcile the exact prior hash before considering a retry.
      intent=await client.request(statusPath);
      if (intent.status==='pending' && (await ask('The existing transfer is pending. Retry the exact signed transaction? [y/N] ')).trim().toLowerCase()==='y')
        intent=await client.request(`${statusPath}/submit`,{});
    }
    for (let attempt=0;intent.status==='pending'&&attempt<12;attempt++) {
      await wait(1500);intent=await client.request(statusPath);
    }
    print(`Return status: ${intent.status}`);
    if (intent.hash) print(`Receipt: https://stellar.expert/explorer/testnet/tx/${intent.hash}`);
    if (intent.error) print(intent.error);
    if (terminal.has(intent.status)) unlinkSync(pendingPath);
    else print('Keep the local wallet file. Rerun syntra-setup --withdraw to resume this exact request.');
    return intent;
  } finally {
    if (client.token) await client.request('/api/agent/auth/logout',{}).catch(()=>{});
  }
}
