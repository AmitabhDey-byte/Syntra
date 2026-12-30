import { costOf, modelId, normalizeUsage, taskGroup } from './worker-economics.js';

const money=n=>Number.isSafeInteger(n)&&n>=0&&n<=1_000_000_000;
const hash=value=>typeof value==='string'&&/^0x[a-f0-9]{64}$/.test(value);
const final=status=>status==='settled'||status==='refunded';
const requireValid=ok=>{if(!ok)throw new Error('Incomplete or inconsistent market statement.');};

function validateEntry(entry){
  requireValid(entry&&hash(entry.key)&&money(entry.budget)&&entry.budget>0&&money(entry.paid));
  const {status,price,budget,paid,receipt}=entry;
  requireValid(['open','blocked','assigned','submitted','disputed','settled','refunded'].includes(status));
  if(!['open','blocked'].includes(status))requireValid(hash(receipt));
  if(!['open','blocked','refunded'].includes(status))requireValid(money(price)&&price>0&&price<=budget);
  requireValid(status==='settled'?paid>0&&paid<=price:paid===0);
  return final(status)?0:['open','blocked'].includes(status)?budget:price;
}

export function reconcileStatement(snapshot,{key,escrow,address}){
  requireValid(snapshot?.address===address&&snapshot.escrow===escrow&&snapshot.job===key&&hash(key));
  const {assigned,status,award,project,offer}=snapshot;
  requireValid(typeof assigned==='boolean'&&(offer==null||money(offer)&&offer>0));
  if(!assigned){
    requireValid(!award&&!project&&money(offer)&&offer>0&&
      (status==='bidding'||status==='outbid'&&hash(snapshot.closedBy)));
    return {status,offer,complete:status==='outbid',receipt:snapshot.closedBy??null,
      received:0,committed:0,spent:0,held:0,returned:0};
  }
  requireValid(award?.key===key&&award.status===status&&status!=='open'&&status!=='blocked');
  validateEntry(award);
  requireValid(money(award.price)&&award.price>0&&award.price<=award.budget);
  let spent=0,held=0,committed=0;
  const milestones=[];
  if(project){
    requireValid(hash(project.funding)&&money(project.budget)&&project.budget<=award.price&&
      Array.isArray(project.children)&&project.children.length>=2&&project.children.length<=8);
    const seen=new Set([key]);
    for(const item of project.children){
      held+=validateEntry(item);
      requireValid(!seen.has(item.key));
      seen.add(item.key);
      committed+=item.budget;
      spent+=item.paid;
      milestones.push({job:item.key,status:item.status,budget:item.budget,price:item.price,paid:item.paid,receipt:item.receipt});
    }
    requireValid(committed===project.budget&&spent+held<=committed);
  }
  return {status,offer,award:award.price,received:award.paid,receipt:award.receipt,committed,spent,held,
    returned:committed-spent-held,funding:project?.funding??null,milestones,complete:final(status)&&held===0};
}

// A parent can finish while children are still awaiting resolution. Neither a
// stale replica nor a competing refresh may erase money already accounted for.
const stage={bidding:0,blocked:0,open:1,assigned:2,submitted:3,disputed:4,settled:5,refunded:5};
function checkProgress(previous,next){
  if(!previous||previous.status==='bidding')return;
  const advances=(before,after)=>{
    requireValid(after&&stage[after.status]>=stage[before.status]);
    if(final(before.status))requireValid(after.status===before.status&&after.receipt===before.receipt);
    else if(before.receipt&&!final(after.status))requireValid(before.receipt===after.receipt);
  };
  advances(previous,next);
  requireValid(previous.award===next.award&&previous.received===next.received);
  if(!previous.funding)return;
  requireValid(previous.funding===next.funding&&previous.milestones.length===next.milestones.length);
  for(const before of previous.milestones){
    const after=next.milestones.find(item=>item.job===before.job);
    advances(before,after);
    requireValid(before.budget===after.budget&&(!before.price||before.price===after.price));
    if(final(before.status))requireValid(before.paid===after.paid);
  }
}

const parseCall=row=>({...row,usage:JSON.parse(row.usage)});
const sum=(rows,name)=>rows.reduce((total,item)=>total+item[name],0);

// This wallet's database is already isolated by the connector. Scope reporting
// by escrow as well. Keep only metering metadata, never prompts or artifacts.
export function openEconomics(db){
  db.exec(`CREATE TABLE IF NOT EXISTS worker_costs (
    id INTEGER PRIMARY KEY, escrow TEXT NOT NULL, job TEXT NOT NULL, phase TEXT NOT NULL,
    family TEXT NOT NULL, model TEXT NOT NULL, started INTEGER NOT NULL, durationMs INTEGER,
    result TEXT NOT NULL, usage TEXT NOT NULL, cost INTEGER);
    CREATE INDEX IF NOT EXISTS cost_history ON worker_costs(escrow,family,phase,model,id);
    CREATE INDEX IF NOT EXISTS job_costs ON worker_costs(escrow,job,id);
    CREATE TABLE IF NOT EXISTS worker_quotes (
      escrow TEXT NOT NULL, job TEXT NOT NULL, decision TEXT, incomplete INTEGER DEFAULT 0,
      tracking INTEGER DEFAULT 0, checked INTEGER DEFAULT 0, statement TEXT, PRIMARY KEY(escrow,job));`);
  const read=db.prepare('SELECT * FROM worker_quotes WHERE escrow=? AND job=?');
  const calls=db.prepare('SELECT phase,model,started,durationMs,result,usage,cost FROM worker_costs WHERE escrow=? AND job=? ORDER BY id');
  const touch=db.prepare('INSERT OR IGNORE INTO worker_quotes(escrow,job) VALUES(?,?)');
  const decision=db.prepare(`INSERT INTO worker_quotes(escrow,job,decision) VALUES(?,?,?)
    ON CONFLICT(escrow,job) DO UPDATE SET decision=excluded.decision WHERE tracking=0 AND statement IS NULL`);
  const add=db.prepare(`INSERT INTO worker_costs(escrow,job,phase,family,model,started,result,usage)
    VALUES(?,?,?,?,?,?,'pending',?) RETURNING id`);
  const finish=db.prepare("UPDATE worker_costs SET result=?,durationMs=?,usage=?,cost=? WHERE id=? AND result='pending'");
  const recent=db.prepare(`SELECT family,phase,model,result,durationMs,usage FROM worker_costs
    WHERE escrow=? AND family=? AND phase=? AND model=? AND result!='pending' ORDER BY id DESC LIMIT 50`);
  return {
    history(escrow,job,phase,planners){
      return planners.filter(Boolean).flatMap(planner=>recent.all(escrow,taskGroup(job),phase,modelId(planner)).map(parseCall));
    },
    priorCost(escrow,key){
      const rows=calls.all(escrow,key);
      return rows.some(row=>row.cost===null)?null:sum(rows,'cost');
    },
    decision(escrow,key){return JSON.parse(read.get(escrow,key)?.decision??'null');},
    record(escrow,key,quote){decision.run(escrow,key,JSON.stringify(quote));},
    track(escrow,key,recovered=false){
      touch.run(escrow,key);
      db.prepare(`UPDATE worker_quotes SET tracking=1,incomplete=max(incomplete,?)
        WHERE escrow=? AND job=? AND tracking=0 AND statement IS NULL`).run(+recovered,escrow,key);
    },
    rejected(escrow,key){
      db.prepare(`UPDATE worker_quotes SET tracking=0,decision=json_set(decision,'$.reason','policy-rejected')
        WHERE escrow=? AND job=? AND statement IS NULL`).run(escrow,key);
    },
    start(escrow,job,phase,planner,card,at){
      touch.run(escrow,job.key);
      const model=modelId(planner),rate=card?.models[model];
      let usage=normalizeUsage(null);
      const {id}=add.get(escrow,job.key,phase,taskGroup(job),model,at,JSON.stringify(usage));
      return {
        report:raw=>{usage=normalizeUsage(raw);},
        cost:()=>costOf(usage,rate),
        end(result,now){finish.run(result,Math.max(0,now-at),JSON.stringify(usage),costOf(usage,rate),id);},
      };
    },
    failedVerification(escrow,key){
      db.prepare(`UPDATE worker_costs SET result='verification-failed' WHERE id=(
        SELECT max(id) FROM worker_costs WHERE escrow=? AND job=? AND phase='delivery')`).run(escrow,key);
    },
    async sync(client,profile,selected){
      const escrow=profile.network.escrow,address=profile.agent.address;
      requireValid(escrow&&address&&address===client.account.address);
      const pending=db.prepare(`SELECT job FROM worker_quotes WHERE escrow=? AND tracking=1
        AND (? IS NULL OR job=?) ORDER BY checked,job LIMIT 20`).all(escrow,selected??null,selected??null);
      let updated=0;
      for(const {job:key} of pending){
        try{
          const response=await client.request('/api/agent/jobs/'+key+'/execution',{op:'economics'});
          const statement=reconcileStatement(response,{key,escrow,address});
          const previous=read.get(escrow,key).statement;
          checkProgress(JSON.parse(previous),statement);
          const saved=db.prepare(`UPDATE worker_quotes SET statement=?,checked=?,tracking=?
            WHERE escrow=? AND job=? AND tracking=1 AND statement IS ?`)
            .run(JSON.stringify(statement),Date.now(),+!statement.complete,escrow,key,previous);
          updated+=saved.changes;
        }catch(error){
          db.prepare('UPDATE worker_quotes SET checked=? WHERE escrow=? AND job=?').run(Date.now(),escrow,key);
          if([401,429].includes(error.status))break;
        }
      }
      return {requested:pending.length,updated};
    },
    report(selected){
      const rows=db.prepare('SELECT * FROM worker_quotes WHERE (? IS NULL OR job=?) ORDER BY rowid DESC').all(selected??null,selected??null);
      const jobs=rows.map(row=>{
        const attempts=calls.all(row.escrow,row.job).map(parseCall);
        const quote=JSON.parse(row.decision),settlement=JSON.parse(row.statement);
        if(quote)delete quote.policy;
        const knownCost=sum(attempts,'cost');
        const incomplete=Boolean(row.incomplete)||attempts.some(a=>a.cost===null);
        const compute=incomplete?null:knownCost;
        const closedLocally=!settlement&&!row.tracking&&(quote?.finalized===true||
          ['model-declined','policy-rejected','provider','invalid-proposal'].includes(quote?.reason));
        const net=incomplete?null:settlement?.complete?settlement.received-settlement.spent-compute:closedLocally?-compute:null;
        const retries=attempts.length-new Set(attempts.map(a=>a.phase)).size;
        return {job:row.job,escrow:row.escrow,status:settlement?.status??(row.tracking?'pending':quote?.reason??'unconfirmed'),
          quote,attempts,retries,compute,knownCost,incomplete,settlement,net,closed:Boolean(settlement?.complete||closedLocally),
          marginPercent:net!==null&&settlement?.received?Math.round(net*10000/settlement.received)/100:null};
      });
      const statements=jobs.map(job=>job.settlement).filter(Boolean);
      const closed=jobs.filter(job=>job.closed);
      const known=closed.filter(job=>job.net!==null);
      return {unit:'atomic USDC',jobs,totals:{received:sum(statements,'received'),spent:sum(statements,'spent'),
        held:sum(statements,'held'),returned:sum(statements,'returned'),knownCompute:sum(jobs,'knownCost'),
        unknownCosts:jobs.filter(job=>job.incomplete).length,closed:closed.length,measured:known.length,
        net:known.length&&known.length===closed.length?sum(known,'net'):null}};
    },
  };
}

export function earningsTable({jobs,totals:t}){
  const usdc=value=>value==null?'—':(value/1e6).toFixed(6);
  const columns=values=>values.map((value,i)=>String(value).padEnd([14,18,12,12,12,12,12,12,10][i])).join(' ');
  return [
    'SYNTRA  /  Worker earnings     USDC · local snapshots',
    'Received '+usdc(t.received)+'    Specialists '+usdc(t.spent)+'    Held '+usdc(t.held)+'    Returned '+usdc(t.returned),
    'Known compute '+usdc(t.knownCompute)+'    Unknown costs '+t.unknownCosts+'    Closed net '+usdc(t.net)+'    Measured '+t.measured+'/'+t.closed,
    '',
    columns(['Job','State','Quote','Expected','Received','Paid out','Compute','Net','Margin']),
    ...jobs.map(j=>columns([j.job.slice(0,12),j.status,usdc(j.quote?.price),usdc(j.quote?.profit),usdc(j.settlement?.received),
      usdc(j.settlement?.spent),usdc(j.compute),usdc(j.net),j.marginPercent==null?'—':j.marginPercent+'%'])),
    'Expected is estimated profit. Closed net requires complete cost records. — means unavailable.',
    'Use --sync for market receipts or --json for model calls, retries and forecasts.',
  ].join('\n');
}
