import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Networks, TransactionBuilder, scValToNative } from '@stellar/stellar-sdk';
import { stellarReceipts } from './github-issue.js';
import { digest } from '../server/work.js';
import { verifyVerificationReport } from '../server/vera-reports.js';

const horizon = 'https://horizon-testnet.stellar.org';
const usdcIssuer = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const bundledProof = new URL('../docs/evidence/trust-v2-public-job.json', import.meta.url);

function requireProof(condition, message) {
  if (!condition) throw new Error(message);
}

function stroops(amount) {
  requireProof(typeof amount === 'string' && /^\d{1,20}\.\d{7}$/.test(amount), 'Invalid Horizon asset amount.');
  const [whole, fraction] = amount.split('.');
  return BigInt(whole) * 10_000_000n + BigInt(fraction);
}

/** Verify the public, single-worker Trust V2 demonstration without a signer. */
export async function verifyPublicProof(evidence, fetcher = fetch) {
  const envelope = evidence.verificationReport;
  const report = envelope?.report;
  requireProof(evidence.version === 1 && evidence.network === 'stellar:testnet', 'Expected a Stellar Testnet proof bundle.');
  requireProof(report?.network === evidence.network && report.phase === 'settlement' && report.status === 'PASSED' &&
    report.reviewHash === null && report.evaluation?.passed === true && report.evaluation?.counts?.failed === 0 &&
    verifyVerificationReport(envelope, envelope.signer) && evidence.anchoredReportHash === envelope.reportHash,
  'The final Vera report signature or automatic acceptance result is invalid.');
  requireProof(evidence.output && digest(evidence.output) === evidence.proof && report.artifactHash === evidence.proof,
    'The published source artifact does not match the signed proof.');

  let assignmentReceipt;
  const checked = await stellarReceipts(evidence, async (url, options) => {
    const response = await fetcher(url, options);
    if (!response.ok) return response;
    const receipt = await response.json();
    if (url === `${horizon}/transactions/${evidence.transactions.assign.slice(2)}`) assignmentReceipt = receipt;
    return { ok: true, json: async () => receipt };
  });
  requireProof(assignmentReceipt, 'Missing confirmed assignment envelope.');
  const parsed = TransactionBuilder.fromXDR(assignmentReceipt.envelope_xdr, Networks.TESTNET);
  const assignment = (parsed.innerTransaction || parsed).operations[0].func.invokeContract;
  const worker = scValToNative(assignment.args[2]);
  const hash = evidence.transactions.settle.slice(2);
  const response = await fetcher(`${horizon}/transactions/${hash}/operations`, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  requireProof(response.ok, 'Could not retrieve the confirmed settlement operation.');
  const operations = (await response.json())._embedded?.records;
  requireProof(Array.isArray(operations) && operations.length === 1 && operations[0].transaction_hash === hash &&
    operations[0].transaction_successful === true && operations[0].type === 'invoke_host_function', 'Unexpected Stellar settlement operation.');
  const changes = operations[0].asset_balance_changes;
  requireProof(Array.isArray(changes), 'Horizon did not provide asset transfer evidence for this receipt.');
  const transfers = changes.filter(change => change.type === 'transfer' && change.from === checked.escrow &&
    change.asset_code === 'USDC' && change.asset_issuer === usdcIssuer);
  requireProof(transfers.length === 1 && transfers[0].to === worker && stroops(transfers[0].amount) === BigInt(evidence.price) * 10n,
    'The confirmed USDC transfer does not match the awarded specialist and price.');

  return {
    verified: true, network: evidence.network, escrow: checked.escrow, job: evidence.job,
    artifactHash: evidence.proof, specificationHash: evidence.specHash, reportHash: envelope.reportHash,
    verifier: envelope.signer, checks: report.evaluation.counts, hiddenCheckCount: report.evaluation.hiddenCriteriaCount,
    worker, payoutUsdc: transfers[0].amount, receipts: checked.receipts,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const evidence = JSON.parse(readFileSync(process.argv[2] || bundledProof, 'utf8'));
    console.log(JSON.stringify(await verifyPublicProof(evidence), null, 2));
  } catch (error) {
    console.error(`Public proof verification failed: ${error.message}`);
    process.exitCode = 1;
  }
}
