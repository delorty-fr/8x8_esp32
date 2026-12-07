/* 8x8-web — Worker that serves the static UI (Workers Static Assets) and the /api/* routes.
 *
 * We serve the app from a Worker (not Pages) so it can be protected by Cloudflare Access via the
 * "Workers" application type — a raw *.pages.dev production URL can't be put behind Access, but a
 * Worker can. The API handlers are the same modules the Pages Functions used (reused unchanged);
 * static files are served by the ASSETS binding.
 *
 * Bindings: ASSETS (static ./public), DB (D1 esp_8x8 — browse/search). Secrets: BACKEND_URL /
 * BACKEND_API_KEY (control routes proxy the 8x8-api Worker, key injected server-side).
 */
import { onRequestGet as categories } from '../functions/api/categories.js';
import { onRequestGet as categoryDetails } from '../functions/api/category-details.js';
import { onRequestGet as icons } from '../functions/api/icons.js';
import { onRequestGet as search } from '../functions/api/search.js';
import { onRequestGet as current } from '../functions/api/current.js';
import { onRequestPost as setIcon } from '../functions/api/set.js';
import { onRequestPost as power } from '../functions/api/power.js';
import { onRequestPost as brightness } from '../functions/api/brightness.js';
import { onRequestPost as schedule } from '../functions/api/schedule.js';

// "METHOD /path" -> handler(context). Handlers take { request, env } (Pages Functions signature).
const ROUTES = {
  'GET /api/categories': categories,
  'GET /api/category-details': categoryDetails,
  'GET /api/icons': icons,
  'GET /api/search': search,
  'GET /api/current': current,
  'POST /api/set': setIcon,
  'POST /api/power': power,
  'POST /api/brightness': brightness,
  'POST /api/schedule': schedule
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const handler = ROUTES[request.method + ' ' + url.pathname];
      if (handler) return handler({ request, env });
      return new Response(JSON.stringify({ message: 'Not found' }), {
        status: 404, headers: { 'Content-Type': 'application/json' }
      });
    }
    // Everything else -> static assets (index.html, app.js, vendor/*). Unknown paths get the
    // assets' own not-found response.
    return env.ASSETS.fetch(request);
  }
};
