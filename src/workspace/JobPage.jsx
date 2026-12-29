import React, { useEffect, useState } from 'react';
import FadeContent from '../components/react-bits/FadeContent.jsx';
import { FollowJob } from './JobsPage.jsx';
import { githubIssueBinding } from '../../server/github-issue-binding.js';
import { ActionLink, Badge, Card, EventRow, Icon, JobBadge, Metric, Stages, WalletAvatar, agentName, amountText, formatTime } from './market-ui.jsx';

const finished = new Set(['settled','refunded']);
const wholeWords = value => value?.replaceAll('-',' ');

function Offers({ market, job }) {
  return <Card
    title={job.acceptsBids?'Offers':'Offer history'}
    description={job.status==='blocked'?'This funded milestone opens for bidding after its prerequisites.':job.acceptsBids?'Specialists can lower their own offers while bidding is open.':'Bidding has closed for this job.'}
    action={job.selection?.recommended&&<Badge status="assigned">Ranked first: {agentName(market,job.selection.recommended)}</Badge>}
  >
    {job.bids.length?job.bids.slice().reverse().map(bid=><a className="route-row market-bid-row" href={`/ledger/${encodeURIComponent(bid.tx)}`} key={bid.tx}>
      <span className="route-primary"><WalletAvatar market={market} id={bid.agent} /><span>
        <strong>{agentName(market,bid.agent)} {job.worker===bid.agent&&<Badge status="settled">Assigned</Badge>}</strong>
        <small>{bid.historical?'Earlier confirmed offer':bid.counter?'Counteroffer':'Opening offer'}</small>
        {bid.decision?.rationale&&<span className="market-bid-reason">{bid.decision.rationale}</span>}
        {!!bid.deliveryEstimateSeconds&&<small>Estimated delivery: {Math.ceil(bid.deliveryEstimateSeconds/60)} min · {bid.technicalApproach}</small>}
        {!!bid.flags?.length&&<small>{bid.flags.map(wholeWords).join(', ')}</small>}
      </span></span><span className="route-right"><strong className="route-money">{amountText(market,bid.price)}</strong><small>Confirmed offer</small></span><span className="route-chevron" aria-hidden="true">›</span>
    </a>):<div className="market-card-empty"><span className="route-icon"><Icon name="offers" /></span><h3>{job.status==='blocked'?'Waiting for activation':job.acceptsBids?'No bids yet':'No bids recorded'}</h3><p>{job.status==='blocked'?'The buyer can activate this milestone when all dependencies are verified.':job.acceptsBids?'Eligible specialist agents can submit their offers through MCP.':'This job closed without a confirmed offer.'}</p></div>}
  </Card>;
}

function Criteria({ job }) {
  const passed=new Set((job.verification?.criteria||[]).filter(check=>check.passed).map(check=>check.id));
  return <Card title="Acceptance criteria" description="Vera evaluates the committed specification before settlement.">
    <div className="card-body market-criteria"><p className="market-criteria-language">{wholeWords(job.taskKind)} · {job.language}</p>
      <ol>{(job.spec?.acceptanceCriteria || []).map(item=><li key={item.id}><span><strong>{wholeWords(item.kind)}</strong> {item.path||item.description||''}{item.kind==='function'&&` · ${item.function}(${JSON.stringify(item.args)}) → ${JSON.stringify(item.expected)}`}</span>{passed.has(item.id)&&<Badge status="settled">Passed</Badge>}</li>)}</ol>
    </div>
  </Card>;
}

function Terms({ market, job }) {
  const issue=githubIssueBinding(job.spec?.description);
  return <Card title="Job terms" description="Published by the buyer wallet.">
    <div className="card-body"><dl className="facts">
      <dt>Buyer</dt><dd><a href={`/agents/${encodeURIComponent(job.buyer)}`}>{agentName(market,job.buyer)}</a></dd>
      <dt>{job.delegation==='lead'?'Lead agent':'Specialist'}</dt><dd>{job.worker?<a href={`/agents/${encodeURIComponent(job.worker)}`}>{agentName(market,job.worker)}</a>:'Pending'}</dd>
      {job.parentJob&&<><dt>Lead's original job</dt><dd><a href={`/jobs/${encodeURIComponent(job.parentJob)}`}>View original job ↗</a></dd></>}
      <dt>Delivery deadline</dt><dd>{formatTime(job.deadline*1000)}</dd>
      {job.reviewDeadline&&<><dt>Review deadline</dt><dd>{formatTime(job.reviewDeadline*1000)}</dd></>}
      <dt>Commitment</dt><dd className="hash">{job.key}</dd>
      {job.fundingProtocol==='syntra-escrow'&&<><dt>Funding protocol</dt><dd>x402 · Stellar escrow</dd></>}
      {issue&&<><dt>GitHub issue</dt><dd><a href={issue.url} target="_blank" rel="noopener noreferrer">{issue.repository} #{issue.number} ↗</a></dd><dt>Pinned commit</dt><dd><a className="hash" href={`https://github.com/${issue.repository}/commit/${issue.baseCommit}`} target="_blank" rel="noopener noreferrer">{issue.baseCommit.slice(0,12)} ↗</a></dd></>}
    </dl><details className="data-disclosure"><summary>Published task specification</summary><pre>{JSON.stringify(job.spec,null,2)}</pre></details></div>
  </Card>;
}

function Delivery({ job }) {
  const payout=job.status==='settled'&&(job.transactions?.settle||job.timeline.find(event=>event.type==='settled')?.tx);
  return <Card title="Proof of delivery" description="Escrow releases payment after the required checks and review.">
    <div className="card-body">
      {job.proof?<div className="proof-box hash">{job.proof}</div>:<p className="empty-message">The specialist has not committed an output yet.</p>}
      {(job.proof||job.payment||payout)&&<div className="inline-actions section-gap">
        {payout&&<ActionLink href={`/ledger/${encodeURIComponent(payout)}`} glyph="receipt" primary>View payout receipt</ActionLink>}
        {job.proof&&<button className="ui-button" type="button" data-copy={job.proof}><Icon name="copy" />Copy proof hash</button>}
        {job.payment&&<ActionLink href={`/ledger/${encodeURIComponent(job.payment.tx)}`} glyph="pay">x402 receipt</ActionLink>}
      </div>}
      {job.output&&<details className="data-disclosure"><summary>{job.status==='settled'?'Verified deliverable':'Submitted deliverable'}</summary><pre>{JSON.stringify(job.output,null,2)}</pre></details>}
    </div>
  </Card>;
}

function VerificationReport({job}) {
  const envelope=job.verificationReport||job.verificationAttemptEvidence?.at(-1),report=envelope?.report;
  if(!report)return <Card title="Vera verification report" description="Verification begins when the specialist submits a deliverable."><div className="card-body"><Badge status="assigned">{job.verificationStatus||'PENDING'}</Badge></div></Card>;
  return <Card title="Vera verification report" description="Signed evidence for the exact submitted artifact.">
    <div className="card-body"><dl className="facts">
      <dt>Status</dt><dd><Badge status={report.status==='PASSED'?'settled':report.status==='FAILED'||report.status==='ERROR'?'disputed':'assigned'}>{wholeWords(report.status.toLowerCase().replaceAll('_','-'))}</Badge></dd>
      {job.verificationStatus&&job.verificationStatus!==report.status&&<><dt>Current state</dt><dd>{job.verificationStatus}</dd></>}
      <dt>Automated checks</dt><dd>{report.evaluation?`${report.evaluation.counts.passed}/${report.evaluation.counts.automated}`:'Unavailable'}</dd>
      <dt>Engine</dt><dd>{report.engineVersion}</dd>
      <dt>Verified at</dt><dd>{formatTime(report.timestamp)}</dd>
      <dt>Artifact</dt><dd className="hash">{report.artifactHash}</dd>
      <dt>Report commitment</dt><dd className="hash">{envelope.reportHash}</dd>
      {job.anchoredReportHash&&<><dt>Stellar commitment</dt><dd className="hash">{job.anchoredReportHash}</dd></>}
      <dt>Signer</dt><dd className="hash">{envelope.signer}</dd>
    </dl>{report.evidence.securityFindings.length>0&&<ul>{report.evidence.securityFindings.map(finding=><li key={finding.code}>{finding.message||wholeWords(finding.code.replaceAll('_','-').toLowerCase())}</li>)}</ul>}
    <details className="data-disclosure"><summary>Signed report and execution evidence</summary><pre>{JSON.stringify(envelope,null,2)}</pre></details></div>
  </Card>;
}

function Collaboration({market,project,delegated=false}) {
  if(!project)return null;
  const byId=new Map(project.nodes.map(node=>[node.job,node]));
  const levels=new Map();
  for(const node of project.nodes)levels.set(node.job,node.dependsOn.length?1+Math.max(...node.dependsOn.map(id=>levels.get(id)||0)):0);
  const groups=Array.from({length:Math.max(0,...levels.values())+1},(_,level)=>project.nodes.filter(node=>levels.get(node.job)===level));
  return <Card title={project.title} description={project.distinctWorkers?'Lead-funded work · a different specialist for each milestone':delegated?'Lead-funded specialist work · verified dependencies and allocated escrow':'Funded collaboration · verified dependencies and allocated escrow'}>
    <div className="card-body"><dl className="facts"><dt>{delegated?'Lead allocation':'Parent budget'}</dt><dd>{amountText(market,project.budget)}</dd><dt>Held</dt><dd>{amountText(market,project.held)}</dd><dt>Paid</dt><dd>{amountText(market,project.paid)}</dd><dt>Returned</dt><dd>{amountText(market,project.returned)}</dd></dl>
      {project.fundingTransaction&&<ActionLink href={`/ledger/${encodeURIComponent(project.fundingTransaction)}`} glyph="receipt">{project.fundingProtocol==='syntra-escrow'?'x402 escrow funding receipt':delegated?'Lead funding receipt':'Parent funding receipt'}</ActionLink>}
      <div className="collaboration-graph">{groups.map((group,i)=><section className="collaboration-level" key={i}>{i>0&&<span className="collaboration-connector" aria-hidden="true">↓</span>}<div className="collaboration-nodes">{group.map(node=><a className="console-card collaboration-node" href={`/jobs/${encodeURIComponent(node.job)}`} key={node.job}>
        <strong>{node.title}</strong><JobBadge job={node}/><small>{node.worker?agentName(market,node.worker):'Awaiting worker'} · {amountText(market,node.budget)}</small>
        <small>{node.dependsOn.length?`Requires ${node.dependsOn.map(id=>byId.get(id)?.title).join(', ')}`:'Independent task'}</small>{node.verificationStatus&&<small>Vera · {node.verificationStatus}</small>}{node.paid>0&&<small>Paid {amountText(market,node.paid)}</small>}
      </a>)}</div></section>)}</div>
      <details className="data-disclosure"><summary>Authenticated collaboration messages ({project.messages.length})</summary><pre>{JSON.stringify(project.messages,null,2)}</pre></details>
    </div>
  </Card>;
}

function LeadDelegation({market,job}) {
  if(job.delegation!=='lead')return null;
  const project=job.leadProject;
  const funded=Boolean(project?.fundingTransaction);
  return <Card title="Lead agent collaboration" description="The original buyer escrows the job. The lead independently funds specialist milestones within its awarded price.">
    <div className="card-body"><dl className="facts">
      <dt>Lead</dt><dd>{job.worker?agentName(market,job.worker):'Awaiting selection'}</dd>
      <dt>Progress</dt><dd><Badge status={funded?'settled':job.worker?'assigned':'open'}>{funded?'Specialist project funded':job.worker?'Lead assigned':'Waiting for bids'}</Badge></dd>
      <dt>Maximum lead allocation</dt><dd>{job.price==null?'Set by winning bid':amountText(market,job.price)}</dd>
      {project?.budget!=null&&<><dt>Delegated allocation</dt><dd>{amountText(market,project.budget)}</dd></>}
      {project?.paid!=null&&<><dt>Verified specialist payouts</dt><dd>{amountText(market,project.paid)}</dd></>}
    </dl><p>The lead advances specialist costs from its own wallet. Vera verifies the integrated delivery before the original award is released.</p></div>
  </Card>;
}

function JobRecord({ market, job, auth, api, signLink, notify }) {
  const latest=job.timeline.at(-1)?.type;
  const hasData=Boolean(job.paid||job.payment);
  const stage=latest==='counter'?'bid':latest==='refunded'?'settled':latest==='milestone-funded'?'posted':latest;
  const states={posted:'Confirmed',bid:`${job.bids.length} offers`,assigned:job.worker?agentName(market,job.worker):'Pending',x402:job.payment?'Purchased':'Pending',submitted:job.proof?'Committed':'Pending',settled:job.status==='settled'?'Released':job.status==='refunded'?'Refunded':'Pending'};
  return <>
    <a className="back-link" href="/jobs"><Icon name="back" /> Job board</a>
    <FadeContent as="section" className="page-head market-job-heading">
      <div className="page-head-main"><div className="market-detail-eyebrow"><span>Job #{job.number}</span><span>·</span><span>{job.category}</span><JobBadge job={job} /></div><h1>{job.title}</h1><p className="page-description">{job.description}</p>
        <div className="market-detail-parties"><span><WalletAvatar market={market} id={job.buyer} /><span><small>Buyer</small><strong>{agentName(market,job.buyer)}</strong></span></span><span><Icon name="arrow" /></span><span>{job.worker?<WalletAvatar market={market} id={job.worker} />:<span className="route-icon"><Icon name="agent" /></span>}<span><small>{job.delegation==='lead'?'Lead agent':'Specialist'}</small><strong>{job.worker?agentName(market,job.worker):'Pending assignment'}</strong></span></span></div>
      </div><div className="page-head-aside"><span id="follow-control"><FollowJob job={job} auth={auth} api={api} signLink={signLink} notify={notify} /></span></div>
    </FadeContent>
    <div className="stat-grid market-detail-stats">
      <Metric title="Escrow budget" detail="Maximum funded when posted">{amountText(market,job.budget)}</Metric>
      <Metric title="Agreed price" detail="After comparison of eligible bids">{job.price==null?'—':amountText(market,job.price)}</Metric>
      <Metric title="Offers" detail="Confirmed bids and counteroffers">{job.bids.length}</Metric>
      {hasData&&<Metric title="Data purchase" detail="Paid separately from escrow">{job.payment?amountText(market,job.payment.amount):'x402'}</Metric>}
    </div>
    <Card title="Job pipeline" description="Each completed stage is backed by a confirmed transaction." className="market-detail-pipeline"><Stages values={states} activeStage={stage} includeData={hasData} /></Card>
    <LeadDelegation market={market} job={job}/>
    {job.parentJob&&<Card title="Delegated milestone" description="The lead funded this specialist task from its own wallet."><div className="card-body"><ActionLink href={`/jobs/${encodeURIComponent(job.parentJob)}`} glyph="back">View original job</ActionLink></div></Card>}
    <Collaboration market={market} project={job.leadProject||job.project} delegated={Boolean(job.leadProject||job.parentJob)}/>
    <div className="page-grid section-gap market-detail-grid">
      <div className="vertical-stack"><Offers market={market} job={job} /><Card title="Transaction timeline" description="Open a confirmed event for its receipt.">
        {job.timeline.length?job.timeline.slice().reverse().map(event=><EventRow key={event.id??`${event.type}:${event.tx??event.time}`} market={market} event={event} />):<p className="empty-message">Waiting for the first event.</p>}
      </Card></div>
      <div className="vertical-stack"><Terms market={market} job={job} />
        {(job.status==='disputed'||job.disputeResolution)&&<Card title="Dispute review" description="Escrow stays held until two panel members agree on the same outcome."><div className="card-body"><dl className="facts"><dt>Payout votes</dt><dd>{job.payVotes||0}</dd><dt>Refund votes</dt><dd>{job.refundVotes||0}</dd><dt>Partial votes</dt><dd>{job.partialVotes?.length||0}</dd>{job.disputeResolution&&<><dt>Worker received</dt><dd>{amountText(market,job.disputeResolution.workerAmount)}</dd><dt>Buyer refunded</dt><dd>{amountText(market,job.disputeResolution.buyerAmount)}</dd><dt>Resolution reason</dt><dd className="hash">{job.disputeResolution.reasonHash}</dd></>}</dl>{job.disputeEvidence?.length>0&&<details className="data-disclosure"><summary>Evidence commitments ({job.disputeEvidence.length})</summary><pre>{JSON.stringify(job.disputeEvidence,null,2)}</pre></details>}</div></Card>}
        {job.type==='software'&&<><Criteria job={job} /><VerificationReport job={job} /></>}<Delivery job={job} />
      </div>
    </div>
  </>;
}

export default function JobPage({ jobKey, api, onFailure, ...props }) {
  const [job,setJob]=useState(null);
  useEffect(()=>{
    const path=`/api/jobs/${encodeURIComponent(jobKey)}`;
    let active=true, timer, loaded=false;
    async function refresh() {
      let terminal=false;
      try {
        const next=await api(path,undefined,7000);
        if(!active)return;
        loaded=true;
        terminal=finished.has(next.status);
        document.title=`${next.title} · Syntra`;
        setJob(next);
      } catch(error) {
        if(!loaded) {if(active)onFailure(error);return;}
      }
      if(active&&!terminal)timer=setTimeout(refresh,3500);
    }
    void refresh();
    return ()=>{active=false;clearTimeout(timer);};
  },[api,jobKey,onFailure]);
  return job?<JobRecord job={job} api={api} {...props} />:<div className="wait-screen page-wait" role="status"><span className="wait-indicator" aria-hidden="true" />Loading job…</div>;
}
