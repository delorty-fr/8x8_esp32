import { proxyBackend, badRequest } from '../../lib/common.js';

// POST /api/schedule { wakeMinute: 0..1439, sleepMinute: 0..1439, refreshMinute: 1..60 } -> set the
// daily on/off window (minutes of day) and/or the device re-check interval (minutes); proxied to the
// 8x8-api Worker. At least one of the three must be present.
export async function onRequestPost({ request, env }) {
  let body;
  try { body = await request.json(); } catch (e) { return badRequest('Invalid JSON'); }

  const out = {};
  if (body && body.wakeMinute != null) {
    const w = parseInt(body.wakeMinute, 10);
    if (!(w >= 0 && w <= 1439)) return badRequest('wakeMinute must be 0..1439');
    out.wakeMinute = w;
  }
  if (body && body.sleepMinute != null) {
    const s = parseInt(body.sleepMinute, 10);
    if (!(s >= 0 && s <= 1439)) return badRequest('sleepMinute must be 0..1439');
    out.sleepMinute = s;
  }
  if (body && body.refreshMinute != null) {
    const r = parseInt(body.refreshMinute, 10);
    if (!(r >= 1 && r <= 60)) return badRequest('refreshMinute must be 1..60');
    out.refreshMinute = r;
  }
  if (out.wakeMinute == null && out.sleepMinute == null && out.refreshMinute == null) {
    return badRequest('wakeMinute, sleepMinute and/or refreshMinute required');
  }
  return proxyBackend(env, { method: 'POST', body: out });
}
