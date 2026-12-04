// Shared helpers for the Pages Functions. Lives outside functions/ so it isn't itself a route.

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

export function badRequest(message, status = 400) {
  return json({ message }, status);
}

// Map a D1 row to the icon shape the shared UI expects.
export function rowToIcon(row) {
  let body;
  try {
    body = JSON.parse(row.body);
  } catch (e) {
    body = { icons: [], delays: [] };
  }
  return {
    file: row.file,
    id: row.id,
    name: row.name,
    category: row.category,
    isAnimation: !!row.is_animation,
    body
  };
}

// Inclusive [start, end] -> { limit, offset } for SQL paging. Clamps to sane values.
export function pageBounds(startParam, endParam, fallbackSize = 20) {
  const start = Math.max(0, parseInt(startParam, 10) || 0);
  const end = parseInt(endParam, 10);
  const limit = Number.isFinite(end) ? Math.max(0, end - start + 1) : fallbackSize;
  return { offset: start, limit };
}

// Proxy a request to the live-state backend (the 8x8-api Worker), injecting the server-side API
// key. `body` (if any) is sent as JSON with a POST; the backend's status + body are passed straight
// back to the browser.
//
// Prefer the `API` service binding (an internal Worker->Worker channel) when present: a public
// fetch() from one Worker to another on the same workers.dev account is blocked by Cloudflare
// (error 1042). Falls back to a public fetch to env.BACKEND_URL (e.g. for local dev / custom domain).
export async function proxyBackend(env, { method = 'GET', query = '', body = null } = {}) {
  const headers = { 'Accept': 'application/json' };
  if (env.BACKEND_API_KEY) headers['X-Api-Key'] = env.BACKEND_API_KEY;
  if (body != null) headers['Content-Type'] = 'application/json';
  const init = { method, headers, body: body != null ? JSON.stringify(body) : undefined };

  let resp;
  if (env.API && typeof env.API.fetch === 'function') {
    // Service binding: host is irrelevant (routed to the bound Worker); only path/query/method/headers matter.
    const url = 'https://8x8-api.internal/' + (query ? '?' + query : '');
    resp = await env.API.fetch(new Request(url, init));
  } else {
    if (!env.BACKEND_URL) return badRequest('BACKEND_URL not configured', 500);
    let url = env.BACKEND_URL;
    if (query) url += (url.includes('?') ? '&' : '?') + query;
    resp = await fetch(url, init);
  }

  const text = await resp.text();
  return new Response(text, {
    status: resp.status,
    headers: { 'Content-Type': resp.headers.get('Content-Type') || 'application/json' }
  });
}
