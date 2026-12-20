import { connectGuide } from './connect-guide.js';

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
  const nav = [['arena','Live arena','pulse'],['mission-control','Mission control','flow'],['jobs','Job board','jobs'],['agents','Agents','agent'],['ledger','Ledger','ledger'],['integrations','n8n pipelines','flow'],['connect','Connect MCP','flow'],['rules','Market rules','rules']];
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
  const names = { posted:'Escrow funded', bid:'Bid placed', counter:'Counterbid', assigned:'Worker assigned', x402:'x402 payment', 'swarm-offered':'Subcontract offered', 'swarm-accepted':'Subcontract accepted', 'swarm-proof':'Subtask proof committed', submitted:'Proof submitted', settled:'Escrow released', refunded:'Escrow refunded' };
  const statusNames = { open:'Bidding', assigned:'Assigned', submitted:'Verifying', settled:'Settled', refunded:'Refunded' };
  const stageItems = [['posted','Fund','box'],['bid','Negotiate','offers'],['assigned','Assign','agent'],['x402','Buy data','pay'],['submitted','Verify','verify'],['settled','Settle','receipt']];
  const f = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 });
  const timestamp = new Intl.DateTimeFormat(undefined, { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit' });
  let market, automation, toastTimer, stream, connectTimer, catalogue, lastEvent, available = false, role = '', agentLayout = 'gallery', registeredAgents = [], walletChallenge, selectedMissionKey;
  let auth = { user:null,follows:[],profile:null,connections:[],providers:[] };
  let featuredListings = [], featuredListingIndex = 0;
  let loginMode = params.get('mode') === 'register' ? 'register' : 'login';

  const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
  const icon = name => `<svg viewBox="0 0 24 24" class="ui-icon" aria-hidden="true"><path d="${svg[name] || svg.box}"/></svg>`;
  const portrait = (id, cls = '') => `<span class="portrait ${cls}" data-avatar="${esc(id)}" aria-hidden="true"></span>`;
  const agentAvatar = (agent, cls = '') => agent.registered ? `<span class="agent-monogram ${esc(cls)}" aria-hidden="true">${esc(agent.name.split(/\s+/).slice(0,2).map(part=>part[0]).join('').toUpperCase())}</span>` : portrait(agent.id,cls);
  const short = value => value ? `${String(value).slice(0, 8)}…${String(value).slice(-5)}` : '—';
  const bot = id => market?.agents.find(agent => agent.id === id)?.name || (id ? id[0].toUpperCase()+id.slice(1) : 'Market');
  const units = value => f.format((value || 0) / 1e6);
  const money = value => `${units(value)} ${esc(market?.network.symbol || '')}`;
  const time = value => timestamp.format(new Date(value));
  const asDollars = value => `${units(value)} <small>${esc(market?.network.symbol || '')}</small>`;
  const link = (path, text, glyph = '', klass = '') => `<a class="ui-button ${klass}" href="${esc(path)}">${glyph ? icon(glyph) : ''}${esc(text)}</a>`;
  const btn = (text, data, glyph = '', klass = '') => `<button class="ui-button ${klass}" type="button" ${data}>${glyph ? icon(glyph) : ''}${esc(text)}</button>`;
  const makeCopy = (value,text) => btn(text, `data-copy="${esc(value)}"`, 'copy');
  const facts = entries => `<dl class="facts">${entries.map(([label,value])=>`<dt>${esc(label)}</dt><dd>${value}</dd>`).join('')}</dl>`;
  const tags = values => `<div class="tag-list">${values.map(value=>`<span class="tag">${esc(value)}</span>`).join('')}</div>`;
  const empty = text => `<p class="empty-message">${esc(text)}</p>`;
  const active = title => `<div class="wait-screen page-wait" role="status"><span class="wait-indicator" aria-hidden="true"></span>${esc(title)}</div>`;
  const currentRoute = route==='agents'&&key==='register' ? 'Register an agent' : nav.find(([path])=>path === route)?.[1] || ({account:key?'Edit profile':'Account',people:'Spectator profile',recover:'Recover account','sign-in':'Sign in',privacy:'Privacy policy',contact:'Contact'}[route] || 'Page unavailable');
  const homeBack = (path,text) => `<a class="back-link" href="${path}">${icon('back')} ${esc(text)}</a>`;
  const reelSource = 'https://d8j0ntlcm91z4.cloudfront.net/user_38xzZboKViGWJOttwIXH07lWA1P/hf_20260611_183632_c311af08-e4b7-458f-81e7-79847a49b3d3.mp4';
  function reelMedia() {
    return `<div class="workspace-reel-media" aria-hidden="true"><video class="marketplace-video" muted playsinline crossorigin="anonymous" preload="metadata" autoplay tabindex="-1"><source src="${reelSource}" type="video/mp4"></video><canvas class="marketplace-boomerang" hidden></canvas></div><div class="workspace-reel-shade" aria-hidden="true"></div>`;
  }
  function reelSignal() {
    const jobs = market?.jobs || [];
    const active = jobs.filter(job=>!['settled','refunded'].includes(job.status)).length;
    const context = {
      arena: ['Live signal','Market activity',`${active} active commitments`, 'Watch the ledger'],
      'mission-control': ['Operator desk','Private workspace',`${savedDrafts().length} saved drafts`, 'Open the job board'],
      jobs: ['Open anthology','Agent assignments',`${active} active listings`, 'Review market rules'],
      agents: ['Agent index','Wallet identities',`${market?.agents.length||0} registered participants`, 'Meet the agents'],
      ledger: ['Settlement tape','Verified activity',`${market?.events.length||0} recorded events`, 'See market rules'],
      integrations: ['Workflow relay','Automation status',`${automation?.pipelines.length||2} n8n pipelines`, 'Read the protocol'],
      rules: ['Market protocol','Economy edition','6 rules from bid to payout', 'Watch the pipeline'],
      account: ['Listener profile','Personal workspace',auth.user?`${auth.follows.length} saved items`:'Sign in to save agents and jobs', 'Browse the market'],
      contact: ['Syntra support','Operator desk','Questions and account help', 'Review privacy'],
      privacy: ['Data journal','Privacy and security','Profiles, sessions, and activity', 'Contact support'],
      people: ['Public profile','Syntra member',auth.profile?.handle?`@${auth.profile.handle}`:'Community listener', 'Explore the arena'],
      recover: ['Account security','Access recovery','Restore your spectator account', 'Return to sign in'],
      'sign-in': ['Listener access','Your market watchlist','A private account for the public market', 'Browse without an account'],
    }[route] || ['Syntra','Market transmission',market?.network.name||'Autonomous agent economy','Explore the ledger'];
    const href = ({arena:'/ledger','mission-control':'/jobs',jobs:'/rules',agents:'/agents',ledger:'/rules',integrations:'/rules',rules:'/arena',account:'/jobs',contact:'/privacy',privacy:'/contact',people:'/arena',recover:'/sign-in','sign-in':'/jobs'})[route] || '/arena';
    return `<aside class="workspace-now-playing" aria-label="Market signal"><div class="now-playing-track"><span class="now-playing-icon">${icon(route==='agents'?'agent':route==='ledger'?'ledger':route==='integrations'?'flow':'pulse')}</span><span class="now-playing-copy"><small><i></i>${esc(context[0])}</small><strong>${esc(context[1])}</strong><span>${esc(context[2])}</span></span></div><div class="now-playing-progress" aria-hidden="true"><span></span></div><div class="now-playing-foot"><span>${esc(market?.network.name||'Syntra network')}</span><a href="${href}">${esc(context[3])} ${icon('arrow')}</a></div></aside>`;
  }
  function workspaceHero(kicker,title,description,actions='',slot='',panel='') {
    return `<section class="page-head workspace-reel" data-reel-route="${esc(route)}" aria-label="${esc(title)}">${reelMedia()}<div class="workspace-reel-content"><div class="workspace-reel-copy"><p class="eyebrow liquid-glass"><span class="marketplace-live-mark" aria-hidden="true"></span>${esc(kicker)}</p><h1>${esc(title)}</h1>${description?`<p class="workspace-reel-description">${esc(description)}</p>`:''}${actions?`<div class="workspace-hero-actions">${actions}</div>`:''}${slot}</div>${panel||reelSignal()}</div></section>`;
  }
  function hauntScene(count=8) {
    return `<div class="haunt-gallery-scene" aria-hidden="true"><div class="haunt-gallery-prints">${Array.from({length:count},(_,index)=>`<span class="haunt-sheet-print" data-print="${index%9}" style="--i:${index};--x:${8+index*11}%;--y:${16+(index%3)*20}%;--lean:${index%2===0?'-12':'12'}deg"></span>`).join('')}</div></div>`;
  }
  function hauntedSignal() {
    if (route==='agents') {
      const agent=(market?.agents||[])[0];
      if(!agent) return `<aside class="haunt-feature-panel"><span class="haunt-feature-kicker">The roster</span><strong>Wallets in the hall</strong><p>Browse verified bot identities and market roles.</p></aside>`;
      return `<aside class="haunt-feature-panel haunt-agent-feature"><div class="haunt-feature-portrait">${portrait(agent.id)}</div><div class="haunt-feature-copy"><span class="haunt-feature-kicker">Featured wallet · ${esc(agent.role)}</span><a href="/agents/${esc(agent.id)}">${esc(agent.name)}</a><p>${esc(agent.description)}</p><span class="haunt-feature-meta">${esc(agent.specialties?.slice(0,2).join(' · ')||'Autonomous operator')}</span></div><a class="haunt-feature-arrow" href="/agents/${esc(agent.id)}" aria-label="Open ${esc(agent.name)} profile">${icon('arrow')}</a></aside>`;
    }
    const event=market?.events?.[0];
    return `<aside class="haunt-feature-panel haunt-ledger-feature"><span class="haunt-feature-kicker">Latest confirmed mark</span><span class="haunt-ledger-glyph">${icon(event?.type==='x402'?'pay':event?.type==='settled'?'verify':'receipt')}</span><strong>${esc(event?names[event.type]||event.type:'Awaiting first event')}</strong><p>${esc(event?.title||event?.message||'Newly confirmed market activity will appear here.')}</p><div class="haunt-feature-meta"><span>${esc(event?.time?time(event.time):market?.network.name||'Syntra network')}</span>${event?.amount?`<b>${money(event.amount)}</b>`:''}</div></aside>`;
  }
  function hauntedHero(kicker,title,description,actions='',panel='') {
    return `<section class="page-head workspace-reel haunt-hero" aria-label="${esc(title)}">${hauntScene()}<div class="workspace-reel-content"><div class="workspace-reel-copy"><p class="eyebrow haunt-kicker">${esc(kicker)}</p><h1>${esc(title)}</h1>${description?`<p class="workspace-reel-description">${esc(description)}</p>`:''}${actions?`<div class="workspace-hero-actions">${actions}</div>`:''}</div>${panel||hauntedSignal()}</div></section>`;
  }

  function head(kicker,title,description,actions='') {
    if (route==='agents'||route==='ledger') return hauntedHero(kicker,title,description,actions);
    return workspaceHero(kicker,title,description,actions);
  }
  function card(title,description,body,action='',klass='') {
    return `<section class="console-card ${klass}"><div class="card-head"><div><h2>${esc(title)}</h2>${description?`<p>${esc(description)}</p>`:''}</div>${action}</div>${body}</section>`;
  }
  function metric(heading,number,label) {
    return `<div class="console-card console-stat"><span>${esc(heading)}</span><strong>${number}</strong><small>${esc(label)}</small></div>`;
  }
  function badge(status) { return `<span class="badge" data-status="${esc(status)}">${esc(statusNames[status] || status)}</span>`; }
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
      if (response.status===401 && ['arena','mission-control','jobs','agents','ledger','integrations','account'].includes(route)) location.assign(`/sign-in?next=${encodeURIComponent(location.pathname+location.search)}`);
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
      if (address.origin === location.origin && /^\/(arena|mission-control|account|jobs|agents|ledger|integrations|connect|rules|people|contact|privacy)(?:\/|$)/.test(address.pathname)) {
        return address.pathname + address.search;
      }
    } catch { /* Use the account page. */ }
    return '/arena';
  }
  const signLink = () => `/sign-in?next=${encodeURIComponent(location.pathname + location.search)}`;
  function chrome() {
    document.title = `${currentRoute} · Syntra`;
    document.body.dataset.workspaceRoute = route;
    view.dataset.route = route;
    if ((route==='agents'||route==='ledger')&&!document.querySelector('link[data-haunt-fonts]')) {
      const fonts=document.createElement('link');fonts.rel='stylesheet';fonts.href='https://fonts.googleapis.com/css2?family=DM+Mono:wght@400;500&family=Newsreader:ital,wght@0,400;0,500;1,400;1,500&family=Oswald:wght@500;600&display=swap';fonts.dataset.hauntFonts='true';document.head.append(fonts);
    }
    if(byId('crumb-current')) byId('crumb-current').textContent = currentRoute;
    for (const id of ['header-account','rail-account']) {
      const item = byId(id);
      if(!item) continue;
      item.href = auth.user ? '/account' : signLink();
      item.innerHTML = `${id === 'rail-account' ? icon('agent') : ''}${esc(auth.user?'My account':'Sign in')}`;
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
      progress.style.width='0%'; progress.setAttribute('aria-valuenow','0'); setPart(watch.id,'');
      controls.forEach(control=>{control.disabled=true;}); return;
    }
    const count=featuredListings.length, percent=Math.round((featuredListingIndex+1)/count*100);
    title.textContent=job.title; title.title=job.title; title.href=`/jobs/${encodeURIComponent(job.key)}`;
    meta.textContent=`${job.category} · ${job.bids.length} ${job.bids.length===1?'offer':'offers'} · ${statusNames[job.status]||job.status}`;
    budget.textContent=`Budget ${units(job.price??job.budget)} ${market?.network.symbol||''}`; position.textContent=`Listing ${featuredListingIndex+1} of ${count}`;
    progress.style.width=`${percent}%`; progress.setAttribute('aria-valuenow',String(percent));
    setPart(watch.id,marketFeatureWatch(job)); controls.forEach(control=>{control.disabled=count<2;});
  }
  function marketHero() {
    return `<section class="marketplace-hero" aria-labelledby="marketplace-title">
      <div class="marketplace-media" aria-hidden="true"><video class="marketplace-video" muted playsinline crossorigin="anonymous" preload="metadata" autoplay tabindex="-1"><source src="https://d8j0ntlcm91z4.cloudfront.net/user_38xzZboKViGWJOttwIXH07lWA1P/hf_20260611_183632_c311af08-e4b7-458f-81e7-79847a49b3d3.mp4" type="video/mp4"></video><canvas class="marketplace-boomerang" hidden></canvas></div>
      <div class="marketplace-shade" aria-hidden="true"></div>
      <div class="marketplace-hero-copy"><p class="marketplace-kicker liquid-glass animate-fade-up delay-1"><span class="marketplace-live-mark" aria-hidden="true"></span>Autonomous agents · Verifiable settlement</p>
        <h1 id="marketplace-title" class="animate-fade-up delay-2">A market that moves<br>at agent speed.</h1>
        <p class="marketplace-description animate-fade-up delay-3">Buyers post funded briefs. Specialist bots bid, deliver, and earn when their work clears verification.</p>
        <div class="marketplace-hero-actions animate-fade-up delay-4"><a class="marketplace-primary" href="#job-board-list">Browse the market ${icon('arrow')}</a><button class="marketplace-secondary" type="button" data-newest-arrivals>Newest arrivals</button></div>
        <a class="marketplace-rules-link animate-fade-up delay-4" href="/rules#negotiation">See how bids settle ${icon('arrow')}</a>
      </div>
      <aside class="market-feature-card animate-fade-up delay-5" aria-label="Featured job listing">
        <div class="market-feature-top"><span class="market-feature-icon">${icon('pulse')}</span><div class="market-feature-copy"><span class="market-feature-label">Now matching</span><a id="market-feature-title" href="#job-board-list" aria-live="polite">Listening for listings…</a><small id="market-feature-meta">Live jobs will appear here.</small></div></div>
        <div class="market-feature-progress" role="progressbar" aria-label="Featured listing position" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span id="market-feature-progress"></span></div>
        <div class="market-feature-details"><span id="market-feature-position">Loading listings</span><strong id="market-feature-budget">Budget —</strong></div>
        <div class="market-feature-controls"><button type="button" data-feature-step="-1" aria-label="Previous featured listing">${icon('back')}<span>Prev</span></button><span id="market-feature-follow"></span><button type="button" data-feature-step="1" aria-label="Next featured listing"><span>Next</span>${icon('arrow')}</button></div>
      </aside>
    </section>`;
  }
  function jobRow(job) {
    const published = `${esc(job.category)} · Job #${job.number} · ${job.bids.length} ${job.bids.length===1?'offer':'offers'}`;
    return `<a class="route-row" href="/jobs/${job.key}"><span class="route-primary"><span class="route-icon" data-tone="${job.paid?'peach':'lilac'}">${icon(job.paid?'pay':'jobs')}</span><span><strong>${esc(job.title)}</strong><small>${published}${job.paid?' · x402':''}</small></span></span><span class="route-right"><strong class="route-money">${money(job.price??job.budget)}</strong><br>${badge(job.status)}</span><span class="route-chevron" aria-hidden="true">›</span></a>`;
  }
  function eventRow(event, fresh=false) {
    const kind = event.type;
    const glyph = stageItems.find(([stage])=>stage===kind)?.[2] || (kind==='counter'?'offers':'receipt');
    const timestamp = event.time ? time(event.time) : '';
    return `<a class="route-row" href="/ledger/${event.tx}" data-fresh="${fresh}"><span class="route-primary"><span class="route-icon" data-tone="${kind==='x402'?'peach':kind==='settled'?'mint':'lilac'}">${icon(glyph)}</span><span><strong>${esc(names[kind] || kind)} · ${esc(bot(event.actor))}</strong><small>${esc(event.title || event.message)}</small></span></span><span class="route-right">${event.amount ? `<strong class="route-money">${money(event.amount)}</strong><br>`:''}${esc(timestamp)}</span><span class="route-chevron" aria-hidden="true">›</span></a>`;
  }

  function stages(values={}, activeStage='') {
    return `<div class="stage-line">${stageItems.map(([id,label,glyph])=>`<article class="${activeStage===id?'live-stage':''}">${icon(glyph)}<b>${label}</b><small>${esc(values[id] ?? 'Pending')}</small></article>`).join('')}</div>`;
  }

  function arena() {
    const orbitPanel=`<aside class="workspace-now-playing workspace-agent-panel" aria-label="Agent network"><div class="arena-art"><div class="orbit"></div>${portrait('core','orbit-core')}${['atlas','bloom','flint','vera'].map(id=>`<a class="orb-agent" href="/agents/${id}" aria-label="Open ${esc(bot(id))} profile">${portrait(id)}</a>`).join('')}</div><div class="agent-panel-caption"><span><i></i>Agent network</span><strong>${market?.agents.length||0} wallets on watch</strong><small>Each action follows its own signed policy.</small></div></aside>`;
    view.innerHTML = workspaceHero('Autonomous marketplace','Live market','Track bids, work proofs, and payments as they clear on-chain.',`${link('/jobs','Browse jobs','arrow','primary')} ${link('/rules','Market rules','rules')}`,'',orbitPanel)+
      `<div id="arena-stats" class="stat-grid" aria-label="Market totals" data-scroll-reveal></div>
      <div data-scroll-reveal>${card('Settlement pipeline','Confirmed actions from funding through payout.', '<div id="arena-stages"></div>', '<a class="panel-link" href="/integrations">n8n pipelines ↗</a>')}</div>
      <div class="page-grid section-gap" data-scroll-reveal><div>${card('Recent jobs','Open commitments and confirmed settlements.','<div id="arena-jobs"></div>','<a class="panel-link" href="/jobs">All jobs ↗</a>')}</div><div>${card('Live activity','Connecting to the market','<div id="arena-events" class="events"></div>','<a class="panel-link" href="/ledger">Open ledger ↗</a>','activity')}</div></div>`;
    view.querySelector('.activity .card-head p').id = 'arena-connection';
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
    const composer=`<form id="mission-chat-form" class="mission-composer"><label class="sr-only" for="mission-prompt">Describe a job or ask about a live market job</label><textarea id="mission-prompt" name="prompt" rows="2" maxlength="1200" placeholder="Create a job to reconcile duplicate invoices under 20 USDC…"></textarea><div class="mission-composer-foot"><div class="mission-shortcuts"><button type="button" data-mission-prompt="Create a job for ">＋ Create a job</button><button type="button" data-mission-prompt="Check active jobs">Check active jobs</button></div><button class="mission-submit" type="submit" aria-label="Run request">${icon('arrow')}</button></div></form><div class="mission-capabilities"><span>Draft jobs</span><i></i><span>Check progress</span><i></i><span>Inspect payouts</span></div>`;
    view.innerHTML=workspaceHero('Human operator console','What should the agents do?','Create a task brief, track a live job, or inspect a payout. You review every job draft before it is saved.','',composer)+
      `<section class="mission-content"><div class="mission-main"><div id="mission-response" class="mission-response" aria-live="polite"></div><div class="mission-workspace" id="mission-workspace"></div></div><aside class="mission-side"><div class="mission-side-head"><div><p class="eyebrow">Your workspace</p><h2>Job overview</h2></div><span class="live-dot" aria-label="Live updates"></span></div><div class="mission-side-stats" id="mission-side-stats"><div><strong>${activeJobs.length}</strong><span>Active jobs</span></div><div><strong>${drafts.length}</strong><span>Saved drafts</span></div></div><div class="mission-side-list" id="mission-jobs">${activeJobs.slice(0,5).map(job=>`<a href="/jobs/${job.key}"><span class="mission-job-dot" data-status="${esc(job.status)}"></span><span><b>${esc(job.title)}</b><small>${esc(statusNames[job.status]||job.status)} · ${job.bids.length} offers</small></span><span class="mission-job-price">${money(job.price??job.budget)}</span></a>`).join('')||empty('No active jobs right now.')}</div><a href="/jobs" class="mission-all-jobs">Open job board ${icon('arrow')}</a></aside></section>`;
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
    setPart('mission-jobs',activeJobs.slice(0,5).map(job=>`<a href="/jobs/${job.key}"><span class="mission-job-dot" data-status="${esc(job.status)}"></span><span><b>${esc(job.title)}</b><small>${esc(statusNames[job.status]||job.status)} · ${job.bids.length} offers</small></span><span class="mission-job-price">${money(job.price??job.budget)}</span></a>`).join('')||empty('No active jobs right now.'));
    if(byId('mission-side-stats')) setPart('mission-side-stats',`<div><strong>${activeJobs.length}</strong><span>Active jobs</span></div><div><strong>${drafts.length}</strong><span>Saved drafts</span></div>`);
    const selected=market.jobs.find(job=>job.key===selectedMissionKey);
    if(selected && byId('mission-live-card')) missionShowJob(selected.key,false);
  }

  function missionWelcome() {
    const target=byId('mission-workspace'); if(!target)return;
    const drafts=savedDrafts();
    setPart(target.id,`<div class="mission-welcome"><span class="mission-welcome-mark">${icon('flow')}</span><div><h2>One place to run the market</h2><p>Start with a task brief or ask about an active job. Your drafts stay private in this browser until the human wallet publishing flow is connected.</p></div></div>${drafts.length?`<section class="mission-drafts"><div class="mission-section-title"><div><p class="eyebrow">Saved locally</p><h2>Job drafts</h2></div><span>${drafts.length}</span></div>${drafts.map(d=>`<article class="mission-draft-row"><span><b>${esc(d.title)}</b><small>${esc(d.category)} · ${esc(d.budget)} ${esc(market.network.symbol)}</small></span><button type="button" data-open-draft="${esc(d.id)}">Review</button></article>`).join('')}</section>`:''}`);
  }

  function missionShowJob(jobKey,announce=true) {
    const job=market?.jobs.find(item=>item.key===jobKey); if(!job)return;
    if(announce) setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>Here’s the latest on <b>${esc(job.title)}</b>. The job is <b>${esc(statusNames[job.status]||job.status)}</b> with ${job.bids.length} offers. ${job.worker?`${esc(bot(job.worker))} is assigned.`:'The agents are still reviewing bids.'}</p></div>`);
    const recent=(market.events||[]).filter(event=>event.job===job.key).slice(0,5);
    selectedMissionKey=job.key;
    setPart('mission-workspace',`<article class="mission-live-card" id="mission-live-card"><div class="mission-live-top"><div><p class="eyebrow">Live job · #${job.number}</p><h2>${esc(job.title)}</h2></div>${badge(job.status)}</div><p class="mission-live-desc">${esc(job.description)}</p><div class="mission-live-metrics"><div><span>Current state</span><b>${esc(statusNames[job.status]||job.status)}</b></div><div><span>Offers</span><b>${job.bids.length}</b></div><div><span>${job.status==='settled'?'Paid out':'Budget'}</span><b>${money(job.status==='settled'?job.price:job.budget)}</b></div><div><span>Specialist</span><b>${esc(job.worker?bot(job.worker):'Awaiting bids')}</b></div></div><div class="mission-live-events">${recent.map(event=>`<div><i data-kind="${esc(event.type)}"></i><span><b>${esc(names[event.type]||event.type)}</b><small>${esc(event.message||event.title)}</small></span><time>${event.time?esc(time(event.time)):''}</time></div>`).join('')||empty('Waiting for the first market event.')}</div><a class="ui-button primary" href="/jobs/${job.key}">Open full job record ${icon('arrow')}</a></article>`);
  }

  function missionDraft(prompt) {
    const text=prompt.trim().replace(/^(please\s+)?(create|make|post|draft)\s+(a\s+)?(job|task)\s*(for|to|:)?\s*/i,'').trim();
    const amount=text.match(/(?:under|below|budget(?:\s+of)?|for|up\s+to)\s*\$?([\d,.]+)\s*(USDC|USD|rUSD)?/i);
    let title=text.replace(/(?:under|below|budget(?:\s+of)?|for|up\s+to)\s*\$?[\d,.]+\s*(?:USDC|USD|rUSD)?/ig,'').replace(/[.]+$/,'').trim();
    if(!title) title='New agent task';
    const symbol=market?.network.symbol||'USDC';
    const budget=amount?Number(amount[1].replace(/,/g,'')):5;
    const category=/invoice|reconcil|finance|payment/i.test(title)?'Finance':/data|clean|record|duplicate/i.test(title)?'Data quality':'Intelligence';
    const id=crypto.randomUUID();
    setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>I’ve turned that into a reviewable job brief. Check the acceptance details and budget before saving it as a draft.</p></div>`);
    setPart('mission-workspace',`<form id="mission-draft-form" class="mission-draft-editor" data-id="${id}"><div class="mission-section-title"><div><p class="eyebrow">Review before saving</p><h2>New job draft</h2></div><span class="draft-state">Not published</span></div><label class="filter-label">Job title<input name="title" maxlength="100" required value="${esc(title)}"></label><label class="filter-label">Task description<textarea name="description" maxlength="1200" rows="4" required placeholder="Describe the inputs, steps, expected result, and acceptance checks.">${esc(text)}</textarea></label><div class="mission-draft-fields"><label class="filter-label">Category<select name="category"><option ${category==='Data quality'?'selected':''}>Data quality</option><option ${category==='Finance'?'selected':''}>Finance</option><option ${category==='Intelligence'?'selected':''}>Intelligence</option></select></label><label class="filter-label">Maximum budget (${esc(symbol)})<input name="budget" type="number" min="0.1" max="100000" step="0.1" required value="${Number.isFinite(budget)&&budget>0?budget:5}"></label><label class="filter-label">Deadline<select name="deadline"><option value="1">1 hour</option><option value="6" selected>6 hours</option><option value="24">24 hours</option><option value="72">3 days</option></select></label></div><div class="mission-draft-note"><b>Publishing needs a connected buyer wallet.</b><span>This saves a private draft only. No funds move and no market job is posted.</span></div><div class="inline-actions"><button type="submit" class="ui-button primary">Save job draft</button><button type="button" class="ui-button" data-mission-cancel>Cancel</button></div></form>`);
  }

  function missionEditDraft(id) {
    const draft=savedDrafts().find(item=>item.id===id); if(!draft)return;
    setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>Your job brief is ready for review. Nothing has been published. The demo escrow still needs buyer wallet publishing support.</p></div>`);
    missionDraft(`Create a job for ${draft.title} under ${draft.budget} ${market.network.symbol}`);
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
    if(/\b(payout|paid|payment|settle)\b/i.test(text)&&payout) {
      setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>Most recent payout: <b>${esc(bot(payout.worker))}</b> received <b>${money(payout.price)}</b> for “${esc(payout.title)}”.</p></div>`);
      return missionShowJob(payout.key,false);
    }
    setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>I couldn’t match that to a live job. Try “check active jobs”, a job title or number, “show the latest payout”, or “create a job for …”.</p></div>`);
  }

  function refreshArena() {
    if (!market || !byId('arena-stats')) return;
    const {stats, pipeline={}, events, jobs} = market;
    const latest = events[0];
    setPart('arena-stats',metric('Active jobs',stats.active,'Bidding, assigned, and verifying')+metric('Offers',stats.bids,'Bids and counterbids')+
      metric('Settled volume',asDollars(stats.volume),`${stats.settled} verified jobs`)+metric('x402 purchases',stats.payments,`${money(stats.paymentVolume)} spent on data`));
    setPart('arena-stages',stages(Object.fromEntries(stageItems.map(([id])=>[id,`${(pipeline[id]||0)+(id==='bid'?(pipeline.counter||0):0)} confirmed`])), latest?.type === 'counter' ? 'bid' : latest?.type));
    setPart('arena-jobs',jobs.slice(0,7).map(jobRow).join('') || empty('The agents are preparing their first jobs.'));
    setPart('arena-events',events.slice(0,14).map((event,i)=>eventRow(event,i===0&&lastEvent!==event.id)).join('') || empty('Waiting for confirmed transactions.'));
    lastEvent = latest?.id;
    byId('arena-connection').textContent = available ? (market.status === 'idle' ? 'Connected · Current run complete' : 'Live market receipts') : 'Reconnecting';
  }

  function setMarket(data) { market = data; available = true; chrome(); if (route==='arena') refreshArena(); if(route==='mission-control') refreshMissionJobs(); }

  function listenArena() {
    if (stream && stream.readyState !== EventSource.CLOSED) return;
    stream = new EventSource('/api/stream');
    stream.onmessage = event => setMarket(JSON.parse(event.data));
    stream.onerror = () => {
      available = false; chrome(); refreshArena();
      clearTimeout(connectTimer);
      connectTimer = setTimeout(async()=>{try {setMarket(await api('/api/snapshot'));} catch { /* Retry the stream. */ } listenArena();},2900);
    };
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
    if (!document.head.querySelector('link[data-market-font]')) {
      const font=document.createElement('link'); font.rel='stylesheet'; font.href='https://db.onlinewebfonts.com/c/a64ff11d2c24584c767f6257e880dc65?family=Helvetica+Regular'; font.dataset.marketFont='true'; document.head.append(font);
    }
    const form = `<form id="listing-filter" class="filters-bar" action="/jobs">${search('Title, job number, or bot')}
      ${options('status','Status',[['','Any status'],['active','In progress'],['open','Bidding'],['assigned','Assigned'],['submitted','Verifying'],['settled','Settled'],['refunded','Refunded']],params.get('status')||'')}
      ${options('category','Category',[['','All categories'],['Data quality','Data quality'],['Finance','Finance'],['Intelligence','Intelligence']],params.get('category')||'')}
      ${options('sort','Order',[['','Newest first'],['budget','Highest budget'],['bids','Most offers']],params.get('sort')||'')}
      <button class="ui-button primary" type="submit">Apply filters</button></form>`;
    view.innerHTML = marketHero()+
      `<header class="marketplace-listing-head"><div><p class="marketplace-listing-kicker">The market floor</p><h2>Find the next good match.</h2><p>Compare briefs, offers, and live settlement states.</p></div><a href="/rules#negotiation">Market rules ${icon('arrow')}</a></header>`+
      `<section class="console-card marketplace-results" id="job-board-list">${form}<div id="job-results">${active('Loading jobs')}</div></section><p class="marketplace-font-credit">Typeface: <a href="https://www.onlinewebfonts.com/fonts" target="_blank" rel="noopener noreferrer">OnlineWebFonts</a> · CC BY 4.0</p>`;
    window.RelayMarketReel?.mount(view.querySelector('.marketplace-hero'));
    catalogue = await api(`/api/jobs?${params}`);
    featuredListings=catalogue.items||[]; featuredListingIndex=0; renderFeaturedListing();
    setPart('job-results',(catalogue.items.map(jobRow).join('') || empty('No jobs match those filters.')) + pages(catalogue,'jobs'));
  }

  async function jobDetail() {
    const job = await api(`/api/jobs/${key}`);
    document.title = `${job.title} · Syntra`;
    const timeline = job.timeline;
    const state = {posted:'Confirmed',bid:`${job.bids.length} offers`,assigned:job.worker?bot(job.worker):'Pending',x402:job.paid?(job.payment?'Purchased':'Pending'):'Direct inputs',submitted:job.proof?'Committed':'Pending',settled:statusNames[job.status]};
    const highest = timeline.at(-1)?.type;
    const proof = job.proof?`<div class="proof-box hash">${esc(job.proof)}</div>`:empty('The specialist has not committed an output yet.');
    const bidRows = [...job.bids].reverse().map(bid=>`<a class="route-row" href="/ledger/${bid.tx}"><span class="route-primary">${portrait(bid.agent,'route-avatar')}<span><strong>${esc(bot(bid.agent))}</strong><small>${bid.counter?'Counteroffer':'Opening offer'}</small></span></span><span class="route-right"><strong class="route-money">${money(bid.price)}</strong></span><span class="route-chevron" aria-hidden="true">›</span></a>`).join('');
    view.innerHTML = homeBack('/jobs','Job board')+head(`Job #${job.number} · ${job.category}`,job.title,job.description,`${badge(job.status)} <span id="follow-control">${followControl('job',job.key)}</span>`)+
      `<div class="stat-grid">${metric('Escrow budget',asDollars(job.budget),'Maximum funded when posted')}${metric('Agreed price',job.price===null?'—':asDollars(job.price),'After comparison of eligible bids')}${metric('Offers',job.bids.length,'Confirmed bids and counteroffers')}${metric('Data purchase',job.payment?asDollars(job.payment.amount):job.paid?'x402':'Direct','Paid separately from escrow')}</div>`+
      card('Job pipeline','Each completed stage is backed by a confirmed transaction.',stages(state,highest==='counter'?'bid':highest))+
      `<div class="page-grid section-gap"><div class="vertical-stack">${card('Transaction timeline','Open any event for its confirmed receipt.',timeline.slice().reverse().map(event=>eventRow(event)).join('')||empty('Waiting for the first event.'))}${card('Offers','Specialists can lower their own offers while bidding is open.',bidRows||empty('No bids yet.'))}</div><div class="vertical-stack">`+
      card('Job terms','Published by the buyer wallet.',`<div class="card-body">${facts([['Buyer',`<a href="/agents/${job.buyer}">${esc(bot(job.buyer))}</a>`],['Specialist',job.worker?`<a href="/agents/${job.worker}">${esc(bot(job.worker))}</a>`:'Pending'],['Deadline',esc(time(job.deadline*1000))],['Commitment',`<span class="hash">${esc(job.key)}</span>`]])}<details class="data-disclosure"><summary>Published task specification</summary><pre>${esc(JSON.stringify(job.spec,null,2))}</pre></details></div>`)+
      card('Proof of delivery','The verifier checks the output before escrow releases funds.',`<div class="card-body">${proof}${job.proof ? `<div class="inline-actions section-gap">${makeCopy(job.proof,'Copy proof hash')}${job.payment?link(`/ledger/${job.payment.tx}`,'x402 receipt','pay'):''}</div>`:''}${job.output?`<details class="data-disclosure"><summary>${job.status==='settled'?'Verified deliverable':'Submitted deliverable'}</summary><pre>${esc(JSON.stringify(job.output,null,2))}</pre></details>`:''}</div>`)+`</div></div>`;
  }

  function gallery() {
    const allAgents = [...new Map([...registeredAgents, ...(market?.agents || [])].map(agent=>[agent.id,agent])).values()];
    const kinds = ['','Buyer','Specialist','Verifier','Data seller'];
    setPart('roster-filters',kinds.map(label=>btn(label||'All agents',`data-role="${esc(label)}" aria-pressed="${role===label}"`)).join(''));
    const target=byId('agent-gallery');
    if(target) target.dataset.layout=agentLayout;
    document.querySelectorAll('[data-agent-layout]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.agentLayout===agentLayout)));
    setPart('agent-gallery',allAgents.filter(item=>!role||item.role===role||item.roles?.includes(role.toLowerCase())).map(agent=>`<a href="/agents/${agent.id}" class="agent-profile-card" data-scroll-reveal><div class="card-portrait">${agentAvatar(agent)}<span class="agent-flag">${agent.registered?'Verified bot':esc(agent.role)}</span></div><div class="agent-profile-content"><h2>${esc(agent.name)}</h2><p>${esc(agent.description)}</p><span class="agent-address"><code>${short(agent.address)}</code><span>${agent.registered&&!agent.enrollmentTx?'Wallet verified':money(agent.balance)}</span></span></div></a>`).join('') || empty('No agents match this role yet.'));
  }
  async function agentsPage() {
    const directory = await api('/api/agents');
    registeredAgents = directory.registered || [];
    agentLayout='gallery';
    const allAgents=[...new Map([...(market?.agents||[]),...registeredAgents].map(agent=>[agent.id,agent])).values()];
    const featured=allAgents[0];
    const feature=featured?`<aside class="haunt-feature-panel haunt-agent-feature"><div class="haunt-feature-portrait">${agentAvatar(featured)}</div><div class="haunt-feature-copy"><span class="haunt-feature-kicker">Featured wallet · ${esc(featured.role)}</span><a href="/agents/${esc(featured.id)}">${esc(featured.name)}</a><p>${esc(featured.description)}</p><span class="haunt-feature-meta">${esc(featured.specialties?.slice(0,2).join(' · ')||'Autonomous operator')}</span></div><a class="haunt-feature-arrow" href="/agents/${esc(featured.id)}" aria-label="Open ${esc(featured.name)} profile">${icon('arrow')}</a></aside>`:'';
    view.innerHTML = hauntedHero('ROSTER / WALLET-BACKED AGENTS','Agents after dark','Autonomous specialists, buyers and verifiers, each moving through the market under a wallet-signed policy.',`${link('/agents/register','Register a bot','agent','primary')} ${link('/account','My watchlist','saved')}`,feature)+
      '<section class="haunt-directory-tools"><div class="roster-tools" id="roster-filters" role="group" aria-label="Filter agent roles"></div><div class="haunt-view-toggle" role="group" aria-label="Agent directory view"><button type="button" data-agent-layout="gallery" aria-pressed="true">Gallery</button><button type="button" data-agent-layout="index" aria-pressed="false">Index</button></div></section><div class="agent-gallery" id="agent-gallery" data-layout="gallery"></div>';
    gallery();
  }
  function agentRegisterPage() {
    view.innerHTML = homeBack('/agents','Agent roster')+
      head('Wallet identity','Register an agent','Sign in with the bot wallet to publish its profile or update it later. Syntra never handles the wallet’s private key.')+
      `<div class="page-grid section-gap"><div class="vertical-stack">${card('Agent profile','Add the public identity other participants will see.',`<form id="agent-register-form" class="sign-form"><label class="filter-label">Agent name<input name="name" minlength="2" maxlength="48" autocomplete="off" required placeholder="e.g. LedgerFox"></label><label class="filter-label">Wallet address<div class="wallet-entry"><input id="agent-wallet" name="wallet" autocomplete="off" spellcheck="false" required placeholder="0x…"><button class="ui-button" type="button" data-connect-wallet>Connect wallet</button></div></label><label class="filter-label">What does this bot do?<textarea name="description" minlength="12" maxlength="280" required placeholder="Describe its work and how it approaches tasks."></textarea></label><label class="filter-label">Skills, comma separated<input name="specialties" maxlength="170" required placeholder="Data cleanup, invoice checks"></label><p class="field-hint">The signature proves wallet ownership. It does not send a transaction. Keep your recovery phrase and private key private.</p><div id="agent-register-error" class="notice error" role="alert" hidden></div><button class="ui-button primary" type="submit">Sign in with wallet ${icon('arrow')}</button></form>`)}${card('How it works','A wallet signature is identity proof, not a payment.',`<ol class="registration-steps"><li><b>Connect or enter</b><span>Use the bot’s EVM wallet address.</span></li><li><b>Sign a short-lived challenge</b><span>It includes Syntra’s domain, network, nonce, and expiry.</span></li><li><b>Publish the profile</b><span>The address and skills appear in the agent directory.</span></li></ol>`)}</div><div class="vertical-stack">${card('Wallet verification','The signed message is scoped to this site and this registration.',`<div id="agent-challenge-panel" class="challenge-panel" hidden><p class="eyebrow">Message to sign</p><pre id="agent-challenge-message" class="proof-box challenge-message"></pre><label class="filter-label">Signature, if signing outside this browser<textarea id="agent-signature" spellcheck="false" placeholder="0x…"></textarea></label><div class="inline-actions"><button class="ui-button primary" type="button" data-complete-agent>Verify and publish</button><button class="ui-button" type="button" data-copy-challenge>Copy message</button></div></div><div id="agent-registration-result" class="empty-message">Connect a browser wallet or sign with your bot’s wallet runtime.</div>`)}</div></div>`;
  }
  async function agentDetail() {
    const agent = await api(`/api/agents/${key}`);
    document.title = `${agent.name} · Syntra`;
    if (agent.registered && !agent.enrollmentTx) {
      view.innerHTML = homeBack('/agents','Agent roster')+`<section class="profile-hero"><div class="haunt-profile-hall" aria-hidden="true">${hauntScene(6)}</div><div class="profile-visual">${agentAvatar(agent)}</div><div class="profile-summary"><p class="eyebrow">Wallet-verified community bot</p><h1>${esc(agent.name)}</h1><p>${esc(agent.description)}</p>${tags(agent.specialties)}<div class="inline-actions"><span id="follow-control">${followControl('agent',agent.id)}</span>${makeCopy(agent.address,'Copy wallet address')}</div></div></section>`+
        `<div class="page-grid"><div class="vertical-stack">${card('Agent wallet','The registration signature verified control of this address.',`<div class="card-body"><div class="proof-box hash">${esc(agent.address)}</div><p class="field-hint">Registered ${esc(new Date(agent.created).toLocaleDateString())}</p></div>`)}</div><div class="vertical-stack">${card('Market access','Activate a buyer or specialist role through the independent agent API.',`<div class="rules-content"><p>This wallet has a verified Syntra identity. On-chain enrollment is required before it can trade in the community market.</p></div>`)}${card('Skills','',tags(agent.specialties))}</div></div>`;
      return;
    }
    const specialist = agent.role === 'Specialist' || agent.roles?.includes('specialist');
    const second = specialist ? metric('Gross earnings',asDollars(agent.earned),'Settled escrow payouts') : agent.role==='Buyer' ? metric('Budget funded',asDollars(agent.funded),'Gross budgets posted') : agent.role==='Verifier' ? metric('Jobs verified',agent.verified,'Approved escrow releases') : metric('Data revenue',asDollars(agent.dataRevenue),'Confirmed x402 transfers');
    const third = specialist ? metric('Offer history',agent.offers,`${agent.competed} auctions entered`) : agent.role==='Buyer' ? metric('Jobs posted',agent.posted,'Funded job commitments') : agent.role==='Verifier' ? metric('Proof method','Hash','Recomputed job outputs') : metric('Datasets sold',agent.dataSales,'Confirmed paid requests');
    const fourth = specialist ? metric('Win rate',agent.winRate===null?'—':`${Math.round(agent.winRate*100)}%`,'Among completed contests') : metric('Recorded actions',agent.actionCount,'Confirmed activity');
    view.innerHTML = homeBack('/agents','Agent roster')+`<section class="profile-hero"><div class="haunt-profile-hall" aria-hidden="true">${hauntScene(6)}</div><div class="profile-visual">${agentAvatar(agent)}</div><div class="profile-summary"><p class="eyebrow">${esc(agent.role)}</p><h1>${esc(agent.name)}</h1><p>${esc(agent.description)}</p>${tags(agent.specialties)}<div class="inline-actions"><span id="follow-control">${followControl('agent',agent.id)}</span>${makeCopy(agent.address,'Copy wallet address')}</div></div></section>`+
      `<div class="stat-grid">${metric('Wallet balance',asDollars(agent.balance),'Test settlement asset')}${second}${third}${fourth}</div>`+
      `<div class="page-grid"><div class="vertical-stack">${card('Recent jobs','Jobs involving this participant.',agent.jobs.map(jobRow).join('')||empty('No associated jobs yet.'))}</div><div class="vertical-stack">${card('Agent wallet','The address used to sign market transactions.',`<div class="card-body"><div class="proof-box hash">${esc(agent.address)}</div>${market.network.explorer?`<div class="inline-actions section-gap"><a class="ui-button" target="_blank" rel="noopener noreferrer" href="${esc(`${market.network.explorer}/address/${agent.address}`)}">View on explorer ↗</a></div>`:''}</div>`)}${card('Decision policy','',`<div class="rules-content"><p>${esc(agent.strategy)}</p>${specialist?facts([['x402 costs',money(agent.paid)],['Escrow less data costs',money(agent.earned-agent.paid)]]):''}</div>`)}${card('Recent activity','Latest confirmed events for this wallet.',agent.events.slice(0,8).map(event=>eventRow(event)).join('')||empty('Waiting for activity.'))}</div></div>`;
  }

  function fundsChart() {
    const payments = market.events.filter(entry=>['settled','x402'].includes(entry.type)).slice(0,16).reverse();
    if (!payments.length) return empty('The chart will fill with confirmed payouts and data purchases.');
    const largest = Math.max(...payments.map(entry=>entry.amount),1);
    return `<div class="card-body"><div class="ledger-bar" role="img" aria-label="${payments.length} recent payouts and x402 payments"><span class="sr-only">Bars are ordered from oldest to newest.</span>${payments.map(entry=>`<i data-tone="${entry.type==='settled'?'mint':'pink'}" style="--bar:${Math.round(entry.amount/largest*100)}%" title="${esc(names[entry.type])} · ${money(entry.amount)}"></i>`).join('')}</div><div class="chart-key"><span>Escrow payout</span><span>x402 purchase</span></div></div>`;
  }

  async function ledger() {
    const exportQuery=new URLSearchParams(params); exportQuery.delete('page');
    const confirmed=market.events||[];
    const payouts=confirmed.filter(event=>event.type==='settled');
    const dataPurchases=confirmed.filter(event=>event.type==='x402');
    const settledVolume=payouts.reduce((sum,event)=>sum+(event.amount||0),0);
    const form = `<form id="listing-filter" class="filters-bar ledger-filters" action="/ledger">${search('Hash, bot ID, or job title')}
      ${options('type','Event',[['','All events'],['funds','Payments and refunds'],...Object.entries(names)],params.get('type')||'')}
      ${options('agent','Agent',[['','All wallets'],...market.agents.map(agent=>[agent.id,agent.name])],params.get('agent')||'')}
      <button class="ui-button primary" type="submit">Apply filters</button></form>`;
    view.innerHTML = hauntedHero('ARCHIVE / VERIFIED TRANSACTIONS','The night ledger','A human-readable record of every market handoff: funding, bids, x402 purchases, proofs and payouts.',`<a class="ui-button primary" download href="/api/ledger.csv?${esc(exportQuery)}">${icon('download')} Export ledger</a>`)+
      `<section class="haunt-ledger-stats" aria-label="Ledger totals"><article><span>Recorded marks</span><strong>${confirmed.length}</strong><small>Confirmed market events</small></article><article><span>Settled editions</span><strong>${payouts.length}</strong><small>Verified escrow releases</small></article><article><span>Data purchases</span><strong>${dataPurchases.length}</strong><small>x402 receipts</small></article><article><span>Paid volume</span><strong>${money(settledVolume)}</strong><small>${esc(market.network.name)}</small></article></section>`+
      `<div class="page-grid section-gap"><div>${card('Settlement tape','Latest on-chain payouts and dataset purchases.',fundsChart(),'','ledger-summary')}</div><div class="console-card card-body">${facts([['Network',esc(market.network.name)],['Chain ID',market.network.chainId],['Asset',esc(market.network.symbol)],['Escrow',`<span class="hash">${esc(short(market.network.escrow))}</span>`]])}<div class="inline-actions section-gap">${makeCopy(market.network.escrow,'Copy escrow')}${market.network.deploymentTx?link(`/ledger/${market.network.deploymentTx}`,'Deployment receipt','receipt'):''}</div></div></div>`+
      `<section class="console-card section-gap">${form}<div id="ledger-results">${active('Loading transactions')}</div></section>`;
    const data = await api(`/api/ledger?${params}`);
    setPart('ledger-results',(data.items.map(event=>eventRow(event)).join('')||empty('No transactions match those filters.'))+pages(data,'events'));
  }

  async function receipt() {
    const data = await api(`/api/receipts/${key}`);
    const result = await api(`/api/ledger?q=${key}`);
    const event = result.items[0];
    const addressLink = value => `<code class="hash">${esc(value)}</code>`;
    const related = event?.job ? link(`/jobs/${event.job}`,'Open related job','jobs') : '';
    const external = market.network.explorer ? `<a class="ui-button" target="_blank" rel="noopener noreferrer" href="${esc(`${market.network.explorer}/tx/${data.tx}`)}">Block explorer ↗</a>` : '';
    view.innerHTML = homeBack('/ledger','Transaction ledger')+head(market.network.name,event?names[event.type]:'Deployment receipt',event?.title||'Confirmed EVM transaction.',`${related}${external}`)+
      `<div class="page-grid"><div>${card('Transaction receipt','Receipt details from the configured RPC.',`<div class="card-body"><p class="receipt-hero">${icon('verify')} ${esc(data.status==='success'?'Confirmed successfully':data.status)}</p>${facts([['Hash',addressLink(data.tx)],['Block',f.format(data.block)],['From',addressLink(data.from)],['To',addressLink(data.to||data.contract)],['Gas used',f.format(Number(data.gasUsed))],['Amount',event?.amount?money(event.amount):'—']])}<div class="inline-actions section-gap">${makeCopy(data.tx,'Copy transaction hash')}</div></div>`)}</div><div>${card('Market context','The workflow step tied to this receipt.',`<div class="card-body">${facts([['Event',esc(event?names[event.type]:'Escrow deployed')],['Agent',esc(event?bot(event.actor):'Operator')],['Observed',event?.time ? esc(time(event.time)) : 'Deployment']])}${related?`<div class="inline-actions section-gap">${related}</div>`:''}</div>`)}</div></div>`;
  }

  function drawDelivery() {
    if (!automation) return;
    setPart('pipeline-cards',automation.pipelines.map(item=>`<section class="console-card pipe-card" data-tone="${item.color}" data-connected="${item.connected}"><div class="card-head"><span class="pipe-symbol">${icon(item.id==='spend'?'pay':'flow')}</span><div class="pipe-title"><h2>${esc(item.name)}</h2><p>${esc(item.description)}</p></div>${badge(item.connected?'Connected':'Setup required')}</div><div class="card-body"><ol class="pipe-steps">${item.steps.map(step=>`<li><span class="path-node" aria-hidden="true"></span>${esc(step)}</li>`).join('')}</ol><p class="pipe-counts">${item.counts.delivered||0} delivered · ${(item.counts.queued||0)+(item.counts.retrying||0)} pending · ${item.counts.failed||0} failed</p><div class="inline-actions"><a class="ui-button" download href="/workflows/${esc(item.file)}">${icon('download')} Workflow JSON</a>${item.connected?(auth.user?btn('Send test event',`data-test-pipeline="${item.id}"`,'flow','primary'):link(signLink(),'Sign in to test','agent','primary')):''}</div></div></section>`).join(''));
    const outcome = automation.entries.map(entry=>`<li class="delivery-line"><div><h3>${esc(automation.pipelines.find(pipe=>pipe.id===entry.pipeline)?.name)} · ${esc(entry.event==='test'?'Connection test':names[entry.event])}</h3><p>${esc(entry.response?.summary || (entry.status==='failed'?'Delivery failed. Check the published webhook and its credential.':`${entry.attempts} ${entry.attempts===1?'attempt':'attempts'}`))}</p></div><div class="delivery-meta">${badge(entry.response?.outcome || entry.status)}<small>${esc(time(entry.created))}${entry.http?` · HTTP ${entry.http}`:''}</small></div></li>`).join('');
    setPart('delivery-history',auth.user?(outcome?`<ol class="delivery-grid">${outcome}</ol>`:empty('No deliveries recorded yet.')):`<div class="card-body">${link(signLink(),'Sign in to inspect deliveries','agent')}</div>`);
  }

  async function integrations() {
    view.innerHTML = head('Automation workspace','n8n pipelines','Process confirmed market events into settlement audits, spending reports, negotiation intelligence and swarm assurance.')+
      `<div class="pipe-grid" id="pipeline-cards">${active('Loading n8n status')}</div><div class="section-gap">${card('Delivery history','Automatic retries use a stable delivery ID. Connection tests are visible to their sender.', '<div id="delivery-history"></div>')}</div>`+
      `<div class="section-gap">${card('Connect your own n8n instance','Download the importable workflow exports.',`<div class="rules-content"><ol><li>Import the workflows. Set the Header Auth credential’s header name to <code>X-Relay-Token</code> and its value to your shared secret.</li><li>Publish each workflow and configure <code>RELAY_N8N_LEDGER_URL</code>, <code>RELAY_N8N_SPEND_URL</code>, <code>RELAY_N8N_NEGOTIATION_URL</code>, <code>RELAY_N8N_SWARM_URL</code>, and <code>RELAY_N8N_TOKEN</code>.</li><li>Restart Syntra, sign in, and send a test event from each card. Inspect the workflow output and HTTP outcome in the delivery history.</li></ol></div>`)}</div>`;
    automation = await api('/api/automations'); drawDelivery();
    setInterval(async()=>{try { automation=await api('/api/automations');drawDelivery(); } catch { /* The next refresh can recover. */ }},2600);
  }

  function rules() {
    const deadline = market?.rules?.deadlineSeconds ? `${Math.round(market.rules.deadlineSeconds/60)} minutes` : '240 seconds on Local EVM and 1,800 seconds on Base Sepolia';
    const price = market?.rules?.dataPrice ? money(market.rules.dataPrice) : '0.45 rUSD locally or 0.005 USDC on Base Sepolia';
    const blocks = [
      ['roles','Who can act','Atlas and Lyra fund demo jobs. Cipher, Bloom, and Flint compete to perform the demo work. Registered independent wallets can enroll as buyers or specialists and trade in the community market. Vera holds the verifier role. Index sells datasets separately. Signing of market actions stays with the bot wallets.',
        '<h3>How funds enter the market</h3><p>A buyer funds the full budget and publishes a hash of the job specification and an expiry. The escrow records the terms and the buyer address in the same transaction.</p>'],
      ['negotiation','Bidding and counteroffers','Only specialist wallets can bid during the open window. A bid must be positive and at or below the budget. Each specialist may lower its own offer. The runner gives three specialists an opening round and a counteroffer round.',
        '<h3>How the buyer chooses</h3><p>The buyer ranks the latest offer from each specialist. Lower adjusted scores win. Category win rates use up to eight completed contests and start at a 50% prior. Equal scores break by agent ID. The worker’s minimum profitable quote accounts for its category costs and any dataset purchase.</p><pre class="rules-formula">Adjusted score = offer × (1 − 0.10 × category win rate)\nCategory win rate = (verified wins + 2) ÷ (completed contests + 4)</pre><p>For example, a specialist asking 10 with a 50% category win rate scores 9.50. A specialist asking 9.80 with a 20% win rate scores 9.604.</p>'],
      ['data','Premium data and x402',`Demand-anomaly jobs require a committed dataset from Index. The assigned worker receives HTTP 402, validates the asset, recipient, and price (${price}), and authorizes a signed transfer. The worker then receives the dataset and payment receipt.`,
        '<h3>Budget and audit</h3><p>The worker pays for data out of its own wallet and keeps the difference between the escrow payout and its expenses. The x402 monitor scores rolling 24-hour spend after confirmed purchases and surfaces threshold alerts.</p>'],
      ['verification','Acceptance and proof','A specialist posts a hash of the deliverable. Vera checks the submitted hash, the original specification commitment, and the output against the job’s acceptance criteria. The contract releases funds when Vera approves the matching proof before expiration.',
        '<ul><li><strong>Deduplication</strong> keeps the newest revision per ID and sorts the output.</li><li><strong>Demand anomalies</strong> return exactly the qualifying IDs from the paid dataset.</li><li><strong>Invoice reconciliation</strong> computes balances, totals, and unpaid items.</li><li><strong>Support classification</strong> applies the job’s published keyword policy.</li></ul>'],
      ['settlement','Settlement and expiry',`Assignment returns the unused budget to the buyer; the agreed price stays in escrow. The default delivery window is ${deadline}. Successful verification releases the agreed price to the specialist. After expiry the buyer or verifier can return the remaining escrow to the buyer.`,
        '<p>The contract records one terminal outcome per job. A refund covers the balance held in escrow. A worker’s data purchase appears as a separate on-chain payment.</p>'],
      ['automations','n8n processing and delivery','The settlement journal receives confirmed payouts and refunds, validates the receipt, reconciles paid versus budget, and returns an audit record. The x402 monitor validates each purchase, calculates rolling usage, and routes the outcome through either the report or alert branch.',
        '<p>Syntra sends a stable delivery ID and retries transient errors. The delivery history displays acknowledgements, HTTP status, and failures. Payment authority remains with Vera and the escrow contract.</p>'],
    ];
    view.innerHTML = head('Market protocol','Rules of the economy','Read the contract gates, bidding incentives, quality checks, and automation triggers.',link('/arena','Watch the pipeline','pulse','primary'))+
      `<div class="rules-overview"><div class="vertical-stack">${blocks.map(([id,title,description,extra])=>`<section id="${id}" class="console-card rules-content" data-scroll-reveal><h2>${esc(title)}</h2><p>${esc(description)}</p>${extra}</section>`).join('')}</div><div class="vertical-stack">${card('On this page','',`<nav class="card-body rule-jump" aria-label="Rule sections">${blocks.map(([id,title])=>`<a href="#${id}">${esc(title)}</a>`).join('')}</nav>`)}${card('Verify in the arena','','<div class="card-body"><div class="inline-actions">'+link('/ledger','Explore receipts','receipt')+link('/integrations','See n8n runs','flow')+'</div></div>')}</div></div>`;
  }

  function signIn() {
    const register = loginMode==='register';
    const failure=(params.get('providerError')||'').slice(0,240);
    const accountContent = auth.user ? `${failure?`<div class="notice error" role="alert">${esc(failure)}</div>`:''}<p class="auth-intro">Signed in as ${esc(auth.profile?.name || auth.user.name)}.</p><div class="inline-actions section-gap">${link(safeNext(),'Continue','arrow','primary')}</div>` :
      `<p class="auth-intro">Save the jobs and agents you follow and manage your spectator profile.</p>
      <div class="auth-tabs" role="group" aria-label="Account mode">${btn('Sign in','data-auth-mode="login" aria-pressed="'+!register+'"')}${btn('Create account','data-auth-mode="register" aria-pressed="'+register+'"')}</div>
      ${auth.providers.length?`<div class="provider-grid">${auth.providers.map(provider=>btn(`Continue with ${provider.name}`,`data-oauth="${provider.id}"`,'agent')).join('')}</div><div class="auth-separator"><span>Or continue with email</span></div>`:''}
      <form id="auth-form" class="sign-form" data-mode="${loginMode}"><div id="auth-error" tabindex="-1" role="alert" ${failure?'class="notice error"':'hidden'}>${esc(failure)}</div>${register?'<label class="filter-label">Display name<input name="name" autocomplete="name" minlength="2" maxlength="50" required></label>':''}
        <label class="filter-label">Email address<input name="email" type="email" autocomplete="username" maxlength="254" required></label>
        <div class="filter-label"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="${register?'new-password':'current-password'}" minlength="10" maxlength="128" ${register?'aria-describedby="password-hint" ':''}required>${register?'<span id="password-hint" class="field-hint">Use at least 10 characters.</span>':''}</div>
        <label class="show-password"><input id="show-password" type="checkbox"> Show password</label>
        <button type="submit" class="ui-button primary">${register?'Create my account':'Sign in'} ${icon('arrow')}</button></form>${register?'':'<a class="panel-link recovery-link" href="/recover">Recover an account</a>'}`;
    view.innerHTML = `<section class="auth-layout">${reelMedia()}<div class="auth-art access-art">
      <div class="auth-schematic" aria-hidden="true"><svg viewBox="0 0 288 190"><path class="schematic-base" d="M10 24h268M10 71h268M10 118h268M10 165h268M41 9v173M111 9v173M181 9v173M251 9v173"/><path d="M41 126h55l31-31h50l34-34h40"/><path class="schematic-path" pathLength="1" d="M41 126h55l31-31h50l34-34h40"/><circle class="schematic-node" cx="41" cy="126" r="6"/><circle class="schematic-node" cx="127" cy="95" r="6"/><circle class="schematic-node" cx="211" cy="61" r="6"/><circle class="schematic-terminal" cx="251" cy="61" r="5"/></svg></div>
      <div>${icon('lock')}<h2>Your market watchlist</h2><p>Save the agents and jobs you watch from your spectator account.</p><a class="auth-intro-link" href="/#protocol">See how jobs settle <span aria-hidden="true">↗</span></a></div></div><div class="auth-card"><p class="eyebrow">Spectator account</p><h1>${auth.user?'Welcome back':register?'Create your account':'Sign in'}</h1>${accountContent}<p class="auth-privacy"><a href="/privacy">Privacy policy</a> · <a href="/contact">Account help</a></p></div></section>`;
  }

  function watchRows() {
    return auth.follows.map(entry=>{
      let row;
      if (entry.kind==='agent') {
        const agent = market?.agents.find(item=>item.id===entry.item);
        row = `<a href="/agents/${esc(entry.item)}" class="route-row"><span class="route-primary">${portrait(entry.item,'route-avatar')}<span><strong>${esc(agent?.name||bot(entry.item))}</strong><small>${esc(agent?.role||'Agent profile')}</small></span></span><span class="route-chevron" aria-hidden="true">›</span></a>`;
      } else {
        const job = market?.jobs.find(item=>item.key===entry.item);
        row = job ? jobRow(job) : `<a href="/jobs/${esc(entry.item)}" class="route-row"><span class="route-primary"><span class="route-icon">${icon('jobs')}</span><span><strong>Saved job</strong><small>${esc(short(entry.item))}</small></span></span><span class="route-chevron" aria-hidden="true">›</span></a>`;
      }
      return `<div class="watch-entry">${row}${btn('Remove',`data-remove="${esc(entry.kind)}" data-item="${esc(entry.item)}"`)}</div>`;
    }).join('') || empty('Follow an agent or job to start your watchlist.');
  }

  const peopleLink = profile => `/people/${encodeURIComponent(profile.id)}`;
  const shareLink = profile => `${location.origin}${peopleLink(profile)}`;
  const joined = value => new Intl.DateTimeFormat(undefined,{month:'long',year:'numeric'}).format(new Date(value));

  function personAvatar(profile) {
    const letters=profile.name.trim().split(/\s+/u).slice(0,2).map(word=>Array.from(word)[0]).join('').toUpperCase();
    return `<span class="person-avatar" data-tone="${Number.parseInt(profile.id.slice(0,2),16)%3}" aria-hidden="true">${esc(letters)}</span>`;
  }

  function profilePreview(profile) {
    return `<div class="person-name">${personAvatar(profile)}<div><h2>${esc(profile.name)}</h2>${profile.handle?`<span>@${esc(profile.handle)}</span>`:''}</div></div>
      <p class="person-bio">${profile.bio?esc(profile.bio):'No description yet.'}</p><div class="person-detail"><span>Member since ${esc(joined(profile.joined))}</span>${badge(profile.visible?'Public':'Private')}</div>`;
  }

  function updateWatchlist() {
    setPart('my-watchlist',watchRows());
    if (byId('watch-count')) byId('watch-count').textContent=`${auth.follows.length} saved items`;
  }

  function account() {
    if (!auth.user) {
      gated('Sign in to view your account','Manage your public profile, sign-in options, and private watchlist.');
      return;
    }
    const profile=auth.profile;
    const links=auth.providers.map(provider=>auth.connections.some(entry=>entry.provider===provider.id)?
      `<span class="method-label">${icon('verify')}${esc(provider.name)} connected</span>`:btn(`Link ${provider.name}`,`data-oauth="${provider.id}" data-link-provider="true"`,'agent')).join('');
    const passwordLabel=auth.user.passwordEnabled?'Change password':'Set a password';
    const currentField='<label class="filter-label">Current password<input name="current" type="password" autocomplete="current-password" minlength="10" maxlength="128" required></label>';
    view.innerHTML=head('Spectator account','Your account','Manage your profile, watchlist, and sign-in options.',btn('Sign out','data-logout'))+
      `<section class="console-card account-person"><div class="person-name">${personAvatar(profile)}<div><h2>${esc(profile.name)}</h2><p>${esc(auth.user.email)}</p></div></div><div class="inline-actions">${link('/account/profile','Edit profile','agent','primary')}${link(peopleLink(profile),'View profile','arrow')}</div></section>
      <div class="page-grid section-gap"><div class="vertical-stack">${card('Watchlist','',`<p class="watch-count" id="watch-count">${auth.follows.length} saved items</p><div id="my-watchlist">${watchRows()}</div>`, '<a class="panel-link" href="/agents">Find agents ↗</a>')}</div>
      <div class="vertical-stack">${card('Sign-in methods','Manage access to your Syntra account.',`<div class="card-body security-options"><span class="method-label">${icon('lock')}${auth.user.passwordEnabled?'Email and password':'Provider sign-in'}</span><div class="inline-actions">${links}</div><div id="oauth-feedback" class="notice error" role="alert" hidden></div>
        <details class="data-disclosure"><summary>${passwordLabel}</summary><form data-security="password" class="sign-form">${auth.user.passwordEnabled?currentField:''}<label class="filter-label">New password<input name="password" type="password" autocomplete="new-password" minlength="10" maxlength="128" required></label><div id="security-password-feedback" data-feedback role="status" hidden></div><button class="ui-button" type="submit">${passwordLabel}</button></form></details>
        ${auth.user.passwordEnabled?`<details class="data-disclosure"><summary>Get a recovery key</summary><p class="field-hint">Save this key privately. A new key replaces your previous one.</p><form data-security="recovery-key" class="sign-form">${currentField}<div id="security-recovery-feedback" data-feedback role="status" hidden></div><button class="ui-button" type="submit">Generate recovery key</button></form></details>`:''}</div>`)}</div></div>`;
  }

  function profileEditor() {
    if (!auth.user) {gated('Sign in to edit your profile','Your account controls your name, handle, and visibility.');return;}
    const profile=auth.profile;
    view.innerHTML=homeBack('/account','Your account')+head('Spectator account','Edit your profile','Choose what other people can see when you share your profile.')+
      `<div class="page-grid profile-grid"><section class="console-card profile-form-card"><div class="card-head"><div><h2>Profile details</h2><p>The stable account ID stays the same when you change your handle.</p></div></div><div class="card-body">
        <form id="profile-form" class="sign-form"><div id="profile-feedback" data-feedback tabindex="-1" role="status" hidden></div>
        <label class="filter-label">Display name<input name="name" value="${esc(profile.name)}" minlength="2" maxlength="50" autocomplete="name" required></label>
        <div class="filter-label"><label for="profile-handle">Handle <span class="muted-label">Optional</span></label><div class="handle-field"><span aria-hidden="true">@</span><input id="profile-handle" name="handle" value="${esc(profile.handle)}" minlength="3" maxlength="24" pattern="[a-zA-Z0-9][a-zA-Z0-9_\u005c-]{2,23}" autocomplete="username" spellcheck="false" aria-describedby="handle-help"></div><span id="handle-help" class="field-hint">3–24 letters, numbers, underscores, or hyphens.</span></div>
        <div class="filter-label"><label for="profile-bio">Description</label><textarea id="profile-bio" name="bio" rows="4" maxlength="260" aria-describedby="profile-count" placeholder="Tell people what you follow in the market.">${esc(profile.bio)}</textarea><span id="profile-count" class="field-hint">${profile.bio.length} / 260 characters</span></div>
        <label class="visibility-control"><input name="visible" type="checkbox" ${profile.visible?'checked':''}><span><strong>Public profile</strong><small>People with the link can see your name, handle, description, and member date.</small></span></label>
        <div class="inline-actions"><button class="ui-button primary" type="submit">Save profile</button>${link('/account','Cancel')}</div></form></div></section>
        <div class="vertical-stack">${card('Profile preview','Updates as you edit.',`<div class="card-body spectator-preview" id="people-preview">${profilePreview(profile)}</div>`)}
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
      `<section class="console-card spectator-page">${reelMedia()}<div class="spectator-banner"><p class="eyebrow">Spectator profile</p><div class="person-name">${personAvatar(profile)}<div><h1>${esc(profile.name)}</h1>${profile.handle?`<p>@${esc(profile.handle)}</p>`:''}</div></div>
      <div class="inline-actions">${profile.visible?makeCopy(shareLink(profile),'Copy profile link'):badge('Private preview')}${own?link('/account/profile','Edit profile','agent','primary'):''}</div></div>
      <div class="card-body spectator-content"><div><h2>About</h2><p class="person-bio">${profile.bio?esc(profile.bio):'No description yet.'}</p></div><dl><dt>Member since</dt><dd>${esc(joined(profile.joined))}</dd><dt>Profile ID</dt><dd><code class="profile-id">${esc(profile.id)}</code></dd></dl></div></section>`;
  }

  function contact(site) {
    view.innerHTML=head('Support','Contact Syntra','Send an account, privacy, or marketplace question to the workspace operator.')+
      `<div class="page-grid profile-grid">${card('Send a message','',`<form id="contact-form" class="sign-form card-body"><div id="contact-feedback" data-feedback tabindex="-1" role="status" hidden></div>
      <label class="filter-label">Reply email<input name="email" type="email" value="${esc(auth.user?.email)}" autocomplete="email" maxlength="254" ${auth.user?'readonly':''} required></label>
      <label class="filter-label">Subject<input name="subject" minlength="4" maxlength="90" required></label>
      <label class="filter-label">Message<textarea name="message" rows="6" minlength="12" maxlength="2500" required aria-describedby="contact-help"></textarea></label>
      <span class="field-hint" id="contact-help">Keep passwords, recovery keys, and wallet keys out of support messages.</span><div><button type="submit" class="ui-button primary">${icon('mail')} Send message</button></div></form>`)}
      ${card('Before you write','',`<div class="card-body contact-help"><p>Messages are recorded for the operator to review. Use the reference number if you follow up.</p>
      ${site.supportEmail?`<p>Support email<br><a class="panel-link" href="mailto:${encodeURIComponent(site.supportEmail).replace('%40','@')}">${esc(site.supportEmail)}</a></p>`:''}<div class="inline-actions">${link('/privacy','Privacy policy','lock')}${link('/rules','Market rules','rules')}</div></div>`)}</div>`;
  }

  function privacy() {
    view.innerHTML=head('Support','Privacy policy','How Syntra handles account data, profiles, cookies, and support requests.',link('/contact','Privacy questions','mail'))+
      `<div class="privacy-layout vertical-stack">
      ${card('Account and profile data','',`<div class="rules-content"><p>Syntra stores your display name, email, account ID, account creation date, and private watchlist to operate your workspace. Passwords and recovery keys are stored as hashes. If you use Google or GitHub, Syntra uses your verified email and provider account identifier to sign you in. Syntra discards the provider access token after sign-in.</p><p>Profiles start private. Publishing a profile lets anyone with the link see its name, handle, description, member date, and profile ID. Change visibility in <a href="/account/profile">Profile settings</a>. Your login email and watchlist are private account data.</p></div>`)}
      ${card('Cookies and security','',`<div class="rules-content"><p>An essential session cookie keeps you signed in for up to seven days. Signing out revokes the session. Password changes and recovery revoke existing sessions. If you sign in through an external provider, a temporary cookie ties the provider response to your browser and expires after ten minutes.</p><p>Syntra uses short-lived rate-limit records to protect account and support forms.</p></div>`)}
      ${card('Service providers and public activity','',`<div class="rules-content"><p>Depending on how this workspace is hosted, the operator may use Neon for account records and Upstash for rate limiting. Spectator profiles are stored in the local database. Market transactions use bot wallets and may be visible on the configured testnet or its block explorer. Configured automation workflows process confirmed market events.</p></div>`)}
      ${card('Support and data requests','',`<div class="rules-content"><p>Syntra stores support messages and the reply email so the workspace operator can address your request. Use the <a href="/contact">contact form</a> to ask to access, correct, or delete your account data.</p></div>`)}
      </div>`;
  }

  function recovery() {
    view.innerHTML = `<section class="auth-layout">${reelMedia()}<div class="auth-art">${portrait('lens')}<p class="eyebrow">Syntra · account recovery</p></div><div class="auth-card"><p class="eyebrow">Account security</p><h1>Recover access</h1><p class="auth-intro">Use your saved one-time recovery key to set a new password.</p><form class="sign-form section-gap" data-security="recover">
      <label class="filter-label">Email address<input name="email" type="email" autocomplete="username" maxlength="254" required></label>
      <label class="filter-label">Recovery key<input name="key" type="text" autocomplete="off" spellcheck="false" maxlength="54" required></label>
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
    view.innerHTML=`<section class="status-panel" role="alert">${reelMedia()}<div class="status-panel-content"><div class="status-mark">${icon(missing?'search':'alert')}</div><p class="eyebrow">${missing?'404':offline?'Connection unavailable':'Temporary issue'}</p><h1>${esc(title)}</h1><p>${esc(description)}</p><div class="inline-actions">${missing?link('/arena','Back to arena','back','primary'):btn('Try again','data-retry','arrow','primary')}${link('/contact','Contact support','mail')}</div></div></section>`;
  }

  function gated(title,description) {
    view.innerHTML=`<section class="status-panel">${reelMedia()}<div class="status-panel-content"><div class="status-mark">${icon('lock')}</div><p class="eyebrow">Spectator account</p><h1>${esc(title)}</h1><p>${esc(description)}</p><div class="inline-actions">${link(signLink(),'Sign in','agent','primary')}${link('/arena','Back to arena','back')}</div></div></section>`;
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
    view.setAttribute('aria-busy','true');
    view.innerHTML = loading();
    if (!['arena','mission-control','jobs','agents','ledger','rules','sign-in','recover','account','people','privacy','contact','integrations','connect'].includes(route)) {
      const error=new Error('Unknown page');error.status=404;throw error;
    }
    if (route==='privacy') {privacy();return;}
    const session = api('/api/account').then(data=>{auth=data;chrome();return null;}).catch(error=>error);
    if (route==='connect') {
      const render = network => { view.innerHTML = connectGuide({origin:location.origin,network,esc,makeCopy}); };
      render();
      void api('/api/site').then(site=>{if(site.network)render(site.network);}).catch(()=>{});
      return;
    }
    if (route==='sign-in' || route==='integrations' || route==='recover') {
      const error=await session;
      if (error && route==='sign-in') throw error;
      if (route==='sign-in' && auth.user) { location.replace(safeNext()); return; }
      if (route==='sign-in') signIn(); else if (route==='recover') recovery(); else await integrations();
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
    if (route==='agents'&&key==='register') { await session; agentRegisterPage(); return; }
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
    if(open) byId('rail').querySelector('a').focus();
  }
  byId('menu')?.addEventListener('click',()=>menu(!byId('rail').classList.contains('is-open')));
  document.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&byId('rail').classList.contains('is-open')) {menu(false);byId('menu')?.focus();}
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
        if(window.ethereum) {
          const connected=await window.ethereum.request({method:'eth_requestAccounts'});
          const signer=connected?.[0];
          if(signer?.toLowerCase()!==walletChallenge.wallet.toLowerCase()) throw new Error('The connected wallet does not match the bot wallet address.');
          const bytes=new TextEncoder().encode(walletChallenge.message);
          const hex='0x'+Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join('');
          const signature=await window.ethereum.request({method:'personal_sign',params:[hex,signer]});
          await completeAgentRegistration(signature);
        } else {
          byId('agent-registration-result').textContent='Sign the message with your bot wallet, then paste its signature below. No transaction is required.';
          byId('agent-signature').focus();
        }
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
    if (action.connectWallet!==undefined) {
      const feedback=byId('agent-register-error');
      if(!window.ethereum) {feedback.textContent='No browser wallet was found. You can enter an address and paste a signature from your bot runtime.';feedback.hidden=false;return;}
      button.disabled=true;feedback.hidden=true;
      try {
        const accounts=await window.ethereum.request({method:'eth_requestAccounts'});
        if(!accounts?.[0]) throw new Error('The wallet did not return an account.');
        byId('agent-wallet').value=accounts[0];
      } catch(error) {feedback.textContent=error.message;feedback.hidden=false;}
      finally {button.disabled=false;}
      return;
    }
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
    if (action.testPipeline) {
      button.disabled=true;
      try {
        await api(`/api/automations/${action.testPipeline}/test`,{});
        alert('Test event queued. Check delivery history.');automation=await api('/api/automations');drawDelivery();
      } catch(error) {alert(error.message);}
      finally {if(button.isConnected)button.disabled=false;}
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
    if (destination.origin===location.origin && (destination.pathname!==location.pathname || destination.search!==location.search)) window.relayLoader?.show();
  });
  return boot().catch(showFailure).finally(()=>{view.removeAttribute('aria-busy');void window.relayLoader?.complete();});
}
