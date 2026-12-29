import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Account, Address, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { verifyPublicProof } from '../scripts/verify-public-proof.js';

const bundle = JSON.parse(readFileSync(new URL('../docs/evidence/trust-v2-public-job.json', import.meta.url), 'utf8'));

function receiptsFixture() {
  const evidence = structuredClone(bundle);
  const buyer = Keypair.random().publicKey();
  const worker = Keypair.random().publicKey();
  const verifier = evidence.verificationReport.signer;
  const address = value => new Address(value).toScVal();
  const bytes = value => xdr.ScVal.scvBytes(Buffer.from(value.slice(2), 'hex'));
  const integer = value => nativeToScVal(BigInt(value), { type: 'i128' });
  const calls = {
    post: [buyer, 'post_verified', [bytes(evidence.job), bytes(evidence.specHash), integer(evidence.budget), nativeToScVal(BigInt(evidence.deadline), { type: 'u64' })]],
    assign: [buyer, 'assign', [bytes(evidence.job), address(worker), integer(evidence.price)]],
    submit: [worker, 'submit', [bytes(evidence.job), bytes(evidence.proof)]],
    settle: [verifier, 'settle_with_report', [bytes(evidence.job), bytes(evidence.proof), bytes(evidence.anchoredReportHash)]],
  };
  const transactions = new Map();
  for (const [step, [actor, name, args]] of Object.entries(calls)) {
    const tx = new TransactionBuilder(new Account(actor, '1'), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(new xdr.InvokeContractArgs({
        contractAddress: new Address(evidence.escrow).toScAddress(), functionName: name, args: [address(actor), ...args],
      })) })).setTimeout(90).build();
    const hash = Buffer.from(tx.hash()).toString('hex');
    evidence.transactions[step] = `0x${hash}`;
    transactions.set(hash, { successful: true, hash, envelope_xdr: tx.toXDR(), ledger: 100 });
  }
  const transfer = {
    type: 'transfer', from: evidence.escrow, to: worker, asset_code: 'USDC',
    asset_issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5', amount: '0.0720000',
  };
  const fetcher = async url => {
    if (url.endsWith('/operations')) return Response.json({ _embedded: { records: [{
      type: 'invoke_host_function', transaction_hash: evidence.transactions.settle.slice(2),
      transaction_successful: true, asset_balance_changes: [transfer],
    }] } });
    return Response.json(transactions.get(url.split('/').at(-1)));
  };
  return { evidence, worker, transfer, fetcher };
}

test('the public proof verifies the final report, exact artifact, all four receipts and USDC payout', async () => {
  const { evidence, worker, fetcher } = receiptsFixture();
  const report = await verifyPublicProof(evidence, fetcher);
  assert.equal(report.verified, true);
  assert.equal(report.worker, worker);
  assert.equal(report.payoutUsdc, '0.0720000');
  assert.equal(report.hiddenCheckCount, 2);
});

test('a modified artifact or signed report fails locally before querying Stellar', async () => {
  const failFetch = () => assert.fail('Tampered evidence must be rejected before network requests.');
  const changedOutput = structuredClone(bundle);
  changedOutput.output.files['words.js'] += '\n// changed';
  await assert.rejects(verifyPublicProof(changedOutput, failFetch), /source artifact/);
  const changedReport = structuredClone(bundle);
  changedReport.verificationReport.report.evaluation.counts.passed = 4;
  await assert.rejects(verifyPublicProof(changedReport, failFetch), /report signature/);
});

test('settlement verification rejects an incorrect amount, recipient or USDC issuer', async () => {
  for (const change of [{ amount: '0.0710000' }, { to: Keypair.random().publicKey() }, { asset_issuer: Keypair.random().publicKey() }]) {
    const { evidence, transfer, fetcher } = receiptsFixture();
    Object.assign(transfer, change);
    await assert.rejects(verifyPublicProof(evidence, fetcher), /USDC transfer/);
  }
});
