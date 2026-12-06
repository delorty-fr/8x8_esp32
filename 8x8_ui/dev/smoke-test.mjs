/* Headless smoke test for the shared 8x8-ui core: drives the whole flow (load -> grid -> paginate
   -> search -> select -> set -> power -> brightness) against the mock adapter via jsdom, asserting
   the DOM reflects each step. Run: npm test (from the 8x8-ui dir). */
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { pretendToBeVisual: true });
const { window } = dom;

// Shared global scope for the classic <script> files + the test.
const sandbox = {
  window,
  document: window.document,
  setTimeout, clearTimeout, setInterval, clearInterval,
  console,
  Math, Object, Array, String, JSON, parseInt,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

function load(rel) {
  vm.runInContext(readFileSync(join(root, rel), 'utf8'), sandbox, { filename: rel });
}
load('src/renderer.js');
load('src/app.js');
load('dev/sample-icons.js');
load('dev/mock-adapter.js');

const results = [];
function check(name, cond) {
  results.push({ name, ok: !!cond });
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name);
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function until(cond, label, timeout = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { if (cond()) return true; await sleep(15); }
  console.log('TIMEOUT waiting for: ' + label);
  return false;
}

const q = (sel) => window.document.querySelector(sel);
const qa = (sel) => Array.from(window.document.querySelectorAll(sel));
const gridPreviews = () => qa('.iconPreviewPage .iconPreview');

const api = window.makeMockApi({ latency: 10 });
const app = window.ESP8x8.createApp(window.document.getElementById('root'), api, { iconsPerPage: 12 });

(async () => {
  // 1. initial load: spinner -> chrome with category nav + a full first page.
  check('renders .MM8x8 root', !!q('.MM8x8'));
  await until(() => qa('.catNavBar > button').length > 0, 'category buttons');
  check('category nav populated', qa('.catNavBar > button').length === 6);
  await until(() => gridPreviews().length > 0, 'first grid page');
  check('first page shows 12 previews', gridPreviews().length === 12);
  check('active category highlighted', !!q('.catNavBar > button.currentCatNav-action'));

  // current-icon preview present (not selecting yet)
  await until(() => !!q('.currentIconPreview .iconPreview'), 'current icon preview');
  check('current icon preview shown', !!q('.currentIconPreview .iconPreview'));

  // 2. infinite scroll: no chevrons; loading the next slice APPENDS more previews (emoji has 38).
  check('no pagination chevrons present', qa('.pageNav-action').length === 0);
  const firstName = gridPreviews()[0]._icon.name;
  app.loadNextSlice();
  await until(() => gridPreviews().length === 24, 'second slice appended');
  check('next slice appends (12 -> 24)', gridPreviews().length === 24);
  check('append preserves earlier tiles', gridPreviews()[0]._icon.name === firstName);
  // keep loading to the end; the list should stop growing at the category total (38) and mark done.
  app.loadNextSlice();
  await until(() => gridPreviews().length === 36, 'third slice appended');
  app.loadNextSlice();
  await until(() => app.prop.allLoaded, 'all icons loaded');
  check('stops at category total (38)', gridPreviews().length === 38 && app.prop.allLoaded);
  app.loadNextSlice();
  await sleep(40);
  check('no further fetch once exhausted', gridPreviews().length === 38);

  // 3. search: type a name, debounced -> filtered page.
  const input = q('.searchBar');
  input.value = 'mona';
  input.oninput({ target: input });
  await until(() => app.prop.searchQuery === 'mona' && app.prop.icons.length > 0 &&
    app.prop.icons.every((i) => i.name.toLowerCase().includes('mona')), 'debounced search results');
  check('search filters to matches', app.prop.icons.length > 0 && app.prop.icons.every((i) => i.name.toLowerCase().includes('mona')));

  // 4. clear search -> back to a full category page.
  q('.searchClear').click();
  await until(() => app.prop.searchQuery === '' && gridPreviews().length === 12, 'cleared search');
  check('clear search restores category page', gridPreviews().length === 12);

  // 5. select -> set flow.
  const firstPreview = gridPreviews()[0];
  const selName = firstPreview._icon.name;
  firstPreview.click();
  await until(() => !!q('.iconPreview.selected') && !!q('.upload-action'), 'selection + set button');
  check('icon selected (highlight + set button)', !!q('.iconPreview.selected') && !!q('.upload-action'));
  check('selectedIcon set in state', app.prop.selectedIcon && app.prop.selectedIcon.name === selName);

  q('.upload-action').click();                       // press "set"
  check('saving state entered (dim)', !!q('.currentIconPreview.saving') || app.prop.isSaving);
  await until(() => app.prop.currentIcon && app.prop.currentIcon.name === selName && !app.prop.isSaving, 'set committed + readback');
  check('current icon updated after set', app.prop.currentIcon.name === selName);
  check('selection cleared after set', app.prop.selectedIcon == null && !q('.iconPreview.selected'));

  // 6. brightness + power via the popup.
  q('.brightness-action').click();
  await sleep(5);
  check('brightness menu opens', q('.brightness-menu').classList.contains('open'));
  const slider = q('.brightness-slider');
  slider.value = '1';
  slider.oninput();
  slider.onchange();
  await until(() => app.prop.brightness === 1 && !app.prop.isBrightnessBusy, 'brightness committed');
  check('brightness committed to level 1', app.prop.brightness === 1);

  q('.brightness-menu-power').click();
  await until(() => app.prop.isPoweredOff === true, 'power off');
  check('power off reflected', app.prop.isPoweredOff && !!q('.currentIconPreview.poweredOff'));
  check('slider disabled while off', q('.brightness-slider').disabled === true);

  q('.brightness-menu-power').click();
  await until(() => app.prop.isPoweredOff === false, 'power on');
  check('power on restores lit preview', !app.prop.isPoweredOff && !q('.currentIconPreview.poweredOff'));

  app.destroy();
  const failed = results.filter((r) => !r.ok);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed');
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
