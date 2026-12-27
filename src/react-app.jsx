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
  return useMemo(() => pageDocument.element ?? htmlToReact(pageDocument.markup, slots, `page-${pageDocument.revision}`), [pageDocument, slots]);
}

function WorkspaceLoading() {
  return <div className="page-loader"><div className="page-wait" role="status"><span className="wait-indicator" aria-hidden="true" />Opening Syntra…</div>
    <div className="skeleton-layout" aria-hidden="true"><div className="skeleton skeleton-heading" /><div className="skeleton skeleton-copy" /><div className="skeleton-panel"><div className="skeleton skeleton-row" /><div className="skeleton skeleton-row" /><div className="skeleton skeleton-row" /></div></div>
  </div>;
}

function ConsoleApp() {
  const [pageDocument, setPageDocument] = useState({ element: <WorkspaceLoading />, revision: 0 });
  const [slots, setSlots] = useState({});

  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(async () => {
      if (controller.signal.aborted) return;
      const effects = Promise.allSettled([loadClientScript('/route-loader.js')]);
      const mountPromise = mountConsole({
        signal: controller.signal,
        renderPage(element) {
          flushSync(() => setPageDocument(current => ({ element, revision: current.revision })));
        },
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
        if (!controller.signal.aborted) return effects.then(() => {
          if (controller.signal.aborted) return;
          void window.relayLoader?.complete();
          return loadClientScript('/scroll.js');
        });
      }).catch(error => console.error('[Syntra] Workspace effects failed to initialize.', error));
    });
    return () => controller.abort();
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
