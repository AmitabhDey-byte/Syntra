import { isDeepStrictEqual } from 'node:util';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { HttpError } from './http.js';

export const escrowScheme = 'syntra-escrow';
export const fundingActions = new Set(['post', 'post-project']);

export function fundingQuote(origin, deployment, intent, budget) {
  return { x402Version: 2, resource: {
    url: `${origin}/api/agent/funding/${intent.requestId}`,
    description: intent.action === 'post' ? 'Fund a verified Syntra job' : 'Fund a Syntra milestone project',
    mimeType: 'application/json',
  }, accepts: [{ scheme: escrowScheme, network: 'stellar:testnet', asset: deployment.token,
    amount: String(BigInt(budget) * 10n), payTo: deployment.escrow, maxTimeoutSeconds: 120,
    extra: { intentId: intent.id, action: intent.action, job: intent.job, project: intent.project,
      envelopeHash: intent.transaction.hash, expiresAt: intent.expiresAt },
  }] };
}

/** Facilitate the exact escrow invocation already reserved by the market engine.
 * Only a confirmed on-chain invocation earns an x402 settlement receipt. */
export async function fundEscrow({ engine, deployment, origin, agent, requestId, body, signature }) {
  if (!fundingActions.has(body.action) || !Number.isSafeInteger(body.budget) || body.budget <= 0 ||
      !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId) || Object.hasOwn(body, 'requestId')) {
    throw new HttpError(422, 'Provide a funding action, positive budget and unique funding request ID.');
  }
  let payment;
  if (signature !== undefined) {
    if (typeof signature !== 'string' || signature.length > 24000) throw new HttpError(400, 'Invalid funding authorization.');
    try { payment = decodePaymentSignatureHeader(signature); }
    catch { throw new HttpError(400, 'Invalid funding authorization.'); }
    // A payment request must reference a quote belonging to this agent. It
    // cannot create a new reservation merely by presenting a signed header.
    if (payment.x402Version !== 2 || payment.accepted?.extra?.intentId !== `${agent.id}:${requestId}` ||
        typeof payment.payload?.rawTransaction !== 'string') throw new HttpError(422, 'Funding authorization does not identify this action.');
    engine.action(agent, `${agent.id}:${requestId}`);
  }
  let intent = await engine.prepare(agent, { ...body, requestId });
  const quote = fundingQuote(origin, deployment, intent, body.budget);
  if (payment) {
    if (!isDeepStrictEqual(payment.resource, quote.resource) || !isDeepStrictEqual(payment.accepted, quote.accepts[0]))
      throw new HttpError(422, 'Funding authorization differs from the reserved escrow quote.');
    intent = await engine.submit(agent, intent.id, { rawTransaction: payment.payload.rawTransaction }, { fundingProtocol: escrowScheme });
  }
  if (intent.status === 'confirmed') {
    if (intent.fundingProtocol !== escrowScheme) throw new HttpError(409, 'This action was funded through the signed-action API.');
    return { status: 200, body: intent, headers: { 'Payment-Response': encodePaymentResponseHeader({
      success: true, network: 'stellar:testnet', transaction: intent.hash.replace(/^0x/, ''), payer: agent.address,
      amount: quote.accepts[0].amount,
    }) } };
  }
  if (['failed', 'expired'].includes(intent.status)) return { status: 409, body: intent };
  if (intent.status !== 'prepared') return { status: 202, body: intent, headers: { 'Retry-After': '2' } };
  return { status: 402, body: intent, headers: { 'Payment-Required': encodePaymentRequiredHeader(quote) } };
}
