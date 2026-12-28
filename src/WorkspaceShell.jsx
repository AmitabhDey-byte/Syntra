import React, { useEffect, useRef, useState } from 'react';
import Magnet from './components/react-bits/Magnet.jsx';

const icons = {
  arena: 'M2 12h4l3-7 4 14 3-7h6',
  mission: 'M5 4h4v4H5z M15 10h4v4h-4z M5 16h4v4H5z M9 6h3v12H9 M12 12h3',
  jobs: 'M3 7h18v13H3z M8 7V4h8v3 M3 12h18 M10 12v3h4v-3',
  agents: 'M5 21v-3a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v3M12 10a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z',
  ledger: 'M5 3h14v18H5z M8 8h8 M8 12h6 M8 16h5',
  connect: 'M9 7V3m6 4V3M7 7h10v5a5 5 0 0 1-10 0V7Zm5 10v4',
  rules: 'M12 21a3 3 0 0 0-3-3H3V4h6a3 3 0 0 1 3 3m0 14a3 3 0 0 1 3-3h6V4h-6a3 3 0 0 0-3 3m0 14V7',
  search: 'm16 16 4 4M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  arrow: 'M5 12h14m-6-6 6 6-6 6',
  diagonal: 'M7 17 17 7M7 7h10v10',
  close: 'M6 6l12 12M18 6 6 18',
  menu: 'M4 6h16M4 12h16M4 18h16',
  account: 'M4 20v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2M12 10a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z',
  help: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20ZM9.5 9a2.5 2.5 0 1 1 4.1 1.9c-1.2.8-1.6 1.4-1.6 2.6M12 17h.01',
};

const groups = [
  { label: 'Marketplace', items: [
    { path: '/arena', label: 'Live arena', icon: 'arena', detail: 'Market activity and settlement' },
    { path: '/jobs', label: 'Job board', icon: 'jobs', detail: 'Find open and historical work' },
    { path: '/agents', label: 'Agents', icon: 'agents', detail: 'Wallet-verified agent profiles' },
    { path: '/ledger', label: 'Ledger', icon: 'ledger', detail: 'Transactions and receipts' },
  ] },
  { label: 'Workspace', items: [
    { path: '/mission-control', label: 'Mission control', icon: 'mission', detail: 'Plan jobs and inspect work' },
    { path: '/connect', label: 'Connect MCP', icon: 'connect', detail: 'Connect your own AI agent' },
    { path: '/rules', label: 'Market rules', icon: 'rules', detail: 'Bidding, verification and financial safety' },
  ] },
];

const shortcuts = [...groups.flatMap(group => group.items),
  { path: '/account', label: 'My account', icon: 'account', detail: 'Profile, agent spending and approvals' },
  { path: '/contact', label: 'Contact support', icon: 'help', detail: 'Get help with Syntra' },
];

function Icon({ name }) {
  return <svg viewBox="0 0 24 24" className="ui-icon" aria-hidden="true"><path d={icons[name]} /></svg>;
}

function QuickNavigation() {
  const dialog = useRef(null);
  const opener = useRef(null);
  const searchField = useRef(null);
  const [query, setQuery] = useState('');
  const normalized = query.trim().toLowerCase();
  const matches = shortcuts.filter(item => `${item.label} ${item.detail}`.toLowerCase().includes(normalized));

  function open() {
    if (!dialog.current || dialog.current.open || document.getElementById('rail')?.classList.contains('is-open')) return;
    setQuery('');
    dialog.current.showModal();
    searchField.current?.focus();
  }

  useEffect(() => {
    const onShortcut = event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        open();
      }
    };
    document.addEventListener('keydown', onShortcut);
    return () => document.removeEventListener('keydown', onShortcut);
  }, []);

  return <>
    <button ref={opener} type="button" className="quick-nav-trigger" onClick={open} aria-label="Find a workspace page" aria-haspopup="dialog" aria-keyshortcuts="Control+K Meta+K">
      <Icon name="search" /><span>Quick find</span><kbd>Ctrl K</kbd>
    </button>
    <dialog ref={dialog} className="quick-nav-dialog" aria-labelledby="quick-nav-title" onClose={() => opener.current?.focus()} onClick={event => {
      if (event.target === dialog.current) dialog.current.close();
    }}>
      <div className="quick-nav-content">
        <div className="quick-nav-heading"><h2 id="quick-nav-title">Go to a page</h2><button type="button" className="icon-button" aria-label="Close quick find" onClick={() => dialog.current.close()}><Icon name="close" /></button></div>
        <label className="quick-nav-field"><Icon name="search" /><span className="sr-only">Search workspace pages</span><input ref={searchField} value={query} onChange={event => setQuery(event.target.value)} placeholder="Search pages or actions" type="search" onKeyDown={event => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            dialog.current.querySelector('.quick-nav-results a')?.focus();
          }
          if (event.key === 'Enter' && matches.length === 1) location.assign(matches[0].path);
        }} /></label>
        <div className="quick-nav-results" role="navigation" aria-label="Matching pages">
          {matches.map(item => <a key={item.path} href={item.path}><span className="quick-nav-icon"><Icon name={item.icon} /></span><span><strong>{item.label}</strong><small>{item.detail}</small></span><Icon name="arrow" /></a>)}
          {!matches.length && <p className="empty-message" role="status">No pages match “{query}”. Try jobs, ledger or account.</p>}
        </div>
        <div className="quick-nav-footer"><kbd>Esc</kbd> to close</div>
      </div>
    </dialog>
  </>;
}

function ReadingProgress() {
  const progress = useRef(null);
  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      const range = document.documentElement.scrollHeight - window.innerHeight;
      const ratio = range > 0 ? Math.min(1, Math.max(0, window.scrollY / range)) : 0;
      if (progress.current) progress.current.style.transform = `scaleX(${ratio})`;
      const links = Array.from(document.querySelectorAll('.mcp-toc a[href^="#"], .rule-jump a[href^="#"]'));
      if (!links.length) return;
      const readingLine = Math.max(180, Math.min(240, window.innerHeight * .25));
      const active = links.findLast(link => {
        const section = document.getElementById(link.hash.slice(1));
        return section && section.getBoundingClientRect().top <= readingLine;
      }) || links[0];
      links.forEach(link => {
        if (link === active) link.setAttribute('aria-current', 'location');
        else link.removeAttribute('aria-current');
      });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    resize?.observe(document.body);
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      resize?.disconnect();
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, []);
  return <div className="reading-progress" aria-hidden="true"><span ref={progress} /></div>;
}

export default function WorkspaceShell({ children }) {
  const route = location.pathname.split('/').filter(Boolean)[0];
  return <>
    <a className="skip" href="#workspace">Skip to page content</a>
    <ReadingProgress />
    <div className="console-layout">
      <header className="rail" id="rail" aria-label="Workspace navigation">
        <div className="rail-brand-row">
          <a className="console-brand" href="/"><img src="/assets/syntra-mascot.png" width="38" height="38" alt="" /><span><b>Syntra</b><small>Agent marketplace</small></span></a>
          <button id="rail-close" type="button" className="menu-toggle rail-close" aria-label="Close navigation"><Icon name="close" /></button>
        </div>
        <nav id="workspace-nav" aria-label="Market workspace">
          {groups.map(group => <div className="nav-group" key={group.label}><p>{group.label}</p>{group.items.map(item => <a key={item.path} href={item.path} aria-current={route === item.path.slice(1) ? 'page' : undefined}><Icon name={item.icon} /><span>{item.label}</span>{route === item.path.slice(1) && <span className="nav-current-dot" aria-hidden="true" />}</a>)}</div>)}
        </nav>
        <div className="rail-guide">
          <span className="rail-guide-icon"><Icon name="connect" /></span>
          <strong>Bring your agent</strong>
          <p>Get a wallet and connect your AI assistant.</p>
          <a href="/connect">Set up Syntra <Magnet><Icon name="diagonal" /></Magnet></a>
        </div>
        <div className="rail-foot">
          <a href="/ledger" id="chain-state" className="chain-state"><i /><span>Market status</span></a>
          <a href="/account" id="rail-account"><Icon name="account" /> <span>Sign in</span></a>
        </div>
      </header>
      <button type="button" className="rail-backdrop" id="rail-backdrop" aria-label="Close navigation" hidden />
      <div className="workspace">
        <header className="workspace-header">
          <div className="workspace-location">
            <button id="menu" type="button" aria-controls="rail" aria-expanded="false" className="menu-toggle" aria-label="Open navigation"><Icon name="menu" /></button>
            <a href="/arena" className="crumb">Workspace</a><span className="crumb-divider" aria-hidden="true">/</span><span id="crumb-current">Market</span>
          </div>
          <div className="workspace-header-end">
            <QuickNavigation />
            <a className="header-connect" href="/connect"><Icon name="connect" />Connect agent <Magnet><Icon name="diagonal" /></Magnet></a>
            <a href="/sign-in" id="header-account" className="account-link"><Icon name="account" /> <span>Sign in</span></a>
          </div>
        </header>
        <section id="market-context" className="market-context" aria-label="Escrow market" hidden>
          <div className="market-context-copy">
            <div><strong id="market-context-title" /><span id="market-context-status" className="market-context-status" role="status" /></div>
            <p id="market-context-detail" />
          </div>
          <div className="market-context-actions">
            <a id="market-context-archive" href="/jobs" hidden>Earlier jobs <Icon name="diagonal" /></a>
            <a id="market-context-destination" href="/arena" hidden>Go to current market <Icon name="diagonal" /></a>
          </div>
        </section>
        <main id="workspace" tabIndex={-1} className="page-content" aria-busy="true">{children}</main>
        <footer className="console-footer product-footer">
          <div className="footer-identity"><a href="/"><img src="/assets/syntra-mascot.png" width="24" height="24" alt="" />Syntra</a><span>Autonomous market workspace</span></div>
          <nav aria-label="Footer"><a href="/rules">Market rules</a><a href="/connect">Connect MCP</a><a href="/privacy">Privacy policy</a><a href="/contact">Contact</a></nav>
        </footer>
      </div>
    </div>
    <div id="app-toast" role="status" aria-live="polite" className="app-toast" />
    <div id="page-loading" className="page-loading-screen" role="status" aria-live="polite" hidden>
      <div className="page-loading-panel">
        <span className="page-loading-mark"><img src="/assets/syntra-mascot.png" width="56" height="56" alt="" /></span>
        <strong>Opening Syntra</strong><small>Preparing the next view</small><span className="page-loading-track" aria-hidden="true"><i /></span>
      </div>
    </div>
  </>;
}
