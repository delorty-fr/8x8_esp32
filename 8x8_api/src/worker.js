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
 *   GET  ?current=esp    -> compact device payload (text/plain): <mA>\n<n>\n<delays>\n<hex frames>
 *   GET  ?current=<any>  -> { ...icon, poweredOff, brightness } JSON (mirror + web app)
 *   POST {brightness|power|iconRef} -> update live state (same precedence as the Lambda)
 *
 * MIT Licensed.
 */

const ICONS_TABLE_KEY = 'name';
const CONFIG_PROP = 'iconRef';

const ESP_FRAME_CAP = 120;                              // max frames sent to the device (firmware MAX_FRAMES)
const BRIGHTNESS_LEVELS = { 1: 40, 2: 100, 3: 200 };    // level -> max milliamps at 5V
const DEFAULT_BRIGHTNESS_LEVEL = 3;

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

// Icon -> "<maxMilliamps>\n<n>\n<delaysCSV>\n<frame0 hex>\n<frame1 hex>..." (truncated to the cap).
const toEspPayload = (icon, maxMilliamps) => {
  const icons = (icon && icon.body && icon.body.icons) || [];
  const delays = (icon && icon.body && icon.body.delays) || [];
  const n = Math.min(icons.length, ESP_FRAME_CAP);
  const outDelays = [];
  const frames = [];
  for (let f = 0; f < n; f++) {
    frames.push(frameToHex(icons[f]));
    outDelays.push((delays[f] != null && delays[f] > 0) ? delays[f] : 100);
  }
  return `${maxMilliamps}\n${n}\n${outDelays.join(',')}\n${frames.join('\n')}`;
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
    await updateDisplayedIcon(env, JSON.stringify({ power: off ? 'off' : 'on', iconRef: name, brightness: level }));
    return json({ ok: true });
  }

  // Remote power off/on. The current icon name + brightness are remembered.
  if (requestBody && requestBody.power === 'off') {
    const stored = await getConfigValue(env);
    const name = resolveIconRefName(stored);
    await updateDisplayedIcon(env, JSON.stringify({ power: 'off', iconRef: name, brightness: resolveBrightnessLevel(stored) }));
    return json({ ok: true });
  }
  if (requestBody && requestBody.power === 'on') {
    const stored = await getConfigValue(env);
    const name = resolveIconRefName(stored);
    if (name != null) {
      await updateDisplayedIcon(env, JSON.stringify({ power: 'on', iconRef: name, brightness: resolveBrightnessLevel(stored) }));
    }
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
  await updateDisplayedIcon(env, JSON.stringify({ power: currentlyOff ? 'off' : 'on', iconRef: refName, brightness: resolveBrightnessLevel(currentStored) }));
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
    const iconItem = name != null ? await getIcon(env, name) : null;

    if (qs.get('current') === 'esp') {
      const mA = levelToMilliamps(level);
      if (off) return text(toEspPayload(OFF_ICON, mA));
      if (iconItem == null) return json({ message: `Current icon not found: ${name}` }, 404);
      return text(toEspPayload(iconItem, mA));
    }
    const icon = iconItem != null ? iconItem : OFF_ICON;
    return json({ ...icon, poweredOff: off, brightness: level });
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
  resolveIconRefName, isPoweredOff, OFF_ICON, ESP_FRAME_CAP
};
