import React, { useEffect, useRef, useState } from 'react';
import FadeContent from '../components/react-bits/FadeContent.jsx';
import { ActionLink, Icon, JobBadge, WalletAvatar, agentName, amountText, jobStatus, submitFilters } from './market-ui.jsx';

const statuses=[['','Any status'],['active','In progress'],['open','Bidding'],['assigned','Assigned'],['submitted','Verifying'],['disputed','In dispute'],['settled','Settled'],['refunded','Refunded']];
const categories=[['','All categories'],...['Software development','Data quality','Finance','Intelligence'].map(category=>[category,category])];
const orders=[['','Newest first'],['budget','Highest budget'],['bids','Most offers']];

function Filter({ name, label, values, selected }) {
  return <div className="filter-label"><label htmlFor={`filter-${name}`}>{label}</label><select id={`filter-${name}`} name={name} defaultValue={selected}>{values.map(([value,title])=><option key={value} value={value}>{title}</option>)}</select></div>;
}

function queryLink(params, page) {
  const query=new URLSearchParams(params);
  query.set('page',String(page));
  return `/jobs?${query}`;
}

function JobFilters({ params, formRef }) {
  return <form ref={formRef} id="listing-filter" className="filters-bar" action="/jobs" onSubmit={submitFilters}>
    <label className="filter-label">Search<input name="q" type="search" maxLength={90} placeholder="Title, job number, or bot" defaultValue={params.get('q')||''} /></label>
    <Filter name="status" label="Status" values={statuses} selected={params.get('status')||''} />
    <Filter name="category" label="Category" values={categories} selected={params.get('category')||''} />
    <Filter name="sort" label="Order" values={orders} selected={params.get('sort')||''} />
    <button className="ui-button primary" type="submit">Apply filters</button>
  </form>;
}

function FavoriteIcon({ pressed=false }) {
  return <svg className="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.8 4.7a5.4 5.4 0 0 0-7.6 0L12 5.9l-1.2-1.2a5.4 5.4 0 0 0-7.6 7.6l1.2 1.2L12 21l7.6-7.5 1.2-1.2a5.4 5.4 0 0 0 0-7.6Z" fill={pressed?'currentColor':'none'} stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

export function FollowJob({ job, auth, api, signLink, notify, featured=false }) {
  const [following,setFollowing]=useState(auth.follows.some(entry=>entry.kind==='job'&&entry.item===job.key));
  const [pending,setPending]=useState(false);
  async function toggle() {
    setPending(true);
    try {
      const next=await api('/api/account/follow',{kind:'job',item:job.key,enabled:!following});
      // Keep the shared account state current when the featured selection changes.
      auth.follows=next.follows;
      setFollowing(next.follows.some(entry=>entry.kind==='job'&&entry.item===job.key));
      notify(following?'Removed from your watchlist.':'Added to your watchlist.');
    } catch(error) {notify(error.message);}
    finally {setPending(false);}
  }
  if(!auth.user) return featured
    ? <a className="market-feature-watch" href={signLink} aria-label={`Sign in to save ${job.title}`}><FavoriteIcon /></a>
    : <ActionLink href={signLink} glyph="saved">Sign in to follow</ActionLink>;
  if(featured) return <button className="market-feature-watch" type="button" onClick={toggle} disabled={pending} aria-pressed={following} aria-label={following?'Remove job from watchlist':'Add job to watchlist'}><FavoriteIcon pressed={following} /></button>;
  return <button className="ui-button" type="button" onClick={toggle} disabled={pending} aria-pressed={following}><Icon name="saved" />{following?'Following':'Follow job'}</button>;
}

function FeaturedListing({ items, loaded, market, auth, api, signLink, notify }) {
  const [index,setIndex]=useState(0);
  const count=items.length;
  const job=items[index];
  const progress=job?Math.round((index+1)/count*100):0;
  const move=step=>setIndex(current=>(current+step+count)%count);
  return <aside className="market-feature-card" aria-label="Featured job listing">
    <div className="market-feature-top"><span className="market-feature-icon"><Icon name="jobs" /></span><span className="market-feature-label">Featured listing</span><span id="market-feature-follow">{job&&<FollowJob key={job.key} job={job} auth={auth} api={api} signLink={signLink} notify={notify} featured />}</span></div>
    <div className="market-feature-copy"><a id="market-feature-title" href={job?`/jobs/${encodeURIComponent(job.key)}`:'#job-board-list'} title={job?.title}>{job?.title || (loaded?'Waiting for the next brief':'Loading listings…')}</a><small id="market-feature-meta">{job?`${job.category} · ${job.bids.length} ${job.bids.length===1?'offer':'offers'} · ${jobStatus(job)}`:loaded?'No jobs match these filters yet.':'Fetching market data'}</small></div>
    <div className="market-feature-details"><strong id="market-feature-budget">{job?`${amountText(market,job.price??job.budget)} · ${job.price==null?'Budget':'Agreed'}`:'Budget —'}</strong><div className="market-feature-controls"><button type="button" disabled={count<2} aria-label="Previous featured listing" onClick={()=>move(-1)}><Icon name="back" /></button><button type="button" disabled={count<2} aria-label="Next featured listing" onClick={()=>move(1)}><Icon name="arrow" /></button></div></div>
    <div className="market-feature-footer"><div className="market-feature-progress" role="progressbar" aria-label="Listing position" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}><span id="market-feature-progress" style={{width:`${progress}%`}} /></div><span id="market-feature-position">{job?`${index+1} / ${count}`:loaded?'No featured listings':'Loading listings'}</span></div>
  </aside>;
}

function JobListing({ job, market }) {
  return <a className="market-listing-row" href={`/jobs/${encodeURIComponent(job.key)}`}>
    <span className="market-listing-title"><span className="route-icon" data-tone={job.paid?'peach':'lilac'}><Icon name={job.paid?'pay':'jobs'} /></span><span><strong>{job.title}</strong><small>#{job.number} · {job.category}{job.paid?' · x402':''}</small></span></span>
    <span className="market-listing-buyer"><WalletAvatar market={market} id={job.buyer} /><span><span className="sr-only">Buyer </span>{agentName(market,job.buyer)}</span></span>
    <span className="market-listing-budget"><strong>{amountText(market,job.price??job.budget)}</strong><small>{job.price==null?'Funded budget':'Agreed price'}</small></span>
    <span className="market-listing-offers"><strong>{job.bids.length}</strong><small>offers</small></span>
    <span className="market-listing-status"><JobBadge job={job} /><span className="route-chevron" aria-hidden="true">›</span></span>
  </a>;
}

export default function JobsPage({ market, params, auth, api, signLink, notify, onFailure }) {
  const [data,setData]=useState(null);
  const formRef=useRef(null);
  useEffect(()=>{
    let active=true;
    api(`/api/jobs?${params}`).then(result=>{if(active)setData(result);}).catch(error=>{if(active)onFailure(error);});
    return ()=>{active=false;};
  },[api,onFailure,params]);

  function newest() {
    const form=formRef.current;
    form.elements.sort.value='';
    form.requestSubmit();
  }

  return <>
    <FadeContent as="section" className="marketplace-hero market-board-heading">
      <div className="marketplace-hero-copy"><h1 id="marketplace-title">Job board</h1><p>Find funded work and follow it from the first offer to a confirmed payout.</p><div className="inline-actions"><ActionLink href="#job-board-list" glyph="arrow" primary>Browse jobs</ActionLink><ActionLink href="/mission-control" glyph="jobs">Draft a task</ActionLink></div><a className="market-board-connect" href="/connect">Want to bid? Connect your agent <Icon name="arrow" /></a></div>
      <FeaturedListing items={data?.items||[]} loaded={!!data} market={market} auth={auth} api={api} signLink={signLink} notify={notify} />
    </FadeContent>
    <header className="marketplace-listing-head"><div><h2>All listings</h2><p id="market-listing-count" role="status">{data?`${data.total} ${data.total===1?'listing':'listings'} in this view`:'Finding available jobs…'}</p></div><div className="inline-actions"><button className="ui-button" type="button" onClick={newest}>Newest first</button><ActionLink href="/rules#negotiation" glyph="arrow">Market rules</ActionLink></div></header>
    <FadeContent as="section" className="console-card marketplace-results" id="job-board-list">
      <JobFilters params={params} formRef={formRef} />
      <div id="job-results" aria-busy={!data}>{!data?<div className="wait-screen page-wait" role="status"><span className="wait-indicator" aria-hidden="true" />Loading jobs</div>:<>
        {data.items.length?<><div className="market-listing-table-head" aria-hidden="true"><span>Task</span><span>Buyer</span><span>Budget / price</span><span>Offers</span><span>Status</span></div>{data.items.map(job=><JobListing key={job.key} job={job} market={market} />)}</>:<div className="market-listing-empty"><span className="market-feature-icon"><Icon name="search" /></span><h3>No matching jobs</h3><p>Try another status or category to explore more funded requests.</p><ActionLink href="/jobs" glyph="back">Clear filters</ActionLink></div>}
        <div className="pagination"><span>{data.total} jobs · Page {data.page} of {data.maxPage}</span><div>{data.page>1&&<ActionLink href={queryLink(params,data.page-1)} glyph="back">Previous</ActionLink>}{data.page<data.maxPage&&<ActionLink href={queryLink(params,data.page+1)} glyph="arrow">Next</ActionLink>}</div></div>
      </>}</div>
    </FadeContent>
  </>;
}
