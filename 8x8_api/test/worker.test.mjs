/* Verifies the 8x8-api Worker against a real SQLite DB (node:sqlite shimmed to the D1 API). Asserts
   the device payload is byte-correct (serpentine, mA map, 120-cap, off-frame), the JSON/config/POST
   routes behave like the Lambda, and auth is enforced. Run: npm test (node --test --experimental-sqlite). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker, { _internals } from '../src/worker.js';

const KEY = 'testkey';
const TZ = _internals.DEFAULT_TZ;   // America/New_York POSIX rule, the default device timezone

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

// `configValue` overrides the stored config JSON wholesale (used to seed legacy shapes); otherwise
// the config is the current {iconRef, brightness} model.
function freshEnv(currentName = 'mona', brightness = 3, configValue = undefined) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE icons (file TEXT PRIMARY KEY, id INTEGER, name TEXT, name_lower TEXT, category TEXT, is_animation INTEGER, body TEXT);');
  db.exec('CREATE TABLE config (prop TEXT PRIMARY KEY, value TEXT);');
  const ins = db.prepare('INSERT INTO icons (file,id,name,name_lower,category,is_animation,body) VALUES (?,?,?,?,?,?,?)');
  // mona: 2 animated frames (just needs valid 8x8 rows)
  const monaBody = { icons: [Array.from({ length: 8 }, () => Array(8).fill('112233')), Array.from({ length: 8 }, () => Array(8).fill(null))], delays: [250, 250] };
  ins.run('10050.json', 10050, 'mona', 'mona', 'emoji', 1, JSON.stringify(monaBody));
  ins.run('1.json', 1, 'ser', 'ser', 'emoji', 0, JSON.stringify({ icons: [SER_FRAME], delays: [] }));
  const value = configValue !== undefined ? configValue : JSON.stringify({ iconRef: currentName, brightness });
  db.prepare('INSERT INTO config (prop,value) VALUES (?,?)').run('iconRef', value);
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
  assert.deepEqual(JSON.parse(await r.text()), { iconRef: 'mona', brightness: 3 });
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

test('GET ?current=1 -> icon JSON + poweredOff + brightness + schedule', async () => {
  const env = freshEnv('mona', 2);
  const r = await call(env, 'GET', 'https://w/?current=1');
  const out = JSON.parse(await r.text());
  assert.equal(out.name, 'mona');
  assert.equal(out.poweredOff, false);
  assert.equal(out.brightness, 2);
  assert.equal(out.wakeMinute, 480);              // defaults (08:00) when config has no schedule
  assert.equal(out.sleepMinute, 1320);            // 22:00
  assert.equal(out.refreshMinute, 1);             // default re-check interval (1 min)
  assert.equal(out.timezone, TZ);                 // default timezone when config has none
});

test('GET ?current=esp -> header lines (incl. schedule + tz) + 64-token frames', async () => {
  const env = freshEnv('mona', 3);
  const r = await call(env, 'GET', 'https://w/?current=esp');
  assert.equal(r.headers.get('Content-Type'), 'text/plain; charset=utf-8');
  const lines = (await r.text()).split('\n');
  assert.equal(lines[0], '200');                 // brightness 3 -> 200 mA
  assert.equal(lines[1], '480,1320,1,1');         // schedule (default wake,sleep mins) + power on + refresh 1m
  assert.equal(lines[2], TZ);                     // timezone (own line: contains commas)
  assert.equal(lines[3], '2');                    // mona has 2 frames
  assert.equal(lines[4], '250,250');              // delays
  assert.equal(lines.length, 5 + 2);              // 5 header lines + 2 frame lines
  assert.equal(lines[5].split(' ').length, 64);   // 64 tokens per frame
});

test('device payload applies the serpentine (even-row reversal)', async () => {
  const env = freshEnv('ser', 3);
  const r = await call(env, 'GET', 'https://w/?current=esp');
  const frameLine = (await r.text()).split('\n')[5];
  const tokens = frameLine.split(' ');
  assert.deepEqual(tokens.slice(0, 8),
    ['0000ff', '000000', '000000', '000000', '000000', '000000', '000000', 'ff0000']);
});

test('brightness maps to mA and clamps to 0..3', async () => {
  const env = freshEnv('ser', 3);
  assert.equal((await call(env, 'POST', 'https://w/', { brightness: 1 })).status, 200);
  assert.equal((await (await call(env, 'GET', 'https://w/?current=esp')).text()).split('\n')[0], '40');
  await call(env, 'POST', 'https://w/', { brightness: 9 });  // clamp -> 3
  assert.equal((await (await call(env, 'GET', 'https://w/?current=esp')).text()).split('\n')[0], '200');
  await call(env, 'POST', 'https://w/', { brightness: -5 }); // clamp -> 0 (off)
  assert.equal(JSON.parse(await (await call(env, 'GET', 'https://w/')).text()).brightness, 0);
});

test('brightness 0 (off) -> blank single-frame payload; current=1 still names the icon', async () => {
  const env = freshEnv('ser', 2);
  await call(env, 'POST', 'https://w/', { brightness: 0 });
  const esp = (await (await call(env, 'GET', 'https://w/?current=esp')).text()).split('\n');
  assert.equal(esp[1].split(',')[2], '0');         // powerOn=0 (master off) within "wake,sleep,powerOn,refresh"
  assert.equal(esp[2], TZ);                        // timezone preserved
  assert.equal(esp[3], '1');                       // OFF_ICON = 1 frame
  assert.ok(esp[5].split(' ').every((t) => t === '000000'));  // all off
  const cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur.poweredOff, true);
  assert.equal(cur.brightness, 0);
  assert.equal(cur.name, 'ser');                   // real icon still named (shown dimmed in UI)
  // a non-zero brightness turns it back on
  await call(env, 'POST', 'https://w/', { brightness: 2 });
  const cur2 = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur2.poweredOff, false);
  assert.equal(cur2.brightness, 2);
});

test('legacy stored power:"off" is read as brightness 0 (off)', async () => {
  const env = freshEnv('ser', 3, JSON.stringify({ power: 'off', iconRef: 'ser', brightness: 3 }));
  const cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur.poweredOff, true);
  assert.equal(cur.brightness, 0);
  assert.equal((await (await call(env, 'GET', 'https://w/?current=esp')).text()).split('\n')[1].split(',')[2], '0');
});

test('POST set: validates existence (404) and length (400); preserves off (brightness 0)', async () => {
  const env = freshEnv('mona', 3);
  await call(env, 'POST', 'https://w/', { brightness: 0 });   // turn off
  assert.equal((await call(env, 'POST', 'https://w/', { iconRef: 'ghost' })).status, 404);
  assert.equal((await call(env, 'POST', 'https://w/', { iconRef: 'x'.repeat(101) })).status, 400);
  // setting a valid icon while OFF must keep it off
  assert.equal((await call(env, 'POST', 'https://w/', { iconRef: 'ser' })).status, 200);
  const cfg = JSON.parse(await (await call(env, 'GET', 'https://w/')).text());
  assert.equal(cfg.iconRef, 'ser');
  assert.equal(cfg.brightness, 0);                 // stayed off
  assert.equal(cfg.power, undefined);              // retired power prop no longer written
});

test('POST schedule: sets wake/sleep mins, snaps to 15 + clamps, reflected in current=1 + esp', async () => {
  const env = freshEnv('mona', 3);
  assert.equal((await call(env, 'POST', 'https://w/', { wakeMinute: 390, sleepMinute: 1305 })).status, 200);
  const cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur.wakeMinute, 390);               // 06:30
  assert.equal(cur.sleepMinute, 1305);             // 21:45
  assert.equal((await (await call(env, 'GET', 'https://w/?current=esp')).text()).split('\n')[1], '390,1305,1,1');
  // non-15 value snaps to nearest 15; out-of-range clamps; a missing field keeps the current value
  await call(env, 'POST', 'https://w/', { wakeMinute: 97 });     // -> 90 (01:30)
  await call(env, 'POST', 'https://w/', { sleepMinute: 99999 }); // -> clamp 1425 (23:45)
  const cur2 = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur2.wakeMinute, 90);
  assert.equal(cur2.sleepMinute, 1425);
});

test('schedule enforces wake < sleep (no overnight window)', async () => {
  const env = freshEnv('mona', 3);
  // start valid, then push sleep down to/below wake -> wake yields (pulled below sleep)
  await call(env, 'POST', 'https://w/', { wakeMinute: 600, sleepMinute: 1200 });  // 10:00, 20:00
  await call(env, 'POST', 'https://w/', { sleepMinute: 600 });                     // sleep == wake
  let cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.ok(cur.wakeMinute < cur.sleepMinute, 'wake < sleep preserved');
  assert.equal(cur.sleepMinute, 600);
  assert.equal(cur.wakeMinute, 585);                 // pulled to sleep-15
  // raise wake to/above sleep -> sleep yields (pushed above wake)
  await call(env, 'POST', 'https://w/', { wakeMinute: 900 });                      // > sleep(600)
  cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.ok(cur.wakeMinute < cur.sleepMinute);
  assert.equal(cur.wakeMinute, 900);
  assert.equal(cur.sleepMinute, 915);                // pushed to wake+15
});

test('schedule survives brightness / off / icon writes', async () => {
  const env = freshEnv('mona', 3);
  await call(env, 'POST', 'https://w/', { wakeMinute: 435, sleepMinute: 1290 });   // 07:15, 21:30
  await call(env, 'POST', 'https://w/', { brightness: 1 });
  await call(env, 'POST', 'https://w/', { brightness: 0 });   // off
  await call(env, 'POST', 'https://w/', { brightness: 3 });   // on
  await call(env, 'POST', 'https://w/', { iconRef: 'ser' });
  const cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur.wakeMinute, 435);
  assert.equal(cur.sleepMinute, 1290);
});

test('POST refreshMinute: clamps 1..60, independent of wake/sleep, reflected in current=1 + esp', async () => {
  const env = freshEnv('mona', 3);
  // set it alongside a window, then bump it alone -> window unchanged
  assert.equal((await call(env, 'POST', 'https://w/', { wakeMinute: 480, sleepMinute: 1320, refreshMinute: 30 })).status, 200);
  let cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur.refreshMinute, 30);
  assert.equal((await (await call(env, 'GET', 'https://w/?current=esp')).text()).split('\n')[1], '480,1320,1,30');
  // refresh-only write keeps the window; out-of-range clamps to 1..60
  await call(env, 'POST', 'https://w/', { refreshMinute: 999 });
  cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur.refreshMinute, 60);
  assert.equal(cur.wakeMinute, 480);
  assert.equal(cur.sleepMinute, 1320);
  await call(env, 'POST', 'https://w/', { refreshMinute: 0 });   // -> clamp 1
  cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur.refreshMinute, 1);
});

test('POST schedule with timezone: stamps tz alongside the window, drops garbage, else preserves', async () => {
  const env = freshEnv('mona', 3);
  // a window write carrying a valid POSIX tz stores it
  assert.equal((await call(env, 'POST', 'https://w/', { wakeMinute: 480, sleepMinute: 1320, timezone: 'CET-1CEST,M3.5.0,M10.5.0/3' })).status, 200);
  let cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur.timezone, 'CET-1CEST,M3.5.0,M10.5.0/3');
  assert.equal((await (await call(env, 'GET', 'https://w/?current=esp')).text()).split('\n')[2], 'CET-1CEST,M3.5.0,M10.5.0/3');
  // garbage tz on a window write is ignored (not stored), the valid window still applies
  assert.equal((await call(env, 'POST', 'https://w/', { wakeMinute: 450, timezone: 'bad\nzone' })).status, 200);
  cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur.wakeMinute, 450);
  assert.equal(cur.timezone, 'CET-1CEST,M3.5.0,M10.5.0/3');   // kept the previous valid tz
  // a window write with no tz field preserves the stored tz
  await call(env, 'POST', 'https://w/', { refreshMinute: 10 });
  cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur.timezone, 'CET-1CEST,M3.5.0,M10.5.0/3');
});

test('refreshMinute survives brightness / off / window / icon writes', async () => {
  const env = freshEnv('mona', 3);
  await call(env, 'POST', 'https://w/', { refreshMinute: 15 });
  await call(env, 'POST', 'https://w/', { brightness: 1 });
  await call(env, 'POST', 'https://w/', { brightness: 0 });   // off
  await call(env, 'POST', 'https://w/', { brightness: 3 });   // on
  await call(env, 'POST', 'https://w/', { wakeMinute: 420, sleepMinute: 1200 });
  await call(env, 'POST', 'https://w/', { iconRef: 'ser' });
  const cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur.refreshMinute, 15);
});

test('POST timezone: validates, stores, reflected in current=1 + esp, rejects garbage', async () => {
  const env = freshEnv('mona', 3);
  // invalid (spaces/newlines/odd chars) -> 400, config untouched
  assert.equal((await call(env, 'POST', 'https://w/', { timezone: 'bad\nzone' })).status, 400);
  assert.equal((await call(env, 'POST', 'https://w/', { timezone: 'x'.repeat(49) })).status, 400);
  // valid POSIX rule -> stored
  assert.equal((await call(env, 'POST', 'https://w/', { timezone: 'PST8PDT,M3.2.0,M11.1.0' })).status, 200);
  const cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur.timezone, 'PST8PDT,M3.2.0,M11.1.0');
  assert.equal((await (await call(env, 'GET', 'https://w/?current=esp')).text()).split('\n')[2], 'PST8PDT,M3.2.0,M11.1.0');
});

test('timezone survives brightness / off / schedule / icon writes', async () => {
  const env = freshEnv('mona', 3);
  await call(env, 'POST', 'https://w/', { timezone: 'CET-1CEST,M3.5.0,M10.5.0/3' });
  await call(env, 'POST', 'https://w/', { brightness: 2 });
  await call(env, 'POST', 'https://w/', { brightness: 0 });   // off
  await call(env, 'POST', 'https://w/', { brightness: 3 });   // on
  await call(env, 'POST', 'https://w/', { wakeMinute: 420, sleepMinute: 1200 });
  await call(env, 'POST', 'https://w/', { iconRef: 'ser' });
  const cur = JSON.parse(await (await call(env, 'GET', 'https://w/?current=1')).text());
  assert.equal(cur.timezone, 'CET-1CEST,M3.5.0,M10.5.0/3');
});
