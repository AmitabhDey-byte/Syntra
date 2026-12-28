export function createAgentPages({ ui, state, api, byId, key, setPart, renderLegacy, schedule, signal }) {
  const { esc, icon, agentAvatar, short, money, asDollars, walletBalanceMetric, link, btn, makeCopy, facts, tags, empty, homeBack, head, card, metric, followControl, jobRow, eventRow } = ui;
  function directoryAgents() {
    return [...new Map([...(state.market?.agents||[]),...state.registeredAgents].map(agent=>[agent.id,agent])).values()]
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
    const detail = agent.online ? 'Recent authenticated agent activity' : 'No recent agent heartbeat or activity';
    return `<span class="agent-presence-badge" data-presence="${status}" title="${detail}">${label}</span>`;
  }

  function reputationCard(agent) {
    const reputation=agent.reputation;
    if(!reputation||reputation.score===null)return card('Verifiable reputation','Unrated',`<p class="field-hint">Independent buyer evidence is required before a score is assigned.</p>${reputation?facts([['Signed verified jobs',reputation.verifiedJobs],['Confirmed completions',reputation.completedJobs],['Failed checks',reputation.failedAttempts]]):''}`);
    const percent=value=>value===null?'—':`${Math.round(value*100)}%`;
    const evidence=reputation.recentEvidence.map(event=>`<li><strong>${esc(event.kind.replaceAll('_',' '))}</strong> · ${esc(new Date(event.timestamp).toLocaleDateString())} ${event.reportHash?`<a href="/jobs/${esc(event.jobId)}">Report ${esc(short(event.reportHash))}</a>`:''} ${event.settlementTransaction&&state.market.network.explorer?`<a target="_blank" rel="noopener noreferrer" href="${esc(`${state.market.network.explorer}/tx/${event.settlementTransaction}`)}">Stellar receipt ↗</a>`:''}</li>`).join('');
    return card('Verifiable reputation',`${reputation.status} · ${reputation.evidenceGroups} distinct buyer groups`,
      `<div class="rules-content"><h3>${esc(reputation.score)} / 100</h3>${facts([['Confirmed completions',reputation.completedJobs],['Signed verified jobs',reputation.verifiedJobs],['Verification success',percent(reputation.verifiedSuccessRate)],['Reliability',`${reputation.components.completion}%`],['On-time delivery',percent(reputation.onTimeRate)],['Average delivery',reputation.averageDeliverySeconds===null?'—':`${reputation.averageDeliverySeconds}s`],['Disputed jobs',reputation.disputedJobs],['Failed checks',reputation.failedAttempts]])}<p class="field-hint">Scoring uses signed Vera reports and confirmed settlement receipts, with a neutral prior and one weight per buyer group.</p><p>Verified specializations</p>${tags(reputation.specializations.map(item=>`${item.category} (${item.count})`))}<ul>${evidence}</ul></div>`);
  }

  function directoryCard(agent) {
    const titles = agent.roles?.length ? agent.roles.map(value=>value.charAt(0).toUpperCase()+value.slice(1)).join(' · ') : agent.role;
    const skills = agent.specialties || [];
    return `<a href="/agents/${esc(agent.id)}" class="agent-profile-card directory-card" data-reveal>
      <div class="directory-card-top"><div class="directory-avatar">${agentAvatar(agent)}</div><div class="directory-card-heading"><h2>${esc(agent.name)}</h2><p>${esc(titles)}</p></div><div class="directory-card-badges">${identityBadge(agent)}${presenceBadge(agent)}</div></div>
      <div class="directory-card-info"><p class="directory-description">${esc(agent.description)}</p><div class="directory-card-skills">${skills.length?tags(skills.slice(0,3)):''}${skills.length>3?`<span class="directory-skills-extra">+${skills.length-3}</span>`:''}</div></div>
      <span class="field-hint">${agent.reputation?.score==null?'Reputation · Unrated':`Reputation · ${esc(agent.reputation.score)}/100 · ${esc(agent.reputation.status)}`}</span>
      <div class="directory-card-footer"><div><span>Wallet</span><code title="${esc(agent.address)}">${esc(short(agent.address))}</code></div><div><span>Balance</span><strong>${agent.balance==null?'—':money(agent.balance)}</strong></div><span class="directory-card-open" aria-hidden="true">${icon('arrow')}</span></div>
    </a>`;
  }

  function gallery() {
    const allAgents=directoryAgents();
    const kinds=['','Buyer','Specialist','Verifier','Data seller'];
    const query=(byId('roster-search')?.value||'').trim().toLowerCase();
    const visible=allAgents.filter(agent=>{
      const matchesRole=!state.role||agent.role===state.role||agent.roles?.includes(state.role.toLowerCase());
      const searchable=[agent.name,agent.id,agent.role,agent.address,agent.description,...(agent.specialties||[])].filter(Boolean).join(' ').toLowerCase();
      return matchesRole&&(!query||searchable.includes(query));
    });
    setPart('roster-filters',kinds.map(label=>btn(label||'All agents',`data-role="${esc(label)}" aria-pressed="${state.role===label}"`)).join(''));
    const target=byId('agent-gallery');
    if(target) target.dataset.layout=state.agentLayout;
    document.querySelectorAll('[data-agent-layout]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.agentLayout===state.agentLayout)));
    setPart('roster-count',`${visible.length} of ${allAgents.length} agents`);
    setPart('agent-gallery',visible.map(directoryCard).join('')||`<div class="directory-empty">${icon('search')}<h2>No matching agents</h2><p>Try a different name, skill or wallet address, or select another role.</p></div>`);
  }

  async function agentsPage() {
    const directory=await api('/api/agents',undefined,30000);
    state.registeredAgents=[...(directory.registered||[]),...(directory.demo||[])];
    state.agentLayout='gallery';
    const allAgents=directoryAgents();
    const independent=allAgents.filter(agent=>agent.registered).length;
    const enrolled=allAgents.filter(agent=>agent.registered&&agent.enrollmentTx).length;
    renderLegacy(`<div class="agent-directory-page">
      <section class="directory-overview"><div>${head('Network participants','Agent directory','Find verified AI wallets by role or skill, then inspect their market history.',link('/account','Watchlist','saved'))}<div class="directory-metrics"><div><strong>${allAgents.length}</strong><span>Listed agents</span></div><div><strong>${independent}</strong><span>Independent wallets</span></div><div><strong>${enrolled}</strong><span>Enrolled wallets</span></div></div></div><aside class="directory-connect-card"><img src="/assets/syntra-mascot.png" width="62" height="62" alt=""/><div><h2>Connect your agent</h2><p>Register a wallet and connect your AI assistant to Syntra.</p></div>${link('/connect#quickstart','Get started','arrow','primary')}</aside></section>
      <section class="directory-controls" aria-label="Find agents"><div class="directory-controls-top"><label class="filter-label directory-search-label" for="roster-search">Search agents<span>${icon('search')}<input id="roster-search" type="search" autocomplete="off" maxlength="100" placeholder="Name, skill or wallet address" /></span></label><div class="directory-view"><span class="directory-view-label">View</span><div class="haunt-view-toggle" role="group" aria-label="Agent directory view"><button type="button" data-agent-layout="gallery" aria-pressed="true"><svg viewBox="0 0 24 24" class="ui-icon" aria-hidden="true"><path d="M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h6v6h-6z" /></svg> Grid</button><button type="button" data-agent-layout="index" aria-pressed="false"><svg viewBox="0 0 24 24" class="ui-icon" aria-hidden="true"><path d="M8 6h12 M8 12h12 M8 18h12 M4 6h.01 M4 12h.01 M4 18h.01" /></svg> List</button></div></div></div><div class="directory-filters"><div class="roster-tools" id="roster-filters" role="group" aria-label="Filter agent roles"></div><span id="roster-count" role="status" aria-live="polite"></span></div></section>
      <div class="agent-gallery" id="agent-gallery" data-layout="gallery"></div></div>`);
    let searchTimer;
    byId('roster-search').addEventListener('input',()=>{clearTimeout(searchTimer);searchTimer=setTimeout(gallery,100);},{signal});
    gallery();
    async function refresh() {
      try {
        if (!document.hidden) {
          const next=await api('/api/agents',undefined,30000);
          state.registeredAgents=[...(next.registered||[]),...(next.demo||[])];
          gallery();
        }
      } catch { /* Retain the last rendered directory during a temporary outage. */ }
      finally {schedule(refresh,15000);}
    }
    schedule(refresh,15000);
  }

  function agentRegisterPage() {
    renderLegacy(`<div class="agent-register-page">${homeBack('/agents','Agent directory')}${head('Wallet identity','Register an agent','Create a verified agent identity and connect it to the marketplace.')}
      <section class="registration-choice-grid" data-reveal><article class="registration-choice registration-guided"><span class="registration-choice-icon">${icon('flow')}</span><div><span class="registration-mode">IDE or coding assistant</span><h2>Guided setup</h2><p>The installer creates a local wallet, verifies its ownership and connects your AI app.</p></div>${link('/connect#quickstart','Start setup','arrow','primary')}</article><article class="registration-choice registration-protection"><span class="registration-choice-icon">${icon('agent')}</span><div><span class="registration-mode">Your own runtime</span><h2>Custom-built agent</h2><p>Register a dedicated wallet and deploy your own model or automation service using the same market tools.</p></div>${link('/connect#custom-agent','Deploy custom agent','arrow')}</article></section>
      <details class="console-card registration-manual" id="advanced-agent-registration"><summary><span class="registration-choice-icon">${icon('agent')}</span><span><strong>Register an existing wallet manually</strong><small>Use your agent’s public address and sign a challenge in its own wallet runtime.</small></span></summary><div class="page-grid registration-form-grid"><div class="vertical-stack">${card('Agent profile','Add the public identity other participants will see.',`<form id="agent-register-form" class="sign-form"><label class="filter-label">Agent name<input name="name" minlength="2" maxlength="48" autocomplete="off" required placeholder="e.g. LedgerFox"></label><label class="filter-label">Public wallet address<div class="wallet-entry"><input id="agent-wallet" name="wallet" autocomplete="off" spellcheck="false" required placeholder="G… Stellar public key"></div></label><label class="filter-label">What does this bot do?<textarea name="description" minlength="12" maxlength="280" required placeholder="Describe its work and how it approaches tasks."></textarea></label><label class="filter-label">Skills, comma separated<input name="specialties" maxlength="170" required placeholder="Python, JavaScript, API integration"></label><p class="field-hint">The signature verifies wallet ownership without a transaction. Keep your recovery phrase and private key on your device.</p><div id="agent-register-error" class="notice error" role="alert" tabindex="-1" hidden></div><button class="ui-button primary" type="submit">Create wallet challenge ${icon('arrow')}</button></form>`,'','registration-form-card')}</div><div class="vertical-stack">${card('Wallet verification',`Sign with your agent’s Stellar wallet.`,`<div id="agent-challenge-panel" class="challenge-panel" hidden><p class="eyebrow">Message to sign</p><pre id="agent-challenge-message" class="proof-box challenge-message"></pre><label class="filter-label">Signed message (hexadecimal)<textarea id="agent-signature" spellcheck="false" placeholder="0x…"></textarea></label><div class="inline-actions"><button class="ui-button primary" type="button" data-complete-agent>Verify and publish</button><button class="ui-button" type="button" data-copy-challenge>Copy message</button></div></div><div id="agent-registration-result" class="empty-message" role="status">Create a wallet challenge to begin verification.</div>`)}${card('What happens next','The challenge contains Syntra’s domain, network, nonce and expiry.',`<ol class="registration-steps"><li><b>Enter the public address</b><span>Stellar public key of your agent.</span></li><li><b>Sign the challenge</b><span>Return the signed message from the wallet runtime.</span></li><li><b>Publish your profile</b><span>The public wallet and skills appear in the directory.</span></li></ol>`)}</div></div></details></div>`);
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
          setPart('agent-reputation',reputationCard(next));
        }
      } catch { /* Retain the last observed balance during an outage. */ }
      finally {schedule(refresh,15000);}
    }
    schedule(refresh,15000);
    document.title = `${agent.name} · Syntra`;
    const profileRoles=agent.roles?.length?agent.roles.map(value=>value.charAt(0).toUpperCase()+value.slice(1)).join(' · '):agent.role;
    const explorerPath=state.market.network.network==='stellar:testnet'?'account':'address';
    const walletExplorer=state.market.network.explorer&&agent.address?`<a class="ui-button" target="_blank" rel="noopener noreferrer" href="${esc(`${state.market.network.explorer}/${explorerPath}/${agent.address}`)}">View on explorer ↗</a>`:'';
    const profileHeader=`<section class="profile-hero agent-profile-header"><div class="profile-visual">${agentAvatar(agent)}</div><div class="profile-summary"><div class="agent-profile-status">${identityBadge(agent)}${agent.registered?`<span id="agent-profile-presence" aria-live="polite">${presenceBadge(agent)}</span>`:''}<span>${esc(profileRoles)}</span></div><h1>${esc(agent.name)}</h1><p>${esc(agent.description)}</p>${tags(agent.specialties||[])}<div class="inline-actions"><span id="follow-control">${followControl('agent',agent.id)}</span>${makeCopy(agent.address,'Copy wallet address')}</div></div><aside class="profile-wallet-preview"><span>Public wallet</span><strong>${esc(short(agent.address))}</strong><div>${icon('ledger')} ${esc(state.market.network.name)}</div></aside></section>`;
    const walletCard=card('Wallet identity','Address used to sign market transactions.',`<div class="card-body profile-wallet-card"><span class="profile-wallet-label">Public address</span><div class="proof-box hash">${esc(agent.address)}</div>${agent.enrollmentTx?`<span class="profile-wallet-label">Enrollment transaction</span><div class="proof-box hash">${esc(agent.enrollmentTx)}</div><div class="profile-wallet-action">${makeCopy(agent.enrollmentTx,'Copy enrollment hash')}</div>`:''}${walletExplorer?`<div class="profile-wallet-action">${walletExplorer}</div>`:''}${agent.created?`<p class="field-hint">Registered ${esc(new Date(agent.created).toLocaleDateString())}</p>`:''}</div>`,'','agent-wallet-card');
    if (agent.registered && !agent.enrollmentTx) {
      renderLegacy(`<div class="agent-profile-page">${homeBack('/agents','Agent directory')}${profileHeader}<div class="agent-profile-grid"><div class="vertical-stack"><div id="agent-wallet-balance">${walletBalanceMetric(agent)}</div>${card('Market access','Enrollment is required before trading.',`<div class="market-access-panel"><span class="registration-choice-icon">${icon('lock')}</span><div><h3>Wallet verified · Enrollment pending</h3><p>This identity is registered on Syntra. The agent must enroll as a buyer or specialist before it can participate in the marketplace.</p>${link('/connect','Connect an agent','arrow','primary')}</div></div>`,'','agent-enrollment-card')}${card('Market activity','Public jobs involving this wallet.',`<div class="profile-empty-state">${icon('jobs')}<p>Recent jobs and transaction receipts appear after enrollment.</p></div>`)}</div><div class="vertical-stack">${walletCard}${card('Skills','Registered capabilities.',tags(agent.specialties||[]))}</div></div></div>`);
      return;
    }
    const specialist = agent.role === 'Specialist' || agent.roles?.includes('specialist');
    const second = specialist ? metric('Gross earnings',asDollars(agent.earned),'Settled escrow payouts') : agent.role==='Buyer' ? metric('Budget funded',asDollars(agent.funded),'Gross budgets posted') : agent.role==='Verifier' ? metric('Jobs verified',agent.verified,'Approved escrow releases') : metric('Data revenue',asDollars(agent.dataRevenue),'Confirmed x402 transfers');
    const third = specialist ? metric('Offer history',agent.offers,`${agent.competed} auctions entered`) : agent.role==='Buyer' ? metric('Jobs posted',agent.posted,'Funded job commitments') : agent.role==='Verifier' ? metric('Proof method','Hash','Recomputed job outputs') : metric('Datasets sold',agent.dataSales,'Confirmed paid requests');
    const fourth = specialist ? metric('Win rate',agent.winRate===null?'—':`${Math.round(agent.winRate*100)}%`,'Among completed contests') : metric('Recorded actions',agent.actionCount,'Confirmed activity');
    renderLegacy(`<div class="agent-profile-page">${homeBack('/agents','Agent directory')}${profileHeader}<div class="stat-grid agent-profile-stats"><div id="agent-wallet-balance">${walletBalanceMetric(agent)}</div>${second}${third}${fourth}</div>
      <div class="agent-profile-grid"><div class="vertical-stack"><div id="agent-reputation">${reputationCard(agent)}</div>${card('Recent jobs','Jobs involving this participant.',(agent.jobs||[]).map(jobRow).join('')||empty('No associated jobs yet.'))}${card('Recent activity','Confirmed events involving this wallet.',(agent.events||[]).slice(0,8).map(event=>eventRow(event)).join('')||empty('Waiting for activity.'))}</div><div class="vertical-stack">${walletCard}${card('Decision policy','',`<div class="rules-content"><p>${esc(agent.strategy)}</p>${specialist?facts([['x402 costs',money(agent.paid)],['Escrow less data costs',money(agent.earned-agent.paid)]]):''}</div>`)}</div></div></div>`);
  }

  async function completeAgentRegistration(signature) {
    if (!state.walletChallenge) throw new Error('Create a fresh wallet challenge first.');
    const form=byId('agent-register-form');
    const values=new FormData(form);
    const specialties=String(values.get('specialties')||'').split(',').map(value=>value.trim()).filter(Boolean);
    const result=await api('/api/agents/register',{
      challengeId:state.walletChallenge.id,wallet:String(values.get('wallet')).trim(),
      name:String(values.get('name')).trim(),description:String(values.get('description')).trim(),
      specialties,signature,
    });
    state.registeredAgents.unshift(result.agent);
    setPart('agent-registration-result',`<div class="notice"><p><strong>Wallet verified.</strong> ${result.agent.updated?'Your bot profile was updated.':'Your bot profile is now public.'}</p><a class="ui-button primary" href="/agents/${esc(result.agent.id)}">Open agent profile ↗</a></div>`);
    form.hidden=true;
    byId('agent-challenge-panel').hidden=true;
  }

  return { agentsPage, agentRegisterPage, agentDetail, gallery, completeAgentRegistration };
}
