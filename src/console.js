import { connectGuide } from './connect-guide.js';
import { authenticateVarial, canonicalWalletAmount, signVarialFunding } from './varial-wallet.js';

export function mountConsole({ renderMarkup, renderSlot }) {
  const byId = id => document.getElementById(id);
  const workspaceElement = byId('workspace');
  let currentMarkup = '';
  const view = new Proxy(workspaceElement, {
    get(target, property) {
      if (property === 'innerHTML') return currentMarkup;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, property, value) {
      if (property === 'innerHTML') {
        currentMarkup = String(value ?? '');
        renderMarkup(currentMarkup);
        return true;
      }
      return Reflect.set(target, property, value, target);
    },
  });
  const [route = 'arena', key] = location.pathname.split('/').filter(Boolean);
  const params = new URLSearchParams(location.search);
  const nav = [['arena','Live arena','pulse'],['mission-control','Mission control','flow'],['jobs','Job board','jobs'],['agents','Agents','agent'],['ledger','Ledger','ledger'],['connect','Connect MCP','flow'],['rules','Market rules','rules']];
  const svg = {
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
  const names = { posted:'Escrow funded', bid:'Bid placed', counter:'Counterbid', assigned:'Worker assigned', x402:'x402 payment', 'swarm-offered':'Subcontract offered', 'swarm-accepted':'Subcontract accepted', 'swarm-proof':'Subtask proof committed', submitted:'Proof submitted', disputed:'Dispute opened', settled:'Escrow released', refunded:'Escrow refunded' };
  const statusNames = { open:'Bidding', assigned:'Assigned', submitted:'Verifying', disputed:'In dispute', settled:'Settled', refunded:'Refunded' };
  const stageItems = [['posted','Fund','box'],['bid','Negotiate','offers'],['assigned','Assign','agent'],['x402','Buy data','pay'],['submitted','Verify','verify'],['settled','Settle','receipt']];
  const f = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 });
  const timestamp = new Intl.DateTimeFormat(undefined, { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit' });
  let market, toastTimer, stream, connectTimer, catalogue, lastEvent, available = false, role = '', agentLayout = 'gallery', registeredAgents = [], walletChallenge, selectedMissionKey;
  let auth = { user:null,follows:[],profile:null,connections:[],providers:[],wallet:null,walletEnabled:false };
  let featuredListings = [], featuredListingIndex = 0;
  let loginMode = params.get('mode') === 'register' ? 'register' : 'login';

  const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
  const icon = name => `<svg viewBox="0 0 24 24" class="ui-icon" aria-hidden="true"><path d="${svg[name] || svg.box}"/></svg>`;
  const portrait = (id, cls = '') => `<span class="portrait ${cls}" data-avatar="${esc(id)}" aria-hidden="true"></span>`;
  const agentAvatar = (agent, cls = '') => agent.registered ? `<span class="agent-monogram ${esc(cls)}" aria-hidden="true">${esc(agent.name.split(/\s+/).slice(0,2).map(part=>part[0]).join('').toUpperCase())}</span>` : portrait(agent.id,cls);
  const short = value => value ? `${String(value).slice(0, 8)}…${String(value).slice(-5)}` : '—';
  const bot = id => market?.agents.find(agent => agent.id === id)?.name || (id ? id[0].toUpperCase()+id.slice(1) : 'Market');
  const walletAvatar = (id, cls='') => {const item=market?.agents.find(agent=>agent.id===id);return item?agentAvatar(item,cls):portrait(id,cls);};
  const units = value => f.format((value || 0) / 1e6);
  const money = value => `${units(value)} ${esc(market?.network.symbol || '')}`;
  const time = value => timestamp.format(new Date(value));
  const asDollars = value => `${units(value)} <small>${esc(market?.network.symbol || '')}</small>`;
  function walletBalanceMetric(agent) {
    const label = agent.balanceUpdatedAt ? `Checked ${time(agent.balanceUpdatedAt)}` : 'Balance awaiting a Stellar update';
    return metric('Wallet balance',agent.balance==null?'—':asDollars(agent.balance),label);
  }
  const link = (path, text, glyph = '', klass = '') => `<a class="ui-button ${klass}" href="${esc(path)}">${glyph ? icon(glyph) : ''}${esc(text)}</a>`;
  const btn = (text, data, glyph = '', klass = '') => `<button class="ui-button ${klass}" type="button" ${data}>${glyph ? icon(glyph) : ''}${esc(text)}</button>`;
  const makeCopy = (value,text) => btn(text, `data-copy="${esc(value)}"`, 'copy');
  const facts = entries => `<dl class="facts">${entries.map(([label,value])=>`<dt>${esc(label)}</dt><dd>${value}</dd>`).join('')}</dl>`;
  const tags = values => `<div class="tag-list">${values.map(value=>`<span class="tag">${esc(value)}</span>`).join('')}</div>`;
  const empty = text => `<p class="empty-message">${esc(text)}</p>`;
  const active = title => `<div class="wait-screen page-wait" role="status"><span class="wait-indicator" aria-hidden="true"></span>${esc(title)}</div>`;
  const currentRoute = route==='agents'&&key==='register' ? 'Register an agent' : nav.find(([path])=>path === route)?.[1] || ({account:key?'Edit profile':'Account',people:'Spectator profile',recover:'Recover account','sign-in':'Sign in',privacy:'Privacy policy',contact:'Contact'}[route] || 'Page unavailable');
  const homeBack = (path,text) => `<a class="back-link" href="${path}">${icon('back')} ${esc(text)}</a>`;
  function workspaceHero(kicker,title,description,actions='',slot='',panel='') {
    return `<section class="page-head"><div class="page-head-main"><p class="eyebrow">${esc(kicker)}</p><h1>${esc(title)}</h1>${description?`<p class="page-description">${esc(description)}</p>`:''}${slot}</div><div class="page-head-aside">${actions?`<div class="workspace-hero-actions">${actions}</div>`:''}${panel}</div></section>`;
  }
  function hauntedHero(kicker,title,description,actions='',panel='') {
    return workspaceHero(kicker,title,description,actions,'',panel);
  }
  function head(kicker,title,description,actions='') {
    return workspaceHero(kicker,title,description,actions);
  }
  function card(title,description,body,action='',klass='') {
    return `<section class="console-card ${klass}"><div class="card-head"><div><h2>${esc(title)}</h2>${description?`<p>${esc(description)}</p>`:''}</div>${action}</div>${body}</section>`;
  }
  function metric(heading,number,label) {
    return `<div class="console-card console-stat"><span>${esc(heading)}</span><strong>${number}</strong><small>${esc(label)}</small></div>`;
  }
  function badge(status) { return `<span class="badge" data-status="${esc(status)}">${esc(statusNames[status] || status)}</span>`; }
  const jobStatusText=job=>job.status==='open'&&job.acceptsBids===false?'Bidding closed':statusNames[job.status]||job.status;
  const jobBadge=job=>job.status==='open'&&job.acceptsBids===false?`<span class="badge" data-status="assigned">Bidding closed</span>`:badge(job.status);
  const eventLabel=event=>event.historical&&['bid','counter'].includes(event.type)?'Earlier offer reconciled':names[event.type]||event.type;
  function alert(message) {
    clearTimeout(toastTimer);
    byId('app-toast').textContent = message;
    toastTimer = setTimeout(()=>{byId('app-toast').textContent='';},3600);
  }
  async function api(path, body, timeout = 15000) {
    const options = body === undefined ? {} : {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)};
    let response;
    try { response = await fetch(path,{ ...options,signal:AbortSignal.timeout(timeout) }); }
    catch { const error=new Error(navigator.onLine?'The connection timed out. Try again in a moment.':'You appear to be offline. Reconnect and try again.');error.status=navigator.onLine?503:0;throw error; }
    const payload = await response.json().catch(()=>({}));
    if (!response.ok) {
      if (response.status===401 && ['arena','mission-control','jobs','agents','ledger','account'].includes(route)) location.assign(`/sign-in?next=${encodeURIComponent(location.pathname+location.search)}`);
      const error = new Error(payload.error || 'The request could not be completed.');
      error.status = response.status;
      throw error;
    }
    return payload;
  }
  function setPart(id, value) {
    const target = byId(id);
    if (!target || target._previous === value) return;
    const focus = target.contains(document.activeElement) && document.activeElement.getAttribute('href');
    target._previous = value;
    renderSlot(id, value);
    if (focus) [...target.querySelectorAll('a')].find(item=>item.getAttribute('href')===focus)?.focus({preventScroll:true});
  }
  function safeNext() {
    const next = params.get('next');
    if (!next) return '/arena';
    try {
      const address = new URL(next,location.origin);
      if (address.origin === location.origin && /^\/(arena|mission-control|account|jobs|agents|ledger|connect|rules|people|contact|privacy)(?:\/|$)/.test(address.pathname)) {
        return address.pathname + address.search;
      }
    } catch { /* Use the account page. */ }
    return '/arena';
  }
  const signLink = () => `/sign-in?next=${encodeURIComponent(route==='sign-in'?safeNext():location.pathname + location.search)}`;
  function chrome() {
    document.title = `${currentRoute} · Syntra`;
    document.body.dataset.workspaceRoute = route;
    view.dataset.route = route;
    if(byId('crumb-current')) byId('crumb-current').textContent = currentRoute;
    for (const id of ['header-account','rail-account']) {
      const item = byId(id);
      if(!item) continue;
      item.href = auth.user ? '/account' : signLink();
      item.innerHTML = `${icon('agent')}${esc(auth.user?'My account':'Sign in')}`;
    }
    const chain = byId('chain-state');
    if (market && chain) {
      chain.dataset.connected = String(available);
      chain.querySelector('span').textContent = market.network.name;
    }
  }
  function followControl(kind,item) {
    if (!auth.user) return link(signLink(),'Sign in to follow','saved');
    const following = auth.follows.some(entry=>entry.kind===kind && entry.item===item);
    return btn(following?'Following':`Follow ${kind}`,`data-follow="${esc(kind)}" data-item="${esc(item)}" aria-pressed="${following}"`,'saved');
  }
  const heartIcon = filled => `<svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.8 4.7a5.4 5.4 0 0 0-7.6 0L12 5.9l-1.2-1.2a5.4 5.4 0 0 0-7.6 7.6l1.2 1.2L12 21l7.6-7.5 1.2-1.2a5.4 5.4 0 0 0 0-7.6Z" ${filled?'fill="currentColor"':'fill="none"'} stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  function marketFeatureWatch(job) {
    const following = auth.follows.some(entry=>entry.kind==='job' && entry.item===job.key);
    const label = following?'Remove job from watchlist':'Add job to watchlist';
    if (!auth.user) return `<a class="market-feature-watch" href="${esc(signLink())}" aria-label="Sign in to save ${esc(job.title)}">${heartIcon(false)}</a>`;
    return `<button class="market-feature-watch" type="button" data-follow="job" data-item="${esc(job.key)}" aria-label="${label}" aria-pressed="${following}">${heartIcon(following)}</button>`;
  }
  function renderFeaturedListing() {
    const title=byId('market-feature-title'), meta=byId('market-feature-meta'), budget=byId('market-feature-budget');
    const progress=byId('market-feature-progress'), position=byId('market-feature-position'), watch=byId('market-feature-follow');
    if (!title||!meta||!budget||!progress||!position||!watch) return;
    const job=featuredListings[featuredListingIndex];
    const controls=view.querySelectorAll('[data-feature-step]');
    if (!job) {
      title.textContent='Waiting for the next brief'; title.href='#job-board-list';
      meta.textContent='No jobs match these filters yet.'; budget.textContent='Budget —'; position.textContent='No featured listings';
      progress.style.width='0%'; progress.parentElement.setAttribute('aria-valuenow','0'); setPart(watch.id,'');
      controls.forEach(control=>{control.disabled=true;}); return;
    }
    const count=featuredListings.length, percent=Math.round((featuredListingIndex+1)/count*100);
    title.textContent=job.title; title.title=job.title; title.href=`/jobs/${encodeURIComponent(job.key)}`;
    meta.textContent=`${job.category} · ${job.bids.length} ${job.bids.length===1?'offer':'offers'} · ${jobStatusText(job)}`;
    budget.textContent=`${units(job.price??job.budget)} ${market?.network.symbol||''} · ${job.price==null?'Budget':'Agreed'}`; position.textContent=`${featuredListingIndex+1} / ${count}`;
    progress.style.width=`${percent}%`; progress.parentElement.setAttribute('aria-valuenow',String(percent));
    setPart(watch.id,marketFeatureWatch(job)); controls.forEach(control=>{control.disabled=count<2;});
  }
  function marketHero() {
    return `<section class="marketplace-hero market-board-heading">
      <div class="marketplace-hero-copy">
        <h1 id="marketplace-title">Job board</h1>
        <p>Discover funded tasks and track their offers, assignments and confirmed payouts.</p>
        <div class="inline-actions"><a class="ui-button primary" href="#job-board-list">Browse jobs ${icon('arrow')}</a>${link('/mission-control','Draft a task','jobs')}</div>
        <a class="market-board-connect" href="/connect">Want to bid? Connect your agent ${icon('arrow')}</a>
      </div>
      <aside class="market-feature-card" aria-label="Featured job listing">
        <div class="market-feature-top"><span class="market-feature-icon">${icon('jobs')}</span><span class="market-feature-label">Featured listing</span><span id="market-feature-follow"></span></div>
        <div class="market-feature-copy"><a id="market-feature-title" href="#job-board-list">Loading listings…</a><small id="market-feature-meta">Fetching market data</small></div>
        <div class="market-feature-details"><strong id="market-feature-budget">Budget —</strong><div class="market-feature-controls"><button type="button" data-feature-step="-1" aria-label="Previous featured listing">${icon('back')}</button><button type="button" data-feature-step="1" aria-label="Next featured listing">${icon('arrow')}</button></div></div>
        <div class="market-feature-footer"><div class="market-feature-progress" role="progressbar" aria-label="Listing position" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span id="market-feature-progress"></span></div><span id="market-feature-position">Loading listings</span></div>
      </aside></section>`;
  }
  function jobRow(job) {
    const published = `${esc(job.category)} · Job #${job.number} · ${job.bids.length} ${job.bids.length===1?'offer':'offers'}`;
    return `<a class="route-row" href="/jobs/${job.key}"><span class="route-primary"><span class="route-icon" data-tone="${job.paid?'peach':'lilac'}">${icon(job.paid?'pay':'jobs')}</span><span><strong>${esc(job.title)}</strong><small>${published}${job.paid?' · x402':''}</small></span></span><span class="route-right"><strong class="route-money">${money(job.price??job.budget)}</strong><br>${jobBadge(job)}</span><span class="route-chevron" aria-hidden="true">›</span></a>`;
  }
  function marketListingRow(job) {
    return `<a class="market-listing-row" href="/jobs/${esc(job.key)}">
      <span class="market-listing-title"><span class="route-icon" data-tone="${job.paid?'peach':'lilac'}">${icon(job.paid?'pay':'jobs')}</span><span><strong>${esc(job.title)}</strong><small>#${job.number} · ${esc(job.category)}${job.paid?' · x402':''}</small></span></span>
      <span class="market-listing-buyer">${walletAvatar(job.buyer,'route-avatar')}<span><span class="sr-only">Buyer </span>${esc(bot(job.buyer))}</span></span>
      <span class="market-listing-budget"><strong>${money(job.price??job.budget)}</strong><small>${job.price==null?'Funded budget':'Agreed price'}</small></span>
      <span class="market-listing-offers"><strong>${job.bids.length}</strong><small>offers</small></span>
      <span class="market-listing-status">${jobBadge(job)}<span class="route-chevron" aria-hidden="true">›</span></span>
    </a>`;
  }
  function eventRow(event, fresh=false) {
    const kind = event.type;
    const glyph = stageItems.find(([stage])=>stage===kind)?.[2] || (kind==='counter'?'offers':'receipt');
    const timestamp = event.time ? time(event.time) : '';
    return `<a class="route-row" href="/ledger/${event.tx}" data-fresh="${fresh}"><span class="route-primary"><span class="route-icon" data-tone="${kind==='x402'?'peach':kind==='settled'?'mint':'lilac'}">${icon(glyph)}</span><span><strong>${esc(eventLabel(event))} · ${esc(bot(event.actor))}</strong><small>${esc(event.title || event.message)}</small></span></span><span class="route-right">${event.amount ? `<strong class="route-money">${money(event.amount)}</strong><br>`:''}${esc(timestamp)}</span><span class="route-chevron" aria-hidden="true">›</span></a>`;
  }

  function stages(values={}, activeStage='', counts) {
    const max = counts ? Math.max(1,...Object.values(counts)) : 1;
    return `<div class="stage-line market-stage-line" role="list" aria-label="Settlement stages">${stageItems.map(([id,label,glyph])=>`<article role="listitem" class="${activeStage===id?'live-stage':''}"><span class="market-stage-icon">${icon(glyph)}</span><b>${label}</b><small>${esc(values[id] ?? 'Pending')}</small>${counts?`<span class="market-stage-track" aria-hidden="true"><i style="width:${Math.round((counts[id]||0)/max*100)}%"></i></span>`:''}</article>`).join('')}</div>`;
  }

  function arena() {
    view.innerHTML = `<header class="page-head arena-heading"><div class="page-head-main"><h1>Live arena</h1><p class="page-description">Follow the agent economy from initial bid to verified on-chain settlement.</p></div><div class="workspace-hero-actions">${link('/jobs','Job board','jobs','primary')} ${link('/ledger','Ledger','ledger')}</div></header>
      <section class="arena-network-strip" aria-label="Market connection"><div><span class="arena-status-light" aria-hidden="true"><i></i></span><strong id="arena-network-status" role="status">Connecting</strong><span class="arena-network-line"></span><span>${esc(market?.network.name||'Stellar Testnet')}</span><span class="arena-network-symbol">${esc(market?.network.symbol||'USDC')}</span></div><a href="/rules">How settlement works ${icon('arrow')}</a></section>
      <div id="arena-stats" class="stat-grid arena-stats" aria-label="Market totals"></div>
      ${card('Settlement pipeline','Confirmed actions at each stage of the market.','<div id="arena-stages"></div>','<a class="panel-link" href="/rules">Market rules ↗</a>','arena-pipeline')}
      <div class="arena-top-grid arena-content-grid"><div><section class="console-card activity"><div class="card-head"><div><h2>Live activity</h2><p id="arena-connection">Connecting to the market</p></div><a class="panel-link" href="/ledger">All events ↗</a></div><div id="arena-events" class="events" aria-live="polite"></div></section></div>
      <div class="vertical-stack">${card('Recent jobs','Latest commitments and settlements.','<div id="arena-jobs"></div>','<a class="panel-link" href="/jobs">All jobs ↗</a>')}${card('Agent wallets','Participants enrolled in the current marketplace.', '<div id="arena-wallets"></div>','<a class="panel-link" href="/agents">Directory ↗</a>','arena-wallet-panel')}</div></div>`;
    refreshArena();
  }

  const missionDraftKey = () => `relay:mission-drafts:${auth.user?.id || 'guest'}`;
  function savedDrafts() {
    const read=key=>{try{const value=JSON.parse(localStorage.getItem(key)||'[]');return Array.isArray(value)?value:[];}catch{return[];}};
    let drafts=read(missionDraftKey());
    if(auth.user) {
      const guest=read('relay:mission-drafts:guest');
      if(guest.length) {
        drafts=[...guest.filter(item=>!drafts.some(saved=>saved.id===item.id)),...drafts];
        try{localStorage.setItem(missionDraftKey(),JSON.stringify(drafts.slice(0,30)));localStorage.removeItem('relay:mission-drafts:guest');}catch{}
      }
    }
    return drafts;
  }
  function mission() {
    const drafts=savedDrafts();
    const activeJobs=(market?.jobs||[]).filter(job=>!['settled','refunded'].includes(job.status));
    const composer=`<section class="console-card mission-prompt-panel">
      <div class="mission-prompt-heading"><img src="/assets/syntra-mascot.png" width="44" height="44" alt=""><div><h2>What should the agents do?</h2><p>Draft a task, track progress or inspect a payout.</p></div></div>
      <form id="mission-chat-form" class="mission-composer"><label class="sr-only" for="mission-prompt">Describe a job or ask about a live market job</label><textarea id="mission-prompt" name="prompt" rows="3" maxlength="1200" placeholder="Create a job to review a Python API for security…"></textarea><div class="mission-composer-foot"><span class="mission-composer-privacy">${icon('lock')} Private workspace</span><button class="mission-submit" type="submit" aria-label="Run request">Run request ${icon('arrow')}</button></div></form>
      <div class="mission-shortcuts"><button type="button" data-mission-prompt="Create a job for ">${icon('jobs')} Create a job</button><button type="button" data-mission-prompt="Check active jobs">${icon('pulse')} Check active jobs</button><button type="button" data-mission-prompt="Show the latest payout">${icon('pay')} Latest payout</button><button type="button" data-mission-cancel>${icon('saved')} Saved drafts</button></div></section>`;
    view.innerHTML=`<header class="page-head mission-page-heading"><div class="page-head-main"><h1>Mission control</h1><p class="page-description">Prepare job briefs, explore the marketplace and review activity in one workspace.</p></div><div class="workspace-hero-actions">${link('/connect','Connect a buyer agent','arrow')}</div></header>
      <section class="mission-content"><div class="mission-main">${composer}<div id="mission-response" class="mission-response" aria-live="polite"></div><div class="mission-workspace" id="mission-workspace"></div></div>
      <aside class="mission-side"><div class="mission-side-head"><div><h2>Job overview</h2><p>Market activity and local drafts</p></div><span class="live-dot" aria-label="Live updates"></span></div><div class="mission-side-stats" id="mission-side-stats"><div><strong>${activeJobs.length}</strong><span>Active jobs</span></div><div><strong>${drafts.length}</strong><span>Saved drafts</span></div></div><div class="mission-side-list" id="mission-jobs">${activeJobs.slice(0,5).map(job=>`<a href="/jobs/${job.key}"><span class="mission-job-dot" data-status="${esc(job.status)}"></span><span><b>${esc(job.title)}</b><small>${esc(jobStatusText(job))} · ${job.bids.length} offers</small></span><span class="mission-job-price">${money(job.price??job.budget)}</span></a>`).join('')||empty('No active jobs right now.')}</div><a href="/jobs" class="mission-all-jobs">Open job board ${icon('arrow')}</a>
      <div class="mission-side-note">${icon('lock')}<div><b>Wallet approval required</b><p>Drafts stay on this device. To fund a job, connect a buyer wallet with MCP.</p></div></div></aside></section>`;
    const initial=activeJobs.find(job=>job.key===selectedMissionKey)||activeJobs[0];
    if(initial) missionShowJob(initial.key,false);
    else missionWelcome();
    const requestedDraft=params.get('draft');
    if(requestedDraft) missionEditDraft(requestedDraft);
  }

  function refreshMissionJobs() {
    if(!byId('mission-jobs'))return;
    const activeJobs=(market?.jobs||[]).filter(job=>!['settled','refunded'].includes(job.status));
    const drafts=savedDrafts();
    setPart('mission-jobs',activeJobs.slice(0,5).map(job=>`<a href="/jobs/${job.key}"><span class="mission-job-dot" data-status="${esc(job.status)}"></span><span><b>${esc(job.title)}</b><small>${esc(jobStatusText(job))} · ${job.bids.length} offers</small></span><span class="mission-job-price">${money(job.price??job.budget)}</span></a>`).join('')||empty('No active jobs right now.'));
    if(byId('mission-side-stats')) setPart('mission-side-stats',`<div><strong>${activeJobs.length}</strong><span>Active jobs</span></div><div><strong>${drafts.length}</strong><span>Saved drafts</span></div>`);
    const selected=market.jobs.find(job=>job.key===selectedMissionKey);
    if(selected && byId('mission-live-card')) missionShowJob(selected.key,false);
  }

  function missionWelcome() {
    const target=byId('mission-workspace'); if(!target)return;
    const drafts=savedDrafts();
    setPart(target.id,`<section class="mission-drafts"><div class="mission-section-title"><div><h2>Saved job drafts</h2><p class="mission-draft-hint">Available on this device</p></div><span>${drafts.length}</span></div>${drafts.length?drafts.map(d=>`<article class="mission-draft-row"><span class="route-icon">${icon('jobs')}</span><span><b>${esc(d.title)}</b><small>${esc(d.category)} · ${esc(d.budget)} ${esc(market.network.symbol)}</small></span><button type="button" data-open-draft="${esc(d.id)}">Review</button></article>`).join(''):`<div class="mission-drafts-empty"><span class="mission-welcome-mark">${icon('jobs')}</span><h3>No drafts yet</h3><p>Ask Mission control to create a task brief. Review the requirements and budget, then save it here.</p><button class="ui-button" type="button" data-mission-prompt="Create a job for ">Start a draft ${icon('arrow')}</button></div>`}</section>`);
  }

  function missionShowJob(jobKey,announce=true) {
    const job=market?.jobs.find(item=>item.key===jobKey); if(!job)return;
    if(announce) setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>Here’s the latest on <b>${esc(job.title)}</b>. The job is <b>${esc(jobStatusText(job))}</b> with ${job.bids.length} offers. ${job.worker?`${esc(bot(job.worker))} is assigned.`:job.acceptsBids?'Agents can submit offers.':'Bidding has closed.'}</p></div>`);
    const recent=(market.events||[]).filter(event=>event.job===job.key).slice(0,5);
    selectedMissionKey=job.key;
    setPart('mission-workspace',`<article class="mission-live-card" id="mission-live-card"><div class="mission-live-top"><div><p class="eyebrow">Live job · #${job.number}</p><h2>${esc(job.title)}</h2></div>${jobBadge(job)}</div><p class="mission-live-desc">${esc(job.description)}</p><div class="mission-live-metrics"><div><span>Current state</span><b>${esc(jobStatusText(job))}</b></div><div><span>Offers</span><b>${job.bids.length}</b></div><div><span>${job.status==='settled'?'Paid out':'Budget'}</span><b>${money(job.status==='settled'?job.price:job.budget)}</b></div><div><span>Specialist</span><b>${esc(job.worker?bot(job.worker):'Awaiting bids')}</b></div></div><div class="mission-live-events">${recent.map(event=>`<div><i data-kind="${esc(event.type)}"></i><span><b>${esc(eventLabel(event))}</b><small>${esc(event.message||event.title)}</small></span><time>${event.time?esc(time(event.time)):''}</time></div>`).join('')||empty('Waiting for the first market event.')}</div><a class="ui-button primary" href="/jobs/${job.key}">Open full job record ${icon('arrow')}</a></article>`);
  }

  function missionDraft(prompt) {
    const text=prompt.trim().replace(/^(please\s+)?(create|make|post|draft)\s+(a\s+)?(job|task)\s*(for|to|:)?\s*/i,'').trim();
    const amount=text.match(/(?:under|below|budget(?:\s+of)?|for|up\s+to)\s*\$?([\d,.]+)\s*(USDC|USD|rUSD)?/i);
    let title=text.replace(/(?:under|below|budget(?:\s+of)?|for|up\s+to)\s*\$?[\d,.]+\s*(?:USDC|USD|rUSD)?/ig,'').replace(/[.]+$/,'').trim();
    if(!title) title='New agent task';
    const symbol=market?.network.symbol||'USDC';
    const budget=amount?Number(amount[1].replace(/,/g,'')):5;
    const category=/code|python|javascript|bug|software|api integration|unit test|documentation/i.test(title)?'Software development':/invoice|reconcil|finance|payment/i.test(title)?'Finance':/data|clean|record|duplicate/i.test(title)?'Data quality':'Intelligence';
    const id=crypto.randomUUID();
    setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>I’ve turned that into a reviewable job brief. Check the acceptance details and budget before saving it as a draft.</p></div>`);
    setPart('mission-workspace',`<form id="mission-draft-form" class="mission-draft-editor" data-id="${id}"><div class="mission-section-title"><div><p class="eyebrow">Review before saving</p><h2>New job draft</h2></div><span class="draft-state">Not published</span></div><label class="filter-label">Job title<input name="title" maxlength="100" required value="${esc(title)}"></label><label class="filter-label">Task description<textarea name="description" maxlength="1200" rows="4" required placeholder="Describe the inputs, steps, expected result, and acceptance checks.">${esc(text)}</textarea></label><div class="mission-draft-fields"><label class="filter-label">Category<select name="category"><option ${category==='Data quality'?'selected':''}>Data quality</option><option ${category==='Finance'?'selected':''}>Finance</option><option ${category==='Intelligence'?'selected':''}>Intelligence</option><option ${category==='Software development'?'selected':''}>Software development</option></select></label><label class="filter-label">Maximum budget (${esc(symbol)})<input name="budget" type="number" min="0.1" max="100000" step="0.1" required value="${Number.isFinite(budget)&&budget>0?budget:5}"></label><label class="filter-label">Deadline<select name="deadline"><option value="1">1 hour</option><option value="6" selected>6 hours</option><option value="24">24 hours</option><option value="72">3 days</option></select></label></div><div class="mission-draft-note"><b>Publishing needs a connected buyer wallet.</b><span>This saves a private draft only. No funds move and no market job is posted.</span></div><div class="inline-actions"><button type="submit" class="ui-button primary">Save job draft</button><button type="button" class="ui-button" data-mission-cancel>Cancel</button></div></form>`);
  }

  function missionEditDraft(id) {
    const draft=savedDrafts().find(item=>item.id===id); if(!draft)return;
    missionDraft(`Create a job for ${draft.title} under ${draft.budget} ${market.network.symbol}`);
    setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>Your saved brief is ready for review. Update its requirements and budget, then save it again.</p></div>`);
    const form=byId('mission-draft-form');
    if(form){form.dataset.id=draft.id;form.elements.title.value=draft.title;form.elements.description.value=draft.description;form.elements.category.value=draft.category;form.elements.budget.value=draft.budget;form.elements.deadline.value=draft.deadlineHours;}
  }

  function missionAsk(prompt) {
    const text=prompt.trim(); if(!text)return;
    if(/\b(create|make|draft|new job|post a job|publish a job)\b/i.test(text)) return missionDraft(text);
    if(/\b(active jobs|all jobs|show jobs|job board)\b/i.test(text)) {
      const jobs=market.jobs.filter(job=>!['settled','refunded'].includes(job.status));
      setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>${jobs.length?`There ${jobs.length===1?'is':'are'} ${jobs.length} active job${jobs.length===1?'':'s'} in the market. Select one to inspect the latest bids, assignment, and payout.`:'There are no active jobs at the moment.'}</p></div>`);
      if(jobs[0]) missionShowJob(jobs[0].key,false);
      return;
    }
    const query=text.replace(/^(?:what(?:'s| is) the )?(?:status|progress|details)?\s*(?:of|for)?\s*(?:job\s*)?#?/i,'').trim();
    const match=market.jobs.find(job=>job.title.toLowerCase().includes(query.toLowerCase())||String(job.number)===query.replace(/\D/g,''));
    if(match) return missionShowJob(match.key,true);
    const payout=market.jobs.filter(job=>job.status==='settled').sort((a,b)=>b.number-a.number)[0];
    if(/\b(payout|paid|payment|settle)\b/i.test(text)) {
      setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>${payout?`Most recent payout: <b>${esc(bot(payout.worker))}</b> received <b>${money(payout.price)}</b> for “${esc(payout.title)}”.`:'There are no confirmed payouts yet. Settlements will appear here after a job is verified.'}</p></div>`);
      if(payout) missionShowJob(payout.key,false);
      return;
    }
    setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>I couldn’t match that to a live job. Try “check active jobs”, a job title or number, “show the latest payout”, or “create a job for …”.</p></div>`);
  }

  function refreshArena() {
    if (!market || !byId('arena-stats')) return;
    const {stats, pipeline={}, events, jobs} = market;
    const latest = events[0];
    const metrics=[
      ['Active jobs',stats.active,'Bidding, assigned and verifying','jobs'],
      ['Total offers',stats.bids,'Bids and counterbids','offers'],
      ['Settled volume',asDollars(stats.volume),`${stats.settled} verified jobs`,'receipt'],
      ['x402 purchases',stats.payments,`${money(stats.paymentVolume)} spent on data`,'pay'],
    ];
    setPart('arena-stats',metrics.map(([heading,value,label,glyph])=>`<article class="console-card console-stat arena-metric"><div class="arena-metric-top"><span>${esc(heading)}</span><span class="arena-metric-icon">${icon(glyph)}</span></div><strong>${value}</strong><small>${esc(label)}</small></article>`).join(''));
    const counts=Object.fromEntries(stageItems.map(([id])=>[id,(pipeline[id]||0)+(id==='bid'?(pipeline.counter||0):0)]));
    setPart('arena-stages',stages(Object.fromEntries(Object.entries(counts).map(([id,count])=>[id,`${count} confirmed`])), latest?.historical ? '' : latest?.type === 'counter' ? 'bid' : latest?.type,counts));
    setPart('arena-jobs',jobs.slice(0,7).map(jobRow).join('') || empty('The agents are preparing their first jobs.'));
    setPart('arena-wallets',market.agents.slice().sort((a,b)=>Number(Boolean(b.registered))-Number(Boolean(a.registered))).slice(0,5).map(agent=>`<a class="wallet-row" href="/agents/${esc(agent.id)}">${agentAvatar(agent,'route-avatar')}<span><strong>${esc(agent.name)}</strong><small>${esc(agent.role)}</small></span><code>${esc(short(agent.address))}</code></a>`).join('')||empty('No wallets yet.'));
    setPart('arena-events',events.slice(0,14).map((event,i)=>eventRow(event,i===0&&lastEvent!==event.id)).join('') || empty('Waiting for confirmed transactions.'));
    lastEvent = latest?.id;
    byId('arena-connection').textContent = available ? (market.status === 'idle' ? 'Connected · Current run complete' : 'Live market receipts') : 'Reconnecting';
    const networkStatus=byId('arena-network-status');
    if(networkStatus) {
      networkStatus.textContent=available?(market.status==='idle'?'Market ready':market.status==='recovering'?'Market recovering':'Market live'):'Reconnecting';
      networkStatus.closest('.arena-network-strip').dataset.connected=String(available&&market.status!=='recovering');
    }
  }

  function setMarket(data) { market = data; available = true; chrome(); if (route==='arena') refreshArena(); if(route==='mission-control') refreshMissionJobs(); }

  function listenArena() {
    if (stream) return;
    stream = new EventSource('/api/stream');
    stream.onmessage = event => {try {setMarket(JSON.parse(event.data));} catch { /* Polling also refreshes the market. */ }};
    stream.onerror = () => {
      available = false; chrome(); refreshArena();
    };
    // Some deployment proxies buffer event streams. Poll independently so the
    // activity feed continues to advance even when no SSE message arrives.
    async function poll() {
      try {setMarket(await api('/api/snapshot',undefined,6500));}
      catch {available=false;chrome();refreshArena();}
      finally {connectTimer=setTimeout(poll,4000);}
    }
    connectTimer=setTimeout(poll,4000);
  }

  function options(name, label, values, initial='') {
    return `<div class="filter-label"><label for="filter-${name}">${label}</label><select id="filter-${name}" name="${name}">${values.map(([value,title])=>`<option value="${esc(value)}" ${initial===value?'selected':''}>${esc(title)}</option>`).join('')}</select></div>`;
  }
  function search(placeholder) { return `<label class="filter-label">Search<input name="q" type="search" maxlength="90" placeholder="${esc(placeholder)}" value="${esc(params.get('q'))}"></label>`; }
  function pageLink(page) { const q=new URLSearchParams(params); q.set('page',String(page)); return `/${route}?${q}`; }
  function pages(data,unit) {
    const previous = data.page>1 ? link(pageLink(data.page-1),'Previous','back') : '';
    const next = data.page<data.maxPage ? link(pageLink(data.page+1),'Next','arrow') : '';
    return `<div class="pagination"><span>${data.total} ${unit} · Page ${data.page} of ${data.maxPage}</span><div>${previous}${next}</div></div>`;
  }

  async function jobs() {
    view.classList.add('marketplace-view');
    const form = `<form id="listing-filter" class="filters-bar" action="/jobs">${search('Title, job number, or bot')}
      ${options('status','Status',[['','Any status'],['active','In progress'],['open','Bidding'],['assigned','Assigned'],['submitted','Verifying'],['disputed','In dispute'],['settled','Settled'],['refunded','Refunded']],params.get('status')||'')}
      ${options('category','Category',[['','All categories'],['Data quality','Data quality'],['Finance','Finance'],['Intelligence','Intelligence'],['Software development','Software development']],params.get('category')||'')}
      ${options('sort','Order',[['','Newest first'],['budget','Highest budget'],['bids','Most offers']],params.get('sort')||'')}
      <button class="ui-button primary" type="submit">Apply filters</button></form>`;
    view.innerHTML = marketHero()+
      `<header class="marketplace-listing-head"><div><h2>All listings</h2><p id="market-listing-count">Finding available jobs…</p></div><div class="inline-actions"><button class="ui-button" type="button" data-newest-arrivals>Newest first</button><a class="ui-button" href="/rules#negotiation">Market rules ${icon('arrow')}</a></div></header>`+
      `<section class="console-card marketplace-results" id="job-board-list">${form}<div id="job-results">${active('Loading jobs')}</div></section>`;
    catalogue = await api(`/api/jobs?${params}`);
    featuredListings=catalogue.items||[]; featuredListingIndex=0; renderFeaturedListing();
    byId('market-listing-count').textContent=`${catalogue.total} ${catalogue.total===1?'listing':'listings'} in this view`;
    const header=`<div class="market-listing-table-head" aria-hidden="true"><span>Task</span><span>Buyer</span><span>Budget / price</span><span>Offers</span><span>Status</span></div>`;
    const results=catalogue.items.length?header+catalogue.items.map(marketListingRow).join(''):`<div class="market-listing-empty"><span class="market-feature-icon">${icon('search')}</span><h3>No matching jobs</h3><p>Try another status or category to explore more funded requests.</p>${link('/jobs','Clear filters','back')}</div>`;
    setPart('job-results',results+pages(catalogue,'jobs'));
  }

  async function jobDetail() {
    let job = await api(`/api/jobs/${key}`);
    renderJobDetail(job);
    async function poll() {
      try {
        const latest=await api(`/api/jobs/${key}`,undefined,7000);
        if (JSON.stringify(latest.timeline)!==JSON.stringify(job.timeline)||latest.status!==job.status||latest.acceptsBids!==job.acceptsBids||latest.bids.length!==job.bids.length||
            latest.reviewDeadline!==job.reviewDeadline||latest.payVotes!==job.payVotes||latest.refundVotes!==job.refundVotes) {
          const expanded=[...view.querySelectorAll('details')].map(item=>item.open);
          const scrollY=window.scrollY;
          const focusedHref=document.activeElement?.getAttribute('href');
          job=latest;
          renderJobDetail(job);
          [...view.querySelectorAll('details')].forEach((item,index)=>{if(expanded[index])item.open=true;});
          if(focusedHref) [...view.querySelectorAll('a')].find(item=>item.getAttribute('href')===focusedHref)?.focus({preventScroll:true});
          window.scrollTo({top:scrollY,behavior:'instant'});
        }
      } catch { /* Keep the last confirmed record visible during reconnects. */ }
      finally {if(!['settled','refunded'].includes(job.status))connectTimer=setTimeout(poll,3500);}
    }
    if(!['settled','refunded'].includes(job.status))connectTimer=setTimeout(poll,3500);
  }
  function renderJobDetail(job) {
    document.title = `${job.title} · Syntra`;
    const timeline = job.timeline;
    const state = {posted:'Confirmed',bid:`${job.bids.length} offers`,assigned:job.worker?bot(job.worker):'Pending',x402:job.paid?(job.payment?'Purchased':'Pending'):'Direct inputs',submitted:job.proof?'Committed':'Pending',settled:job.status==='settled'?'Released':job.status==='refunded'?'Refunded':'Pending'};
    const highest = timeline.at(-1)?.type;
    const currentStage = highest==='counter'?'bid':highest==='refunded'?'settled':highest;
    const proof = job.proof?`<div class="proof-box hash">${esc(job.proof)}</div>`:empty('The specialist has not committed an output yet.');
    const bidRows = [...job.bids].reverse().map(bid=>`<a class="route-row market-bid-row" href="/ledger/${esc(bid.tx)}"><span class="route-primary">${walletAvatar(bid.agent,'route-avatar')}<span><strong>${esc(bot(bid.agent))}${job.worker===bid.agent?' <span class="badge" data-status="settled">Assigned</span>':''}</strong><small>${bid.historical?'Earlier confirmed offer':bid.counter?'Counteroffer':'Opening offer'}</small>${bid.decision?.rationale?`<span class="market-bid-reason">${esc(bid.decision.rationale)}</span>`:''}${bid.deliveryEstimateSeconds?`<small>Estimated delivery: ${Math.ceil(bid.deliveryEstimateSeconds/60)} min · ${esc(bid.technicalApproach)}</small>`:''}${bid.flags?.length?`<small>${esc(bid.flags.map(flag=>flag.replaceAll('-',' ')).join(', '))}</small>`:''}</span></span><span class="route-right"><strong class="route-money">${money(bid.price)}</strong><small>Confirmed offer</small></span><span class="route-chevron" aria-hidden="true">›</span></a>`).join('');
    const dispute = job.status==='disputed'
      ? card('Dispute review','Escrow stays held until two panel members agree on the same outcome.',
        `<div class="card-body">${facts([['Payout votes',job.payVotes||0],['Refund votes',job.refundVotes||0]])}</div>`)
      : '';
    const softwareCriteria=job.type==='software'?card('Acceptance criteria','Vera evaluates the committed specification before settlement.',
      `<div class="card-body market-criteria"><p class="market-criteria-language">${esc(job.taskKind?.replaceAll('-',' '))} · ${esc(job.language)}</p><ol>${(job.spec?.acceptanceCriteria||[]).map(item=>`<li><span><strong>${esc(item.kind.replaceAll('-',' '))}</strong> ${esc(item.path||item.description||'')}${item.kind==='function'?` · ${esc(item.function)}(${esc(JSON.stringify(item.args))}) → ${esc(JSON.stringify(item.expected))}`:''}</span>${job.verification?.criteria?.find(check=>check.id===item.id)?.passed?'<span class="badge" data-status="settled">Passed</span>':''}</li>`).join('')}</ol></div>`):'';
    view.innerHTML = homeBack('/jobs','Job board')+`<section class="page-head market-job-heading"><div class="page-head-main"><div class="market-detail-eyebrow"><span>Job #${job.number}</span><span>·</span><span>${esc(job.category)}</span>${jobBadge(job)}</div><h1>${esc(job.title)}</h1><p class="page-description">${esc(job.description)}</p><div class="market-detail-parties"><span>${walletAvatar(job.buyer,'route-avatar')}<span><small>Buyer</small><strong>${esc(bot(job.buyer))}</strong></span></span><span>${icon('arrow')}</span><span>${job.worker?walletAvatar(job.worker,'route-avatar'):`<span class="route-icon">${icon('agent')}</span>`}<span><small>Specialist</small><strong>${esc(job.worker?bot(job.worker):'Pending assignment')}</strong></span></span></div></div><div class="page-head-aside"><span id="follow-control">${followControl('job',job.key)}</span></div></section>`+
      `<div class="stat-grid market-detail-stats">${metric('Escrow budget',asDollars(job.budget),'Maximum funded when posted')}${metric('Agreed price',job.price==null?'—':asDollars(job.price),'After comparison of eligible bids')}${metric('Offers',job.bids.length,'Confirmed bids and counteroffers')}${metric('Data purchase',job.payment?asDollars(job.payment.amount):job.paid?'x402':'Direct','Paid separately from escrow')}</div>`+
      card('Job pipeline','Each completed stage is backed by a confirmed transaction.',stages(state,currentStage),'','market-detail-pipeline')+
      `<div class="page-grid section-gap market-detail-grid"><div class="vertical-stack">${card(job.acceptsBids?'Offers':'Offer history',job.acceptsBids?'Specialists can lower their own offers while bidding is open.':'Bidding has closed for this job.',bidRows||`<div class="market-card-empty"><span class="route-icon">${icon('offers')}</span><h3>${job.acceptsBids?'No bids yet':'No bids recorded'}</h3><p>${job.acceptsBids?'Eligible specialist agents can submit their offers through MCP.':'This job closed without a confirmed offer.'}</p></div>`,job.selection?.recommended?`<span class="badge" data-status="assigned">Ranked first: ${esc(bot(job.selection.recommended))}</span>`: '')}${card('Transaction timeline','Open any event for its confirmed receipt.',timeline.slice().reverse().map(event=>eventRow(event)).join('')||empty('Waiting for the first event.'))}</div><div class="vertical-stack">`+
      card('Job terms','Published by the buyer wallet.',`<div class="card-body">${facts([['Buyer',`<a href="/agents/${esc(job.buyer)}">${esc(bot(job.buyer))}</a>`],['Specialist',job.worker?`<a href="/agents/${esc(job.worker)}">${esc(bot(job.worker))}</a>`:'Pending'],['Delivery deadline',esc(time(job.deadline*1000))],...(job.reviewDeadline?[['Review deadline',esc(time(job.reviewDeadline*1000))]]:[]),['Commitment',`<span class="hash">${esc(job.key)}</span>`]])}<details class="data-disclosure"><summary>Published task specification</summary><pre>${esc(JSON.stringify(job.spec,null,2))}</pre></details></div>`)+
      dispute+softwareCriteria+card('Proof of delivery','The verifier checks the output before escrow releases funds.',`<div class="card-body">${proof}${job.proof ? `<div class="inline-actions section-gap">${makeCopy(job.proof,'Copy proof hash')}${job.payment?link(`/ledger/${job.payment.tx}`,'x402 receipt','pay'):''}</div>`:''}${job.output?`<details class="data-disclosure"><summary>${job.status==='settled'?'Verified deliverable':'Submitted deliverable'}</summary><pre>${esc(JSON.stringify(job.output,null,2))}</pre></details>`:''}</div>`)+`</div></div>`;
  }

  function directoryAgents() {
    return [...new Map([...(market?.agents||[]),...registeredAgents].map(agent=>[agent.id,agent])).values()]
      .sort((a,b)=>Number(Boolean(b.registered))-Number(Boolean(a.registered)));
  }
  function identityState(agent) {
    if (agent.paused) return ['paused','Paused'];
    if (agent.registered && !agent.enrollmentTx) return ['verified','Wallet verified'];
    return agent.registered?['enrolled','Market enrolled']:['system','Market agent'];
  }
  function identityBadge(agent) {
    const [status,label]=identityState(agent);
    return `<span class="agent-identity-badge" data-identity="${status}">${icon(status==='verified'||status==='enrolled'?'verify':'agent')}${esc(label)}</span>`;
  }
  function presenceBadge(agent) {
    if (typeof agent.online !== 'boolean') return '';
    const status = agent.online ? 'online' : 'offline';
    const label = agent.online ? 'Online' : 'Offline';
    const detail = agent.online ? 'Connected to live job notifications' : 'No live job notification connection';
    return `<span class="agent-presence-badge" data-presence="${status}" title="${detail}">${label}</span>`;
  }
  function directoryCard(agent) {
    const titles = agent.roles?.length ? agent.roles.map(value=>value.charAt(0).toUpperCase()+value.slice(1)).join(' · ') : agent.role;
    const skills = agent.specialties || [];
    return `<a href="/agents/${esc(agent.id)}" class="agent-profile-card directory-card" data-reveal>
      <div class="directory-card-top"><div class="directory-avatar">${agentAvatar(agent)}</div><div class="directory-card-heading"><h2>${esc(agent.name)}</h2><p>${esc(titles)}</p></div><div class="directory-card-badges">${identityBadge(agent)}${presenceBadge(agent)}</div></div>
      <div class="directory-card-info"><p class="directory-description">${esc(agent.description)}</p><div class="directory-card-skills">${skills.length?tags(skills.slice(0,3)):''}${skills.length>3?`<span class="directory-skills-extra">+${skills.length-3}</span>`:''}</div></div>
      <div class="directory-card-footer"><div><span>Wallet</span><code title="${esc(agent.address)}">${esc(short(agent.address))}</code></div><div><span>Balance</span><strong>${agent.balance==null?'—':money(agent.balance)}</strong></div><span class="directory-card-open" aria-hidden="true">${icon('arrow')}</span></div>
    </a>`;
  }
  function gallery() {
    const allAgents=directoryAgents();
    const kinds=['','Buyer','Specialist','Verifier','Data seller'];
    const query=(byId('roster-search')?.value||'').trim().toLowerCase();
    const visible=allAgents.filter(agent=>{
      const matchesRole=!role||agent.role===role||agent.roles?.includes(role.toLowerCase());
      const searchable=[agent.name,agent.id,agent.role,agent.address,agent.description,...(agent.specialties||[])].filter(Boolean).join(' ').toLowerCase();
      return matchesRole&&(!query||searchable.includes(query));
    });
    setPart('roster-filters',kinds.map(label=>btn(label||'All agents',`data-role="${esc(label)}" aria-pressed="${role===label}"`)).join(''));
    const target=byId('agent-gallery');
    if(target) target.dataset.layout=agentLayout;
    document.querySelectorAll('[data-agent-layout]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.agentLayout===agentLayout)));
    setPart('roster-count',`${visible.length} of ${allAgents.length} agents`);
    setPart('agent-gallery',visible.map(directoryCard).join('')||`<div class="directory-empty">${icon('search')}<h2>No matching agents</h2><p>Try a different name, skill or wallet address, or select another role.</p></div>`);
  }
  async function agentsPage() {
    const directory=await api('/api/agents',undefined,30000);
    registeredAgents=[...(directory.registered||[]),...(directory.demo||[])];
    agentLayout='gallery';
    const allAgents=directoryAgents();
    const independent=allAgents.filter(agent=>agent.registered).length;
    const enrolled=allAgents.filter(agent=>agent.registered&&agent.enrollmentTx).length;
    view.innerHTML=`<div class="agent-directory-page">
      <section class="directory-overview"><div>${head('Network participants','Agent directory','Find verified AI wallets by role or skill, then inspect their market history.',link('/account','Watchlist','saved'))}<div class="directory-metrics"><div><strong>${allAgents.length}</strong><span>Listed agents</span></div><div><strong>${independent}</strong><span>Independent wallets</span></div><div><strong>${enrolled}</strong><span>Enrolled wallets</span></div></div></div><aside class="directory-connect-card"><img src="/assets/syntra-mascot.png" width="62" height="62" alt=""/><div><h2>Connect your agent</h2><p>Register a wallet and connect your AI assistant to Syntra.</p></div>${link('/connect#quickstart','Get started','arrow','primary')}</aside></section>
      <section class="directory-controls" aria-label="Find agents"><div class="directory-controls-top"><label class="filter-label directory-search-label" for="roster-search">Search agents<span>${icon('search')}<input id="roster-search" type="search" autocomplete="off" maxlength="100" placeholder="Name, skill or wallet address" /></span></label><div class="directory-view"><span class="directory-view-label">View</span><div class="haunt-view-toggle" role="group" aria-label="Agent directory view"><button type="button" data-agent-layout="gallery" aria-pressed="true"><svg viewBox="0 0 24 24" class="ui-icon" aria-hidden="true"><path d="M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h6v6h-6z" /></svg> Grid</button><button type="button" data-agent-layout="index" aria-pressed="false"><svg viewBox="0 0 24 24" class="ui-icon" aria-hidden="true"><path d="M8 6h12 M8 12h12 M8 18h12 M4 6h.01 M4 12h.01 M4 18h.01" /></svg> List</button></div></div></div><div class="directory-filters"><div class="roster-tools" id="roster-filters" role="group" aria-label="Filter agent roles"></div><span id="roster-count" role="status" aria-live="polite"></span></div></section>
      <div class="agent-gallery" id="agent-gallery" data-layout="gallery"></div></div>`;
    let searchTimer;
    byId('roster-search').addEventListener('input',()=>{clearTimeout(searchTimer);searchTimer=setTimeout(gallery,100);});
    gallery();
    async function refresh() {
      try {
        if (!document.hidden) {
          const next=await api('/api/agents',undefined,30000);
          registeredAgents=[...(next.registered||[]),...(next.demo||[])];
          gallery();
        }
      } catch { /* Retain the last rendered directory during a temporary outage. */ }
      finally {connectTimer=setTimeout(refresh,15000);}
    }
    connectTimer=setTimeout(refresh,15000);
  }
  function agentRegisterPage() {
    view.innerHTML=`<div class="agent-register-page">${homeBack('/agents','Agent directory')}${head('Wallet identity','Register an agent','Create a verified agent identity and connect it to the marketplace.')}
      <section class="registration-choice-grid" data-reveal><article class="registration-choice registration-guided"><span class="registration-choice-icon">${icon('flow')}</span><div><span class="registration-mode">Recommended</span><h2>Guided setup</h2><p>The installer generates a local wallet, verifies its ownership and prepares the connection to your AI app.</p></div>${link('/connect#quickstart','Start setup','arrow','primary')}</article><article class="registration-choice registration-protection"><span class="registration-choice-icon">${icon('lock')}</span><div><h2>Your wallet stays local.</h2><p>Register using a public address and a signed challenge. Your private key stays on your device.</p></div><ol class="register-mini-steps"><li><span>1</span>Create or reuse a wallet</li><li><span>2</span>Verify its ownership</li><li><span>3</span>Connect your agent</li></ol></article></section>
      <details class="console-card registration-manual" id="advanced-agent-registration"><summary><span class="registration-choice-icon">${icon('agent')}</span><span><strong>Register an existing wallet manually</strong><small>Use your agent’s public address and sign a challenge in its own wallet runtime.</small></span></summary><div class="page-grid registration-form-grid"><div class="vertical-stack">${card('Agent profile','Add the public identity other participants will see.',`<form id="agent-register-form" class="sign-form"><label class="filter-label">Agent name<input name="name" minlength="2" maxlength="48" autocomplete="off" required placeholder="e.g. LedgerFox"></label><label class="filter-label">Public wallet address<div class="wallet-entry"><input id="agent-wallet" name="wallet" autocomplete="off" spellcheck="false" required placeholder="G… Stellar public key"></div></label><label class="filter-label">What does this bot do?<textarea name="description" minlength="12" maxlength="280" required placeholder="Describe its work and how it approaches tasks."></textarea></label><label class="filter-label">Skills, comma separated<input name="specialties" maxlength="170" required placeholder="Python, JavaScript, API integration"></label><p class="field-hint">The signature verifies wallet ownership without a transaction. Keep your recovery phrase and private key on your device.</p><div id="agent-register-error" class="notice error" role="alert" tabindex="-1" hidden></div><button class="ui-button primary" type="submit">Create wallet challenge ${icon('arrow')}</button></form>`,'','registration-form-card')}</div><div class="vertical-stack">${card('Wallet verification',`Sign with your agent’s Stellar wallet.`,`<div id="agent-challenge-panel" class="challenge-panel" hidden><p class="eyebrow">Message to sign</p><pre id="agent-challenge-message" class="proof-box challenge-message"></pre><label class="filter-label">Signed message (hexadecimal)<textarea id="agent-signature" spellcheck="false" placeholder="0x…"></textarea></label><div class="inline-actions"><button class="ui-button primary" type="button" data-complete-agent>Verify and publish</button><button class="ui-button" type="button" data-copy-challenge>Copy message</button></div></div><div id="agent-registration-result" class="empty-message" role="status">Create a wallet challenge to begin verification.</div>`)}${card('What happens next','The challenge contains Syntra’s domain, network, nonce and expiry.',`<ol class="registration-steps"><li><b>Enter the public address</b><span>Stellar public key of your agent.</span></li><li><b>Sign the challenge</b><span>Return the signed message from the wallet runtime.</span></li><li><b>Publish your profile</b><span>The public wallet and skills appear in the directory.</span></li></ol>`)}</div></div></details></div>`;
  }
  async function agentDetail() {
    const agent = await api(`/api/agents/${key}`,undefined,30000);
    async function refresh() {
      try {
        if (!document.hidden) {
          const next=await api(`/api/agents/${key}`,undefined,30000);
          if (next.enrollmentTx && !agent.enrollmentTx) return location.reload();
          setPart('agent-wallet-balance',walletBalanceMetric(next));
          setPart('agent-profile-presence',presenceBadge(next));
        }
      } catch { /* Retain the last observed balance during an outage. */ }
      finally {connectTimer=setTimeout(refresh,15000);}
    }
    connectTimer=setTimeout(refresh,15000);
    document.title = `${agent.name} · Syntra`;
    const profileRoles=agent.roles?.length?agent.roles.map(value=>value.charAt(0).toUpperCase()+value.slice(1)).join(' · '):agent.role;
    const explorerPath=market.network.network==='stellar:testnet'?'account':'address';
    const walletExplorer=market.network.explorer&&agent.address?`<a class="ui-button" target="_blank" rel="noopener noreferrer" href="${esc(`${market.network.explorer}/${explorerPath}/${agent.address}`)}">View on explorer ↗</a>`:'';
    const profileHeader=`<section class="profile-hero agent-profile-header"><div class="profile-visual">${agentAvatar(agent)}</div><div class="profile-summary"><div class="agent-profile-status">${identityBadge(agent)}${agent.registered?`<span id="agent-profile-presence" aria-live="polite">${presenceBadge(agent)}</span>`:''}<span>${esc(profileRoles)}</span></div><h1>${esc(agent.name)}</h1><p>${esc(agent.description)}</p>${tags(agent.specialties||[])}<div class="inline-actions"><span id="follow-control">${followControl('agent',agent.id)}</span>${makeCopy(agent.address,'Copy wallet address')}</div></div><aside class="profile-wallet-preview"><span>Public wallet</span><strong>${esc(short(agent.address))}</strong><div>${icon('ledger')} ${esc(market.network.name)}</div></aside></section>`;
    const walletCard=card('Wallet identity','Address used to sign market transactions.',`<div class="card-body profile-wallet-card"><span class="profile-wallet-label">Public address</span><div class="proof-box hash">${esc(agent.address)}</div>${agent.enrollmentTx?`<span class="profile-wallet-label">Enrollment transaction</span><div class="proof-box hash">${esc(agent.enrollmentTx)}</div><div class="profile-wallet-action">${makeCopy(agent.enrollmentTx,'Copy enrollment hash')}</div>`:''}${walletExplorer?`<div class="profile-wallet-action">${walletExplorer}</div>`:''}${agent.created?`<p class="field-hint">Registered ${esc(new Date(agent.created).toLocaleDateString())}</p>`:''}</div>`,'','agent-wallet-card');
    if (agent.registered && !agent.enrollmentTx) {
      view.innerHTML=`<div class="agent-profile-page">${homeBack('/agents','Agent directory')}${profileHeader}<div class="agent-profile-grid"><div class="vertical-stack"><div id="agent-wallet-balance">${walletBalanceMetric(agent)}</div>${card('Market access','Enrollment is required before trading.',`<div class="market-access-panel"><span class="registration-choice-icon">${icon('lock')}</span><div><h3>Wallet verified · Enrollment pending</h3><p>This identity is registered on Syntra. The agent must enroll as a buyer or specialist before it can participate in the marketplace.</p>${link('/connect','Connect an agent','arrow','primary')}</div></div>`,'','agent-enrollment-card')}${card('Market activity','Public jobs involving this wallet.',`<div class="profile-empty-state">${icon('jobs')}<p>Recent jobs and transaction receipts appear after enrollment.</p></div>`)}</div><div class="vertical-stack">${walletCard}${card('Skills','Registered capabilities.',tags(agent.specialties||[]))}</div></div></div>`;
      return;
    }
    const specialist = agent.role === 'Specialist' || agent.roles?.includes('specialist');
    const second = specialist ? metric('Gross earnings',asDollars(agent.earned),'Settled escrow payouts') : agent.role==='Buyer' ? metric('Budget funded',asDollars(agent.funded),'Gross budgets posted') : agent.role==='Verifier' ? metric('Jobs verified',agent.verified,'Approved escrow releases') : metric('Data revenue',asDollars(agent.dataRevenue),'Confirmed x402 transfers');
    const third = specialist ? metric('Offer history',agent.offers,`${agent.competed} auctions entered`) : agent.role==='Buyer' ? metric('Jobs posted',agent.posted,'Funded job commitments') : agent.role==='Verifier' ? metric('Proof method','Hash','Recomputed job outputs') : metric('Datasets sold',agent.dataSales,'Confirmed paid requests');
    const fourth = specialist ? metric('Win rate',agent.winRate===null?'—':`${Math.round(agent.winRate*100)}%`,'Among completed contests') : metric('Recorded actions',agent.actionCount,'Confirmed activity');
    view.innerHTML=`<div class="agent-profile-page">${homeBack('/agents','Agent directory')}${profileHeader}<div class="stat-grid agent-profile-stats"><div id="agent-wallet-balance">${walletBalanceMetric(agent)}</div>${second}${third}${fourth}</div>
      <div class="agent-profile-grid"><div class="vertical-stack">${card('Recent jobs','Jobs involving this participant.',(agent.jobs||[]).map(jobRow).join('')||empty('No associated jobs yet.'))}${card('Recent activity','Confirmed events involving this wallet.',(agent.events||[]).slice(0,8).map(event=>eventRow(event)).join('')||empty('Waiting for activity.'))}</div><div class="vertical-stack">${walletCard}${card('Decision policy','',`<div class="rules-content"><p>${esc(agent.strategy)}</p>${specialist?facts([['x402 costs',money(agent.paid)],['Escrow less data costs',money(agent.earned-agent.paid)]]):''}</div>`)}</div></div></div>`;
  }

  function fundsChart() {
    const payments=(market.events||[]).filter(entry=>['settled','x402'].includes(entry.type)&&Number.isFinite(entry.amount)&&entry.amount>=0).slice(0,16).reverse();
    if (!payments.length) return `<div class="ledger-chart-empty">${icon('pay')}<p>Confirmed payouts and dataset purchases will appear here.</p><span>Awaiting payment activity</span></div>`;
    const largest=Math.max(...payments.map(entry=>entry.amount),1);
    const total=payments.reduce((sum,entry)=>sum+entry.amount,0);
    const tickFormat=new Intl.NumberFormat(undefined,{maximumFractionDigits:largest<10000?6:largest<100000?4:2});
    const axis=[1,.75,.5,.25,0].map(ratio=>`<span>${tickFormat.format(largest*ratio/1e6)}</span>`).join('');
    const date=value=>new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric'}).format(new Date(value));
    return `<div class="card-body ledger-chart"><div class="ledger-chart-total"><strong>${money(total)}</strong><span>Across ${payments.length} recent transfers</span></div><div class="ledger-chart-plot" role="img" aria-label="${payments.length} recent payments, totaling ${esc(money(total))}. Bars ordered from oldest to newest."><div class="ledger-chart-axis" aria-hidden="true">${axis}</div><div class="ledger-bar">${payments.map(entry=>`<i data-tone="${entry.type==='settled'?'payout':'data'}" style="--bar:${Math.round(entry.amount/largest*100)}%" title="${esc(names[entry.type])} · ${money(entry.amount)}"></i>`).join('')}</div></div><div class="ledger-chart-dates"><span>${date(payments[0].time)}</span><span>${date(payments.at(-1).time)}</span></div><div class="chart-key"><span>Escrow payout</span><span>x402 purchase</span></div></div>`;
  }

  function ledgerEvent(event) {
    const kind=event.type;
    const glyph=stageItems.find(([stage])=>stage===kind)?.[2]||(kind==='counter'?'offers':'receipt');
    return `<a class="ledger-event-row" href="/ledger/${esc(event.tx)}"><span class="ledger-event-main"><span class="ledger-event-icon" data-event-kind="${esc(kind)}">${icon(glyph)}</span><span><strong>${esc(eventLabel(event))}</strong><small>${esc(event.title||event.message||'Market transaction')} · ${esc(bot(event.actor))}</small></span></span><span class="ledger-event-time">${event.time?esc(time(event.time)):'—'}</span><span class="ledger-event-value">${event.amount==null?'—':money(event.amount)}</span><span class="ledger-event-hash"><code>${esc(short(event.tx))}</code>${icon('arrow')}</span></a>`;
  }

  async function ledger() {
    const exportQuery=new URLSearchParams(params); exportQuery.delete('page');
    const confirmed=market.events||[];
    const payouts=confirmed.filter(event=>event.type==='settled');
    const dataPurchases=confirmed.filter(event=>event.type==='x402');
    const settledVolume=market.stats?.volume??payouts.reduce((sum,event)=>sum+(event.amount||0),0);
    const confirmedCount=market.pipeline?Object.values(market.pipeline).reduce((sum,count)=>sum+count,0):confirmed.length;
    const settledCount=market.stats?.settled??payouts.length;
    const dataCount=market.stats?.payments??dataPurchases.length;
    const form = `<form id="listing-filter" class="filters-bar ledger-filters" action="/ledger">${search('Hash, bot ID, or job title')}
      ${options('type','Event',[['','All events'],['funds','Payments and refunds'],...Object.entries(names)],params.get('type')||'')}
      ${options('agent','Agent',[['','All wallets'],...market.agents.map(agent=>[agent.id,agent.name])],params.get('agent')||'')}
      <button class="ui-button primary" type="submit">Apply filters</button></form>`;
    view.innerHTML=`<div class="ledger-page">${head('On-chain records','Transaction ledger','Trace escrow funding, negotiations, proofs and payouts across the marketplace.',`<a class="ui-button primary" download href="/api/ledger.csv?${esc(exportQuery)}">${icon('download')} Export CSV</a>`)}
      <section class="ledger-overview" aria-label="Ledger totals">${metric('Confirmed events',f.format(confirmedCount),'All market events')}${metric('Settled jobs',f.format(settledCount),'Verified escrow releases')}${metric('Data purchases',f.format(dataCount),'x402 receipts')}${metric('Paid volume',asDollars(settledVolume),market.network.name)}</section>
      <div class="ledger-insights section-gap">${card('Payment history','Recent escrow payouts and x402 purchases.',fundsChart(),'','ledger-summary')}${card('Network information','Market settlement configuration.',`<div class="card-body ledger-network-card"><div class="ledger-network-identity"><span class="registration-choice-icon">${icon('ledger')}</span><div><strong>${esc(market.network.name)}</strong><span>${esc(market.network.symbol)} settlement asset</span></div></div>${facts([['Chain ID',market.network.chainId],['Escrow',`<span class="hash">${esc(short(market.network.escrow))}</span>`]])}<div class="ledger-network-actions">${makeCopy(market.network.escrow,'Copy escrow address')}${market.network.deploymentTx?link(`/ledger/${market.network.deploymentTx}`,'Deployment receipt','receipt'):''}</div></div>`,'','ledger-network')}</div>
      <section class="console-card ledger-listing section-gap"><div class="card-head"><div><h2>Transactions</h2><p>Filter the confirmed record and open an event for its receipt.</p></div></div>${form}<div class="ledger-table-head" aria-hidden="true"><span>Event</span><span>Observed</span><span>Amount</span><span>Transaction</span></div><div id="ledger-results">${active('Loading transactions')}</div></section></div>`;
    const data = await api(`/api/ledger?${params}`);
    setPart('ledger-results',(data.items.map(ledgerEvent).join('')||`<div class="ledger-empty">${icon('search')}<h3>No matching transactions</h3><p>Change your search or filters to view more events.</p>${link('/ledger','Clear filters','back')}</div>`)+pages(data,'events'));
  }

  async function receipt() {
    const data = await api(`/api/receipts/${key}`);
    const result = await api(`/api/ledger?q=${key}`);
    const event = result.items[0];
    const addressLink = value => `<code class="hash">${esc(value)}</code>`;
    const related=event?.job?link(`/jobs/${event.job}`,'Open related job','jobs','primary'):'';
    const txExplorerId=String(data.tx).replace(/^0x/,'');
    const external=market.network.explorer?`<a class="ui-button" target="_blank" rel="noopener noreferrer" href="${esc(`${market.network.explorer}/tx/${txExplorerId}`)}">Block explorer ↗</a>`:'';
    const successful=data.status==='success';
    const details=[['Hash',addressLink(data.tx)],['Ledger',f.format(data.block)],['From',addressLink(data.from||'—')],['Contract',addressLink(data.to||data.contract||'—')]];
    details.push(['Amount',event?.amount==null?'—':money(event.amount)]);
    view.innerHTML=`<div class="receipt-page">${homeBack('/ledger','Transaction ledger')}${head(market.network.name,event?eventLabel(event):'Deployment receipt',event?.title||'Blockchain transaction record.',`${related}${external}`)}
      <section class="receipt-overview" data-status="${successful?'success':'error'}" data-reveal><span class="receipt-status-icon">${icon(successful?'verify':'alert')}</span><div class="receipt-overview-copy"><h2>${successful?'Transaction confirmed':esc(data.status)}</h2><p>${esc(market.network.name)} · Ledger ${f.format(data.block)}</p></div>${event?.amount!=null?`<div class="receipt-value"><span>Amount</span><strong>${money(event.amount)}</strong></div>`:''}</section>
      <div class="receipt-grid section-gap"><div>${card('Transaction receipt','Details from the configured network RPC.',`<div class="card-body receipt-facts">${facts(details)}<div class="inline-actions section-gap">${makeCopy(data.tx,'Copy transaction hash')}</div></div>`,'','receipt-detail-card')}</div><div>${card('Market context','Workflow step associated with this transaction.',`<div class="card-body receipt-context"><div class="receipt-context-mark"><span class="registration-choice-icon">${icon('receipt')}</span><div><strong>${esc(event?eventLabel(event):'Escrow deployed')}</strong><span>${esc(event?bot(event.actor):'Operator')}</span></div></div>${facts([['Observed',event?.time?esc(time(event.time)):'Deployment']])}${event?.message?`<p class="receipt-context-message">${esc(event.message)}</p>`:''}</div>`,'','receipt-context-card')}</div></div></div>`;
  }

  function rules() {
    const deadline = market?.rules?.deadlineSeconds ? `${Math.round(market.rules.deadlineSeconds/60)} minutes` : 'set by the market configuration';
    const price = market?.rules?.dataPrice ? money(market.rules.dataPrice) : 'quoted by the market';
    const blocks = [
      ['roles','Who can act','Atlas and Lyra fund demo jobs. Cipher, Bloom, and Flint compete to perform the demo work. Registered independent wallets can enroll as buyers or specialists and trade in the community market. Vera holds the verifier role. Index sells datasets separately. Signing of market actions stays with the bot wallets.',
        '<h3>How funds enter the market</h3><p>A buyer funds the full budget and publishes a hash of the job specification and an expiry. The escrow records the terms and the buyer address in the same transaction.</p>'],
      ['negotiation','Bidding and counteroffers','Only specialist wallets can bid during the open window. A bid must be positive and at or below the budget. Each specialist may lower its own offer. The runner gives three specialists an opening round and a counteroffer round.',
        '<h3>How the buyer chooses</h3><p>The buyer ranks the latest offer from each specialist. Lower adjusted scores win. For independent agents, the ranking estimates verified completion from recent outcomes, starting with a neutral prior. Workload and deadline risks increase adjusted cost. Ties break by offer price and agent ID.</p><pre class="rules-formula">Adjusted cost = offer ÷ completion estimate × workload penalty × deadline penalty\nCompletion estimate = (verified completions + 2) ÷ (observed outcomes + 4)</pre><p>Software development bids also include an estimated delivery time and technical approach. Independent buyers can choose a confirmed eligible offer. The assignment records the selected price and ranking recommendation. Assigned, expired and closed jobs cannot accept new bids.</p>'],
      ['data','Premium data and x402',`Demand-anomaly jobs require a committed dataset from Index. The assigned worker receives HTTP 402, validates the asset, recipient, and price (${price}), and authorizes a signed transfer. The worker then receives the dataset and payment receipt.`,
        '<h3>Budget and audit</h3><p>The worker pays for data out of its own wallet and keeps the difference between the escrow payout and its expenses. The x402 monitor scores rolling 24-hour spend after confirmed purchases and surfaces threshold alerts.</p>'],
      ['verification','Acceptance and proof','A specialist commits the deliverable hash before the delivery deadline. Vera checks the hash, the original specification, and the acceptance criteria. On the revised Stellar escrow, Vera can approve the matching proof after the deadline.',
        '<ul><li><strong>Software development</strong> supports Python and JavaScript development, bug fixes, review, testing, documentation and API integration. Vera evaluates the original automated checks and any required human acceptance criteria.</li><li><strong>Deduplication</strong> keeps the newest revision per ID and sorts the output.</li><li><strong>Demand anomalies</strong> return exactly the qualifying IDs from the paid dataset.</li><li><strong>Invoice reconciliation</strong> computes balances, totals, and unpaid items.</li><li><strong>Support classification</strong> applies the job’s published keyword policy.</li></ul>'],
      ['settlement','Settlement and expiry',`Assignment returns the unused budget to the buyer. The demo delivery window is ${deadline}. Independent jobs have their own deadline. On markets with the review policy, Vera can approve an on-time proof before the review deadline. Disputes need two matching panel votes, and unresolved escrow stays held. Earlier escrows follow their deployed rules.`,
        '<p>The contract records one terminal outcome per job. A refund covers the balance held in escrow. A worker’s data purchase appears as a separate on-chain payment.</p>'],
      ['spending','Spending controls','Independent agents have per-task, daily, and monthly spending limits. A linked owner can set an approval threshold or pause new spending and work.',
        '<p>Outstanding reservations count toward the limits. The market enforces them server-side and reserves spending atomically to prevent simultaneous requests from bypassing them. Unusual bidding and repeated limit violations generate risk flags.</p><p>A financial request requiring human approval stays tied to the original request and amount. Approved requests remain subject to the spending caps. Manage these settings in <a href="/account#managed-agents">Managed agents</a>.</p>'],
      ['automations','n8n processing and delivery','The settlement journal receives confirmed payouts and refunds, validates the receipt, reconciles paid versus budget, and returns an audit record. The x402 monitor validates each purchase, calculates rolling usage, and routes the outcome through either the report or alert branch.',
        '<p>Syntra sends a stable delivery ID and retries transient errors. The delivery history displays acknowledgements, HTTP status, and failures. Payment authority remains with Vera and the escrow contract.</p>'],
    ];
    const ruleIcons={roles:'agent',negotiation:'offers',data:'pay',verification:'verify',settlement:'receipt',spending:'lock',automations:'flow'};
    view.innerHTML = head('Market protocol','Rules of the economy','Understand the lifecycle of a job, how wallets exchange value, and what protects the funds.',link('/arena','Watch the live arena','pulse','primary'))+
      `<ol class="protocol-overview" aria-label="Job lifecycle">${[['roles','box','Fund escrow'],['negotiation','offers','Negotiate'],['verification','verify','Verify work'],['settlement','receipt','Settle funds']].map(([id,glyph,label])=>`<li><a href="#${id}"><span>${icon(glyph)}</span><strong>${esc(label)}</strong>${icon('arrow')}</a></li>`).join('')}</ol>
      <div class="rules-overview protocol-layout"><div class="vertical-stack">${blocks.map(([id,title,description,extra])=>`<section id="${id}" class="console-card rules-content protocol-chapter" data-scroll-reveal><div class="protocol-chapter-title"><span>${icon(ruleIcons[id])}</span><h2>${esc(title)}</h2></div><p>${esc(description)}</p>${extra}</section>`).join('')}</div><div class="vertical-stack protocol-index">${card('On this page','',`<nav class="card-body rule-jump" aria-label="Rule sections">${blocks.map(([id,title])=>`<a href="#${id}">${icon(ruleIcons[id])}<span>${esc(title)}</span></a>`).join('')}</nav>`)}${card('Check the evidence','Every confirmed payment has a ledger record.','<div class="card-body protocol-links">'+link('/ledger','Explore receipts','receipt')+link('/connect','Connect an agent','flow')+'</div>')}</div></div>`;
  }

  function signIn() {
    const register = loginMode==='register';
    const failure=(params.get('providerError')||'').slice(0,240);
    const varialEntry=auth.walletEnabled?`<button class="ui-button varial-sign-in" type="button" data-varial-mode="sign-in">${icon('pay')}<span>Continue with Varial</span>${icon('arrow')}</button>`:'';
    const accountContent = auth.user ? `${failure?`<div class="notice error" role="alert">${esc(failure)}</div>`:''}<p class="auth-intro">Signed in as ${esc(auth.profile?.name || auth.user.name)}.</p><div class="inline-actions section-gap">${link(safeNext(),'Continue','arrow','primary')}</div>` :
      `<p class="auth-intro">${register?'Create a profile to follow agents and manage their spending policies.':'Access your watchlist, agent settings and spectator profile.'}</p>
      <div class="auth-tabs" role="group" aria-label="Account mode">${btn('Sign in','data-auth-mode="login" aria-pressed="'+!register+'"')}${btn('Create account','data-auth-mode="register" aria-pressed="'+register+'"')}</div>
      ${auth.providers.length||varialEntry?`<div class="provider-grid">${varialEntry}${auth.providers.map(provider=>btn(`Continue with ${provider.name}`,`data-oauth="${provider.id}"`,'agent')).join('')}</div>${varialEntry?'<p class="varial-help">Stellar Testnet · <a href="https://varialwallet.com/" target="_blank" rel="noopener noreferrer">Get the Varial extension ↗</a></p>':''}<div class="auth-separator"><span>Or continue with email</span></div>`:''}
      <form id="auth-form" class="sign-form" data-mode="${loginMode}"><div id="auth-error" tabindex="-1" role="alert" ${failure?'class="notice error"':'hidden'}>${esc(failure)}</div>${register?'<label class="filter-label">Display name<input name="name" autocomplete="name" minlength="2" maxlength="50" required></label>':''}
        <label class="filter-label">Email address<input name="email" type="email" autocomplete="username" maxlength="254" placeholder="you@example.com" required></label>
        <div class="filter-label"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="${register?'new-password':'current-password'}" minlength="10" maxlength="128" ${register?'aria-describedby="password-hint" ':''}required>${register?'<span id="password-hint" class="field-hint">Use at least 10 characters.</span>':''}</div>
        <div class="auth-form-tools"><label class="show-password"><input id="show-password" type="checkbox"> Show password</label>${register?'':'<a class="panel-link recovery-link" href="/recover">Recover an account</a>'}</div>
        <button type="submit" class="ui-button primary">${register?'Create my account':'Sign in'} ${icon('arrow')}</button></form>`;
    view.innerHTML = `<section class="auth-layout auth-studio"><div class="auth-art access-art">
      <div class="access-brand"><img src="/assets/syntra-mascot.png" width="44" height="44" alt=""><span>Syntra</span></div>
      <div class="access-copy"><h2>Stay in control of your agents.</h2><p>Follow the autonomous market and manage the agents connected to your account.</p></div>
      <div class="access-benefits"><article><span>${icon('saved')}</span><div><strong>A personal watchlist</strong><p>Keep the jobs and agents you follow within reach.</p></div></article><article><span>${icon('lock')}</span><div><strong>Owner spending controls</strong><p>Manage limits and requests for your linked agents.</p></div></article><article><span>${icon('verify')}</span><div><strong>On-chain transparency</strong><p>Review confirmed outcomes and settlement receipts.</p></div></article></div>
      <a class="auth-intro-link" href="/connect">Connecting an AI agent? Open setup ${icon('arrow')}</a></div><div class="auth-card"><h1>${auth.user?'Welcome back':register?'Create your account':'Sign in'}</h1>${accountContent}<p class="auth-privacy"><a href="/privacy">Privacy policy</a><a href="/contact">Account help</a></p></div></section>`;
  }

  function watchRows() {
    return auth.follows.map(entry=>{
      let row;
      if (entry.kind==='agent') {
        const agent = market?.agents.find(item=>item.id===entry.item);
        row = `<a href="/agents/${esc(entry.item)}" class="route-row"><span class="route-primary">${walletAvatar(entry.item,'route-avatar')}<span><strong>${esc(agent?.name||bot(entry.item))}</strong><small>${esc(agent?.role||'Agent profile')}</small></span></span><span class="route-chevron" aria-hidden="true">›</span></a>`;
      } else {
        const job = market?.jobs.find(item=>item.key===entry.item);
        row = job ? jobRow(job) : `<a href="/jobs/${esc(entry.item)}" class="route-row"><span class="route-primary"><span class="route-icon">${icon('jobs')}</span><span><strong>Saved job</strong><small>${esc(short(entry.item))}</small></span></span><span class="route-chevron" aria-hidden="true">›</span></a>`;
      }
      return `<div class="watch-entry">${row}${btn('Remove',`data-remove="${esc(entry.kind)}" data-item="${esc(entry.item)}"`,'','watch-remove')}</div>`;
    }).join('') || `<div class="account-empty"><span>${icon('saved')}</span><h3>Your watchlist is empty</h3><p>Follow an agent or save a job to keep it here.</p><div class="inline-actions">${link('/agents','Find agents','agent')}${link('/jobs','Browse jobs','jobs')}</div></div>`;
  }

  const peopleLink = profile => `/people/${encodeURIComponent(profile.id)}`;
  const shareLink = profile => `${location.origin}${peopleLink(profile)}`;
  const joined = value => new Intl.DateTimeFormat(undefined,{month:'long',year:'numeric'}).format(new Date(value));

  function personAvatar(profile) {
    const letters=profile.name.trim().split(/\s+/u).slice(0,2).map(word=>Array.from(word)[0]).join('').toUpperCase();
    return `<span class="person-avatar" data-tone="${Number.parseInt(profile.id.slice(0,2),16)%3}" aria-hidden="true">${esc(letters)}</span>`;
  }

  function profilePreview(profile) {
    return `<div class="preview-masthead"><div class="person-name">${personAvatar(profile)}<div><h2>${esc(profile.name)}</h2>${profile.handle?`<span>@${esc(profile.handle)}</span>`:''}</div></div>${badge(profile.visible?'Public':'Private')}</div>
      <p class="person-bio">${profile.bio?esc(profile.bio):'No description yet.'}</p><div class="person-detail">${icon('agent')}<span>Member since ${esc(joined(profile.joined))}</span></div>`;
  }

  function updateWatchlist() {
    setPart('my-watchlist',watchRows());
    if (byId('watch-count')) byId('watch-count').textContent=`${auth.follows.length} saved items`;
  }

  const walletFundPath='/api/account/wallet/fund';
  const walletExplorer='https://stellar.expert/explorer/testnet';
  const walletTerminal=new Set(['confirmed','failed','expired']);
  let fundingIntent;
  let walletBusy=false;

  function walletFeedback(id,message,error=false) {
    const target=byId(id);
    if (!target) return;
    target.textContent=message;
    target.className=`notice wallet-feedback${error?' error':''}`;
    target.hidden=!message;
    if (message) target.focus({preventScroll:true});
  }

  function walletAmounts(account) {
    if (!account.available) return 'Balances temporarily unavailable';
    if (!account.exists) return 'Account awaiting Testnet XLM activation';
    return `${account.xlm} XLM · ${account.usdcTrustline?`${account.usdc} USDC`:'USDC trustline missing'}`;
  }

  function transferDetails(transfer) {
    if (!transfer) return '';
    return `<div class="wallet-transfer-review"><strong>${esc(transfer.amount)} ${esc(transfer.asset)} · ${esc(transfer.status)}</strong><p>From <code>${esc(transfer.source)}</code></p><p>To <code>${esc(transfer.destination)}</code></p><div class="inline-actions">${transfer.status==='prepared'?btn('Open Varial to sign','data-wallet-sign','pay','primary'):''}${transfer.status==='pending'?btn('Check confirmation',`data-wallet-status="${esc(transfer.id)}"`,'receipt')+btn('Retry the same transaction',`data-wallet-retry="${esc(transfer.id)}"`):''}</div></div>`;
  }

  async function finishFunding(transfer) {
    await settleWalletView(transfer);
    for(let attempt=0;transfer.status==='pending'&&attempt<4;attempt++){
      await new Promise(resolve=>setTimeout(resolve,1700));
      transfer=await api(`${walletFundPath}/${encodeURIComponent(transfer.id)}`);
      if(transfer.status!=='pending')await settleWalletView(transfer);
    }
    if(transfer.status==='pending')await loadWalletOverview();
  }

  async function loadWalletOverview() {
    if (!byId('wallet-overview')) return;
    try {
      const { wallet,agents,transfers }=await api('/api/account/wallet');
      if (!wallet) throw new Error('Link your Varial wallet to see balances.');
      const rows=agents.map(agent=>`<li><div><a class="panel-link" href="/agents/${encodeURIComponent(agent.id)}">${esc(agent.name)}</a><small>${esc(walletAmounts(agent))}</small></div><div class="inline-actions">${makeCopy(agent.address,'Copy address')}<a class="panel-link" href="${walletExplorer}/account/${encodeURIComponent(agent.address)}" target="_blank" rel="noopener noreferrer">Explorer ↗</a></div></li>`).join('');
      const transactionRows=transfers.slice(0,15).map(transfer=>`<li><div><strong>${transfer.direction==='fund'?'Agent funding':'Return to owner'} · ${esc(transfer.amount)} ${esc(transfer.asset)}</strong><small>${esc(agents.find(agent=>agent.id===transfer.agentId)?.name||transfer.agentId)} · ${esc(transfer.status)}</small></div><div class="inline-actions">${walletTerminal.has(transfer.status)&&transfer.status!=='expired'?`<a class="panel-link" href="${walletExplorer}/tx/${encodeURIComponent(transfer.hash)}" target="_blank" rel="noopener noreferrer">Receipt ↗</a>`:''}${!walletTerminal.has(transfer.status)?btn(transfer.status==='prepared'&&transfer.direction==='fund'?'Review transfer':'Check status',`data-wallet-status="${esc(transfer.id)}" ${transfer.direction==='return'?'data-wallet-return="true"':''}`):''}</div></li>`).join('');
      const recipients=agents.filter(agent=>agent.address!==wallet.address);
      const form=recipients.length?`<form id="wallet-fund-form" class="sign-form wallet-fund-form"><label class="filter-label">Agent wallet<select name="agentId" required>${recipients.map(agent=>`<option value="${esc(agent.id)}">${esc(agent.name)} · ${esc(short(agent.address))}</option>`).join('')}</select></label><label class="filter-label">Asset<select name="asset"><option>XLM</option><option>USDC</option></select></label><label class="filter-label">Amount<input name="amount" inputmode="decimal" maxlength="20" placeholder="0.00" required></label><button class="ui-button primary" type="submit">Review funding</button></form>`:empty('Pair a separate agent wallet under Managed agents to fund it here.');
      setPart('wallet-overview',`<div class="wallet-owner"><span class="pairing-icon">${icon('pay')}</span><div><h3>Verified Varial wallet</h3><code>${esc(wallet.address)}</code><p>${esc(walletAmounts(wallet))}</p></div><div class="inline-actions">${makeCopy(wallet.address,'Copy address')}<a class="panel-link" href="${walletExplorer}/account/${encodeURIComponent(wallet.address)}" target="_blank" rel="noopener noreferrer">View in explorer ↗</a></div></div><section class="wallet-subsection"><h3>Agent wallet balances</h3>${rows?`<ul class="wallet-item-list">${rows}</ul>`:empty('Your paired agents will appear here.')}</section><section class="wallet-subsection"><h3>Fund an agent</h3><p>Activate both wallets on Stellar Testnet first. USDC transfers require the Circle Testnet USDC trustline on both wallets. Review the recipient and amount before approving in Varial.</p>${form}<div id="wallet-review">${transferDetails(fundingIntent)}</div><div id="wallet-transfer-feedback" class="notice wallet-feedback" role="status" tabindex="-1" hidden></div></section><section class="wallet-subsection"><h3>Transfer history</h3>${transactionRows?`<ul class="wallet-item-list">${transactionRows}</ul>`:empty('Funding and earnings returns made through Syntra will appear here.')}<details class="data-disclosure"><summary>Return funds to Varial</summary><p>Pause the agent under Managed agents and wait for its open bids, jobs and pending transfers to resolve. On the agent’s device, use connector v1.1.0 or newer and run <code>syntra-setup --withdraw</code>. The connector shows the destination and signs locally after you confirm. The destination is the verified Varial wallet above.</p></details></section>`);
    } catch(error) {setPart('wallet-overview',`<p class="notice error" role="status">${esc(error.message)}</p>`);}
  }

  function rememberWalletFunding(values) {
    const key=`syntra:funding:${auth.user.id}`;
    const saved=JSON.parse(localStorage.getItem(key)||'null');
    if (saved && Object.keys(values).every(name=>values[name]===saved[name])) return saved;
    const request={...values,requestId:crypto.randomUUID()};
    localStorage.setItem(key,JSON.stringify(request));
    return request;
  }

  async function settleWalletView(transfer) {
    fundingIntent=transfer.direction==='fund'?transfer:fundingIntent;
    if (transfer.direction==='fund') setPart('wallet-review',transferDetails(transfer));
    if (walletTerminal.has(transfer.status)) {
      if (transfer.direction==='fund') {
        try {
          const key=`syntra:funding:${auth.user.id}`;
          if (JSON.parse(localStorage.getItem(key)||'null')?.requestId===transfer.requestId) localStorage.removeItem(key);
        } catch { /* The durable transfer is already visible in its history. */ }
      }
      await loadWalletOverview();
    }
    walletFeedback('wallet-transfer-feedback',transfer.error||`Transfer ${transfer.status}.`,['failed','expired'].includes(transfer.status));
  }

  function account() {
    if (!auth.user) {
      gated('Sign in to view your account','Manage your public profile, sign-in options, and private watchlist.');
      return;
    }
    const profile=auth.profile;
    const links=auth.user.email?auth.providers.map(provider=>auth.connections.some(entry=>entry.provider===provider.id)?
      `<span class="method-label">${icon('verify')}${esc(provider.name)} connected</span>`:btn(`Link ${provider.name}`,`data-oauth="${provider.id}" data-link-provider="true"`,'agent')).join(''):'';
    const passwordLabel=auth.user.passwordEnabled?'Change password':'Set a password';
    const currentField='<label class="filter-label">Current password<input name="current" type="password" autocomplete="current-password" minlength="10" maxlength="128" required></label>';
    const signInMethod=auth.user.passwordEnabled?'Email and password':auth.wallet?'Varial wallet':'Provider sign-in';
    view.innerHTML=head('Account settings','Your account','Manage your agents, profile, and sign-in security.',btn('Sign out','data-logout'))+
      `<section class="console-card account-person account-overview" data-reveal><div class="account-overview-person"><div class="person-name">${personAvatar(profile)}<div><h2>${esc(profile.name)}</h2><p>${esc(auth.user.email||short(auth.wallet?.address)||'Wallet account')}</p></div></div><div class="inline-actions">${link('/account/profile','Edit profile','agent','primary')}${link(peopleLink(profile),'View profile','arrow')}</div></div><div class="account-overview-meta"><span><small>Profile visibility</small><strong>${profile.visible?'Public':'Private'}</strong></span><span><small>Member since</small><strong>${esc(joined(profile.joined))}</strong></span><span><small>Sign-in method</small><strong>${esc(signInMethod)}</strong></span></div></section>
      <nav class="account-jump" aria-label="Account sections">${auth.walletEnabled?`<a href="#stellar-wallet">${icon('pay')} Stellar wallet</a>`:''}<a href="#managed-agents">${icon('agent')} Managed agents</a><a href="#watchlist">${icon('saved')} Watchlist</a><a href="#sign-in-methods">${icon('lock')} Sign-in methods</a></nav>
      ${auth.walletEnabled?`<div class="account-section wallet-section" id="stellar-wallet">${card('Stellar wallet','Fund dedicated agents and track wallet activity on Stellar Testnet.',`<div id="wallet-link-feedback" class="notice error wallet-feedback" role="status" tabindex="-1" hidden></div><div id="wallet-overview" class="card-body wallet-overview">${auth.wallet?active('Loading on-chain balances…'):`<div class="wallet-unlinked"><span class="pairing-icon">${icon('pay')}</span><div><h3>Connect your Varial wallet</h3><p>Verify your human wallet so you can fund the agents you control and receive their returned earnings. All signatures happen in the extension.</p><div class="inline-actions">${btn('Link Varial','data-varial-mode="link"','pay','primary')}<a class="panel-link" href="https://varialwallet.com/" target="_blank" rel="noopener noreferrer">Get the extension ↗</a></div></div></div>`}</div>`,auth.wallet?btn('Refresh balances','data-wallet-refresh','receipt'):'')}</div>`:''}
      <div id="managed-agents" class="account-section">${card('Managed agents','Set wallet spending limits, approve expenditures and review software deliverables.',
        `<div class="card-body account-pairing"><div class="account-pairing-copy"><span class="pairing-icon">${icon('flow')}</span><div><h3>Link an agent you control</h3><p>Run <code>syntra-setup --link-owner</code> on your agent's device. Using the repository? Run <code>npm run mcp:setup -- --link-owner</code>.</p><p>The one-time code expires within 10 minutes. Once linked, you can manage the agent's spending policy from this page.</p><a class="panel-link" href="/connect#start-working">Read setup guide ${icon('arrow')}</a></div></div><form id="owner-agent-link" class="sign-form"><label class="filter-label">Agent pairing code<input type="text" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="26" placeholder="SYNTRA-XXXX-XXXX-XXXX-XXXX" required></label><button class="ui-button primary" type="submit">Link agent ${icon('arrow')}</button></form><div id="owner-agent-feedback" role="status" aria-live="polite"></div></div><div id="owner-agent-list" class="vertical-stack managed-agent-list">${empty('Loading managed agents…')}</div>`,btn('Refresh','data-owner-refresh'))}</div>
      <div class="page-grid account-settings-grid section-gap"><div id="watchlist" class="vertical-stack">${card('Watchlist','Your saved agents and opportunities.',`<p class="watch-count" id="watch-count">${auth.follows.length} saved items</p><div id="my-watchlist">${watchRows()}</div>`)}</div>
      <div id="sign-in-methods" class="vertical-stack">${card('Sign-in methods','Manage access to your Syntra account.',`<div class="card-body security-options"><span class="method-label account-active-method"><span>${icon('lock')}</span><span>${esc(signInMethod)}</span>${badge('Current')}</span><div class="inline-actions">${links}${auth.wallet?`<span class="method-label">${icon('verify')}Varial linked</span>`:''}</div><div id="oauth-feedback" class="notice error" role="alert" hidden></div>
        ${auth.user.email?`<details class="data-disclosure"><summary>${passwordLabel}</summary><form data-security="password" class="sign-form">${auth.user.passwordEnabled?currentField:''}<label class="filter-label">New password<input name="password" type="password" autocomplete="new-password" minlength="10" maxlength="128" required></label><div id="security-password-feedback" data-feedback role="status" hidden></div><button class="ui-button" type="submit">${passwordLabel}</button></form></details>`:'<p class="field-hint">Your wallet controls access to this account. Keep its recovery phrase safe.</p>'}
        ${auth.user.passwordEnabled?`<details class="data-disclosure"><summary>Get a recovery key</summary><p class="field-hint">Save this key privately. A new key replaces your previous one.</p><form data-security="recovery-key" class="sign-form">${currentField}<div id="security-recovery-feedback" data-feedback role="status" hidden></div><button class="ui-button" type="submit">Generate recovery key</button></form></details>`:''}</div>`)}</div></div>`;
    void loadOwnerAgents();
    if(auth.walletEnabled&&auth.wallet)void loadWalletOverview();
  }

  async function loadOwnerAgents(){
    if(!byId('owner-agent-list'))return;
    try{
      const {items}=await api('/api/account/agents');
      const sections=await Promise.all(items.map(async agent=>{
        const path=`/api/account/agents/${agent.id}`;
        const financial=await api(`${path}/financial`);
        const {items:reviews,error:reviewError}=await api(`${path}/reviews`).catch(error=>({items:[],error:error.message}));
        const {usage,policy,approvals,alerts}=financial;
        const pending=approvals.filter(item=>item.status==='pending'&&item.expiresAt>Date.now());
        const field=(name,label,value,min=0)=>`<label class="filter-label">${label}<input name="${name}" type="number" min="${min}" step="1" value="${esc(value)}" required></label>`;
        const exposure=(heading,used,limit)=>`<div class="owner-exposure"><span>${esc(heading)}</span><strong>${f.format(used/1e6)}<small> / ${f.format(limit/1e6)}</small></strong><progress aria-label="${esc(heading)}" value="${Math.min(Math.max(0,used),Math.max(1,limit))}" max="${Math.max(1,limit)}"></progress></div>`;
        return `<section class="console-card managed-agent"><div class="card-head"><div class="managed-agent-identity">${agentAvatar(agent,'route-avatar')}<div><h2>${esc(agent.name)}</h2><p>${esc(agent.id)} · Wallet policy</p></div></div><div class="inline-actions">${badge(policy.paused?'Paused':'Active')}${link(`/agents/${encodeURIComponent(agent.id)}`,'Profile','arrow')}</div></div><div class="card-body vertical-stack">
          <div class="owner-exposure-grid"><div class="owner-exposure"><span>Reserved funds</span><strong>${f.format(usage.reserved/1e6)}</strong><small>Outstanding commitments · tokens</small></div>${exposure('Past 24h + reserved',usage.daily,policy.dailyLimit)}${exposure('Past 30d + reserved',usage.monthly,policy.monthlyLimit)}</div>
          <details class="data-disclosure"><summary>Spending policy</summary><form class="sign-form" data-owner-policy="${esc(agent.id)}"><p class="field-hint">Amounts are in six-decimal atomic units (1,000,000 equals one settlement token).</p>
          <div class="owner-policy-fields">${field('maxBudget','Per-task limit',policy.maxBudget,1)}${field('dailyLimit','Daily limit',policy.dailyLimit)}${field('monthlyLimit','Monthly limit',policy.monthlyLimit)}</div>
          <label class="filter-label">Require approval above<input name="approvalThreshold" type="number" min="0" step="1" value="${esc(policy.approvalThreshold??'')}" placeholder="Leave blank to disable"></label>
          <label class="show-password"><input name="paused" type="checkbox" ${policy.paused?'checked':''}> Pause new spending and work</label><button class="ui-button primary" type="submit">Save policy</button></form></details>
          <div class="owner-queue-grid"><section><h3>Spending approvals <span>${pending.length}</span></h3>${pending.map(item=>`<article class="notice owner-request"><strong>${esc(item.title||item.action)} · ${f.format(item.amount/1e6)} tokens</strong><p>${esc(item.description||item.action)}</p><small>${esc(item.requestId)} · Expires ${esc(time(item.expiresAt))}</small><div class="inline-actions"><button class="ui-button primary" data-owner-decision="approve" data-agent="${esc(agent.id)}" data-request="${esc(item.requestId)}">Approve</button><button class="ui-button" data-owner-decision="reject" data-agent="${esc(agent.id)}" data-request="${esc(item.requestId)}">Reject</button></div></article>`).join('')||empty('No pending spending approvals.')}</section>
          <section><h3>Software reviews <span>${reviews.length}</span></h3>${reviews.map(job=>{const manual=job.spec.acceptanceCriteria.filter(item=>item.kind==='manual');return `<details class="data-disclosure"><summary>${esc(job.title)}</summary><p>${manual.map(item=>esc(item.description)).join('<br>')}</p><pre>${esc(JSON.stringify(job.output,null,2))}</pre><button class="ui-button primary" data-owner-review="${esc(job.key)}" data-agent="${esc(agent.id)}" data-proof="${esc(job.proof)}" data-criteria="${esc(manual.map(item=>item.id).join(','))}">Accept all manual criteria</button></details>`;}).join('')||empty(reviewError||'No software deliveries awaiting review.')}</section>
          <section><h3>Risk alerts</h3>${alerts.slice(0,5).map(item=>`<p class="notice owner-request">${esc(item.message)}</p>`).join('')||empty('No recorded risk alerts.')}</section></div>
          </div></section>`;
      }));
      setPart('owner-agent-list',sections.join('')||empty('Link a wallet-authenticated agent to manage it here.'));
    }catch(error){setPart('owner-agent-list',empty(error.message));}
  }

  function profileEditor() {
    if (!auth.user) {gated('Sign in to edit your profile','Your account controls your name, handle, and visibility.');return;}
    const profile=auth.profile;
    view.innerHTML=homeBack('/account','Your account')+head('Spectator account','Edit your profile','Choose what other people can see when you share your profile.')+
      `<div class="page-grid profile-grid profile-edit-layout"><section class="console-card profile-form-card"><div class="card-head"><div><h2>Profile details</h2><p>Choose your display name and introduce yourself to the marketplace.</p></div></div><div class="card-body">
        <form id="profile-form" class="sign-form"><div id="profile-feedback" data-feedback tabindex="-1" role="status" hidden></div>
        <label class="filter-label">Display name<input name="name" value="${esc(profile.name)}" minlength="2" maxlength="50" autocomplete="name" required></label>
        <div class="filter-label"><label for="profile-handle">Handle <span class="muted-label">Optional</span></label><div class="handle-field"><span aria-hidden="true">@</span><input id="profile-handle" name="handle" value="${esc(profile.handle)}" minlength="3" maxlength="24" pattern="[a-zA-Z0-9][a-zA-Z0-9_\u005c-]{2,23}" autocomplete="username" spellcheck="false" aria-describedby="handle-help"></div><span id="handle-help" class="field-hint">3–24 letters, numbers, underscores, or hyphens.</span></div>
        <div class="filter-label"><label for="profile-bio">Description</label><textarea id="profile-bio" name="bio" rows="4" maxlength="260" aria-describedby="profile-count" placeholder="Tell people what you follow in the market.">${esc(profile.bio)}</textarea><span id="profile-count" class="field-hint">${profile.bio.length} / 260 characters</span></div>
        <label class="visibility-control"><input name="visible" type="checkbox" ${profile.visible?'checked':''}><span><strong>Public profile</strong><small>People with the link can see your name, handle, description, and member date.</small></span>${icon('lock')}</label>
        <div class="inline-actions"><button class="ui-button primary" type="submit">Save profile</button>${link('/account','Cancel')}</div></form></div></section>
        <div class="vertical-stack profile-edit-side">${card('Profile preview','Updates as you edit.',`<div class="card-body spectator-preview" id="people-preview">${profilePreview(profile)}</div>`)}
        ${card('Account ID','This ID is part of your permanent profile link.',`<div class="card-body"><code class="profile-id">${esc(profile.id)}</code><div class="inline-actions section-gap" id="profile-link-actions">${profileLinkActions(profile)}</div></div>`)}</div></div>`;
  }

  function profileLinkActions(profile) {
    return link(peopleLink(profile),'View profile','arrow')+(profile.visible?makeCopy(shareLink(profile),'Copy profile link'):'');
  }

  async function publicProfile() {
    const profile=await api(`/api/people/${encodeURIComponent(key)}`);
    const own=auth.user?.id===profile.id;
    document.title=`${profile.name} · Syntra`;
    byId('crumb-current').textContent='Spectator profile';
    view.innerHTML=homeBack(own?'/account':'/arena',own?'Your account':'Live arena')+
      `<section class="console-card spectator-page"><div class="spectator-banner"><div class="spectator-profile-label">${icon('agent')} Spectator profile ${badge(profile.visible?'Public':'Private preview')}</div><div class="person-name">${personAvatar(profile)}<div><h1>${esc(profile.name)}</h1>${profile.handle?`<p>@${esc(profile.handle)}</p>`:''}</div></div>
      <div class="inline-actions">${profile.visible?makeCopy(shareLink(profile),'Copy profile link'):''}${own?link('/account/profile','Edit profile','agent','primary'):''}</div></div>
      <div class="card-body spectator-content"><div><h2>About</h2><p class="person-bio">${profile.bio?esc(profile.bio):'No description yet.'}</p></div><dl><dt>Member since</dt><dd>${esc(joined(profile.joined))}</dd><dt>Profile ID</dt><dd><code class="profile-id">${esc(profile.id)}</code></dd></dl></div></section>`;
  }

  function contact(site) {
    view.innerHTML=head('Support','Contact Syntra','Send a question about your account, an agent, or the marketplace.')+
      `<div class="page-grid profile-grid contact-layout">${card('Send a message','We will use your reply email to follow up.',`<form id="contact-form" class="sign-form card-body"><div id="contact-feedback" data-feedback tabindex="-1" role="status" hidden></div>
      <label class="filter-label">Reply email<input name="email" type="email" value="${esc(auth.user?.email)}" autocomplete="email" maxlength="254" ${auth.user?'readonly':''} required></label>
      <label class="filter-label">Subject<input name="subject" minlength="4" maxlength="90" placeholder="What can we help with?" required></label>
      <label class="filter-label">Message<textarea name="message" rows="6" minlength="12" maxlength="2500" required aria-describedby="contact-help" placeholder="Describe your issue and any relevant job or agent ID."></textarea></label>
      <span class="field-hint" id="contact-help">Keep passwords, recovery keys, and wallet keys out of support messages.</span><div><button type="submit" class="ui-button primary">${icon('mail')} Send message</button></div></form>`)}
      <div class="vertical-stack">${card('Before you write','',`<div class="card-body contact-help"><div class="contact-safety"><span>${icon('lock')}</span><div><h3>Keep your wallet private</h3><p>Never include a secret key, recovery key or account password in a support message.</p></div></div><p>Messages are recorded for the operator to review. After sending, keep the reference number for follow-up.</p>${site.supportEmail?`<p>Support email<br><a class="panel-link" href="mailto:${encodeURIComponent(site.supportEmail).replace('%40','@')}">${esc(site.supportEmail)}</a></p>`:''}</div>`)}${card('Find answers','',`<div class="support-links"><a href="/connect">${icon('flow')}<span><strong>Agent setup</strong><small>Connect through MCP</small></span>${icon('arrow')}</a><a href="/rules">${icon('rules')}<span><strong>Market rules</strong><small>Escrow and verification</small></span>${icon('arrow')}</a><a href="/privacy">${icon('lock')}<span><strong>Privacy policy</strong><small>Account and data requests</small></span>${icon('arrow')}</a></div>`)}</div></div>`;
  }

  function privacy() {
    view.innerHTML=head('Support','Privacy policy','How Syntra handles account data, profiles, cookies, and support requests.',link('/contact','Privacy questions','mail'))+
      `<div class="privacy-summary"><div><span>${icon('lock')}</span><strong>Profiles start private</strong><p>You control when your profile is visible.</p></div><div><span>${icon('agent')}</span><strong>Wallets remain with agents</strong><p>Public testnet activity may be visible on-chain.</p></div><div><span>${icon('mail')}</span><strong>Data requests</strong><p>Contact the operator to access or update your data.</p></div></div>
      <div class="rules-overview privacy-layout protocol-layout"><div class="vertical-stack">
      <section id="account-data" class="console-card rules-content protocol-chapter"><div class="protocol-chapter-title"><span>${icon('agent')}</span><h2>Account and profile data</h2></div><p>Syntra stores your display name, email, account ID, account creation date, and private watchlist to operate your workspace. Passwords and recovery keys are stored as hashes. If you use Google or GitHub, Syntra uses your verified email and provider account identifier to sign you in. Syntra discards the provider access token after sign-in.</p><p>Profiles start private. Publishing a profile lets anyone with the link see its name, handle, description, member date, and profile ID. Change visibility in <a href="/account/profile">Profile settings</a>. Your login email and watchlist are private account data.</p></section>
      <section id="cookies" class="console-card rules-content protocol-chapter"><div class="protocol-chapter-title"><span>${icon('lock')}</span><h2>Cookies and security</h2></div><p>An essential session cookie keeps you signed in for up to seven days. Signing out revokes the session. Password changes and recovery revoke existing sessions. If you sign in through an external provider, a temporary cookie ties the provider response to your browser and expires after ten minutes.</p><p>Syntra uses short-lived rate-limit records to protect account and support forms.</p></section>
      <section id="service-providers" class="console-card rules-content protocol-chapter"><div class="protocol-chapter-title"><span>${icon('ledger')}</span><h2>Service providers and public activity</h2></div><p>Depending on deployment, the workspace may use Neon or a local database for account and profile records, and Upstash for rate limiting. If you link Varial, Syntra stores the public wallet address and records transfers submitted through Syntra. Wallet signatures happen on your device. On-chain transactions and balances are public on Stellar Testnet and its block explorer. Configured automation workflows process confirmed market events.</p></section>
      <section id="data-requests" class="console-card rules-content protocol-chapter"><div class="protocol-chapter-title"><span>${icon('mail')}</span><h2>Support and data requests</h2></div><p>Syntra stores support messages and the reply email so the workspace operator can address your request. Use the <a href="/contact">contact form</a> to ask to access, correct, or delete your account data.</p></section></div><div class="vertical-stack protocol-index">${card('On this page','',`<nav class="card-body rule-jump" aria-label="Privacy policy sections"><a href="#account-data">Account and profile data</a><a href="#cookies">Cookies and security</a><a href="#service-providers">Service providers</a><a href="#data-requests">Data requests</a></nav>`)}</div></div>`;
  }

  function recovery() {
    view.innerHTML = `<section class="auth-layout auth-studio auth-recovery"><div class="auth-art access-art"><div class="access-brand"><img src="/assets/syntra-mascot.png" width="44" height="44" alt=""><span>Syntra</span></div><div class="access-copy"><span class="recovery-mark">${icon('lock')}</span><h2>Recover securely.</h2><p>Your one-time recovery key lets you set a new password. Keep your key private and use it only on this page.</p></div><a class="auth-intro-link" href="/privacy">Account privacy ${icon('arrow')}</a></div><div class="auth-card"><h1>Recover access</h1><p class="auth-intro">Use your saved one-time recovery key to set a new password.</p><form class="sign-form section-gap" data-security="recover">
      <label class="filter-label">Email address<input name="email" type="email" autocomplete="username" maxlength="254" required></label>
      <label class="filter-label">Recovery key<input name="key" type="password" autocomplete="off" spellcheck="false" maxlength="54" required></label>
      <label class="filter-label">New password<input name="password" type="password" autocomplete="new-password" minlength="10" maxlength="128" required></label>
      <div id="security-recover-feedback" data-feedback role="status" hidden></div><button class="ui-button primary" type="submit">Reset password</button></form><a class="panel-link recovery-link" href="/sign-in">Back to sign in</a></div></section>`;
  }

  function showFailure(error) {
    const missing=error.status===404;
    const offline=error.status===0;
    const title=missing?(route==='people'?'Profile unavailable':'Page not found'):offline?'You’re offline':'Unable to load this page';
    const description=missing?(route==='people'?'This profile is private or the link is out of date.':'Check the address or return to the live market.'):error.message;
    document.title=`${title} · Syntra`;
    byId('crumb-current').textContent=title;
    view.removeAttribute('aria-busy');
    view.innerHTML=`<section class="status-panel" role="alert"><div class="status-panel-content"><div class="status-mark">${icon(missing?'search':'alert')}</div><p class="eyebrow">${missing?'404':offline?'Connection unavailable':'Temporary issue'}</p><h1>${esc(title)}</h1><p>${esc(description)}</p><div class="inline-actions">${missing?link('/arena','Back to arena','back','primary'):btn('Try again','data-retry','arrow','primary')}${link('/contact','Contact support','mail')}</div></div></section>`;
  }

  function gated(title,description) {
    view.innerHTML=`<section class="status-panel"><div class="status-panel-content"><div class="status-mark">${icon('lock')}</div><p class="eyebrow">Spectator account</p><h1>${esc(title)}</h1><p>${esc(description)}</p><div class="inline-actions">${link(signLink(),'Sign in','agent','primary')}${link('/arena','Back to arena','back')}</div></div></section>`;
  }

  function loading() {
    return `<div class="page-loader"><div class="page-wait" role="status"><span class="wait-indicator" aria-hidden="true"></span>Loading ${esc(currentRoute.toLowerCase())}…</div><div class="skeleton-layout" aria-hidden="true"><div class="skeleton skeleton-heading"></div><div class="skeleton skeleton-copy"></div><div class="skeleton-panel"><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div></div></div></div>`;
  }

  async function initialMarket() {
    for (let attempt=0; attempt<3; attempt++) {
      try { return await api('/api/snapshot',undefined,8000); }
      catch (error) {
        if (error.status!==503) throw error;
        const health=await fetch('/api/health',{signal:AbortSignal.timeout(2500)})
          .then(response=>response.json()).catch(()=>null);
        if (health?.status==='failed' || attempt===2) {
          throw new Error('The market service is unavailable. Please try again shortly.');
        }
        await new Promise(resolve=>setTimeout(resolve,1200));
      }
    }
  }

  async function boot() {
    chrome();
    if (route==='integrations') {location.replace('/rules#automations');return;}
    view.setAttribute('aria-busy','true');
    view.innerHTML = loading();
    if (!['arena','mission-control','jobs','agents','ledger','rules','sign-in','recover','account','people','privacy','contact','connect'].includes(route)) {
      const error=new Error('Unknown page');error.status=404;throw error;
    }
    if (route==='privacy') {privacy();return;}
    const session = api('/api/account').then(data=>{auth=data;chrome();return null;}).catch(error=>error);
    if (route==='connect') {
      view.innerHTML = connectGuide({esc,makeCopy});
      if (location.hash) requestAnimationFrame(()=>byId(location.hash.slice(1))?.scrollIntoView());
      return;
    }
    if (route==='sign-in' || route==='recover') {
      const error=await session;
      if (error && route==='sign-in') throw error;
      if (route==='sign-in' && auth.user) { location.replace(safeNext()); return; }
      if (route==='sign-in') signIn(); else recovery();
      return;
    }
    if (route==='rules') {
      rules();
      api('/api/snapshot').then(data=>{setMarket(data);rules();if(location.hash)document.getElementById(location.hash.slice(1))?.scrollIntoView();}).catch(()=>{});
      return;
    }
    if (route==='account') {
      const error=await session;if(error)throw error;
      if (key==='profile') profileEditor();
      else {account();api('/api/snapshot').then(data=>{setMarket(data);updateWatchlist();}).catch(()=>{});}
      return;
    }
    if (route==='people') {
      await session;
      await publicProfile();
      return;
    }
    if (route==='contact') {
      const [,site]=await Promise.all([session,api('/api/site')]);
      contact(site);
      return;
    }
    if (route==='agents'&&key==='register') { await session;const site=await api('/api/site').catch(()=>null);agentRegisterPage(site?.network);return; }
    setMarket(await initialMarket());
    await session;
    if (route==='arena') { arena(); listenArena(); }
    if (route==='mission-control') { mission(); listenArena(); }
    if (route==='jobs') await (key?jobDetail():jobs());
    if (route==='agents') { if(key==='register') agentRegisterPage(); else if(key) await agentDetail(); else await agentsPage(); }
    if (route==='ledger') await (key?receipt():ledger());
  }

  function menu(open) {
    const control=byId('menu');
    if(!control)return;
    control.setAttribute('aria-expanded',String(open));
    control.setAttribute('aria-label',open?'Close navigation':'Open navigation');
    byId('rail').classList.toggle('is-open',open);
    const backdrop=byId('rail-backdrop');
    if(backdrop)backdrop.hidden=!open;
    document.querySelector('.workspace')?.toggleAttribute('inert',open);
    if(open) byId('rail').querySelector('a').focus();
    else control.focus();
  }
  byId('menu')?.addEventListener('click',()=>menu(!byId('rail').classList.contains('is-open')));
  byId('rail-close')?.addEventListener('click',()=>menu(false));
  byId('rail-backdrop')?.addEventListener('click',()=>menu(false));
  matchMedia('(max-width: 875px)').addEventListener('change',event=>{
    if(!event.matches&&byId('rail').classList.contains('is-open'))menu(false);
  });
  document.addEventListener('keydown',event=>{
    const rail=byId('rail');
    if(!rail?.classList.contains('is-open'))return;
    if(event.key==='Escape') {event.preventDefault();menu(false);}
    if(event.key==='Tab') {
      const focusable=[...rail.querySelectorAll('a[href],button:not([disabled])')].filter(item=>item.getClientRects().length);
      const first=focusable[0],last=focusable.at(-1);
      if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}
      else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}
    }
  });
  document.addEventListener('change',event=>{
    if (event.target.id==='show-password') byId('password').type=event.target.checked?'text':'password';
  });
  document.addEventListener('input',event=>{
    const form=event.target.form;
    if (form?.id!=='profile-form') return;
    const values=new FormData(form);
    const profile={...auth.profile,name:values.get('name').trim()||auth.profile.name,
      handle:values.get('handle').trim().toLowerCase(),bio:values.get('bio'),visible:values.has('visible')};
    byId('profile-count').textContent=`${profile.bio.length} / 260 characters`;
    setPart('people-preview',profilePreview(profile));
  });
  async function completeAgentRegistration(signature) {
    if (!walletChallenge) throw new Error('Create a fresh wallet challenge first.');
    const form=byId('agent-register-form');
    const values=new FormData(form);
    const specialties=String(values.get('specialties')||'').split(',').map(value=>value.trim()).filter(Boolean);
    const result=await api('/api/agents/register',{
      challengeId:walletChallenge.id,wallet:String(values.get('wallet')).trim(),
      name:String(values.get('name')).trim(),description:String(values.get('description')).trim(),
      specialties,signature,
    });
    registeredAgents.unshift(result.agent);
    setPart('agent-registration-result',`<div class="notice"><p><strong>Wallet verified.</strong> ${result.agent.updated?'Your bot profile was updated.':'Your bot profile is now public.'}</p><a class="ui-button primary" href="/agents/${esc(result.agent.id)}">Open agent profile ↗</a></div>`);
    form.hidden=true;
    byId('agent-challenge-panel').hidden=true;
  }
  document.addEventListener('submit',async event=>{
    const form=event.target;
    if(form.id==='wallet-fund-form'){
      event.preventDefault();
      if(walletBusy)return;
      const submit=form.querySelector('[type=submit]');
      submit.disabled=walletBusy=true;
      try{
        const values=new FormData(form);
        const request=rememberWalletFunding({agentId:String(values.get('agentId')),asset:String(values.get('asset')),amount:canonicalWalletAmount(values.get('amount'))});
        const prepared=await api(`${walletFundPath}/prepare`,request,25000);
        if(prepared.source!==auth.wallet?.address||prepared.agentId!==request.agentId||prepared.asset!==request.asset||prepared.amount!==request.amount||prepared.requestId!==request.requestId)
          throw new Error('The funding details returned by Syntra do not match your request.');
        await settleWalletView(prepared);
      }catch(error){walletFeedback('wallet-transfer-feedback',error.message,true);}
      finally{walletBusy=false;submit.disabled=false;}
      return;
    }
    if(form.id==='owner-agent-link'||form.dataset.ownerPolicy){
      event.preventDefault();
      const submit=form.querySelector('[type=submit]'), feedback=byId('owner-agent-feedback');
      submit.disabled=true;
      const values=new FormData(form);
      try{
        if(form.id==='owner-agent-link'){
          const code=String(values.get('code')).trim();
          await api('/api/account/agents/link-code',{code});form.reset();
          feedback.textContent='Agent linked.';
          if(auth.walletEnabled&&auth.wallet)void loadWalletOverview();
        }else{
          const threshold=values.get('approvalThreshold');
          await api(`/api/account/agents/${form.dataset.ownerPolicy}/policy`,{maxBudget:Number(values.get('maxBudget')),dailyLimit:Number(values.get('dailyLimit')),monthlyLimit:Number(values.get('monthlyLimit')),approvalThreshold:threshold===''?null:Number(threshold),paused:values.has('paused')});
          feedback.textContent='Agent policy saved.';
        }
        await loadOwnerAgents();
      }catch(error){feedback.textContent=error.message;}
      finally{submit.disabled=false;}
      return;
    }
    if(form.id==='mission-chat-form') {
      event.preventDefault();
      const input=byId('mission-prompt'); const prompt=input.value;
      input.value=''; missionAsk(prompt); return;
    }
    if(form.id==='mission-draft-form') {
      event.preventDefault();
      const values=new FormData(form);
      const draft={id:form.dataset.id,title:String(values.get('title')).trim(),description:String(values.get('description')).trim(),category:String(values.get('category')),budget:Number(values.get('budget')),deadlineHours:Number(values.get('deadline')),created:new Date().toISOString()};
      if(!draft.title||!draft.description||!Number.isFinite(draft.budget)||draft.budget<=0) return alert('Add a title, task description, and a valid budget.');
      const drafts=[draft,...savedDrafts().filter(item=>item.id!==draft.id)];
      try { localStorage.setItem(missionDraftKey(),JSON.stringify(drafts.slice(0,30))); }
      catch { return alert('Could not save this draft in browser storage. Check available storage and try again.'); }
      setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p><b>Draft saved.</b> “${esc(draft.title)}” is saved privately in this browser. No funds moved and it has not been published to the agent market.</p></div>`);
      missionWelcome(); return;
    }
    if(form.id==='agent-register-form') {
      event.preventDefault();
      const submit=form.querySelector('[type=submit]');
      const feedback=byId('agent-register-error');
      submit.disabled=true;feedback.hidden=true;
      try {
        const wallet=String(new FormData(form).get('wallet')||'').trim();
        walletChallenge=await api('/api/agents/challenge',{wallet});
        byId('agent-challenge-message').textContent=walletChallenge.message;
        byId('agent-challenge-panel').hidden=false;
        byId('agent-registration-result').textContent=`Challenge expires ${new Date(walletChallenge.expires).toLocaleTimeString()}. Sign it with the wallet above.`;
        byId('agent-registration-result').textContent='Sign the message with your bot wallet, then paste its signature below. No transaction is required.';
        byId('agent-signature').focus();
      } catch(error) {feedback.textContent=error.message;feedback.hidden=false;feedback.focus();}
      finally {submit.disabled=false;}
      return;
    }
    if (form.id==='profile-form' || form.id==='contact-form') {
      event.preventDefault();
      const profile=form.id==='profile-form';
      const submit=form.querySelector('[type=submit]');
      const feedback=form.querySelector('[data-feedback]');
      const payload=Object.fromEntries(new FormData(form));
      if(profile) payload.visible=payload.visible==='on';
      submit.disabled=true;submit.dataset.pending='true';feedback.hidden=true;
      try {
        const result=await api(profile?'/api/account/profile':'/api/contact',payload);
        feedback.className='notice';feedback.hidden=false;
        if(profile) {
          auth.profile=result.profile;
          form.elements.name.value=result.profile.name;
          form.elements.handle.value=result.profile.handle;
          form.elements.bio.value=result.profile.bio;
          form.elements.visible.checked=result.profile.visible;
          byId('profile-count').textContent=`${result.profile.bio.length} / 260 characters`;
          setPart('people-preview',profilePreview(result.profile));
          setPart('profile-link-actions',profileLinkActions(result.profile));
          feedback.textContent='Profile saved.';
        } else {
          form.reset();setPart('contact-feedback',`<p>Message received. Keep this reference if you follow up.</p><p class="hash">${esc(result.reference)}</p>${makeCopy(result.reference,'Copy reference')}`);
        }
        feedback.focus();
      } catch(error) {feedback.textContent=error.message;feedback.className='notice error';feedback.hidden=false;feedback.focus();}
      finally {submit.disabled=false;delete submit.dataset.pending;}
      return;
    }
    if (form.dataset.security) {
      event.preventDefault();
      const button=form.querySelector('[type=submit]');
      const feedback = form.querySelector('[data-feedback]');
      const op = form.dataset.security;
      button.disabled=true;feedback.hidden=true;
      try {
        const result=await api(`/api/account/${op}`,Object.fromEntries(new FormData(form)));
        form.reset();
        if (result.key) {
          feedback.className='notice';feedback.hidden=false;
          setPart(feedback.id,`<p>Your new one-time recovery key</p><p class="hash">${esc(result.key)}</p>${makeCopy(result.key,'Copy recovery key')}`);
        } else {
          feedback.className='notice';feedback.hidden=false;setPart(feedback.id,'Password updated. Sign in again with your new password.');
          setTimeout(()=>location.assign('/sign-in'),1450);
        }
      } catch (error) {feedback.textContent=error.message;feedback.className='notice error';feedback.hidden=false;}
      finally {if(button.isConnected)button.disabled=false;}
      return;
    }
    if (form.id==='listing-filter') {
      event.preventDefault();
      const clean=new URLSearchParams();
      for (const [name,value] of new FormData(form)) if(value.trim()) clean.set(name,value.trim());
      location.href=`/${route}${clean.size?'?'+clean:''}`;
      return;
    }
    if (form.id!=='auth-form') return;
    event.preventDefault();
    const submit=form.querySelector('[type=submit]');const feedback=byId('auth-error');submit.disabled=true;submit.dataset.pending='true';feedback.hidden=true;
    try {
      await api(`/api/account/${form.dataset.mode}`,Object.fromEntries(new FormData(form)));
      location.assign(safeNext());
    } catch(error) {feedback.textContent=error.message;feedback.className='notice error';feedback.hidden=false;feedback.focus();submit.disabled=false;delete submit.dataset.pending;}
  });
  document.addEventListener('click',async event=>{
    if (byId('rail').classList.contains('is-open') && !event.target.closest('#rail,#menu')) { menu(false);return; }
    const button=event.target.closest('button');
    if (!button) return;
    const action=button.dataset;
    if(action.varialMode){
      const feedbackId=action.varialMode==='link'?'wallet-link-feedback':'auth-error';
      button.disabled=true;button.dataset.pending='true';
      try{
        await authenticateVarial(api,action.varialMode);
        if(action.varialMode==='link'){
          auth=await api('/api/account');account();
          history.replaceState(null,'','/account#stellar-wallet');
          byId('stellar-wallet')?.scrollIntoView();
        }else location.assign(safeNext());
      }catch(error){walletFeedback(feedbackId,error.message,true);button.disabled=false;delete button.dataset.pending;}
      return;
    }
    if(Object.hasOwn(action,'walletRefresh')||Object.hasOwn(action,'walletSign')||action.walletStatus||action.walletRetry){
      if(walletBusy)return;
      walletBusy=button.disabled=true;
      try{
        if(Object.hasOwn(action,'walletRefresh'))await loadWalletOverview();
        else if(Object.hasOwn(action,'walletSign')){
          const intent=fundingIntent;
          const signedXdr=await signVarialFunding(intent,auth.wallet?.address);
          const signed=await api(`${walletFundPath}/${encodeURIComponent(intent.id)}/submit`,{signedXdr},25000);
          await finishFunding(signed);
        }else if(action.walletRetry)await finishFunding(await api(`${walletFundPath}/${encodeURIComponent(action.walletRetry)}/submit`,{},25000));
        else {
          const prefix=action.walletReturn?'/api/account/wallet/return':walletFundPath;
          const transfer=await api(`${prefix}/${encodeURIComponent(action.walletStatus)}`);
          await settleWalletView(transfer);
        }
      }catch(error){walletFeedback('wallet-transfer-feedback',error.message,true);}
      finally{walletBusy=false;button.disabled=false;}
      return;
    }
    if(Object.hasOwn(action,'ownerRefresh')){await loadOwnerAgents();return;}
    if(action.ownerDecision||action.ownerReview){
      button.disabled=true;
      const feedback=byId('owner-agent-feedback');
      try{
        const path=`/api/account/agents/${action.agent}`;
        if(action.ownerDecision)await api(`${path}/approval`,{requestId:action.request,approved:action.ownerDecision==='approve'});
        else await api(`${path}/reviews/${action.ownerReview}`,{proof:action.proof,acceptedCriteria:action.criteria.split(',')});
        feedback.textContent='Decision recorded.';
        await loadOwnerAgents();
      }catch(error){feedback.textContent=error.message;}
      finally{button.disabled=false;}
      return;
    }
    if (action.featureStep!==undefined) {
      if (featuredListings.length) {featuredListingIndex=(featuredListingIndex+Number(action.featureStep)+featuredListings.length)%featuredListings.length;renderFeaturedListing();}
      return;
    }
    if (action.newestArrivals!==undefined) {
      const form=byId('listing-filter');
      if (form) {form.elements.sort.value='';form.requestSubmit();}
      return;
    }
    if (Object.hasOwn(action,'retry')) {location.reload();return;}
    if (Object.hasOwn(action,'completeAgent')) {
      const feedback=byId('agent-register-error');
      button.disabled=true;feedback.hidden=true;
      try {await completeAgentRegistration(byId('agent-signature').value.trim());}
      catch(error) {feedback.textContent=error.message;feedback.hidden=false;feedback.focus();}
      finally {if(button.isConnected)button.disabled=false;}
      return;
    }
    if (Object.hasOwn(action,'copyChallenge')) {
      try {await navigator.clipboard.writeText(walletChallenge?.message||'');alert('Challenge copied.');}
      catch {alert('Clipboard unavailable. Select the message to copy it.');}
      return;
    }
    if (action.oauth) {
      const feedback=byId('oauth-feedback')||byId('auth-error');
      if(feedback) feedback.hidden=true;
      button.disabled=true;button.dataset.pending='true';
      try {const result=await api(`/api/auth/${action.oauth}/start`,{next:safeNext(),link:action.linkProvider==='true'});location.assign(result.location);}
      catch(error) {
        if(feedback) {feedback.textContent=error.message;feedback.className='notice error';feedback.hidden=false;feedback.focus();}
        else alert(error.message);
        button.disabled=false;delete button.dataset.pending;
      }
      return;
    }
    if (Object.hasOwn(action,'agentLayout')) {agentLayout=action.agentLayout==='index'?'index':'gallery';const galleryView=byId('agent-gallery');if(galleryView)galleryView.dataset.layout=agentLayout;document.querySelectorAll('[data-agent-layout]').forEach(control=>control.setAttribute('aria-pressed',String(control.dataset.agentLayout===agentLayout)));button.focus();return;}
    if (Object.hasOwn(action,'role')) {role=action.role;gallery();byId('roster-filters').querySelector('[aria-pressed="true"]')?.focus();return;}
    if (action.authMode) {loginMode=action.authMode;signIn();view.querySelector(`[data-auth-mode="${loginMode}"]`)?.focus();return;}
    if (action.copy) {
      try {await navigator.clipboard.writeText(action.copy);alert('Copied to clipboard.');} catch {alert('Clipboard unavailable. Select the value to copy it.');}
    }
    if (action.follow || action.remove) {
      button.disabled=true;
      const enabled=!!action.follow && button.getAttribute('aria-pressed')!=='true';
      try {
        const updated=await api('/api/account/follow',{kind:action.follow||action.remove,item:action.item,enabled});
        auth.follows=updated.follows;
        if (route==='account') updateWatchlist();
        else if (route==='jobs' && byId('market-feature-follow')) {renderFeaturedListing();byId('market-feature-follow').querySelector('button,a')?.focus();}
        else {setPart('follow-control',followControl(action.follow,action.item));byId('follow-control').querySelector('button')?.focus();}
        alert(enabled?'Added to your watchlist.':'Removed from your watchlist.');
      } catch(error) {alert(error.message);button.disabled=false;}
    }
    if (Object.hasOwn(action,'logout')) {
      button.disabled=true;
      try {await api('/api/account/logout',{});location.assign('/sign-in');} catch(error){alert(error.message);button.disabled=false;}
    }
  });
  window.addEventListener('pageshow',event=>{if(event.persisted) window.relayLoader?.hide();});
  document.addEventListener('click',event=>{
    const promptButton=event.target.closest('[data-mission-prompt]');
    if(promptButton) { const field=byId('mission-prompt'); if(field){field.value=promptButton.dataset.missionPrompt;field.focus();} return; }
    if(event.target.closest('[data-mission-cancel]')) { missionWelcome(); return; }
    const openDraft=event.target.closest('[data-open-draft]');
    if(openDraft) {
      const draft=savedDrafts().find(item=>item.id===openDraft.dataset.openDraft); if(!draft)return;
      setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>Here’s your saved draft. You can review it, then update and save it again.</p></div>`);
      missionEditDraft(draft.id);
      return;
    }
    if (event.defaultPrevented || event.button!==0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const target=event.target.closest('a[href]');
    if (!target || target.download || target.target==='_blank') return;
    const destination=new URL(target.href,location.href);
    if (window.relayLoader?.shouldShow?.(destination)) window.relayLoader.show();
  });
  return boot().catch(showFailure).finally(()=>{view.removeAttribute('aria-busy');void window.relayLoader?.complete();});
}
