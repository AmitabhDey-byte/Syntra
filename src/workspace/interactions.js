import { authenticateVarial, canonicalWalletAmount, signVarialFunding } from '../varial-wallet.js';
import { hiringPrompt } from '../connect-guide.js';

export function bindWorkspaceInteractions(context, pages) {
  const { state, byId, view, api, setPart, alert, route, safeNext, signal, ui } = context;
  const { esc, followControl, makeCopy } = ui;
  const { gallery, completeAgentRegistration } = pages.agents;
  const { missionWelcome, missionAsk, missionEditDraft, savedDrafts, missionDraftKey } = pages.mission;
  const { account, signIn, walletFeedback, finishFunding, loadWalletOverview, rememberWalletFunding, settleWalletView, loadOwnerAgents, profilePreview, profileLinkActions, walletFundPath, updateWatchlist } = pages.account;
  const on=(target,type,handler)=>target?.addEventListener(type,handler,{signal});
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

  on(byId('menu'),'click',()=>menu(!byId('rail').classList.contains('is-open')));

  on(byId('rail-close'),'click',()=>menu(false));

  on(byId('rail-backdrop'),'click',()=>menu(false));

  on(matchMedia('(max-width: 875px)'),'change',event=>{
    if(!event.matches&&byId('rail').classList.contains('is-open'))menu(false);
  });

  on(document,'keydown',event=>{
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

  on(document,'change',event=>{
    if (event.target.id==='show-password') byId('password').type=event.target.checked?'text':'password';
  });

  on(document,'input',event=>{
    const form=event.target.form;
    if (form?.id!=='profile-form') return;
    const values=new FormData(form);
    const profile={...state.auth.profile,name:values.get('name').trim()||state.auth.profile.name,
      handle:values.get('handle').trim().toLowerCase(),bio:values.get('bio'),visible:values.has('visible')};
    byId('profile-count').textContent=`${profile.bio.length} / 260 characters`;
    setPart('people-preview',profilePreview(profile));
  });

  on(document,'submit',async event=>{
    const form=event.target;
    if(event.defaultPrevented)return;
    if(form.id==='wallet-fund-form'){
      event.preventDefault();
      if(state.walletBusy)return;
      const submit=form.querySelector('[type=submit]');
      submit.disabled=state.walletBusy=true;
      try{
        const values=new FormData(form);
        const request=rememberWalletFunding({agentId:String(values.get('agentId')),asset:String(values.get('asset')),amount:canonicalWalletAmount(values.get('amount'))});
        const prepared=await api(`${walletFundPath}/prepare`,request,25000);
        if(prepared.source!==state.auth.wallet?.address||prepared.agentId!==request.agentId||prepared.asset!==request.asset||prepared.amount!==request.amount||prepared.requestId!==request.requestId)
          throw new Error('The funding details returned by Syntra do not match your request.');
        await settleWalletView(prepared);
      }catch(error){walletFeedback('wallet-transfer-feedback',error.message,true);}
      finally{state.walletBusy=false;submit.disabled=false;}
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
          if(state.auth.walletEnabled&&state.auth.wallet)void loadWalletOverview();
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
      const prompt=hiringPrompt(draft);
      if(!prompt)return alert('Review your task, budget and deadline before saving.');
      const drafts=[draft,...savedDrafts().filter(item=>item.id!==draft.id)];
      try { localStorage.setItem(missionDraftKey(),JSON.stringify(drafts.slice(0,30))); }
      catch { return alert('Could not save this draft in browser storage. Check available storage and try again.'); }
      setPart('mission-response',`<section class="mission-handoff">
        <h2>Draft saved on this device</h2>
        <p>Paste the brief into your connected assistant. Review its checks and cost before you approve publication. Nothing has been posted or funded.</p>
        <details><summary>Preview the prompt</summary><pre>${esc(prompt)}</pre></details>
        <div class="inline-actions">${makeCopy(prompt,'Copy for my assistant')}<a href="/connect">Set up an agent</a></div>
      </section>`);
      missionWelcome();
      pages.mission.refreshMissionJobs();
      byId('mission-response')?.scrollIntoView({block:'nearest'});
      return;
    }
    if(form.id==='agent-register-form') {
      event.preventDefault();
      const submit=form.querySelector('[type=submit]');
      const feedback=byId('agent-register-error');
      submit.disabled=true;feedback.hidden=true;
      try {
        const wallet=String(new FormData(form).get('wallet')||'').trim();
        state.walletChallenge=await api('/api/agents/challenge',{wallet});
        byId('agent-challenge-message').textContent=state.walletChallenge.message;
        byId('agent-challenge-panel').hidden=false;
        byId('agent-registration-result').textContent=`Challenge expires ${new Date(state.walletChallenge.expires).toLocaleTimeString()}. Sign it with the wallet above.`;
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
          state.auth.profile=result.profile;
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
    if (form.id!=='auth-form') return;
    event.preventDefault();
    const submit=form.querySelector('[type=submit]');const feedback=byId('auth-error');submit.disabled=true;submit.dataset.pending='true';feedback.hidden=true;
    try {
      await api(`/api/account/${form.dataset.mode}`,Object.fromEntries(new FormData(form)));
      location.assign(safeNext());
    } catch(error) {feedback.textContent=error.message;feedback.className='notice error';feedback.hidden=false;feedback.focus();submit.disabled=false;delete submit.dataset.pending;}
  });

  on(document,'click',async event=>{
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
          state.auth=await api('/api/account');account();
          history.replaceState(null,'','/account#stellar-wallet');
          byId('stellar-wallet')?.scrollIntoView();
        }else location.assign(safeNext());
      }catch(error){walletFeedback(feedbackId,error.message,true);button.disabled=false;delete button.dataset.pending;}
      return;
    }
    if(Object.hasOwn(action,'walletRefresh')||Object.hasOwn(action,'walletSign')||action.walletStatus||action.walletRetry){
      if(state.walletBusy)return;
      state.walletBusy=button.disabled=true;
      try{
        if(Object.hasOwn(action,'walletRefresh'))await loadWalletOverview();
        else if(Object.hasOwn(action,'walletSign')){
          const intent=state.fundingIntent;
          const signedXdr=await signVarialFunding(intent,state.auth.wallet?.address);
          const signed=await api(`${walletFundPath}/${encodeURIComponent(intent.id)}/submit`,{signedXdr},25000);
          await finishFunding(signed);
        }else if(action.walletRetry)await finishFunding(await api(`${walletFundPath}/${encodeURIComponent(action.walletRetry)}/submit`,{},25000));
        else {
          const prefix=action.walletReturn?'/api/account/wallet/return':walletFundPath;
          const transfer=await api(`${prefix}/${encodeURIComponent(action.walletStatus)}`);
          await settleWalletView(transfer);
        }
      }catch(error){walletFeedback('wallet-transfer-feedback',error.message,true);}
      finally{state.walletBusy=false;button.disabled=false;}
      return;
    }
    if(Object.hasOwn(action,'ownerRefresh')){await loadOwnerAgents();return;}
    if(action.ownerDecision||action.ownerReview){
      button.disabled=true;
      const feedback=byId('owner-agent-feedback');
      try{
        const path=`/api/account/agents/${action.agent}`;
        if(action.ownerDecision)await api(`${path}/approval`,{requestId:action.request,approved:action.ownerDecision==='approve'});
        else if(action.reviewReject){
          const reason=button.closest('details')?.querySelector('[data-review-reason]')?.value.trim()||'';
          if(reason.length<10)throw new Error('Describe the reason for arbitration in at least 10 characters.');
          await api(`${path}/reviews/${action.ownerReview}`,{proof:action.proof,decision:'reject',reason});
        }else await api(`${path}/reviews/${action.ownerReview}`,{proof:action.proof,acceptedCriteria:action.criteria.split(',')});
        feedback.textContent='Decision recorded.';
        await loadOwnerAgents();
      }catch(error){feedback.textContent=error.message;}
      finally{button.disabled=false;}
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
      try {await navigator.clipboard.writeText(state.walletChallenge?.message||'');alert('Challenge copied.');}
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
    if (Object.hasOwn(action,'agentLayout')) {state.agentLayout=action.agentLayout==='index'?'index':'gallery';const galleryView=byId('agent-gallery');if(galleryView)galleryView.dataset.layout=state.agentLayout;document.querySelectorAll('[data-agent-layout]').forEach(control=>control.setAttribute('aria-pressed',String(control.dataset.agentLayout===state.agentLayout)));button.focus();return;}
    if (Object.hasOwn(action,'role')) {state.role=action.role;gallery();byId('roster-filters').querySelector('[aria-pressed="true"]')?.focus();return;}
    if (action.authMode) {state.loginMode=action.authMode;signIn();view.querySelector(`[data-auth-mode="${state.loginMode}"]`)?.focus();return;}
    if (action.copy) {
      try {await navigator.clipboard.writeText(action.copy);alert('Copied to clipboard.');} catch {alert('Clipboard unavailable. Select the value to copy it.');}
    }
    if (action.follow || action.remove) {
      button.disabled=true;
      const enabled=!!action.follow && button.getAttribute('aria-pressed')!=='true';
      try {
        const updated=await api('/api/account/follow',{kind:action.follow||action.remove,item:action.item,enabled});
        state.auth.follows=updated.follows;
        if (route==='account') updateWatchlist();
        else {setPart('follow-control',followControl(action.follow,action.item));byId('follow-control')?.querySelector('button')?.focus();}
        alert(enabled?'Added to your watchlist.':'Removed from your watchlist.');
      } catch(error) {alert(error.message);button.disabled=false;}
    }
    if (Object.hasOwn(action,'logout')) {
      button.disabled=true;
      try {await api('/api/account/logout',{});location.assign('/sign-in');} catch(error){alert(error.message);button.disabled=false;}
    }
  });

  on(document,'click',event=>{
    const promptButton=event.target.closest('[data-mission-prompt]');
    if(promptButton) { const field=byId('mission-prompt'); if(field){field.value=promptButton.dataset.missionPrompt;field.focus();} return; }
    if(event.target.closest('[data-mission-cancel]')) { setPart('mission-response','');missionWelcome();return; }
    const openDraft=event.target.closest('[data-open-draft]');
    if(openDraft) {
      const draft=savedDrafts().find(item=>item.id===openDraft.dataset.openDraft); if(!draft)return;
      setPart('mission-response',`<div class="mission-assistant-message"><span class="mission-assistant-avatar">R</span><p>Here’s your saved draft. You can review it, then update and save it again.</p></div>`);
      missionEditDraft(draft.id);
    }
  });
}
