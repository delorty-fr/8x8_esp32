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

// Proxy a request to the AWS Lambda, injecting the server-side API key. `query` is appended to
// env.LAMBDA_URL; `body` (if any) is sent as JSON with a POST. The Lambda's status + body are
// passed straight back to the browser.
export async function proxyLambda(env, { method = 'GET', query = '', body = null } = {}) {
  if (!env.LAMBDA_URL) return badRequest('LAMBDA_URL not configured', 500);
  let url = env.LAMBDA_URL;
  if (query) url += (url.includes('?') ? '&' : '?') + query;
  const headers = { 'Accept': 'application/json' };
  if (env.LAMBDA_API_KEY) headers['X-Api-Key'] = env.LAMBDA_API_KEY;
  if (body != null) headers['Content-Type'] = 'application/json';

  const resp = await fetch(url, {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined
  });
  const text = await resp.text();
  return new Response(text, {
    status: resp.status,
    headers: { 'Content-Type': resp.headers.get('Content-Type') || 'application/json' }
  });
}
