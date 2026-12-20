/** Syntra Prime is a supervisor. It observes the market and resumes authorized
 * engine work, but has no wallet or authority to select winners or release funds. */
export function createRelayPrime(market, engine, store, services, config) {
  let timer, running;
  const monitor = async () => {
    const now=Date.now();
    const snapshot=market.snapshot();
    const health=engine.summary();
    const incidents=[];
    const recommendations=[];
    const active=store.state.jobs.filter(job=>!['settled','refunded','skipped','preparing'].includes(job.status));
    for(const job of active){
      const secondsLeft=Math.floor(job.deadline-now/1000);
      if(secondsLeft<=0) incidents.push({level:'warning',kind:'expired-job',job:job.key,message:'Escrow expiry reconciliation is due.'});
      else if(secondsLeft<=60 && job.status!=='submitted')incidents.push({level:'warning',kind:'deadline',job:job.key,message:`${secondsLeft} seconds remain to commit the result.`});
      if(job.status==='assigned' && job.paid && !job.payment)recommendations.push({kind:'resource',job:job.key,message:'The assigned specialist needs to complete its x402 dataset purchase.'});
      if(job.swarm?.status==='offered')recommendations.push({kind:'swarm',job:job.key,message:`Partner ${job.swarm.partner} has a pending subcontract offer.`});
      if(job.status==='open' && job.bids.length===0) {
        const terms=`${job.title} ${job.category}`.toLowerCase();
        const candidates=snapshot.agents.filter(agent=>agent.id!==job.buyer&&!agent.paused&&agent.allowWorking!==false&&(job.external?agent.registered&&agent.roles?.includes('specialist'):!agent.registered&&agent.role==='Specialist'))
          .map(agent=>({id:agent.id,skillMatches:(agent.specialties||[]).filter(skill=>terms.includes(skill.toLowerCase())).length,
            workload:active.filter(item=>item.worker===agent.id||item.swarm?.partner===agent.id).length,verifiedJobs:agent.settled||0}))
          .sort((a,b)=>b.skillMatches-a.skillMatches||a.workload-b.workload||b.verifiedJobs-a.verifiedJobs).slice(0,3);
        recommendations.push({kind:'matching',job:job.key,message:'Eligible specialists ranked by skill match, availability and verified work.',candidates});
      }
    }
    for(const action of health.staleActions)incidents.push({level:'warning',kind:'stale-action',action:action.id,job:action.job,message:`${action.action} has been ${action.status} for ${Math.round(action.ageMs/1000)} seconds.`});
    if(health.lastError)incidents.push({level:'warning',kind:'engine-recovery',message:'The engine reported a recoverable market error.'});
    if(snapshot.status==='recovering')incidents.push({level:'warning',kind:'demo-recovery',message:'The demo engine is retrying an interrupted action.'});
    const spend={};
    for(const event of store.state.events)if(event.type==='x402'&&Date.parse(event.time)>now-86400000)spend[event.actor]=(spend[event.actor]||0)+event.amount;
    for(const [agent,amount] of Object.entries(spend))if(amount>=config.n8n.cap)incidents.push({level:'warning',kind:'spend-cap',agent,amount,cap:config.n8n.cap,message:'Rolling 24-hour resource spending reached the configured review cap.'});
    const recovery=health.staleActions.some(action=>['queued','broadcast','retrying'].includes(action.status)) || incidents.some(incident=>incident.kind==='expired-job');
    if(recovery)void engine.pump();
    const report={id:'relay-prime',name:'Syntra Prime',role:'Orchestrator / supervisor',revision:store.state.seq,checkedAt:new Date(now).toISOString(),
      status:incidents.length?'attention':'healthy',engine:health,market:{active:active.length,settled:snapshot.stats.settled,swarms:snapshot.stats.swarms,network:snapshot.network.name},
      incidents:incidents.slice(0,50),recommendations:recommendations.slice(0,50),
      recovery:recovery?'Authorized action reconciliation requested.':'Monitoring normally.',
      permissions:['observe','recommend','reconcile-authorized-actions']};
    store.state.prime=report;
    store.save();
    return report;
  };
  function tick(){if(!running)running=monitor().catch(error=>console.error(`[prime] ${error.message}`)).finally(()=>{running=null;});return running;}
  return { start(){void tick();timer=setInterval(tick,10000).unref();}, async stop(){clearInterval(timer);await running;},
    async report(){return store.state.prime || await tick();} };
}
