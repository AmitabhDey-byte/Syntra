import { randomUUID } from 'node:crypto';

/** Redis caches public market views. The confirmed journal remains authoritative. */
export async function createMarketServices(config, store) {
  const { state } = store;
  state.marketId ||= randomUUID(); store.save();
  let market;
  const redis=Boolean(config.redis.url && config.redis.token);
  async function command(...args){
    if(!redis)return null;
    try{
      const response=await fetch(config.redis.url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(2500),headers:{authorization:`Bearer ${config.redis.token}`,'content-type':'application/json'},body:JSON.stringify(args)});
      if(!response.ok)return null;
      const data=await response.json();return data.error?null:data.result;
    }catch{return null;}
  }
  const key=(name,revision)=>`${config.redis.prefix}:market:${state.marketId}:${name}:${revision}`;
  async function cached(name,revision,calculate,ttl=5){
    if(!redis)return calculate();
    const cacheKey=key(name,revision);
    const hit=await command('GET',cacheKey);
    if(typeof hit==='string'){try{return JSON.parse(hit);}catch{/* Rebuild cache. */}}
    const value=await calculate();const encoded=JSON.stringify(value);
    if(encoded.length<1_500_000)await command('SET',cacheKey,encoded,'EX',ttl);
    return value;
  }
  return {
    attach(instance){market=instance;},
    cached,
    async evidence(jobKey){return market?.detail(jobKey) || null;},
    status:()=>({identity:config.identityUrl?'Neon':'SQLite',evidence:'market journal',cache:redis?'Upstash Redis':'direct reads',rateLimit:redis?'Upstash Redis':config.identityUrl?'Neon':'SQLite'}),
    async close(){},
  };
}
