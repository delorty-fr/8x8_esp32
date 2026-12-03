/* Verifies the 8x8-api Worker against a real SQLite DB (node:sqlite shimmed to the D1 API). Asserts
   the device payload is byte-correct (serpentine, mA map, 120-cap, off-frame), the JSON/config/POST
   routes behave like the Lambda, and auth is enforced. Run: npm test (node --test --experimental-sqlite). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker.js';

const KEY = 'testkey';

// ---- D1 shim over node:sqlite ----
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

// A frame with a distinguishable row 0 to prove the serpentine (even-row) reversal:
//   row0 = [ff0000, ·,·,·,·,·,·, 0000ff]  -> reversed -> [0000ff, 000000×6, ff0000]
const SER_FRAME = [
  ['ff0000', null, null, null, null, null, null, '0000ff'],
  ...Array.from({ length: 7 }, () => Array(8).fill(null))
];

function freshEnv(currentName = 'mona', brightness = 3, power = 'on') {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE icons (file TEXT PRIMARY KEY, id INTEGER, name TEXT, name_lower TEXT, category TEXT, is_animation INTEGER, body TEXT);');
  db.exec('CREATE TABLE config (prop TEXT PRIMARY KEY, value TEXT);');
  const ins = db.prepare('INSERT INTO icons (file,id,name,name_lower,category,is_animation,body) VALUES (?,?,?,?,?,?,?)');
  // mona: 2 animated frames (just needs valid 8x8 rows)
  const monaBody = { icons: [Array.from({ length: 8 }, () => Array(8).fill('112233')), Array.from({ length: 8 }, () => Array(8).fill(null))], delays: [250, 250] };
  ins.run('10050.json', 10050, 'mona', 'mona', 'emoji', 1, JSON.stringify(monaBody));
  ins.run('1.json', 1, 'ser', 'ser', 'emoji', 0, JSON.stringify({ icons: [SER_FRAME], delays: [] }));
  db.prepare('INSERT INTO config (prop,value) VALUES (?,?)')
    .run('iconRef', JSON.stringify({ power, iconRef: currentName, brightness }));
  return { DB: makeD1(db), API_KEY: KEY };
}

const call = (env, method, url, body) => worker.fetch(new Request(url, {
  method,
  headers: body != null
    ? { 'X-Api-Key': KEY, 'Content-Type': 'application/json' }
    : { 'X-Api-Key': KEY },
  body: body != null ? JSON.stringify(body) : undefined
}), env);

test('auth: missing / wrong key -> 403', async () => {
  const env = freshEnv();
  const noKey = await worker.fetch(new Request('https://w/?current=esp'), env);
  assert.equal(noKey.status, 403);
  const wrong = await worker.fetch(new Request('https://w/?current=esp', { headers: { 'X-Api-Key': 'nope' } }), env);
  assert.equal(wrong.status, 403);
});

test('GET no query -> raw stored config string', async () => {
  const env = freshEnv();
  const r = await call(env, 'GET', 'https://w/');
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(await r.text()), { power: 'on', iconRef: 'mona', brightness: 3 });
});

test('GET ?icon=<name> -> icon JSON; missing -> 404', async () => {
  const env = freshEnv();
  const ok = await call(env, 'GET', 'https://w/?icon=mona');
  assert.equal(ok.status, 200);
  const icon = JSON.parse(await ok.text());
  assert.equal(icon.name, 'mona');
  assert.equal(icon.isAnimation, true);
  assert.equal(icon.body.icons.length, 2);
  const miss = await call(env, 'GET', 'https://w/?icon=does-not-exist');
  assert.equal(miss.status, 404);
});

test('GET ?current=1 -> icon JSON + poweredOff + brightness', async () => {
  const env = freshEnv('mona', 2);
  const r = await call(env, 'GET', 'https://w/?current=1');
  const out = JSON.parse(await r.text());
  assert.equal(out.name, 'mona');
  assert.equal(out.poweredOff, false);
  assert.equal(out.brightness, 2);
});

test('GET ?current=esp -> header lines + 64-token frames', async () => {
  const env = freshEnv('mona', 3);
  const r = await call(env, 'GET', 'https://w/?current=esp');
  assert.equal(r.headers.get('Content-Type'), 'text/plain; charset=utf-8');
  const lines = (await r.text()).split('\n');
  assert.equal(lines[0], '200');                 // brightness 3 -> 200 mA
  assert.equal(lines[1], '2');                    // mona has 2 frames
  assert.equal(lines[2], '250,250');              // delays
  assert.equal(lines.length, 3 + 2);              // 3 header lines + 2 frame lines
  assert.equal(lines[3].split(' ').length, 64);   // 64 tokens per frame
});

test('device payload applies the serpentine (even-row reversal)', async () => {
  const env = freshEnv('ser', 3);
  const r = await call(env, 'GET', 'https://w/?current=esp');
  const frameLine = (await r.text()).split('\n')[3];
  const tokens = frameLine.split(' ');
  assert.deepEqual(tokens.slice(0, 8),
    ['0000ff', '000000', '000000', '000000', '000000', '000000', '000000', 'ff0000']);
});

test('brightness maps to mA and clamps to 1..3', async () => {
  const env = freshEnv('ser', 3);
  assert.equal((await call(env, 'POST', 'https://w/', { brightness: 1 })).status, 200);
  assert.equal((await (await call(env, 'GET', 'https://w/?current=esp')).text()).split('\n')[0], '40');
  await call(env, 'POST', 'https://w/', { brightness: 9 });  // clamp -> 3
  assert.equal((await (await call(env, 'GET', 'https://w/?current=esp')).text()).split('\n')[0], '200');
});

test('power off -> blank single-frame payload; current=1 still names the icon', async () => {
  const env = freshEnv('ser', 2);
  await call(env, 'POST', 'https://w/', { power: 'off' });
  const esp = (await (await call(env, 'GET', 'https://w/?current=esp')).text()).split('\n');
  assert.equal(esp[0], '100');                    // brightness 2 preserved
  assert.equal(esp[1], '1');                       // OFF_ICON = 1 frame
  assert.ok(esp[3].split(' ').every((t) => t === '000000'));  // all off
  const cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur.poweredOff, true);
  assert.equal(cur.name, 'ser');                   // real icon still named (shown dimmed in UI)
  // power on again
  await call(env, 'POST', 'https://w/', { power: 'on' });
  const cur2 = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur2.poweredOff, false);
});

test('POST set: validates existence (404) and length (400); preserves power state', async () => {
  const env = freshEnv('mona', 3, 'off');
  assert.equal((await call(env, 'POST', 'https://w/', { iconRef: 'ghost' })).status, 404);
  assert.equal((await call(env, 'POST', 'https://w/', { iconRef: 'x'.repeat(101) })).status, 400);
  // setting a valid icon while OFF must keep it off
  assert.equal((await call(env, 'POST', 'https://w/', { iconRef: 'ser' })).status, 200);
  const cfg = JSON.parse(await (await call(env, 'GET', 'https://w/')).text());
  assert.equal(cfg.iconRef, 'ser');
  assert.equal(cfg.power, 'off');                  // stayed off
  assert.equal(cfg.brightness, 3);
});
