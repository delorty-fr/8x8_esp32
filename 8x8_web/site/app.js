/* 8x8_web host: the fetch adapter + mount. Implements the 8x8-ui `api` contract against the
   Pages Functions under /api, then boots the shared UI. Authentication is handled entirely by
   Cloudflare Access (Google) in front of this app — there is no auth code here. */
(function () {
  'use strict';

  function makeApi(base) {
    base = base || '/api';
    var enc = encodeURIComponent;

    function parse(r) {
      if (!r.ok) {
        return r.text().then(function (t) { throw new Error(t || ('HTTP ' + r.status)); });
      }
      return r.json();
    }
    function get(path) { return fetch(base + path).then(parse); }
    function post(path, body) {
      return fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }).then(parse);
    }

    return {
      getCategories: function () { return get('/categories'); },
      getCategoryDetails: function (category) { return get('/category-details?category=' + enc(category)); },
      getCategoryIcons: function (category, startIndex, endIndex) {
        return get('/icons?category=' + enc(category) + '&start=' + startIndex + '&end=' + endIndex);
      },
      search: function (query, category, startIndex, endIndex) {
        return get('/search?query=' + enc(query) + '&category=' + (category ? enc(category) : '') +
          '&start=' + startIndex + '&end=' + endIndex);
      },
      getCurrentIcon: function () { return get('/current'); },
      setIcon: function (name) { return post('/set', { iconRef: name }); },
      powerOn: function () { return post('/power', { power: 'on' }); },
      powerOff: function () { return post('/power', { power: 'off' }); },
      setBrightness: function (level) { return post('/brightness', { brightness: level }); },
      setSchedule: function (wakeMinute, sleepMinute, refreshMinute, timezone) { return post('/schedule', { wakeMinute: wakeMinute, sleepMinute: sleepMinute, refreshMinute: refreshMinute, timezone: timezone }); }
    };
  }

  window.ESP8x8.createApp(document.getElementById('app'), makeApi(), {
    iconsPerPage: 20,
    log: function () { if (window.console) console.log.apply(console, ['[8x8_web]'].concat([].slice.call(arguments))); }
  });

  // expose for tests / debugging
  window.makeApi = makeApi;
})();
