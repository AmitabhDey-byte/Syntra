import { encodeFunctionData, isAddress, isAddressEqual } from 'viem';
import { x402Client } from '@x402/core/client';
import { x402Facilitator } from '@x402/core/facilitator';
import {
  decodePaymentRequiredHeader, decodePaymentResponseHeader, decodePaymentSignatureHeader,
  encodePaymentRequiredHeader, encodePaymentResponseHeader, encodePaymentSignatureHeader,
} from '@x402/core/http';
import { toClientEvmSigner, toFacilitatorEvmSigner } from '@x402/evm';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { registerExactEvmScheme } from '@x402/evm/exact/facilitator';

export function makePayments(chain, store, origin, findJob, onExternalPayment, finance) {
  const { config, publicClient } = chain;
  const network = `eip155:${config.chainId}`;
  const operator = chain.accounts.operator.address;
  const clients = new Map();
  let pendingSettlement = Promise.resolve();
  const write = ({ address, abi, functionName, args }) => {
    const data = encodeFunctionData({ abi, functionName, args });
    return chain.transact(`x402:${args[5]}`, 'operator', { to: address, data }).then(result => result.tx);
  };
  const facilitator = new x402Facilitator();
  registerExactEvmScheme(facilitator, {
    networks: network,
    signer: toFacilitatorEvmSigner({
      address: operator,
      readContract: publicClient.readContract,
      verifyTypedData: publicClient.verifyTypedData,
      writeContract: write,
      sendTransaction: request => chain.wallet('operator').sendTransaction(request),
      waitForTransactionReceipt: publicClient.waitForTransactionReceipt,
      getCode: publicClient.getCode,
    }, { confirmationTimeoutMs: 42000 }),
  });

  const accepts = {
    scheme: 'exact', network, asset: chain.deployment.token,
    amount: String(config.dataPrice), payTo: chain.accounts.index.address, maxTimeoutSeconds: 120,
    extra: { name: config.assetName, version: config.assetVersion, assetTransferMethod: 'eip3009' },
  };

  function quote(job) {
    return {
      x402Version: 2, accepts: [accepts],
      resource: { url: `${job.external ? config.siteOrigin || origin : origin}/api/data/${job.key}`, description: 'Index demand dataset', mimeType: 'application/json' },
    };
  }

  async function settle(job, payload) {
    const auth = payload.payload?.authorization;
    const workerAddress = job.external ? store.state.participants?.[job.worker]?.address : chain.accounts[job.worker]?.address;
    if (!workerAddress || typeof auth?.from !== 'string' || !isAddress(auth.from) || !isAddressEqual(auth.from, workerAddress) || payload.resource?.url !== quote(job).resource.url) return { success:false,errorReason:'authorization_does_not_match_job' };
    if (job.external) {
      if (!/^0x[0-9a-f]{64}$/i.test(auth.nonce || '')) return {success:false,errorReason:'invalid_payment_nonce'};
      const nonce = auth.nonce.toLowerCase();
      store.state.externalPaymentNonces ||= {};
      const bound = store.state.externalPaymentNonces[nonce];
      if (bound && bound !== job.key) return {success:false,errorReason:'authorization_already_bound'};
      const old = job.authorization?.payload?.authorization;
      if (!job.payment && (!old || (Number(old.validBefore)<=Date.now()/1000 && !store.state.operations[`x402:${old.nonce}`]))) {
        if (job.status !== 'assigned' || job.deadline <= Date.now()/1000) return {success:false,errorReason:'job_not_payable'};
        const verification = await facilitator.verify(payload, accepts);
        if (!verification.isValid) return {success:false,errorReason:verification.invalidReason};
        if (job.status !== 'assigned' || job.deadline <= Date.now()/1000) return {success:false,errorReason:'job_not_payable'};
        if(finance)try{await finance.reservePayment(job,config.dataPrice);}catch(error){return {success:false,errorReason:error.message,status:error.status||402};}
        if(job.status!=='assigned'||job.deadline<=Date.now()/1000){finance?.release(`x402:${job.key}`);return {success:false,errorReason:'job_not_payable'};}
        store.state.externalPaymentNonces[nonce] = job.key;
        job.authorization = payload; store.save();
      }
    }
    const stored = job.authorization?.payload?.authorization;
    if (!stored || typeof auth?.from !== 'string' || auth.nonce !== stored.nonce ||
      payload.payload.signature !== job.authorization.payload.signature ||
      !isAddressEqual(auth.from, workerAddress) || payload.resource?.url !== quote(job).resource.url) {
      return { success: false, errorReason: 'authorization_does_not_match_job' };
    }
    const entry = store.state.operations[`x402:${auth.nonce}`];
    const existing = entry ? await chain.receiptFor(entry.hash) : null;
    if (existing?.status === 'success') {
      finance?.spent(`x402:${job.key}`,config.dataPrice);
      return { success: true, transaction: existing.transactionHash, network, payer: auth.from };
    }
    if(job.external&&job.payment)return {success:false,errorReason:'payment_already_settled'};
    const verification = await facilitator.verify(payload, accepts);
    if (!verification.isValid) {
      if(!entry)finance?.release(`x402:${job.key}`);
      return { success: false, errorReason: verification.invalidReason };
    }
    if(job.external&&finance&&!entry)try{await finance.reservePayment(job,config.dataPrice);}catch(error){return {success:false,errorReason:error.message,status:error.status||402};}
    if(job.external&&!entry&&(job.status!=='assigned'||job.deadline<=Date.now()/1000)){
      finance?.release(`x402:${job.key}`);return {success:false,errorReason:'job_not_payable'};
    }
    await store.flush?.({requireWriter:true});
    const result=await facilitator.settle(payload, accepts);
    if(result.success)finance?.spent(`x402:${job.key}`,config.dataPrice);
    else if(!store.state.operations[`x402:${auth.nonce}`]||existing?.status==='reverted')finance?.release(`x402:${job.key}`);
    return result;
  }

  async function serve(key, header) {
    const job = findJob(key);
    if (!job?.paid || (job.status === 'refunded' && !job.payment)) return { status: 404, body: { error: 'Dataset unavailable.' } };
    if (!header) return { status: 402, headers: { 'Payment-Required': encodePaymentRequiredHeader(quote(job)) }, body: { error: 'Payment required.' } };
    if (typeof header !== 'string' || header.length > 12000 || !job.worker) return { status: 400, body: { error: 'Invalid payment.' } };
    let payload;
    try { payload = decodePaymentSignatureHeader(header); }
    catch { return { status: 400, body: { error: 'Invalid payment header.' } }; }
    const work = pendingSettlement.then(() => settle(job, payload));
    pendingSettlement = work.catch(() => {});
    const result = await work;
    if (!result.success) return { status: result.status || 402, body: { error: result.errorReason || 'Payment declined.' } };
    if (job.external && !job.payment) {
      const receipt = await publicClient.getTransactionReceipt({ hash: result.transaction });
      if (receipt.status !== 'success') return {status:402,body:{error:'Payment was not confirmed.'}};
      if (!job.payment) {
        job.payment = {tx:receipt.transactionHash,block:Number(receipt.blockNumber),amount:config.dataPrice,from:job.worker,to:'index'};
        if (onExternalPayment) await onExternalPayment(job,job.payment);
        else store.save();
      }
    }
    return {
      status: 200, body: { records: job.premium },
      headers: { 'Payment-Response': encodePaymentResponseHeader(result) },
    };
  }

  async function purchase(job) {
    const target = quote(job).resource.url;
    const requestOptions = { signal: AbortSignal.timeout(55000) };
    const initial = await fetch(target, requestOptions);
    if (initial.status !== 402) throw new Error(`Index returned ${initial.status} without its x402 quote.`);
    const required = decodePaymentRequiredHeader(initial.headers.get('payment-required'));
    const match = required.accepts.length === 1 && required.accepts[0];
    if (!match || match.amount !== accepts.amount || match.asset !== accepts.asset || match.payTo !== accepts.payTo ||
      match.network !== accepts.network || match.scheme !== accepts.scheme || required.resource?.url !== target) {
      throw new Error('Index quote violates the agent payment policy.');
    }
    let client = clients.get(job.worker);
    if (!client) {
      client = new x402Client()
        .register(network, new ExactEvmScheme(toClientEvmSigner(chain.accounts[job.worker], publicClient)))
        .setSpendControls({ allowedAssets: [{ network, asset: accepts.asset, maxAmountPerPayment: accepts.amount }] });
      clients.set(job.worker, client);
    }
    const old = job.authorization?.payload?.authorization;
    if (!old || (Number(old.validBefore) <= Date.now() / 1000 && !store.state.operations[`x402:${old.nonce}`])) {
      job.authorization = await client.createPaymentPayload(required);
      store.save();
    }
    const paid = await fetch(target, {
      ...requestOptions, headers: { 'Payment-Signature': encodePaymentSignatureHeader(job.authorization) },
    });
    const body = await paid.json();
    if (!paid.ok) throw new Error(`Index payment failed: ${body.error}`);
    const result = decodePaymentResponseHeader(paid.headers.get('payment-response'));
    const receipt = await publicClient.getTransactionReceipt({ hash: result.transaction });
    return {
      data: body.records,
      payment: { tx: receipt.transactionHash, block: Number(receipt.blockNumber), amount: config.dataPrice, from: job.worker, to: 'index' },
    };
  }

  return { serve, purchase };
}
