import { json, badRequest, rowToIcon, pageBounds } from '../../lib/common.js';

// GET /api/icons?category=<name>&start=<i>&end=<j> -> Icon[] (inclusive slice, ordered by file).
export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const category = url.searchParams.get('category');
  if (!category) return badRequest('Missing category');
  const { limit, offset } = pageBounds(url.searchParams.get('start'), url.searchParams.get('end'));
  const res = await env.DB.prepare(
    'SELECT file,id,name,category,is_animation,body FROM icons WHERE category = ? ORDER BY file LIMIT ? OFFSET ?'
  ).bind(category, limit, offset).all();
  return json((res.results || []).map(rowToIcon));
}
