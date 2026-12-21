import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from './http.js';

export function openStore(file) {
  const fresh = { protocol: 1, seq: 0, jobs: [], events: [], operations: {}, wallets: {}, deployment: {} };
  let state = fresh;
  if (file) {
    try {
      state = JSON.parse(readFileSync(file, 'utf8'));
      if (state.protocol !== fresh.protocol) throw new Error('Unsupported market state version.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  }
  return {
    state,
    storage:file?'file':'memory',
    healthy:true,
    async flush(){},
    async close(){},
    save() {
      if (!file) return;
      const next = `${file}.${process.pid}.next`;
      writeFileSync(next, JSON.stringify(state), { mode: 0o600 });
      renameSync(next, file);
    },
  };
}

/** Keep the existing journal format and durable local checkpoint while using
 * Neon as the authoritative deployed copy. A new worker claims the journal
 * with a new writer token, fencing off stale writers during rolling deploys.
 * Flush barriers are required before issuing or broadcasting transactions. */
export async function openNeonStore(identity,file,id){
  const local=openStore(file);
  const {state}=local;
  const {query}=identity;
  const writer=randomUUID();
  const [claimed]=await query(`INSERT INTO @market_journals (id,state,revision,writer,updated)
    VALUES (?,?,0,?,?) ON CONFLICT(id) DO UPDATE SET writer=excluded.writer
    RETURNING state,revision`,id,JSON.stringify(state),writer,Date.now());
  if(!claimed)throw new Error('Could not acquire the persistent market journal.');
  const restored=JSON.parse(claimed.state);
  if(restored?.protocol!==1||!Array.isArray(restored.jobs)||!Array.isArray(restored.events)||!restored.operations||!restored.deployment)
    throw new Error('Invalid persistent market journal.');
  for(const key of Object.keys(state))delete state[key];
  Object.assign(state,restored);
  local.save();
  let revision=Number(claimed.revision),generation=0,committed=0,running,fenced=false,healthy=true;
  const unavailable=()=>new HttpError(503,'The persistent market journal is unavailable. Financial actions are temporarily paused.');

  function save(){
    local.save();
    generation++;
  }
  async function synchronize(){
    if(committed<generation){
      const target=generation,payload=JSON.stringify(state);
      let next;
      try{
        const [row]=await query(`UPDATE @market_journals SET state=?,revision=revision+1,updated=?
          WHERE id=? AND writer=? AND revision=? RETURNING revision`,payload,Date.now(),id,writer,revision);
        next=row&&Number(row.revision);
      }catch{
        // The response can be lost after PostgreSQL committed the checkpoint.
        // Inspect the authoritative row before retrying a potentially stale write.
      }
      if(next!==revision+1){
        let current;
        try{[current]=await query('SELECT writer,revision,state FROM @market_journals WHERE id=?',id);}
        catch{healthy=false;throw unavailable();}
        if(!current||current.writer!==writer){
          fenced=true;healthy=false;throw unavailable();
        }
        if(Number(current.revision)===revision+1&&current.state===payload)next=revision+1;
        else{
          if(Number(current.revision)!==revision)fenced=true;
          healthy=false;throw unavailable();
        }
      }
      revision=next;committed=target;healthy=true;
    }
  }
  async function flush({requireWriter=false}={}){
    const target=generation;
    if(fenced)throw unavailable();
    while(committed<target){
      if(!running)running=synchronize().finally(()=>{running=undefined;});
      await running;
    }
    if(requireWriter){
      let current;
      try{[current]=await query('SELECT writer,revision FROM @market_journals WHERE id=?',id);}
      catch{healthy=false;throw unavailable();}
      if(!current||current.writer!==writer){fenced=true;healthy=false;throw unavailable();}
      healthy=true;
    }
  }
  const timer=setInterval(()=>{
    if(!fenced&&(committed<generation||!healthy))void flush({requireWriter:!healthy}).catch(()=>{});
  },1000).unref();
  return {state,storage:'neon',get healthy(){return healthy&&!fenced;},save,flush,
    async close(){clearInterval(timer);if(!fenced)await flush();}};
}
