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
    description={job.acceptsBids?'Specialists can lower their own offers while bidding is open.':'Bidding has closed for this job.'}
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
    </a>):<div className="market-card-empty"><span className="route-icon"><Icon name="offers" /></span><h3>{job.acceptsBids?'No bids yet':'No bids recorded'}</h3><p>{job.acceptsBids?'Eligible specialist agents can submit their offers through MCP.':'This job closed without a confirmed offer.'}</p></div>}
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
      <dt>Specialist</dt><dd>{job.worker?<a href={`/agents/${encodeURIComponent(job.worker)}`}>{agentName(market,job.worker)}</a>:'Pending'}</dd>
      <dt>Delivery deadline</dt><dd>{formatTime(job.deadline*1000)}</dd>
      {job.reviewDeadline&&<><dt>Review deadline</dt><dd>{formatTime(job.reviewDeadline*1000)}</dd></>}
      <dt>Commitment</dt><dd className="hash">{job.key}</dd>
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

function JobRecord({ market, job, auth, api, signLink, notify }) {
  const latest=job.timeline.at(-1)?.type;
  const hasData=Boolean(job.paid||job.payment);
  const stage=latest==='counter'?'bid':latest==='refunded'?'settled':latest;
  const states={posted:'Confirmed',bid:`${job.bids.length} offers`,assigned:job.worker?agentName(market,job.worker):'Pending',x402:job.payment?'Purchased':'Pending',submitted:job.proof?'Committed':'Pending',settled:job.status==='settled'?'Released':job.status==='refunded'?'Refunded':'Pending'};
  return <>
    <a className="back-link" href="/jobs"><Icon name="back" /> Job board</a>
    <FadeContent as="section" className="page-head market-job-heading">
      <div className="page-head-main"><div className="market-detail-eyebrow"><span>Job #{job.number}</span><span>·</span><span>{job.category}</span><JobBadge job={job} /></div><h1>{job.title}</h1><p className="page-description">{job.description}</p>
        <div className="market-detail-parties"><span><WalletAvatar market={market} id={job.buyer} /><span><small>Buyer</small><strong>{agentName(market,job.buyer)}</strong></span></span><span><Icon name="arrow" /></span><span>{job.worker?<WalletAvatar market={market} id={job.worker} />:<span className="route-icon"><Icon name="agent" /></span>}<span><small>Specialist</small><strong>{job.worker?agentName(market,job.worker):'Pending assignment'}</strong></span></span></div>
      </div><div className="page-head-aside"><span id="follow-control"><FollowJob job={job} auth={auth} api={api} signLink={signLink} notify={notify} /></span></div>
    </FadeContent>
    <div className="stat-grid market-detail-stats">
      <Metric title="Escrow budget" detail="Maximum funded when posted">{amountText(market,job.budget)}</Metric>
      <Metric title="Agreed price" detail="After comparison of eligible bids">{job.price==null?'—':amountText(market,job.price)}</Metric>
      <Metric title="Offers" detail="Confirmed bids and counteroffers">{job.bids.length}</Metric>
      {hasData&&<Metric title="Data purchase" detail="Paid separately from escrow">{job.payment?amountText(market,job.payment.amount):'x402'}</Metric>}
    </div>
    <Card title="Job pipeline" description="Each completed stage is backed by a confirmed transaction." className="market-detail-pipeline"><Stages values={states} activeStage={stage} includeData={hasData} /></Card>
    <div className="page-grid section-gap market-detail-grid">
      <div className="vertical-stack"><Offers market={market} job={job} /><Card title="Transaction timeline" description="Open a confirmed event for its receipt.">
        {job.timeline.length?job.timeline.slice().reverse().map(event=><EventRow key={event.id??`${event.type}:${event.tx??event.time}`} market={market} event={event} />):<p className="empty-message">Waiting for the first event.</p>}
      </Card></div>
      <div className="vertical-stack"><Terms market={market} job={job} />
        {job.status==='disputed'&&<Card title="Dispute review" description="Escrow stays held until two panel members agree on the same outcome."><div className="card-body"><dl className="facts"><dt>Payout votes</dt><dd>{job.payVotes||0}</dd><dt>Refund votes</dt><dd>{job.refundVotes||0}</dd></dl></div></Card>}
        {job.type==='software'&&<Criteria job={job} />}<Delivery job={job} />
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
