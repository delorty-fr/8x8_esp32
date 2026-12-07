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

  // 6. settings popup: wake/sleep + refresh + brightness + power all live here now.
  check('settings menu seeded from current icon', app.prop.wakeMinute === 480 && app.prop.sleepMinute === 1320);
  q('.schedule-action').click();
  await sleep(5);
  check('settings menu opens', q('.schedule-menu').classList.contains('open'));
  check('times render HH:MM', q('.ga-wtime').textContent === '08:00' && q('.ga-stime').textContent === '22:00');

  // Wake down -15 (down ×1): 08:00 -> 07:45. The commit is debounced; the display updates immediately.
  q('.ga-wdown').click();
  check('wake steps down 15m -> 07:45', app.prop.wakeMinute === 465 && q('.ga-wtime').textContent === '07:45');

  // Sleep up +15 (up ×2): 22:00 -> 22:30.
  q('.ga-sup').click();
  q('.ga-sup').click();
  check('sleep steps up 30m -> 22:30', app.prop.sleepMinute === 1350 && q('.ga-stime').textContent === '22:30');

  // Ordering constraint: wake can't reach/pass sleep. Put them adjacent (wake = sleep-15).
  app.commitSchedule(app.prop.sleepMinute - 15, app.prop.sleepMinute);
  check('wake up chevron disabled at sleep-15', q('.ga-wup').disabled === true);
  check('sleep down chevron disabled at wake+15', q('.ga-sdown').disabled === true);
  var beforeWake = app.prop.wakeMinute;
  q('.ga-wup').click();  // disabled -> no-op
  check('wake cannot pass sleep', app.prop.wakeMinute === beforeWake);
  // day-end bound: sleep can't exceed 23:45.
  app.commitSchedule(app.prop.wakeMinute, 1425);
  check('sleep up chevron disabled at 23:45', q('.ga-sup').disabled === true);

  // 8. refresh-interval stepper (3rd column, divided off). Starts at 1m, steps by 1m, wraps 1<->60.
  check('refresh seeded at 1m', app.prop.refreshMinute === 1 && q('.ga-rtime').textContent === '1m');
  q('.ga-rup').click();
  check('refresh up +1 -> 2m', app.prop.refreshMinute === 2 && q('.ga-rtime').textContent === '2m');
  q('.ga-rdown').click();
  q('.ga-rdown').click();   // 2 -> 1 -> wrap to 60
  check('refresh down wraps 1 -> 60m', app.prop.refreshMinute === 60 && q('.ga-rtime').textContent === '60m');
  q('.ga-rup').click();     // 60 -> wrap to 1
  check('refresh up wraps 60 -> 1m', app.prop.refreshMinute === 1 && q('.ga-rtime').textContent === '1m');
  check('refresh chevrons never disable', q('.ga-rup').disabled === false && q('.ga-rdown').disabled === false);

  // 9. brightness stepper (4th column): seeded High(3), steps Low/Med/High, wraps 1<->3.
  check('brightness seeded High', app.prop.brightness === 3 && q('.ga-btime').textContent === 'High');
  q('.ga-bdown').click();
  check('brightness down -> Med', app.prop.brightness === 2 && q('.ga-btime').textContent === 'Med');
  q('.ga-bdown').click();
  check('brightness down -> Low', app.prop.brightness === 1 && q('.ga-btime').textContent === 'Low');
  q('.ga-bdown').click();   // Low -> wrap to High
  check('brightness down wraps Low -> High', app.prop.brightness === 3 && q('.ga-btime').textContent === 'High');
  q('.ga-bup').click();     // High -> wrap to Low
  check('brightness up wraps High -> Low', app.prop.brightness === 1 && q('.ga-btime').textContent === 'Low');

  // 10. power toggle (last column): off dims the preview + disables the brightness chevrons; on restores.
  q('.schedule-power').click();
  await until(() => app.prop.isPoweredOff === true, 'power off');
  check('power off reflected', app.prop.isPoweredOff && !!q('.currentIconPreview.poweredOff'));
  check('power button shows off state', q('.schedule-power').classList.contains('powered-off'));
  check('brightness chevrons disabled while off', q('.ga-bup').disabled === true && q('.ga-bdown').disabled === true);
  q('.schedule-power').click();
  await until(() => app.prop.isPoweredOff === false, 'power on');
  check('power on restores lit preview', !app.prop.isPoweredOff && !q('.currentIconPreview.poweredOff'));

  await sleep(600);  // let the debounced setSchedule/setBrightness writes flush to the mock before teardown
  check('refresh persisted to backend', app.prop.refreshMinute === 1);
  check('brightness persisted to backend', app.prop.brightness === 1);

  // 11. timezone stamping: a WAKE/SLEEP edit stamps the device with the editing browser's zone (as a
  // POSIX rule); a REFRESH-only edit must NOT touch the timezone. Spy on the adapter to see the tz arg.
  const tz = app.browserPosixTz();
  check('browser timezone derived as POSIX rule', typeof tz === 'string' && /^[A-Za-z0-9+:,.\/_ -]{1,48}$/.test(tz));
  const cur = await api.getCurrentIcon();
  check('wake/sleep write stamped the browser timezone', cur.timezone === tz);

  let sentTz = '__unset__';
  const origSetSchedule = api.setSchedule;
  api.setSchedule = function (w, s, r, t) { sentTz = t; return origSetSchedule(w, s, r, t); };

  app.commitRefresh(app.prop.refreshMinute + 1);   // refresh-only edit
  await sleep(600);
  check('refresh-only write does NOT send a timezone', sentTz === undefined);

  app.commitSchedule(app.prop.wakeMinute - 15, app.prop.sleepMinute);   // wake edit
  await sleep(600);
  check('wake edit sends the browser timezone', sentTz === tz);
  api.setSchedule = origSetSchedule;
  app.destroy();
  const failed = results.filter((r) => !r.ok);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed');
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
