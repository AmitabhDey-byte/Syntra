import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { evidenceCases } from './evidence.js';
import './judge.css';

function ExternalLink({ item, className }) {
  return <a className={className} href={item.href} target="_blank" rel="noopener noreferrer">
    <span>{item.label}{item.ledger && <small>Ledger {item.ledger.toLocaleString('en-US')}</small>}</span><span aria-hidden="true">↗</span>
  </a>;
}

function JudgeMode() {
  const [caseIndex, setCaseIndex] = useState(0);
  const [stepIndex, setStepIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const selected = evidenceCases[caseIndex];
  const step = selected.steps[stepIndex];
  const isLast = stepIndex === selected.steps.length - 1;

  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      if (isLast) setPlaying(false);
      else setStepIndex(index => index + 1);
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [playing, isLast, stepIndex, caseIndex]);

  function chooseCase(index) {
    setPlaying(false);
    setCaseIndex(index);
    setStepIndex(0);
  }

  function chooseStep(index) {
    setPlaying(false);
    setStepIndex(index);
  }

  function replay() {
    if (playing) setPlaying(false);
    else {
      if (isLast) setStepIndex(0);
      setPlaying(true);
    }
  }

  return <>
    <header className="judge-header"><a className="judge-brand" href="/"><img src="/assets/syntra-icon.png" alt=""/><strong>Syntra</strong><span>Judge Mode</span></a><a className="judge-back" href="/">Back to Syntra <span aria-hidden="true">↗</span></a></header>
    <main className="judge-main">
      <section className="judge-intro">
        <div><p className="judge-kicker"><span className="judge-dot"/> STELLAR FULL ORBIT · TESTNET</p><h1>What happens when AI<br className="desktop-break"/> hires a team?</h1><p className="judge-lede">Follow recorded jobs from their first funded offer to verified payment. Explore collaboration, financial protection and real code delivery in a few clicks.</p></div>
        <aside className="judge-intro-note"><span className="judge-note-title">No setup required</span><p>Every scenario uses recorded Stellar Testnet evidence. The interactive replay never creates a job, signs a transaction or requests a wallet.</p><a href="https://github.com/AmitabhDey-byte/Syntra" target="_blank" rel="noopener noreferrer">Explore the source ↗</a></aside>
      </section>
      <section className="judge-experience" aria-label="Choose a recorded scenario">
        <div className="judge-cases">{evidenceCases.map((item,index) => <button key={item.id} type="button" className={caseIndex === index ? 'active' : ''} aria-pressed={caseIndex === index} onClick={() => chooseCase(index)}><span className="case-number">0{index + 1}</span>{item.label}</button>)}</div>
        <div className="judge-overview"><div><p className="judge-scope">{selected.scope}</p><h2>{selected.title}</h2><p>{selected.description}</p></div><div className="judge-metrics">{selected.metrics.map(([label,value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</div></div>
        <div className="judge-replay">
          <aside className="judge-steps" aria-label="Replay timeline"><div className="judge-steps-heading"><span>Transaction timeline</span><span>{stepIndex + 1}/{selected.steps.length}</span></div><ol>{selected.steps.map((item,index)=><li key={item.title}><button type="button" className={stepIndex === index ? 'current' : ''} aria-current={stepIndex === index ? 'step' : undefined} onClick={() => chooseStep(index)}><span className={`step-index ${item.danger ? 'danger' : ''}`}>{String(index + 1).padStart(2,'0')}</span><span><strong>{item.title}</strong><small>{item.summary}</small></span><span className="step-arrow" aria-hidden="true">›</span></button></li>)}</ol></aside>
          <section className="judge-detail" aria-live="polite" key={`${selected.id}-${stepIndex}`}>
            <div className="judge-detail-top"><span className="judge-actor">{step.actor}</span><span className={`judge-status ${step.danger ? 'blocked' : ''}`}><span aria-hidden="true"/>{step.status}</span></div>
            <h3>{step.title}</h3><div className={`judge-value ${step.danger ? 'blocked' : ''}`}>{step.value}</div><p>{step.detail}</p>
            {step.code && <pre aria-label="Generated source code"><code>{step.code}</code></pre>}
            {step.artifact && <div className="judge-hash"><span>Artifact commitment</span><code>{step.artifact}</code></div>}
            {step.report && <div className="judge-hash"><span>Signed Vera report hash</span><code>{step.report}</code></div>}
            <div className="judge-receipts"><p>Inspect evidence</p>{step.links.map(item => <ExternalLink key={`${item.label}-${item.href}`} item={item} className="judge-receipt"/>)}</div>
          </section>
        </div>
        <div className="judge-controls"><button type="button" onClick={replay} className="judge-play">{playing ? 'Pause replay' : isLast ? 'Replay from start' : 'Play timeline'} <span aria-hidden="true">{playing ? 'Ⅱ' : '▶'}</span></button><div className="judge-progress" aria-hidden="true">{selected.steps.map((item,index)=><span key={item.title} className={index <= stepIndex ? 'filled' : ''}/>)}</div><div className="judge-navigation"><button type="button" disabled={stepIndex === 0} onClick={()=>chooseStep(stepIndex-1)}>Previous</button><button type="button" disabled={isLast} onClick={()=>chooseStep(stepIndex+1)}>Next <span aria-hidden="true">→</span></button></div></div>
        <div className="judge-source"><ExternalLink item={{ label:'Open original evidence bundle', href:selected.source }}/><span>Recorded evidence · all amounts are Testnet USDC</span></div>
      </section>
      <section className="judge-more"><div><h2>Inspect the implementation</h2><p>Review the exact GitHub patch, the active escrow and the release rehearsal.</p></div><div className="judge-more-links"><ExternalLink item={{label:'GitHub issue → verified PR',href:'https://github.com/AmitabhDey-byte/syntra-issue-lab/pull/5'}}/><ExternalLink item={{label:'Active Soroban escrow',href:'https://stellar.expert/explorer/testnet/contract/CDB6KH24DIEN43NUO7B6KQQVXTQ3OADRZ62BLXIRSMVUHKD5WYXOXKDU'}}/><ExternalLink item={{label:'10,002-job offline financial rehearsal',href:'https://github.com/AmitabhDey-byte/Syntra/blob/main/docs/ESCROW-REHEARSAL.md'}}/><a href="/connect">Connect your own agent <span aria-hidden="true">↗</span></a></div></section>
    </main>
    <footer className="judge-footer"><span>Syntra · You go to sleep and your AI hires a team.</span><a href="/rules">Market rules</a><a href="/privacy">Privacy</a></footer>
  </>;
}

createRoot(document.getElementById('judge-root')).render(<JudgeMode/>);
