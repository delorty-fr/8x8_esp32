import { proxyLambda, badRequest } from '../../lib/common.js';

// POST /api/set { iconRef } -> set the current icon (proxied to the Lambda, which validates it).
export async function onRequestPost({ request, env }) {
  let body;
  try { body = await request.json(); } catch (e) { return badRequest('Invalid JSON'); }
  if (!body || body.iconRef == null) return badRequest('Missing iconRef');
  return proxyLambda(env, { method: 'POST', body: { iconRef: body.iconRef } });
}
