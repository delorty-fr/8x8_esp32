import { proxyBackend, badRequest } from '../../lib/common.js';

// POST /api/power { power: 'on' | 'off' } -> switch the panel (proxied to the Lambda).
export async function onRequestPost({ request, env }) {
  let body;
  try { body = await request.json(); } catch (e) { return badRequest('Invalid JSON'); }
  if (!body || (body.power !== 'on' && body.power !== 'off')) return badRequest("power must be 'on' or 'off'");
  return proxyBackend(env, { method: 'POST', body: { power: body.power } });
}
