/* Exercises the Pages Functions against a real SQLite DB (via node:sqlite, shimmed to the D1 API)
   and a stubbed Lambda fetch. Run: npm test  (uses node --test --experimental-sqlite). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { onRequestGet as categories } from '../functions/api/categories.js';
import { onRequestGet as categoryDetails } from '../functions/api/category-details.js';
import { onRequestGet as icons } from '../functions/api/icons.js';
import { onRequestGet as search } from '../functions/api/search.js';
import { onRequestGet as current } from '../functions/api/current.js';
import { onRequestPost as setIcon } from '../functions/api/set.js';
import { onRequestPost as power } from '../functions/api/power.js';
import { onRequestPost as brightness } from '../functions/api/brightness.js';
import { onRequestPost as schedule } from '../functions/api/schedule.js';

// Minimal `icons` table DDL — mirrors 8x8_icons/schema.sql (the live catalog schema). Inlined so the
// test is self-contained (no cross-repo file read). Indexes are perf-only and irrelevant to the unit
// test, so they're omitted here.
const ICONS_DDL = `CREATE TABLE icons (
  file         TEXT PRIMARY KEY,
  id           INTEGER,
  name         TEXT NOT NULL,
  name_lower   TEXT NOT NULL,
  category     TEXT NOT NULL,
  is_animation INTEGER NOT NULL DEFAULT 0,
  body         TEXT NOT NULL
);`;

// --- D1 shim over node:sqlite (matches the subset the Functions use) --------------------------
function makeD1(db) {
  return {
    prepare(sql) {
      const stmt = db.prepare(sql);
      let bound = [];
      const api = {
        bind(...args) { bound = args; return api; },
        all() { return { results: stmt.all(...bound) }; },
        first() { const r = stmt.get(...bound); return r === undefined ? null : r; },
        run() { stmt.run(...bound); return {}; }
      };
      return api;
    }
  };
}

function seedDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(ICONS_DDL);
  const body = JSON.stringify({ icons: [[[null]]], delays: [] });
  const rows = [
    ['10050.json', 10050, 'mona', 'mona', 'emoji', 1],
    ['10009.json', 10009, 'Herz', 'herz', 'emoji', 0],
    ['10018.json', 10018, 'sad smiley', 'sad smiley', 'emoji', 0],
    ['104.json', 104, 'Cocktail', 'cocktail', 'food', 0],
    ['10550.json', 10550, 'Bacon', 'bacon', 'food', 0],
    ['10102.json', 10102, 'lakers', 'lakers', 'sport', 0],
    ['999.json', 999, 'mona lisa', 'mona lisa', 'sport', 0]
  ];
  const ins = db.prepare('INSERT INTO icons (file,id,name,name_lower,category,is_animation,body) VALUES (?,?,?,?,?,?,?)');
  for (const r of rows) ins.run(r[0], r[1], r[2], r[3], r[4], r[5], body);
  return db;
}

const env = () => ({ DB: makeD1(seedDb()), BACKEND_URL: 'https://backend.example/api', BACKEND_API_KEY: 'secret-key' });
const req = (url, init) => new Request(url, init);
const bodyOf = async (resp) => JSON.parse(await resp.text());

test('GET /api/categories -> sorted distinct', async () => {
  const resp = await categories({ env: env() });
  assert.deepEqual(await bodyOf(resp), ['emoji', 'food', 'sport']);
});

test('GET /api/category-details -> count', async () => {
  const resp = await categoryDetails({ request: req('https://x/api/category-details?category=emoji'), env: env() });
  assert.deepEqual(await bodyOf(resp), { iconsCount: 3 });
});

test('GET /api/category-details without category -> 400', async () => {
  const resp = await categoryDetails({ request: req('https://x/api/category-details'), env: env() });
  assert.equal(resp.status, 400);
});

test('GET /api/icons -> inclusive slice, parsed icon shape', async () => {
  const resp = await icons({ request: req('https://x/api/icons?category=emoji&start=0&end=1'), env: env() });
  const list = await bodyOf(resp);
  assert.equal(list.length, 2);                          // end inclusive
  assert.equal(typeof list[0].body, 'object');           // body parsed back to object
  assert.equal(list[0].isAnimation, list[0].name === 'mona'); // boolean, not 0/1
  assert.ok(list.every((i) => i.category === 'emoji'));
});

test('GET /api/icons paging offset', async () => {
  const resp = await icons({ request: req('https://x/api/icons?category=emoji&start=2&end=2'), env: env() });
  const list = await bodyOf(resp);
  assert.equal(list.length, 1);
});

test('GET /api/search -> count + matches (all categories)', async () => {
  const resp = await search({ request: req('https://x/api/search?query=mona&category=&start=0&end=19'), env: env() });
  const out = await bodyOf(resp);
  assert.equal(out.iconsCount, 2);                       // "mona" + "mona lisa"
  assert.ok(out.icons.every((i) => i.name.toLowerCase().includes('mona')));
});

test('GET /api/search scoped to a category', async () => {
  const resp = await search({ request: req('https://x/api/search?query=mona&category=sport&start=0&end=19'), env: env() });
  const out = await bodyOf(resp);
  assert.equal(out.iconsCount, 1);                       // only "mona lisa" in sport
  assert.equal(out.icons[0].name, 'mona lisa');
});

// --- Lambda proxy routes (stub global.fetch) --------------------------------------------------
function withFetchStub(fn) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ ok: true, echo: init && init.body ? JSON.parse(init.body) : null }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return Promise.resolve(fn(calls)).finally(() => { globalThis.fetch = orig; });
}

test('GET /api/current proxies ?current=1 with X-Api-Key', async () => {
  await withFetchStub(async (calls) => {
    const resp = await current({ env: env() });
    assert.equal(resp.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://backend.example/api?current=1');
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.headers['X-Api-Key'], 'secret-key');
  });
});

test('POST /api/set forwards { iconRef }', async () => {
  await withFetchStub(async (calls) => {
    const resp = await setIcon({ request: req('https://x/api/set', { method: 'POST', body: JSON.stringify({ iconRef: 'mona' }) }), env: env() });
    assert.equal(resp.status, 200);
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].init.body), { iconRef: 'mona' });
    assert.equal(calls[0].init.headers['X-Api-Key'], 'secret-key');
  });
});

test('POST /api/set without iconRef -> 400, no proxy', async () => {
  await withFetchStub(async (calls) => {
    const resp = await setIcon({ request: req('https://x/api/set', { method: 'POST', body: '{}' }), env: env() });
    assert.equal(resp.status, 400);
    assert.equal(calls.length, 0);
  });
});

test('POST /api/power validates value', async () => {
  await withFetchStub(async (calls) => {
    const bad = await power({ request: req('https://x/api/power', { method: 'POST', body: JSON.stringify({ power: 'maybe' }) }), env: env() });
    assert.equal(bad.status, 400);
    const ok = await power({ request: req('https://x/api/power', { method: 'POST', body: JSON.stringify({ power: 'off' }) }), env: env() });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(calls[0].init.body), { power: 'off' });
  });
});

test('POST /api/brightness clamps to 1..3', async () => {
  await withFetchStub(async (calls) => {
    const bad = await brightness({ request: req('https://x/api/brightness', { method: 'POST', body: JSON.stringify({ brightness: 9 }) }), env: env() });
    assert.equal(bad.status, 400);
    const ok = await brightness({ request: req('https://x/api/brightness', { method: 'POST', body: JSON.stringify({ brightness: 2 }) }), env: env() });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(calls[0].init.body), { brightness: 2 });
  });
});

test('POST /api/schedule validates window 0..1439 + refresh 1..60 and forwards the subset', async () => {
  await withFetchStub(async (calls) => {
    const bad = await schedule({ request: req('https://x/api/schedule', { method: 'POST', body: JSON.stringify({ wakeMinute: 1440, sleepMinute: 1320 }) }), env: env() });
    assert.equal(bad.status, 400);
    const badRefresh = await schedule({ request: req('https://x/api/schedule', { method: 'POST', body: JSON.stringify({ refreshMinute: 61 }) }), env: env() });
    assert.equal(badRefresh.status, 400);
    const none = await schedule({ request: req('https://x/api/schedule', { method: 'POST', body: '{}' }), env: env() });
    assert.equal(none.status, 400);
    assert.equal(calls.length, 0);
    const ok = await schedule({ request: req('https://x/api/schedule', { method: 'POST', body: JSON.stringify({ wakeMinute: 480, sleepMinute: 1320, refreshMinute: 30 }) }), env: env() });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(calls[0].init.body), { wakeMinute: 480, sleepMinute: 1320, refreshMinute: 30 });
    assert.equal(calls[0].init.headers['X-Api-Key'], 'secret-key');
    // refresh-only write forwards just that field
    const refreshOnly = await schedule({ request: req('https://x/api/schedule', { method: 'POST', body: JSON.stringify({ refreshMinute: 5 }) }), env: env() });
    assert.equal(refreshOnly.status, 200);
    assert.deepEqual(JSON.parse(calls[1].init.body), { refreshMinute: 5 });
    // a valid POSIX timezone rides along with the window; garbage is dropped (window still forwarded)
    const withTz = await schedule({ request: req('https://x/api/schedule', { method: 'POST', body: JSON.stringify({ wakeMinute: 500, timezone: 'EST5EDT,M3.2.0,M11.1.0' }) }), env: env() });
    assert.equal(withTz.status, 200);
    assert.deepEqual(JSON.parse(calls[2].init.body), { wakeMinute: 500, timezone: 'EST5EDT,M3.2.0,M11.1.0' });
    const badTz = await schedule({ request: req('https://x/api/schedule', { method: 'POST', body: JSON.stringify({ wakeMinute: 500, timezone: 'bad\nzone' }) }), env: env() });
    assert.equal(badTz.status, 200);
    assert.deepEqual(JSON.parse(calls[3].init.body), { wakeMinute: 500 });
  });
});
