/* Assemble the static site into public/ (what Cloudflare Pages serves). No bundler: just copies the
   authored site/ files and the shared 8x8-ui submodule assets so index.html can load them from
   ./vendor/*. Run before `wrangler pages dev` / `wrangler pages deploy`. */
import { cp, rm, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'public');
const vendor = join(root, 'vendor', '8x8-ui');

if (!existsSync(join(vendor, 'src', 'app.js'))) {
  console.error('Shared UI submodule missing at ' + vendor + '\nRun: git submodule update --init --recursive');
  process.exit(1);
}

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

await cp(join(root, 'site'), out, { recursive: true });
await cp(join(vendor, 'src'), join(out, 'vendor', 'src'), { recursive: true });
await cp(join(vendor, 'styles'), join(out, 'vendor', 'styles'), { recursive: true });
await cp(join(vendor, 'assets'), join(out, 'vendor', 'assets'), { recursive: true });

console.log('Built public/ (site + vendor/8x8-ui).');
