/* In-memory mock of the 8x8-ui `api` adapter, backed by the real sample icons. Lets the whole UI
   (browse / search / paginate / select->set / power / brightness) run locally with no backend, for
   development and verification. Exposes window.makeMockApi(). */
(function (global) {
  'use strict';

  function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function buildCatalog() {
    var samples = global.SAMPLE_ICONS || [];
    var byCat = {};
    samples.forEach(function (s) { (byCat[s.category] = byCat[s.category] || []).push(s); });
    // Inflate to a browsable set so pagination/search are exercised across several pages.
    var perCat = { emoji: 38, animals: 24, flags: 20, food: 16, games: 22, sport: 10 };
    var catalog = [];
    Object.keys(perCat).forEach(function (cat) {
      var pool = byCat[cat] || samples;
      for (var i = 0; i < perCat[cat]; i++) {
        var base = pool[i % pool.length];
        var name = i < pool.length ? base.name : base.name + ' ' + (i + 1);
        catalog.push({ id: base.id, name: name, category: cat, isAnimation: base.isAnimation, body: base.body });
      }
    });
    return catalog;
  }

  function makeMockApi(opts) {
    opts = opts || {};
    var latency = opts.latency != null ? opts.latency : 250;
    var catalog = buildCatalog();
    var categories = ['emoji', 'animals', 'flags', 'food', 'games', 'sport'];

    // Backend state (mirrors the Lambda-backed config).
    var state = {
      currentName: 'pizza',
      poweredOff: false,
      brightness: 3,
      wakeMinute: 480,   // 08:00
      sleepMinute: 1320, // 22:00
      refreshMinute: 1,  // re-check interval (minutes)
      timezone: 'EST5EDT,M3.2.0,M11.1.0'
    };
    function iconByName(name) {
      for (var i = 0; i < catalog.length; i++) if (catalog[i].name === name) return catalog[i];
      return catalog[0];
    }
    function inCat(cat) { return catalog.filter(function (c) { return c.category === cat; }); }
    function matches(q, cat) {
      var ql = q.toLowerCase();
      return catalog.filter(function (c) {
        return (!cat || c.category === cat) && c.name.toLowerCase().indexOf(ql) >= 0;
      });
    }

    return {
      getCategories: function () { return delay(latency).then(function () { return categories.slice(); }); },
      getCategoryDetails: function (cat) {
        return delay(latency).then(function () { return { iconsCount: inCat(cat).length }; });
      },
      getCategoryIcons: function (cat, startIndex, endIndex) {
        return delay(latency).then(function () { return inCat(cat).slice(startIndex, endIndex + 1); });
      },
      search: function (query, cat, startIndex, endIndex) {
        return delay(latency).then(function () {
          var all = matches(query, cat);
          return { iconsCount: all.length, icons: all.slice(startIndex, endIndex + 1) };
        });
      },
      getCurrentIcon: function () {
        return delay(latency).then(function () {
          var icon = iconByName(state.currentName);
          return Object.assign({}, icon, {
            poweredOff: state.poweredOff, brightness: state.brightness,
            wakeMinute: state.wakeMinute, sleepMinute: state.sleepMinute,
            refreshMinute: state.refreshMinute, timezone: state.timezone
          });
        });
      },
      setIcon: function (name) { return delay(latency).then(function () { state.currentName = name; state.poweredOff = false; return {}; }); },
      powerOff: function () { return delay(latency).then(function () { state.poweredOff = true; return {}; }); },
      powerOn: function () { return delay(latency).then(function () { state.poweredOff = false; return {}; }); },
      setBrightness: function (level) { return delay(latency).then(function () { state.brightness = level; return {}; }); },
      setSchedule: function (wakeMinute, sleepMinute, refreshMinute, timezone) {
        return delay(latency).then(function () {
          state.wakeMinute = wakeMinute; state.sleepMinute = sleepMinute;
          if (refreshMinute != null) state.refreshMinute = refreshMinute;
          if (timezone != null) state.timezone = timezone;
          return {};
        });
      }
    };
  }

  global.makeMockApi = makeMockApi;
})(typeof window !== 'undefined' ? window : this);
