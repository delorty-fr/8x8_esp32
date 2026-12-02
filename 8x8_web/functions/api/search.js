import { json, badRequest, rowToIcon, pageBounds } from '../../lib/common.js';

// GET /api/search?query=<q>&category=<name|blank>&start=<i>&end=<j> -> { iconsCount, icons }
// Case-insensitive name match, optionally scoped to one category (blank = all categories).
export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const query = (url.searchParams.get('query') || '').trim();
  if (!query) return badRequest('Missing query');
  const category = url.searchParams.get('category') || '';
  const { limit, offset } = pageBounds(url.searchParams.get('start'), url.searchParams.get('end'));

  const like = '%' + query.toLowerCase() + '%';
  const where = category ? 'name_lower LIKE ? AND category = ?' : 'name_lower LIKE ?';
  const whereArgs = category ? [like, category] : [like];

  const countRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM icons WHERE ' + where)
    .bind(...whereArgs).first();
  const res = await env.DB.prepare(
    'SELECT file,id,name,category,is_animation,body FROM icons WHERE ' + where + ' ORDER BY file LIMIT ? OFFSET ?'
  ).bind(...whereArgs, limit, offset).all();

  return json({ iconsCount: countRow ? countRow.c : 0, icons: (res.results || []).map(rowToIcon) });
}
