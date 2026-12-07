/* 8x8-api — Cloudflare Worker backend for the 8x8 LED matrix.
 *
 * A drop-in replacement for the AWS Lambda (8x8_lambda/index.js), backed by Cloudflare D1 instead
 * of DynamoDB. Same HTTP contract and `X-Api-Key` auth, so the ESP32 device, the MagicMirror
 * node_helper, and the 8x8_web app migrate with only a URL + key change (the device: one reflash).
 *
 * D1 binding `DB` (database esp_8x8) holds:
 *   - icons  : the catalog (file PK, id, name, name_lower, category, is_animation, body JSON)
 *   - config : live state   (prop PK, value)  — prop 'iconRef' = {"power","iconRef","brightness"}
 * Secret `API_KEY` : the shared key clients send as the `X-Api-Key` header.
 *
 * Routes (path-agnostic, like the Lambda behind API Gateway):
 *   GET  (no query)      -> the raw stored config string (the device's "current ref" check)
 *   GET  ?icon=<name>    -> that icon's JSON (404 if missing)
 *   GET  ?current=esp    -> compact device payload (text/plain): <mA>\n<wakeMin>,<sleepMin>,<powerOn>,<refreshMin>\n<tz>\n<n>\n<delays>\n<hex frames>
 *   GET  ?current=<any>  -> { ...icon, poweredOff, brightness, wakeMinute, sleepMinute, refreshMinute } JSON (mirror + web app)
 *   POST {brightness|power|iconRef|wakeMinute/sleepMinute/refreshMinute} -> update live state (same precedence as the Lambda)
 *
 * MIT Licensed.
 */

const ICONS_TABLE_KEY = 'name';
const CONFIG_PROP = 'iconRef';

const ESP_FRAME_CAP = 120;                              // max frames sent to the device (firmware MAX_FRAMES)
const BRIGHTNESS_LEVELS = { 1: 40, 2: 100, 3: 200 };    // level -> max milliamps at 5V
const DEFAULT_BRIGHTNESS_LEVEL = 3;
const DEFAULT_WAKE_MIN = 480;                           // panel on at 08:00 (minutes of day, device-local tz — enforced on-device)
const DEFAULT_SLEEP_MIN = 1320;                         // panel off at 22:00
const DEFAULT_REFRESH_MIN = 1;                          // how often the device re-checks the config/icon ref (minutes, 1..60)
// POSIX TZ rule the device applies to its NTP clock so the wake/sleep window is evaluated in local
// wall-clock time (DST handled on-device). Default = America/New_York; stored per-install in config
// and delivered in the device payload, so changing zones needs no reflash. Must match the firmware
// DEVICE_TZ fallback.
const DEFAULT_TZ = 'EST5EDT,M3.2.0,M11.1.0';

// ---- pure helpers (ported verbatim from 8x8_lambda/index.js) --------------------------------

const resolveBrightnessLevel = (storedRef) => {
  if (storedRef != null) {
    try {
      const parsed = JSON.parse(storedRef);
      const lvl = parsed ? parseInt(parsed.brightness, 10) : NaN;
      if (lvl >= 1 && lvl <= 3) return lvl;
    } catch (e) { /* bare name or malformed -> default */ }
  }
  return DEFAULT_BRIGHTNESS_LEVEL;
};

const levelToMilliamps = (level) => {
  const mA = BRIGHTNESS_LEVELS[level];
  return mA == null ? BRIGHTNESS_LEVELS[DEFAULT_BRIGHTNESS_LEVEL] : mA;
};

// Daily on/off window (minutes of day 0..1439, 15-min grid, interpreted in the device's local tz). The
// matrix is lit between wakeMinute and sleepMinute and dark otherwise; defaults 08:00..22:00 when
// absent/malformed. Values are snapped to the nearest 15 min and clamped to 00:00..23:45.
const clampMinute = (m) => {
  let n = parseInt(m, 10);
  if (isNaN(n)) return null;
  n = Math.round(n / 15) * 15;
  return Math.min(1425, Math.max(0, n));
};

// Device re-check interval in whole minutes. The UI wraps 60 -> 1, but any out-of-range value here is
// simply clamped into 1..60. Returns null for a missing/non-numeric value (caller keeps the current).
const clampRefresh = (m) => {
  let n = parseInt(m, 10);
  if (isNaN(n)) return null;
  return Math.min(60, Math.max(1, n));
};

// A POSIX TZ string: letters/digits and the few punctuation chars TZ rules use. Rejects anything with
// a newline (it shares a line in... no — it's its own payload line, but keep it newline-free anyway)
// or odd characters, and caps the length. Returns the trimmed string or null if it doesn't look valid.
const TZ_RE = /^[A-Za-z0-9+:,.\/_ -]{1,48}$/;
const sanitizeTz = (tz) => {
  if (typeof tz !== 'string') return null;
  const t = tz.trim();
  return TZ_RE.test(t) ? t : null;
};

const resolveTimezone = (storedRef) => {
  if (storedRef != null) {
    try {
      const parsed = JSON.parse(storedRef);
      const tz = parsed ? sanitizeTz(parsed.timezone) : null;
      if (tz) return tz;
    } catch (e) { /* bare name or malformed -> default */ }
  }
  return DEFAULT_TZ;
};

const resolveSchedule = (storedRef) => {
  let wakeMinute = DEFAULT_WAKE_MIN;
  let sleepMinute = DEFAULT_SLEEP_MIN;
  let refreshMinute = DEFAULT_REFRESH_MIN;
  if (storedRef != null) {
    try {
      const parsed = JSON.parse(storedRef);
      if (parsed) {
        const w = clampMinute(parsed.wakeMinute);
        const s = clampMinute(parsed.sleepMinute);
        const r = clampRefresh(parsed.refreshMinute);
        if (w != null) wakeMinute = w;
        if (s != null) sleepMinute = s;
        if (r != null) refreshMinute = r;
      }
    } catch (e) { /* bare name or malformed -> defaults */ }
  }
  return { wakeMinute, sleepMinute, refreshMinute };
};

// Enforce wake < sleep (>=15 min apart, no overnight window). `preferSleep` picks which value yields
// when they collide: keep sleep + pull wake down (caller changed sleep), else keep wake + push sleep
// up. Inputs are already snapped/clamped to the 15-min grid in 00:00..23:45.
const orderSchedule = (wake, sleep, preferSleep) => {
  if (wake < sleep) return { wakeMinute: wake, sleepMinute: sleep };
  if (preferSleep) {
    wake = Math.max(0, sleep - 15);
    if (wake >= sleep) sleep = Math.min(1425, wake + 15);   // sleep was 00:00 -> nudge sleep up
  } else {
    sleep = Math.min(1425, wake + 15);
    if (sleep <= wake) wake = Math.max(0, sleep - 15);       // wake was 23:45 -> nudge wake down
  }
  return { wakeMinute: wake, sleepMinute: sleep };
};

const floatToByteHex = (c) => {
  const v = Math.max(0, Math.min(255, Math.round(c * 255)));
  const h = v.toString(16);
  return h.length === 1 ? '0' + h : h;
};

// Stored pixel is a "rrggbb" hex string (off = null) or a legacy [r,g,b,a] float quad (off = a<=0).
const pixelToHex = (px) => {
  if (typeof px === 'string') return px;
  if (px == null || px[3] <= 0) return '000000';
  return floatToByteHex(px[0]) + floatToByteHex(px[1]) + floatToByteHex(px[2]);
};

// One 8x8 frame -> 64 space-separated hex tokens in physical LED order (even rows reversed for the
// serpentine wiring, so the device fills LEDs linearly).
const frameToHex = (frame) => {
  const tokens = [];
  frame.forEach((row, r) => {
    const cells = (r % 2 === 0) ? row.slice().reverse() : row;
    cells.forEach((px) => tokens.push(pixelToHex(px)));
  });
  return tokens.join(' ');
};

// Icon -> "<maxMilliamps>\n<wakeMinute>,<sleepMinute>,<powerOn>,<refreshMinute>\n<tz>\n<n>\n<delaysCSV>\n<frame0 hex>..."
// (frames truncated to the cap). wake/sleep are minutes of day (0..1439), interpreted in the device's
// local timezone <tz> (a POSIX TZ rule the device applies to its clock). The device lights the panel
// only when powered on AND inside the wake/sleep window (checked locally against its NTP clock); power
// is the master gate, so when off it stays dark. `powerOn` is 1 (on) or 0 (off). `tz` is on its own
// line because a POSIX TZ rule contains commas.
const toEspPayload = (icon, maxMilliamps, schedule, poweredOff, timezone) => {
  const icons = (icon && icon.body && icon.body.icons) || [];
  const delays = (icon && icon.body && icon.body.delays) || [];
  const n = Math.min(icons.length, ESP_FRAME_CAP);
  const outDelays = [];
  const frames = [];
  for (let f = 0; f < n; f++) {
    frames.push(frameToHex(icons[f]));
    outDelays.push((delays[f] != null && delays[f] > 0) ? delays[f] : 100);
  }
  const sched = schedule || { wakeMinute: DEFAULT_WAKE_MIN, sleepMinute: DEFAULT_SLEEP_MIN, refreshMinute: DEFAULT_REFRESH_MIN };
  const refreshMin = sched.refreshMinute != null ? sched.refreshMinute : DEFAULT_REFRESH_MIN;
  const tz = (typeof timezone === 'string' && timezone) ? timezone : DEFAULT_TZ;
  const powerOn = poweredOff ? 0 : 1;
  return `${maxMilliamps}\n${sched.wakeMinute},${sched.sleepMinute},${powerOn},${refreshMin}\n${tz}\n${n}\n${outDelays.join(',')}\n${frames.join('\n')}`;
};

const resolveIconRefName = (iconRef) => {
  if (iconRef == null) return null;
  try {
    const parsed = JSON.parse(iconRef);
    return (parsed && parsed.iconRef != null) ? parsed.iconRef : iconRef;
  } catch (e) {
    return iconRef;
  }
};

const isPoweredOff = (storedRef) => {
  if (storedRef == null) return false;
  try {
    const parsed = JSON.parse(storedRef);
    return !!(parsed && parsed.power === 'off');
  } catch (e) {
    return false;
  }
};

const OFF_FRAME = Array.from({ length: 8 }, () => Array.from({ length: 8 }, () => [0, 0, 0, 0]));
const OFF_ICON = { name: '__off__', isAnimation: false, body: { icons: [OFF_FRAME], delays: [100] } };

// ---- D1 access (replaces DynamoDB) ----------------------------------------------------------

// Fetch an icon by name. `name` is not unique in the catalog (same behavior as the DynamoDB key):
// return the first match, shaped like the Lambda's stored icon object.
const getIcon = async (env, name) => {
  const row = await env.DB
    .prepare('SELECT id, name, is_animation, body FROM icons WHERE ' + ICONS_TABLE_KEY + ' = ? LIMIT 1')
    .bind(name).first();
  if (!row) return null;
  let body;
  try { body = JSON.parse(row.body); } catch (e) { body = { icons: [], delays: [] }; }
  return { id: row.id, name: row.name, isAnimation: !!row.is_animation, body };
};

const getConfigValue = async (env) => {
  const row = await env.DB.prepare('SELECT value FROM config WHERE prop = ?').bind(CONFIG_PROP).first();
  return row ? row.value : null;
};

const updateDisplayedIcon = async (env, value) => {
  await env.DB.prepare('INSERT OR REPLACE INTO config (prop, value) VALUES (?, ?)')
    .bind(CONFIG_PROP, value).run();
};

// ---- HTTP ------------------------------------------------------------------------------------

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const text = (body, status = 200) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

async function handlePost(request, env) {
  let requestBody;
  try { requestBody = await request.json(); } catch (e) { return json({ message: 'Invalid JSON' }, 400); }

  // Remote brightness (1..3): keep current power + icon, just change the level.
  if (requestBody && requestBody.brightness != null) {
    let level = parseInt(requestBody.brightness, 10);
    if (isNaN(level)) level = DEFAULT_BRIGHTNESS_LEVEL;
    level = Math.min(3, Math.max(1, level));
    const stored = await getConfigValue(env);
    const name = resolveIconRefName(stored);
    const off = isPoweredOff(stored);
    await updateDisplayedIcon(env, JSON.stringify({ power: off ? 'off' : 'on', iconRef: name, brightness: level, ...resolveSchedule(stored), timezone: resolveTimezone(stored) }));
    return json({ ok: true });
  }

  // Remote power off/on. The current icon name + brightness are remembered.
  if (requestBody && requestBody.power === 'off') {
    const stored = await getConfigValue(env);
    const name = resolveIconRefName(stored);
    await updateDisplayedIcon(env, JSON.stringify({ power: 'off', iconRef: name, brightness: resolveBrightnessLevel(stored), ...resolveSchedule(stored), timezone: resolveTimezone(stored) }));
    return json({ ok: true });
  }
  if (requestBody && requestBody.power === 'on') {
    const stored = await getConfigValue(env);
    const name = resolveIconRefName(stored);
    if (name != null) {
      await updateDisplayedIcon(env, JSON.stringify({ power: 'on', iconRef: name, brightness: resolveBrightnessLevel(stored), ...resolveSchedule(stored), timezone: resolveTimezone(stored) }));
    }
    return json({ ok: true });
  }

  // Remote on/off schedule (wakeMinute/sleepMinute) + re-check interval (refreshMinute). Any subset may
  // be present; the others keep their current value. Keeps power + icon + brightness. An optional
  // `timezone` (POSIX TZ rule) rides along — the UI sends the editing browser's zone so the window is
  // evaluated in that user's local time — and overrides the stored tz when valid, else it's preserved.
  if (requestBody && (requestBody.wakeMinute != null || requestBody.sleepMinute != null || requestBody.refreshMinute != null)) {
    const stored = await getConfigValue(env);
    const current = resolveSchedule(stored);
    const w = clampMinute(requestBody.wakeMinute);
    const s = clampMinute(requestBody.sleepMinute);
    const r = clampRefresh(requestBody.refreshMinute);
    const schedule = orderSchedule(
      w != null ? w : current.wakeMinute,
      s != null ? s : current.sleepMinute,
      s != null && w == null   // which field the caller changed drives which one yields
    );
    const refreshMinute = r != null ? r : current.refreshMinute;
    const tz = requestBody.timezone != null ? sanitizeTz(requestBody.timezone) : null;
    const timezone = tz != null ? tz : resolveTimezone(stored);
    const name = resolveIconRefName(stored);
    const off = isPoweredOff(stored);
    await updateDisplayedIcon(env, JSON.stringify({ power: off ? 'off' : 'on', iconRef: name, brightness: resolveBrightnessLevel(stored), ...schedule, refreshMinute, timezone }));
    return json({ ok: true });
  }

  // Device timezone (POSIX TZ rule, e.g. "EST5EDT,M3.2.0,M11.1.0"). Keep power + icon + brightness +
  // schedule; the device applies it to its clock so the wake/sleep window is evaluated in local time.
  if (requestBody && requestBody.timezone != null) {
    const tz = sanitizeTz(requestBody.timezone);
    if (tz == null) return json({ message: 'Invalid timezone.' }, 400);
    const stored = await getConfigValue(env);
    const name = resolveIconRefName(stored);
    const off = isPoweredOff(stored);
    await updateDisplayedIcon(env, JSON.stringify({ power: off ? 'off' : 'on', iconRef: name, brightness: resolveBrightnessLevel(stored), ...resolveSchedule(stored), timezone: tz }));
    return json({ ok: true });
  }

  if (requestBody == null || requestBody.iconRef == null || String(requestBody.iconRef).length > 100) {
    return json({ message: 'Invalid request.' }, 400);
  }

  // Verify the icon exists before storing the ref (no "ghost" current icon).
  const refName = String(requestBody.iconRef).trim();
  if ((await getIcon(env, refName)) == null) {
    return json({ message: `Icon not found: ${refName}` }, 404);
  }

  // Keep the current power state + brightness: pushing a new image while off must not switch it on.
  const currentStored = await getConfigValue(env);
  const currentlyOff = isPoweredOff(currentStored);
  await updateDisplayedIcon(env, JSON.stringify({ power: currentlyOff ? 'off' : 'on', iconRef: refName, brightness: resolveBrightnessLevel(currentStored), ...resolveSchedule(currentStored), timezone: resolveTimezone(currentStored) }));
  return json({ ok: true });
}

async function handleGet(request, env) {
  const qs = new URL(request.url).searchParams;

  if (qs.get('icon') != null) {
    const iconItem = await getIcon(env, qs.get('icon'));
    if (iconItem == null) return json({ message: `Icon not found: ${qs.get('icon')}` }, 404);
    return json(iconItem);
  }

  if (qs.get('current') != null) {
    const storedRef = await getConfigValue(env);
    const off = isPoweredOff(storedRef);
    const name = resolveIconRefName(storedRef);
    const level = resolveBrightnessLevel(storedRef);
    const schedule = resolveSchedule(storedRef);
    const timezone = resolveTimezone(storedRef);
    const iconItem = name != null ? await getIcon(env, name) : null;

    if (qs.get('current') === 'esp') {
      const mA = levelToMilliamps(level);
      if (off) return text(toEspPayload(OFF_ICON, mA, schedule, true, timezone));
      if (iconItem == null) return json({ message: `Current icon not found: ${name}` }, 404);
      return text(toEspPayload(iconItem, mA, schedule, false, timezone));
    }
    const icon = iconItem != null ? iconItem : OFF_ICON;
    return json({ ...icon, poweredOff: off, brightness: level, wakeMinute: schedule.wakeMinute, sleepMinute: schedule.sleepMinute, refreshMinute: schedule.refreshMinute, timezone });
  }

  // No query: the raw stored config string (the device's current-ref check).
  const value = await getConfigValue(env);
  return text(value == null ? '' : value);
}

export default {
  async fetch(request, env) {
    // API-key auth (the Lambda relied on API Gateway; the Worker enforces it directly).
    if (!env.API_KEY || request.headers.get('X-Api-Key') !== env.API_KEY) {
      return json({ message: 'Unauthorized' }, 403);
    }
    try {
      if (request.method === 'POST') return await handlePost(request, env);
      if (request.method === 'GET') return await handleGet(request, env);
      return json({ message: `Unsupported method "${request.method}"` }, 405);
    } catch (err) {
      return json({ message: err && err.message ? err.message : 'Error' }, 400);
    }
  }
};

// Exported for unit tests (not used by the Worker runtime).
export const _internals = {
  toEspPayload, frameToHex, pixelToHex, resolveBrightnessLevel, levelToMilliamps,
  resolveIconRefName, isPoweredOff, resolveSchedule, orderSchedule, clampRefresh, resolveTimezone, sanitizeTz,
  OFF_ICON, ESP_FRAME_CAP, DEFAULT_TZ
};
