/* 8x8-ui — app (view + flow)
 * The whole 8x8 control interface — search, category nav, paginated icon grid, select -> set flow,
 * current-icon preview, and the power/brightness popup — shared by the MagicMirror module and the
 * standalone web app. Ported from MMM-8x8.js; the ONLY change is that MagicMirror's socket I/O
 * (sendSocketNotification + socketNotificationReceived) is replaced by an injected Promise-based
 * `api` adapter, so each host differs only in how it talks to the backend (sockets vs fetch).
 *
 * Exposes window.ESP8x8.createApp(container, api, options). Loads as a classic <script>.
 *
 * api (all return Promises):
 *   getCategories()                                  -> string[]
 *   getCategoryDetails(category)                     -> { iconsCount }
 *   getCategoryIcons(category, startIndex, endIndex) -> Icon[]
 *   search(query, category, startIndex, endIndex)    -> { iconsCount, icons }
 *   getCurrentIcon()                                 -> Icon & { poweredOff, brightness }
 *   setIcon(name) / powerOn() / powerOff() / setBrightness(level) -> any
 *
 * options: { iconsPerPage = 20, log = function(){} }
 *
 * MIT Licensed.
 */
(function (global) {
  'use strict';

  var ESP8x8 = global.ESP8x8 = global.ESP8x8 || {};
  var R = ESP8x8.renderer;

  function createApp(container, api, options) {
    options = options || {};
    var iconsPerPage = options.iconsPerPage || 20;
    var log = options.log || function () {};

    var app = {
      prop: {
        icons: [],
        isLoadingMore: false,
        allLoaded: false,
        catIconsCount: 0,
        currentIcon: null,
        selectedIcon: null,
        categories: [],
        iconAnimationIndex: 0,
        currentCategoryName: null,
        playAnimation: true,
        searchQuery: '',
        isLoading: true,
        isSaving: false,
        isPoweredOff: false,
        isPowerBusy: false,
        brightness: 3,
        isBrightnessBusy: false,
        wakeMinute: 480,    // 08:00 (minutes since midnight, 15-min steps)
        sleepMinute: 1320,  // 22:00
        refreshMinute: 1,   // device re-check interval (minutes, 1..60, wraps)
        isScheduleBusy: false,
        scheduleMenuOpen: false,
        browseOpen: false
      },
      refs: {},
      iconPreviews: [],
      gridAnimated: [],
      topAnimated: [],
      ICONS: {
        search: String.fromCodePoint(0xe8b6),
        close: String.fromCodePoint(0xe5cd),
        pause: String.fromCodePoint(0xe034),
        play: String.fromCodePoint(0xe037),
        apply: String.fromCodePoint(0xe5c8),      // arrow_forward (set / upload)
        grid: String.fromCodePoint(0xe9b0),       // grid_view (browse icons)
        power: String.fromCodePoint(0xe8ac),      // power_settings_new
        brightnessLow: String.fromCodePoint(0xe1ad),
        brightnessMed: String.fromCodePoint(0xe1c6),
        brightnessHigh: String.fromCodePoint(0xe1ac),
        tune: String.fromCodePoint(0xe429),       // tune (sliders) — settings menu trigger
        chevronUp: String.fromCodePoint(0xe316),  // keyboard_arrow_up
        chevronDown: String.fromCodePoint(0xe313),// keyboard_arrow_down
        arrowRight: String.fromCodePoint(0xe941), // arrow_right_alt (wake -> sleep)
        sun: String.fromCodePoint(0xe518),        // light_mode (wake)
        moon: String.fromCodePoint(0xe51c),       // dark_mode (sleep)
        refresh: String.fromCodePoint(0xe5d5)     // refresh (re-check interval)
      },
      _searchDebounce: null,
      _scheduleOutsideClick: null,
      _scheduleCommitTimer: null,
      _scheduleStampTz: false,   // latched across a debounce batch: did a wake/sleep edit occur? (stamps tz)
      _brightnessCommitTimer: null,
      _posixTz: undefined,   // memoised POSIX TZ for the browser's zone (computed on first schedule write)
      _holdTimer: null,
      _holdRepeat: null,
      _timer: null
    };

    // --- lifecycle --------------------------------------------------------------------------------
    app.start = function () {
      log('Starting 8x8-ui');
      app.renderRoot();
      app.initProps();
      app._timer = setInterval(app.update, 500);
    };

    app.destroy = function () {
      if (app._timer) { clearInterval(app._timer); app._timer = null; }
      if (app._scheduleOutsideClick) { document.removeEventListener('click', app._scheduleOutsideClick); app._scheduleOutsideClick = null; }
      app.stopHold();
      if (app._scheduleCommitTimer) { clearTimeout(app._scheduleCommitTimer); app._scheduleCommitTimer = null; }
      if (app._brightnessCommitTimer) { clearTimeout(app._brightnessCommitTimer); app._brightnessCommitTimer = null; }
      app.teardownInfiniteScroll();
      clearTimeout(app._searchDebounce);
      container.innerHTML = '';
    };

    app.update = function () {
      // Advance the LED animation and repaint every on-screen animated preview IN PLACE — no DOM
      // creation, so animations keep running while an icon is selected or a save is in flight.
      if (!app.prop.playAnimation) return;
      app.prop.iconAnimationIndex += 1;
      if (app.prop.iconAnimationIndex > 100) app.prop.iconAnimationIndex = 0;
      var index = app.prop.iconAnimationIndex;
      var repaint = function (gridEl) {
        if (gridEl && gridEl._cells && gridEl._icon && gridEl._icon.isAnimation) {
          R.paintCells(gridEl, gridEl._icon, index);
        }
      };
      app.gridAnimated.forEach(repaint);
      app.topAnimated.forEach(repaint);
    };

    app.initProps = function () {
      app.sendGetCategories();
      app.sendGetCurrentIcon();
    };

    // --- I/O (promise adapter; responses routed into the same handlers MM used) -------------------
    app._onError = function (err) {
      log('8x8-ui error', err);
      app.prop.isSaving = false;
      app.prop.isLoadingMore = false;
      app.updateLoadMoreSpinner();
      app.prop.isPowerBusy = false;
      app.prop.isBrightnessBusy = false;
      app.prop.isScheduleBusy = false;
      app.updateScheduleMenu();
      if (app.refs.topPanel) {
        app.renderTopPanel();   // re-enable set button + un-dim current icon so the user can retry
      } else {
        app.prop.isLoading = false;
        app.renderRoot();
      }
    };

    app.sendGetCurrentIcon = function () {
      api.getCurrentIcon().then(app._onCurrentIcon).catch(app._onError);
    };
    app.sendGetCategories = function () {
      api.getCategories().then(app._onCategories).catch(app._onError);
    };
    app.sendUpdateIcon = function () {
      if (app.prop.selectedIcon == null) return;
      app.sendSetIconByName(app.prop.selectedIcon.name);
    };
    app.sendSetIconByName = function (name) {
      if (!name) return;
      api.setIcon(name).then(app._onIconSet).catch(app._onError);
    };
    app.togglePower = function () {
      if (app.prop.isPowerBusy) return;
      app.prop.isPowerBusy = true;
      app.updateScheduleMenu();
      if (app.prop.isPoweredOff) {
        api.powerOn().then(app._onPowerOn).catch(app._onError);
      } else {
        api.powerOff().then(app._onPowerOff).catch(app._onError);
      }
    };
    // Brightness is a 3-level stepper (Low/Med/High) that WRAPS. Apply optimistically, then DEBOUNCE the
    // write so a press-and-hold cycle collapses into a single backend call (same pattern as the schedule).
    app._sendBrightness = function () {
      if (app._brightnessCommitTimer) clearTimeout(app._brightnessCommitTimer);
      app._brightnessCommitTimer = setTimeout(function () {
        app._brightnessCommitTimer = null;
        app.prop.isBrightnessBusy = true;
        api.setBrightness(app.prop.brightness).then(app._onBrightness).catch(app._onError);
      }, 500);
    };
    app.commitBrightness = function (level) {
      if (app.prop.isPoweredOff) return;   // no effect while the panel is off; chevrons are disabled too
      app.prop.brightness = app.snapBrightness(level);
      app.updateScheduleMenu();
      app._sendBrightness();
    };
    // The device evaluates the wake/sleep window against its own clock, so it needs the TIMEZONE of
    // whoever set the schedule. The firmware's newlib tzset only understands a POSIX TZ string (e.g.
    // "EST5EDT,M3.2.0,M11.1.0"), not an IANA name, so derive one from the browser's zone: probe the
    // UTC offset across the year to find the standard/DST offsets and the two transition dates, then
    // format them as POSIX Mm.w.d rules. Abbreviations are placeholders ('STD'/'DST') — only the
    // offsets + rules drive the clock math, and letters keep the string inside the API's charset.
    // Computed once per session (the zone doesn't change); null if it can't be derived.
    app.browserPosixTz = function () {
      if (app._posixTz !== undefined) return app._posixTz;
      app._posixTz = null;
      try {
        var zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        var year = new Date().getUTCFullYear();
        // minutes EAST of UTC (local − UTC) at a given instant.
        var eastAt = function (ms) {
          var dtf = new Intl.DateTimeFormat('en-US', {
            timeZone: zone, hour12: false,
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit'
          });
          var p = {};
          dtf.formatToParts(new Date(ms)).forEach(function (x) { if (x.type !== 'literal') p[x.type] = x.value; });
          var asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, (+p.hour) % 24, +p.minute, +p.second);
          return Math.round((asUTC - ms) / 60000);
        };
        // POSIX offset string (west-positive, sign flipped from east).
        var off = function (eastMin) {
          var w = -eastMin, sign = w < 0 ? '-' : '';
          w = Math.abs(w);
          var mm = w % 60;
          return sign + Math.floor(w / 60) + (mm ? ':' + (mm < 10 ? '0' + mm : mm) : '');
        };
        var jan = eastAt(Date.UTC(year, 0, 1, 12)), jul = eastAt(Date.UTC(year, 6, 1, 12));
        var stdE = Math.min(jan, jul), dstE = Math.max(jan, jul);   // DST = clock forward = more east
        if (stdE === dstE) { app._posixTz = 'STD' + off(stdE); return app._posixTz; }   // no DST
        // Scan the year for the two offset changes (day granularity, refined to the hour).
        var DAY = 86400000, trans = [], prev = eastAt(Date.UTC(year, 0, 1));
        for (var d = 1; d <= 366; d++) {
          var t = Date.UTC(year, 0, 1) + d * DAY;
          if (new Date(t).getUTCFullYear() !== year) break;
          var cur = eastAt(t);
          if (cur !== prev) {
            var at = t - DAY;
            for (var h = 1; h <= 24; h++) { if (eastAt(t - DAY + h * 3600000) === cur) { at = t - DAY + h * 3600000; break; } }
            trans.push({ east: cur, at: at, prevEast: prev });
            prev = cur;
          }
        }
        // Describe a transition instant as a POSIX Mm.w.d[/h] rule in local wall-clock terms.
        var rule = function (tr) {
          var l = new Date(tr.at + tr.prevEast * 60000);   // wall clock the instant before the change
          var month = l.getUTCMonth() + 1, dom = l.getUTCDate(), dow = l.getUTCDay();
          var dim = new Date(Date.UTC(year, month, 0)).getUTCDate();
          var week = (dom + 7 > dim) ? 5 : Math.ceil(dom / 7);   // 5 = "last" occurrence
          var hr = l.getUTCHours();
          return 'M' + month + '.' + week + '.' + dow + (hr === 2 ? '' : '/' + hr);   // 02:00 is the POSIX default
        };
        var spring = null, fall = null;
        trans.forEach(function (tr) {
          if (tr.east === dstE && !spring) spring = tr;
          if (tr.east === stdE && !fall) fall = tr;
        });
        if (!spring || !fall) { app._posixTz = 'STD' + off(stdE); return app._posixTz; }
        app._posixTz = 'STD' + off(stdE) + 'DST' + off(dstE) + ',' + rule(spring) + ',' + rule(fall);
      } catch (e) { app._posixTz = null; }
      return app._posixTz;
    };

    // Apply a schedule change optimistically (instant UI), then DEBOUNCE the network write so a burst
    // of taps or a press-and-hold collapses into a single backend call. wake/sleep (the on/off window)
    // and refreshMinute (the device re-check interval) share one debounced write that always ships the
    // full current state, so bumping one never clobbers the other. Only a wake/sleep edit stamps the
    // device TIMEZONE with the editing browser's zone (the window is evaluated in that user's local
    // time); a refresh-only change must NOT relocate the timezone, so it leaves the stored tz alone.
    // `stampTz` latches across a debounce batch — if any edit in the batch touched wake/sleep, send it.
    app._sendSchedule = function (stampTz) {
      if (stampTz) app._scheduleStampTz = true;
      if (app._scheduleCommitTimer) clearTimeout(app._scheduleCommitTimer);
      app._scheduleCommitTimer = setTimeout(function () {
        app._scheduleCommitTimer = null;
        var tz = app._scheduleStampTz ? app.browserPosixTz() : undefined;
        app._scheduleStampTz = false;
        api.setSchedule(app.prop.wakeMinute, app.prop.sleepMinute, app.prop.refreshMinute, tz)
          .then(app._onSchedule).catch(app._onError);
      }, 500);
    };
    app.commitSchedule = function (wakeMinute, sleepMinute) {
      app.prop.wakeMinute = app.snapMinute(wakeMinute);
      app.prop.sleepMinute = app.snapMinute(sleepMinute);
      app.updateScheduleMenu();
      app._sendSchedule(true);    // wake/sleep edit -> stamp the browser timezone
    };
    app.commitRefresh = function (refreshMinute) {
      app.prop.refreshMinute = app.snapRefresh(refreshMinute);
      app.updateScheduleMenu();
      app._sendSchedule(false);   // refresh-only edit -> leave the device timezone untouched
    };

    // --- response handlers (1:1 with MM's socketNotificationReceived branches) --------------------
    app._onCurrentIcon = function (payload) {
      if (payload != null) app.prop.currentIcon = payload;
      app.prop.isSaving = false;
      app.prop.isPoweredOff = !!(payload && payload.poweredOff);
      app.prop.isPowerBusy = false;
      // Don't let a readback (e.g. the one after power-on) clobber an optimistic value whose debounced
      // write hasn't flushed yet — the local value is newer, and the pending write will carry it.
      if (!app._brightnessCommitTimer) {
        app.prop.brightness = (payload && payload.brightness != null) ? payload.brightness : 3;
      }
      app.prop.isBrightnessBusy = false;
      if (!app._scheduleCommitTimer) {
        if (payload && payload.wakeMinute != null) app.prop.wakeMinute = payload.wakeMinute;
        if (payload && payload.sleepMinute != null) app.prop.sleepMinute = payload.sleepMinute;
        if (payload && payload.refreshMinute != null) app.prop.refreshMinute = payload.refreshMinute;
      }
      app.prop.isScheduleBusy = false;
      app.updateScheduleMenu();
      if (app.refs.selectedGridEl) {
        app.refs.selectedGridEl.classList.remove('selected');
        app.refs.selectedGridEl = null;
      }
      app.renderTopPanel();
    };
    app._onPowerOff = function () {
      app.prop.isPoweredOff = true;
      app.prop.isPowerBusy = false;
      app.updateScheduleMenu();
      app.renderTopPanel();
    };
    app._onPowerOn = function () {
      // The backend restored the remembered icon + brightness — pull it to refresh the preview.
      // isPowerBusy stays true until that readback lands (see _onCurrentIcon).
      app.sendGetCurrentIcon();
    };
    app._onBrightness = function () {
      // Keep the local (optimistic) value — do NOT re-GET: a readback can hit an eventually-consistent
      // replica still holding the previous level and make the stepper snap back.
      app.prop.isBrightnessBusy = false;
      app.updateScheduleMenu();
    };
    app._onSchedule = function () {
      // Keep the local (optimistic) value — do NOT re-GET, same reasoning as _onBrightness.
      app.prop.isScheduleBusy = false;
      app.updateScheduleMenu();
    };
    app._onIconSet = function () {
      // POST succeeded; keep isSaving true (current icon stays dimmed) until the follow-up GET
      // returns the freshly-set icon.
      app.prop.selectedIcon = null;
      app.sendGetCurrentIcon();
    };
    app._onCategoryIcons = function (payload) {
      var slice = (payload != null && Array.isArray(payload)) ? payload : [];
      app._appendSlice(slice);
    };
    app._onSearch = function (payload) {
      var slice = [];
      if (payload != null) {
        app.prop.catIconsCount = payload.iconsCount;
        slice = Array.isArray(payload.icons) ? payload.icons : [];
      }
      app._appendSlice(slice);
    };
    // Append a freshly-fetched slice and mark the list exhausted once a short (or empty)
    // slice comes back — this detects the end independently of the total count, so it also
    // handles empty categories / zero-result searches without re-fetching on every scroll.
    app._appendSlice = function (slice) {
      app.prop.icons = app.prop.icons.concat(slice);
      if (slice.length < iconsPerPage) app.prop.allLoaded = true;
      app.prop.isLoadingMore = false;
      app.renderGrid(true);
    };
    app._onCategoryDetails = function (payload) {
      if (payload != null) {
        app.prop.iconAnimationIndex = 0;
        app.prop.catIconsCount = payload.iconsCount;
        app.loadNextSlice();
      }
    };
    app._onCategories = function (payload) {
      if (payload != null) {
        app.prop.categories = payload;
        app.prop.isLoading = false;
        app.renderRoot();
        if (!app.prop.currentCategoryName && payload.length > 0) {
          app.setCurrentCategory(payload[0]);
        }
      }
    };

    // --- settings menu (schedule + refresh + brightness + power) ----------------------------------
    app.toggleScheduleMenu = function () {
      app.setScheduleMenuOpen(!app.prop.scheduleMenuOpen);
    };
    app.setScheduleMenuOpen = function (open) {
      app.prop.scheduleMenuOpen = open;
      if (app.refs.scheduleMenu) app.refs.scheduleMenu.classList.toggle('open', open);
      if (app.refs.scheduleButton) app.refs.scheduleButton.classList.toggle('menu-open', open);
      if (open) {
        app._scheduleOutsideClick = function (e) {
          if (app.refs.scheduleMenu && app.refs.scheduleMenu.contains(e.target)) return;
          if (app.refs.scheduleButton && app.refs.scheduleButton.contains(e.target)) return;
          app.setScheduleMenuOpen(false);
        };
        setTimeout(function () { document.addEventListener('click', app._scheduleOutsideClick); }, 0);
      } else if (app._scheduleOutsideClick) {
        document.removeEventListener('click', app._scheduleOutsideClick);
        app._scheduleOutsideClick = null;
      }
    };

    // --- search -----------------------------------------------------------------------------------
    app.hasQuery = function () {
      return (app.prop.searchQuery || '').trim() !== '';
    };
    app.onSearchInput = function (value) {
      app.prop.searchQuery = value;
      app.updateClearButton();
      clearTimeout(app._searchDebounce);
      app._searchDebounce = setTimeout(app.applyFilter, 300);
    };
    app.clearSearch = function () {
      clearTimeout(app._searchDebounce);
      app.prop.searchQuery = '';
      if (app.refs.searchInput) app.refs.searchInput.value = '';
      app.updateClearButton();
      app.applyFilter();
    };
    app.updateClearButton = function () {
      if (app.refs.clearBtn) {
        app.refs.clearBtn.style.visibility = app.prop.searchQuery ? 'visible' : 'hidden';
      }
    };
    app.applyFilter = function () {
      app.resetGrid();
      if (app.hasQuery()) {
        app.setGridLoading();
        app.loadNextSlice();
      } else if (app.prop.currentCategoryName) {
        app.reloadCategory();
      } else {
        app.renderGrid();
      }
    };

    // --- paging / category ------------------------------------------------------------------------
    // Clear the loaded list and reset the infinite-scroll state; used whenever the result set
    // changes wholesale (category switch, new search, filter change).
    app.resetGrid = function () {
      app.prop.icons = [];
      app.prop.catIconsCount = 0;
      app.prop.allLoaded = false;
      app.prop.isLoadingMore = false;
    };
    // Fetch the next slice of icons (starting just past what's already loaded) and append it.
    // Triggered by infinite scroll and by the initial load of a category/search.
    app.loadNextSlice = function () {
      if (app.prop.isLoadingMore || app.prop.allLoaded) return;
      app.prop.isLoadingMore = true;
      app.updateLoadMoreSpinner();
      var startIndex = app.prop.icons.length;
      var endIndex = startIndex + iconsPerPage - 1;
      if (app.hasQuery()) {
        api.search(app.prop.searchQuery.trim(), app.prop.currentCategoryName || null, startIndex, endIndex)
          .then(app._onSearch).catch(app._onError);
      } else {
        api.getCategoryIcons(app.prop.currentCategoryName, startIndex, endIndex)
          .then(app._onCategoryIcons).catch(app._onError);
      }
    };
    app.reloadCategory = function () {
      app.resetGrid();
      app.setGridLoading();
      api.getCategoryDetails(app.prop.currentCategoryName).then(app._onCategoryDetails).catch(app._onError);
    };
    app.setCurrentCategory = function (categoryName) {
      app.prop.currentCategoryName = categoryName;
      if (app.refs.catButtons) {
        Object.keys(app.refs.catButtons).forEach(function (name) {
          app.refs.catButtons[name].className = (name === categoryName) ? 'currentCatNav-action' : '';
        });
      }
      app.prop.selectedIcon = null;
      app.renderTopPanel();
      if (app.hasQuery()) {
        app.resetGrid();
        app.setGridLoading();
        app.loadNextSlice();
      } else {
        app.reloadCategory();
      }
    };

    // --- selection --------------------------------------------------------------------------------
    app.selectIcon = function (icon, gridEl) {
      if (app.prop.isSaving) return;
      app.prop.selectedIcon = icon;
      if (app.refs.selectedGridEl && app.refs.selectedGridEl !== gridEl) {
        app.refs.selectedGridEl.classList.remove('selected');
      }
      gridEl.classList.add('selected');
      app.refs.selectedGridEl = gridEl;
      app.renderTopPanel();
      // Picking an icon dismisses the (mobile) browse page so the new-vs-current comparison shows.
      // No-op on desktop, where the browse content is always inline.
      app.closeBrowse();
    };
    app.clearSelection = function () {
      if (app.prop.isSaving) return;
      app.prop.selectedIcon = null;
      if (app.refs.selectedGridEl) {
        app.refs.selectedGridEl.classList.remove('selected');
        app.refs.selectedGridEl = null;
      }
      app.renderTopPanel();
    };

    // --- browse page (mobile: full-screen overlay holding search + categories + icon grid) --------
    // Desktop/mirror ignore browseOpen entirely — CSS keeps the browse panel inline there.
    app.openBrowse = function () {
      app.prop.browseOpen = true;
      if (app.refs.moduleDiv) app.refs.moduleDiv.classList.add('browse-open');
    };
    app.closeBrowse = function () {
      app.prop.browseOpen = false;
      if (app.refs.moduleDiv) app.refs.moduleDiv.classList.remove('browse-open');
    };

    // --- DOM builders -----------------------------------------------------------------------------
    app.buildCatNavBar = function () {
      var catNavDivWrapper = document.createElement('div');
      catNavDivWrapper.className = 'catNavBarWrapper';
      var catNavDiv = document.createElement('div');
      catNavDiv.className = 'catNavBar';
      app.refs.catButtons = {};
      (app.prop.categories || []).forEach(function (catName) {
        var switchCatButton = document.createElement('button');
        switchCatButton.textContent = catName;
        if (catName === app.prop.currentCategoryName) {
          switchCatButton.className = 'currentCatNav-action';
        }
        switchCatButton.onclick = function () { app.setCurrentCategory(catName); };
        app.refs.catButtons[catName] = switchCatButton;
        catNavDiv.appendChild(switchCatButton);
      });
      catNavDivWrapper.appendChild(catNavDiv);
      app.refs.catNavBar = catNavDiv;
      return catNavDivWrapper;
    };

    app.buildIconPreview = function (icon, selectable, size) {
      return R.buildIconPreview(icon, size, selectable ? app.selectIcon : null);
    };

    app.buildCurrentIconPreview = function (icon, saving) {
      var currentIconPreviewsDiv = document.createElement('div');
      currentIconPreviewsDiv.className = 'currentIconPreview';
      if (saving) currentIconPreviewsDiv.classList.add('saving');
      if (icon == null) {
        var loadingDiv = document.createElement('div');
        loadingDiv.className = 'sk-pulse';
        currentIconPreviewsDiv.appendChild(loadingDiv);
      } else {
        var grid = app.buildIconPreview(icon, false, 'medium');
        currentIconPreviewsDiv.appendChild(grid);
        if (icon.isAnimation) app.topAnimated.push(grid);
        if (saving) {
          var sp = document.createElement('div');
          sp.className = 'sk-pulse';
          currentIconPreviewsDiv.appendChild(sp);
        }
      }
      return currentIconPreviewsDiv;
    };

    // Reusable circular icon button (Material Symbols glyph in a circle).
    app.buildIconButton = function (opts) {
      var btn = document.createElement('button');
      var cls = 'iconButton ' + (opts.outlined ? 'material-symbols-outlined' : 'material-symbols-rounded');
      if (opts.accent) cls += ' iconButton--accent';
      if (opts.extraClass) cls += ' ' + opts.extraClass;
      btn.className = cls;
      btn.textContent = opts.icon;
      if (opts.disabled) btn.disabled = true;
      if (opts.onClick) btn.onclick = opts.onClick;
      return btn;
    };

    app.buildSetButton = function () {
      var btn = app.buildIconButton({
        icon: app.ICONS.apply,
        accent: true,
        extraClass: 'upload-action',
        disabled: app.prop.selectedIcon == null || app.prop.isSaving,
        onClick: function () {
          if (app.prop.selectedIcon == null || app.prop.isSaving) return;
          app.prop.isSaving = true;
          app.renderTopPanel();
          app.sendUpdateIcon();
        }
      });
      app.refs.setButton = btn;
      return btn;
    };

    app.buildClearSelectionButton = function () {
      return app.buildIconButton({
        icon: app.ICONS.close,
        extraClass: 'clearSelection-action',
        onClick: app.clearSelection
      });
    };

    app.buildSearchBar = function () {
      var wrap = document.createElement('div');
      wrap.className = 'searchBarWrapper';
      var field = document.createElement('div');
      field.className = 'searchBarField';
      var searchIcon = document.createElement('span');
      searchIcon.className = 'searchIcon material-symbols-rounded';
      searchIcon.textContent = app.ICONS.search;
      var input = document.createElement('input');
      input.type = 'text';
      input.className = 'searchBar';
      input.placeholder = '';
      input.value = app.prop.searchQuery;
      input.oninput = function (e) { app.onSearchInput(e.target.value); };
      app.refs.searchInput = input;
      var clearBtn = document.createElement('button');
      clearBtn.className = 'searchClear material-symbols-outlined';
      clearBtn.textContent = app.ICONS.close;
      clearBtn.onclick = app.clearSearch;
      app.refs.clearBtn = clearBtn;
      field.appendChild(searchIcon);
      field.appendChild(input);
      field.appendChild(clearBtn);
      wrap.appendChild(field);
      app.updateClearButton();
      return wrap;
    };

    app.buildTopPanel = function () {
      var topDiv = document.createElement('div');
      topDiv.className = 'top-panel';
      app.refs.topPanel = topDiv;
      app.renderTopPanel();
      return topDiv;
    };

    // Bottom-center pill on the main page (mobile only) that opens the browse page.
    app.buildBrowseButton = function () {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'browseTrigger';
      var glyph = document.createElement('span');
      glyph.className = 'browseTrigger-icon material-symbols-outlined';
      glyph.textContent = app.ICONS.grid;
      var label = document.createElement('span');
      label.className = 'browseTrigger-label';
      label.textContent = 'Browse';
      btn.appendChild(glyph);
      btn.appendChild(label);
      btn.onclick = app.openBrowse;
      app.refs.browseButton = btn;
      return btn;
    };

    // Top row of the browse page (mobile only): the search bar fills the row with the close button
    // at its right end, so the close sits in the same top-right corner as the brightness button.
    // On desktop this row is `display:contents` (see CSS) so the search returns to the normal flow
    // and the close stays hidden.
    app.buildBrowseTopRow = function () {
      var row = document.createElement('div');
      row.className = 'browseTopRow';
      row.appendChild(app.buildSearchBar());
      var closeBtn = app.buildIconButton({
        icon: app.ICONS.close,
        outlined: true,                 // same font variant as the brightness button
        extraClass: 'browseClose',
        onClick: app.closeBrowse
      });
      row.appendChild(closeBtn);
      app.refs.browseTopRow = row;
      return row;
    };

    // Wraps the search+close row, category nav, and icon grid. Inline on desktop (`display:contents`),
    // a full-screen overlay on mobile.
    app.buildBrowsePanel = function () {
      var panel = document.createElement('div');
      panel.className = 'browsePanel';
      panel.appendChild(app.buildBrowseTopRow());
      panel.appendChild(app.buildCatNavBar());
      panel.appendChild(app.buildCatIcons());
      app.refs.browsePanel = panel;
      return panel;
    };

    app.renderTopPanel = function () {
      var topDiv = app.refs.topPanel;
      if (!topDiv) return;
      topDiv.innerHTML = '';
      app.topAnimated = [];
      if (app.prop.selectedIcon != null) topDiv.classList.add('has-selection');
      else topDiv.classList.remove('has-selection');

      if (app.prop.selectedIcon != null) {
        var selCol = document.createElement('div');
        selCol.className = 'selectedColumn';
        selCol.appendChild(app.buildCurrentIconPreview(app.prop.selectedIcon, false));
        selCol.appendChild(app.buildClearSelectionButton());
        topDiv.appendChild(selCol);
        topDiv.appendChild(app.buildSetButton());
      }
      if (app.prop.isPoweredOff) {
        var offCol = document.createElement('div');
        offCol.className = 'currentIconPreview poweredOff';
        var grid = app.buildIconPreview(app.prop.currentIcon, false, 'medium');
        R.paintCells(grid, grid._icon, 0);   // frozen on frame 0 (null-safe)
        offCol.appendChild(grid);
        topDiv.appendChild(offCol);
      } else {
        topDiv.appendChild(app.buildCurrentIconPreview(app.prop.currentIcon, app.prop.isSaving));
      }
    };

    // --- schedule (on/off hours) menu -------------------------------------------------------------
    app.buildScheduleButton = function () {
      var btn = app.buildIconButton({
        icon: app.ICONS.tune,
        outlined: true,
        extraClass: 'schedule-action',
        onClick: app.toggleScheduleMenu
      });
      app.refs.scheduleButton = btn;
      return btn;
    };
    // minutes-of-day helpers (15-min grid, wraps across midnight).
    app.snapMinute = function (m) {
      m = Math.round((m || 0) / 15) * 15;
      return ((m % 1440) + 1440) % 1440;
    };
    app.fmtTime = function (m) {
      m = app.snapMinute(m);
      var h = Math.floor(m / 60), mm = m % 60;
      return (h < 10 ? '0' + h : h) + ':' + (mm < 10 ? '0' + mm : mm);
    };
    // Refresh interval in whole minutes, wrapping within 1..60 (60 + up -> 1, 1 + down -> 60).
    app.snapRefresh = function (m) {
      m = Math.round(m);
      if (isNaN(m)) m = 1;
      return ((m - 1) % 60 + 60) % 60 + 1;   // wrap into 1..60
    };
    app.fmtRefresh = function (m) { return app.snapRefresh(m) + 'm'; };
    // Brightness level wrapping within 1..3 (High + up -> Low, Low + down -> High).
    app.snapBrightness = function (l) {
      l = Math.round(l);
      if (isNaN(l)) l = 3;
      return ((l - 1) % 3 + 3) % 3 + 1;   // wrap into 1..3
    };
    app.BRIGHTNESS_NAMES = { 1: 'Low', 2: 'Med', 3: 'High' };

    // Press-and-hold auto-repeat for the steppers: one step immediately, then accelerate after a
    // short delay so a large adjustment isn't dozens of taps. Any pointer/leave/up ends it.
    app.stopHold = function () {
      if (app._holdTimer) { clearTimeout(app._holdTimer); app._holdTimer = null; }
      if (app._holdRepeat) { clearInterval(app._holdRepeat); app._holdRepeat = null; }
    };
    app.startHold = function (fn) {
      app.stopHold();
      fn();  // immediate first step
      app._holdTimer = setTimeout(function () {
        app._holdRepeat = setInterval(fn, 120);
      }, 350);
    };

    // A ghost chevron that runs `step` on press + hold-to-repeat, then swallows the trailing click so
    // it isn't double-counted. Keyboard (Enter/Space) and synthetic .click() fire click with no
    // preceding press, so that path steps once — keeping the control keyboard-accessible. Shared by the
    // time steppers and the refresh stepper. `areaClass` places it in the menu grid via grid-area.
    app.buildStepButton = function (glyph, step, label, areaClass) {
      var b = app.buildIconButton({ icon: glyph, outlined: true, extraClass: 'iconButton--ghost schedule-step ' + areaClass });
      b.setAttribute('aria-label', label);
      var pointerStepped = false;
      b.addEventListener('mousedown', function () { pointerStepped = true; app.startHold(step); });
      b.addEventListener('touchstart', function (e) { e.preventDefault(); pointerStepped = true; app.startHold(step); }, { passive: false });
      ['mouseup', 'mouseleave', 'touchend', 'touchcancel'].forEach(function (ev) {
        b.addEventListener(ev, app.stopHold);
      });
      b.onclick = function (e) {
        e.preventDefault();
        if (pointerStepped) { pointerStepped = false; return; }
        step();
      };
      return b;
    };

    // A ±15-min stepper (top to bottom): day icon, up chevron, HH:MM (medium), down chevron.
    // `which` is 'wake'|'sleep'.
    app.buildTimeStepper = function (which) {
      var isWake = which === 'wake';
      var col = document.createElement('div');
      col.className = 'schedule-stepper';

      var dayIcon = document.createElement('span');
      dayIcon.className = 'schedule-dayicon material-symbols-outlined ' + (isWake ? 'ga-wsun' : 'ga-ssun');
      dayIcon.textContent = isWake ? app.ICONS.sun : app.ICONS.moon;
      dayIcon.setAttribute('aria-hidden', 'true');
      dayIcon.title = isWake ? 'Wake-up time' : 'Sleep time';

      // Step by ±15, enforcing wake < sleep (>=15 min apart) with no wrap: wake clamps to
      // [00:00, sleep-15] and sleep to [wake+15, 23:45]. A no-op at the bound (so hold-repeat stops).
      var bump = function (delta) {
        return function () {
          if (isWake) {
            var nw = Math.max(0, Math.min(app.prop.wakeMinute + delta, app.prop.sleepMinute - 15));
            if (nw !== app.prop.wakeMinute) app.commitSchedule(nw, app.prop.sleepMinute);
          } else {
            var ns = Math.min(1425, Math.max(app.prop.sleepMinute + delta, app.prop.wakeMinute + 15));
            if (ns !== app.prop.sleepMinute) app.commitSchedule(app.prop.wakeMinute, ns);
          }
        };
      };
      var mkStep = function (glyph, delta, label, areaClass) {
        return app.buildStepButton(glyph, bump(delta), label + ' ' + which + ' time by 15 minutes', areaClass);
      };

      var time = document.createElement('div');
      time.className = 'schedule-time ' + (isWake ? 'ga-wtime' : 'ga-stime');
      app.refs[isWake ? 'scheduleWakeTime' : 'scheduleSleepTime'] = time;

      var up = mkStep(app.ICONS.chevronUp, 15, 'Increase', isWake ? 'ga-wup' : 'ga-sup');
      var down = mkStep(app.ICONS.chevronDown, -15, 'Decrease', isWake ? 'ga-wdown' : 'ga-sdown');
      app.refs[isWake ? 'scheduleWakeUp' : 'scheduleSleepUp'] = up;
      app.refs[isWake ? 'scheduleWakeDown' : 'scheduleSleepDown'] = down;

      col.appendChild(dayIcon);   // icon on top
      col.appendChild(up);
      col.appendChild(time);
      col.appendChild(down);
      return col;
    };

    // The re-check-interval stepper (3rd column): refresh icon, up chevron, "Nm", down chevron. Unlike
    // the time steppers it WRAPS (snapRefresh) within 1..60, so neither chevron ever disables.
    app.buildRefreshStepper = function () {
      var col = document.createElement('div');
      col.className = 'schedule-stepper';

      var icon = document.createElement('span');
      icon.className = 'schedule-dayicon ga-rsun material-symbols-outlined';
      icon.textContent = app.ICONS.refresh;
      icon.setAttribute('aria-hidden', 'true');
      icon.title = 'Config refresh interval';

      var bump = function (delta) {
        return function () { app.commitRefresh(app.prop.refreshMinute + delta); };
      };

      var time = document.createElement('div');
      time.className = 'schedule-time ga-rtime';
      app.refs.scheduleRefreshTime = time;

      var up = app.buildStepButton(app.ICONS.chevronUp, bump(1), 'Increase refresh interval by 1 minute', 'ga-rup');
      var down = app.buildStepButton(app.ICONS.chevronDown, bump(-1), 'Decrease refresh interval by 1 minute', 'ga-rdown');

      col.appendChild(icon);   // icon on top
      col.appendChild(up);
      col.appendChild(time);
      col.appendChild(down);
      return col;
    };

    // The brightness stepper (4th column): a level icon on top, up chevron, "Low/Med/High", down
    // chevron. Like refresh it WRAPS (snapBrightness) within the 3 levels. Disabled while powered off.
    app.buildBrightnessStepper = function () {
      var col = document.createElement('div');
      col.className = 'schedule-stepper';

      var icon = document.createElement('span');
      icon.className = 'schedule-dayicon ga-bsun material-symbols-outlined';
      icon.setAttribute('aria-hidden', 'true');
      icon.title = 'Brightness';
      app.refs.scheduleBrightnessIcon = icon;   // glyph reflects the level (set in updateScheduleMenu)

      var bump = function (delta) {
        return function () { app.commitBrightness(app.prop.brightness + delta); };
      };

      var value = document.createElement('div');
      value.className = 'schedule-time ga-btime';
      app.refs.scheduleBrightnessValue = value;

      var up = app.buildStepButton(app.ICONS.chevronUp, bump(1), 'Increase brightness', 'ga-bup');
      var down = app.buildStepButton(app.ICONS.chevronDown, bump(-1), 'Decrease brightness', 'ga-bdown');
      app.refs.scheduleBrightnessUp = up;
      app.refs.scheduleBrightnessDown = down;

      col.appendChild(icon);   // icon on top
      col.appendChild(up);
      col.appendChild(value);
      col.appendChild(down);
      return col;
    };

    // A thin vertical rule for the steppers grid. Each needs its own grid-area (dv1/dv2/dv3) — several
    // elements can't share one. Occupies only the up/value/down rows, so it centres on the stepper
    // group (not the icon row above).
    app.buildScheduleDivider = function (areaClass) {
      var d = document.createElement('span');
      d.className = 'schedule-divider ' + areaClass;
      d.setAttribute('aria-hidden', 'true');
      return d;
    };

    // The power toggle (last column): a single ghost power button, master on/off gate. Centred on the
    // stepper group (spans the up/value/down rows, not the icon row).
    app.buildPowerToggle = function () {
      var btn = app.buildIconButton({
        icon: app.ICONS.power,
        outlined: true,
        extraClass: 'iconButton--ghost schedule-power ga-pwr',
        onClick: app.togglePower
      });
      app.refs.schedulePowerButton = btn;
      return btn;
    };

    app.buildScheduleMenu = function () {
      if (app._scheduleOutsideClick) { document.removeEventListener('click', app._scheduleOutsideClick); app._scheduleOutsideClick = null; }
      app.prop.scheduleMenuOpen = false;
      var menu = document.createElement('div');
      menu.className = 'schedule-menu';
      menu.onclick = function (e) { e.stopPropagation(); };

      var steppers = document.createElement('div');
      steppers.className = 'schedule-steppers';
      var arrow = document.createElement('span');
      arrow.className = 'schedule-arrow material-symbols-outlined';
      arrow.textContent = app.ICONS.arrowRight;
      arrow.setAttribute('aria-hidden', 'true');

      // Layout: wake → sleep | refresh | brightness | power, with a thin rule before each of the last
      // three controls.
      steppers.appendChild(app.buildTimeStepper('wake'));
      steppers.appendChild(arrow);
      steppers.appendChild(app.buildTimeStepper('sleep'));
      steppers.appendChild(app.buildScheduleDivider('ga-dv1'));
      steppers.appendChild(app.buildRefreshStepper());
      steppers.appendChild(app.buildScheduleDivider('ga-dv2'));
      steppers.appendChild(app.buildBrightnessStepper());
      steppers.appendChild(app.buildScheduleDivider('ga-dv3'));
      steppers.appendChild(app.buildPowerToggle());

      menu.appendChild(steppers);
      app.refs.scheduleMenu = menu;
      app.updateScheduleMenu();
      return menu;
    };
    app.updateScheduleMenu = function () {
      var w = app.prop.wakeMinute, s = app.prop.sleepMinute;
      if (app.refs.scheduleWakeTime) app.refs.scheduleWakeTime.textContent = app.fmtTime(w);
      if (app.refs.scheduleSleepTime) app.refs.scheduleSleepTime.textContent = app.fmtTime(s);
      if (app.refs.scheduleRefreshTime) app.refs.scheduleRefreshTime.textContent = app.fmtRefresh(app.prop.refreshMinute);
      // Enforce wake < sleep (>=15 min apart): grey out the chevron that would break the order or
      // run off the day.
      if (app.refs.scheduleWakeUp) app.refs.scheduleWakeUp.disabled = w >= s - 15;
      if (app.refs.scheduleWakeDown) app.refs.scheduleWakeDown.disabled = w <= 0;
      if (app.refs.scheduleSleepUp) app.refs.scheduleSleepUp.disabled = s >= 1425;
      if (app.refs.scheduleSleepDown) app.refs.scheduleSleepDown.disabled = s <= w + 15;

      // Brightness: value + level-reflecting icon; chevrons disabled while the panel is off (no effect).
      var lvl = app.prop.brightness || 3;
      var glyphs = { 1: app.ICONS.brightnessLow, 2: app.ICONS.brightnessMed, 3: app.ICONS.brightnessHigh };
      var off = app.prop.isPoweredOff;
      if (app.refs.scheduleBrightnessValue) app.refs.scheduleBrightnessValue.textContent = app.BRIGHTNESS_NAMES[lvl] || 'High';
      if (app.refs.scheduleBrightnessIcon) app.refs.scheduleBrightnessIcon.textContent = glyphs[lvl] || app.ICONS.brightnessHigh;
      if (app.refs.scheduleBrightnessUp) app.refs.scheduleBrightnessUp.disabled = off;
      if (app.refs.scheduleBrightnessDown) app.refs.scheduleBrightnessDown.disabled = off;

      // Power toggle: dim/greyed when off; disabled while a power write is in flight.
      if (app.refs.schedulePowerButton) {
        app.refs.schedulePowerButton.disabled = app.prop.isPowerBusy;
        app.refs.schedulePowerButton.classList.toggle('powered-off', off);
        app.refs.schedulePowerButton.title = off ? 'Turn on' : 'Turn off';
      }
    };

    app.buildCatIcons = function () {
      var previewDiv = document.createElement('div');
      previewDiv.className = 'catIcons';
      var page = document.createElement('div');
      page.className = 'iconPreviewPage';
      app.refs.iconPreviewPage = page;
      previewDiv.appendChild(page);
      app.renderGrid();
      app.setupInfiniteScroll();
      return previewDiv;
    };

    app.setGridLoading = function () {
      var page = app.refs.iconPreviewPage;
      if (!page) return;
      page.innerHTML = '';
      app.iconPreviews = [];
      app.gridAnimated = [];
      app.refs.selectedGridEl = null;
      app.releaseSentinel();
      var pulse = document.createElement('div');
      pulse.className = 'sk-pulse';
      page.appendChild(pulse);
    };

    // Render the grid. With `append`, only the icons not yet rendered are built and added to the
    // end (infinite scroll); otherwise the grid is rebuilt from scratch. A fresh render also runs
    // when nothing is on screen yet (e.g. right after setGridLoading's spinner), which clears it.
    app.renderGrid = function (append) {
      var page = app.refs.iconPreviewPage;
      if (!page) return;
      var startFrom;
      if (!append || app.iconPreviews.length === 0) {
        page.innerHTML = '';
        app.iconPreviews = [];
        app.gridAnimated = [];
        app.refs.selectedGridEl = null;
        app.releaseSentinel();
        startFrom = 0;
      } else {
        startFrom = app.iconPreviews.length;
      }
      var icons = app.prop.icons || [];
      for (var i = startFrom; i < icons.length; i++) {
        var icon = icons[i];
        var grid = app.buildIconPreview(icon, true, 'small');
        if (app.prop.selectedIcon != null && app.prop.selectedIcon === icon) {
          grid.classList.add('selected');
          app.refs.selectedGridEl = grid;
        }
        app.iconPreviews.push({ icon: icon, gridEl: grid });
        if (icon.isAnimation) app.gridAnimated.push(grid);
        page.appendChild(grid);
      }
      app.ensureSentinel();
    };

    // --- infinite scroll --------------------------------------------------------------------------
    // A sentinel kept as the last child of the scroll area: observing it is how we detect the user
    // has scrolled near the bottom, and it doubles as the "loading more" spinner.
    // Drop the current sentinel (and stop observing it) before the grid is cleared/rebuilt, so the
    // observer never holds on to a detached node.
    app.releaseSentinel = function () {
      if (app._io && app.refs.gridSentinel) app._io.unobserve(app.refs.gridSentinel);
      app.refs.gridSentinel = null;
    };
    app.ensureSentinel = function () {
      var page = app.refs.iconPreviewPage;
      if (!page) return;
      if (!app.refs.gridSentinel) {
        var sentinel = document.createElement('div');
        sentinel.className = 'iconPreviewSentinel';
        var pulse = document.createElement('div');
        pulse.className = 'sk-pulse';
        sentinel.appendChild(pulse);
        app.refs.gridSentinel = sentinel;
      }
      page.appendChild(app.refs.gridSentinel);   // (re)position it after the newest tiles
      app.updateLoadMoreSpinner();
      if (app._io) {
        // Re-observe so that, if the sentinel is still on screen after appending (content didn't
        // fill the viewport), the observer fires again and the next slice loads — until it's full
        // or everything is loaded.
        app._io.unobserve(app.refs.gridSentinel);
        if (!app.prop.allLoaded) app._io.observe(app.refs.gridSentinel);
      }
    };

    app.updateLoadMoreSpinner = function () {
      if (app.refs.gridSentinel) {
        app.refs.gridSentinel.classList.toggle('loading', !!app.prop.isLoadingMore);
      }
    };

    app.setupInfiniteScroll = function () {
      app.teardownInfiniteScroll();
      var page = app.refs.iconPreviewPage;
      if (!page) return;
      if (typeof IntersectionObserver !== 'undefined') {
        app._io = new IntersectionObserver(function (entries) {
          for (var i = 0; i < entries.length; i++) {
            if (entries[i].isIntersecting) { app.loadNextSlice(); break; }
          }
        }, { root: page, rootMargin: '200px' });
        if (app.refs.gridSentinel && !app.prop.allLoaded) app._io.observe(app.refs.gridSentinel);
      } else {
        // Fallback for environments without IntersectionObserver (e.g. the jsdom smoke test): load
        // the next slice when the user scrolls near the bottom of the grid.
        app._onGridScroll = function () {
          if (page.scrollTop + page.clientHeight >= page.scrollHeight - 200) app.loadNextSlice();
        };
        page.addEventListener('scroll', app._onGridScroll);
      }
    };

    app.teardownInfiniteScroll = function () {
      if (app._io) { app._io.disconnect(); app._io = null; }
      if (app._onGridScroll && app.refs.iconPreviewPage) {
        app.refs.iconPreviewPage.removeEventListener('scroll', app._onGridScroll);
      }
      app._onGridScroll = null;
    };

    // Build the whole module subtree into `container` (equivalent of MM's getDom()). Called once at
    // first paint (loading spinner), then again when categories arrive (full chrome).
    app.renderRoot = function () {
      var moduleDiv = document.createElement('div');
      moduleDiv.className = 'MM8x8';
      app.refs = { moduleDiv: moduleDiv };

      if (app.prop.isLoading) {
        var loadingDiv = document.createElement('div');
        loadingDiv.className = 'sk-pulse';
        moduleDiv.appendChild(loadingDiv);
      } else {
        moduleDiv.appendChild(app.buildScheduleButton());
        moduleDiv.appendChild(app.buildScheduleMenu());
        moduleDiv.appendChild(app.buildTopPanel());
        moduleDiv.appendChild(app.buildBrowseButton());
        moduleDiv.appendChild(app.buildBrowsePanel());
      }

      // Re-assert the browse-open state across full rebuilds (categories load / error retry).
      if (app.prop.browseOpen) moduleDiv.classList.add('browse-open');

      container.innerHTML = '';
      container.appendChild(moduleDiv);
    };

    app.start();
    return app;
  }

  ESP8x8.createApp = createApp;
})(typeof window !== 'undefined' ? window : this);
