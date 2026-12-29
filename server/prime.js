import { acceptsBids } from './job-lifecycle.js';
import { reviewExpired } from './review-policy.js';

/** Syntra Prime is a supervisor. It observes the market and resumes authorized
 * engine work, but has no wallet or authority to select winners or release funds. */
export function createRelayPrime(market, engine, store, services, config, payments) {
  let timer, running, reconciliation;
  let evidenceCheck, lastEvidenceCheck = 0, evidenceIncidents = [];
  // Monitoring reports are regenerated after a restart. Persisting a new
  // timestamp would rewrite the entire authoritative Neon market journal.
  let latestReport;
  delete store.state.prime;
  const monitor = async () => {
    const now=Date.now();
    const snapshot=market.snapshot();
    const health=engine.summary();
    const ranker=market.rankings();
    const incidents=[];
    const recommendations=[];
    if(!evidenceCheck&&now-lastEvidenceCheck>=60000){
      lastEvidenceCheck=now;
      evidenceCheck=market.inspectFinancialEvidence().then(issues=>{evidenceIncidents=issues;})
        .catch(()=>{evidenceIncidents=[{level:'warning',kind:'financial-evidence-unavailable',message:'The Stellar evidence check could not finish.'}];})
        .finally(()=>{evidenceCheck=null;});
    }
    incidents.push(...evidenceIncidents);
    const paymentBudget=payments?.budgetSummary?.()||{};
    if(snapshot.network.demoFunding==='paused')incidents.push({level:'warning',kind:'demo-funding',message:'Demo wallet funding is unavailable and new demonstration jobs are paused.'});
    if(snapshot.network.indexReady===false)incidents.push({level:'warning',kind:'dataset-seller',message:'Index is unavailable for new paid-dataset jobs.'});
    if(paymentBudget.pending){
      incidents.push({level:'warning',kind:'payment-reconciliation',count:paymentBudget.pending,message:'Signed Stellar payments await a definitive ledger result; their funds remain reserved.'});
      if(!reconciliation)reconciliation=payments.reconcilePending().catch(error=>console.error(`[prime payment] ${error.message}`)).finally(()=>{reconciliation=null;});
    }
    const active=store.state.jobs.filter(job=>!['settled','refunded','skipped','preparing'].includes(job.status));
    for(const job of active){
      const secondsLeft=Math.floor(job.deadline-now/1000);
      if(job.status==='disputed') incidents.push({level:'warning',kind:'disputed-job',job:job.key,message:'Escrow is held while the dispute panel reviews the proof.'});
      else if(job.status==='submitted'&&reviewExpired(job)) incidents.push({level:'warning',kind:'review-expired',job:job.key,message:'The review window closed. Escrow remains held for dispute.'});
      else if(secondsLeft<=0&&job.status==='submitted') incidents.push({level:'warning',kind:'verification-delayed',job:job.key,message:'Submitted work is awaiting a verifier decision. Escrow remains held.'});
      else if(secondsLeft<=0) incidents.push({level:'warning',kind:'expired-job',job:job.key,message:'Escrow expiry reconciliation is due.'});
      else if(secondsLeft<=60 && job.status!=='submitted')incidents.push({level:'warning',kind:'deadline',job:job.key,message:`${secondsLeft} seconds remain to commit the result.`});
      if(job.status==='assigned' && job.paid && !job.payment)recommendations.push({kind:'resource',job:job.key,message:'The assigned specialist needs to complete its x402 dataset purchase.'});
      if(job.swarm?.status==='offered')recommendations.push({kind:'swarm',job:job.key,message:`Partner ${job.swarm.partner} has a pending subcontract offer.`});
      if(acceptsBids(store.state,job,now)&&secondsLeft>0) {
        const selection=ranker.rank(job);
        if (selection.ranking.length) {
          recommendations.push({kind:'bid-ranking',job:job.key,policy:selection.policy,
            message:'Confirmed offers ranked by price, verified completion history, workload and deadline risk. The buyer retains assignment authority.',
            recommended:selection.recommended, ranking:selection.ranking.slice(0,5)});
        } else {
          recommendations.push({kind:'matching',job:job.key,message:'Eligible specialists ranked by declared skills, availability and verified work.',candidates:selection.candidates.slice(0,5)});
        }
      }
    }
    for(const action of health.staleActions)incidents.push({level:'warning',kind:'stale-action',action:action.id,job:action.job,message:`${action.action} has been ${action.status} for ${Math.round(action.ageMs/1000)} seconds.`});
    for(const alert of health.financialAlerts || [])incidents.push({level:'warning',...alert});
    if(health.uncertainFinancialActions)incidents.push({level:'warning',kind:'financial-reconciliation',count:health.uncertainFinancialActions,message:'Expired or ambiguous monetary actions retain their spending reservations until the ledger is reconciled.'});
    if(health.lastError)incidents.push({level:'warning',kind:'engine-recovery',message:'The engine reported a recoverable market error.'});
    if(snapshot.status==='recovering')incidents.push({level:'warning',kind:'demo-recovery',message:'The demo engine is retrying an interrupted action.'});
    const spend={};
    for(const event of store.state.events)if(event.type==='x402'&&Date.parse(event.time)>now-86400000)spend[event.actor]=(spend[event.actor]||0)+event.amount;
    for(const [agent,amount] of Object.entries(spend))if(amount>=config.n8n.cap)incidents.push({level:'warning',kind:'spend-cap',agent,amount,cap:config.n8n.cap,message:'Rolling 24-hour resource spending reached the configured review cap.'});
    const recovery=health.staleActions.some(action=>['queued','broadcast','retrying'].includes(action.status)) || incidents.some(incident=>incident.kind==='expired-job');
    if(recovery)void engine.pump();
    const report={id:'relay-prime',name:'Syntra Prime',role:'Orchestrator / supervisor',revision:store.state.seq,checkedAt:new Date(now).toISOString(),
      status:incidents.length?'attention':'healthy',engine:{...health,payments:paymentBudget},market:{active:active.length,settled:snapshot.stats.settled,swarms:snapshot.stats.swarms,network:snapshot.network.name},
      incidents:incidents.slice(0,50),recommendations:recommendations.slice(0,50),
      recovery:recovery?'Authorized action reconciliation requested.':'Monitoring normally.',
      permissions:['observe','recommend','reconcile-authorized-actions']};
    latestReport=report;
    return report;
  };
  function tick(){if(!running)running=monitor().catch(error=>console.error(`[prime] ${error.message}`)).finally(()=>{running=null;});return running;}
  return {
    start(){if(timer)return;void tick();timer=setInterval(tick,10000).unref();},
    async stop(){clearInterval(timer);timer=undefined;await running;await reconciliation;await evidenceCheck;},
    async report(){
      const previous=latestReport;
      if(previous?.revision===store.state.seq && Date.now()-Date.parse(previous.checkedAt)<10000) return previous;
      return await tick() || previous;
    }
  };
}
