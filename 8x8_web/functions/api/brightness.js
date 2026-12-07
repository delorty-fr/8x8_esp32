import { proxyBackend, badRequest } from '../../lib/common.js';

// POST /api/brightness { brightness: 0 | 1 | 2 | 3 } -> set the level (0 = off; proxied to the api Worker).
export async function onRequestPost({ request, env }) {
  let body;
  try { body = await request.json(); } catch (e) { return badRequest('Invalid JSON'); }
  const level = parseInt(body && body.brightness, 10);
  if (!(level >= 0 && level <= 3)) return badRequest('brightness must be 0, 1, 2 or 3');
  return proxyBackend(env, { method: 'POST', body: { brightness: level } });
}
