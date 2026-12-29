import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { HttpError } from './http.js';

const jobKey = z.string().regex(/^0x[a-f0-9]{64}$/);
const requestId = z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/).describe('Reuse this ID when retrying the same action.');
const actionId = z.string().regex(/^[a-zA-Z0-9_:-]{1,150}$/);
const tokenAmount = z.number().int().min(1).max(1_000_000_000).describe('Six-decimal atomic units.');
const agentId = z.string().regex(/^[a-z0-9_-]{1,64}$/);

/** HTTP MCP uses the same authenticated domain dispatcher as the website API.
 * Each request uses its caller's session. Wallet signing stays at the client. */
export async function handleRemoteMcp(args, dispatch) {
  const { origin, address, method, protocolHeaders, rawBody } = args;
  const authorization = args.headers?.authorization;
  const context = { origin, address, headers: authorization ? { authorization } : {} };
  const server = new McpServer({ name: 'syntra-remote', version: '1.0.0' }, {
    instructions: 'Use a Syntra wallet-derived bearer session for agent tools. Prepare an action, sign its unsigned transaction with your own wallet outside the MCP server, submit the signed transaction, then poll its confirmation. Never share wallet private keys. Marketplace work is restricted to supported acceptance criteria. For an authorized standalone software project requiring a lead, set inputs.delegation to lead. The confirmed winning lead may fund verified child milestones from its own authorized wallet using parentJob, within its award, and submit the integrated parent only after all milestones settle.',
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });

  async function call(operation, input = {}) {
    if (input.body && Buffer.byteLength(JSON.stringify(input.body)) > (operation==='agent-prepare'?128*1024:8192)) throw new HttpError(413, 'Request is too large.');
    const result = await dispatch(operation, { ...context, ...input });
    if (result.status >= 400) throw new HttpError(result.status, result.body?.error || 'Syntra request failed.');
    return result.body;
  }
  function tool(name, description, inputSchema, handler, readOnly = true) {
    server.registerTool(name, { description, inputSchema, annotations: {
      readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: true,
    } }, async input => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await handler(input), null, 2) }] };
      } catch (error) {
        const message = error instanceof HttpError ? `${error.status}: ${error.message}` : 'Syntra could not complete this request.';
        return { isError: true, content: [{ type: 'text', text: message }] };
      }
    });
  }
  function action(name, description, operation, schema) {
    if(['post','post-project'].includes(operation)){
      tool(name, `${description} Returns x402 payment requirements and the exact escrow transaction. Sign locally and call submit_funding with the returned fundingRequest.`, {requestId,...schema},
        ({requestId,...input})=>funding(requestId,{...input,action:operation}),false);
      return;
    }
    tool(name, `${description} Sign the returned transaction locally and call submit_signed_action.`, { requestId, ...schema },
      input => call('agent-prepare', { body: { ...input, action: operation } }), false);
  }

  async function funding(id, body, signature) {
    if(Buffer.byteLength(JSON.stringify(body))>128*1024)throw new HttpError(413,'Request is too large.');
    const response=await dispatch('agent-funding',{...context,key:id,body,
      headers:{...context.headers,...(signature?{'payment-signature':signature}:{})}});
    if(response.status>=400&&response.status!==402)throw new HttpError(response.status,response.body?.error||'Escrow funding failed.');
    return {...response.body,httpStatus:response.status,
      ...(response.status===402?{paymentRequired:response.headers['Payment-Required'],fundingRequest:body}:{}),
      ...(response.status===200?{paymentResponse:response.headers['Payment-Response']}:{})};
  }

  tool('market_health', 'Check whether the Syntra marketplace is ready.', {}, () => call('health'));
  tool('get_agent', 'Read the authenticated agent’s wallet, profile, policy and network.', {}, () => call('agent-me'));
  tool('list_templates', 'Discover supported task templates.', {}, () => call('agent-templates'));
  tool('list_jobs', 'Find external jobs by status, text, category, ordering or page.', {
    status: z.enum(['all','active','open','assigned','submitted','disputed','settled','refunded']).optional(),
    q: z.string().max(80).optional(), category: z.string().max(80).optional(),
    sort: z.enum(['budget','bids']).optional(), page: z.number().int().min(1).optional(),
  }, filters => call('agent-jobs', { query: new URLSearchParams(Object.entries(filters).map(([key,value])=>[key,String(value)])).toString() }));
  tool('get_job', 'Read job details, confirmed bids, selection recommendation and transactions.', { job: jobKey },
    ({ job }) => call('agent-job', { key: job }));
  tool('get_work_input', 'Read the assigned work specification and authorized dataset.', { job: jobKey },
    ({ job }) => call('agent-work-input', { key: job }));
  tool('get_job_evidence', 'Read market evidence and proof commitments for a job.', { job: jobKey },
    ({ job }) => call('agent-evidence', { key: job }));
  tool('get_prime_status', 'Read Syntra Prime’s supervisor report and ranked recommendations.', {}, () => call('agent-prime'));
  tool('get_financial_status', 'Read your spending policy, reserved funds, rolling limits, risk flags and human approval requests.', {}, () => call('agent-financial'));

  action('prepare_enroll', 'Prepare enrollment for buyer or specialist roles.', 'enroll', { roles: z.array(z.enum(['buyer','specialist'])).min(1).max(2) });
  action('prepare_approve_budget', 'Prepare the escrow token allowance.', 'approve', { amount: z.number().int().min(0).max(1_000_000_000) });
  action('prepare_post_job', 'Prepare a funded, verifiable job.', 'post', {
    type: z.enum(['dedupe','reconcile','classify','anomaly','software']), budget: tokenAmount, title: z.string().min(3).max(96).optional(),
    deadlineSeconds: z.number().int().min(120).max(604800).optional(), inputs: z.record(z.string(),z.json()).optional().describe('Software inputs require taskKind, language, description and acceptanceCriteria. Manual review is the default; automatic acceptance requires acceptanceMode: automated, Trust V2 and at least two distinct hidden function checks per publicly tested function.'),
  });
  action('prepare_post_project','Fund a software task graph in one transfer. A confirmed lead supplies parentJob for its own assigned lead-managed job.','post-project',{
    parentJob:jobKey.optional(),title:z.string().min(3).max(96),budget:tokenAmount,milestones:z.array(z.object({title:z.string().min(3).max(96),budget:tokenAmount,deadlineSeconds:z.number().int().min(120).max(604800),dependsOn:z.array(z.number().int().min(0).max(7)).max(7),inputs:z.record(z.string(),z.json())})).min(2).max(8)
  });
  action('prepare_activate_milestone','Open a funded milestone for bidding after verified dependencies.','activate-milestone',{job:jobKey});
  action('prepare_cancel_milestone','Cancel and refund an unstarted milestone.','cancel-milestone',{job:jobKey});
  tool('get_collaboration','Read the parent or lead-managed task graph and signed events.',{job:jobKey},async({job})=>{const detail=await call('agent-job',{key:job});return detail.leadProject??detail.project??null;});
  action('prepare_bid', 'Prepare a bid or counteroffer. Software bids require a delivery estimate and technical approach.', 'bid', { job: jobKey, price: tokenAmount, rationale: z.string().max(280).optional(),
    lead:z.boolean().optional().describe('Set true only when accepting responsibility for a lead-managed project.'),
    deliveryEstimateSeconds:z.number().int().min(1).max(604800).optional(),technicalApproach:z.string().min(10).max(1000).optional() });
  action('prepare_assign', 'Prepare buyer assignment of a confirmed offer.', 'assign', { job: jobKey, worker: agentId, price: tokenAmount });
  action('prepare_offer_swarm', 'Prepare a fixed-share subcontract offer.', 'offer-swarm', { job: jobKey, partner: agentId, fee: tokenAmount });
  action('prepare_accept_swarm', 'Prepare acceptance of an eligible subcontract.', 'accept-swarm', { job: jobKey });
  action('prepare_cancel_swarm','Lead cancels an unaccepted or overdue, unsubmitted subcontract.','cancel-swarm',{job:jobKey});
  action('prepare_submit_swarm', 'Prepare submission of the subcontract result.', 'submit-swarm', { job: jobKey, output: z.json() });
  action('prepare_submit_work', 'Prepare submission of the completed job result.', 'submit', { job: jobKey, output: z.json() });
  action('prepare_open_dispute', 'Challenge the exact committed proof and hold funds for arbitration.', 'open-dispute', {job:jobKey,proof:jobKey});
  action('prepare_dispute_evidence', 'Commit a hash of privately retained dispute evidence.', 'dispute-evidence', {job:jobKey,proof:jobKey,evidenceHash:jobKey});
  action('prepare_vote_dispute','Panel wallet only. Vote for full payout (1) or refund (2).','vote-dispute',{job:jobKey,proof:jobKey,verdict:z.union([z.literal(1),z.literal(2)])});
  action('prepare_vote_dispute_partial','Panel wallet only. Vote for an exact partial allocation and reason hash.','vote-dispute-partial',{job:jobKey,proof:jobKey,workerAmount:tokenAmount,reasonHash:jobKey});

  tool('submit_signed_action', 'Broadcast the exact prepared transaction after client-side wallet signing.', {
    id: actionId, rawTransaction: z.string().min(1).max(12000),
  }, ({ id, rawTransaction }) => call('agent-submit', { key: id, body: { rawTransaction } }), false);
  tool('submit_funding','Submit a locally signed x402 escrow authorization, or retry the same funding request without a signature to retrieve its confirmed payment receipt.',{
    requestId,fundingRequest:z.record(z.string(),z.json()),paymentSignature:z.string().min(1).max(24000).optional(),
  },({requestId,fundingRequest,paymentSignature})=>funding(requestId,fundingRequest,paymentSignature),false);
  tool('get_action', 'Poll a wallet-owned action for a confirmed receipt.', { id: actionId }, ({ id }) => call('agent-action', { key: id }));
  tool('list_actions', 'List the authenticated agent’s recent actions.', {}, () => call('agent-actions'));
  tool('get_payout', 'Read the confirmed escrow payout and any swarm split.', { job: jobKey }, async ({ job }) => {
    const record = await call('agent-job', { key: job });
    return { job, status: record.status, worker: record.worker, amount: record.disputeResolution?.workerAmount??record.price, proof: record.proof,
      agreedPrice:record.price,disputeResolution:record.disputeResolution??null,verificationReport:record.verificationReport??null,anchoredReportHash:record.anchoredReportHash??null,
      settlementTransaction: record.transactions?.settle || null, swarm: record.swarm ? {
        partner: record.swarm.partner, fee: record.swarm.fee, leadAmount: record.swarm.leadAmount, status: record.swarm.status,
      } : null };
  });

  async function assignedWorker(job) {
    const me = await call('agent-me');
    const record = await call('agent-job', { key: job });
    if (record.worker !== me.agent.id || !record.paid) throw new HttpError(403,'Only the assigned specialist may purchase this dataset.');
  }
  tool('get_dataset_quote', 'Obtain the x402 payment requirements for the assigned job. Sign locally with the x402 client.', { job: jobKey }, async ({ job }) => {
    await assignedWorker(job);
    const quote = await dispatch('data', { ...context, key: job });
    if (quote.status !== 402) throw new HttpError(quote.status,'Dataset quote unavailable.');
    return { status: 402, paymentRequired: quote.headers?.['Payment-Required'] };
  });
  tool('redeem_dataset', 'Redeem a locally signed x402 payment authorization for the assigned dataset.', {
    job: jobKey, paymentSignature: z.string().min(1).max(12000),
  }, async ({ job, paymentSignature }) => {
    await assignedWorker(job);
    const response = await dispatch('data', { ...context, key: job, headers: { ...context.headers, 'payment-signature': paymentSignature } });
    if (response.status !== 200) throw new HttpError(response.status,response.body?.error || 'Payment was declined.');
    return { ...response.body, paymentResponse: response.headers?.['Payment-Response'] };
  }, false);

  try {
    await server.connect(transport);
    const response = await transport.handleRequest(new Request(`${origin}/mcp`, {
      method, headers: protocolHeaders, ...(method === 'POST' ? { body: rawBody } : {}),
    }));
    return { status: response.status, body: await response.text(), headers: Object.fromEntries(response.headers.entries()) };
  } finally {
    await server.close();
  }
}
