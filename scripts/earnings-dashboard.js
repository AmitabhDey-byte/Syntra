// A portable private report. No scripts, external assets, credentials or prompts.
const escape=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const money=value=>value==null?'—':(value/1e6).toFixed(6);
const tone=value=>value==null?'':value<0?'loss':'gain';
const stat=(label,value)=>`<div><dt>${label}</dt><dd>${money(value)}</dd></div>`;

function jobRow(row){
  const {settlement:s,quote:q,job,status,attempts,compute,net}=row;
  const kind=row.closed?'closed':s||status==='pending'?'open':'other';
  const metric=(label,value)=>`<span><small>${label}</small>${money(value)}</span>`;
  const calls=attempts.map(a=>`<li><b>${escape(a.phase)}</b> ${escape(a.model)} · ${escape(a.result)}
    · ${a.durationMs??'—'} ms · ${a.usage.input??'—'} input / ${a.usage.output??'—'} output / ${a.usage.thoughts??'—'} thinking
    · ${money(a.cost)} USDC</li>`).join('');
  return `<details class="${kind}"><summary>
    <span class="job"><b>${escape(job.slice(0,12))}…</b><small>${status==='break-even'?'Below cost floor':escape(status.replaceAll('-',' '))}</small></span>
    ${metric('Quote',q?.price)}${metric('Expected net',q?.profit)}${metric('Received',s?.received)}
    ${metric('Specialists',s?.spent)}${metric('Compute',compute)}
    <strong class="${tone(net)}"><small>Net</small>${money(net)}</strong>
    <span><small>Margin</small>${row.marginPercent==null?'—':row.marginPercent+'%'}</span>
    <i aria-hidden="true"></i></summary><article>
    <code>${escape(job)}</code>
    ${q?.forecast?`<p>Forecast · ${q.forecast.seconds}s including buffer · ${q.forecast.slots} available slots · ${q.forecast.remainingCalls} calls left at quote time</p>`:''}
    ${q?.floor!=null?`<p>Minimum viable bid ${money(q.floor)} · Estimated compute ${money(q.compute)} · Specialist allocation ${money(q.specialists)}</p>`:''}
    ${s?.committed?`<p>Committed ${money(s.committed)} · Still held ${money(s.held)} · Returned ${money(s.returned)}</p>`:''}
    ${s?.receipt?`<p>Market receipt <code>${escape(s.receipt)}</code></p>`:''}
    ${row.incomplete?'<p>Incomplete cost history. Profit is unavailable.</p>':''}
    ${calls?`<h3>Model calls · ${attempts.length} total · ${row.retries} retries</h3><ol>${calls}</ol>`:'<p>No local model calls recorded.</p>'}
    </article></details>`;
}

export function earningsDashboard({jobs,totals:t},{sample=false}={}){
  const closed=jobs.filter(j=>j.closed).length;
  const open=jobs.filter(j=>!j.closed&&(j.settlement||j.status==='pending')).length;
  const filters=[['all','All',jobs.length],['closed','Closed',closed],['open','In progress',open],['other','Other',jobs.length-open-closed]];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Syntra · Worker earnings</title>
<style>
:root{--ink:#161934;--muted:#555d74;--paper:#f6f6fa;--rule:#d9dbe6;--accent:#543eae;--good:#00675c;--bad:#ad3445}
*{box-sizing:border-box}body{margin:auto;max-width:1260px;padding:0 5% 4rem;color:var(--ink);background:var(--paper);font:16px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums}
header,.hero,.top{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
header{padding:24px 0;border-bottom:1px solid var(--rule);color:var(--muted);font-size:14px}
header b{display:flex;align-items:center;gap:10px;color:var(--ink);font-size:22px;letter-spacing:-1px}
svg{color:var(--accent)}h1,h2,h3,p,dd,dl{margin:0}h1{font-size:clamp(2rem,4vw,3.25rem);letter-spacing:-.06em;line-height:1.25;margin:8px 0}
h2{letter-spacing:-.04em}h3{font-size:15px;margin-top:16px}
.hero{margin:36px 0 24px}small,dt,footer{color:var(--muted)}small,dt{font-size:13px;display:block;font-weight:500}
.total{text-align:right}.total b{font-size:clamp(1.7rem,3.5vw,2.8rem);letter-spacing:-.04em}
.gain{color:var(--good)}.loss{color:var(--bad)}
dl{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));background:var(--ink);color:white;padding:28px 12px;border-radius:14px}
dl div{padding:0 16px;border-left:1px solid #454860}dl div:first-child{border:0}dt{color:#d2cff2}dd{font-size:clamp(1rem,1.75vw,1.45rem);font-weight:600;letter-spacing:-.03em;overflow-wrap:anywhere}
.top{margin:36px 0 14px}fieldset{margin:0;padding:0;border:0;display:flex;flex-wrap:wrap;gap:6px}
label{position:relative;display:flex;align-items:center;min-height:44px;padding:0 13px;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer}
input{position:absolute;opacity:0;width:1px;height:1px}
label:has(:checked){background:var(--accent);color:white}
label:has(:focus-visible),summary:focus-visible{outline:3px solid #2376dd;outline-offset:3px}
main:has(#closed:checked) details:not(.closed),main:has(#open:checked) details:not(.open),main:has(#other:checked) details:not(.other){display:none}
details{background:white;border:1px solid var(--rule);border-radius:10px;margin-bottom:8px}
summary{border-radius:10px;display:grid;grid-template-columns:1.5fr repeat(7,minmax(0,1fr)) 18px;align-items:center;gap:12px;padding:16px 18px;cursor:pointer;font-size:14px;list-style:none;overflow-wrap:anywhere}
summary::-webkit-details-marker{display:none}summary:hover,label:not(:has(:checked)):hover{background:#edeafa}
.job b,code{font:600 14px/1.5 ui-monospace,Consolas,monospace}.job small{text-transform:capitalize;color:var(--accent)}
i{justify-self:center;width:9px;height:9px;border-right:2px solid;border-bottom:2px solid;transform:rotate(45deg)}
details[open] i{transform:rotate(225deg)}article{border-top:1px solid var(--rule);padding:16px 20px;font-size:14px;overflow-wrap:anywhere}
p{margin:6px 0}ol{margin:4px 0;padding-left:20px}li{margin:8px 0}footer{margin-top:24px;font-size:14px;max-width:90ch}
@media(max-width:1040px){summary{grid-template-columns:repeat(4,minmax(0,1fr));position:relative;padding-right:32px}i{position:absolute;right:18px;top:26px}dl{grid-template-columns:repeat(3,minmax(0,1fr));row-gap:24px}dl div{border:0}}
@media(max-width:620px){summary,dl{grid-template-columns:repeat(2,minmax(0,1fr))}dl{padding:20px 4px}.total{text-align:left}.hero{margin-top:20px}label{padding:0 9px}.top{margin-top:24px}header{gap:6px}}
@media(prefers-reduced-motion:no-preference){summary,label{transition:background-color .15s}}
</style></head><body>
<header><b><svg width="29" height="29" viewBox="0 0 32 32" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="5"><path d="M29 7H10a5 5 0 0 0 0 10h12a5 5 0 0 1 0 10H3"/><path d="M16 1v30"/></svg>Syntra</b>
<span>${sample?'Synthetic example':'Private snapshot'} &nbsp; / &nbsp; Stellar Testnet &nbsp; / &nbsp; ${new Date().toISOString().slice(0,16).replace('T',' ')} UTC</span></header>
<main><div class="hero"><div><h1>Worker earnings</h1><small>USDC · ${t.measured} of ${t.closed} closed jobs have complete costs</small></div>
<div class="total"><small>Net on closed jobs</small><b class="${tone(t.net)}">${money(t.net)}</b></div></div>
<dl>${stat('Received',t.received)}${stat('Specialists paid',t.spent)}${stat('Known compute',t.knownCompute)}${stat('In escrow',t.held)}${stat('Returned',t.returned)}</dl>
<div class="top"><h2>Job ledger</h2><fieldset aria-label="Filter jobs">
${filters.filter(([, ,count])=>count).map(([id,name,count])=>`<label><input id="${id}" name="view" type="radio" ${id==='all'?'checked':''}>${name} · ${count}</label>`).join('')}</fieldset></div>
${jobs.map(jobRow).join('')||'<p>No worker activity recorded for this selection.</p>'}</main>
<footer>Expand a job for model calls and receipts. Expected net uses the rate card at bid time. Totals include all rows.
Net requires a complete settlement and local cost history. A dash means unavailable. ${t.unknownCosts} jobs have incomplete costs.
This snapshot stays offline. Refresh receipts with <code>--earnings --sync</code>.</footer></body></html>`;
}
