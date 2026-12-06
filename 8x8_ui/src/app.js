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
        brightnessMenuOpen: false,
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
        brightnessHigh: String.fromCodePoint(0xe1ac)
      },
      _searchDebounce: null,
      _menuOutsideClick: null,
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
      if (app._menuOutsideClick) { document.removeEventListener('click', app._menuOutsideClick); app._menuOutsideClick = null; }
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
      app.updateBrightnessMenu();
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
      app.updateBrightnessMenu();
      if (app.prop.isPoweredOff) {
        api.powerOn().then(app._onPowerOn).catch(app._onError);
      } else {
        api.powerOff().then(app._onPowerOff).catch(app._onError);
      }
    };
    app.commitBrightness = function (level) {
      if (level < 1 || level > 3) return;
      app.prop.isBrightnessBusy = true;
      api.setBrightness(level).then(app._onBrightness).catch(app._onError);
    };

    // --- response handlers (1:1 with MM's socketNotificationReceived branches) --------------------
    app._onCurrentIcon = function (payload) {
      if (payload != null) app.prop.currentIcon = payload;
      app.prop.isSaving = false;
      app.prop.isPoweredOff = !!(payload && payload.poweredOff);
      app.prop.isPowerBusy = false;
      app.prop.brightness = (payload && payload.brightness != null) ? payload.brightness : 3;
      app.prop.isBrightnessBusy = false;
      app.updateBrightnessMenu();
      if (app.refs.selectedGridEl) {
        app.refs.selectedGridEl.classList.remove('selected');
        app.refs.selectedGridEl = null;
      }
      app.renderTopPanel();
    };
    app._onPowerOff = function () {
      app.prop.isPoweredOff = true;
      app.prop.isPowerBusy = false;
      app.updateBrightnessMenu();
      app.renderTopPanel();
    };
    app._onPowerOn = function () {
      // The backend restored the remembered icon + brightness — pull it to refresh the preview.
      // isPowerBusy stays true until that readback lands (see _onCurrentIcon).
      app.sendGetCurrentIcon();
    };
    app._onBrightness = function () {
      // Keep the local (optimistic) value — do NOT re-GET: a readback can hit an eventually-consistent
      // replica still holding the previous level and make the slider snap back.
      app.prop.isBrightnessBusy = false;
      app.updateBrightnessMenu();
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

    // --- brightness/power menu --------------------------------------------------------------------
    app.toggleBrightnessMenu = function () {
      app.setBrightnessMenuOpen(!app.prop.brightnessMenuOpen);
    };
    app.setBrightnessMenuOpen = function (open) {
      app.prop.brightnessMenuOpen = open;
      if (app.refs.brightnessMenu) app.refs.brightnessMenu.classList.toggle('open', open);
      if (app.refs.brightnessButton) app.refs.brightnessButton.classList.toggle('menu-open', open);
      if (open) {
        app._menuOutsideClick = function (e) {
          if (app.refs.brightnessMenu && app.refs.brightnessMenu.contains(e.target)) return;
          if (app.refs.brightnessButton && app.refs.brightnessButton.contains(e.target)) return;
          app.setBrightnessMenuOpen(false);
        };
        setTimeout(function () { document.addEventListener('click', app._menuOutsideClick); }, 0);
      } else if (app._menuOutsideClick) {
        document.removeEventListener('click', app._menuOutsideClick);
        app._menuOutsideClick = null;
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

    app.buildBrightnessButton = function () {
      var btn = app.buildIconButton({
        icon: app.ICONS.brightnessHigh,
        outlined: true,
        extraClass: 'brightness-action',
        onClick: app.toggleBrightnessMenu
      });
      app.refs.brightnessButton = btn;
      app.updateBrightnessButton();
      return btn;
    };
    app.updateBrightnessButton = function () {
      var btn = app.refs.brightnessButton;
      if (!btn) return;
      var glyphs = { 1: app.ICONS.brightnessLow, 2: app.ICONS.brightnessMed, 3: app.ICONS.brightnessHigh };
      btn.textContent = glyphs[app.prop.brightness] || app.ICONS.brightnessHigh;
      btn.classList.toggle('powered-off', app.prop.isPoweredOff);
    };

    app.buildBrightnessMenu = function () {
      if (app._menuOutsideClick) { document.removeEventListener('click', app._menuOutsideClick); app._menuOutsideClick = null; }
      app.prop.brightnessMenuOpen = false;
      var menu = document.createElement('div');
      menu.className = 'brightness-menu';
      menu.onclick = function (e) { e.stopPropagation(); };
      var label = document.createElement('div');
      label.className = 'brightness-menu-label';
      app.refs.brightnessLabel = label;
      // The slider sits over a drawn track + coloured fill so a bar below the dot shows the level.
      var sliderWrap = document.createElement('div');
      sliderWrap.className = 'brightness-slider-wrap';
      var track = document.createElement('div');
      track.className = 'brightness-track';
      var fill = document.createElement('div');
      fill.className = 'brightness-fill';
      app.refs.brightnessFill = fill;
      var slider = document.createElement('input');
      slider.type = 'range';
      slider.min = '1'; slider.max = '3'; slider.step = '1';
      slider.className = 'brightness-slider';
      slider.oninput = function () {
        app.prop.brightness = parseInt(slider.value, 10);
        app.updateBrightnessButton();
        app.updateBrightnessLabel();
        app.updateBrightnessFill();
      };
      slider.onchange = function () { app.commitBrightness(parseInt(slider.value, 10)); };
      app.refs.brightnessSlider = slider;
      sliderWrap.appendChild(track);
      sliderWrap.appendChild(fill);
      sliderWrap.appendChild(slider);
      app.refs.brightnessSliderWrap = sliderWrap;
      var powerBtn = app.buildIconButton({
        icon: app.ICONS.power,
        outlined: true,
        extraClass: 'brightness-menu-power',
        onClick: app.togglePower
      });
      app.refs.menuPowerButton = powerBtn;
      menu.appendChild(label);
      menu.appendChild(sliderWrap);
      menu.appendChild(powerBtn);
      app.refs.brightnessMenu = menu;
      app.updateBrightnessMenu();
      return menu;
    };
    app.updateBrightnessLabel = function () {
      if (!app.refs.brightnessLabel) return;
      var names = { 1: 'Low', 2: 'Med', 3: 'High' };
      app.refs.brightnessLabel.textContent = app.prop.isPoweredOff ? 'Off' : (names[app.prop.brightness] || 'High');
    };
    // Grow the coloured fill up to the dot's centre: half a thumb + a fraction of the travel. The
    // 9px (half of the 18px thumb) and 102px (120px track − 18px thumb) match .brightness-slider* CSS.
    app.updateBrightnessFill = function () {
      if (!app.refs.brightnessFill) return;
      var level = app.prop.brightness || 3;
      if (level < 1) level = 1;
      if (level > 3) level = 3;
      var frac = (level - 1) / 2;
      app.refs.brightnessFill.style.height = 'calc(9px + ' + frac + ' * 102px)';
    };
    app.updateBrightnessMenu = function () {
      if (app.refs.brightnessSlider) {
        app.refs.brightnessSlider.value = String(app.prop.brightness || 3);
        app.refs.brightnessSlider.disabled = app.prop.isPoweredOff;
      }
      if (app.refs.brightnessSliderWrap) {
        app.refs.brightnessSliderWrap.classList.toggle('powered-off', app.prop.isPoweredOff);
      }
      if (app.refs.menuPowerButton) {
        app.refs.menuPowerButton.disabled = app.prop.isPowerBusy;
        app.refs.menuPowerButton.classList.toggle('powered-off', app.prop.isPoweredOff);
      }
      app.updateBrightnessFill();
      app.updateBrightnessLabel();
      app.updateBrightnessButton();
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
        moduleDiv.appendChild(app.buildBrightnessButton());
        moduleDiv.appendChild(app.buildBrightnessMenu());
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
