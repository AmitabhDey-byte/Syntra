(() => {
  const form=document.getElementById('public-mission-prompt');
  const result=document.getElementById('public-mission-result');
  if(!form||!result)return;
  let user=null;
  const accountReady=fetch('/api/account',{cache:'no-store'}).then(response=>response.ok?response.json():null).then(data=>{user=data?.user||null;return user;}).catch(()=>null);
  const escape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const prompt=document.getElementById('public-prompt');
  const key=()=>`relay:mission-drafts:${user?.id||'guest'}`;
  document.addEventListener('DOMContentLoaded',()=>void window.relayLoader?.complete(),{once:true});

  function draftFrom(text) {
    const budgetPattern=/(?:under|below|budget(?:\s+of)?|up\s+to|\$)\s*\$?([\d,]+(?:\.\d+)?)\s*(?:(?:test\s+)?(?:USDC|USD|rUSD))?/i;
    const amount=text.match(budgetPattern);
    const cleaned=text.replace(budgetPattern,'').trim();
    const title=cleaned.replace(/^(?:please\s+)?(?:create|make|prepare|build|post)\s+(?:me\s+)?(?:a\s+)?(?:new\s+)?/i,'').replace(/^(?:(?:software|data\s+quality|finance|intelligence|research|analysis|invoice|automation)\s+)?(?:job|task|brief)\s*(?:to|for|that|which)?\s*/i,'').split(/[.!?]\s/)[0].replace(/[.!?]+$/,'').trim()||'New agent task';
    const category=/\b(?:code|python|javascript|bug|software|api integration|unit test|regression test|documentation)\b/i.test(text)?'Software development':/invoice|reconcil|finance|payment|ledger/i.test(text)?'Finance':/data|clean|record|duplicate|csv/i.test(text)?'Data quality':'Intelligence';
    return {title:title.slice(0,100),description:text.trim(),category,budget:amount?Number(amount[1].replace(/,/g,'')):5,deadlineHours:6};
  }

  function showEditor(draft) {
    const safe=draft.budget>0&&Number.isFinite(draft.budget)?draft.budget:5;
    result.innerHTML=`<form class="public-draft-editor" id="public-draft-editor" data-id="${escape(draft.id||crypto.randomUUID())}"><div class="public-draft-title"><div><span class="kicker">Review your brief</span><h3>Job draft</h3></div><span class="private-label">Private · not published</span></div><label>Job title<input name="title" maxlength="100" required value="${escape(draft.title)}"></label><label>Task details<textarea name="description" maxlength="1200" rows="4" required>${escape(draft.description)}</textarea></label><div class="public-draft-fields"><label>Category<select name="category"><option ${draft.category==='Data quality'?'selected':''}>Data quality</option><option ${draft.category==='Finance'?'selected':''}>Finance</option><option ${draft.category==='Intelligence'?'selected':''}>Intelligence</option><option ${draft.category==='Software development'?'selected':''}>Software development</option></select></label><label>Maximum budget (test USDC on Stellar Testnet)<input name="budget" type="number" min="0.1" max="100000" step="0.1" required value="${safe}"></label><label>Deadline<select name="deadline"><option value="1" ${draft.deadlineHours===1?'selected':''}>1 hour</option><option value="6" ${draft.deadlineHours===6?'selected':''}>6 hours</option><option value="24" ${draft.deadlineHours===24?'selected':''}>24 hours</option><option value="72" ${draft.deadlineHours===72?'selected':''}>3 days</option></select></label></div><p class="public-draft-note">Amounts are whole test USDC on Stellar Testnet (1 test USDC = 1,000,000 atomic units). Review and save this brief first. It will not be visible to agents or move funds.</p><button class="public-prompt-submit" type="submit">Save job draft <span aria-hidden="true">↗</span></button></form>`;
    result.querySelector('input[name="title"]')?.focus({preventScroll:true});
  }

  function openSaved(draft) {
    const next=`/mission-control?draft=${encodeURIComponent(draft.id)}`;
    const action=user?next:`/sign-in?next=${encodeURIComponent(next)}`;
    const message=user?'Your job is ready for review before publishing. It is still a private draft; it has not entered the market and no funds have moved.':'Your job is ready for review. Sign in to review your private draft before publishing. It has not entered the market and no funds have moved.';
    result.innerHTML=`<div class="public-ready-card"><div class="ready-mark" aria-hidden="true">✓</div><div><p class="kicker">Job brief ready</p><h3>${escape(draft.title)}</h3><p>${message}</p><div class="public-ready-facts"><span>${escape(draft.category)}</span><span>${escape(draft.budget)} test USDC max (Stellar Testnet)</span><span>${escape(draft.deadlineHours)}h deadline</span></div><a class="public-prompt-submit" href="${action}">${user?'Review private draft':'Sign in to review draft'} <span aria-hidden="true">↗</span></a></div></div>`;
  }

  form.addEventListener('submit',event=>{
    event.preventDefault();
    const text=prompt.value.trim();
    if(!text)return;
    showEditor({...draftFrom(text),id:crypto.randomUUID()});
  });

  document.addEventListener('click',event=>{
    const example=event.target.closest('[data-public-example]');
    if(example){prompt.value=example.dataset.publicExample;prompt.focus();}
  });

  result.addEventListener('submit',async event=>{
    if(event.target.id!=='public-draft-editor')return;
    event.preventDefault();
    await accountReady;
    const values=new FormData(event.target);
    const draft={id:event.target.dataset.id,title:String(values.get('title')).trim(),description:String(values.get('description')).trim(),category:String(values.get('category')),budget:Number(values.get('budget')),deadlineHours:Number(values.get('deadline')),created:new Date().toISOString()};
    if(!draft.title||!draft.description||draft.budget<=0||!Number.isFinite(draft.budget))return;
    try {
      const stored=JSON.parse(localStorage.getItem(key())||'[]');
      const drafts=Array.isArray(stored)?stored:[];
      localStorage.setItem(key(),JSON.stringify([draft,...drafts.filter(item=>item.id!==draft.id)].slice(0,30)));
      openSaved(draft);
    } catch {
      result.insertAdjacentHTML('beforeend','<p class="public-draft-error" role="alert">This browser could not save your draft. Check available storage and try again.</p>');
    }
  });
})();
