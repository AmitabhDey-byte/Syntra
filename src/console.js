import { createElement } from 'react';
import ConnectPage from './workspace/ConnectPage.jsx';
import ArenaPage from './workspace/ArenaPage.jsx';
import JobsPage from './workspace/JobsPage.jsx';
import JobPage from './workspace/JobPage.jsx';
import { LedgerPage, ReceiptPage } from './workspace/LedgerPages.jsx';
import { createLegacyUi } from './workspace/legacy-ui.js';
import { createMissionPage } from './workspace/mission.js';
import { createAgentPages } from './workspace/agents.js';
import { createInformationPages } from './workspace/information.js';
import { createAccountPages } from './workspace/account.js';
import { bindWorkspaceInteractions } from './workspace/interactions.js';
import { numberFormat } from './workspace/market-ui.jsx';
import { marketContext, legacyRecordLink } from './market-context.js';
import { applyMarketMessage } from './workspace/market-delta.js';

const routeTitles = {
  arena:'Live arena', 'mission-control':'Mission control', jobs:'Job board', agents:'Agents',
  ledger:'Ledger', connect:'Connect MCP', rules:'Market rules', account:'Account',
  people:'Spectator profile', recover:'Recover account', 'sign-in':'Sign in',
  privacy:'Privacy policy', contact:'Contact',
};
const privateRoutes = new Set(['arena','mission-control','jobs','agents','ledger','account']);

export function mountConsole({ renderPage, renderMarkup, renderSlot, signal }) {
  const byId = id => document.getElementById(id);
  const view = byId('workspace');
  const [route = 'arena', key] = location.pathname.split('/').filter(Boolean);
  const requiresSession = privateRoutes.has(route) && !(route==='agents' && key==='register');
  const params = new URLSearchParams(location.search);
  const title = route==='agents'&&key==='register'?'Register an agent':route==='account'&&key==='profile'?'Edit profile':routeTitles[route]||'Page unavailable';
  const state = {
    market:null,
    marketHealth:null,
    auth:{user:null,follows:[],profile:null,connections:[],providers:[],wallet:null,walletEnabled:false},
    loginMode:params.get('mode')==='register'?'register':'login',
    role:'',agentLayout:'gallery',registeredAgents:[],walletBusy:false,
  };
  const timers=new Set();
  let available=false, stream, toastTimer, lastEvent;

  function schedule(task, delay) {
    if(signal.aborted)return;
    const timer=setTimeout(()=>{timers.delete(timer);if(!signal.aborted)task();},delay);
    timers.add(timer);
    return timer;
  }

  signal.addEventListener('abort',()=>{
    stream?.close();
    timers.forEach(clearTimeout);
    timers.clear();
    clearTimeout(toastTimer);
  }, {once:true});

  function safeNext() {
    const next=params.get('next');
    if(!next)return '/arena';
    try {
      const address=new URL(next,location.origin);
      if(address.origin===location.origin&&Object.hasOwn(routeTitles,address.pathname.split('/')[1])&&address.pathname.split('/')[1]!=='sign-in'&&address.pathname.split('/')[1]!=='recover'){
        return address.pathname+address.search+address.hash;
      }
    } catch { /* Fall back to the arena. */ }
    return '/arena';
  }

  const signLink=()=>'/sign-in?next='+encodeURIComponent(route==='sign-in'?safeNext():location.pathname+location.search+location.hash);
  const ui=createLegacyUi({state,signLink});
  const {esc,icon,link,btn}=ui;
  const renderLegacy=markup=>{if(!signal.aborted)renderMarkup(markup);};
  const renderNative=element=>{if(!signal.aborted)renderPage(element);};

  function alert(message) {
    if(signal.aborted)return;
    clearTimeout(toastTimer);
    byId('app-toast').textContent=message;
    toastTimer=setTimeout(()=>{byId('app-toast').textContent='';},3600);
  }

  async function api(path, body, timeout=15000) {
    const options=body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)};
    let response;
    try {
      response=await fetch(path,{...options,signal:AbortSignal.any([signal,AbortSignal.timeout(timeout)])});
    } catch {
      signal.throwIfAborted();
      const error=new Error(navigator.onLine?'The connection timed out. Try again in a moment.':'You appear to be offline. Reconnect and try again.');
      error.status=navigator.onLine?503:0;
      throw error;
    }
    const payload=await response.json().catch(()=>({}));
    if(!response.ok){
      if(response.status===401&&requiresSession)location.replace(signLink());
      throw Object.assign(new Error(payload.error||'The request could not be completed.'),{status:response.status});
    }
    return payload;
  }

  function setPart(id, value) {
    if(signal.aborted)return;
    const target=byId(id);
    if(!target||target._previous===value)return;
    const focusedHref=target.contains(document.activeElement)&&document.activeElement.getAttribute('href');
    target._previous=value;
    renderSlot(id,value);
    if(focusedHref)[...target.querySelectorAll('a')].find(item=>item.getAttribute('href')===focusedHref)?.focus({preventScroll:true});
  }

  function chrome() {
    document.title=title+' · Syntra';
    document.body.dataset.workspaceRoute=route;
    view.dataset.route=route;
    byId('crumb-current').textContent=title;
    for(const id of ['header-account','rail-account']){
      const item=byId(id);
      item.href=state.auth.user?'/account':signLink();
      item.querySelector('span').textContent=state.auth.user?'My account':'Sign in';
    }
    const chain=byId('chain-state');
    if(state.market&&chain){
      chain.dataset.connected=String(available);
      chain.querySelector('span').textContent=state.market.network.name;
    }
    renderMarketContext();
  }

  function currentNetwork() {
    return { ...state.marketHealth, ...state.market?.network };
  }

  function renderMarketContext() {
    const banner=byId('market-context');
    if(!banner||signal.aborted)return;
    const context=marketContext(currentNetwork(),location.origin);
    banner.hidden=!context;
    if(!context)return;
    for(const [id, value] of [['title',context.title],['status',context.status],['detail',context.detail]]) {
      const text=byId(`market-context-${id}`);
      if(text.textContent!==value)text.textContent=value;
    }
    for(const [id, href] of [['archive',context.archive],['destination',context.destination]]) {
      const action=byId(`market-context-${id}`);
      action.hidden=!href;
      if(href)action.href=href;
    }
  }

  function showFailure(error) {
    if(signal.aborted)return;
    const missing=error.status===404;
    const offline=error.status===0;
    const heading=missing?(route==='people'?'Profile unavailable':'Page not found'):offline?'You’re offline':'Unable to load this page';
    const description=missing?(route==='people'?'This profile is private or the link is out of date.':'Check the address or return to the live market.'):error.message;
    document.title=heading+' · Syntra';
    byId('crumb-current').textContent=heading;
    view.removeAttribute('aria-busy');
    const action=missing?link('/arena','Back to arena','back','primary'):btn('Try again','data-retry','arrow','primary');
    const archived=missing&&legacyRecordLink(currentNetwork(),location.origin,location.pathname);
    const legacyAction=archived?link(archived,'Check the earlier escrow','ledger'):'';
    renderLegacy('<section class="status-panel" role="alert"><div class="status-panel-content"><div class="status-mark">'+icon(missing?'search':'alert')+'</div><p class="eyebrow">'+(missing?'404':offline?'Connection unavailable':'Temporary issue')+'</p><h1>'+esc(heading)+'</h1><p>'+esc(description)+'</p><div class="inline-actions">'+action+legacyAction+link('/contact','Contact support','mail')+'</div></div></section>');
  }

  function gated(heading,description) {
    renderLegacy('<section class="status-panel"><div class="status-panel-content"><div class="status-mark">'+icon('lock')+'</div><p class="eyebrow">Spectator account</p><h1>'+esc(heading)+'</h1><p>'+esc(description)+'</p><div class="inline-actions">'+link(signLink(),'Sign in','agent','primary')+link('/arena','Back to arena','back')+'</div></div></section>');
  }

  const context={state,byId,view,route,params,key,ui,api,setPart,renderLegacy,signLink,safeNext,gated,alert,signal,schedule,f:numberFormat};
  const mission=createMissionPage(context);
  const agents=createAgentPages(context);
  const information=createInformationPages(context);
  const account=createAccountPages(context);

  function renderArena() {
    const nextEvent=state.market.events[0]?.id;
    renderNative(createElement(ArenaPage,{market:state.market,available,freshEvent:nextEvent!==lastEvent}));
    lastEvent=nextEvent;
  }

  function setMarket(data, refresh=false) {
    if(signal.aborted)return;
    state.market=data;
    available=true;
    chrome();
    if(refresh&&route==='arena')renderArena();
    if(refresh&&route==='mission-control')mission.refreshMissionJobs();
  }

  function listenMarket() {
    let liveData, liveRevision, lastStreamAt=0, lastPollAt=0, etag;
    const disconnected=()=>{
      if(signal.aborted)return;
      available=false;
      chrome();
      if(route==='arena')renderArena();
    };
    function connect() {
      if(signal.aborted||document.hidden)return;
      stream?.close();
      liveData=undefined;liveRevision=undefined;lastStreamAt=0;
      stream=new EventSource('/api/stream?mode=delta');
      stream.onmessage=event=>{
        try {
          const message=JSON.parse(event.data);
          // Compatibility for an older API during a staged deployment.
          if(!message.kind){lastStreamAt=Date.now();setMarket(message,true);return;}
          const updated=applyMarketMessage(liveData,liveRevision,message);
          liveData=updated.data;liveRevision=updated.revision;lastStreamAt=Date.now();
          if(message.kind!=='heartbeat')setMarket(liveData,true);
        } catch {
          stream?.close();lastStreamAt=0;schedule(connect,1000);
        }
      };
      stream.onerror=()=>{lastStreamAt=0;};
    }
    document.addEventListener('visibilitychange',()=>{
      if(document.hidden){stream?.close();lastStreamAt=0;}
      else connect();
    },{signal});
    connect();
    // Proxies may buffer event streams. Reconcile only when the stream stops
    // delivering messages, and transfer nothing if the snapshot is unchanged.
    async function poll() {
      try {
        const now=Date.now();
        if(!document.hidden&&(now-lastStreamAt>25000||now-lastPollAt>=60000)){
          lastPollAt=now;
          const response=await fetch('/api/snapshot',{headers:etag?{'If-None-Match':etag}:{},signal:AbortSignal.any([signal,AbortSignal.timeout(6500)])});
          if(response.status===401){location.assign(signLink());return;}
          if(response.status===304){available=true;chrome();return;}
          if(!response.ok)throw new Error('Market snapshot unavailable.');
          etag=response.headers.get('ETag');
          const data=await response.json();
          if(Date.now()-lastStreamAt>25000)setMarket(data,true);
        }
      }catch{disconnected();}
      finally{schedule(poll,10000);}
    }
    schedule(poll,10000);
  }

  async function initialMarket() {
    for(let attempt=0;attempt<3;attempt++){
      try {return await api('/api/snapshot',undefined,8000);}
      catch(error){
        if(error.status!==503)throw error;
        const health=await fetch('/api/health',{signal:AbortSignal.any([signal,AbortSignal.timeout(2500)])}).then(response=>response.json()).catch(()=>null);
        if(health?.status==='failed'||attempt===2)throw new Error('The market service is unavailable. Please try again shortly.');
        await new Promise(resolve=>setTimeout(resolve,1200));
      }
    }
  }

  async function boot() {
    chrome();
    if(route==='integrations'){location.replace('/rules#automations');return;}
    if(!Object.hasOwn(routeTitles,route))throw Object.assign(new Error('Unknown page'),{status:404});
    if(route==='privacy'){information.privacy();return;}

    // The public health endpoint reports escrow state even before a spectator signs in.
    api('/api/health',undefined,8000).then(data=>{
      state.marketHealth=data;
      renderMarketContext();
    }).catch(()=>{});

    const session=api('/api/account').then(data=>{state.auth=data;chrome();return null;}).catch(error=>error);
    // Vercel serves the empty workspace shell for every page. Wait for the
    // session before loading private data. FastAPI authorizes those requests.
    if(requiresSession){
      const error=await session;
      if(error)throw error;
      if(!state.auth.user){location.replace(signLink());return;}
    }
    if(route==='connect'){
      renderNative(createElement(ConnectPage));
      return;
    }
    if(route==='sign-in'||route==='recover'){
      const error=await session;
      if(error&&route==='sign-in')throw error;
      if(route==='sign-in'&&state.auth.user){location.replace(safeNext());return;}
      if(route==='sign-in')account.signIn(); else account.recovery();
      return;
    }
    if(route==='rules'){
      information.rules();
      api('/api/snapshot').then(data=>{
        setMarket(data);
        information.rules();
        if(location.hash)byId(location.hash.slice(1))?.scrollIntoView();
      }).catch(()=>{});
      return;
    }
    if(route==='account'){
      if(key==='profile')account.profileEditor();
      else {
        account.account();
        api('/api/snapshot').then(data=>{setMarket(data);account.updateWatchlist();}).catch(()=>{});
      }
      return;
    }
    if(route==='people'){await session;await account.publicProfile();return;}
    if(route==='contact'){const [,site]=await Promise.all([session,api('/api/site')]);information.contact(site);return;}
    if(route==='agents'&&key==='register'){
      await session;
      const site=await api('/api/site').catch(()=>null);
      agents.agentRegisterPage(site?.network);
      return;
    }

    setMarket(await initialMarket());
    if(route==='arena'){renderArena();listenMarket();}
    if(route==='mission-control'){mission.mission();listenMarket();}
    if(route==='jobs'){
      const props={market:state.market,auth:state.auth,api,signLink:signLink(),notify:alert,onFailure:showFailure};
      if(!key)view.classList.add('marketplace-view');
      renderNative(key?createElement(JobPage,{...props,jobKey:key}):createElement(JobsPage,{...props,params}));
    }
    if(route==='agents')await (key?agents.agentDetail():agents.agentsPage());
    if(route==='ledger'){
      const props={market:state.market,api,onFailure:showFailure};
      renderNative(key?createElement(ReceiptPage,{...props,tx:key}):createElement(LedgerPage,{...props,params}));
    }
  }

  bindWorkspaceInteractions(context,{mission,agents,account});
  return boot().catch(showFailure).finally(()=>{
    if(!signal.aborted){
      view.removeAttribute('aria-busy');
      void window.relayLoader?.complete();
    }
  });
}
