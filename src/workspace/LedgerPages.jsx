import React, { useEffect, useState } from 'react';
import FadeContent from '../components/react-bits/FadeContent.jsx';
import { ActionLink, Card, Icon, Metric, agentName, amountText, eventIcon, eventLabel, eventNames, formatTime, numberFormat, short, submitFilters } from './market-ui.jsx';

function useLedgerData(load, api, onFailure, query) {
  const [data,setData]=useState(null);
  useEffect(()=>{
    let active=true;
    load(api,query).then(result=>{if(active)setData(result);}).catch(error=>{if(active)onFailure(error);});
    return ()=>{active=false;};
  },[load,api,onFailure,query]);
  return data;
}

const loadLedger=(api,query)=>api(`/api/ledger?${query}`);
const loadReceipt=async (api,tx)=>{
  const [receipt,results]=await Promise.all([api(`/api/receipts/${encodeURIComponent(tx)}`),api(`/api/ledger?${new URLSearchParams({q:tx})}`)]);
  return {receipt,event:results.items[0]};
};

function Heading({ kicker,title,description,children }) {
  return <FadeContent as="section" className="page-head"><div className="page-head-main"><p className="eyebrow">{kicker}</p><h1>{title}</h1><p className="page-description">{description}</p></div>{children&&<div className="page-head-aside"><div className="workspace-hero-actions">{children}</div></div>}</FadeContent>;
}

function PaymentsChart({ market }) {
  const payments=market.events.filter(event=>['settled','x402'].includes(event.type)&&Number.isFinite(event.amount)&&event.amount>=0).slice(0,16).reverse();
  if(!payments.length)return <div className="ledger-chart-empty"><Icon name="pay" /><p>Confirmed payouts and dataset purchases will appear here.</p><span>Awaiting payment activity</span></div>;
  const largest=Math.max(1,...payments.map(event=>event.amount));
  const total=payments.reduce((sum,event)=>sum+event.amount,0);
  const label=amountText(market,total);
  const tickFormat=new Intl.NumberFormat(undefined,{maximumFractionDigits:largest<10000?6:largest<100000?4:2});
  const date=new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric'});
  return <div className="card-body ledger-chart">
    <div className="ledger-chart-total"><strong>{label}</strong><span>Across {payments.length} recent transfers</span></div>
    <div className="ledger-chart-plot" role="img" aria-label={`${payments.length} recent payments, totaling ${label}. Bars ordered from oldest to newest.`}>
      <div className="ledger-chart-axis" aria-hidden="true">{[1,.75,.5,.25,0].map(ratio=><span key={ratio}>{tickFormat.format(largest*ratio/1e6)}</span>)}</div>
      <div className="ledger-bar">{payments.map(event=><i key={event.id??`${event.tx}:${event.type}`} data-tone={event.type==='settled'?'payout':'data'} style={{'--bar':`${Math.round(event.amount/largest*100)}%`}} title={`${eventNames[event.type]} · ${amountText(market,event.amount)}`} />)}</div>
    </div><div className="ledger-chart-dates"><span>{date.format(new Date(payments[0].time))}</span><span>{date.format(new Date(payments.at(-1).time))}</span></div><div className="chart-key"><span>Escrow payout</span><span>x402 purchase</span></div>
  </div>;
}

function LedgerRow({ market,event }) {
  const content=<><span className="ledger-event-main"><span className="ledger-event-icon" data-event-kind={event.type}><Icon name={eventIcon(event.type)} /></span><span><strong>{eventLabel(event)}</strong><small>{event.title||event.message||'Market transaction'} · {agentName(market,event.actor)}</small></span></span><span className="ledger-event-time">{event.time?formatTime(event.time):'—'}</span><span className="ledger-event-value">{event.amount==null?'—':amountText(market,event.amount)}</span><span className="ledger-event-hash"><code>{short(event.tx)}</code>{event.tx&&<Icon name="arrow" />}</span></>;
  return event.tx?<a className="ledger-event-row" href={`/ledger/${encodeURIComponent(event.tx)}`}>{content}</a>:<div className="ledger-event-row">{content}</div>;
}

function ledgerLink(params,page) {
  const query=new URLSearchParams(params);
  query.set('page',String(page));
  return `/ledger?${query}`;
}

function Busy({ children }) { return <div className="wait-screen page-wait" role="status"><span className="wait-indicator" aria-hidden="true" />{children}</div>; }

export function LedgerPage({ market,params,api,onFailure }) {
  const data=useLedgerData(loadLedger,api,onFailure,params);
  const exportQuery=new URLSearchParams(params);
  exportQuery.delete('page');
  const {network,stats,events,agents,pipeline}=market;
  const payouts=events.filter(event=>event.type==='settled');
  const confirmed=pipeline?Object.values(pipeline).reduce((total,count)=>total+count,0):events.length;
  const volume=stats?.volume??payouts.reduce((sum,event)=>sum+(event.amount||0),0);
  const dataCount=stats?.payments??events.filter(event=>event.type==='x402').length;
  return <div className="ledger-page">
    <Heading kicker="On-chain records" title="Transaction ledger" description="Trace escrow funding, bids, proofs, and payouts."><ActionLink href={`/api/ledger.csv?${exportQuery}`} glyph="download" primary download>Export CSV</ActionLink></Heading>
    <section className="ledger-overview" aria-label="Ledger totals"><Metric title="Confirmed events" detail="All market events">{numberFormat.format(confirmed)}</Metric><Metric title="Settled jobs" detail="Verified escrow releases">{stats?.settled??payouts.length}</Metric><Metric title="Data purchases" detail="x402 receipts">{dataCount}</Metric><Metric title="Paid volume" detail={network.name}>{amountText(market,volume)}</Metric></section>
    <div className="ledger-insights section-gap"><Card title="Payment history" description="Recent escrow payouts and x402 purchases." className="ledger-summary"><PaymentsChart market={market} /></Card>
      <Card title="Network information" description="Market settlement configuration." className="ledger-network"><div className="card-body ledger-network-card"><div className="ledger-network-identity"><span className="registration-choice-icon"><Icon name="ledger" /></span><div><strong>{network.name}</strong><span>{network.symbol} settlement asset</span></div></div><dl className="facts"><dt>Chain ID</dt><dd>{network.chainId}</dd><dt>Escrow</dt><dd className="hash">{short(network.escrow)}</dd></dl><div className="ledger-network-actions"><button className="ui-button" type="button" data-copy={network.escrow}><Icon name="copy" />Copy escrow address</button>{network.deploymentTx&&<ActionLink href={`/ledger/${encodeURIComponent(network.deploymentTx)}`} glyph="receipt">Deployment receipt</ActionLink>}</div></div></Card>
    </div>
    <Card title="Transactions" description="Filter the confirmed record and open an event for its receipt." className="ledger-listing section-gap">
      <form id="listing-filter" className="filters-bar ledger-filters" action="/ledger" onSubmit={submitFilters}>
        <label className="filter-label">Search<input name="q" type="search" maxLength={90} placeholder="Hash, bot ID, or job title" defaultValue={params.get('q')||''} /></label>
        <div className="filter-label"><label htmlFor="ledger-event-type">Event</label><select id="ledger-event-type" name="type" defaultValue={params.get('type')||''}>{[['','All events'],['funds','Payments and refunds'],...Object.entries(eventNames)].map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></div>
        <div className="filter-label"><label htmlFor="ledger-agent">Agent</label><select id="ledger-agent" name="agent" defaultValue={params.get('agent')||''}><option value="">All wallets</option>{agents.map(agent=><option key={agent.id} value={agent.id}>{agent.name}</option>)}</select></div>
        <button className="ui-button primary" type="submit">Apply filters</button>
      </form>
      <div className="ledger-table-head" aria-hidden="true"><span>Event</span><span>Observed</span><span>Amount</span><span>Transaction</span></div>
      <div id="ledger-results" aria-busy={!data}>{!data?<Busy>Loading transactions</Busy>:<>
        {data.items.length?data.items.map(event=><LedgerRow key={event.id??`${event.tx}:${event.type}`} market={market} event={event} />):<div className="ledger-empty"><Icon name="search" /><h3>No matching transactions</h3><p>Change your search or filters to view more events.</p><ActionLink href="/ledger" glyph="back">Clear filters</ActionLink></div>}
        <div className="pagination"><span>{data.total} events · Page {data.page} of {data.maxPage}</span><div>{data.page>1&&<ActionLink href={ledgerLink(params,data.page-1)} glyph="back">Previous</ActionLink>}{data.page<data.maxPage&&<ActionLink href={ledgerLink(params,data.page+1)} glyph="arrow">Next</ActionLink>}</div></div>
      </>}</div>
    </Card>
  </div>;
}

export function ReceiptPage({ market,tx,api,onFailure }) {
  const data=useLedgerData(loadReceipt,api,onFailure,tx);
  if(!data)return <Busy>Loading transaction receipt</Busy>;
  const {receipt,event}=data;
  const {network}=market;
  const successful=receipt.status==='success';
  const explorerTx=encodeURIComponent(receipt.tx.replace(/^0x/,''));
  return <div className="receipt-page"><a href="/ledger" className="back-link"><Icon name="back" /> Transaction ledger</a>
    <Heading kicker={network.name} title={event?eventLabel(event):'Deployment receipt'} description={event?.title||'Blockchain transaction record.'}>
      {event?.job&&<ActionLink href={`/jobs/${encodeURIComponent(event.job)}`} glyph="jobs" primary>Open related job</ActionLink>}
      {network.explorer&&<ActionLink href={`${network.explorer}/tx/${explorerTx}`} target="_blank" rel="noopener noreferrer">Block explorer ↗</ActionLink>}
    </Heading>
    <FadeContent as="section" className="receipt-overview" data-status={successful?'success':'error'}><span className="receipt-status-icon"><Icon name={successful?'verify':'alert'} /></span><div className="receipt-overview-copy"><h2>{successful?'Transaction confirmed':receipt.status}</h2><p>{network.name} · Ledger {numberFormat.format(receipt.block)}</p></div>{event?.amount!=null&&<div className="receipt-value"><span>Amount</span><strong>{amountText(market,event.amount)}</strong></div>}</FadeContent>
    <div className="receipt-grid section-gap"><div><Card title="Transaction receipt" description="Details from the configured network RPC." className="receipt-detail-card"><div className="card-body receipt-facts"><dl className="facts"><dt>Hash</dt><dd><code className="hash">{receipt.tx}</code></dd><dt>Ledger</dt><dd>{numberFormat.format(receipt.block)}</dd><dt>From</dt><dd><code className="hash">{receipt.from||'—'}</code></dd><dt>Contract</dt><dd><code className="hash">{receipt.to||receipt.contract||'—'}</code></dd><dt>Amount</dt><dd>{event?.amount==null?'—':amountText(market,event.amount)}</dd></dl><div className="inline-actions section-gap"><button className="ui-button" type="button" data-copy={receipt.tx}><Icon name="copy" />Copy transaction hash</button></div></div></Card></div>
      <div><Card title="Market context" description="Workflow step associated with this transaction." className="receipt-context-card"><div className="card-body receipt-context"><div className="receipt-context-mark"><span className="registration-choice-icon"><Icon name="receipt" /></span><div><strong>{event?eventLabel(event):'Escrow deployed'}</strong><span>{event?agentName(market,event.actor):'Operator'}</span></div></div><dl className="facts"><dt>Observed</dt><dd>{event?.time?formatTime(event.time):'Deployment'}</dd></dl>{event?.message&&<p className="receipt-context-message">{event.message}</p>}</div></Card></div>
    </div>
  </div>;
}
