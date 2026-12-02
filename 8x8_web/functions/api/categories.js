import { json } from '../../lib/common.js';

// GET /api/categories -> string[] of category names (alphabetical).
export async function onRequestGet({ env }) {
  const res = await env.DB.prepare(
    'SELECT DISTINCT category FROM icons ORDER BY category'
  ).all();
  return json((res.results || []).map((r) => r.category));
}
