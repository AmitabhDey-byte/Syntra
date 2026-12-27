import { eventNames as names, iconPaths as svg, numberFormat as f, stageItems, statusNames, formatTime as time } from './market-ui.jsx';

export function createLegacyUi({ state, signLink }) {
  const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);

  const icon = name => `<svg viewBox="0 0 24 24" class="ui-icon" aria-hidden="true"><path d="${svg[name] || svg.box}"/></svg>`;

  const portrait = (id, cls = '') => `<span class="portrait ${cls}" data-avatar="${esc(id)}" aria-hidden="true"></span>`;

  const agentAvatar = (agent, cls = '') => agent.registered ? `<span class="agent-monogram ${esc(cls)}" aria-hidden="true">${esc(agent.name.split(/\s+/).slice(0,2).map(part=>part[0]).join('').toUpperCase())}</span>` : portrait(agent.id,cls);

  const short = value => value ? `${String(value).slice(0, 8)}…${String(value).slice(-5)}` : '—';

  const bot = id => state.market?.agents.find(agent => agent.id === id)?.name || (id ? id[0].toUpperCase()+id.slice(1) : 'Market');

  const walletAvatar = (id, cls='') => {const item=state.market?.agents.find(agent=>agent.id===id);return item?agentAvatar(item,cls):portrait(id,cls);};

  const units = value => f.format((value || 0) / 1e6);

  const money = value => `${units(value)} ${esc(state.market?.network.symbol || '')}`;

  const asDollars = value => `${units(value)} <small>${esc(state.market?.network.symbol || '')}</small>`;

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

  function followControl(kind,item) {
    if (!state.auth.user) return link(signLink(),'Sign in to follow','saved');
    const following = state.auth.follows.some(entry=>entry.kind===kind && entry.item===item);
    return btn(following?'Following':`Follow ${kind}`,`data-follow="${esc(kind)}" data-item="${esc(item)}" aria-pressed="${following}"`,'saved');
  }

  function jobRow(job) {
    const published = `${esc(job.category)} · Job #${job.number} · ${job.bids.length} ${job.bids.length===1?'offer':'offers'}`;
    return `<a class="route-row" href="/jobs/${job.key}"><span class="route-primary"><span class="route-icon" data-tone="${job.paid?'peach':'lilac'}">${icon(job.paid?'pay':'jobs')}</span><span><strong>${esc(job.title)}</strong><small>${published}${job.paid?' · x402':''}</small></span></span><span class="route-right"><strong class="route-money">${money(job.price??job.budget)}</strong><br>${jobBadge(job)}</span><span class="route-chevron" aria-hidden="true">›</span></a>`;
  }

  function eventRow(event, fresh=false) {
    const kind = event.type;
    const glyph = stageItems.find(([stage])=>stage===kind)?.[2] || (kind==='counter'?'offers':'receipt');
    const timestamp = event.time ? time(event.time) : '';
    const content=`<span class="route-primary"><span class="route-icon" data-tone="${kind==='x402'?'peach':kind==='settled'?'mint':'lilac'}">${icon(glyph)}</span><span><strong>${esc(eventLabel(event))} · ${esc(bot(event.actor))}</strong><small>${esc(event.title || event.message)}</small></span></span><span class="route-right">${event.amount ? `<strong class="route-money">${money(event.amount)}</strong><br>`:''}${esc(timestamp)}</span>`;
    return event.tx?`<a class="route-row" href="/ledger/${esc(event.tx)}" data-fresh="${fresh}">${content}<span class="route-chevron" aria-hidden="true">›</span></a>`:`<div class="route-row" data-fresh="${fresh}">${content}</div>`;
  }

  return { esc, icon, agentAvatar, short, bot, walletAvatar, money, time, asDollars, walletBalanceMetric, link, btn, makeCopy, facts, tags, empty, active, homeBack, hauntedHero, head, card, metric, badge, jobStatusText, jobBadge, eventLabel, followControl, jobRow, eventRow };
}
