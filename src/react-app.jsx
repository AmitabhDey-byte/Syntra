import React, { Component, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import LandingPage from './LandingPage.jsx';
import WorkspaceShell from './WorkspaceShell.jsx';
import { mountConsole } from './console.js';
import { htmlToReact } from './react-markup.js';

function loadClientScript(source, type = 'text/javascript') {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timeout = setTimeout(() => {
      script.remove();
      reject(new Error(`Loading ${source} timed out.`));
    }, 5000);
    script.src = source;
    script.type = type;
    script.onload = () => { clearTimeout(timeout); resolve(); };
    script.onerror = () => { clearTimeout(timeout); reject(new Error(`Could not load ${source}.`)); };
    document.body.append(script);
  });
}

class AppErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: false };
  }
  static getDerivedStateFromError() { return { error: true }; }
  render() {
    if (this.state.error) {
      return <section className="status-panel" role="alert"><div className="status-panel-content">
        <p className="eyebrow">Temporary issue</p><h1>This page could not be rendered.</h1>
        <p>Reload Syntra to try again.</p><button className="ui-button primary" onClick={() => location.reload()}>Reload page</button>
      </div></section>;
    }
    return this.props.children;
  }
}

function WorkspaceMarkup({ pageDocument, slots }) {
  return useMemo(() => htmlToReact(pageDocument.markup, slots, `page-${pageDocument.revision}`), [pageDocument, slots]);
}

function ConsoleApp() {
  const [pageDocument, setPageDocument] = useState({ markup: '<div class="page-wait" role="status">Opening Syntra…</div>', revision: 0 });
  const [slots, setSlots] = useState({});

  useEffect(() => {
    const view = document.getElementById('workspace');
    const selector = '.workspace-reel,.marketplace-hero,.auth-layout,.profile-hero,.spectator-page,.status-panel';
    if (!view) return;
    const roots = [...(view.matches(selector) ? [view] : []), ...view.querySelectorAll(selector)];
    roots.forEach(root => window.RelayMarketReel?.mount(root));
  }, [pageDocument, slots]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(async () => {
      if (cancelled) return;
      const effects = Promise.allSettled([loadClientScript('/market-reel.js'), loadClientScript('/route-loader.js')]);
      const mountPromise = mountConsole({
        renderMarkup(nextMarkup) {
          flushSync(() => {
            setSlots({});
            setPageDocument(current => ({ markup: nextMarkup, revision: current.revision + 1 }));
          });
        },
        renderSlot(id, html) {
          flushSync(() => setSlots(current => ({ ...current, [id]: html })));
        },
      });
      Promise.resolve(mountPromise).then(() => {
        if (!cancelled) return effects.then(() => {
          void window.relayLoader?.complete();
          const root = document.getElementById('workspace');
          root?.querySelectorAll('.workspace-reel,.marketplace-hero,.auth-layout,.profile-hero,.spectator-page,.status-panel')
            .forEach(element => window.RelayMarketReel?.mount(element));
          return loadClientScript('/scroll.js');
        });
      }).catch(error => console.error('[Syntra] Workspace effects failed to initialize.', error));
    });
    return () => { cancelled = true; };
  }, []);

  return <AppErrorBoundary><WorkspaceMarkup pageDocument={pageDocument} slots={slots} /></AppErrorBoundary>;
}

function LandingApp() {
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await loadClientScript('/route-loader.js');
        void window.relayLoader?.complete();
        await loadClientScript('/story-loader.js');
        await loadClientScript('/mission.js');
        await loadClientScript('/story.js?v=3', 'module');
      } catch (error) {
        if (!cancelled) console.error('[Syntra] Botanical scene effects failed to initialize.', error);
      }
    })();
    return () => { cancelled = true; };
  }, []);
  return <AppErrorBoundary><LandingPage /></AppErrorBoundary>;
}

const workspaceRoot = document.getElementById('workspace-root');
const rootElement = workspaceRoot || document.getElementById('landing-root');
if (!rootElement) throw new Error('Syntra React root is missing.');
createRoot(rootElement).render(workspaceRoot ? <WorkspaceShell><ConsoleApp /></WorkspaceShell> : <LandingApp />);
