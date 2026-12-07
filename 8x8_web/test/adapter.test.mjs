/* Verifies the browser fetch adapter (site/app.js makeApi) maps the 8x8-ui `api` contract to the
   right /api/* requests and parses responses. Loads makeApi without a DOM by stubbing globals. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Load makeApi from site/app.js in a sandbox with stubbed fetch + a no-op createApp.
function loadAdapter() {
  const calls = [];
  const sandbox = {
    console,
    document: { getElementById: () => ({}) },
    fetch: async (url, init) => {
      calls.push({ url, init });
      // echo a shape appropriate to the call so .json() parsing is exercised
      const payload = /\/categories/.test(url) ? ['emoji'] :
        /\/search/.test(url) ? { iconsCount: 0, icons: [] } :
        /\/category-details/.test(url) ? { iconsCount: 0 } :
        /\/icons/.test(url) ? [] : { ok: true };
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    Response
  };
  sandbox.window = { ESP8x8: { createApp: () => ({}) } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(join(root, 'site', 'app.js'), 'utf8'), sandbox, { filename: 'site/app.js' });
  return { api: sandbox.window.makeApi('/api'), calls };
}

test('getCategoryIcons -> GET /api/icons with inclusive range', async () => {
  const { api, calls } = loadAdapter();
  await api.getCategoryIcons('letters & numbers', 20, 39);
  assert.equal(calls.at(-1).url, '/api/icons?category=letters%20%26%20numbers&start=20&end=39');
});

test('search -> GET /api/search with encoded query (category optional)', async () => {
  const { api, calls } = loadAdapter();
  await api.search('happy face', '', 0, 19);
  assert.equal(calls.at(-1).url, '/api/search?query=happy%20face&category=&start=0&end=19');
});

test('getCurrentIcon -> GET /api/current', async () => {
  const { api, calls } = loadAdapter();
  await api.getCurrentIcon();
  assert.equal(calls.at(-1).url, '/api/current');
});

test('setIcon -> POST /api/set { iconRef }', async () => {
  const { api, calls } = loadAdapter();
  await api.setIcon('mona');
  const c = calls.at(-1);
  assert.equal(c.url, '/api/set');
  assert.equal(c.init.method, 'POST');
  assert.deepEqual(JSON.parse(c.init.body), { iconRef: 'mona' });
});

test('brightness -> POST with correct body (0 = off)', async () => {
  const { api, calls } = loadAdapter();
  await api.setBrightness(0);
  assert.deepEqual(JSON.parse(calls.at(-1).init.body), { brightness: 0 });
  await api.setBrightness(2);
  assert.deepEqual(JSON.parse(calls.at(-1).init.body), { brightness: 2 });
});

test('setSchedule -> POST /api/schedule { wakeMinute, sleepMinute, refreshMinute, timezone }', async () => {
  const { api, calls } = loadAdapter();
  await api.setSchedule(480, 1320, 30, 'EST5EDT,M3.2.0,M11.1.0');
  const c = calls.at(-1);
  assert.equal(c.url, '/api/schedule');
  assert.equal(c.init.method, 'POST');
  assert.deepEqual(JSON.parse(c.init.body), { wakeMinute: 480, sleepMinute: 1320, refreshMinute: 30, timezone: 'EST5EDT,M3.2.0,M11.1.0' });
});

test('non-ok response rejects with the body text', async () => {
  const calls = [];
  const sandbox = { console, document: { getElementById: () => ({}) }, Response,
    fetch: async () => new Response('Icon not found: x', { status: 404 }) };
  sandbox.window = { ESP8x8: { createApp: () => ({}) } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(join(root, 'site', 'app.js'), 'utf8'), sandbox, { filename: 'site/app.js' });
  await assert.rejects(sandbox.window.makeApi('/api').setIcon('x'), /Icon not found/);
});
