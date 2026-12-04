import { proxyBackend } from '../../lib/common.js';

// GET /api/current -> the live current icon + { poweredOff, brightness } (proxied from the Lambda).
export async function onRequestGet({ env }) {
  return proxyBackend(env, { method: 'GET', query: 'current=1' });
}
