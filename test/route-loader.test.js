import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function loadRouteLoader() {
  const listeners = {};
  const screen = { hidden: true, attributes: {}, setAttribute(key, value) { this.attributes[key] = value; } };
  const context = {
    URL,
    document: {
      getElementById: id => id === 'page-loading' ? screen : null,
      addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    },
    performance: { now: () => 0, getEntriesByType: () => [] },
    location: new URL('https://syntra.test/rules'),
    addEventListener: () => {},
    setTimeout,
  };
  context.window = context;
  vm.runInNewContext(readFileSync('public/route-loader.js', 'utf8'), context);
  return { context, screen, listeners };
}

function clickLink(listeners, href) {
  const link = { href, download: false, target: '' };
  const event = {
    defaultPrevented: false, button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
    target: { closest: selector => selector === 'a[href]' ? link : null },
  };
  for (const handler of listeners.click || []) handler(event);
}

test('in-page hash links do not leave the loading overlay stuck', () => {
  const { context, screen, listeners } = loadRouteLoader();
  assert.equal(context.window.relayLoader.shouldShow(new URL('https://syntra.test/rules#settlement')), false);
  clickLink(listeners, 'https://syntra.test/rules#settlement');
  assert.equal(screen.hidden, true);
  assert.equal(context.window.relayLoader.shouldShow(new URL('https://syntra.test/rules?tab=proof#settlement')), true);
  clickLink(listeners, 'https://syntra.test/rules?tab=proof#settlement');
  assert.equal(screen.hidden, false);
});
