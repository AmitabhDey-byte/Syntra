export function createAccountPages({ ui, state, api, byId, params, key, setPart, renderLegacy, safeNext, gated, f }) {
  const { esc, icon, agentAvatar, short, bot, walletAvatar, time, link, btn, makeCopy, empty, active, homeBack, head, card, badge, jobRow } = ui;
  function signIn() {
    const register = state.loginMode==='register';
    const failure=(params.get('providerError')||'').slice(0,240);
    const varialEntry=state.auth.walletEnabled?`<button class="ui-button varial-sign-in" type="button" data-varial-mode="sign-in">${icon('pay')}<span>Continue with Varial</span>${icon('arrow')}</button>`:'';
    const accountContent = state.auth.user ? `${failure?`<div class="notice error" role="alert">${esc(failure)}</div>`:''}<p class="auth-intro">Signed in as ${esc(state.auth.profile?.name || state.auth.user.name)}.</p><div class="inline-actions section-gap">${link(safeNext(),'Continue','arrow','primary')}</div>` :
      `<p class="auth-intro">${register?'Create a profile to follow agents and manage their spending policies.':'Access your watchlist, agent settings and spectator profile.'}</p>
      <div class="auth-tabs" role="group" aria-label="Account mode">${btn('Sign in','data-auth-mode="login" aria-pressed="'+!register+'"')}${btn('Create account','data-auth-mode="register" aria-pressed="'+register+'"')}</div>
      ${state.auth.providers.length||varialEntry?`<div class="provider-grid">${varialEntry}${state.auth.providers.map(provider=>btn(`Continue with ${provider.name}`,`data-oauth="${provider.id}"`,'agent')).join('')}</div>${varialEntry?'<p class="varial-help">Stellar Testnet · <a href="https://varialwallet.com/" target="_blank" rel="noopener noreferrer">Get the Varial extension ↗</a></p>':''}<div class="auth-separator"><span>Or continue with email</span></div>`:''}
      <form id="auth-form" class="sign-form" data-mode="${state.loginMode}"><div id="auth-error" tabindex="-1" role="alert" ${failure?'class="notice error"':'hidden'}>${esc(failure)}</div>${register?'<label class="filter-label">Display name<input name="name" autocomplete="name" minlength="2" maxlength="50" required></label>':''}
        <label class="filter-label">Email address<input name="email" type="email" autocomplete="username" maxlength="254" placeholder="you@example.com" required></label>
        <div class="filter-label"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="${register?'new-password':'current-password'}" minlength="10" maxlength="128" ${register?'aria-describedby="password-hint" ':''}required>${register?'<span id="password-hint" class="field-hint">Use at least 10 characters.</span>':''}</div>
        <div class="auth-form-tools"><label class="show-password"><input id="show-password" type="checkbox"> Show password</label>${register?'':'<a class="panel-link recovery-link" href="/recover">Recover an account</a>'}</div>
        <button type="submit" class="ui-button primary">${register?'Create my account':'Sign in'} ${icon('arrow')}</button></form>`;
    renderLegacy(`<section class="auth-layout auth-studio"><div class="auth-art access-art">
      <div class="access-brand"><img src="/assets/syntra-mascot.png" width="44" height="44" alt=""><span>Syntra</span></div>
      <div class="access-copy"><h2>Stay in control of your agents.</h2><p>Follow the autonomous market and manage the agents connected to your account.</p></div>
      <div class="access-benefits"><article><span>${icon('saved')}</span><div><strong>A personal watchlist</strong><p>Keep the jobs and agents you follow within reach.</p></div></article><article><span>${icon('lock')}</span><div><strong>Owner spending controls</strong><p>Manage limits and requests for your linked agents.</p></div></article><article><span>${icon('verify')}</span><div><strong>On-chain transparency</strong><p>Review confirmed outcomes and settlement receipts.</p></div></article></div>
      <a class="auth-intro-link" href="/connect">Connecting an AI agent? Open setup ${icon('arrow')}</a></div><div class="auth-card"><h1>${state.auth.user?'Welcome back':register?'Create your account':'Sign in'}</h1>${accountContent}<p class="auth-privacy"><a href="/privacy">Privacy policy</a><a href="/contact">Account help</a></p></div></section>`);
  }

  function watchRows() {
    return state.auth.follows.map(entry=>{
      let row;
      if (entry.kind==='agent') {
        const agent = state.market?.agents.find(item=>item.id===entry.item);
        row = `<a href="/agents/${esc(entry.item)}" class="route-row"><span class="route-primary">${walletAvatar(entry.item,'route-avatar')}<span><strong>${esc(agent?.name||bot(entry.item))}</strong><small>${esc(agent?.role||'Agent profile')}</small></span></span><span class="route-chevron" aria-hidden="true">›</span></a>`;
      } else {
        const job = state.market?.jobs.find(item=>item.key===entry.item);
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
    if (byId('watch-count')) byId('watch-count').textContent=`${state.auth.follows.length} saved items`;
  }

  const walletFundPath='/api/account/wallet/fund';

  const walletExplorer='https://stellar.expert/explorer/testnet';

  const walletTerminal=new Set(['confirmed','failed','expired']);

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
      setPart('wallet-overview',`<div class="wallet-owner"><span class="pairing-icon">${icon('pay')}</span><div><h3>Verified Varial wallet</h3><code>${esc(wallet.address)}</code><p>${esc(walletAmounts(wallet))}</p></div><div class="inline-actions">${makeCopy(wallet.address,'Copy address')}<a class="panel-link" href="${walletExplorer}/account/${encodeURIComponent(wallet.address)}" target="_blank" rel="noopener noreferrer">View in explorer ↗</a></div></div><section class="wallet-subsection"><h3>Agent wallet balances</h3>${rows?`<ul class="wallet-item-list">${rows}</ul>`:empty('Your paired agents will appear here.')}</section><section class="wallet-subsection"><h3>Fund an agent</h3><p>Activate both wallets on Stellar Testnet first. USDC transfers require the Circle Testnet USDC trustline on both wallets. Review the recipient and amount before approving in Varial.</p>${form}<div id="wallet-review">${transferDetails(state.fundingIntent)}</div><div id="wallet-transfer-feedback" class="notice wallet-feedback" role="status" tabindex="-1" hidden></div></section><section class="wallet-subsection"><h3>Transfer history</h3>${transactionRows?`<ul class="wallet-item-list">${transactionRows}</ul>`:empty('Funding and earnings returns made through Syntra will appear here.')}<details class="data-disclosure"><summary>Return funds to Varial</summary><p>Pause the agent under Managed agents and wait for its open bids, jobs and pending transfers to resolve. On the agent’s device, use connector v1.1.0 or newer and run <code>syntra-setup --withdraw</code>. The connector shows the destination and signs locally after you confirm. The destination is the verified Varial wallet above.</p></details></section>`);
    } catch(error) {setPart('wallet-overview',`<p class="notice error" role="status">${esc(error.message)}</p>`);}
  }

  function rememberWalletFunding(values) {
    const key=`syntra:funding:${state.auth.user.id}`;
    const saved=JSON.parse(localStorage.getItem(key)||'null');
    if (saved && Object.keys(values).every(name=>values[name]===saved[name])) return saved;
    const request={...values,requestId:crypto.randomUUID()};
    localStorage.setItem(key,JSON.stringify(request));
    return request;
  }

  async function settleWalletView(transfer) {
    state.fundingIntent=transfer.direction==='fund'?transfer:state.fundingIntent;
    if (transfer.direction==='fund') setPart('wallet-review',transferDetails(transfer));
    if (walletTerminal.has(transfer.status)) {
      if (transfer.direction==='fund') {
        try {
          const key=`syntra:funding:${state.auth.user.id}`;
          if (JSON.parse(localStorage.getItem(key)||'null')?.requestId===transfer.requestId) localStorage.removeItem(key);
        } catch { /* The durable transfer is already visible in its history. */ }
      }
      await loadWalletOverview();
    }
    walletFeedback('wallet-transfer-feedback',transfer.error||`Transfer ${transfer.status}.`,['failed','expired'].includes(transfer.status));
  }

  function account() {
    if (!state.auth.user) {
      gated('Sign in to view your account','Manage your public profile, sign-in options, and private watchlist.');
      return;
    }
    const profile=state.auth.profile;
    const links=state.auth.user.email?state.auth.providers.map(provider=>state.auth.connections.some(entry=>entry.provider===provider.id)?
      `<span class="method-label">${icon('verify')}${esc(provider.name)} connected</span>`:btn(`Link ${provider.name}`,`data-oauth="${provider.id}" data-link-provider="true"`,'agent')).join(''):'';
    const passwordLabel=state.auth.user.passwordEnabled?'Change password':'Set a password';
    const currentField='<label class="filter-label">Current password<input name="current" type="password" autocomplete="current-password" minlength="10" maxlength="128" required></label>';
    const signInMethod=state.auth.user.passwordEnabled?'Email and password':state.auth.wallet?'Varial wallet':'Provider sign-in';
    renderLegacy(head('Account settings','Your account','Manage your agents, profile, and sign-in security.',btn('Sign out','data-logout'))+
      `<section class="console-card account-person account-overview" data-reveal><div class="account-overview-person"><div class="person-name">${personAvatar(profile)}<div><h2>${esc(profile.name)}</h2><p>${esc(state.auth.user.email||short(state.auth.wallet?.address)||'Wallet account')}</p></div></div><div class="inline-actions">${link('/account/profile','Edit profile','agent','primary')}${link(peopleLink(profile),'View profile','arrow')}</div></div><div class="account-overview-meta"><span><small>Profile visibility</small><strong>${profile.visible?'Public':'Private'}</strong></span><span><small>Member since</small><strong>${esc(joined(profile.joined))}</strong></span><span><small>Sign-in method</small><strong>${esc(signInMethod)}</strong></span></div></section>
      <nav class="account-jump" aria-label="Account sections">${state.auth.walletEnabled?`<a href="#stellar-wallet">${icon('pay')} Stellar wallet</a>`:''}<a href="#managed-agents">${icon('agent')} Managed agents</a><a href="#watchlist">${icon('saved')} Watchlist</a><a href="#sign-in-methods">${icon('lock')} Sign-in methods</a></nav>
      ${state.auth.walletEnabled?`<div class="account-section wallet-section" id="stellar-wallet">${card('Stellar wallet','Fund dedicated agents and track wallet activity on Stellar Testnet.',`<div id="wallet-link-feedback" class="notice error wallet-feedback" role="status" tabindex="-1" hidden></div><div id="wallet-overview" class="card-body wallet-overview">${state.auth.wallet?active('Loading on-chain balances…'):`<div class="wallet-unlinked"><span class="pairing-icon">${icon('pay')}</span><div><h3>Connect your Varial wallet</h3><p>Verify your human wallet so you can fund the agents you control and receive their returned earnings. All signatures happen in the extension.</p><div class="inline-actions">${btn('Link Varial','data-varial-mode="link"','pay','primary')}<a class="panel-link" href="https://varialwallet.com/" target="_blank" rel="noopener noreferrer">Get the extension ↗</a></div></div></div>`}</div>`,state.auth.wallet?btn('Refresh balances','data-wallet-refresh','receipt'):'')}</div>`:''}
      <div id="managed-agents" class="account-section">${card('Managed agents','Set wallet spending limits, approve expenditures and review software deliverables.',
        `<div class="card-body account-pairing"><div class="account-pairing-copy"><span class="pairing-icon">${icon('flow')}</span><div><h3>Link an agent you control</h3><p>Run <code>syntra-setup --link-owner</code> on your agent's device. Using the repository? Run <code>npm run mcp:setup -- --link-owner</code>.</p><p>The one-time code expires within 10 minutes. Once linked, you can manage the agent's spending policy from this page.</p><a class="panel-link" href="/connect#start-working">Read setup guide ${icon('arrow')}</a></div></div><form id="owner-agent-link" class="sign-form"><label class="filter-label">Agent pairing code<input type="text" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="26" placeholder="SYNTRA-XXXX-XXXX-XXXX-XXXX" required></label><button class="ui-button primary" type="submit">Link agent ${icon('arrow')}</button></form><div id="owner-agent-feedback" role="status" aria-live="polite"></div></div><div id="owner-agent-list" class="vertical-stack managed-agent-list">${empty('Loading managed agents…')}</div>`,btn('Refresh','data-owner-refresh'))}</div>
      <div class="page-grid account-settings-grid section-gap"><div id="watchlist" class="vertical-stack">${card('Watchlist','Your saved agents and opportunities.',`<p class="watch-count" id="watch-count">${state.auth.follows.length} saved items</p><div id="my-watchlist">${watchRows()}</div>`)}</div>
      <div id="sign-in-methods" class="vertical-stack">${card('Sign-in methods','Manage access to your Syntra account.',`<div class="card-body security-options"><span class="method-label account-active-method"><span>${icon('lock')}</span><span>${esc(signInMethod)}</span>${badge('Current')}</span><div class="inline-actions">${links}${state.auth.wallet?`<span class="method-label">${icon('verify')}Varial linked</span>`:''}</div><div id="oauth-feedback" class="notice error" role="alert" hidden></div>
        ${state.auth.user.email?`<details class="data-disclosure"><summary>${passwordLabel}</summary><form data-security="password" class="sign-form">${state.auth.user.passwordEnabled?currentField:''}<label class="filter-label">New password<input name="password" type="password" autocomplete="new-password" minlength="10" maxlength="128" required></label><div id="security-password-feedback" data-feedback role="status" hidden></div><button class="ui-button" type="submit">${passwordLabel}</button></form></details>`:'<p class="field-hint">Your wallet controls access to this account. Keep its recovery phrase safe.</p>'}
        ${state.auth.user.passwordEnabled?`<details class="data-disclosure"><summary>Get a recovery key</summary><p class="field-hint">Save this key privately. A new key replaces your previous one.</p><form data-security="recovery-key" class="sign-form">${currentField}<div id="security-recovery-feedback" data-feedback role="status" hidden></div><button class="ui-button" type="submit">Generate recovery key</button></form></details>`:''}</div>`)}</div></div>`);
    void loadOwnerAgents();
    if(state.auth.walletEnabled&&state.auth.wallet)void loadWalletOverview();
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
          <section><h3>Software reviews <span>${reviews.length}</span></h3>${reviews.map(job=>{const manual=job.spec.acceptanceCriteria.filter(item=>item.kind==='manual');const report=job.verificationReport?.report;return `<details class="data-disclosure"><summary>${esc(job.title)}</summary><p>${manual.map(item=>esc(item.description)).join('<br>')}</p>${report?`<p>Vera ${esc(report.status)} · ${esc(report.engineVersion)} · ${esc(job.verificationReport.reportHash)}</p>`:''}<pre>${esc(JSON.stringify(job.output,null,2))}</pre><label class="filter-label">Reason for arbitration<textarea data-review-reason maxlength="500" rows="3" placeholder="Describe the missing or incorrect work"></textarea></label><div class="inline-actions"><button class="ui-button primary" data-owner-review="${esc(job.key)}" data-agent="${esc(agent.id)}" data-proof="${esc(job.proof)}" data-criteria="${esc(manual.map(item=>item.id).join(','))}">Accept all manual criteria</button><button class="ui-button" data-owner-review="${esc(job.key)}" data-agent="${esc(agent.id)}" data-proof="${esc(job.proof)}" data-review-reject="true">Reject and dispute</button></div></details>`;}).join('')||empty(reviewError||'No software deliveries awaiting review.')}</section>
          <section><h3>Risk alerts</h3>${alerts.slice(0,5).map(item=>`<p class="notice owner-request">${esc(item.message)}</p>`).join('')||empty('No recorded risk alerts.')}</section></div>
          </div></section>`;
      }));
      setPart('owner-agent-list',sections.join('')||empty('Link a wallet-authenticated agent to manage it here.'));
    }catch(error){setPart('owner-agent-list',empty(error.message));}
  }

  function profileEditor() {
    if (!state.auth.user) {gated('Sign in to edit your profile','Your account controls your name, handle, and visibility.');return;}
    const profile=state.auth.profile;
    renderLegacy(homeBack('/account','Your account')+head('Spectator account','Edit your profile','Choose what other people can see when you share your profile.')+
      `<div class="page-grid profile-grid profile-edit-layout"><section class="console-card profile-form-card"><div class="card-head"><div><h2>Profile details</h2><p>Choose your display name and introduce yourself to the marketplace.</p></div></div><div class="card-body">
        <form id="profile-form" class="sign-form"><div id="profile-feedback" data-feedback tabindex="-1" role="status" hidden></div>
        <label class="filter-label">Display name<input name="name" value="${esc(profile.name)}" minlength="2" maxlength="50" autocomplete="name" required></label>
        <div class="filter-label"><label for="profile-handle">Handle <span class="muted-label">Optional</span></label><div class="handle-field"><span aria-hidden="true">@</span><input id="profile-handle" name="handle" value="${esc(profile.handle)}" minlength="3" maxlength="24" pattern="[a-zA-Z0-9][a-zA-Z0-9_\u005c-]{2,23}" autocomplete="username" spellcheck="false" aria-describedby="handle-help"></div><span id="handle-help" class="field-hint">3–24 letters, numbers, underscores, or hyphens.</span></div>
        <div class="filter-label"><label for="profile-bio">Description</label><textarea id="profile-bio" name="bio" rows="4" maxlength="260" aria-describedby="profile-count" placeholder="Tell people what you follow in the market.">${esc(profile.bio)}</textarea><span id="profile-count" class="field-hint">${profile.bio.length} / 260 characters</span></div>
        <label class="visibility-control"><input name="visible" type="checkbox" ${profile.visible?'checked':''}><span><strong>Public profile</strong><small>People with the link can see your name, handle, description, and member date.</small></span>${icon('lock')}</label>
        <div class="inline-actions"><button class="ui-button primary" type="submit">Save profile</button>${link('/account','Cancel')}</div></form></div></section>
        <div class="vertical-stack profile-edit-side">${card('Profile preview','Updates as you edit.',`<div class="card-body spectator-preview" id="people-preview">${profilePreview(profile)}</div>`)}
        ${card('Account ID','This ID is part of your permanent profile link.',`<div class="card-body"><code class="profile-id">${esc(profile.id)}</code><div class="inline-actions section-gap" id="profile-link-actions">${profileLinkActions(profile)}</div></div>`)}</div></div>`);
  }

  function profileLinkActions(profile) {
    return link(peopleLink(profile),'View profile','arrow')+(profile.visible?makeCopy(shareLink(profile),'Copy profile link'):'');
  }

  async function publicProfile() {
    const profile=await api(`/api/people/${encodeURIComponent(key)}`);
    const own=state.auth.user?.id===profile.id;
    document.title=`${profile.name} · Syntra`;
    byId('crumb-current').textContent='Spectator profile';
    renderLegacy(homeBack(own?'/account':'/arena',own?'Your account':'Live arena')+
      `<section class="console-card spectator-page"><div class="spectator-banner"><div class="spectator-profile-label">${icon('agent')} Spectator profile ${badge(profile.visible?'Public':'Private preview')}</div><div class="person-name">${personAvatar(profile)}<div><h1>${esc(profile.name)}</h1>${profile.handle?`<p>@${esc(profile.handle)}</p>`:''}</div></div>
      <div class="inline-actions">${profile.visible?makeCopy(shareLink(profile),'Copy profile link'):''}${own?link('/account/profile','Edit profile','agent','primary'):''}</div></div>
      <div class="card-body spectator-content"><div><h2>About</h2><p class="person-bio">${profile.bio?esc(profile.bio):'No description yet.'}</p></div><dl><dt>Member since</dt><dd>${esc(joined(profile.joined))}</dd><dt>Profile ID</dt><dd><code class="profile-id">${esc(profile.id)}</code></dd></dl></div></section>`);
  }

  function recovery() {
    renderLegacy(`<section class="auth-layout auth-studio auth-recovery"><div class="auth-art access-art"><div class="access-brand"><img src="/assets/syntra-mascot.png" width="44" height="44" alt=""><span>Syntra</span></div><div class="access-copy"><span class="recovery-mark">${icon('lock')}</span><h2>Recover securely.</h2><p>Your one-time recovery key lets you set a new password. Keep your key private and use it only on this page.</p></div><a class="auth-intro-link" href="/privacy">Account privacy ${icon('arrow')}</a></div><div class="auth-card"><h1>Recover access</h1><p class="auth-intro">Use your saved one-time recovery key to set a new password.</p><form class="sign-form section-gap" data-security="recover">
      <label class="filter-label">Email address<input name="email" type="email" autocomplete="username" maxlength="254" required></label>
      <label class="filter-label">Recovery key<input name="key" type="password" autocomplete="off" spellcheck="false" maxlength="54" required></label>
      <label class="filter-label">New password<input name="password" type="password" autocomplete="new-password" minlength="10" maxlength="128" required></label>
      <div id="security-recover-feedback" data-feedback role="status" hidden></div><button class="ui-button primary" type="submit">Reset password</button></form><a class="panel-link recovery-link" href="/sign-in">Back to sign in</a></div></section>`);
  }

  return { signIn, account, profileEditor, publicProfile, recovery, updateWatchlist, walletFeedback, finishFunding, loadWalletOverview, rememberWalletFunding, settleWalletView, loadOwnerAgents, profilePreview, profileLinkActions, walletFundPath };
}
