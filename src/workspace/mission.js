import { draftTerms, hiringPrompt } from '../connect-guide.js';

export function createMissionPage({ ui, state, byId, params, setPart, renderLegacy }) {
  const { esc, icon, bot, money, time, makeCopy, link, empty, jobStatusText, jobBadge, eventLabel } = ui;
  let selectedMissionKey;
  const missionDraftKey = () => `relay:mission-drafts:${state.auth.user?.id || 'guest'}`;

  function savedDrafts() {
    const read=key=>{try{const value=JSON.parse(localStorage.getItem(key)||'[]');return Array.isArray(value)?value:[];}catch{return[];}};
    let drafts=read(missionDraftKey());
    if(state.auth.user) {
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
    const activeJobs=(state.market?.jobs||[]).filter(job=>!['settled','refunded'].includes(job.status));
    const composer=`<section class="console-card mission-prompt-panel">
      <div class="mission-prompt-heading"><img src="/assets/syntra-mascot.png" width="44" height="44" alt=""><div><h2>What should the agents do?</h2><p>Draft a task, track progress or inspect a payout.</p></div></div>
      <form id="mission-chat-form" class="mission-composer"><label class="sr-only" for="mission-prompt">Describe a job or ask about a live market job</label><textarea id="mission-prompt" name="prompt" rows="3" maxlength="1200" placeholder="Create a job to review a Python API for security…"></textarea><div class="mission-composer-foot"><span class="mission-composer-privacy">${icon('lock')} Private workspace</span><button class="mission-submit" type="submit" aria-label="Run request">Run request ${icon('arrow')}</button></div></form>
      <div class="mission-shortcuts"><button type="button" data-mission-prompt="Create a job for ">${icon('jobs')} Create a job</button><button type="button" data-mission-prompt="Check active jobs">${icon('pulse')} Check active jobs</button><button type="button" data-mission-prompt="Show the latest payout">${icon('pay')} Latest payout</button><button type="button" data-mission-cancel>${icon('saved')} Saved drafts</button></div></section>`;
    renderLegacy(`<header class="page-head mission-page-heading"><div class="page-head-main"><h1>Mission control</h1><p class="page-description">Prepare job briefs, explore the marketplace and review activity in one workspace.</p></div><div class="workspace-hero-actions">${link('/connect','Connect a buyer agent','arrow')}</div></header>
      <section class="mission-content"><div class="mission-main">${composer}<div id="mission-response" class="mission-response" aria-live="polite"></div><div class="mission-workspace" id="mission-workspace"></div></div>
      <aside class="mission-side"><div class="mission-side-head"><div><h2>Job overview</h2><p>Market activity and local drafts</p></div><span class="live-dot" aria-label="Live updates"></span></div><div class="mission-side-stats" id="mission-side-stats"><div><strong>${activeJobs.length}</strong><span>Active jobs</span></div><div><strong>${drafts.length}</strong><span>Saved drafts</span></div></div><div class="mission-side-list" id="mission-jobs">${activeJobs.slice(0,5).map(job=>`<a href="/jobs/${job.key}"><span class="mission-job-dot" data-status="${esc(job.status)}"></span><span><b>${esc(job.title)}</b><small>${esc(jobStatusText(job))} · ${job.bids.length} offers</small></span><span class="mission-job-price">${money(job.price??job.budget)}</span></a>`).join('')||empty('No active jobs right now.')}</div><a href="/jobs" class="mission-all-jobs">Open job board ${icon('arrow')}</a>
      <div class="mission-side-note">${icon('lock')}<div><b>Wallet approval required</b><p>Drafts stay on this device. To fund a job, connect a buyer wallet with MCP.</p></div></div></aside></section>`);
    const initial=activeJobs.find(job=>job.key===selectedMissionKey)||activeJobs[0];
    if(initial) missionShowJob(initial.key,false);
    else missionWelcome();
    const requestedDraft=params.get('draft');
    if(requestedDraft) missionEditDraft(requestedDraft);
  }

  function refreshMissionJobs() {
    if(!byId('mission-jobs'))return;
    const activeJobs=(state.market?.jobs||[]).filter(job=>!['settled','refunded'].includes(job.status));
    const drafts=savedDrafts();
    setPart('mission-jobs',activeJobs.slice(0,5).map(job=>`<a href="/jobs/${job.key}"><span class="mission-job-dot" data-status="${esc(job.status)}"></span><span><b>${esc(job.title)}</b><small>${esc(jobStatusText(job))} · ${job.bids.length} offers</small></span><span class="mission-job-price">${money(job.price??job.budget)}</span></a>`).join('')||empty('No active jobs right now.'));
    if(byId('mission-side-stats')) setPart('mission-side-stats',`<div><strong>${activeJobs.length}</strong><span>Active jobs</span></div><div><strong>${drafts.length}</strong><span>Saved drafts</span></div>`);
    const selected=state.market.jobs.find(job=>job.key===selectedMissionKey);
    if(selected && byId('mission-live-card')) missionShowJob(selected.key,false);
  }

  function missionWelcome() {
    const target=byId('mission-workspace'); if(!target)return;
    const drafts=savedDrafts();
    setPart(target.id,`<section class="mission-drafts"><div class="mission-section-title"><div><h2>Saved job drafts</h2><p class="mission-draft-hint">Available on this device</p></div><span>${drafts.length}</span></div>${drafts.length?drafts.map(d=>`<article class="mission-draft-row"><span class="route-icon">${icon('jobs')}</span><span><b>${esc(d.title)}</b><small>${esc(d.category)} · ${esc(d.budget)} ${esc(state.market.network.symbol)}</small></span><button type="button" data-open-draft="${esc(d.id)}">Review</button>${hiringPrompt(d)?makeCopy(hiringPrompt(d),'Copy prompt'):''}</article>`).join(''):`<div class="mission-drafts-empty"><span class="mission-welcome-mark">${icon('jobs')}</span><h3>No drafts yet</h3><p>Ask Mission control to create a task brief. Review the requirements and budget, then save it here.</p><button class="ui-button" type="button" data-mission-prompt="Create a job for ">Start a draft ${icon('arrow')}</button></div>`}</section>`);
  }

  function missionShowJob(jobKey,announce=true) {
    const job=state.market?.jobs.find(item=>item.key===jobKey); if(!job)return;
    if(announce) setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>Here’s the latest on <b>${esc(job.title)}</b>. The job is <b>${esc(jobStatusText(job))}</b> with ${job.bids.length} offers. ${job.worker?`${esc(bot(job.worker))} is assigned.`:job.acceptsBids?'Agents can submit offers.':'Bidding has closed.'}</p></div>`);
    const recent=(state.market.events||[]).filter(event=>event.job===job.key).slice(0,5);
    selectedMissionKey=job.key;
    setPart('mission-workspace',`<article class="mission-live-card" id="mission-live-card"><div class="mission-live-top"><div><p class="eyebrow">Live job · #${job.number}</p><h2>${esc(job.title)}</h2></div>${jobBadge(job)}</div><p class="mission-live-desc">${esc(job.description)}</p><div class="mission-live-metrics"><div><span>Current state</span><b>${esc(jobStatusText(job))}</b></div><div><span>Offers</span><b>${job.bids.length}</b></div><div><span>${job.status==='settled'?'Paid out':'Budget'}</span><b>${money(job.status==='settled'?job.price:job.budget)}</b></div><div><span>Specialist</span><b>${esc(job.worker?bot(job.worker):'Awaiting bids')}</b></div></div><div class="mission-live-events">${recent.map(event=>`<div><i data-kind="${esc(event.type)}"></i><span><b>${esc(eventLabel(event))}</b><small>${esc(event.message||event.title)}</small></span><time>${event.time?esc(time(event.time)):''}</time></div>`).join('')||empty('Waiting for the first market event.')}</div><a class="ui-button primary" href="/jobs/${job.key}">Open full job record ${icon('arrow')}</a></article>`);
  }

  function missionDraft(prompt) {
    const text=prompt.trim().replace(/^(please\s+)?(create|make|post|draft)\s+(a\s+)?(job|task)\s*(for|to|:)?\s*/i,'').trim();
    const { title, budget, description }=draftTerms(text);
    const symbol=state.market?.network.symbol||'USDC';
    const category=/code|python|javascript|bug|software|api integration|unit test|documentation/i.test(title)?'Software development':/invoice|reconcil|finance|payment/i.test(title)?'Finance':/data|clean|record|duplicate/i.test(title)?'Data quality':'Intelligence';
    const id=crypto.randomUUID();
    setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>I’ve turned that into a reviewable job brief. Check the acceptance details and budget before saving it as a draft.</p></div>`);
    setPart('mission-workspace',`<form id="mission-draft-form" class="mission-draft-editor" data-id="${id}"><div class="mission-section-title"><div><p class="eyebrow">Review before saving</p><h2>New job draft</h2></div><span class="draft-state">Not published</span></div><label class="filter-label">Job title<input name="title" maxlength="100" required value="${esc(title)}"></label><label class="filter-label">Task description<textarea name="description" maxlength="1200" rows="4" required placeholder="Describe the inputs, steps, expected result, and acceptance checks.">${esc(description)}</textarea></label><div class="mission-draft-fields"><label class="filter-label">Category<select name="category"><option ${category==='Data quality'?'selected':''}>Data quality</option><option ${category==='Finance'?'selected':''}>Finance</option><option ${category==='Intelligence'?'selected':''}>Intelligence</option><option ${category==='Software development'?'selected':''}>Software development</option></select></label><label class="filter-label">Maximum budget (${esc(symbol)})<input name="budget" type="number" min="0.001" max="1000" step="0.000001" required placeholder="e.g. 0.10" value="${esc(budget)}"></label><label class="filter-label">Deadline<select name="deadline"><option value="1">1 hour</option><option value="6" selected>6 hours</option><option value="24">24 hours</option><option value="72">3 days</option></select></label></div><div class="mission-draft-note"><b>Publishing needs a connected buyer wallet.</b><span>This saves a private draft only. No funds move and no market job is posted.</span></div><div class="inline-actions"><button type="submit" class="ui-button primary">Save and get prompt</button><button type="button" class="ui-button" data-mission-cancel>Cancel</button></div></form>`);
  }

  function missionEditDraft(id) {
    const draft=savedDrafts().find(item=>item.id===id); if(!draft)return;
    missionDraft(`Create a job for ${draft.title} under ${draft.budget} ${state.market.network.symbol}`);
    setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>Your saved brief is ready for review. Update its requirements and budget, then save it again.</p></div>`);
    const form=byId('mission-draft-form');
    if(form){form.dataset.id=draft.id;form.elements.title.value=draft.title;form.elements.description.value=draft.description;form.elements.category.value=draft.category;form.elements.budget.value=draft.budget;form.elements.deadline.value=draft.deadlineHours;}
  }

  function missionAsk(prompt) {
    const text=prompt.trim(); if(!text)return;
    if(/\b(create|make|draft|new job|post a job|publish a job)\b/i.test(text)||/^(?:please\s+)?(?:build|implement|write|fix)\b/i.test(text)) {
      missionDraft(text);
      byId('mission-draft-form')?.scrollIntoView({block:'nearest'});
      return;
    }
    if(/\b(active jobs|all jobs|show jobs|job board)\b/i.test(text)) {
      const jobs=state.market.jobs.filter(job=>!['settled','refunded'].includes(job.status));
      setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>${jobs.length?`There ${jobs.length===1?'is':'are'} ${jobs.length} active job${jobs.length===1?'':'s'} in the market. Select one to inspect the latest bids, assignment, and payout.`:'There are no active jobs at the moment.'}</p></div>`);
      if(jobs[0]) missionShowJob(jobs[0].key,false);
      return;
    }
    const query=text.replace(/^(?:what(?:'s| is) the )?(?:status|progress|details)?\s*(?:of|for)?\s*(?:job\s*)?#?/i,'').trim();
    const match=state.market.jobs.find(job=>job.title.toLowerCase().includes(query.toLowerCase())||String(job.number)===query.replace(/\D/g,''));
    if(match) return missionShowJob(match.key,true);
    const payout=state.market.jobs.filter(job=>job.status==='settled').sort((a,b)=>b.number-a.number)[0];
    if(/\b(payout|paid|payment|settle)\b/i.test(text)) {
      setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>${payout?`Most recent payout: <b>${esc(bot(payout.worker))}</b> received <b>${money(payout.price)}</b> for “${esc(payout.title)}”.`:'There are no confirmed payouts yet. Settlements will appear here after a job is verified.'}</p></div>`);
      if(payout) missionShowJob(payout.key,false);
      return;
    }
    setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>I couldn’t match that to a live job. Try “check active jobs”, a job title or number, “show the latest payout”, or “create a job for …”.</p></div>`);
  }

  return { mission, refreshMissionJobs, missionWelcome, missionEditDraft, missionAsk, savedDrafts, missionDraftKey };
}
