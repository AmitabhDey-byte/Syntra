function applyView(previous, patch) {
  const next = {...previous, ...patch.replace};
  for (const name of patch.remove || []) delete next[name];
  for (const [name, change] of Object.entries(patch.collections || {})) {
    const values = new Map(previous[name].map(item=>[item[change.key],item]));
    for (const item of change.upsert) values.set(item[change.key],item);
    next[name] = change.order.map(id=>{
      if(!values.has(id))throw new Error('Market update references a missing record.');
      return values.get(id);
    });
  }
  return next;
}

export function applyMarketMessage(previous, revision, message) {
  if(message.kind==='snapshot')return {data:message.data,revision:message.revision};
  if(message.kind==='heartbeat'&&message.revision===revision&&previous)return {data:previous,revision};
  if(message.kind!=='delta'||!previous||message.base!==revision||message.revision<=revision)
    throw new Error('Market stream requires a fresh snapshot.');
  const next=applyView(previous,message);
  if(message.economy)next.economy=applyView(previous.economy,message.economy);
  return {data:next,revision:message.revision};
}
