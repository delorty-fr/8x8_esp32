/* Assemble the static site into public/ (what Cloudflare serves). No bundler: just copies the
   authored site/ files and the shared 8x8-ui assets (from the first-party source at ../8x8_ui) so
   index.html can load them from ./vendor/*. Run before `wrangler dev` / `wrangler deploy`.

   Pass --dev to symlink public/vendor -> ../../8x8_ui instead of copying, so local edits to the
   shared UI show up on a browser refresh without a rebuild. Deploy must use the default (copy) so
   real files get bundled. */
import { cp, rm, mkdir, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dev = process.argv.includes('--dev');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'public');
const ui = join(root, '..', '8x8_ui');

if (!existsSync(join(ui, 'src', 'app.js'))) {
  console.error('Shared UI source missing at ' + ui + '\nExpected the first-party 8x8_ui package at the repo root.');
  process.exit(1);
}

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

await cp(join(root, 'site'), out, { recursive: true });

if (dev) {
  // public/vendor -> ../../8x8_ui (relative to public/: up to 8x8_web, up to repo root, into 8x8_ui)
  await symlink(join('..', '..', '8x8_ui'), join(out, 'vendor'));
  console.log('Built public/ (site + vendor symlink -> ../8x8_ui) [dev].');
} else {
  await cp(join(ui, 'src'), join(out, 'vendor', 'src'), { recursive: true });
  await cp(join(ui, 'styles'), join(out, 'vendor', 'styles'), { recursive: true });
  await cp(join(ui, 'assets'), join(out, 'vendor', 'assets'), { recursive: true });
  console.log('Built public/ (site + 8x8_ui).');
}
