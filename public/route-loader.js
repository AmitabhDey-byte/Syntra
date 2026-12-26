(() => {
  const screen=document.getElementById('page-loading');
  if(!screen)return;
  let shownAt=performance.now();
  const minVisible=520;
  const show=()=>{shownAt=performance.now();screen.hidden=false;screen.setAttribute('aria-hidden','false');};
  const hide=()=>{screen.hidden=true;screen.setAttribute('aria-hidden','true');};
  const complete=async()=>{const remaining=minVisible-(performance.now()-shownAt);if(remaining>0)await new Promise(resolve=>setTimeout(resolve,remaining));hide();};
  // Only a change of path or query loads a new page; fragment-only links stay in place.
  const shouldShow=destination=>destination.origin===location.origin&&
    (destination.pathname!==location.pathname||destination.search!==location.search);
  window.relayLoader={show,hide,complete,shouldShow};
  const navigation=performance.getEntriesByType('navigation')[0];
  if(navigation?.type==='navigate'||navigation?.type==='reload')show();
  document.addEventListener('click',event=>{
    if(event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
    const link=event.target.closest('a[href]');
    if(!link||link.download||link.target==='_blank')return;
    const destination=new URL(link.href,location.href);
    if(!shouldShow(destination))return;
    show();
  });
  document.addEventListener('submit',event=>{
    if(event.defaultPrevented)return;
    const form=event.target;
    if(!(form instanceof HTMLFormElement))return;
    const destination=new URL(form.action||location.href,location.href);
    if(destination.origin===location.origin&&form.method.toLowerCase()==='get')show();
  });
  window.addEventListener('pageshow',event=>{if(event.persisted)hide();});
})();
