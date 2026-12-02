import { json, badRequest } from '../../lib/common.js';

// GET /api/category-details?category=<name> -> { iconsCount }
export async function onRequestGet({ request, env }) {
  const category = new URL(request.url).searchParams.get('category');
  if (!category) return badRequest('Missing category');
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS c FROM icons WHERE category = ?'
  ).bind(category).first();
  return json({ iconsCount: row ? row.c : 0 });
}
