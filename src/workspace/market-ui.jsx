import React from 'react';
import FadeContent from '../components/react-bits/FadeContent.jsx';

export const iconPaths = {
  pulse:'M2 12h4l3-7 4 14 3-7h6', jobs:'M3 7h18v13H3z M8 7V4h8v3 M3 12h18 M10 12v3h4v-3',
  agent:'M7 19v-2a5 5 0 0 1 5-5 5 5 0 0 1 5 5v2 M15.5 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z',
  ledger:'M5 3h14v18H5z M8 8h8 M8 12h8 M8 16h5', flow:'M5 4h4v4H5z M15 10h4v4h-4z M5 16h4v4H5z M9 6h3v12H9 M12 12h3',
  rules:'M12 21a3 3 0 0 0-3-3H3V4h6a3 3 0 0 1 3 3m0 14a3 3 0 0 1 3-3h6V4h-6a3 3 0 0 0-3 3m0 14V7',
  menu:'M4 6h16M4 12h16M4 18h16', arrow:'M4 12h16m-6-6 6 6-6 6', back:'M20 12H4m6 6-6-6 6-6',
  saved:'M6 4h12v16l-6-3.5L6 20z', verify:'M12 22c5-3 8-6 8-13V5l-8-3-8 3v4c0 7 3 10 8 13Z m-4-10 2.5 2.5L16 9',
  offers:'M4 7h16m-4-4 4 4-4 4M20 17H4m4-4-4 4 4 4', box:'m12 3 9 5v8l-9 5-9-5V8zM3 8l9 5 9-5M12 13v8',
  pay:'M4 6h16v12H4zM4 10h16M8 14h3', receipt:'M6 3h12v18l-3-2-3 2-3-2-3 2z M9 8h6 M9 12h6',
  copy:'M8 8h12v12H8zM16 4H4v12', download:'M12 3v11m4-4-4 4-4-4M4 16v4h16v-4',
  mail:'M3 5h18v14H3z M3 6l9 7 9-7', lock:'M5 10h14v10H5z M8 10V7a4 4 0 0 1 8 0v3 M12 14v2',
  alert:'M12 3 2.8 20h18.4L12 3z M12 9v4 M12 16.7h.01', search:'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm5 12 6 6',
};

export const eventNames = {
  posted:'Escrow funded', 'milestone-funded':'Milestone funded', bid:'Bid placed', counter:'Counterbid', assigned:'Worker assigned', x402:'x402 payment',
  'swarm-offered':'Subcontract offered', 'swarm-accepted':'Subcontract accepted', 'swarm-proof':'Subtask proof committed',
  submitted:'Proof submitted', 'review-approved':'Review approved', disputed:'Dispute opened', settled:'Escrow released', refunded:'Escrow refunded',
};
export const statusNames = {blocked:'Awaiting dependencies',open:'Bidding', assigned:'Assigned', submitted:'Verifying', disputed:'In dispute', settled:'Settled', refunded:'Refunded'};
export const stageItems = [['posted','Fund','box'],['bid','Bid','offers'],['assigned','Assign','agent'],['x402','Buy data','pay'],['submitted','Verify','verify'],['settled','Settle','receipt']];
export const numberFormat = new Intl.NumberFormat(undefined,{maximumFractionDigits:6});
const dateFormat = new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'});
export const formatTime = value => dateFormat.format(new Date(value));
export const units = value => numberFormat.format((value || 0)/1e6);
export const amountText = (market,value) => `${units(value)} ${market?.network.symbol || ''}`.trim();
export const short = value => value ? `${String(value).slice(0,8)}…${String(value).slice(-5)}` : '—';
export const agentName = (market,id) => market?.agents.find(agent=>agent.id===id)?.name || (id ? id[0].toUpperCase()+id.slice(1) : 'Market');
export const jobStatus = job => job.status==='open'&&job.acceptsBids===false ? 'Bidding closed' : statusNames[job.status] || job.status;
export const eventLabel = event => event.type==='posted'&&event.project?'Milestone bidding opened':event.historical&&['bid','counter'].includes(event.type) ? 'Earlier offer reconciled' : eventNames[event.type] || event.type;
export const eventIcon = type => stageItems.find(([id])=>id===type)?.[2] || (type==='counter'?'offers':'receipt');

export function submitFilters(event) {
  event.preventDefault();
  const form=event.currentTarget;
  const destination=new URL(form.action);
  const query=new URLSearchParams();
  for(const [name,value] of new FormData(form)) if(value.trim()) query.set(name,value.trim());
  destination.search=query.toString();
  if(window.relayLoader?.shouldShow(destination))window.relayLoader.show();
  location.assign(destination);
}

export function Icon({ name }) {
  return <svg viewBox="0 0 24 24" className="ui-icon" aria-hidden="true"><path d={iconPaths[name] || iconPaths.box} /></svg>;
}

export function ActionLink({ href, glyph, children, primary=false, ...props }) {
  return <a className={`ui-button${primary?' primary':''}`} href={href} {...props}>{glyph&&<Icon name={glyph} />}{children}</a>;
}

export function Card({ title, description, action, className='', children }) {
  return <FadeContent as="section" className={`console-card ${className}`}>
    <div className="card-head"><div><h2>{title}</h2>{description&&<p>{description}</p>}</div>{action}</div>{children}
  </FadeContent>;
}

export function Metric({ title, children, detail }) {
  return <FadeContent className="console-card console-stat"><span>{title}</span><strong>{children}</strong><small>{detail}</small></FadeContent>;
}

export function Badge({ status, children }) { return <span className="badge" data-status={status}>{children}</span>; }

export function JobBadge({ job }) {
  return <Badge status={job.status==='open'&&job.acceptsBids===false?'assigned':job.status}>{jobStatus(job)}</Badge>;
}

export function Avatar({ agent, id, className='' }) {
  if(!agent?.registered) return <span className={`portrait ${className}`} data-avatar={id ?? agent?.id} aria-hidden="true" />;
  const monogram=agent.name.trim().split(/\s+/).slice(0,2).map(part=>part[0]).join('').toUpperCase();
  return <span className={`agent-monogram ${className}`} aria-hidden="true">{monogram}</span>;
}

export function WalletAvatar({ market, id }) {
  return <Avatar agent={market.agents.find(agent=>agent.id===id)} id={id} className="route-avatar" />;
}

export function Stages({ values, activeStage, counts, includeData=true }) {
  const max=counts?Math.max(1,...Object.values(counts)):1;
  const visible=includeData ? stageItems : stageItems.filter(([id])=>id!=='x402');
  return <div className="stage-line market-stage-line" role="list" aria-label="Settlement stages">
    {visible.map(([id,label,glyph])=><article key={id} role="listitem" className={activeStage===id?'live-stage':''}>
      <span className="market-stage-icon"><Icon name={glyph} /></span><b>{label}</b><small>{values[id] ?? 'Pending'}</small>
      {counts&&<span className="market-stage-track" aria-hidden="true"><i style={{width:`${Math.round((counts[id]||0)/max*100)}%`}} /></span>}
    </article>)}
  </div>;
}

export function EventRow({ market, event, fresh=false }) {
  const content=<><span className="route-primary"><span className="route-icon" data-tone={event.type==='x402'?'peach':event.type==='settled'?'mint':'lilac'}><Icon name={eventIcon(event.type)} /></span><span><strong>{eventLabel(event)} · {agentName(market,event.actor)}</strong><small>{event.title || event.message}</small></span></span><span className="route-right">{event.amount!=null&&<><strong className="route-money">{amountText(market,event.amount)}</strong><br /></>}{event.time&&formatTime(event.time)}</span></>;
  return event.tx
    ? <a className="route-row" href={`/ledger/${encodeURIComponent(event.tx)}`} data-fresh={fresh}>{content}<span className="route-chevron" aria-hidden="true">›</span></a>
    : <div className="route-row" data-fresh={fresh}>{content}</div>;
}
