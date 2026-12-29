import { randomUUID } from 'node:crypto';

/** Market views are calculated by the single authoritative journal writer.
 * Cache them locally and share concurrent calculations without exporting
 * large copies of the public market to a remote cache on every request. */
export async function createMarketServices(config, store) {
  const { state } = store;
  state.marketId ||= randomUUID(); store.save();
  let market;
  const redis=Boolean(config.redis.url && config.redis.token);
  const views=new Map();
  async function cached(name,revision,calculate,ttl=5){
    const prior=views.get(name);
    if(prior?.revision===revision&&(prior.pending||prior.expires>Date.now()))return prior.value;
    const entry={revision,pending:true,value:null,expires:0};
    views.set(name,entry);
    entry.value=Promise.resolve().then(calculate).then(value=>{
      const snapshot=structuredClone(value);
      entry.pending=false;entry.expires=Date.now()+ttl*1000;return snapshot;
    }).catch(error=>{if(views.get(name)===entry)views.delete(name);throw error;});
    return entry.value;
  }
  return {
    attach(instance){market=instance;},
    cached,
    async evidence(jobKey){return market?.detail(jobKey) || null;},
    status:()=>({identity:config.identityUrl?'Neon':'SQLite',evidence:'market journal',cache:'in-process market views',rateLimit:redis?'Upstash Redis':config.identityUrl?'Neon':'SQLite'}),
    async close(){},
  };
}
