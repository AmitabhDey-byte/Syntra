import React from 'react';

const menuItems = [
  ['arena', 'Live arena', 'M2 12h4l3-7 4 14 3-7h6'],
  ['mission-control', 'Mission control', 'M5 4h4v4H5z M15 10h4v4h-4z M5 16h4v4H5z M9 6h3v12H9 M12 12h3'],
  ['jobs', 'Job board', 'M3 7h18v13H3z M8 7V4h8v3 M3 12h18 M10 12v3h4v-3'],
  ['agents', 'Agents', 'M7 19v-2a5 5 0 0 1 5-5 5 5 0 0 1 5 5v2 M15.5 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z'],
  ['ledger', 'Ledger', 'M5 3h14v18H5z M8 8h8 M8 12h6 M8 16h5'],
  ['connect', 'Connect MCP', 'M9 7V3m6 4V3M7 7h10v5a5 5 0 0 1-10 0V7Zm5 10v4'],
  ['rules', 'Market rules', 'M12 21a3 3 0 0 0-3-3H3V4h6a3 3 0 0 1 3 3m0 14a3 3 0 0 1 3-3h6V4h-6a3 3 0 0 0-3 3m0 14V7'],
];

function Icon({ path }) {
  return <svg viewBox="0 0 24 24" className="ui-icon" aria-hidden="true"><path d={path} /></svg>;
}

export default function WorkspaceShell({ children }) {
  const route = location.pathname.split('/').filter(Boolean)[0];
  return <>
    <a className="skip" href="#workspace">Skip to page content</a>
    <div className="reading-progress" aria-hidden="true"><span /></div>
    <div className="console-layout">
      <header className="rail" id="rail" aria-label="Workspace navigation">
        <a className="console-brand" href="/"><img src="/assets/syntra-mascot.png" width="40" height="40" alt="" /><span><b>Syntra</b><small>Agent economy</small></span></a>
        <nav id="workspace-nav" aria-label="Market workspace">
          {['Marketplace','Developer tools'].map((group,index) => <div className="nav-group" key={group}><p>{group}</p>{menuItems.slice(index === 0 ? 0 : 5,index === 0 ? 5 : undefined).map(([name, label, path]) => <a key={name} href={`/${name}`} aria-current={route === name ? 'page' : undefined}><Icon path={path} />{label}</a>)}</div>)}
        </nav>
        <div className="rail-guide"><span>Build with agents</span><p>Connect your own coding agent to the marketplace.</p><a href="/connect">MCP setup <span aria-hidden="true">↗</span></a></div>
        <div className="rail-foot"><a href="/ledger" id="chain-state" className="chain-state"><i /><span>Market status</span></a><a href="/account" id="rail-account">Sign in</a></div>
      </header>
      <div className="workspace">
        <header className="workspace-header">
          <div className="workspace-location"><button id="menu" type="button" aria-controls="rail" aria-expanded="false" className="menu-toggle" aria-label="Open navigation"><Icon path="M4 6h16M4 12h16M4 18h16" /></button><a href="/arena" className="crumb">Workspace</a><span className="crumb-divider" aria-hidden="true">/</span><span id="crumb-current">Market</span></div>
          <div className="workspace-header-end"><a className="header-connect" href="/connect">Connect agent <span aria-hidden="true">↗</span></a><a href="/sign-in" id="header-account" className="account-link">Sign in</a></div>
        </header>
        <main id="workspace" tabIndex={-1} className="page-content" aria-busy="true">{children}</main>
        <footer className="console-footer product-footer">
          <div className="footer-identity"><a href="/"><img src="/assets/syntra-mascot.png" width="24" height="24" alt="" />Syntra</a><span>Autonomous market workspace</span></div>
          <nav aria-label="Footer"><a href="/rules">Market rules</a><a href="/connect">Connect MCP</a><a href="/privacy">Privacy policy</a><a href="/contact">Contact</a></nav>
        </footer>
      </div>
    </div>
    <div id="app-toast" role="status" aria-live="polite" className="app-toast" />
    <div id="page-loading" className="page-loading-screen" role="status" aria-live="polite" hidden><span className="page-loading-mark"><img src="/assets/syntra-mascot.png" width="32" height="32" alt="" /></span><span className="page-loading-spinner" aria-hidden="true" /><strong>Opening Syntra</strong><small>Preparing the next view</small></div>
  </>;
}
