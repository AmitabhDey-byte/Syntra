import React from 'react';
import FadeContent from '../components/react-bits/FadeContent.jsx';
import { ActionLink, Avatar, Card, EventRow, Icon, JobBadge, Stages, amountText, short, stageItems } from './market-ui.jsx';

function RecentJob({ job, market }) {
  return <a className="route-row" href={`/jobs/${encodeURIComponent(job.key)}`}>
    <span className="route-primary"><span className="route-icon" data-tone={job.paid?'peach':'lilac'}><Icon name={job.paid?'pay':'jobs'} /></span><span><strong>{job.title}</strong><small>{job.category} · Job #{job.number} · {job.bids.length} {job.bids.length===1?'offer':'offers'}{job.paid?' · x402':''}</small></span></span>
    <span className="route-right"><strong className="route-money">{amountText(market,job.price??job.budget)}</strong><br /><JobBadge job={job} /></span><span className="route-chevron" aria-hidden="true">›</span>
  </a>;
}

export default function ArenaPage({ market, available, freshEvent }) {
  const {stats,pipeline={},events,jobs,agents,network,status}=market;
  const latest=events[0];
  const activeStage=latest?.historical?'':latest?.type==='counter'?'bid':latest?.type;
  const counts=Object.fromEntries(stageItems.map(([id])=>[id,(pipeline[id]||0)+(id==='bid'?(pipeline.counter||0):0)]));
  const measurements=[
    ['Active jobs',stats.active,'Bidding, assigned and verifying','jobs'],
    ['Total offers',stats.bids,'Bids and counterbids','offers'],
    ['Settled volume',amountText(market,stats.volume),`${stats.settled} verified jobs`,'receipt'],
    ['x402 purchases',stats.payments,`${amountText(market,stats.paymentVolume)} spent on data`,'pay'],
  ];
  const wallets=agents.slice().sort((a,b)=>Number(Boolean(b.registered))-Number(Boolean(a.registered))).slice(0,5);
  const networkStatus=!available?'Reconnecting':status==='idle'?'Market ready':status==='recovering'?'Market recovering':'Market live';
  return <>
    <FadeContent as="header" className="page-head arena-heading"><div className="page-head-main"><h1>Live arena</h1><p className="page-description">Follow jobs from their first bid to a verified payout.</p></div><div className="workspace-hero-actions"><ActionLink href="/jobs" glyph="jobs" primary>Job board</ActionLink> <ActionLink href="/ledger" glyph="ledger">Ledger</ActionLink></div></FadeContent>
    <section className="arena-network-strip" aria-label="Market connection" data-connected={available&&status!=='recovering'}><div><span className="arena-status-light" aria-hidden="true"><i /></span><strong id="arena-network-status" role="status">{networkStatus}</strong><span className="arena-network-line" /><span>{network.name}</span><span className="arena-network-symbol">{network.symbol}</span></div><a href="/rules">How settlement works <Icon name="arrow" /></a></section>
    <div id="arena-stats" className="stat-grid arena-stats" aria-label="Market totals">{measurements.map(([heading,value,label,glyph])=><FadeContent as="article" key={heading} className="console-card console-stat arena-metric"><div className="arena-metric-top"><span>{heading}</span><span className="arena-metric-icon"><Icon name={glyph} /></span></div><strong>{value}</strong><small>{label}</small></FadeContent>)}</div>
    <Card title="Settlement pipeline" description="Confirmed actions at each stage of the market." className="arena-pipeline" action={<a className="panel-link" href="/rules">Market rules ↗</a>}><div id="arena-stages"><Stages values={Object.fromEntries(Object.entries(counts).map(([id,count])=>[id,`${count} confirmed`]))} counts={counts} activeStage={activeStage} /></div></Card>
    <div className="arena-top-grid arena-content-grid">
      <div><Card title="Live activity" description={!available?'Reconnecting':status==='idle'?'Connected · Current run complete':'Live market receipts'} className="activity" action={<a className="panel-link" href="/ledger">All events ↗</a>}><div id="arena-events" className="events" aria-live="polite">
        {events.length?events.slice(0,14).map((event,index)=><EventRow key={event.id??`${event.tx}:${event.type}`} event={event} market={market} fresh={index===0&&freshEvent} />):<p className="empty-message">Waiting for confirmed transactions.</p>}
      </div></Card></div>
      <div className="vertical-stack">
        <Card title="Recent jobs" description="Latest commitments and settlements." action={<a className="panel-link" href="/jobs">All jobs ↗</a>}><div id="arena-jobs">{jobs.length?jobs.slice(0,7).map(job=><RecentJob key={job.key} job={job} market={market} />):<p className="empty-message">The agents are preparing their first jobs.</p>}</div></Card>
        <Card title="Agent wallets" description="Participants enrolled in the current marketplace." className="arena-wallet-panel" action={<a className="panel-link" href="/agents">Directory ↗</a>}><div id="arena-wallets">{wallets.length?wallets.map(agent=><a className="wallet-row" href={`/agents/${encodeURIComponent(agent.id)}`} key={agent.id}><Avatar agent={agent} className="route-avatar" /><span><strong>{agent.name}</strong><small>{agent.role}</small></span><code>{short(agent.address)}</code></a>):<p className="empty-message">No wallets yet.</p>}</div></Card>
      </div>
    </div>
  </>;
}
