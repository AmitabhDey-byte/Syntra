import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));

test('workspace HTML and its versioned assets come from the same Vercel deployment', () => {
  for (const route of ['/arena', '/mission-control', '/jobs', '/jobs/:path*', '/agents', '/agents/:path*',
    '/ledger', '/ledger/:path*', '/account', '/account/:path*', '/sign-in', '/connect']) {
    const rewrite = config.rewrites.find(rule => rule.source === route);
    assert.equal(rewrite?.destination, '/console.html', route);
  }
  assert.ok(config.rewrites.every(rule => !rule.source.startsWith('/assets')));
});

test('the split deployment keeps API and MCP traffic on the same market backend', () => {
  const rewrite = source => new URL(config.rewrites.find(rule => rule.source === source).destination);
  const api = rewrite('/api/:path*');
  assert.equal(api.pathname, '/api/:path*');
  assert.equal(rewrite('/mcp').origin, api.origin);
  assert.equal(rewrite('/mcp').pathname, '/mcp');
  assert.equal(rewrite('/workflows/:path*').origin, api.origin);
});

test('startup recovery appears only when the app has not replaced its initial loader', () => {
  const script = readFileSync(new URL('../public/workspace-startup.js', import.meta.url), 'utf8');
  const fallback = {};
  for (const appMounted of [true, false]) {
    let showRecovery;
    let replacement;
    const loading = { isConnected: true, replaceWith: node => { replacement = node; } };
    const elements = {
      'workspace-starting': loading,
      'workspace-start-failed': { content: { cloneNode: deep => { assert.equal(deep, true); return fallback; } } },
    };
    runInNewContext(script, {
      document: { getElementById: id => elements[id] },
      setTimeout: (callback, delay) => { assert.equal(delay, 15_000); showRecovery = callback; },
    });
    loading.isConnected = !appMounted;
    showRecovery();
    assert.equal(replacement, appMounted ? undefined : fallback);
  }
});
