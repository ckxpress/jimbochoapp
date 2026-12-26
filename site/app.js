/* 義守書店 (jimbocho.app) — browse & search UI.
   No build step, no dependencies: reads site/data/manifest.json, loads the
   slim index shards for browsing, and pulls a full shard only when a book is
   opened. */
(function () {
  'use strict';

  var PAGE_SIZE = 60;

  /**
   * How many rows the *first* page off the database asks for, as against the
   * 60 a precomputed scope file carries.
   *
   * Measured on the live site, the search 香港文學 costs about 95 serial range
   * requests: ~35 into the FTS index at 410–465 MB, which ramp up to 256 KiB
   * as sql.js-httpvfs notices it is reading sequentially, and then **one 32 KiB
   * read per result row** scattered across the `books` table at 0–100 MB. Sixty
   * rows ordered by relevance land on sixty different pages, and nothing about
   * a bigger chunk or a denser table changes that: it is sixty random reads,
   * and SQLite cannot ask for the next one until the last has arrived.
   *
   * So the row count *is* the latency. Eighteen fills the grid above the fold
   * at desktop width and more than fills it on a phone; the rest arrives by
   * the usual infinite scroll while the reader is already reading. Browsing is
   * untouched — a scope page is one static file and costs one request whether
   * it holds 18 rows or 60.
   */
  var FIRST_DB_ROWS = 18;
  var DATA = 'data/';

  var state = {
    q: '',
    filters: {},
    sort: 'relevance',
    view: localStorage.getItem('view') || 'grid',
    page: 1,
  };

  var manifest = null;
  var rows = [];
  var byId = new Map();
  var fullShards = new Map();
  var results = [];
  /* How far into the browse order the next page should start. Not
     results.length: the landing view's first screenful is one book per
     publisher, chosen at build time, which is not a prefix of the browse
     order at all — so it starts from 0 there and the spread's own books are
     dropped as they come round. */
  var browseOffset = 0;
  /* Cards on screen that a later page's duplicate can be folded into, keyed by
     dedupeKey(). Cleared whenever the grid is, and carried across appends:
     infinite scroll means the second copy of a book can arrive sixty results
     after the first, and a fold that only looked within one page would miss
     most of them. */
  var shown = new Map();
  var totalBooks = 0;
  // Whether the Chinese filter is the site's doing rather than the reader's.
  var openedInChinese = false;
  var CJK_CHAR = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
  var firstPage = null;      // precomputed landing views, keyed by language scope
  var sourcePrepared = null; // the open-the-backend promise, created once
  var searchingTimer = null; // delays the skeleton so a fast query cannot flash it
  var totalResults = 0;
  /* False when the API capped the count rather than paying for an exact
     one. Only the search API sets it; the file backend always counts. */
  var totalExact = true;
  var source = null; // JsonSource or SqliteSource, chosen by the manifest
  var renderToken = 0; // guards against out-of-order async renders

  /* Whether records that are indistinguishable on screen share a card — see
     site/dedupe.js for what counts as indistinguishable. On by default,
     because the duplication is an artefact of how the catalogue is stored and
     not something a reader asked to see. Off is a real answer, so it is a
     setting on 資料說明 rather than a constant: a reader checking what the
     catalogue actually holds wants every record, one card each. */
  var grouping = localStorage.getItem('grouping') !== 'off';
  var lastWritten = null; // the hash this app wrote, to skip echoing it back
  var dbFallbackReason = ''; // set when the database was rejected and JSON took over

  var el = {
    q: document.getElementById('q'),
    grid: document.getElementById('grid'),
    count: document.getElementById('count'),
    chips: document.getElementById('chips'),
    facets: document.getElementById('facets'),
    sort: document.getElementById('sort'),
    more: document.getElementById('more'),
    empty: document.getElementById('empty'),
    sidebar: document.getElementById('sidebar'),
    browse: document.getElementById('browse-view'),
    scopes: document.getElementById('scopes-view'),
    scope: document.getElementById('scope-view'),
    detail: document.getElementById('detail-view'),
    about: document.getElementById('about-view'),
    footer: document.getElementById('footer-text'),
    filtersCount: document.getElementById('filters-count'),
    sentinel: document.getElementById('sentinel'),
    search: document.getElementById('search-form'),
    results: document.getElementById('results'),
    shelf: document.getElementById('shelf-view'),
    myTabs: document.getElementById('my-tabs'),
    scan: document.getElementById('scan-view'),
    market: document.getElementById('market-view'),
  };

  /* ---------------- facet definitions ---------------- */

  // Sidebar order: who published it, when, what kind of book — then 語言.
  //
  // Which import a record came from (`dataset` and `source` in the data) is
  // deliberately not here: readers see one catalogue. Addresses that still
  // carry those filters open without them.
  //
  // 語言 sits fourth and starts collapsed although 中文 is ticked by default,
  // which is unusual: a facet with a selection normally opens so the reader
  // can see what is narrowing their results. Here that selection is the
  // catalogue's resting state rather than a choice anyone made, and putting
  // it first with a tick in it made the sidebar open on a question nobody
  // asked. The chip above the results still says it is on.
  var FACETS = [
    { key: 'publisher', label: '出版者', get: function (r) { return r.publisher; }, search: true, limit: 8, open: true, sort: 'stroke' },
    { key: 'year', label: '出版年份', get: function (r) { return r.year ? String(r.year) : ''; }, limit: 10, sort: 'key-desc', open: true },
    { key: 'classification', label: '類別', get: function (r) { return r.classification; }, search: true, limit: 10 },
    { key: 'language', label: '語言', get: function (r) { return r.language; }, name: languageName, collapsed: true },
    {
      key: 'availability',
      label: '發售狀況',
      get: function (r) { return r.forSale === true ? 'sale' : r.forSale === false ? 'nosale' : ''; },
      name: function (v) { return v === 'sale' ? '售賣品' : '非賣品'; },
    },
    {
      key: 'identifier',
      label: '識別號',
      get: function (r) { return r.isbn ? 'isbn' : ''; },
      name: function () { return '設有 ISBN'; },
    },
  ];

  /* ---------------- boot ---------------- */

  function init() {
    applyTheme();
    el.sort.value = state.sort;
    setViewButtons();
    wireEvents();
    readRoute();
    load();
  }

  /**
   * Opens the backend, once. The landing view is answered from a precomputed
   * file, so this is deliberately not awaited before first paint — it runs
   * while the reader is already reading, and the first search waits on it.
   */
  function ensureSource() {
    if (sourcePrepared) return sourcePrepared;
    // No backend chosen yet: load() picks one once the manifest is in, and
    // until then there is nothing to prepare. Reachable because the sidebar's
    // media-query listener calls ensureFacets() on any width change, which a
    // reader can cause — or a rotation can — before the manifest has landed.
    if (!source) return Promise.resolve();
    sourcePrepared = source.prepare().catch(function (err) {
      if (source === JsonSource) throw err;
      // Serving stale-but-correct data beats serving wrong data.
      console.warn('SQLite backend unavailable: ' + err.message + '. Falling back to JSON shards.');
      dbFallbackReason = err.message;
      source = JsonSource;
      rows = [];
      byId = new Map();
      return JsonSource.prepare();
    });
    // The footer states which backend is answering; it is only knowable now.
    sourcePrepared.then(function () { renderBuildId(); }, function () {});
    return sourcePrepared;
  }

  function load() {
    fetch(DATA + 'manifest.json', { cache: 'no-cache' })
      .then(function (res) {
        if (!res.ok) throw new Error('manifest.json not found');
        return res.json();
      })
      .then(function (data) {
        manifest = data;
        if (!manifest.datasets || !manifest.datasets.length) throw new Error('no datasets imported yet');
        // The total is in the manifest, so the chrome does not wait for a
        // backend to open.
        totalBooks = manifest.totalBooks || 0;
        updateChrome();
        // An API in the manifest means search and filtered browse are
        // answered server-side; the file backend stays for the book page and
        // as the fallback if the API cannot be reached. Without either, the
        // JSON shards are loaded up front. Same UI in all three cases.
        source = manifest.api && manifest.db ? ApiSource : manifest.db ? SqliteSource : JsonSource;

        // Fetch the precomputed landing view before anything else. It is one
        // small asset and it decides whether first paint needs the backend at
        // all; if it is missing or stale, the backend answers as it always did.
        if (!manifest.firstPage || source === JsonSource) return ensureSource();
        return fetch(DATA + manifest.firstPage.file)
          .then(function (res) { return res.ok ? res.json() : null; })
          .then(function (data) { firstPage = data; })
          .catch(function () { firstPage = null; })
          .then(function () {
            // Nothing to paint without the backend, so wait for it.
            if (!prerendered()) return ensureSource();
            ensureSource(); // opens in the background, for the first interaction
          });
      })
      .then(function () {
        carryOver();
        tidyAddress();
        routed = location.href;
        // Finishes an email-link sign-in if this page load is one, before
        // the router runs, so it lands on the account page rather than the
        // grid. A no-op when sign-in is not configured.
        return window.Market ? Market.init(manifest).catch(function () {}) : null;
      })
      .then(function () {
        // Not waited on: the page paints, then the ✓ marks arrive.
        Shelf.load();
      })
      .then(function () {
        route();
        endSplash();
      })
      .catch(function (err) {
        el.count.textContent = '';
        el.grid.innerHTML = '';
        el.empty.hidden = false;
        el.empty.innerHTML =
          '<h3>未能載入資料</h3><p>' +
          escapeHtml(err.message) +
          '</p><p>請在專案資料夾執行 <code>npm run import</code>，然後重新載入。</p>';
        endSplash();
      });
  }

  /** Lifts the installed app's loading screen (see index.html), if it is up. */
  function endSplash() {
    if (window.endSplash) window.endSplash();
  }

  function loadShards() {
    var jobs = [];
    manifest.datasets.forEach(function (ds) {
      var files = (ds.files && ds.files.index) || [];
      files.forEach(function (file, shard) {
        jobs.push(
          fetch(DATA + file)
            .then(function (res) { return res.json(); })
            .then(function (list) { return { ds: ds, shard: shard, list: list }; })
        );
      });
    });

    showSkeleton();

    return Promise.all(jobs).then(function (chunks) {
      chunks.sort(function (a, b) {
        return a.ds.id === b.ds.id ? a.shard - b.shard : a.ds.id.localeCompare(b.ds.id);
      });
      chunks.forEach(function (chunk) {
        chunk.list.forEach(function (row, offset) {
          row._ds = chunk.ds.id;
          row._shard = chunk.shard;
          row._off = offset;
          row._hay = haystack(row);
          rows.push(row);
          byId.set(row.id, row);
        });
      });
    });
  }

  /* The catalogue registers Chinese and English books separately, and an
     English record often carries the Chinese form of its title as the
     parallel title ("... = 葉智榮"). This is a Traditional Chinese site, so
     the Chinese form leads wherever a record has one; the other title is kept
     and shown underneath rather than dropped. */
  var CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

  function hasCjk(text) {
    return CJK.test(text || '');
  }

  function displayTitle(row) {
    if (!hasCjk(row.title) && hasCjk(row.parallelTitle)) return row.parallelTitle;
    return row.title || '';
  }

  function altTitle(row) {
    var shown = displayTitle(row);
    if (row.title && row.title !== shown) return row.title;
    if (row.parallelTitle && row.parallelTitle !== shown) return row.parallelTitle;
    return '';
  }

  function haystack(row) {
    return [
      row.title,
      row.parallelTitle,
      row.subtitle,
      (row.authors || []).join(' '),
      row.publisher,
      row.series,
      row.classification,
      row.isbn,
      row.ref,
      row.year,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
  }

  /* ---------------- events ---------------- */

  function wireEvents() {
    var timer = null;
    function scheduleSearch() {
      clearTimeout(timer);
      timer = setTimeout(function () {
        state.q = el.q.value.trim();
        state.page = 1;
        fitLanguage();
        pushRoute();
        render();
      }, 120);
    }
    el.q.addEventListener('input', function (e) {
      // Skip the keystrokes an IME is still turning into a character —
      // searching for the raw 倉頡 or pinyin letters finds nothing.
      if (e.isComposing) return;
      scheduleSearch();
    });
    el.q.addEventListener('compositionend', scheduleSearch);

    document.getElementById('search-form').addEventListener('submit', function (e) {
      e.preventDefault();
      el.q.blur();
    });

    el.sort.addEventListener('change', function () {
      state.sort = el.sort.value;
      state.page = 1;
      pushRoute();
      render();
    });

    document.querySelectorAll('.viewtoggle button').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.view = btn.dataset.view;
        localStorage.setItem('view', state.view);
        setViewButtons();
        render();
      });
    });

    el.more.addEventListener('click', loadMore);

    window.addEventListener('resize', maybeLoadMore);

    document.getElementById('clear-filters').addEventListener('click', function () {
      state.filters = {};
      openedInChinese = false;
      state.q = '';
      el.q.value = '';
      state.page = 1;
      pushRoute();
      render();
    });

    document.getElementById('filters-toggle').addEventListener('click', function () {
      openPanel(!el.sidebar.classList.contains('open'));
    });

    // From 瀏覽 back to the books, with the panel the button is named after.
    document.getElementById('scopes-filter').addEventListener('click', function (e) {
      if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !manifest) return;
      e.preventDefault();
      go(backHref());
      openPanel(true);
    });

    // Widening past 900px puts the sidebar back on screen without anyone
    // touching the toggle, so the counts have to be fetched then too.
    if (window.matchMedia) {
      var wide = window.matchMedia('(max-width: 900px)');
      var onWidth = function () { if (!wide.matches) ensureFacets(); };
      if (wide.addEventListener) wide.addEventListener('change', onWidth);
      else if (wide.addListener) wide.addListener(onWidth);
    }

    initSearchPlaceholder();
    initCountPlacement();

    document.addEventListener('keydown', function (e) {
      if (e.key === '/' && document.activeElement !== el.q && !/input|textarea|select/i.test(document.activeElement.tagName)) {
        e.preventDefault();
        el.q.focus();
        el.q.select();
      } else if (e.key === 'Escape' && document.activeElement === el.q) {
        el.q.blur();
      }
    });

    window.addEventListener('hashchange', function () {
      if (location.hash === lastWritten) {
        lastWritten = null;
        return;
      }
      tidyAddress();
      routed = location.href;
      readRoute();
      route();
    });

    // Back and forward between book pages change the path, not the hash, so
    // no hashchange comes. When one does come it is first, and has routed.
    window.addEventListener('popstate', function () {
      setTimeout(function () {
        if (location.href !== routed) announce();
      }, 0);
    });

    // A link to another view of the app changes the address in place rather
    // than loading the site again.
    document.addEventListener('click', function (e) {
      if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      var a = e.target.closest && e.target.closest('a[href]');
      // For coming back to it, as the page stays where it is.
      if (a && thisScope && !el.scope.hidden) thisScope.at = window.scrollY;
      if (!a || a.target || a.hasAttribute('download') || a.origin !== location.origin) return;
      var inApp = BookUrl.keyIn(a.pathname) !== null || UserUrl.keyIn(a.pathname) !== null || a.pathname === SCOPES || (a.pathname === '/' && a.hash.indexOf('#/') === 0);
      // A name under 瀏覽 links to its own page, which is what a crawler needs
      // and which lists its first few dozen books. A reader gets all of them,
      // as a filter.
      if (a.dataset.filter && manifest) {
        e.preventDefault();
        scopesAt = window.scrollY;
        openPanel(false); // it would cover the books just asked for
        go(a.dataset.filter);
        return;
      }
      if (a.classList.contains('to-filters') && manifest) {
        e.preventDefault();
        go(a.href);
        openPanel(true);
        return;
      }
      if (!inApp) return;
      if (a.pathname === SCOPES) scopesAt = 0; // only going back returns to the place
      e.preventDefault();
      go(a.href);
    });

    if ('IntersectionObserver' in window) {
      new IntersectionObserver(
        function (entries) {
          if (entries[0].isIntersecting) maybeLoadMore();
        },
        { rootMargin: '600px' }
      ).observe(el.sentinel);
    }
  }

  /** The filter panel on a narrow screen. A wide one always shows it. */
  function openPanel(open) {
    el.sidebar.classList.toggle('open', open);
    document.getElementById('filters-toggle').setAttribute('aria-expanded', String(open));
    // Opening the panel is the request for its counts.
    if (open) ensureFacets();
  }

  /* ---------------- routing ---------------- */

  /* A book has a real path, /isbn/<isbn> or /isbn/na<number>, which the server can
     answer and a search engine can list. So do a reader's public page,
     /@<username>, and 瀏覽, /browse/. Every other view is a hash on '/'. */

  var routed = null; // the address last drawn
  var SCOPES = '/browse/';
  // The one publisher, category, year or language this file was written for, if
  // it was. Links to another load that page, so there is never a second.
  var thisScope = el.scope.firstElementChild
    ? { path: location.pathname, title: document.title, at: 0, canonical: new URL(document.querySelector('link[rel="canonical"]').href).pathname }
    : null;
  var scopesAt = 0; // how far down 瀏覽 the reader was when they picked a name

  /** The book the address names, or null on any other view. */
  function bookKey() {
    var key = BookUrl.keyIn(location.pathname);
    return key === null ? null : decodeKey(key);
  }

  function decodeKey(text) {
    try { return decodeURIComponent(text); } catch (e) { return text; }
  }

  function onHome() {
    return location.pathname === '/' || location.pathname === '/index.html';
  }

  /**
   * Two addresses that mean another one. #/book/<id> is what books had until
   * Dec 2026, and is in links people have shared. And '#/shelf' set while on
   * a book page lands on /isbn/…#/shelf.
   */
  function tidyAddress() {
    var old = /^#\/book\/([^?]+)/.exec(location.hash);
    if (old) history.replaceState(null, '', BookUrl.at(BookUrl.encodeId(decodeKey(old[1]))));
    else if (!onHome() && location.hash.indexOf('#/') === 0) history.replaceState(null, '', '/' + location.hash);
  }

  /** Tells everything that follows the address (the router, the menu). */
  function announce() {
    lastWritten = null;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  }

  function go(href) {
    if (new URL(href, document.baseURI).href !== location.href) history.pushState(null, '', href);
    announce();
  }

  /** Corrects the address of the view on screen, without drawing it again. */
  function rename(href) {
    history.replaceState(null, '', href);
    routed = location.href;
  }

  /** The address to come back to after signing in. */
  function here() {
    return onHome() ? location.hash || '#/' : location.pathname;
  }

  window.Nav = { go: go, here: here, rename: rename };

  /** A grid of book cards, for site/market.js. Returns how to add the API's rows to it. */
  window.BookGrid = function (host) {
    host.className = 'grid' + (state.view === 'list' ? ' list' : '');
    return function (rows) {
      rows.forEach(function (row) { host.appendChild(card(mapSqlRow(row), [])); });
    };
  };

  /** One book's cover, for site/market.js, from the API's row of the book. */
  window.BookCover = function (row) {
    return coverEl(mapSqlRow(row));
  };

  function readRoute() {
    // A book's or a reader's page has no filters of its own. Keep the ones
    // in use, so that 返回搜尋結果 leads back to them.
    if (!onHome() && routed) {
      el.q.value = state.q;
      return;
    }
    var hash = location.hash.replace(/^#/, '');
    var qs = hash.indexOf('?') === -1 ? '' : hash.slice(hash.indexOf('?') + 1);
    var params = new URLSearchParams(qs);

    state.q = params.get('q') || '';
    state.sort = params.get('sort') || 'relevance';
    state.page = Math.max(1, Number(params.get('page') || 1));
    state.filters = {};

    FACETS.forEach(function (facet) {
      var raw = params.get(facet.key);
      if (raw) state.filters[facet.key] = new Set(raw.split('|'));
    });

    // A reader arriving with no address of their own gets the Chinese
    // catalogue. Once they touch anything the hash is written, so unticking
    // Chinese sticks rather than being reapplied on the next load.
    if (!hash) {
      state.filters.language = new Set(['zh']);
      openedInChinese = true;
    }

    el.q.value = state.q;
    el.sort.value = state.sort;
  }

  /**
   * A title or ISBN typed without a Chinese character is looked for in every
   * language: the filter the site opened with would hide an English book from
   * someone typing its name. It returns once they type Chinese or clear the
   * box. A language the reader chose is never touched.
   */
  function fitLanguage() {
    if (!openedInChinese) return;
    var set = state.filters.language;
    var ours = set && set.size === 1 && set.has('zh');
    var latin = !!state.q && !CJK_CHAR.test(state.q);
    if (latin && ours) delete state.filters.language;
    else if (!latin && (!set || !set.size)) state.filters.language = new Set(['zh']);
  }

  function pushRoute() {
    var params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.sort !== 'relevance') params.set('sort', state.sort);
    Object.keys(state.filters).forEach(function (key) {
      var set = state.filters[key];
      if (set && set.size) params.set(key, [...set].join('|'));
    });
    var qs = params.toString();
    var next = '#/' + (qs ? '?' + qs : '');
    // The search box is on every view, and its results are on this one.
    if (el.browse.hidden) showView('browse');
    if (!onHome()) {
      history.pushState(null, '', '/' + next);
      routed = location.href;
    } else if (location.hash !== next) {
      lastWritten = next;
      location.hash = next;
      routed = location.href;
    }
  }

  function route() {
    if (!manifest) return;
    var hash = location.hash.replace(/^#/, '');
    var path = hash.split('?')[0];
    var key = bookKey();

    if (key !== null) {
      showView('detail');
      renderDetail(key);
    } else if (UserUrl.keyIn(location.pathname) !== null && window.Market && Market.enabled()) {
      showView('market');
      Market.render('/u/' + UserUrl.keyIn(location.pathname), el.market);
    } else if (location.pathname === SCOPES) {
      showView('scopes');
      renderScopes();
    } else if (thisScope && location.pathname === thisScope.path) {
      showView('scope');
      renderScope();
    } else if (!onHome()) {
      // 404.html is this page too: see tools/publish-dir.sh.
      showView('detail');
      el.detail.innerHTML = '<div class="detail"><h1>找不到此頁</h1><p><a href="#/">返回全部書刊</a></p></div>';
    } else if (path === '/about') {
      showView('about');
      renderAbout();
    } else if (path === '/shelf') {
      showView('shelf');
      renderShelf();
    } else if (path === '/scan') {
      showView('scan');
      renderScan();
    } else if (window.Market && Market.handles(path)) {
      // Signing in, a reader's account, trades: site/market.js.
      showView('market');
      Market.render(path, el.market);
    } else {
      showView('browse');
      render();
    }
    showMyTabs(path);
  }

  /** 我的書架 | 我的帳戶 | 交易, over the signed-in reader's own pages. */
  function showMyTabs(path) {
    var on = onHome() && bookKey() === null && Shelf.remote() && Shelf.signedIn() &&
      (path === '/me' || path === '/requests' || (path === '/shelf' && !sharedShelf()));
    el.myTabs.hidden = !on;
    if (on && path !== '/requests') Market.countTrades(); // that page counts its own
    el.myTabs.querySelectorAll('a').forEach(function (a) {
      if (on && a.getAttribute('href') === '#' + path) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
  }

  /** The books in an old share link (#/shelf?s=…), or null. */
  function sharedShelf() {
    return new URLSearchParams(location.hash.split('?')[1] || '').get('s');
  }

  /** 瀏覽: already in the page if it was opened at /browse/, else fetched once. */
  function renderScopes() {
    document.title = '瀏覽全部分類 — 義守書店 justbooks.store';
    setCanonical(SCOPES);
    document.getElementById('scopes-filter').href = backHref();
    var list = document.getElementById('scopes');
    if (list.querySelector('section')) {
      window.scrollTo(0, scopesAt);
      return;
    }
    list.innerHTML = '<p class="count">載入中…</p>';
    fetch(SCOPES)
      .then(function (res) {
        if (!res.ok) throw new Error('browse: ' + res.status);
        return res.text();
      })
      .then(function (html) {
        var page = new DOMParser().parseFromString(html, 'text/html');
        // Offline, the service worker answers with the home page instead.
        if (!page.querySelector('#scopes section')) throw new Error('browse: no list');
        ['scopes', 'scopes-count'].forEach(function (id) {
          document.getElementById(id).innerHTML = page.getElementById(id).innerHTML;
        });
      })
      .catch(function () {
        list.innerHTML = '<p class="count">未能載入分類，請檢查網絡連線後重新載入。</p>';
      });
  }

  /** One publisher, category, year or language: see thisScope. */
  function renderScope() {
    document.title = thisScope.title;
    setCanonical(thisScope.canonical);
    window.scrollTo(0, thisScope.at);
    thisScope.at = 0;
    // The page came with plain cards, for crawlers. These have the same
    // covers and buttons as everywhere else.
    var data = document.getElementById('scope-rows');
    if (!data) return;
    var grid = document.createElement('div');
    window.BookGrid(grid)(JSON.parse(data.textContent));
    el.scope.querySelector('.grid').replaceWith(grid);
    data.remove();
  }

  function showView(name) {
    if (name === 'browse' && (!el.scopes.hidden || !el.scope.hidden)) window.scrollTo(0, 0);
    el.browse.hidden = name !== 'browse';
    el.scopes.hidden = name !== 'scopes';
    el.scope.hidden = name !== 'scope';
    el.detail.hidden = name !== 'detail';
    el.about.hidden = name !== 'about';
    el.shelf.hidden = name !== 'shelf';
    el.scan.hidden = name !== 'scan';
    el.myTabs.hidden = true; // route() shows them where they belong
    if (el.market) el.market.hidden = name !== 'market';
    if (name !== 'detail') setCanonical(null);
    if (name === 'browse') document.title = '義守書店 justbooks.store — 瀏覽、搜尋、展示及轉讓書刊';
    if (name !== 'browse') window.scrollTo(0, 0);
  }

  /* ---------------- filtering & search ---------------- */

  function matches(row, filters) {
    for (var i = 0; i < FACETS.length; i++) {
      var facet = FACETS[i];
      var set = filters[facet.key];
      if (!set || !set.size) continue;
      if (!set.has(facet.get(row) || '')) return false;
    }
    return true;
  }

  function searchTerms(q) {
    if (!q) return [];
    return q
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
  }

  function compute() {
    var terms = searchTerms(state.q);
    var digits = state.q.replace(/[^0-9Xx]/g, '');
    var isbnQuery = digits.length >= 10 ? digits.toUpperCase() : '';
    var out = [];

    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (!matches(row, state.filters)) continue;

      if (terms.length) {
        var hay = row._hay;
        var ok = true;
        for (var t = 0; t < terms.length; t++) {
          if (hay.indexOf(terms[t]) === -1) {
            ok = false;
            break;
          }
        }
        if (!ok) {
          if (!isbnQuery || row.isbn !== isbnQuery) continue;
        }
        row._score = score(row, terms, isbnQuery);
      } else {
        row._score = 0;
      }
      out.push(row);
    }

    sortRows(out);
    return out;
  }

  function score(row, terms, isbnQuery) {
    var value = 0;
    if (isbnQuery && row.isbn === isbnQuery) value += 500;
    var title = ((row.title || '') + ' ' + (row.parallelTitle || '')).toLowerCase();
    var authors = (row.authors || []).join(' ').toLowerCase();
    var publisher = (row.publisher || '').toLowerCase();

    terms.forEach(function (term) {
      if (title === term) value += 120;
      else if (title.indexOf(term) === 0) value += 60;
      else if (title.indexOf(term) !== -1) value += 34;
      if (authors.indexOf(term) !== -1) value += 20;
      if (publisher.indexOf(term) !== -1) value += 8;
    });
    if (row.year) value += Math.min(6, Math.max(0, row.year - 2015) * 0.4);
    return value;
  }

  function sortRows(list) {
    var collator = new Intl.Collator(['zh-Hant', 'en'], { numeric: true, sensitivity: 'base' });
    var mode = state.sort;

    // Latin sorts before CJK in every standard collation, which would bury
    // ~4,300 English titles ahead of the first Chinese one. Group by script
    // first so a Traditional Chinese catalogue reads as one.
    function script(row) {
      return hasCjk(displayTitle(row)) ? 0 : 1;
    }
    function byTitle(a, b) {
      return script(a) - script(b) || collator.compare(displayTitle(a), displayTitle(b));
    }

    // Only about one book in nine has a real cover, so a page of generated
    // ones reads as empty. Browsing leads with the books that have a picture;
    // a search does not, because relevance has to outrank decoration.
    function byCover(a, b) {
      return (a.cover ? 0 : 1) - (b.cover ? 0 : 1);
    }

    list.sort(function (a, b) {
      switch (mode) {
        case 'title':
          return byTitle(a, b);
        case 'title-desc':
          return script(a) - script(b) || collator.compare(displayTitle(b), displayTitle(a));
        case 'year':
          return (a.year || 9999) - (b.year || 9999) || byTitle(a, b);
        case 'year-desc':
          return (b.year || 0) - (a.year || 0) || byTitle(a, b);
        case 'publisher':
          return collator.compare(a.publisher || 'zzz', b.publisher || 'zzz') || byTitle(a, b);
        default:
          return (b._score || 0) - (a._score || 0) || byCover(a, b) || byTitle(a, b);
      }
    });
  }

  /* ---------------- the reader's shelf ---------------- */

  /**
   * Which books the reader owns.
   *
   * The shelf lives on the reader's account, in the database, and is read
   * from there on every page load; it is kept in memory here and nowhere
   * else. Adding a book needs an account, because owning it counts toward the
   * "readers who hold this book" ranking and that needs to know who you are.
   *
   * localStorage under `key` is only where a shelf from before (kept in the
   * browser, or carried over from jimbocho.app) waits until its owner signs
   * in; it is then merged into the account and removed.
   *
   * Writes are optimistic: the page shows the change at once, sends it, and
   * takes it back with a message if the database refuses.
   *
   * Without sign-in configured at all (a local `npm start`), the shelf falls
   * back to the browser, as it used to.
   */
  var Shelf = {
    key: 'shelf.owned',
    // p is a price noted when the shelf still asked for one, else null. It is
    // no longer shown; it fills in the form when the book is put up for sale.
    _items: {}, // id -> { p, at: when added }
    loaded: false,

    remote: function () {
      return !!(window.Market && Market.enabled && Market.enabled());
    },

    signedIn: function () {
      return !!(window.Market && Market.account && Market.account());
    },

    /* A shelf kept in this browser: legacy, carried over, or sign-in off. */
    local: function () {
      var items = {};
      try {
        var raw = JSON.parse(localStorage.getItem(Shelf.key) || 'null');
        if (Array.isArray(raw)) {
          // v1 kept a plain list of ids, before shelves carried a price.
          raw.forEach(function (id) { if (typeof id === 'string') items[id] = { p: null, at: null }; });
        } else if (raw && raw.items) {
          items = raw.items;
        }
      } catch (err) {
        items = {};
      }
      return items;
    },

    saveLocal: function (items) {
      try {
        localStorage.setItem(Shelf.key, JSON.stringify({ v: 2, items: items }));
      } catch (err) {
        alert('無法儲存書架：瀏覽器拒絕寫入本機儲存空間。');
      }
    },

    all: function () {
      return Shelf._items;
    },

    has: function (id) {
      return Object.prototype.hasOwnProperty.call(Shelf._items, id);
    },

    get: function (id) {
      return Shelf._items[id] || null;
    },

    price: function (id) {
      var entry = Shelf.get(id);
      return entry && typeof entry.p === 'number' ? entry.p : null;
    },

    /**
     * True when the reader may change the shelf. Otherwise sends them to
     * sign in, coming back to where they were, and returns false.
     */
    canWrite: function () {
      if (!Shelf.remote() || Shelf.signedIn()) return true;
      try { sessionStorage.setItem('market.after', here()); } catch (e) { /* private mode */ }
      location.hash = '#/signin';
      return false;
    },

    add: function (id, price) {
      if (!Shelf.canWrite()) return false;
      var entry = { p: typeof price === 'number' ? price : null, at: new Date().toISOString() };
      Shelf._items[id] = entry;
      Shelf.changed();
      Shelf.send(Shelf.remote() ? Market.shelfPut(id, entry.p) : null, function () { delete Shelf._items[id]; });
      return true;
    },

    /** Several at once, in one request. Resolves once they are saved. */
    addAll: function (ids) {
      var items = {};
      ids.forEach(function (id) { if (!Shelf.has(id)) items[id] = { p: null, at: new Date().toISOString() }; });
      if (!Shelf.remote()) {
        Object.assign(Shelf._items, items);
        Shelf.saveLocal(Shelf._items);
        Shelf.changed();
        return Promise.resolve();
      }
      return Market.shelfMerge(items).then(function (all) {
        Shelf._items = all;
        Shelf.changed();
      });
    },

    remove: function (id) {
      var entry = Shelf.get(id);
      if (!entry || !Shelf.canWrite()) return;
      delete Shelf._items[id];
      Shelf.changed();
      Shelf.send(Shelf.remote() ? Market.shelfDrop(id) : null, function () { Shelf._items[id] = entry; });
    },

    /* Waits on the database; on refusal undoes the change and says so. */
    send: function (call, undo) {
      if (!call) { Shelf.saveLocal(Shelf._items); return; }
      call.catch(function (err) {
        undo();
        Shelf.changed();
        if (!el.shelf.hidden) renderShelf();
        alert('書架未能儲存：' + ((err && err.message) || err) + '。請稍後再試。');
      });
    },

    changed: function () {
      document.querySelectorAll('button.own').forEach(function (b) {
        var on = b.heldAs().length > 0;
        if (on !== b.classList.contains('owned')) {
          b.classList.toggle('owned', on);
          paintOwn(b, b.classList.contains('own-icon') ? 'icon' : b.classList.contains('own-long') ? 'long' : 'inline');
        }
      });
    },

    ids: function () {
      return Object.keys(Shelf._items);
    },

    size: function () {
      return Shelf.ids().length;
    },

    /**
     * Reads the shelf from the account, once per page load after sign-in has
     * been settled. A shelf still waiting in this browser is merged in first
     * and then removed from the browser.
     */
    load: function () {
      var done = function (items) {
        Shelf._items = items || {};
        Shelf.loaded = true;
        Shelf.changed();
        if (!el.shelf.hidden) renderShelf();
      };
      if (!Shelf.remote()) { done(Shelf.local()); return Promise.resolve(); }
      if (!Shelf.signedIn()) { done({}); return Promise.resolve(); }
      var waiting = Shelf.local();
      var start = Object.keys(waiting).length ? Market.shelfMerge(waiting) : Market.shelfGet();
      return start.then(function (items) {
        if (Object.keys(waiting).length) {
          try { localStorage.removeItem(Shelf.key); } catch (e) { /* ignore */ }
        }
        done(items);
      }).catch(function (err) {
        Shelf.loadError = (err && err.message) || String(err);
        done({});
      });
    },
  };

  /**
   * The site moved from jimbocho.app to justbooks.store, and a shelf kept in
   * the old address's browser storage cannot be read from the new one. The
   * page left at jimbocho.app (workers/move) reads it there and sends it here
   * in the URL fragment, which never reaches a server:
   *   #carry=<base64url JSON {items, to}>
   * Merged rather than replaced, then the address bar shows where they were.
   */
  function carryOver() {
    var m = /^#carry=([A-Za-z0-9_-]+)/.exec(location.hash);
    if (!m) return;
    var to = '';
    try {
      var b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      var bin = atob(b64);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      var data = JSON.parse(new TextDecoder().decode(bytes));
      to = typeof data.to === 'string' && data.to.charAt(0) === '#' ? data.to : '';
      var items = data.items || {};
      // Waits in this browser until its owner signs in (Shelf.load).
      var mine = Shelf.local();
      var added = 0;
      Object.keys(items).forEach(function (id) {
        if (Object.prototype.hasOwnProperty.call(mine, id)) return;
        var e = items[id] || {};
        mine[id] = { p: typeof e.p === 'number' ? e.p : null, at: typeof e.at === 'string' ? e.at : null };
        added++;
      });
      if (added) Shelf.saveLocal(mine);
    } catch (err) {
      // A damaged link should not stop the page; the old shelf stays where it was.
    }
    history.replaceState(null, '', location.pathname + location.search + to);
  }

  /** Whether copies can be put up for sale here at all (sign-in configured). */
  function canList() {
    return !!(window.Market && Market.enabled && Market.enabled() && Market.openListing);
  }

  /**
   * A shelf packed into a URL. 我的書架 made these links until Dec 2026, when
   * sharing became a link to the public page; the ones people sent still open.
   * "dataset=ref,ref:price;…" — a dataset is written once, then its numbers.
   */
  function decodeShelf(code) {
    var out = { ids: [], prices: {} };
    try {
      var text = decodeURIComponent(escape(unbase64url(code)));
      var version = text.slice(0, 2);
      if (version !== '1|' && version !== '2|') return out;
      text.slice(2).split(';').forEach(function (chunk) {
        var at = chunk.indexOf('=');
        if (at === -1) return;
        var ds = chunk.slice(0, at);
        chunk.slice(at + 1).split(',').forEach(function (part) {
          if (!part) return;
          // v2 appends ":price"; v1 links carry the reference alone.
          var bits = part.split(':');
          var ref = bits[0];
          var id = ds ? ds + ':' + ref : ref;
          out.ids.push(id);
          if (bits.length > 1 && bits[1] !== '') {
            var n = Number(bits[1]);
            if (!isNaN(n)) out.prices[id] = n;
          }
        });
      });
      return out;
    } catch (err) {
      return out;
    }
  }

  function unbase64url(code) {
    var b = code.replace(/-/g, '+').replace(/_/g, '/');
    while (b.length % 4) b += '=';
    return atob(b);
  }

  /* ---------------- data sources ---------------- */

  /**
   * Everything below the render layer goes through one of these. The JSON
   * source holds every record in memory, which is fast up to ~50k books; the
   * SQLite source queries a database file over HTTP range requests and does
   * not care how large the catalogue is.
   */
  var JsonSource = {
    id: 'json',
    prepare: function () {
      return loadShards().then(function () {
        totalBooks = rows.length;
      });
    },
    page: function (offset, limit) {
      var sig = querySignature();
      if (sig !== JsonSource._sig) {
        JsonSource._sig = sig;
        JsonSource._all = compute();
      }
      var all = JsonSource._all;
      return Promise.resolve({ rows: all.slice(offset, offset + limit), total: all.length });
    },
    facets: function () {
      var out = {};
      FACETS.forEach(function (facet) {
        out[facet.key] = countFacet(facet);
      });
      return Promise.resolve(out);
    },
    record: function (id) {
      var row = byId.get(id);
      if (!row) return Promise.resolve(null);
      return fetchFull(row);
    },
    book: function (key) { return bookFrom(JsonSource, key); },
    byIds: function (ids) {
      return Promise.resolve(ids.map(function (id) { return byId.get(id); }).filter(Boolean));
    },
    siblings: function (isbn, exclude) {
      return Promise.resolve(
        rows.filter(function (r) {
          return r.isbn === isbn && r.id !== exclude;
        })
      );
    },
  };

  /**
   * Search and filtered browse, answered by the Worker over D1.
   *
   * The file-over-HTTP backend below is still here and still correct; it is
   * simply the wrong shape for anything the build did not precompute. Its
   * cost is serial round trips, and measured on Hutchison 4G in Hong Kong —
   * the reader this is for — that is 130 ms each, ~49 for a cold search, and
   * **over 45 seconds** for a publisher outside the 312 the build precomputes.
   * Counting facets there means fetching every matching row one trip at a
   * time, and 37,741 publishers covering 52.9% of the catalogue are outside
   * that set. Precomputing them all would need 1,163 MB against the 1 GB
   * GitHub Pages allows.
   *
   * The same filter through this source returns in about a second.
   *
   * What does *not* move: the landing view and the precomputed scope pages,
   * which are already one static request. The file in R2 is the fallback:
   * record/byIds/siblings below open it only when the API cannot answer.
   */
  var ApiSource = {
    id: 'api',

    /* Nothing to open. That is the point of it. */
    prepare: function () { return Promise.resolve(); },

    /**
     * One request answers rows, total and facets together, so the facet panel
     * costs nothing extra — the old backend spent more round trips on facets
     * than on results. `facets()` below just hands back what this already got.
     */
    page: function (offset, limit, knownTotal) {
      var wantFacets = offset === 0;
      return ApiSource.query({ offset: offset, limit: limit, facets: wantFacets })
        .then(function (data) {
          if (wantFacets) ApiSource._facets = unpackFacets(data.facets || {});
          if (data.facetScan) ApiSource._scan = data.facetScan;
          return {
            rows: data.rows.map(mapSqlRow),
            total: data.total,
            exact: data.totalExact !== false,
          };
        });
    },

    facets: function () {
      // Already in hand from the page request; a second round trip would buy
      // nothing. Null means the page request has not run yet.
      return Promise.resolve(ApiSource._facets || null);
    },

    query: function (opts) {
      var u = new URL(manifest.api.replace(/\/$/, '') + '/api/search');
      var match = matchExpression(state.q);
      if (match) u.searchParams.set('q', match);
      FACETS.forEach(function (facet) {
        var set = state.filters[facet.key];
        if (!set || !set.size) return;
        set.forEach(function (value) { u.searchParams.append(facet.key, value); });
      });
      if (state.sort && state.sort !== 'relevance') u.searchParams.set('sort', state.sort);
      u.searchParams.set('offset', String(opts.offset || 0));
      u.searchParams.set('limit', String(opts.limit || PAGE_SIZE));
      if (!opts.facets) u.searchParams.set('facets', '0');
      if (opts.held) u.searchParams.set('held', '1');

      var t0 = (window.performance || Date).now();
      return fetch(u.href).then(function (res) {
        if (!res.ok) throw new Error('search API ' + res.status);
        return res.json();
      }).then(function (data) {
        recordTiming('API ' + u.search, (window.performance || Date).now() - t0, data.rows && data.rows.length);
        if (data.error) throw new Error(data.error);
        return data;
      });
    },

    /**
     * One free-text query, answered without touching `state`.
     *
     * `query` above reads the global filter state, which is right for the
     * browse view and wrong for anything else: the shelf scanner asks about
     * a book spine while the reader may have Chinese-only and a publisher
     * ticked, and inheriting that would hide the answer. So this takes a
     * finished FTS expression and asks for nothing else.
     */
    lookup: function (expr, limit) {
      var u = new URL(manifest.api.replace(/\/$/, '') + '/api/search');
      u.searchParams.set('q', expr);
      u.searchParams.set('offset', '0');
      u.searchParams.set('limit', String(limit || 20));
      u.searchParams.set('facets', '0');
      // The best match, not the book most readers hold.
      u.searchParams.set('held', 'off');
      return fetch(u.href)
        .then(function (res) {
          if (!res.ok) throw new Error('search API ' + res.status);
          return res.json();
        })
        .then(function (data) {
          if (data.error) throw new Error(data.error);
          return (data.rows || []).map(mapSqlRow);
        });
    },

    /* The book page, in one request — or none, when the server wrote the book
       into the page (workers/search/page.js). A missing detail blob means D1
       has not caught up with this record, and the file has it. */
    book: function (key) {
      var u = new URL(manifest.api.replace(/\/$/, '') + '/api/record');
      u.searchParams.set('key', key);
      var given = embeddedBook(key);
      return (given ? Promise.resolve(given) : fetch(u.href).then(function (res) {
        if (!res.ok) throw new Error('record API ' + res.status);
        return res.json();
      })).then(function (data) {
        // The file might hold a record D1 has yet to be given, but it is no
        // better at a wrong ISBN or number.
        // (An answer with siblings but no row is the Worker of before `key`.)
        if (!data.error && !data.row && !data.siblings && !BookUrl.parse(key).id) return null;
        if (data.error || !data.row) throw new Error(data.error || 'not in D1');
        var record = data.full
          ? Object.assign({}, data.full, { cover: data.row.cover ? { url: data.row.cover } : data.full.cover })
          : data.doc
            ? inflateDoc(hexBytes(data.doc)).then(function (doc) { return mergeRecord(data.row, doc); })
            : ensureFile().then(function () { return SqliteSource.record(data.row.id); });
        return Promise.resolve(record).then(function (book) {
          return book && {
            book: book,
            path: data.path,
            same: data.same.map(mapSqlRow),
            siblings: data.siblings.map(mapSqlRow),
          };
        });
      }).catch(function () {
        return ensureFile().then(function () { return bookFrom(SqliteSource, key); });
      });
    },
    /* The shelf: asked of the API first, so it does not wait on (or fail
       with) the catalogue file; the file is the fallback. */
    byIds: function (ids) {
      if (!ids.length) return Promise.resolve([]);
      var u = new URL(manifest.api.replace(/\/$/, '') + '/api/search');
      u.searchParams.set('ids', ids.join(','));
      return fetch(u.href).then(function (res) {
        if (!res.ok) throw new Error('search API ' + res.status);
        return res.json();
      }).then(function (data) {
        if (data.error || !Array.isArray(data.rows)) throw new Error(data.error || 'no rows');
        var got = {};
        data.rows.forEach(function (r) { got[r.id] = mapSqlRow(r); });
        return ids.map(function (id) { return got[id]; }).filter(Boolean);
      }).catch(function () {
        return ensureFile().then(function () { return SqliteSource.byIds(ids); });
      });
    },
  };

  /** The book the server wrote into this page, if it is the one asked for. */
  function embeddedBook(key) {
    var node = document.getElementById('book-data');
    if (!node) return null;
    try {
      var data = JSON.parse(node.textContent);
      return data.path === BookUrl.encodeId(key) ? data : null;
    } catch (e) { return null; }
  }

  /**
   * The same answer from a backend that only knows records: the JSON shards,
   * or the file when the API is down. Neither holds the na… numbers.
   */
  function bookFrom(src, key) {
    var want = BookUrl.parse(key);
    if (want.number) return Promise.resolve(null);
    var isbn = want.isbn
      ? Promise.resolve(want.isbn)
      : src.byIds([want.id]).then(function (rows) { return rows.length ? BookUrl.isbnOf(rows[0]) : null; });
    return isbn.then(function (isbn) {
      if (isbn === null) return null;
      return (isbn ? src.siblings(isbn, '') : src.byIds([want.id])).then(function (rows) {
        if (!rows.length) return null;
        var books = isbn ? BookUrl.books(rows) : [rows];
        var at = 0;
        if (want.id) books.forEach(function (b, i) { if (b.some(function (r) { return r.id === want.id; })) at = i; });
        books.forEach(function (b, i) { b[0].path = i === 0 && isbn ? isbn : BookUrl.encodeId(b[0].id); });
        return src.record(books[at][0].id).then(function (book) {
          return book && {
            book: book,
            path: books[at][0].path,
            same: books[at],
            siblings: books.filter(function (b, i) { return i !== at; }).map(function (b) { return b[0]; }),
          };
        });
      });
    });
  }

  function hexBytes(hex) {
    var out = new Uint8Array(hex.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }

  /* Opens the range-request backend on demand, when the API cannot answer. */
  var filePrepared = null;
  function ensureFile() {
    if (!filePrepared) filePrepared = SqliteSource.prepare();
    return filePrepared;
  }

  var SqliteSource = {
    id: 'sqlite',
    book: function (key) { return bookFrom(SqliteSource, key); },
    prepare: function () {
      var db = manifest.db;
      return loadScript('vendor/sqlite-httpvfs/index.js')
        .then(function () {
          if (typeof createDbWorker !== 'function') throw new Error('sqlite-httpvfs failed to load');
          // The worker resolves these against its own URL, not the page's, so
          // they have to be absolute.
          var abs = function (p) { return new URL(p, document.baseURI).href; };
          return createDbWorker(
            [
              {
                from: 'inline',
                config: {
                  serverMode: 'full',
                  // `db.url` points the database at another origin — object
                  // storage such as R2 or S3 — for hosts that will not serve
                  // byte ranges of a binary file untouched. It needs CORS.
                  url: db.url ? db.url : abs(DATA + db.file),
                  // Set by the builder alongside the page size, so the two
                  // cannot drift apart. Several pages per request: round trips
                  // cost far more than the extra bytes.
                  requestChunkSize: db.chunkBytes || 4096,
                  // How far the VFS may run ahead once it decides reads look
                  // sequential. Its default is 5 MiB, and the heuristic
                  // misfires badly here: fetching a few hundred scattered rows
                  // in ascending rowid order looks sequential to it, so it
                  // prefetched megabytes of neighbouring pages that no query
                  // wanted — 35 MB of a 38 MB search.
                  maxReadSpeed: db.maxReadBytes || 524288,
                  // Some static hosts (GitHub Pages among them) answer HEAD
                  // without content-length, leaving the library unable to
                  // discover the file size. The manifest records it exactly.
                  databaseLengthBytes: db.bytes,
                  // (The library hardcodes its read-ahead growth, so queries
                  // are written to avoid large sequential scans instead.)
                },
              },
            ],
            abs('vendor/sqlite-httpvfs/sqlite.worker.js'),
            abs('vendor/sqlite-httpvfs/sql-wasm.wasm')
          );
        })
        .then(function (worker) {
          SqliteSource._worker = worker;
          // SQLite's default 2 MB page cache thrashes once a query touches
          // thousands of rows, and every evicted page costs another HTTP
          // request. Memory is far cheaper than round trips here.
          return worker.db.query('PRAGMA cache_size = -32000').then(function () { return worker; });
        })
        .then(function (worker) {
          // The manifest already knows the total; COUNT(*) would scan an
          // entire index over the network to learn the same number.
          totalBooks = manifest.totalBooks || 0;
          return SqliteSource.query('PRAGMA table_info(books)')
            .then(function (cols) {
              // Databases built before the Chinese-first change lack these.
              SqliteSource._zh = cols.some(function (c) { return c.name === 'zh_first'; });
            })
            .then(SqliteSource.verify);
        });
    },

    /**
     * Reads back a value recorded when the database was built. A host that
     * compresses the file and then applies byte ranges to the compressed
     * stream (GitHub Pages does exactly this) serves a database that opens
     * and answers queries — with wrong answers. Checking one known row costs
     * a single indexed lookup and turns silent corruption into a clean
     * fallback to the JSON shards.
     */
    /**
     * Reads books_fts_docsize into the page cache, in slices.
     *
     * bm25 normalises by document length, and the lengths live in that shadow
     * table. Measured against dbstat, a search for 香港文學 spends 16 of its
     * 49 range requests there — as many as fetching the result rows — and a
     * broad query spends far more, because the table is read once per
     * matching document and 漫畫 matches 24,004 of them.
     *
     * The table is only 4.3 MB, and the build VACUUMs, so its 1,097 pages sit
     * in 139 chunks that are nearly all its own. Read start to end it is a
     * sequential scan, which is the one access pattern sql.js-httpvfs is good
     * at: it ramps from 32 KiB to 256 KiB and fetches the lot in about twenty
     * requests. After that every search in the session scores for free.
     *
     * Dropping the table instead was measured and rejected. Rebuilt with
     * columnsize=0 the index is 4.3 MB smaller and bm25 still runs, but over
     * 9,708 matches for 東立 it returns 2 distinct scores where the real index
     * returns 58, so ORDER BY bm25 collapses to insertion order. Across 30
     * real queries not one kept its top 20.
     *
     * Sliced rather than run as one statement because the worker takes one
     * query at a time: a reader who searches mid-warm would otherwise wait
     * for all of it, and this way they wait for at most one slice.
     */
    warm: function () {
      if (SqliteSource._warming) return SqliteSource._warming;

      var SLICES = 8;
      var span = Math.ceil(446090 / SLICES);
      var waits = 0;

      /* Yields to the reader: a slice goes in only when nothing else is
         waiting, so a reader who searches or scrolls mid-warm waits for at
         most the slice already in flight.

         Kept as a safeguard rather than a measured win. The run that
         prompted it — focus, type for two seconds, search 政治 — took 29.6 s
         with the warm starting on focus and 30.9 s after it was removed, so
         the slices were not what made that search slow; it was slow because
         it was the first, and nothing had been warmed yet. The yield still
         holds where the earlier shape could genuinely have cost something:
         the warm now runs while a reader scrolls a long result list, and
         loadMore must not queue behind it. */
      function slice(i) {
        if (i >= SLICES) return Promise.resolve();

        if (SqliteSource._pending > 0) {
          // Give up rather than spin for ever if something stays pending.
          if (++waits > 400) return Promise.resolve();
          return new Promise(function (go) { setTimeout(go, 300); }).then(function () {
            return slice(i);
          });
        }

        return SqliteSource.query(
          'SELECT count(*) AS n FROM books_fts_docsize WHERE id BETWEEN ? AND ?',
          [i * span, (i + 1) * span],
          true // background: nobody is waiting on this
        ).catch(function () {}).then(function () {
          return slice(i + 1);
        });
      }

      SqliteSource._warming = slice(0);
      return SqliteSource._warming;
    },

    verify: function () {
      var probe = manifest.db.probe;
      if (!probe) return Promise.resolve();
      return SqliteSource.query('SELECT id FROM books WHERE rowid = ?', [probe.rowid]).then(function (res) {
        if (!res.length || res[0].id !== probe.id) {
          throw new Error(
            'database read back wrong data (expected ' + probe.id + ', got ' +
              (res.length ? res[0].id : 'nothing') + ') — the host may be compressing it'
          );
        }
      });
    },
    /** The same state-free free-text query as ApiSource.lookup, over the file. */
    lookup: function (expr, limit) {
      var columns =
        'b.id, b.dataset, b.title, b.subtitle, b.authors, b.publisher, b.year, b.isbn,' +
        ' b.classification, b.language, b.series, b.ref, b.src, b.price, b.currency, b.forsale, b.cover' +
        (SqliteSource._zh ? ', b.parallel_title' : '');
      var sql =
        'SELECT ' + columns + ' FROM (SELECT rowid FROM books_fts WHERE books_fts MATCH ?' +
        ' ORDER BY bm25(books_fts) LIMIT ?) h CROSS JOIN books b ON b.rowid = h.rowid';
      return SqliteSource.query(sql, [expr, limit || 20]).then(function (res) {
        return res.map(mapSqlRow);
      });
    },

    page: function (offset, limit, knownTotal) {
      var where = sqlWhere(null);
      var order = sqlOrder();
      var columns =
        'b.id, b.dataset, b.title, b.subtitle, b.authors, b.publisher, b.year, b.isbn,' +
        ' b.classification, b.language, b.series, b.ref, b.src, b.price, b.currency, b.forsale, b.cover' +
        (SqliteSource._zh ? ', b.parallel_title' : '');
      var sql;

      if (where.onlyQuery && order === 'bm25(books_fts)') {
        // Rank inside the FTS index and take the page there, then fetch only
        // those rows. Joining first would make SQLite walk a row for every
        // match — which, over range requests, drags most of the table across
        // the network to display sixty results.
        sql =
          'SELECT ' + columns + ' FROM (SELECT rowid FROM books_fts WHERE books_fts MATCH ?' +
          ' ORDER BY bm25(books_fts) LIMIT ? OFFSET ?) h CROSS JOIN books b ON b.rowid = h.rowid';
        return Promise.all([
          SqliteSource.query(sql, [where.match, limit, offset]),
          knownTotal !== undefined
            ? Promise.resolve([{ n: knownTotal }])
            : SqliteSource.query('SELECT COUNT(*) AS n FROM books_fts WHERE books_fts MATCH ?', [where.match]),
        ]).then(function (res) {
          return { rows: res[0].map(mapSqlRow), total: res[1][0].n };
        });
      }

      sql = 'SELECT ' + columns + ' FROM ' + where.from + where.sql + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?';

      var counting;
      var countScope = precomputedScope(null);
      if (knownTotal !== undefined) {
        counting = Promise.resolve([{ n: knownTotal }]); // appending: the total cannot have changed
      } else if (!where.params.length) {
        counting = Promise.resolve([{ n: totalBooks }]); // unfiltered: already known
      } else if (countScope) {
        // One language or one year — the views a reader lands on
        // or clicks first. COUNT(*) there walks every index entry in the slice,
        // which grows with the catalogue, and the count is the scope facet's
        // own tally in the unnarrowed scope, already worked out at build time.
        var at = countScope.indexOf(':');
        counting = SqliteSource.query(
          "SELECT n FROM facet_counts WHERE scope = '' AND facet = ? AND value = ? LIMIT 1",
          [countScope.slice(0, at), countScope.slice(at + 1)]
        ).then(function (res) {
          return res.length ? res : SqliteSource.query('SELECT COUNT(*) AS n FROM ' + where.from + where.sql, where.params);
        });
      } else if (where.onlyQuery) {
        // Counting a plain search needs the FTS index alone — joining `books`
        // would pull a page per matching row across the network for nothing.
        counting = SqliteSource.query('SELECT COUNT(*) AS n FROM books_fts WHERE books_fts MATCH ?', [where.match]);
      } else {
        counting = SqliteSource.query('SELECT COUNT(*) AS n FROM ' + where.from + where.sql, where.params);
      }

      return Promise.all([SqliteSource.query(sql, where.params.concat([limit, offset])), counting]).then(function (res) {
        return { rows: res[0].map(mapSqlRow), total: res[1][0].n };
      });
    },
    facets: function () {
      var base = sqlWhere(null);

      // A plain search: every facet sees the same hit set, so all eight counts
      // come back from one query over one bounded pass, instead of eight
      // queries each re-walking the matches.
      if (base.onlyQuery) {
        var selects = FACETS.map(function (facet) {
          var expr = SQL_FACET[facet.key];
          return (
            "SELECT '" + facet.key + "' AS k, " + expr + ' AS v, COUNT(*) AS n' +
            // CROSS JOIN, not JOIN: it is the documented way to pin the join
            // order. Left to itself the planner scans the whole covering index
            // for the facet's column and probes `hits` for each row — cheaper
            // on a local disk, and on this backend six full index scans, about
            // 20 MB. Driving from the few hundred materialised hits and
            // fetching each row by rowid is what the LIMIT is for.
            ' FROM hits CROSS JOIN books b ON b.rowid = hits.rowid' +
            ' WHERE ' + expr + " <> '' GROUP BY v"
          );
        });
        var sql =
          'WITH hits AS MATERIALIZED (SELECT rowid FROM books_fts WHERE books_fts MATCH ? LIMIT ' + FACET_SCAN_CAP + ') ' +
          selects.join(' UNION ALL ');

        return SqliteSource.query(sql, [base.match]).then(function (list) {
          var out = {};
          FACETS.forEach(function (facet) { out[facet.key] = []; });
          list.forEach(function (r) {
            if (out[r.k]) out[r.k].push(toOption(r));
          });
          Object.keys(out).forEach(function (key) {
            out[key].sort(function (a, b) { return b.count - a.count || String(a.value).localeCompare(String(b.value)); });
            out[key] = out[key].slice(0, FACET_LIMIT);
          });
          return out;
        });
      }

      // Each facet is counted against the *other* active filters, so its
      // options stay meaningful — same rule as the in-memory path.
      var jobs = FACETS.map(function (facet) {
        var where = sqlWhere(facet.key);
        var expr = SQL_FACET[facet.key];

        // Either nothing narrows this facet, or only a language does — both
        // were counted at build time. A few indexed rows instead of
        // aggregating the catalogue over the network.
        var scope = precomputedScope(facet.key);
        if (scope !== null) {
          return SqliteSource.query(
            'SELECT value AS v, n FROM facet_counts WHERE scope = ? AND facet = ? ORDER BY n DESC, value LIMIT ?',
            [scope, facet.key, FACET_LIMIT]
          ).then(function (list) {
            return { key: facet.key, list: list.map(toOption) };
          });
        }

        var sql =
          'SELECT ' + expr + ' AS v, COUNT(*) AS n FROM ' + where.from + where.sql +
          (where.sql ? ' AND ' : ' WHERE ') + expr + " <> '' GROUP BY v ORDER BY n DESC, v LIMIT " + FACET_LIMIT;
        return SqliteSource.query(sql, where.params).then(function (list) {
          return { key: facet.key, list: list.map(toOption) };
        });
      });

      return Promise.all(jobs).then(function (all) {
        var out = {};
        all.forEach(function (entry) {
          out[entry.key] = entry.list;
        });
        return out;
      });
    },
    record: function (id) {
      // One query, both halves. `docs` holds only what `books` does not, so
      // the detail view reads the row and the blob together — the same single
      // round trip it has always been, because the two live at the same rowid.
      var columns =
        'b.id, b.dataset, b.title, b.subtitle, b.parallel_title, b.authors, b.publisher,' +
        ' b.year, b.isbn, b.classification, b.language, b.series, b.ref, b.src,' +
        ' b.price, b.currency, b.forsale, b.cover';
      return SqliteSource.query(
        'SELECT ' + columns + ', d.doc AS doc FROM books b JOIN docs d ON d.rowid = b.rowid' +
          ' WHERE b.id = ? LIMIT 1',
        [id]
      ).then(function (res) {
        if (!res.length) return null;
        return inflateDoc(res[0].doc).then(function (doc) {
          return mergeRecord(res[0], doc);
        });
      });
    },
    /**
     * Every other record carrying this ISBN.
     *
     * One index seek on idx_isbn and however many rows hang off it — 166 at
     * the worst in the catalogue, two for almost everything — so it is cheap
     * enough to run on every book page. The ordering is left to a temp b-tree
     * on purpose: an index that satisfied it would have to be built over the
     * whole table to serve a handful of rows.
     */
    siblings: function (isbn, exclude) {
      if (!isbn) return Promise.resolve([]);
      var columns =
        'b.id, b.dataset, b.title, b.subtitle, b.authors, b.publisher, b.year, b.isbn,' +
        ' b.classification, b.language, b.series, b.ref, b.src, b.price, b.currency, b.forsale, b.cover' +
        (SqliteSource._zh ? ', b.parallel_title' : '');
      var order = SqliteSource._zh ? 'b.dataset, b.zh_first, b.title_display' : 'b.dataset, b.title';
      return SqliteSource.query(
        'SELECT ' + columns + ' FROM books b WHERE b.isbn = ? AND b.id <> ? ORDER BY ' + order + ' LIMIT 200',
        [isbn, exclude || '']
      ).then(function (res) {
        return res.map(mapSqlRow);
      });
    },
    byIds: function (ids) {
      if (!ids.length) return Promise.resolve([]);
      var columns =
        'b.id, b.dataset, b.title, b.subtitle, b.authors, b.publisher, b.year, b.isbn,' +
        ' b.classification, b.language, b.series, b.ref, b.src, b.price, b.currency, b.forsale, b.cover' +
        (SqliteSource._zh ? ', b.parallel_title' : '');
      var holes = ids.map(function () { return '?'; }).join(',');
      return SqliteSource.query('SELECT ' + columns + ' FROM books b WHERE b.id IN (' + holes + ')', ids).then(
        function (res) {
          var found = {};
          res.map(mapSqlRow).forEach(function (r) { found[r.id] = r; });
          return ids.map(function (id) { return found[id]; }).filter(Boolean);
        }
      );
    },
    /**
     * `background` marks a query nobody is waiting for — only the bm25 warm.
     * Everything else counts towards _pending, which the warm reads to decide
     * whether to keep going. The worker runs one query at a time, so a slice
     * submitted while a reader waits is a slice the reader waits for too.
     */
    query: function (sql, params, background) {
      if (!background) SqliteSource._pending = (SqliteSource._pending || 0) + 1;
      var settle = function () {
        if (!background) SqliteSource._pending--;
      };
      // Timed, because the cost of a query here is invisible everywhere else:
      // the range requests happen inside a Web Worker, so they appear in
      // neither the page's resource timeline nor the browser's network panel.
      // Without this there is no way to tell a slow query from many of them,
      // which is exactly the question that took four deploys to answer.
      var t0 = (window.performance || Date).now();
      return SqliteSource._worker.db.query(sql, params || []).then(function (res) {
        settle();
        recordTiming(sql, (window.performance || Date).now() - t0, res && res.length);
        return res;
      }, function (err) {
        settle();
        recordTiming(sql, (window.performance || Date).now() - t0, 'error');
        throw err;
      });
    },
  };

  /* SQL_FACET and FACET_LIMIT come from schema.js, shared with the builder. */

/**
 * The last few queries, with how long each took.
 *
 * Shown on the About page and left on window.__timings, so a slow page can be
 * reported as numbers rather than as "it takes forever" — which was accurate
 * every time it was said, and told neither of us which of nine queries was at
 * fault.
 */
  var timings = [];

  function recordTiming(sql, ms, rows) {
    var label = String(sql).replace(/\s+/g, ' ').trim();
    // Enough of the statement to tell the nine apart, not the whole thing.
    if (label.length > 72) label = label.slice(0, 72) + '…';
    timings.push({ ms: Math.round(ms), rows: rows, sql: label });
    if (timings.length > 40) timings.shift();
    window.__timings = timings;
  }

  function timingSummary() {
    if (!timings.length) return 'no queries yet';
    var total = timings.reduce(function (a, t) { return a + t.ms; }, 0);
    var lines = timings.slice(-12).map(function (t) {
      return String(t.ms).padStart(6) + ' ms  ' + String(t.rows).padStart(5) + ' rows  ' + t.sql;
    });
    return timings.length + ' queries, ' + total + ' ms in total\n\n' + lines.join('\n');
  }

  function toOption(r) {
    return { value: String(r.v), count: r.n };
  }

  /** WHERE clause for the active filters and query, optionally skipping one facet. */
  /**
   * Which build-time scope answers this facet, or null if nothing does.
   *
   * '' is the whole catalogue. A language code means every other filter is
   * idle and that one language is selected — the state the site opens in,
   * and the reason the scoped rows exist at all. Anything else (a search
   * term, a publisher, two languages at once) has to be counted live.
   */
  /**
   * The payload for the current view if the build step precomputed it: the
   * first screenful, in default order, of the whole catalogue or of a single
   * language, with nothing else narrowing it.
   */
  function prerendered() {
    if (!firstPage || !firstPage.scopes) return null;
    if (state.q || state.sort !== 'relevance') return null;
    var scope = precomputedScope(null);
    if (scope === null) return null;
    // firstpage.json only carries the whole catalogue and the single-language
    // views, keyed by the bare language, since those are the only ones a reader
    // can land on without clicking. Anything else comes from the database.
    if (scope === '') return firstPage.scopes[''] || null;
    if (scope.indexOf('language:') !== 0) return null;
    return firstPage.scopes[scope.slice('language:'.length)] || null;
  }

  /**
   * The same thing for every other scope, fetched rather than carried.
   *
   * The landing view ships inside firstpage.json because it is needed before
   * anything else. The other 763 are one file each, fetched when clicked:
   * loading them all up front would be 20 MB to open the homepage.
   *
   * This is what a filtered browse costs now — one HTTP request, cached by the
   * edge like any other static file. Against ~45 serial range requests, which
   * measured 20 s from Hong Kong and about three minutes through a US exit.
   */
  var scopePageCache = {};

  function scopePage() {
    if (!manifest.pages || !manifest.pages.scopes) return null;
    if (state.q || state.sort !== 'relevance') return null;
    var scope = precomputedScope(null);
    if (!scope) return null; // '' and null both fall through to firstPage
    var n = manifest.pages.scopes[scope];
    if (n === undefined) return null;

    if (!scopePageCache[n]) {
      scopePageCache[n] = fetch(DATA + manifest.pages.dir + n + '.json')
        .then(function (res) {
          if (!res.ok) throw new Error('scope page ' + n + ': ' + res.status);
          return res.json();
        })
        .catch(function () {
          // A missing or broken file must not break the view; the database
          // answers the same question, only slower.
          scopePageCache[n] = null;
          return null;
        });
    }
    return scopePageCache[n];
  }

  // The facets the builder precomputes a scope for. Their values select large
  // slices, so counting one live means reading every matching row.
  var SCOPE_FACETS = ['language', 'year', 'availability', 'identifier'];

  /**
   * Facets the builder scopes only above a size, because they have too many
   * values to scope exhaustively — 38,053 publishers, of which 312 have 200
   * records or more.
   *
   * The client does not need a list of which ones were precomputed: by the
   * time the facets run, the page query has already returned the result count,
   * and that is the same number the builder thresholded on. Above it the scope
   * exists; below it the live aggregation reads fewer than 200 rows and is
   * cheap anyway.
   */
  var BIG_SCOPE_FACETS = { publisher: 200, classification: 200 };

  function precomputedScope(skipFacet) {
    if (matchExpression(state.q)) return null;

    var scope = '';
    var usable = true;

    FACETS.forEach(function (facet) {
      if (!usable || facet.key === skipFacet) return;
      var set = state.filters[facet.key];
      if (!set || !set.size) return;
      var floor = BIG_SCOPE_FACETS[facet.key];
      var scopable =
        SCOPE_FACETS.indexOf(facet.key) !== -1 ||
        (floor !== undefined && totalResults >= floor);
      if (scopable && set.size === 1 && !scope) {
        set.forEach(function (value) { scope = facet.key + ':' + value; });
      } else {
        usable = false;
      }
    });

    return usable ? scope : null;
  }

  function sqlWhere(skipFacet) {
    var clauses = [];
    var params = [];
    var from = 'books b';

    var match = matchExpression(state.q);
    if (match) {
      from = 'books_fts f JOIN books b ON b.rowid = f.rowid';
      clauses.push('f.books_fts MATCH ?');
      params.push(match);
    }

    FACETS.forEach(function (facet) {
      if (facet.key === skipFacet) return;
      var set = state.filters[facet.key];
      if (!set || !set.size) return;
      var values = [];
      set.forEach(function (value) {
        values.push('?');
        params.push(value);
      });
      clauses.push(SQL_FACET[facet.key] + ' IN (' + values.join(',') + ')');
    });

    return {
      from: from,
      sql: clauses.length ? ' WHERE ' + clauses.join(' AND ') : '',
      params: params,
      match: match,
      onlyQuery: !!match && clauses.length === 1,
    };
  }

  /* How many matches a search-time facet count will look at. Beyond this the
     counts are marked approximate rather than making the user wait while the
     whole result set is walked over the network. */
  var FACET_SCAN_CAP = 600;

  function sqlOrder() {
    // With the Chinese-first columns present, every title ordering groups CJK
    // titles ahead of Latin ones — the same rule the in-memory path applies.
    var t = SqliteSource._zh ? 'b.zh_first, b.title_display' : 'b.title';
    var tDesc = SqliteSource._zh ? 'b.zh_first, b.title_display DESC' : 'b.title DESC';
    // Every term reversed, so an index can be scanned backwards rather than
    // the result sorted. `tDesc` keeps zh_first ascending, which cannot be.
    var tDescAll = SqliteSource._zh ? 'b.zh_first DESC, b.title_display DESC' : 'b.title DESC';

    switch (state.sort) {
      case 'title':
        return t;
      case 'title-desc':
        return tDesc;
      // These three spell out the exact column order of idx_browse_year and
      // idx_browse_publisher, including the cover expression in the middle,
      // because anything else makes SQLite sort the whole table in a temp
      // b-tree — 446,090 rows fetched one range request at a time to return
      // sixty. Descending reverses every term, which is what lets the same
      // index be read backwards.
      //
      // The cost is that undated books, and books with no publisher, now lead
      // the ascending orders instead of trailing them: the old expressions put
      // them last with a `year IS NULL` or `publisher = ''` term in front, and
      // that term is what no index can satisfy.
      case 'year':
        return "b.year, b.cover = '', " + t;
      case 'year-desc':
        return "b.year DESC, b.cover = '' DESC, " + tDescAll;
      case 'publisher':
        return "b.publisher, b.cover = '', " + t;
      default:
        // Empty cover sorts last, so books with one lead the browse order.
        return state.q ? 'bm25(books_fts)' : "b.cover = '', " + t;
    }
  }

  /** SQL row -> the same shape the card renderer gets from the JSON index. */
  /** The precomputed counts are stored as {v, n}; toOption() shapes them. */
  function unpackFacets(packed) {
    var out = {};
    FACETS.forEach(function (facet) {
      out[facet.key] = (packed[facet.key] || []).map(toOption);
    });
    return out;
  }

  /**
   * Undo HTML escaping a source applied before we ever saw the text.
   *
   * 30 titles read "&lt;&lt;街頭巷尾&gt;&gt;咖啡小日曆" because that is how
   * the National Library's holdings records spell "<<街頭巷尾>>咖啡小日曆",
   * and nothing on the way in undid it. The importer does now — but the
   * database in R2 was built before that, so decoding here is what makes the
   * records already published read correctly. Once a rebuild has been
   * through, this finds nothing to do and costs an indexOf('&') per field.
   *
   * Safe against a title that genuinely contains a "<": every one of these
   * goes through highlight(), which escapes before it writes any HTML.
   */
  function deco(value) {
    return typeof decodeEntities === 'function' ? decodeEntities(value) : value || '';
  }

  function mapSqlRow(r) {
    var row = {
      id: r.id,
      _ds: r.dataset,
      title: deco(r.title),
      subtitle: deco(r.subtitle),
      authors: r.authors ? String(r.authors).split(', ').map(deco) : [],
      publisher: deco(r.publisher),
      year: r.year,
      isbn: r.isbn,
      classification: r.classification,
      language: r.language,
      series: deco(r.series),
      parallelTitle: deco(r.parallel_title || ''),
      ref: r.ref,
      src: r.src,
      cover: r.cover || '',
      path: r.path,
      vol: r.vol,
      format: r.format || '',
    };
    if (typeof r.price === 'number') {
      row.price = r.price;
      row.currency = r.currency;
    }
    if (r.forsale === 0 || r.forsale === 1) row.forSale = r.forsale === 1;
    return row;
  }

  /**
   * Rebuilds a full record from the `books` row and the thinned blob beside it.
   *
   * `docs` used to hold the whole record, which made it 60% of the database
   * and put the file over Cloudflare's 512 MB cacheable ceiling — past which
   * every range request is answered from origin, measured at +258 ms each. It
   * now holds only the fields the row does not, and this puts the two back
   * together.
   *
   * `authors`, `series` and `price` are read from the blob rather than the
   * row: the columns hold lossy forms of all three (a joined display string,
   * `series.title` where the description wants `series.raw`, and the numeric
   * amount where a tenth of priced books have only "Unpriced"). The fallbacks
   * below are for a record that predates the blob carrying them.
   */
  /**
   * The docs blob is a deflated, positionally-encoded record — see
   * site/doc-codec.js for why, and for the field order.
   *
   * Raw deflate, which DecompressionStream reads natively, so there is no
   * library to ship. Where the browser lacks it, or the row turns out to be
   * plain JSON from an older build, the detail view falls back rather than
   * failing: it then shows what the `books` row holds, which is most of the
   * page.
   */
  function inflateDoc(value) {
    if (value === null || value === undefined || value === '') return Promise.resolve({});

    // An older database stored JSON text here.
    if (typeof value === 'string') {
      try {
        return Promise.resolve(decodeDoc(JSON.parse(value)));
      } catch (err) {
        return Promise.resolve({});
      }
    }

    if (typeof DecompressionStream !== 'function' || typeof Response !== 'function') {
      return Promise.resolve({});
    }

    try {
      var stream = new Blob([value]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Response(stream)
        .text()
        .then(function (text) { return decodeDoc(JSON.parse(text)); })
        .catch(function () { return {}; });
    } catch (err) {
      return Promise.resolve({});
    }
  }

  /**
   * deco() over every string in a tree, in place.
   *
   * The detail view needs this and the grid does not, because the grid shows
   * the columns of `books` and the detail view also shows the deflated `doc`
   * — and the escaping is in there too: the record behind
   * 《街頭巷尾》咖啡小日曆 carries "&lt;&lt;街頭巷尾&gt;&gt;咖啡小日曆." as
   * its raw catalogued title, several levels down.
   *
   * Run on the doc alone, before anything from the manifest is attached to
   * it. The manifest's dataset objects are shared by every record on the
   * page, and walking into one would rewrite it for all of them.
   */
  function decodeDeep(node, depth) {
    if (!node || depth > 8) return node;
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length; i++) {
        node[i] = typeof node[i] === 'string' ? deco(node[i]) : decodeDeep(node[i], depth + 1);
      }
      return node;
    }
    if (typeof node !== 'object') return node;
    Object.keys(node).forEach(function (key) {
      var v = node[key];
      node[key] = typeof v === 'string' ? deco(v) : decodeDeep(v, depth + 1);
    });
    return node;
  }

  function mergeRecord(r, doc) {
    var rec = decodeDeep(doc || {}, 0);

    rec.id = r.id;
    rec.dataset = r.dataset;
    rec.title = deco(r.title);
    rec.subtitle = deco(r.subtitle);
    rec.parallelTitle = deco(r.parallel_title || '');
    rec.publisher = deco(r.publisher);
    rec.year = r.year;
    rec.isbn = r.isbn;
    rec.classification = r.classification;
    rec.language = r.language;
    rec.ref = r.ref;
    rec.format = r.format || '';
    rec.cover = r.cover ? { url: r.cover } : null;

    if (!rec.authors) {
      rec.authors = r.authors
        ? String(r.authors).split(', ').map(function (n) {
            return { name: deco(n), display: deco(n) };
          })
        : [];
    }
    if (!rec.series && r.series) rec.series = { title: deco(r.series), raw: deco(r.series) };
    if (!rec.price && typeof r.price === 'number') {
      rec.price = { amount: r.price, currency: r.currency || '' };
    }
    if (rec.price && (r.forsale === 0 || r.forsale === 1)) rec.price.forSale = r.forsale === 1;

    // Derived, not stored: site/derive.js is the same code the build ran, so
    // these read exactly as they did when the database carried them.
    if (!rec.description && window.buildDescription) rec.description = window.buildDescription(rec);
    if (!rec.copyright && window.buildCopyright) rec.copyright = window.buildCopyright(rec);

    return rec;
  }

  function querySignature() {
    var parts = [state.q, state.sort];
    FACETS.forEach(function (facet) {
      var set = state.filters[facet.key];
      parts.push(facet.key + '=' + (set ? [...set].sort().join('|') : ''));
    });
    return parts.join(' ');
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var tag = document.createElement('script');
      tag.src = src;
      tag.onload = resolve;
      tag.onerror = function () { reject(new Error('could not load ' + src)); };
      document.head.appendChild(tag);
    });
  }

  /* ---------------- render: browse ---------------- */

  /**
   * Shows that a query is in flight.
   *
   * A query the build step did not precompute costs dozens of serial range
   * requests — SQLite cannot ask for a page until it has read the page that
   * points at it — so a search can take seconds, and until it answers the grid
   * still holds the *previous* results. Without this the site looks like it
   * ignored the keystroke.
   *
   * The skeleton waits a moment before appearing, so a fast answer does not
   * flash an empty grid on its way past.
   */
  function setSearching(on) {
    clearTimeout(searchingTimer);
    el.search.classList.toggle('busy', !!on);
    el.results.setAttribute('aria-busy', on ? 'true' : 'false');

    if (!on) {
      el.count.classList.remove('searching');
      return;
    }
    searchingTimer = setTimeout(function () {
      if (!el.search.classList.contains('busy')) return;
      el.count.textContent = '搜尋中…';
      el.count.classList.add('searching');
      el.empty.hidden = true;
      el.grid.innerHTML = '';
      showSkeleton();
    }, 150);
  }

  function render() {
    var token = ++renderToken;
    state.page = 1;

    // Identical data to the query below, already on hand. Painting from it
    // costs no round trips, so the landing view appears with the page.
    var pre = prerendered();
    if (pre) {
      setSearching(false);
      results = pre.rows.map(mapSqlRow);
      browseOffset = 0;
      totalResults = pre.total;
      totalExact = true;
      renderCount();
      renderChips();
      renderGrid(false);
      renderFacets(unpackFacets(pre.facets));
      facetCounts.fresh = true;
      requestAnimationFrame(maybeLoadMore);
      // The next page is read from offset 0 and de-duplicated, so the offset
      // stays where it is.
      mergeHeld(token, false);
      return Promise.resolve();
    }

    setSearching(true);

    // Every other precomputed scope: one fetch, no database. Falls through to
    // the queries below if the file is missing or the fetch fails, so a bad
    // deploy degrades to slow rather than to broken.
    var page = scopePage();
    if (page) {
      return page.then(function (data) {
        if (token !== renderToken) return;
        if (!data) return renderFromDatabase(token);
        setSearching(false);
        results = data.rows.map(mapSqlRow);
        browseOffset = results.length;
        totalResults = data.total;
        totalExact = true;
        renderCount();
        renderChips();
        renderGrid(false);
        renderFacets(unpackFacets(data.facets));
        facetCounts.fresh = true;
        requestAnimationFrame(maybeLoadMore);
        mergeHeld(token, true);
      });
    }

    return renderFromDatabase(token);
  }

  /**
   * Books readers hold come first in the default order (the API ranks them
   * so). A precomputed page was built before anyone listed anything, so ask
   * the API for just the held books here and put them on top.
   *
   * The API's own pages count held books first, then the rest without them;
   * after this merge the screen holds exactly that sequence, so the next page
   * continues at results.length.
   */
  function mergeHeld(token, setOffset) {
    if (source !== ApiSource) return;
    ApiSource.query({ offset: 0, limit: 60, facets: false, held: true }).then(function (data) {
      if (token !== renderToken || !data.rows || !data.rows.length) return;
      var held = data.rows.map(mapSqlRow);
      var ids = {};
      held.forEach(function (r) { ids[r.id] = 1; });
      results = held.concat(results.filter(function (r) { return !ids[r.id]; }));
      if (setOffset) browseOffset = results.length;
      renderGrid(false);
    }, function () { /* the page as built is still a fine answer */ });
  }

  /** The original path: page query, then facets. */
  function renderFromDatabase(token) {

    return ensureSource()
      .then(function () {
        return source.page(0, FIRST_DB_ROWS);
      })
      .then(function (res) {
        if (token !== renderToken) return null;
        setSearching(false);
        results = res.rows;
        browseOffset = results.length;
        totalResults = res.total;
        totalExact = res.exact !== false;
        renderCount();
        renderChips();
        renderGrid(false);
        // Unblocked here rather than after the facet query. The two are
        // independent, and gating the next page on 82 extra range requests
        // made a long list feel stuck part-way down.
        requestAnimationFrame(maybeLoadMore);
        facetCounts.fresh = false;
        warmScoring();
        return ensureFacets(token);
      })
      .catch(function (err) {
        if (token !== renderToken) return;

        // The API is an optimisation, not a dependency: the whole catalogue is
        // still in R2 and the file backend still answers every query it ever
        // did, slowly. A reader whose network — or our Worker — is having a bad
        // minute gets the slow answer rather than no answer.
        if (source === ApiSource && !ApiSource._failed) {
          ApiSource._failed = true;
          console.warn('search API unavailable: ' + err.message + '; falling back to the database file.');
          dbFallbackReason = err.message;
          source = SqliteSource;
          sourcePrepared = ensureFile(); // reuse it if the book page already opened it
          renderBuildId();
          return renderFromDatabase(token);
        }

        setSearching(false);
        el.grid.innerHTML = '';
        el.empty.hidden = false;
        el.empty.innerHTML = '<h3>查詢失敗</h3><p>' + escapeHtml(err.message) + '</p>';
      });
  }

  /**
   * Facet counts for the panel, computed only while the panel is on screen.
   *
   * For a plain search they are the expensive half of the work: measured over
   * 香港文學, 344 hits, the results take 95 range requests and the facets
   * another 82, because the query fetches each matching row once per facet and
   * each of those fetches drags its neighbouring pages along. Below 900px the
   * panel is `display: none` until 篩選 is tapped, so that was most of a
   * search spent on a list nobody had asked to see.
   *
   * Nothing is approximated: when the panel opens, the same query runs and the
   * same counts appear. Browsing is untouched — those counts come from the
   * precomputed `facet_counts` table and cost a single lookup.
   */
  var facetCounts = { fresh: false, running: false };

  /**
   * Above 900px the sidebar is laid out inline and always on screen; below it
   * is hidden until the toggle adds `open`. Asking the stylesheet's own
   * breakpoint keeps the two from drifting apart.
   */
  function sidebarVisible() {
    if (!el.sidebar) return false;
    if (!window.matchMedia || !window.matchMedia('(max-width: 900px)').matches) return true;
    return el.sidebar.classList.contains('open');
  }

  function ensureFacets(token) {
    if (facetCounts.fresh || facetCounts.running) return Promise.resolve();
    if (token !== undefined && token !== renderToken) return Promise.resolve();

    if (!sidebarVisible()) {
      // Drop what the panel is holding. Those numbers were counted against a
      // different result set, and leaving them in place would have the panel
      // assert, for as long as the recount takes after it is opened, that this
      // search has the previous one's languages and publishers. The panel is
      // display:none at this point, so there is nothing to see happen.
      renderFacets._counts = null;
      el.facets.innerHTML = '';
      return Promise.resolve();
    }

    facetCounts.running = true;
    el.facets.setAttribute('aria-busy', 'true');
    if (!renderFacets._counts) el.facets.innerHTML = '<p class="facets-pending">計算篩選項…</p>';

    var at = renderToken;
    return ensureSource()
      .then(function () { return source.facets(); })
      .then(function (counts) {
        facetCounts.running = false;
        el.facets.removeAttribute('aria-busy');
        if (at !== renderToken || !counts) return;
        facetCounts.fresh = true;
        renderFacets(counts);
      })
      .catch(function () {
        facetCounts.running = false;
        el.facets.removeAttribute('aria-busy');
      });
  }

  /**
   * Pulls the bm25 length table into the page cache, once, in the background.
   * Never awaited and never allowed to fail a render — see SqliteSource.warm.
   *
   * Called only after a search the database actually answered, never on the
   * way into one. Starting it when the search box was focused was measured
   * and dropped: eighteen requests do not finish in the seconds it takes to
   * type, so by the time the reader searched, nothing had been warmed and
   * the search cost what it always had (29.6 s for 政治 with the trigger,
   * 30.9 s without it). The trigger bought nothing, so it went.
   *
   * The first search of a session therefore pays full price, and every one
   * after it does not. Live, through a US-exit VPN: ~30 s for the first,
   * 9–15 s for later ones. The spread is network noise, not the query — the
   * same search varies by several seconds between runs.
   */
  function warmScoring() {
    if (!source || !source.warm) return;
    ensureSource().then(function () {
      if (source && source.warm) source.warm();
    }, function () {});
  }

  /** Fetches the next page and appends it, without re-running the facets. */
  function loadMore() {
    if (SqliteSource._busy) return;
    var token = renderToken;
    SqliteSource._busy = true;
    return ensureSource()
      .then(function () {
        return source.page(browseOffset, PAGE_SIZE, totalResults);
      })
      .then(function (res) {
        SqliteSource._busy = false;
        if (token !== renderToken) return;
        // A capped total keeps the button visible past the number, because
        // the number is a floor rather than the end. An empty page is the
        // end, and the only signal there is.
        if (!res.rows.length) {
          totalResults = results.length;
          totalExact = true;
          el.more.hidden = true;
          renderCount();
          return;
        }
        // Advance by what the database returned, not by what is kept: the
        // two differ because the landing view's screenful is one book per
        // publisher rather than the first 60 of the browse order, so those
        // books come round again here and are dropped. Counting kept rows
        // instead would make the offset lag and re-read the same page.
        browseOffset += res.rows.length;

        var seen = {};
        for (var s = 0; s < results.length; s++) seen[results[s].id] = 1;
        var fresh = res.rows.filter(function (r) { return r && !seen[r.id]; });

        // A whole page already on screen is possible, if unlikely — the
        // spread prefers titles the browse order sorts last. Fetch the next
        // one rather than leaving the button to do nothing when clicked.
        if (!fresh.length) return loadMore();

        var start = results.length;
        results = results.concat(fresh);
        totalResults = res.total;
        totalExact = res.exact !== false;
        renderGrid(true, start);
      })
      .catch(function () {
        SqliteSource._busy = false;
      });
  }

  /**
   * 筆書目, not 本.
   *
   * The catalogue is sixteen datasets held side by side rather than merged,
   * because provenance matters and a bad import has to be removable. So the
   * same book can be counted more than once: 446,090 records carry 335,148
   * distinct ISBN-13s, and a title registered for an ISBN, then catalogued by
   * the national library, then held by a university appears three times.
   *
   * "本" claims a number of books. "筆書目" says what this actually is — a
   * number of bibliographic records — which is both true and the thing a
   * reader of a union catalogue would expect.
   */
  function renderCount() {
    // "20,000+" rather than "20,000": past the cap the API stops counting
    // instead of reading every matching row for a number no one scrolls to.
    var n = fmt(totalResults) + (totalExact ? '' : '+');
    el.count.innerHTML =
      totalResults === totalBooks && totalExact
        ? '共 <strong>' + fmt(totalBooks) + '</strong> 筆書目'
        : '<strong>' + n + '</strong> 筆（全部 ' + fmt(totalBooks) + ' 筆書目）';
  }

  function renderGrid(append, from) {
    var start = append ? from || 0 : 0;
    var slice = results.slice(start);

    if (!append) {
      el.grid.innerHTML = '';
      el.grid.className = 'grid' + (state.view === 'list' ? ' list' : '');
      shown = new Map();
    }

    var terms = searchTerms(state.q);
    var frag = document.createDocumentFragment();
    slice.forEach(function (row) {
      // Folded at display time, not in the data: `results` and every count
      // still hold every record, and turning this off shows them all again.
      var key = grouping ? dedupeKey(row, displayTitle(row)) : '';
      var group = key && shown.get(key);
      if (group) {
        group.members.push(row);
        paintDupes(group);
        return;
      }
      var node = card(row, terms);
      if (key) shown.set(key, { node: node, members: [row], note: null });
      frag.appendChild(node);
    });
    el.grid.appendChild(frag);

    el.more.hidden = totalExact && results.length >= totalResults;
    el.empty.hidden = totalResults !== 0;
    if (!totalResults) {
      // A search for an English title finds nothing while the default Chinese
      // filter is on, so offer the way out rather than leaving a dead end.
      var langFilter = state.filters.language;
      el.empty.innerHTML =
        '<h3>沒有符合的書刊</h3><p>試試減少關鍵詞，或<button class="linkish" id="empty-reset">重設篩選</button>。</p>' +
        (langFilter && langFilter.size
          ? '<p><button class="linkish" id="empty-all-langs">搜尋全部語言的書刊</button></p>'
          : '');
      var reset = document.getElementById('empty-reset');
      if (reset) reset.addEventListener('click', function () { document.getElementById('clear-filters').click(); });
      var allLangs = document.getElementById('empty-all-langs');
      if (allLangs) {
        allLangs.addEventListener('click', function () {
          delete state.filters.language;
          state.page = 1;
          pushRoute();
          render();
        });
      }
    }
  }

  /**
   * Says on a card that it stands for more than one record.
   *
   * Written into the card already on screen rather than by re-rendering,
   * because the duplicate usually arrives with a later page: re-rendering the
   * grid under a reader who is scrolling it would lose their place, and
   * appending is the only reason infinite scroll is bearable here.
   *
   * The wording is 書目, not 本 — the catalogue counts records and these are
   * records. What the card is saying is that the others say the same thing.
   */
  function paintDupes(group) {
    var extra = group.members.length - 1;
    if (extra < 1) return;

    if (!group.note) {
      // In the list the note goes under the tags, beside the 我有 button.
      var body = group.node.querySelector('.card-notes') || group.node.querySelector('.card-body');
      if (!body) return;
      group.note = document.createElement('p');
      group.note.className = 'card-dupes';
      body.appendChild(group.note);
    }

    group.note.textContent = '另有 ' + extra + ' 筆相同書目';
    group.note.title =
      '這本書共有 ' + group.members.length + ' 筆紀錄，書名、副題、ISBN 及出版年份完全相同，合併顯示。';
  }

  /* Keeps filling while the end of the list is in reach: an observer only
     reports *changes* in intersection, so a sentinel that stays on screen
     after an append would never fire again. */
  function maybeLoadMore() {
    if (el.browse.hidden || el.more.hidden) return;
    if (el.sentinel.getBoundingClientRect().top > window.innerHeight + 600) return;
    var pending = loadMore();
    if (pending) pending.then(function () { requestAnimationFrame(maybeLoadMore); });
  }

  /**
   * A card is a container rather than one big link, so the author and
   * publisher can be real links to their own listings. The title link is
   * stretched over the whole card in CSS, which keeps "click anywhere" while
   * leaving the inner links clickable, focusable and openable in a new tab —
   * none of which works with anchors nested inside an anchor.
   */
  function card(row, terms) {
    var a = document.createElement('article');
    a.className = 'card';

    a.appendChild(coverEl(row));

    var body = document.createElement('div');
    body.className = 'card-body';

    var title = document.createElement('h3');
    title.className = 'card-title';
    var titleLink = document.createElement('a');
    titleLink.className = 'card-link';
    titleLink.href = BookUrl.href(row);
    titleLink.innerHTML = highlight(displayTitle(row) || '無題', terms);
    title.appendChild(titleLink);

    // One control per card: the grid gets the small one at the end of the
    // title's first line, right under the cover, so nothing covers the cover;
    // the list gets the labelled one at the bottom of the row, beside the tags.
    if (state.view === 'list') {
      body.appendChild(title);
    } else {
      var head = document.createElement('div');
      head.className = 'card-head';
      head.appendChild(title);
      head.appendChild(ownButton(row.id, 'icon', row));
      body.appendChild(head);
    }

    var other = altTitle(row);
    if (other) {
      var alt = document.createElement('p');
      alt.className = 'card-alt';
      alt.innerHTML = highlight(other, terms);
      body.appendChild(alt);
    }

    if (state.view === 'list' && row.subtitle) {
      var sub = document.createElement('p');
      sub.className = 'card-sub';
      sub.innerHTML = highlight(row.subtitle, terms);
      body.appendChild(sub);
    }

    body.appendChild(metaLine(row, terms));

    // A line of its own, so that long names above can never push it out: it
    // may be all that tells two cards apart.
    if (row.format && state.view !== 'list') {
      var format = document.createElement('p');
      format.className = 'card-format';
      format.textContent = row.format;
      body.appendChild(format);
    }

    if (state.view === 'list') {
      var tags = document.createElement('div');
      tags.className = 'tagrow';
      if (row.format) tags.appendChild(tag(row.format));
      if (row.classification) {
        tags.appendChild(
          tagLink(
            row.classification,
            '#/?classification=' + encodeURIComponent(row.classification),
            '瀏覽類別：' + row.classification
          )
        );
      }
      if (row.isbn) tags.appendChild(tag('ISBN ' + row.isbn));
      if (typeof row.price === 'number') tags.appendChild(tag(money(row.price, row.currency)));
      else if (row.forSale === false) tags.appendChild(tag('非賣品'));

      var notes = document.createElement('div');
      notes.className = 'card-notes';
      notes.appendChild(tags);

      var foot = document.createElement('div');
      foot.className = 'card-foot';
      foot.appendChild(notes);
      foot.appendChild(ownButton(row.id, 'inline', row));
      body.appendChild(foot);
    }

    a.appendChild(body);
    return a;
  }

  /**
   * The own/not-own control.
   *
   * `mode` is 'icon' under a cover in the grid, 'inline' beside a row in the
   * list, and 'long' on a book page.
   */
  /* `ids`, on a book page, are all the records the page combines: the book is
     on the shelf if any of them is, and taking it off takes off those. */
  function ownButton(id, mode, row, ids) {
    var b = document.createElement('button');
    b.type = 'button';
    b.heldAs = function () { return (ids || [id]).filter(function (i) { return Shelf.has(i); }); };
    b.className = 'own own-' + mode + (b.heldAs().length ? ' owned' : '');
    b.dataset.id = id;
    paintOwn(b, mode);
    b.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();

      var held = b.heldAs();
      if (held.length) {
        held.forEach(Shelf.remove);
        if (!el.shelf.hidden) renderShelf();
        return;
      }

      if (!Shelf.canWrite()) return;
      // No price here: it is asked for only when a copy is put up for sale.
      if (!Shelf.add(id)) return;
      if (!el.shelf.hidden) renderShelf();
    });
    return b;
  }

  function paintOwn(b, mode) {
    var owned = b.classList.contains('owned');
    if (mode === 'icon') b.textContent = owned ? '✓' : '＋';
    else if (mode === 'long') b.textContent = owned ? '✓ 已在我的書架' : '＋ 加入我的書架';
    else if (owned) b.innerHTML = '<span class="own-tick">✓</span> 我有';
    else b.textContent = '＋ 我有';
    var label = owned ? '從我的書架移除' : '加入我的書架';
    b.setAttribute('aria-pressed', String(owned));
    b.setAttribute('aria-label', label);
    b.title = label;
  }

  /** Author and publisher as links to their own listings. */
  function metaLine(row, terms) {
    var meta = document.createElement('p');
    meta.className = 'card-meta';

    (row.authors || []).forEach(function (name, i) {
      if (i) meta.appendChild(document.createTextNode('、'));
      meta.appendChild(metaLink(name, searchHref(name), terms, '搜尋著者：' + name));
    });

    if ((row.authors || []).length) meta.appendChild(document.createElement('br'));

    if (row.publisher) {
      meta.appendChild(
        metaLink(row.publisher, publisherHref(row.publisher), terms, '瀏覽出版者：' + row.publisher)
      );
    }
    if (row.year) {
      if (row.publisher) meta.appendChild(document.createTextNode(' · '));
      meta.appendChild(document.createTextNode(String(row.year)));
    }
    return meta;
  }

  /** The publisher's page, or its books as a filter where it has none. */
  function publisherHref(name) {
    return (manifest && manifest.publisherPages && window.scopeHref && window.scopeHref('publisher', name)) ||
      '#/?publisher=' + encodeURIComponent(name);
  }

  /** Same link, built as HTML for the book page's tables and byline. */
  function metaLinkHtml(text, href, label) {
    return (
      '<a class="meta-link" href="' + escapeAttr(href) + '" title="' + escapeAttr(label) + '">' +
      escapeHtml(text) +
      '</a>'
    );
  }

  function authorHref(author) {
    // Search the name as it is displayed and indexed: the catalogue stores it
    // inverted ("Luk, Ming Man Liza") but the index holds the natural form, so
    // searching the raw value finds nothing.
    return searchHref(author.display || author.name);
  }

  function metaLink(text, href, terms, label) {
    var link = document.createElement('a');
    link.className = 'meta-link';
    link.href = href;
    link.innerHTML = highlight(text, terms);
    link.title = label;
    return link;
  }

  /** A tag that filters, for the list view's category chip. */
  function tagLink(text, href, label) {
    var a = document.createElement('a');
    a.className = 'tag tag-link';
    a.href = href;
    a.textContent = text;
    a.title = label;
    return a;
  }

  function tag(text) {
    var span = document.createElement('span');
    span.className = 'tag';
    span.textContent = text;
    return span;
  }

  function joinMeta(row) {
    return [escapeHtml(row.publisher || ''), row.year ? String(row.year) : '']
      .filter(Boolean)
      .join(' · ');
  }

  /* Google Books answers a missing cover with a placeholder bitmap rather than
     a 404 — either "image not available" (PNG, 128×170) or a grey striped book
     (JPEG, 128×184). Both are fixed images, so at zoom=1 they are identifiable
     by size; every lookup is probed there before being upgraded to a larger
     rendering. A genuine cover of exactly those dimensions is rare and simply
     falls back to a generated one. */
  var GB_PLACEHOLDERS = { '128x170': 1, '128x184': 1 };

  function coverEl(row, large) {
    var wrap = document.createElement('div');
    wrap.className = 'cover';
    wrap.appendChild(fallbackCover(row));

    var sources = coverSources(row, large);
    if (!sources.length) return wrap;

    var img = document.createElement('img');
    img.decoding = 'async';
    img.alt = '';
    img.referrerPolicy = 'no-referrer';

    var at = 0;
    var upgrading = false;

    function attempt() {
      if (at >= sources.length) {
        img.remove();
        return;
      }
      img.src = sources[at++];
    }

    function show() {
      img.classList.add('ready');
      var fb = wrap.querySelector('.cover-fallback');
      if (fb) fb.remove();
    }

    img.addEventListener('load', function () {
      if (upgrading) {
        show();
        return;
      }
      if (img.naturalWidth < 4 || GB_PLACEHOLDERS[img.naturalWidth + 'x' + img.naturalHeight]) {
        attempt();
        return;
      }
      show();
      // A real thumbnail means the book has a cover, so the detail view can
      // safely ask for the bigger rendering.
      if (large && row.isbn && img.src.indexOf('books.google.com') !== -1) {
        upgrading = true;
        img.src = googleCover(row.isbn, 2);
      }
    });
    img.addEventListener('error', function () {
      if (upgrading) return; // keep the thumbnail already on screen
      attempt();
    });

    wrap.appendChild(img);
    whenVisible(wrap, attempt);
    return wrap;
  }

  /* Deferred loading is done here rather than with loading="lazy": the native
     hint is unreliable for images that start out transparent or off-screen. */
  var coverQueue = null;
  var coverJobs = new WeakMap();

  function whenVisible(node, start) {
    if (!('IntersectionObserver' in window)) {
      start();
      return;
    }
    if (!coverQueue) {
      coverQueue = new IntersectionObserver(
        function (entries) {
          entries.forEach(function (entry) {
            if (!entry.isIntersecting) return;
            coverQueue.unobserve(entry.target);
            var job = coverJobs.get(entry.target);
            if (job) {
              coverJobs.delete(entry.target);
              job();
            }
          });
        },
        { rootMargin: '400px' }
      );
    }
    coverJobs.set(node, start);
    coverQueue.observe(node);
  }

  /* Covers are not in the source data; they are looked up by ISBN at render
     time, best source first, with a generated cover if nothing resolves. */
  /* 3ook's renditions are a width in the URL, so the detail view can ask for
     the bigger one without the build storing a second column: 300 is what the
     161px grid tile needs on a 2x screen, 600 is what the detail view wants.
     Falling back to the stored 300 keeps a working cover if the wider one is
     ever refused. */
  var THREEOOK_THUMB = /^https:\/\/static\.like\.co\/thumbnail\/\?url=[^\s]*[?&]width=300$/;

  /* The same for the English titles: M is about 180px wide, L up to 500. */
  var OPENLIBRARY_COVER = /^https:\/\/covers\.openlibrary\.org\/b\/id\/\d+-M\.jpg$/;

  function coverSources(row, large) {
    if (row.cover) {
      if (large && THREEOOK_THUMB.test(row.cover)) {
        return [row.cover.replace(/width=300$/, 'width=600'), row.cover];
      }
      if (large && OPENLIBRARY_COVER.test(row.cover)) {
        return [row.cover.replace(/-M\.jpg$/, '-L.jpg'), row.cover];
      }
      return [row.cover];
    }
    // When the build has already resolved covers, a record without one is
    // known not to have one. Probing again per visitor would mean two failed
    // requests for most of the catalogue, for nothing.
    if (manifest && manifest.coversResolvedAt) return [];
    if (!row.isbn) return [];
    return [
      googleCover(row.isbn, 1),
      'https://covers.openlibrary.org/b/isbn/' + row.isbn + (large ? '-L' : '-M') + '.jpg?default=false',
    ];
  }

  function googleCover(isbn, zoom) {
    return 'https://books.google.com/books/content?vid=ISBN' + isbn + '&printsec=frontcover&img=1&zoom=' + zoom;
  }

  /* A generated cover so every book still reads as a book. */
  function fallbackCover(row) {
    var div = document.createElement('div');
    div.className = 'cover-fallback';
    var hue = hash(row.id || row.title || '') % 360;
    div.style.background =
      'linear-gradient(150deg, hsl(' + hue + ' 42% 42%), hsl(' + ((hue + 38) % 360) + ' 38% 28%))';

    var t = document.createElement('div');
    t.className = 'ft';
    t.textContent = displayTitle(row) || '無題';
    var a = document.createElement('div');
    a.className = 'fa';
    a.textContent = (row.authors && row.authors[0]) || row.publisher || '';
    div.appendChild(t);
    div.appendChild(a);
    return div;
  }

  /* ---------------- render: facets ---------------- */

  function renderFacets(allCounts) {
    if (allCounts) renderFacets._counts = allCounts;
    var counts = renderFacets._counts || {};
    var open = {};
    el.facets.querySelectorAll('details').forEach(function (d) { open[d.dataset.key] = d.open; });
    var searches = {};
    el.facets.querySelectorAll('.facet-search').forEach(function (i) { searches[i.dataset.key] = i.value; });

    el.facets.innerHTML = '';
    var active = 0;

    FACETS.forEach(function (facet) {
      var options = counts[facet.key] || [];
      var selected = state.filters[facet.key] || new Set();
      active += selected.size;

      if (!options.length) return;

      var details = document.createElement('details');
      details.className = 'facet';
      details.dataset.key = facet.key;
      // `collapsed` wins over having a selection: 語言 is ticked for everyone
      // on arrival, and opening it for that is noise. Whatever the reader
      // opens or closes themselves is remembered in `open` and takes
      // precedence over both.
      details.open =
        open[facet.key] !== undefined
          ? open[facet.key]
          : facet.collapsed
            ? false
            : selected.size > 0 || !!facet.open;

      var summary = document.createElement('summary');
      summary.textContent = facet.label;
      if (selected.size) {
        var badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = String(selected.size);
        summary.appendChild(badge);
      }
      details.appendChild(summary);

      var body = document.createElement('div');
      body.className = 'facet-body';

      var limit = facet.limit || 999;
      var showing = limit; // 顯示更多 raises it

      // Which 200 are shown is still decided by how many books each has — a
      // list of the rarest publishers would be useless. The order they are
      // shown in is another question, and facet.sort answers it.
      //
      // This used to be applied only on the JSON path, so 出版年份 asked for
      // newest-first and got most-books-first: 2024, 2025, 2026, 2023.
      var order = facetOrder(facet);
      if (order) options = options.slice().sort(order);

      // Only the options on show go into the DOM. `options` is the counted
      // list, capped at FACET_LIMIT, which is plenty to browse — but searching
      // it reached 200 of 38,053 publishers, so 天窗出版社有限公司 and its 181
      // records could not be found. When this facet has a published full list,
      // a search uses that instead and falls back to the capped one until it
      // arrives.
      function paintOptions() {
        var query = String(searches[facet.key] || '').trim().toLowerCase();
        var pool = options;
        if (query) {
          var full = fullFacetList(facet.key, paintOptions);
          if (full) pool = full;
        }
        var matches = query
          ? pool.filter(function (entry) {
              return displayName(facet, entry.value).toLowerCase().indexOf(query) !== -1;
            })
          : options;
        var cap = query ? 60 : showing;

        body.innerHTML = '';
        matches.slice(0, cap).forEach(function (entry) {
          body.appendChild(option(facet, entry, selected.has(entry.value)));
        });

        if (!matches.length) {
          var none = document.createElement('p');
          none.className = 'facet-empty';
          none.textContent = '沒有符合的項目';
          body.appendChild(none);
        } else if (query && matches.length > cap) {
          var rest = document.createElement('p');
          rest.className = 'facet-empty';
          rest.textContent = '另有 ' + fmt(matches.length - cap) + ' 項，請縮窄關鍵字';
          body.appendChild(rest);
        } else if (!query && facet.search && showing >= options.length && options.length >= FACET_LIMIT) {
          // The end of the counted list, not of the publishers.
          var others = document.createElement('p');
          others.className = 'facet-empty';
          others.textContent = '其他' + facet.label + '可在上面輸入名稱搜尋';
          body.appendChild(others);
        }
        if (more) more.hidden = !!query || options.length <= showing;
      }

      var more = null;

      if (facet.search) {
        var input = document.createElement('input');
        input.className = 'facet-search';
        input.type = 'search';
        input.dataset.key = facet.key;
        input.placeholder = '篩選' + facet.label + '…';
        input.value = searches[facet.key] || '';

        // Only the option list is repainted, never this input. Rebuilding the
        // sidebar on each keystroke destroyed the element an IME was composing
        // into, so 倉頡 or pinyin committed the raw Latin keys instead of the
        // character.
        input.addEventListener('input', function (e) {
          searches[facet.key] = input.value;
          if (e.isComposing) return; // mid-character: wait for the IME
          paintOptions();
        });
        input.addEventListener('compositionend', function () {
          searches[facet.key] = input.value;
          paintOptions();
        });

        details.appendChild(input); // body is appended after this, keeping order
      }

      details.appendChild(body);

      if (options.length > limit) {
        more = document.createElement('button');
        more.className = 'linkish facet-more';
        more.type = 'button';
        more.textContent = '顯示更多';
        more.addEventListener('click', function () {
          var from = showing;
          showing += 60;
          paintOptions();
          // The list scrolls in its own box, so bring the first new one into
          // view: otherwise the button seems to do nothing.
          body.scrollTop = body.children[from].offsetTop - body.children[0].offsetTop;
        });
        details.appendChild(more);
      }

      paintOptions();

      el.facets.appendChild(details);
    });

    el.filtersCount.hidden = active === 0;
    el.filtersCount.textContent = String(active);
  }

  function option(facet, entry, checked) {
    var label = document.createElement('label');
    label.className = 'opt';

    var input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.addEventListener('change', function () {
      toggleFilter(facet.key, entry.value, input.checked);
    });

    var text = document.createElement('span');
    text.className = 'label';
    text.textContent = displayName(facet, entry.value);
    text.title = text.textContent;

    var n = document.createElement('span');
    n.className = 'n';
    // A search with more hits than FACET_SCAN_CAP counts its facets over the
    // first 600 of them, because counting all of them means fetching every
    // matching row. The number is then a sample, and saying so is cheaper and
    // more honest than either pretending or paying for the real figure.
    if (facetsAreSampled()) {
      n.textContent = '≈' + fmt(entry.count);
      n.title = '約數：此搜尋的篩選數字取自前 ' + fmt(facetScanCap()) + ' 筆結果';
    } else {
      n.textContent = fmt(entry.count);
    }

    label.appendChild(input);
    label.appendChild(text);
    label.appendChild(n);
    return label;
  }

  /**
   * Whether the facet numbers on screen are a sample rather than a count.
   *
   * True only for a text search that matched more than the scan cap: the facet
   * query materialises the first FACET_SCAN_CAP hits and counts those, so a
   * search for 香港 with 16,724 matches shows figures drawn from 600 of them.
   * Browsing is never sampled — those counts are precomputed over everything.
   */
  function facetsAreSampled() {
    // On the API backend any narrowed facet is counted over the first
    // facetScan matches, filters included — not only text searches. The old
    // test asked about state.q because on the file backend browsing really is
    // precomputed over everything, and on that backend it still is.
    if (source === ApiSource && ApiSource._scan) {
      return totalResults > ApiSource._scan && (!!matchExpression(state.q) || hasFilters());
    }
    return !!(state.q && matchExpression(state.q) && totalResults > FACET_SCAN_CAP);
  }

  /** Any facet filter active at all. */
  function hasFilters() {
    return Object.keys(state.filters).some(function (key) {
      var set = state.filters[key];
      return !!(set && set.size);
    });
  }

  /** The cap the backend in use actually counted facets over. */
  function facetScanCap() {
    return (source === ApiSource && ApiSource._scan) || FACET_SCAN_CAP;
  }

  /** The comparator a facet asked for, or null to leave it by count. */
  function facetOrder(facet) {
    if (facet.sort === 'stroke') return byStroke;
    if (facet.sort === 'key-desc') {
      return function (a, b) {
        var x = String(a.value);
        var y = String(b.value);
        return x === y ? 0 : x < y ? 1 : -1;
      };
    }
    return null;
  }

  /**
   * 部首筆畫 order, by comparing code points.
   *
   * True 筆畫 ordering needs a stroke count per character, which lives in
   * Unicode's Unihan database (kTotalStrokes) and is an 8 MB download this
   * project does not otherwise need. What code points give instead is very
   * close and free: the CJK Unified Ideographs block, U+4E00–U+9FA5, is
   * arranged by Kangxi radical and then by residual stroke count, so sorting
   * on them is the ordering a Chinese dictionary uses.
   *
   *   一 丁 七 三 上 下   radical 1
   *   人 今 代 以         radical 9
   *   天 太               radical 37
   *
   * Latin names sort before Chinese ones, since ASCII is below U+4E00.
   *
   * Comparing the strings directly rather than with localeCompare, because
   * localeCompare under zh-Hant may order by pinyin, by stroke, or by
   * whatever the platform decided, and differing between a reader's browsers
   * is worse than one predictable order.
   */
  var CJK_FIRST = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

  function byStroke(a, b) {
    var x = String(a.value);
    var y = String(b.value);
    // Chinese before Latin, as the catalogue's own title ordering does with
    // zh_first. Code points alone put every ASCII name first, and with eight
    // options on show that meant a reader saw Bo Yi, Cosmos and Crown and not
    // one Chinese publisher.
    var cx = CJK_FIRST.test(x) ? 0 : 1;
    var cy = CJK_FIRST.test(y) ? 0 : 1;
    if (cx !== cy) return cx - cy;
    if (x === y) return 0;
    return x < y ? -1 : 1;
  }

  function toggleFilter(key, value, on) {
    var set = state.filters[key] || new Set();
    if (on) set.add(value);
    else set.delete(value);
    if (set.size) state.filters[key] = set;
    else delete state.filters[key];
    state.page = 1;
    pushRoute();
    render();
  }

  /* Counts reflect the other facets' selections, so options stay meaningful. */
  function countFacet(facet) {
    var others = {};
    Object.keys(state.filters).forEach(function (key) {
      if (key !== facet.key) others[key] = state.filters[key];
    });

    var terms = searchTerms(state.q);
    var counts = new Map();

    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (!matches(row, others)) continue;
      if (terms.length) {
        var hay = row._hay;
        var ok = true;
        for (var t = 0; t < terms.length; t++) {
          if (hay.indexOf(terms[t]) === -1) { ok = false; break; }
        }
        if (!ok) continue;
      }
      var value = facet.get(row);
      if (!value) continue;
      counts.set(value, (counts.get(value) || 0) + 1);
    }

    var list = [];
    counts.forEach(function (count, value) { list.push({ value: value, count: count }); });

    if (facet.sort === 'key-desc') list.sort(function (a, b) { return b.value.localeCompare(a.value); });
    else list.sort(function (a, b) { return b.count - a.count || String(a.value).localeCompare(String(b.value)); });

    return list;
  }

  /**
   * The complete value list for a facet with a search box, fetched once.
   *
   * Returns null while it is loading — the caller shows the capped list in the
   * meantime and is called back when the real one lands, so typing is never
   * blocked on a megabyte of publishers.
   */
  var facetLists = {};

  function fullFacetList(key, onReady) {
    if (!manifest.facetLists || !manifest.facetLists.counts[key]) return null;
    if (facetLists[key] && facetLists[key].ready) return facetLists[key].values;
    if (facetLists[key]) return null; // already in flight

    facetLists[key] = { ready: false, values: null };
    fetch(DATA + manifest.facetLists.dir + key + '.json')
      .then(function (res) {
        if (!res.ok) throw new Error(key + ' list: ' + res.status);
        return res.json();
      })
      .then(function (pairs) {
        facetLists[key] = {
          ready: true,
          values: pairs.map(function (p) { return { value: p[0], count: p[1] }; }),
        };
        if (onReady) onReady();
      })
      .catch(function () {
        // Leave it un-ready rather than marked failed: the capped list still
        // works, and a later keystroke can retry.
        delete facetLists[key];
      });
    return null;
  }

  function renderChips() {
    el.chips.innerHTML = '';
    var any = false;

    FACETS.forEach(function (facet) {
      var set = state.filters[facet.key];
      if (!set) return;
      set.forEach(function (value) {
        any = true;
        var chip = document.createElement('span');
        chip.className = 'chip';
        chip.appendChild(document.createTextNode(facet.label + ': ' + displayName(facet, value)));
        var close = document.createElement('button');
        close.type = 'button';
        close.setAttribute('aria-label', 'Remove filter');
        close.textContent = '×';
        close.addEventListener('click', function () { toggleFilter(facet.key, value, false); });
        chip.appendChild(close);
        el.chips.appendChild(chip);
      });
    });

    scopePageLink();
    el.chips.hidden = !any && !el.chips.firstChild;
  }

  /* A way out of the app to the scope's own page.
   *
   * Clicking a publisher inside the app filters in place, which is the right
   * behaviour: it is instant and it keeps the search you were in the middle
   * of. But that leaves the reader on #/?publisher=Crown, a URL a search
   * engine does not treat as a page and which says nothing to anyone it is
   * sent to. /publisher/Crown/ is the stable address for the same thing.
   *
   * Only when the view *is* that scope — one facet, one value, no query —
   * because otherwise the page would show something other than what is on
   * screen. And only where there is a page: tools/build-pages.js skips
   * scopes under five books, so the link is probed before it is offered
   * rather than sending a reader to a 404. */
  var scopeProbe = {};

  function scopePageLink() {
    if (!window.scopeHref) return;
    var keys = Object.keys(state.filters).filter(function (k) {
      return state.filters[k] && state.filters[k].size;
    });
    if (state.q || keys.length !== 1) return;

    var facet = keys[0];
    var values = [...state.filters[facet]];
    if (values.length !== 1) return;

    var href = window.scopeHref(facet, values[0]);
    if (!href || scopeProbe[href] === false) return;

    var a = document.createElement('a');
    a.className = 'chip-link';
    a.href = href;
    var spec = null;
    FACETS.forEach(function (f) { if (f.key === facet) spec = f; });
    a.textContent = '此' + (spec ? spec.label : '') + '的資料頁 →';
    el.chips.appendChild(a);

    if (scopeProbe[href] === true) return;
    // HEAD rather than a guess: a generated page either exists or it does
    // not, and the answer is cached so one reader pays at most once per
    // scope. A failed probe removes the link rather than leaving a 404.
    fetch(href, { method: 'HEAD' }).then(function (res) {
      scopeProbe[href] = res.ok;
      if (!res.ok && a.parentNode) a.remove();
    }).catch(function () {
      scopeProbe[href] = false;
      if (a.parentNode) a.remove();
    });
  }

  /* ---------------- render: detail ---------------- */

  function renderDetail(key) {
    var token = ++renderToken;

    // Nothing to wait for when the server wrote the book into the page, so
    // its text stays up instead of flashing to a skeleton.
    if (!embeddedBook(key) || !el.detail.firstChild) {
      el.detail.innerHTML = '<div class="detail"><a class="backlink" href="' + backHref() + '">← 返回搜尋結果</a>' +
        '<div class="detail-head"><div class="cover skeleton"></div><div><div class="skeleton" style="height:30px;width:70%"></div>' +
        '<div class="skeleton" style="height:16px;width:40%;margin-top:12px"></div></div></div></div>';
    }

    ensureSource().then(function () { return source.book(key); }).then(function (found) {
      if (token !== renderToken) return;
      if (!found) {
        el.detail.innerHTML =
          '<div class="detail"><a class="backlink" href="#/">← 返回全部書刊</a>' +
          '<h1>找不到此書刊</h1><p>目錄中沒有這個編號 <code>' +
          escapeHtml(key) +
          '</code>。</p></div>';
        return;
      }
      var book = found.book;
      var ids = found.same.map(function (r) { return r.id; });
      // Arrived by a record's id or an old link: show the address to share.
      if (location.pathname !== BookUrl.at(found.path)) {
        history.replaceState(null, '', BookUrl.at(found.path));
        routed = location.href;
      }
      setCanonical(BookUrl.at(found.path));

      el.detail.innerHTML = detailHtml(book, book);
      var host = el.detail.querySelector('.detail-cover');
      if (host) host.replaceWith(bigCover(book, book));
      fillShare(el.detail.querySelector('.book-share'), location.origin + BookUrl.at(found.path),
        '《' + (displayTitle(book) || '無題') + '》— 義守書店');
      var ownHost = el.detail.querySelector('#detail-own');
      if (ownHost) {
        ownHost.replaceWith(
          ownButton(book.id, 'long', {
            id: book.id,
            title: book.title,
            parallelTitle: book.parallelTitle,
            price: book.price && typeof book.price.amount === 'number' ? book.price.amount : null,
            currency: book.price ? book.price.currency : 'HKD',
          }, ids)
        );
      }
      document.title = (displayTitle(book) || '書刊') + ' — 義守書店';
      render3ook(book, token);
      renderSiblings(found);
      if (window.Market) Market.decorateDetail(book, el.detail, ids);
    }).catch(function (err) {
      if (token !== renderToken) return;
      console.error(err);
      el.detail.innerHTML =
        '<div class="detail"><a class="backlink" href="#/">← 返回全部書刊</a>' +
        '<h1>暫時未能載入此書刊</h1><p>請稍後重新載入。</p></div>';
    });
  }

  /** null on any view that is not a book: those are all '/' to a crawler. */
  function setCanonical(path) {
    var tag = document.querySelector('link[rel="canonical"]');
    if (!path) { if (tag) tag.remove(); return; }
    if (!tag) {
      tag = document.createElement('link');
      tag.rel = 'canonical';
      document.head.appendChild(tag);
    }
    tag.href = 'https://justbooks.store' + path;
  }

  /**
   * Whether this book can be bought as an ebook on 3ook.com.
   *
   * The whole map is one static file, because it is small enough to be: of
   * 3ook's ~1,900 titles about two thirds carry an ISBN and about three
   * quarters of those are in this catalogue, so the answer for every book in
   * the catalogue fits in tens of kilobytes. Shipping it means a book page
   * asks 3ook nothing — no CORS arrangement to maintain, nothing to be slow
   * or down, and no record of what anyone reads here leaving this site.
   *
   * Loaded on the first book page rather than with the manifest, so a visitor
   * who only browses never fetches it at all. A failure is silent: the link
   * does not appear, which is the correct answer when we cannot tell.
   *
   * The edition is deliberately named 電子版 in the label. These records come
   * from print bibliographies, and a shared ISBN means an edition exists on
   * 3ook — not that it is the same object in the hand.
   *
   * The price comes from 3ook's own API, because a price cannot be shipped in
   * a build artefact and stay true. The map still decides whether to ask at
   * all: the ~944 books known to be listed cause one request, and the other
   * 445,000 book pages cause none. The link is drawn first and the price
   * added when it arrives, so a slow or missing answer costs a reader
   * nothing — they get the link without a figure, which is exactly what the
   * static file alone could offer.
   */
  var THREEOOK_API = 'https://api.like.co/likernft/book/store/search?isbn=';
  var threeookPromise = null;

  function threeookMap() {
    if (!threeookPromise) {
      threeookPromise = fetch(DATA + '3ook-links.json')
        .then(function (res) { return res.ok ? res.json() : null; })
        .catch(function () { return null; });
    }
    return threeookPromise;
  }

  function render3ook(book, token) {
    var host = el.detail.querySelector('#detail-3ook');
    if (!host) return;

    // .linkrow is a flex row with an 8px gap, so an empty placeholder is not
    // invisible — it is 8px of space between the buttons either side of it,
    // on the 99.8% of books that are not on 3ook. It goes away rather than
    // staying behind "just in case".
    var drop = function () {
      var h = el.detail.querySelector('#detail-3ook');
      if (h && h.parentNode) h.parentNode.removeChild(h);
    };

    if (!book.isbn) return drop();

    threeookMap()
      .then(function (map) {
        if (token !== renderToken) return;
        var addr = map && map.books ? map.books[book.isbn] : null;
        var host2 = el.detail.querySelector('#detail-3ook');
        if (!host2) return;
        if (!addr) return drop();
        var a = document.createElement('a');
        a.className = 'btn';
        a.href = (map.base || 'https://3ook.com/store/') + addr;
        a.target = '_blank';
        a.rel = 'noreferrer';
        a.textContent = '3ook.com 電子版 ↗';
        a.title = '在 3ook.com 購買此書的電子版';
        host2.replaceWith(a);
        threeookPrice(book.isbn, token, a);
      })
      .catch(drop);
  }

  /** Fills the live price into a link already on the page, or leaves it be. */
  function threeookPrice(isbn, token, a) {
    fetch(THREEOOK_API + encodeURIComponent(isbn))
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (d) {
        if (token !== renderToken || !a.parentNode) return;
        var b = d && d.list && d.list[0];
        if (!b) return;
        if (b.isSoldOut) {
          a.textContent = '3ook.com 電子版（已售罄） ↗';
          return;
        }
        // priceInDecimalByCurrency is in cents: hkd 7000 is HK$70. `price` is
        // the USD figure, which is not what this site quotes anywhere else.
        var p = (b.prices && b.prices[0]) || {};
        var cents = p.priceInDecimalByCurrency && p.priceInDecimalByCurrency.hkd;
        if (typeof cents !== 'number') return;
        a.textContent = '3ook.com 電子版 ' + money(cents / 100, 'HKD') + ' ↗';
      })
      .catch(function () {});
  }

  /**
   * What else is known under this book's ISBN, in two lists.
   *
   * The records combined into this page, where they are not all alike: one
   * book is often catalogued more than once, under titles that do not quite
   * match, and a reader may know it by another of them. They have no address
   * of their own.
   *
   * And the other books with the same ISBN, which do: every volume of
   * Halsbury's Laws of Hong Kong carries the set's one number. Which is
   * which is decided in site/book-url.js.
   */
  function renderSiblings(found) {
    var host = el.detail.querySelector('#detail-siblings');
    if (!host) return;
    var out = [];

    function metaOf(row) {
      return [row.publisher, row.year ? String(row.year) : ''].filter(Boolean).join(' · ');
    }

    function list(rows, linked) {
      out.push('<ul class="siblings">');
      rows.slice(0, 50).forEach(function (row) {
        var title = escapeHtml(displayTitle(row) || '無題');
        out.push(
          '<li>' + (linked ? '<a href="' + escapeAttr(BookUrl.href(row)) + '">' + title + '</a>' : title) +
            (row.subtitle ? ' <span class="siblings-sub">' + escapeHtml(row.subtitle) + '</span>' : '') +
            '<span class="siblings-meta">' + escapeHtml(metaOf(row)) + '</span></li>'
        );
      });
      out.push('</ul>');
      if (rows.length > 50) out.push('<p class="section-note">共 ' + fmt(rows.length) + ' 筆，以上為其中 50 筆。</p>');
    }

    if (found.siblings.length) {
      out.push('<h2 class="section-title">相同 ISBN 的其他書刊</h2>');
      out.push('<p class="section-note">套書各冊往往共用一個 ISBN，每冊各有一頁。</p>');
      list(found.siblings, true);
    }
    // Records that would read the same line for line are listed once.
    var seen = {};
    var forms = found.same.filter(function (row) {
      var line = [displayTitle(row), row.subtitle || '', metaOf(row)].join('\n');
      if (seen[line]) return false;
      return (seen[line] = true);
    });
    if (forms.length > 1) {
      out.push('<h2 class="section-title">其他著錄方式</h2>');
      out.push('<p class="section-note">同一本書的紀錄，書名或出版資料的寫法或有不同。本頁以第一筆為主，並以其他紀錄補充欠缺的資料。</p>');
      list(forms, false);
    }
    host.innerHTML = out.join('');
  }

  function fetchFull(row) {
    var ds = datasetById(row._ds);
    var file = ds && ds.files && ds.files.full ? ds.files.full[row._shard] : null;
    if (!file) return Promise.resolve(row);

    if (!fullShards.has(file)) {
      fullShards.set(
        file,
        fetch(DATA + file)
          .then(function (res) { return res.json(); })
          .catch(function () { return null; })
      );
    }
    return fullShards.get(file).then(function (list) {
      if (!list) return row;
      var book = list[row._off];
      return book && book.id === row.id ? book : list.find(function (b) { return b.id === row.id; }) || row;
    });
  }

  function detailHtml(book, row) {
    var authors = (book.authors || []).map(function (a) {
      var name = a.display || a.name;
      return metaLinkHtml(name, authorHref(a), '搜尋著者：' + name);
    });

    var out = [];
    out.push('<div class="detail">');
    out.push('<a class="backlink" href="' + backHref() + '">← 返回搜尋結果</a>');
    out.push('<div class="detail-head"><div class="detail-cover"></div><div>');
    out.push('<h1>' + escapeHtml(displayTitle(book) || '無題') + '</h1>');
    var otherTitle = altTitle(book);
    if (otherTitle) out.push('<p class="sub">' + escapeHtml(otherTitle) + '</p>');
    if (book.subtitle) out.push('<p class="sub">' + escapeHtml(book.subtitle) + '</p>');
    // As on the cards: the author, and the publisher right under.
    var by = [
      authors.join(' · '),
      book.publisher
        ? metaLinkHtml(book.publisher, publisherHref(book.publisher), '瀏覽出版者：' + book.publisher)
        : '',
    ].filter(Boolean);
    if (book.format) by.push(escapeHtml(book.format));
    if (by.length) out.push('<p class="byline">' + by.join('<br>') + '</p>');
    out.push('<div class="shelf-share book-share" role="group" aria-label="分享這本書"></div>');

    if (book.description && book.description.text) {
      out.push(
        '<p class="lede">' +
          escapeHtml(book.description.text) +
          (book.description.source === 'derived'
            ? '<span class="derived" title="由目錄各欄位組成——原始紀錄沒有內容簡介">推算</span>'
            : '') +
          '</p>'
      );
    }

    out.push('<div class="linkrow"><span id="detail-own"></span>');
    out.push('<span id="detail-3ook"></span>');
    if (book.isbn) {
      out.push(link('https://openlibrary.org/isbn/' + book.isbn, 'Open Library'));
      out.push(link('https://www.google.com/search?q=' + encodeURIComponent('ISBN ' + book.isbn), '網上搜尋'));
    }
    out.push(catalogueLink(book));
    out.push('</div>');
    out.push('</div></div>');

    /* --- bibliographic --- */
    out.push('<h2 class="section-title">書目紀錄</h2>');
    out.push('<table class="meta-table"><tbody>');
    row2(out, '書刊名', book.title);
    row2(out, '副題', book.subtitle);
    row2(out, '並列書名', book.parallelTitle);
    row2(out, '完整書名著錄', book.titleFull);
    row2(out, '責任者說明', book.statementOfResponsibility);
    row2(
      out,
      '著者',
      (book.authors || [])
        .map(function (a) {
          var name = a.display || a.name;
          return metaLinkHtml(name, authorHref(a), '搜尋著者：' + name);
        })
        .join(' · '),
      true
    );
    row2(out, '版次', book.edition);
    row2(
      out,
      '叢書',
      book.series && book.series.title
        ? // No series facet exists, so this searches rather than filters.
          metaLinkHtml(book.series.title, searchHref(book.series.title), '搜尋叢書：' + book.series.title) +
          (book.series.number ? ' ; ' + escapeHtml(book.series.number) : '')
        : '',
      true
    );
    row2(out, '出版刊期', book.frequency);
    out.push('</tbody></table>');

    /* --- publication --- */
    out.push('<h2 class="section-title">出版資料</h2>');
    out.push('<table class="meta-table"><tbody>');
    row2(
      out,
      '出版者',
      book.publisher
        ? metaLinkHtml(book.publisher, publisherHref(book.publisher), '瀏覽出版者：' + book.publisher)
        : '',
      true
    );
    row2(out, '出版地', book.place);
    row2(out, '出版年份', book.dateRaw || (book.year ? String(book.year) : ''));
    if (book.copyright) {
      row2(
        out,
        '版權',
        escapeHtml(book.copyright.statement) +
          (book.copyright.source === 'derived'
            ? '<span class="derived" title="出版者及出版年份；原始紀錄沒有版權欄位">derived</span>'
            : ''),
        true
      );
    }
    row2(out, '目錄語言', languageName(book.language));
    out.push('</tbody></table>');

    /* --- identifiers --- */
    out.push('<h2 class="section-title">識別號及形態</h2>');
    out.push('<table class="meta-table"><tbody>');
    row2(out, '格式', book.format);
    if (book.isbns && book.isbns.length) {
      var isbnHtml = book.isbns
        .map(function (entry) {
          return (
            '<code>' + escapeHtml(entry.value) + '</code>' +
            (entry.qualifier ? ' <span class="tag">' + escapeHtml(entry.qualifier) + '</span>' : '')
          );
        })
        .join('<br>');
      row2(out, '國際標準書號', isbnHtml, true);
      if (book.isbns[0] && book.isbns[0].isbn13) row2(out, 'ISBN-13（標準化）', '<code>' + book.isbns[0].isbn13 + '</code>', true);
    }
    row2(out, '國際標準期刊號', book.issn ? '<code>' + escapeHtml(book.issn) + '</code>' : '', true);
    row2(out, '著錄', book.physical ? book.physical.raw : '');
    row2(out, '頁數', book.physical && book.physical.pages ? book.physical.pages + ' 頁' : '');
    row2(out, '尺寸', book.physical ? book.physical.dimensions : '');
    row2(
      out,
      '類別',
      book.classification
        ? metaLinkHtml(
            book.classification,
            '#/?classification=' + encodeURIComponent(book.classification),
            '瀏覽類別：' + book.classification
          )
        : '',
      true
    );
    row2(out, '附註', book.notes);
    row2(out, '參考編號', book.ref);
    if (book.price) {
      var price =
        typeof book.price.amount === 'number'
          ? money(book.price.amount, book.price.currency)
          : escapeHtml(book.price.raw || '');
      row2(out, '定價', price + (book.price.availability ? ' <span class="tag">' + escapeHtml(book.price.availability) + '</span>' : ''), true);
    }
    if (book.extra) {
      Object.keys(book.extra).forEach(function (key) { row2(out, titleCase(key), book.extra[key]); });
    }
    out.push('</tbody></table>');

    /* --- other records of the same book, filled in by renderSiblings() --- */
    out.push('<div id="detail-siblings"></div>');
    out.push('</div>');

    return out.join('');
  }

  function bigCover(book) {
    return coverEl(
      {
        id: book.id,
        title: book.title,
        authors: (book.authors || []).map(function (a) { return a.display || a.name; }),
        publisher: book.publisher,
        isbn: book.isbn,
        cover: book.cover ? book.cover.url : '',
      },
      true
    );
  }

  function row2(out, label, value, isHtml) {
    if (value === undefined || value === null || value === '') return;
    out.push('<tr><th>' + escapeHtml(label) + '</th><td>' + (isHtml ? value : escapeHtml(String(value))) + '</td></tr>');
  }

  /* ---------------- render: books from a photograph ---------------- */

  /**
   * Where the recogniser comes from.
   *
   * Overridable by `ocr` in the manifest, and `null` there turns the offer
   * off entirely — the point being that this is a deploy decision rather
   * than something the page insists on. The reader is never charged for it
   * unless they press the button.
   *
   * The choices are not arbitrary and are worth keeping written down,
   * because the obvious ones cost 32 MB:
   *
   *   chi_tra_vert, not chi_tra. The vertical model is what a spine is, and
   *   on the mirror tesseract.js points at, chi_tra is the "best" variant at
   *   27 MB against 1.65 MB for chi_tra_vert. eng is a further 10.9 MB and
   *   buys little: a Latin spine is usually readable enough to type.
   *
   *   the LSTM-only core, not the full one. Every model here is LSTM, so the
   *   legacy engine in the full core is 800 KB of nothing.
   *
   * Which leaves ~5.8 MB, and `bytes` exists so the button can say so
   * instead of going quiet for twenty seconds on mobile data.
   */
  var OCR_DEFAULT = {
    script: 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js',
    workerPath: 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js',
    corePath: 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-simd-lstm.wasm.js',
    langPath: 'https://tessdata.projectnaptha.com/4.0.0',
    languages: 'chi_tra_vert',
    bytes: 5800000,
  };

  function ocrConfig() {
    if (manifest && Object.prototype.hasOwnProperty.call(manifest, 'ocr')) return manifest.ocr;
    return OCR_DEFAULT;
  }

  var scan = {
    view: 'intro', // intro | busy | books | which | lost | strips
    job: 0,        // counts photos, so a late answer to an old one is ignored
    photo: null,   // the photo as read; `prepared` is the smaller copy cut into strips
    thumb: '',
    books: [],     // for a shelf: { read, rows, pick, sure, on, state }
    read: null,    // for one book: what was read off it
    rows: [],      // and the books it may be
    outside: [],   // or, when the catalogue has none, what Open Library has
    given: null,   // the one of those the form is filled in from
    prepared: null,
    strips: [],
    current: -1,
    sensitivity: 1,
    busy: '',
    note: '',
    signIn: false, // the AI could go on from here, for a member
    lookupToken: 0,
  };

  function renderScan() {
    document.title = '拍照找書 — 義守書店';
    if (window.ShelfScan) window.ShelfScan.Ocr.configure(ocrConfig());

    el.scan.innerHTML =
      scan.view === 'strips' ? scanWorkHtml()
      : scan.view === 'intro' ? scanIntroHtml()
      : '<div class="scan">' + scanResultHtml() + '</div>';

    if (scan.view === 'strips') {
      bindScanBar();
      renderFilm();
      renderStrip();
    } else if (scan.view === 'books') {
      renderFound();
    } else if (scan.view === 'which' || scan.view === 'lost') {
      bindWhich();
    }
    var byHand = document.getElementById('scan-by-hand');
    if (byHand) byHand.addEventListener('click', cutByHand);
  }

  /* A phone offers its camera and its album apart: an input with `capture`
     opens the camera at once and cannot reach the album. A computer has no
     use for the first, and styles.css hides it there. */
  function photoButtons(take, choose) {
    return '<div class="scan-go">' +
      '<button class="btn primary scan-camera" type="button" data-photo="camera">' + take + '</button>' +
      '<button class="btn scan-album" type="button" data-photo="album">' + choose + '</button>' +
      '</div>';
  }

  /* Said wherever a photo may be waiting on the AI, since tapping the camera
     icon goes straight to the camera with no page in between. */
  var PHOTO_PRIVACY = '條碼在你的裝置上讀取。讀不到條碼時，照片會送到義守書店的伺服器，由 AI 辨認文字，不會保存。';

  /** Only for those who come by the address: links to it open the camera. */
  function scanIntroHtml() {
    return (
      '<div class="scan">' +
      '<h1 class="scan-h">拍照找書</h1>' +
      '<p class="scan-lead">書脊、封面、封底都可以，會自動分辨。一本書會直接打開它的頁面，一排書可以一次過加入我的書架。</p>' +
      photoButtons('拍照', '選擇照片') +
      '<ul class="scan-how">' +
      '<li>封底的條碼（ISBN）最快最準。</li>' +
      '<li>拍書脊時正面對着書架，一次拍一排，字要看得清楚。</li>' +
      '<li>' + PHOTO_PRIVACY + '</li>' +
      '</ul>' +
      '</div>'
    );
  }

  /** Everything after a photo except the strips: waiting, a shelf, one book. */
  function scanResultHtml() {
    var picture = scan.thumb ? '<img class="scan-photo" src="' + scan.thumb + '" alt="你拍的照片">' : '';
    if (scan.view === 'busy') {
      return picture + '<p class="scan-busy" role="status">' + escapeHtml(scan.busy) + '</p>' +
        '<p class="scan-tip">' + PHOTO_PRIVACY + '</p>';
    }
    picture = photoButtons('再拍一張', '選擇照片') + picture;
    if (scan.view === 'books') {
      return picture + '<div id="scan-found"></div>';
    }
    var read = scan.read || {};
    var said = [read.title && '《' + read.title + '》', read.author, read.isbn && 'ISBN ' + read.isbn].filter(Boolean).join(' ');
    var canAdd = !!said && Shelf.remote();
    return picture + '<div class="scan-which">' +
      '<h1 class="scan-h">' + (scan.view === 'which' ? '是哪一本？' : scan.note ? '未能辨認' : '目錄還沒有這本書') + '</h1>' +
      (scan.note ? '<p class="scan-lead">' + escapeHtml(scan.note) + '</p>' : '') +
      (scan.signIn ? '<p><a class="btn primary" id="scan-signin" href="#/signin">登入</a></p>' : '') +
      // The form for a new book shows it all again.
      (said && !(scan.view === 'lost' && canAdd && Shelf.signedIn())
        ? '<p class="scan-lead">照片讀到：' + escapeHtml(said) + '</p>' : '') +
      (scan.view === 'lost' && canAdd ? newBookHtml(read) : '') +
      '<div id="scan-options">' + optionsHtml(scan.rows) + '</div>' +
      (scan.view === 'which' && canAdd
        ? '<p><a class="btn" id="scan-none" href="' + escapeAttr(addHref(read)) + '">都不是，加入這本新書</a></p>' : '') +
      '<label class="scan-field" for="scan-title">' +
      (scan.view === 'which' ? '或者輸入書名或 ISBN 再找' : canAdd ? '照片讀錯了？輸入書名或 ISBN 再找' : '輸入書名或 ISBN') +
      '<input id="scan-title" type="search" autocomplete="off" spellcheck="false"></label>' +
      (scan.photo ? '<button class="linkish" id="scan-by-hand" type="button">拍的是一排書？逐條書脊對照</button>' : '') +
      '</div>';
  }

  function optionsHtml(rows) {
    if (!rows.length) return '';
    return '<ul class="scan-cands">' + rows.map(function (row) {
      return '<li><a class="scan-cand" href="' + escapeAttr(BookUrl.href(row)) + '">' + candidateHtml(row) + '</a></li>';
    }).join('') + '</ul>';
  }

  function candidateHtml(row) {
    return '<span class="scan-cand-title">' + escapeHtml(displayTitle(row)) +
      (row.subtitle ? ' <small>' + escapeHtml(row.subtitle) + '</small>' : '') + '</span>' +
      '<span class="scan-cand-meta">' + escapeHtml(aboutRow(row)) + '</span>';
  }

  function aboutRow(row) {
    return [(row.authors || []).join('、'), row.publisher, row.year, row.isbn].filter(Boolean).join(' · ');
  }

  /** The offer to add a book the catalogue lacks: bindWhich puts the form in. */
  function newBookHtml(read) {
    return Shelf.signedIn()
      ? (scan.outside.length > 1 || (scan.outside.length && !scan.given)
        ? '<p class="scan-lead">Open Library 有以下版本。選出你手上的一本，下面的資料會自動填好。</p>' +
          '<ul class="scan-cands" id="scan-outside">' + scan.outside.map(function (book, i) {
            return '<li><button type="button" class="scan-cand" data-outside="' + i + '" aria-pressed="' + (book === scan.given) + '">' +
              outsideHtml(book) + '</button></li>';
          }).join('') + '</ul>'
        : '') +
        (scan.given ? '' : '<p class="scan-lead" id="scan-check">核對以下資料，就可以把它加入目錄。</p>') + '<div id="scan-new"></div>'
      : '<p><a class="btn primary" href="' + escapeAttr(addHref(read)) + '">登入並加入這本書</a></p>';
  }

  /** What a photo said, under the names of the fields in Market.addForm. */
  function givenBy(read) {
    return { title: read.title, subtitle: read.subtitle, authors: read.author, publisher: read.publisher, isbn: read.isbn };
  }

  function outsideHtml(book) {
    return '<span class="scan-cand-title">' + escapeHtml(book.title) +
      (book.subtitle ? ' <small>' + escapeHtml(book.subtitle) + '</small>' : '') + '</span>' +
      '<span class="scan-cand-meta">' +
      escapeHtml([book.authors, book.publisher, book.year, book.isbn].filter(Boolean).join(' · ')) + '</span>';
  }

  /** 新增一本書, with what the photo said filled in. */
  function addHref(read) {
    var given = givenBy(read);
    var params = new URLSearchParams();
    Object.keys(given).forEach(function (key) { if (given[key]) params.set(key, given[key]); });
    return '#/add?' + params.toString();
  }

  function bindWhich() {
    var signIn = document.getElementById('scan-signin');
    if (signIn) signIn.addEventListener('click', function () {
      try { sessionStorage.setItem('market.after', '#/scan'); } catch (e) { /* private mode */ }
    });
    var fresh = document.getElementById('scan-new');
    if (fresh) Market.addForm(fresh, scan.given || givenBy(scan.read), openFound);
    var outside = document.getElementById('scan-outside');
    if (outside) outside.addEventListener('click', function (e) {
      var at = e.target.closest('[data-outside]');
      if (!at) return;
      scan.given = scan.outside[Number(at.getAttribute('data-outside'))];
      outside.querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', String(b === at)); });
      var check = document.getElementById('scan-check');
      if (check) check.remove(); // the form says so itself now
      Market.addForm(fresh, scan.given, openFound);
    });
    var none = document.getElementById('scan-none');
    if (none && Shelf.signedIn()) none.addEventListener('click', function (e) {
      e.preventDefault();
      var job = scan.job;
      scan.view = 'busy';
      scan.busy = '正在查找這本書的資料…';
      redrawScan();
      lookOutside(scan.read).then(function (books) {
        if (job === scan.job) showNew(scan.read, books);
      });
    });
    var box = document.getElementById('scan-title');
    var token = 0;
    var timer = null;
    box.addEventListener('input', function () {
      clearTimeout(timer);
      timer = setTimeout(function () {
        var mine = ++token;
        var isbn = window.Ean13.isbnFrom(box.value);
        findTyped(box.value).then(function (rows) {
          // An English book typed by its number is as good as its barcode.
          return rows.length || !isbn ? rows : lookOutside({ isbn: isbn }).then(function (books) {
            if (mine !== token || !books.length || !document.body.contains(box)) return rows;
            scan.note = '';
            showNew({ title: '', isbn: isbn }, books);
            return rows;
          });
        }).then(function (rows) {
          var host = document.getElementById('scan-options');
          if (mine !== token || !host || !document.body.contains(box)) return;
          host.innerHTML = optionsHtml(rows) || (box.value.trim() ? '<p class="scan-hint">找不到，再試別的字。</p>' : '');
        }, function (err) {
          var host = document.getElementById('scan-options');
          if (mine === token && host) host.innerHTML = '<p class="scan-warn">' + escapeHtml('搜尋失敗：' + ((err && err.message) || err)) + '</p>';
        });
      }, 300);
    });
  }

  /* ---- a shelf that has been read ---- */

  /**
   * Every book the photo gave, ticked when the match is certain. A book with
   * several editions is left for the reader to tick: putting the wrong one on
   * a shelf is worse than a tap.
   */
  function renderFound() {
    var host = document.getElementById('scan-found');
    if (!host) return;
    var waiting = scan.books.some(function (b) { return b.state === 'looking'; });
    var chosen = chosenIds();

    host.innerHTML =
      '<h1 class="scan-h">' + (scan.books.length ? '讀到 ' + fmt(scan.books.length) + ' 本書' : '認不出書名') + '</h1>' +
      (scan.note ? '<p class="scan-lead" role="status">' + escapeHtml(scan.note) +
        (scan.saved ? ' <a href="#/shelf">到我的書架</a>' : '') + '</p>' : '') +
      '<ul class="scan-books">' + scan.books.map(foundHtml).join('') + '</ul>' +
      '<div class="scan-add">' +
      (scan.books.length
        ? '<button class="btn primary" id="scan-add" type="button"' + (chosen.length && !scan.saving ? '' : ' disabled') + '>' +
          (scan.saving ? '加入中…' : waiting ? '對照目錄中…' : '加入我的書架（' + fmt(chosen.length) + '）') + '</button>'
        : '') +
      '<button class="btn" id="scan-missed" type="button">有書漏了？逐條書脊對照</button>' +
      '</div>';

    // Assigned, not added: see renderFilm.
    host.onclick = function (e) {
      if (e.target.id === 'scan-add') addFound();
      if (e.target.id === 'scan-missed') cutByHand();
      if (e.target.hasAttribute('data-save')) addOutside(scan.books[Number(e.target.getAttribute('data-save'))]);
    };
    host.onchange = function (e) {
      var at = e.target.closest('[data-found]');
      if (!at) return;
      var book = scan.books[Number(at.getAttribute('data-found'))];
      if (e.target.type === 'checkbox') book.on = e.target.checked;
      else if (e.target.hasAttribute('data-edition')) book.edition = Number(e.target.value);
      else if (e.target.tagName === 'SELECT') { book.pick = Number(e.target.value); book.on = true; }
      else return lookAgain(book, e.target.value);
      renderFound();
    };
  }

  function foundHtml(book, i) {
    var row = book.rows[book.pick];
    var read = book.read;
    if (book.state !== 'looking' && !row && book.outside && book.outside.length) {
      var known = book.outside[book.edition || 0];
      return '<li class="scan-book is-missing" data-found="' + i + '"><div>' + outsideHtml(known) +
        (read.title && (book.typed || read.title) !== known.title ? '<span class="scan-cand-meta">照片讀到：' + escapeHtml(book.typed || read.title) + '</span>' : '') +
        '<span class="scan-cand-meta">' + (book.state === 'unsaved' ? '未能加入目錄，請再試一次。' : '目錄還沒有這本書。以上資料來自 Open Library，核對後可加入目錄。') + '</span>' +
        (book.outside.length > 1
          ? '<select aria-label="版本" data-edition>' + book.outside.map(function (b, n) {
              return '<option value="' + n + '"' + (n === (book.edition || 0) ? ' selected' : '') + '>' +
                escapeHtml([b.title, b.publisher, b.year, b.isbn].filter(Boolean).join(' · ')) + '</option>';
            }).join('') + '</select>'
          : '') +
        '<button class="btn small scan-save" type="button" data-save="' + i + '"' + (book.state === 'saving' ? ' disabled' : '') + '>' +
        (book.state === 'saving' ? '加入中…' : '加入目錄') + '</button>' +
        '<span class="scan-cand-meta scan-other">不是這本？改一改書名或輸入 ISBN 再找</span>' +
        '<input type="search" enterkeyhint="search" aria-label="書名" value="' + escapeAttr(book.typed || read.title || known.title) + '">' +
        '</div></li>';
    }
    if (book.state === 'looking' || !row) {
      return '<li class="scan-book is-missing" data-found="' + i + '"><div>' +
        '<span class="scan-cand-title">' + escapeHtml(read.title || read.isbn) + '</span>' +
        (book.state === 'looking'
          ? '<span class="scan-cand-meta">對照目錄…</span>'
          : '<span class="scan-cand-meta">' + (book.state === 'failed' ? '搜尋失敗，按 Enter 再試' : '目錄裡找不到。改一改書名再試，或者') +
            (book.state === 'failed' ? '' : '<a href="' + escapeAttr(addHref(read)) + '">新增到目錄</a>') + '</span>' +
            '<input type="search" enterkeyhint="search" aria-label="書名" value="' + escapeAttr(book.typed || read.title) + '">') +
        '</div></li>';
    }
    var owned = Shelf.has(row.id);
    return '<li class="scan-book" data-found="' + i + '">' +
      '<label><input type="checkbox"' + (owned || book.on ? ' checked' : '') + (owned ? ' disabled' : '') + '>' +
      '<span>' + candidateHtml(row) +
      (book.sure || owned || (book.typed || read.title) === displayTitle(row) ? '' : '<span class="scan-cand-meta">照片讀到：' + escapeHtml(book.typed || read.title) + '</span>') +
      '</span></label>' +
      (owned ? '<span class="scan-conf">已在書架</span>' : book.sure || book.on ? '' : '<span class="scan-conf">請核對</span>') +
      '<a class="scan-open" href="' + escapeAttr(BookUrl.href(row)) + '" target="_blank" rel="noopener">查看</a>' +
      (book.rows.length > 1 && !owned
        ? '<select aria-label="其他可能">' + book.rows.map(function (r, n) {
            return '<option value="' + n + '"' + (n === book.pick ? ' selected' : '') + '>' +
              escapeHtml([displayTitle(r), aboutRow(r)].filter(Boolean).join(' · ')) + '</option>';
          }).join('') + '</select>'
        : '') +
      '</li>';
  }

  /** The records to add: ticked, not on the shelf yet, each once. */
  function chosenIds() {
    var ids = {};
    scan.books.forEach(function (book) {
      var row = book.on && book.rows[book.pick];
      if (row && !Shelf.has(row.id)) ids[row.id] = true;
    });
    return Object.keys(ids);
  }

  function addFound() {
    var ids = chosenIds();
    if (!ids.length || !Shelf.canWrite()) return;
    scan.saving = true;
    renderFound();
    Shelf.addAll(ids).then(function () {
      scan.saved = true;
      scan.note = '已加入 ' + fmt(ids.length) + ' 本。';
    }, function (err) {
      scan.saved = false;
      scan.note = '未能加入書架：' + ((err && err.message) || err) + '。請再試一次。';
    }).then(function () {
      scan.saving = false;
      renderFound();
    });
  }

  /** Saves a book off the shelf that Open Library knows, and ticks it. */
  function addOutside(book) {
    var given = book.outside[book.edition || 0];
    book.state = 'saving';
    renderFound();
    Market.addBook(given).then(function (row) {
      book.rows = [mapSqlRow(row)];
      book.pick = 0;
      book.on = book.sure = true;
      book.state = '';
    }, function () { book.state = 'unsaved'; }).then(renderFound);
  }

  function lookAgain(book, text) {
    if (!text.trim()) return;
    book.typed = text;
    book.state = 'looking';
    renderFound();
    findTyped(text).then(function (rows) {
      book.rows = rows;
      book.pick = 0;
      book.on = book.sure = false;
      if (rows.length) return [];
      return lookOutside(window.Ean13.isbnFrom(text) ? { isbn: text } : { title: text });
    }).then(function (books) {
      book.outside = books;
      book.edition = 0;
      book.state = '';
    }, function () { book.state = 'failed'; }).then(renderFound);
  }

  function scanWorkHtml() {
    var done = scan.strips.filter(function (s) { return s.state === 'done'; }).length;
    return (
      '<div class="scan">' + photoButtons('再拍一張', '選擇照片') +
      '<div class="scan-bar">' +
      '<p class="scan-tally">找到 <strong>' + fmt(scan.strips.length) + '</strong> 條書脊' +
      ' · 已加入 <strong>' + fmt(done) + '</strong> 本</p>' +
      '<div class="scan-bar-actions">' +
      '<span class="scan-sens">切得：' +
      '<button class="btn small" id="scan-coarser" type="button" title="切得粗一點">較少</button>' +
      '<button class="btn small" id="scan-finer" type="button" title="切得細一點">較多</button>' +
      '</span>' +
      '</div>' +
      '</div>' +
      (scan.note ? '<p class="scan-note">' + escapeHtml(scan.note) + '</p>' : '') +
      '<div class="scan-film" id="scan-film"></div>' +
      '<div class="scan-stage" id="scan-stage"></div>' +
      '</div>'
    );
  }

  /* ---- the strip of spines ---- */

  /**
   * The spines stay upright and in order, so the row is a picture of the
   * shelf the reader is holding the phone up to. Rotating them so the titles
   * read horizontally was tried and is worse: it is easier to read and
   * impossible to navigate, because nothing on screen looks like the shelf
   * any more.
   */
  function renderFilm() {
    var film = document.getElementById('scan-film');
    if (!film) return;

    film.innerHTML = scan.strips
      .map(function (strip, i) {
        var cls = 'scan-strip' + (i === scan.current ? ' current' : '') + ' is-' + strip.state;
        return (
          '<button type="button" class="' + cls + '" data-strip="' + i + '" ' +
          'aria-label="第 ' + (i + 1) + ' 條書脊" aria-current="' + (i === scan.current) + '">' +
          '<img src="' + strip.thumb + '" alt="" />' +
          '<span class="scan-mark" aria-hidden="true">' +
          (strip.state === 'done' ? '✓' : strip.state === 'skipped' ? '–' : '') +
          '</span></button>'
        );
      })
      .join('');

    // Assigned, not added. This element outlives the renders that refill it
    // — selectStrip calls renderFilm without rebuilding the view around it —
    // so addEventListener stacks a fresh handler on every render and the same
    // click runs it several times. Harmless here and not harmless in
    // renderCandidates below, where it confirmed one book and advanced twice,
    // stepping over the next spine without ever showing it.
    film.onclick = function (e) {
      var button = e.target.closest ? e.target.closest('[data-strip]') : null;
      if (!button) return;
      selectStrip(Number(button.getAttribute('data-strip')));
    };
  }

  function selectStrip(index) {
    scan.current = index;
    scan.lookupToken++;
    renderFilm();
    renderStrip();

    var strip = scan.strips[index];
    // Already read once: do not spend the engine on it again.
    if (strip && strip.read === undefined && window.ShelfScan.Ocr.state === 'ready') readStrip();
  }

  /* ---- the one spine being answered ---- */

  function renderStrip() {
    var stage = document.getElementById('scan-stage');
    if (!stage) return;

    var strip = scan.strips[scan.current];
    if (!strip) {
      stage.innerHTML = '<p class="scan-hint">點上面任一條書脊，開始對照。</p>';
      return;
    }

    var Ocr = window.ShelfScan.Ocr;
    var offer = '';
    if (Ocr.state === 'failed') {
      offer = '<p class="scan-warn">自動辨識引擎載入失敗，請自行輸入。</p>';
    } else if (Ocr.offered()) {
      var mb = Math.round((ocrConfig().bytes || 0) / 100000) / 10;
      offer =
        '<button class="btn small" id="scan-ocr" type="button">' +
        (Ocr.state === 'ready'
          ? '自動辨識這條'
          : '自動辨識（首次須下載約 ' + mb + ' MB）') +
        '</button>';
    }

    // Naming the hosts, not just the megabytes.
    //
    // Everything else this page does talks only to jimbocho.app and its own
    // object storage. Pressing that button is the one moment a reader's
    // browser contacts somebody else, and it is their decision to make — so
    // the hosts are named, and read from the configuration rather than
    // written out, because moving the engine into R2 beside the database
    // should change this line by itself rather than leave it quietly wrong.
    var origins = '';
    if (Ocr.offered() && Ocr.state !== 'ready' && Ocr.state !== 'failed') {
      var hosts = {};
      ['script', 'workerPath', 'corePath', 'langPath'].forEach(function (key) {
        var url = ocrConfig()[key];
        if (!url) return;
        try { hosts[new URL(url, location.href).host] = true; } catch (err) { /* not a URL */ }
      });
      var list = Object.keys(hosts).filter(function (host) { return host !== location.host; });
      if (list.length) {
        origins =
          '<p class="scan-tip">辨識引擎來自 ' + escapeHtml(list.join('、')) +
          '，按下才會下載。這樣辨識時，書脊的影像不會離開這部裝置。</p>';
      }
    }

    stage.innerHTML =
      '<div class="scan-one">' +
      '<img class="scan-one-img" src="' + strip.thumb + '" alt="第 ' + (scan.current + 1) + ' 條書脊" />' +
      '<div class="scan-ask">' +
      (strip.state === 'done' && strip.book
        ? '<p class="scan-settled">已加入：<a href="' + escapeAttr(BookUrl.href(strip.book)) + '">' +
          escapeHtml(displayTitle(strip.book)) + '</a> ' +
          '<button class="linkish" id="scan-undo" type="button">撤回</button></p>'
        : '') +
      '<label class="scan-field" for="scan-q">書脊上認得出的字' +
      '<input id="scan-q" type="search" autocomplete="off" spellcheck="false" ' +
      'placeholder="兩三個字已經夠" value="' + escapeAttr(strip.read || '') + '" /></label>' +
      '<p class="scan-tip">不用打全。目錄有 44 萬筆，連著的四個字幾乎就能鎖定一本書。</p>' +
      '<div class="scan-row">' + offer +
      '<button class="btn small" id="scan-skip" type="button">略過這條</button>' +
      '</div>' +
      origins +
      (scan.busy ? '<p class="scan-busy">' + escapeHtml(scan.busy) + '</p>' : '') +
      '<div id="scan-cands"></div>' +
      '</div></div>';

    var box = document.getElementById('scan-q');
    var timer = null;
    box.addEventListener('input', function () {
      clearTimeout(timer);
      var value = box.value;
      timer = setTimeout(function () { askCatalogue(value); }, 250);
    });
    box.focus();

    var ocrButton = document.getElementById('scan-ocr');
    if (ocrButton) ocrButton.addEventListener('click', readStrip);

    document.getElementById('scan-skip').addEventListener('click', function () {
      strip.state = 'skipped';
      advance();
    });

    var undo = document.getElementById('scan-undo');
    if (undo) {
      undo.addEventListener('click', function () {
        if (strip.book) Shelf.remove(strip.book.id);
        strip.state = 'pending';
        strip.book = null;
        renderScan();
      });
    }

    renderCandidates();
  }

  function renderCandidates() {
    var host = document.getElementById('scan-cands');
    if (!host) return;
    var strip = scan.strips[scan.current];
    if (!strip) return;

    if (strip.looking) {
      host.innerHTML = '<p class="scan-hint">對照目錄…</p>';
      return;
    }
    if (strip.error) {
      host.innerHTML = '<p class="scan-warn">' + escapeHtml(strip.error) + '</p>';
      return;
    }
    if (!strip.candidates) {
      host.innerHTML = '';
      return;
    }
    if (!strip.candidates.length) {
      host.innerHTML = '<p class="scan-hint">目錄裡找不到。再試別的幾個字，' +
        '或者目錄還沒有收錄這本書。</p>';
      return;
    }

    host.innerHTML =
      '<ul class="scan-cands">' +
      strip.candidates
        .map(function (row, i) {
          var mark =
            row._confidence === 'high'
              ? '<span class="scan-conf high">連字 ' + row._run + '</span>'
              : row._confidence === 'medium'
              ? '<span class="scan-conf mid">連字 ' + row._run + '</span>'
              : '<span class="scan-conf low">連字 ' + row._run + '</span>';
          return (
            '<li><button type="button" class="scan-cand" data-pick="' + i + '">' +
            '<span class="scan-cand-title">' + escapeHtml(displayTitle(row)) + '</span>' +
            '<span class="scan-cand-meta">' +
            [row.publisher, row.year, row.isbn].filter(Boolean).map(escapeHtml).join(' · ') +
            '</span>' + mark + '</button></li>'
          );
        })
        .join('') +
      '</ul>';

    // Assigned rather than added: see renderFilm. Every keystroke re-renders
    // this list into the same container, so adding would mean one tap taking
    // the book once per character the reader typed — and advancing that many
    // spines, skipping the ones in between.
    host.onclick = function (e) {
      var button = e.target.closest ? e.target.closest('[data-pick]') : null;
      if (!button) return;
      take(strip.candidates[Number(button.getAttribute('data-pick'))]);
    };
  }

  /**
   * Adds the chosen book and moves on to the next spine.
   */
  function take(row) {
    if (!row) return;
    var strip = scan.strips[scan.current];
    if (!Shelf.add(row.id)) return;
    strip.state = 'done';
    strip.book = row;
    advance();
  }

  /** The next spine nobody has answered, or a finished message. */
  function advance() {
    var next = -1;
    for (var i = scan.current + 1; i < scan.strips.length; i++) {
      if (scan.strips[i].state === 'pending') { next = i; break; }
    }
    if (next === -1) {
      for (var j = 0; j < scan.strips.length; j++) {
        if (scan.strips[j].state === 'pending') { next = j; break; }
      }
    }
    scan.current = next === -1 ? scan.current : next;
    scan.note = next === -1 ? '整排都跑完了。可以換下一張照片，或者回書架看看。' : '';
    renderScan();
  }

  /* ---- asking the catalogue ---- */

  function askCatalogue(text) {
    var strip = scan.strips[scan.current];
    if (!strip) return;

    var token = ++scan.lookupToken;
    strip.read = text;
    strip.error = null;

    if (window.normalizeForRun(text).length < 2) {
      strip.candidates = null;
      strip.looking = false;
      renderCandidates();
      return;
    }

    strip.looking = true;
    renderCandidates();

    scanLookup(text, 24)
      .then(function (rows) {
        if (token !== scan.lookupToken) return; // the reader kept typing
        strip.looking = false;
        strip.candidates = window.rankCandidates(rows, text).slice(0, 8);
        renderCandidates();
      })
      .catch(function (err) {
        if (token !== scan.lookupToken) return;
        strip.looking = false;
        strip.candidates = [];
        strip.error = '搜尋失敗：' + (err && err.message ? err.message : err);
        renderCandidates();
      });
  }

  /**
   * One query, and the rows it returns are ranked here rather than trusted.
   *
   * The loose query is deliberate. A narrower one — ANDing bigrams inside a
   * sliding window so a record has to share four consecutive characters —
   * was built, measured against 150 real titles, and is worse: see the note
   * on scanQueries in scan-match.js. It excludes the right book often
   * enough to lose more than its precision wins, and that is the error a
   * reader cannot correct, because they never see what was left out.
   */
  function scanLookup(text, limit) {
    return ensureSource().then(function () {
      if (!source.lookup) return localScan(text, limit);
      var expr = window.scanExpression(text);
      if (!expr) return [];
      return source.lookup(expr, limit);
    });
  }

  /**
   * The same question against rows already in memory.
   *
   * Only reachable on the JSON-shard fallback, where there is no index to
   * ask — so it is a scan, capped, and ranked by the same code as everything
   * else. Slow enough to be noticeable and fast enough to be usable, which
   * is the right trade for a path that only runs when both backends are
   * unreachable.
   */
  function localScan(text, limit) {
    if (!rows || !rows.length) return [];

    var normalized = window.normalizeForRun(text);
    var pairs = [];
    for (var i = 0; i + 2 <= normalized.length; i++) {
      var pair = normalized.slice(i, i + 2);
      if (pairs.indexOf(pair) === -1) pairs.push(pair);
    }
    if (!pairs.length) return [];

    var out = [];
    var cap = Math.max(200, (limit || 24) * 10);
    for (var r = 0; r < rows.length && out.length < cap; r++) {
      var row = rows[r];
      var hay = ((row.title || '') + ' ' + (row.authors || '') + ' ' + (row.publisher || '')).toLowerCase();
      for (var pi = 0; pi < pairs.length; pi++) {
        if (hay.indexOf(pairs[pi]) !== -1) { out.push(row); break; }
      }
    }
    return out;
  }

  /* ---- the optional recogniser ---- */

  function readStrip() {
    var strip = scan.strips[scan.current];
    if (!strip || scan.busy) return;

    var Ocr = window.ShelfScan.Ocr;
    scan.busy =
      Ocr.state === 'ready'
        ? '辨識中…'
        : '正在下載辨識引擎，第一次比較慢…';
    renderStrip();

    Ocr.read(window.ShelfScan.ocrCanvas(scan.prepared, strip))
      .then(function (text) {
        scan.busy = '';
        // Whitespace is meaningless here: the engine inserts it between
        // glyphs it is unsure about, and every space would break a run that
        // the ranking depends on being unbroken.
        strip.read = String(text || '').replace(/\s+/g, '');
        renderStrip();
        askCatalogue(strip.read);
      })
      .catch(function () {
        scan.busy = '';
        // Ocr.state is now 'failed' and renderStrip says so; typing still works.
        renderStrip();
      });
  }

  /* ---- barcodes ---- */

  /**
   * One ISBN to one record.
   *
   * An ISBN is a single token in the index — the builder tokenises it as one
   * Latin word, digits and all — so this is a point lookup rather than a
   * search, and it either finds the book or the book is not in the
   * catalogue.
   *
   * The fallback matters more than it looks. Without it a reader on the
   * JSON-shard backend photographs a stack of barcodes and is told nothing
   * was found, which is indistinguishable from the books being absent.
   */
  function lookupIsbn(isbn) {
    if (source.lookup) {
      return source.lookup('"' + isbn + '"', 1).then(function (found) {
        return found && found.length ? found[0] : null;
      });
    }
    for (var i = 0; rows && i < rows.length; i++) {
      if (rows[i].isbn === isbn) return Promise.resolve(rows[i]);
    }
    return Promise.resolve(null);
  }

  /* ---- taking the photograph apart ---- */

  /**
   * The camera and the album, one input for each, kept for the life of the
   * page so that any view can open them.
   */
  var pickers = {};
  ['camera', 'album'].forEach(function (from) {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    if (from === 'camera') input.setAttribute('capture', 'environment');
    input.id = 'photo-' + from;
    input.hidden = true;
    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (file) takePhoto(file);
    });
    document.body.appendChild(input);
    pickers[from] = input;
  });

  /* Every link to 拍照找書 opens the camera itself; the page is where the
     answer appears. It has to happen inside the tap, or the browser refuses.
     A computer has no camera to open, and shows its file dialog. */
  document.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var at = e.target.closest && e.target.closest('a[href="#/scan"], [data-photo]');
    if (!at) return;
    e.preventDefault();
    var input = pickers[at.getAttribute('data-photo') || 'camera'];
    input.value = ''; // or the same photo twice is not a change
    input.click();
  });

  function bindScanBar() {
    var coarser = document.getElementById('scan-coarser');
    var finer = document.getElementById('scan-finer');
    // Higher sensitivity means a lower threshold and more cuts, so "較多"
    // lowers the number. Named for what the reader sees, not for the knob.
    if (coarser) coarser.addEventListener('click', function () { resplit(scan.sensitivity + 0.35, 'fewer'); });
    if (finer) finer.addEventListener('click', function () { resplit(scan.sensitivity - 0.35, 'more'); });
  }

  /**
   * One photo, of whatever the reader pointed at. A barcode settles it on the
   * device; otherwise the model says both what it is looking at and what it
   * reads there.
   */
  function takePhoto(file) {
    var job = ++scan.job;
    var current = function () { return job === scan.job; };
    Object.assign(scan, {
      view: 'busy', busy: '正在處理照片…', note: '', signIn: false, thumb: '', photo: null, prepared: null,
      books: [], strips: [], read: null, rows: [], outside: [], given: null, saved: false, saving: false,
    });
    window.Nav.go('/#/scan');

    window.ShelfScan.photo(file).then(function (photo) {
      if (!current()) return;
      scan.photo = photo;
      scan.thumb = window.ShelfScan.thumb(photo);
      scan.busy = '正在找條碼…';
      redrawScan();
      // After the picture is on screen: finding a barcode can hold the page
      // for a moment.
      return new Promise(function (resolve) { setTimeout(resolve, 50); })
        .then(function () { return window.ShelfScan.barcodes(photo); })
        .then(function (isbns) {
          if (!current()) return;
          if (isbns.length) {
            return showReads(isbns.map(function (isbn) { return { title: '', isbn: isbn }; }), isbns.length > 1, current);
          }
          return readText(current);
        });
    }).catch(function (err) {
      if (!current()) return;
      showLost('讀不到這張照片：' + ((err && err.message) || err));
    });
  }

  /** Draws a photo's progress, unless the reader has gone elsewhere: coming
      back draws it as it then stands. */
  function redrawScan() {
    if (!el.scan.hidden) renderScan();
  }

  function showLost(note) {
    scan.view = 'lost';
    scan.note = note;
    redrawScan();
  }

  /** No barcode, so the words on the books: the model's work, for members. */
  function readText(current) {
    if (!Shelf.remote()) return showLost('照片裡找不到條碼。');
    if (!Shelf.signedIn()) {
      scan.signIn = true;
      return showLost('照片裡找不到條碼。把條碼拍得大一點、清楚一點，或者登入後再拍，由 AI 辨認書脊和封面。');
    }
    scan.busy = '正在辨認照片，整排書約需半分鐘…';
    redrawScan();
    return askModel().then(function (answer) {
      if (!current()) return;
      var books = answer.books || [];
      if (!books.length) return showLost('認不出是哪本書。試試拍得近一點、光線均勻一點。');
      return showReads(books, answer.kind === 'spine' || books.length > 1, current);
    }, function (err) {
      if (current()) showLost(modelError(err));
    });
  }

  /** What was read, looked up: a list to add from, or the one book itself. */
  function showReads(reads, many, current) {
    if (!many) {
      scan.read = reads[0];
      return identify(reads[0]).then(function (match) {
        if (!current()) return;
        if (match.sure) return openFound(match.rows[0]);
        if (!match.rows.length) return showNew(reads[0], match.outside);
        scan.rows = match.rows;
        scan.view = 'which';
        redrawScan();
      });
    }

    scan.books = reads.map(function (read) {
      return { read: read, rows: [], pick: 0, sure: false, on: false, state: 'looking' };
    });
    scan.view = 'books';
    redrawScan();

    // A few at a time: each is a search, and a full shelf is forty.
    var next = 0;
    var work = function () {
      var book = scan.books[next++];
      if (!book || !current()) return;
      return identify(book.read).then(function (match) {
        book.rows = match.rows;
        book.outside = match.outside;
        book.sure = book.on = match.sure;
        book.state = '';
      }, function () { book.state = 'failed'; }).then(function () {
        if (current()) renderFound();
        return work();
      });
    };
    return Promise.all([work(), work(), work(), work()]);
  }

  /**
   * Opens the book, unless the reader has gone elsewhere meanwhile. It takes
   * the place of 拍照找書 in the history, so that Back leads to where the
   * camera was opened from.
   */
  function openFound(row) {
    scan.view = 'intro';
    if (el.scan.hidden) return;
    history.replaceState(null, '', BookUrl.href(row));
    announce();
  }

  /** @returns Promise of { kind: spine|cover|back, books } */
  function askModel() {
    var late = new Promise(function (resolve, reject) {
      setTimeout(function () { reject(new Error('timeout')); }, 120000);
    });
    return Promise.race([Market.recognize(window.ShelfScan.jpeg(scan.photo)), late]);
  }

  function modelError(err) {
    if (err && err.status === 429) return '今天的辨認次數已用完，明天再試。';
    if (err && (err.status === 401 || err.status === 403)) return '請重新登入後再試。';
    return 'AI 辨認暫時用不到。';
  }

  /** Who a book is, from what was read off it: matchBook in scan-match.js. */
  function identify(read) {
    var isbn = window.Ean13.isbnFrom(read.isbn);
    return ensureSource().then(function () {
      return isbn ? lookupIsbn(isbn) : null;
    }).then(function (row) {
      if (row) return { sure: true, rows: [row] };
      return isbn ? lookOutside({ isbn: isbn }) : [];
    }).then(function (known) {
      if (!Array.isArray(known)) return known;
      // Its own number found it: the catalogue has at best another edition.
      if (known.length) return { sure: false, rows: [], outside: known };
      if (!read.title) return { sure: false, rows: [] };
      var found = source.lookup
        ? (function (expr) { return expr ? source.lookup(expr, 40) : []; })(window.bookExpression(read))
        : localScan(read.title, 40);
      return Promise.resolve(found).then(function (rows) {
        var match = window.matchBook(rows, read);
        if (match.rows.length || isbn) return match;
        return lookOutside(read).then(function (books) { match.outside = books; return match; });
      });
    }).then(function (match) {
      match.outside = match.outside || [];
      return match;
    });
  }

  /**
   * What Open Library has of an English book the catalogue lacks: the one with
   * its ISBN, or else the editions under its title. Empty for other books,
   * and for a reader who is not signed in.
   */
  function lookOutside(read) {
    if (!Shelf.remote() || !Shelf.signedIn()) return Promise.resolve([]);
    var isbn = window.Ean13.isbnFrom(read.isbn);
    if (isbn) return window.Ean13.isEnglish(isbn) ? Market.lookup({ isbn: isbn }) : Promise.resolve([]);
    if (hasCjk(read.title) || window.normalizeForRun(read.title).length < 4) return Promise.resolve([]);
    return Market.lookup({ title: read.title, author: hasCjk(read.author) ? '' : read.author, publisher: read.publisher });
  }

  /** The form for a book the catalogue lacks. An ISBN fills it in; editions
      found by title alone wait for the reader to say which one it is. */
  function showNew(read, books) {
    scan.read = read;
    scan.rows = [];
    scan.outside = books;
    scan.given = books.length === 1 && read.isbn ? books[0] : null;
    scan.view = 'lost';
    redrawScan();
  }

  /** What a reader typed: an ISBN, or a few characters of the title. */
  function findTyped(text) {
    var isbn = window.Ean13.isbnFrom(text);
    if (isbn) return ensureSource().then(function () { return lookupIsbn(isbn); }).then(function (row) { return row ? [row] : []; });
    if (window.normalizeForRun(text).length < 2) return Promise.resolve([]);
    return scanLookup(text, 24).then(function (rows) { return window.rankCandidates(rows, text).slice(0, 8); });
  }

  /** Leaves the model out of it: the strips, answered by typing. */
  function cutByHand() {
    window.ShelfScan.prepare(scan.photo.canvas).then(function (prepared) {
      scan.prepared = prepared;
      scan.sensitivity = 1;
      cutStrips();
    });
  }

  function cutStrips() {
    scan.strips = window.ShelfScan.split(scan.prepared, { sensitivity: scan.sensitivity }).map(function (strip) {
      strip.state = 'pending';
      strip.book = null;
      strip.candidates = null;
      return strip;
    });
    scan.view = 'strips';
    scan.current = scan.strips.length ? 0 : -1;
    scan.note = scan.strips.length
      ? ''
      : '沒有找到書脊。試試正面、距離近一點拍，或者按「較多」。';
    renderScan();
  }

  /**
   * Re-cuts the same photograph at a different threshold.
   *
   * Books already added stay on the shelf — they are in `Shelf`, not in the
   * strips — but which strip was answered is lost, because the strips
   * themselves are different objects covering different pixels. Said out
   * loud rather than silently, since a reader who has confirmed twenty books
   * should not discover this by watching the ticks disappear.
   */
  function resplit(sensitivity, direction) {
    if (!scan.prepared) return;
    var done = scan.strips.filter(function (s) { return s.state === 'done'; }).length;
    if (done && !window.confirm('重新切分會清掉這張照片的進度（已加入的 ' +
        done + ' 本書會留在書架）。繼續？')) {
      return;
    }
    var before = scan.strips.length;
    var wanted = Math.max(0.2, Math.min(3, sensitivity));
    if (wanted === scan.sensitivity) return saySame(direction);
    scan.sensitivity = wanted;
    cutStrips();
    if (scan.strips.length === before) saySame(direction);
  }

  /**
   * Says so when the button did nothing.
   *
   * It often will. A sharp photograph of an ordinary shelf has boundaries
   * that clear the threshold by a wide margin, so moving the threshold
   * changes nothing at all, and a control that silently does nothing reads
   * as a broken control rather than a decisive one.
   */
  function saySame(direction) {
    scan.note =
      direction === 'more'
        ? '\u9019\u5f35\u7167\u7247\u5207\u4e0d\u51fa\u66f4\u591a\u66f8\u810a\u4e86\u3002\u82e5\u6709\u6f0f\u6389\u7684\u66f8\uff0c\u8a66\u8a66\u8ddd\u96e2\u8fd1\u4e00\u9ede\u3001\u6b63\u9762\u91cd\u62cd\u3002'
        : '\u9019\u5f35\u7167\u7247\u5df2\u7d93\u662f\u6700\u7c97\u7684\u5207\u6cd5\u4e86\u3002';
    renderScan();
  }

  /* ---------------- render: bookshelf ---------------- */

  /**
   * Renders either the reader's own shelf, or one someone sent them — the
   * shared case is read-only and carries its books in the URL (decodeShelf).
   */
  function renderShelf() {
    var shared = sharedShelf();
    var decoded = shared ? decodeShelf(shared) : null;
    var ids = shared ? decoded.ids : Shelf.ids();
    var sharedPrices = shared ? decoded.prices : null;
    var mine = !shared;

    var out = [];
    out.push('<div class="shelf">');
    if (mine && Shelf.remote() && Shelf.signedIn()) {
      out.push('<h1 class="sr-only">我的書架</h1>'); // the tab above says it
    } else {
      out.push('<a class="backlink" href="#/">← 返回全部書刊</a>');
      out.push('<h1>' + (mine ? '我的書架' : '分享的書架') + '</h1>');
    }

    // Mine lives on the account: say so rather than show an empty shelf.
    var notYet = !mine ? '' :
      Shelf.remote() && !Shelf.signedIn()
        ? '<p class="shelf-empty">書架儲存在你的帳戶。<a href="#/signin">登入</a>後就會看到你的書，換部裝置也一樣。' +
          (Shelf.size() || Object.keys(Shelf.local()).length ? '這部裝置上原有的書會在登入後併入帳戶。' : '') + '</p>'
        : !Shelf.loaded ? '<p class="shelf-empty">載入中…</p>'
        : Shelf.loadError ? '<p class="shelf-empty">書架暫時載入不到（' + escapeHtml(Shelf.loadError) + '），稍後再試。</p>'
        : '';
    if (notYet) {
      if (Shelf.remote() && !Shelf.signedIn()) {
        try { sessionStorage.setItem('market.after', '#/shelf'); } catch (e) { /* private mode */ }
      }
      out.push(notYet + '</div>');
      el.shelf.innerHTML = out.join('');
      document.title = '我的書架 — 義守書店';
      return;
    }

    if (!ids.length) {
      out.push(
        mine
          ? '<p class="shelf-empty">書架還是空的。在任何書刊上按「＋ 我有」，就會收進這裡。' +
            '<br>或者 <a href="#/scan">拍一張書架的照片</a>，自動逐本辨認。</p>'
          : '<p class="shelf-empty">這個分享連結沒有包含任何書刊。</p>'
      );
      out.push('</div>');
      el.shelf.innerHTML = out.join('');
      document.title = (mine ? '我的書架' : '分享的書架') + ' — 義守書店';
      return;
    }

    var priced = sharedPrices ? Object.keys(sharedPrices).length : 0;
    var total = Object.keys(sharedPrices || {}).reduce(function (n, k) { return n + (sharedPrices[k] || 0); }, 0);
    if (mine && Shelf.remote()) out.push('<div class="shelf-share" id="shelf-share" role="group" aria-label="分享書架" hidden></div>');
    out.push(
      '<div class="shelf-bar"><p class="shelf-count">共 <strong>' + fmt(ids.length) + '</strong> 本' +
        (priced ? ' · 已標價 <strong>' + fmt(priced) + '</strong> 本，合計 <strong>' + money(total, 'HKD') + '</strong>' : '') +
        '</p>' +
        (mine ? '<label class="btn" for="shelf-import">批量新增<input id="shelf-import" type="file" accept="application/json" hidden></label>' : '') +
        '</div>'
    );
    if (mine) {
      out.push(
        Shelf.remote()
          ? '<p class="shelf-note">書架儲存在你的帳戶，換部裝置登入也看得到。書架上的書會計入「有多少書友擁有」的排名。' +
            '書架上的書不會自動放售；要賣或送出，請按書下面的「放售」，到時才需要填價錢。</p>' +
            '<p class="shelf-note" id="shelf-public" hidden></p>'
          : '<p class="shelf-note">書架儲存在這部裝置的瀏覽器中。</p>'
      );
    } else {
      out.push('<p class="shelf-note">這是別人分享的書架，內容來自連結本身。</p>');
    }
    out.push('<div class="grid" id="shelf-grid"></div>');
    out.push('</div>');
    el.shelf.innerHTML = out.join('');
    document.title = (mine ? '我的書架' : '分享的書架') + ' — 義守書店';

    var grid = document.getElementById('shelf-grid');
    grid.className = 'grid' + (state.view === 'list' ? ' list' : '');
    ensureSource().then(function () { return source.byIds(ids); }).then(function (rows) {
      if (!rows.length) {
        grid.outerHTML = '<p class="shelf-empty">目錄裡找不到這些書刊。</p>';
        return;
      }
      var frag = document.createDocumentFragment();
      rows.forEach(function (row) {
        var el2 = card(row, []);
        var foot = mine ? sellTag(row) : priceTag(sharedPrices[row.id]);
        if (foot) el2.appendChild(foot);
        frag.appendChild(el2);
      });
      grid.appendChild(frag);
    }).catch(function (err) {
      // Most often the catalogue file refusing this address (R2 CORS), which
      // used to leave an empty grid under a count that said 5.
      grid.outerHTML = '<p class="shelf-empty">書架上的書暫時載入不到（' + esc(err && err.message || String(err)) +
        '）。書架本身沒有遺失，稍後再試。</p>';
    });

    if (mine) wireShelfActions();
  }

  /** The price under a book on a shared shelf, for the older links that carry one. */
  function priceTag(price) {
    if (typeof price !== 'number') return null;
    var wrap = document.createElement('div');
    wrap.className = 'price-tag';
    var label = document.createElement('span');
    label.className = 'price-value';
    label.textContent = money(price, 'HKD');
    wrap.appendChild(label);
    return wrap;
  }

  /** 「放售」 under a book on the reader's own shelf; its form asks the price. */
  function sellTag(row) {
    if (!canList()) return null;
    var wrap = document.createElement('div');
    wrap.className = 'price-tag';
    var list = document.createElement('button');
    list.type = 'button';
    list.className = 'price-edit';
    list.textContent = '放售';
    list.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      Market.openListing(row.id, Shelf.price(row.id));
    });
    wrap.appendChild(list);
    return wrap;
  }

  /* Where a shelf or a book can be shared. {u} is its address and {t} a line of text.
     Facebook takes the address alone. Logos: Simple Icons (CC0). */
  var SHARE_TO = [
    { name: 'Threads', url: 'https://www.threads.com/intent/post?text={t}&url={u}',
      path: 'M18.263 11.097c-.03-3.486-1.92-5.586-5.111-5.586-2.13 0-3.922.963-4.863 2.499l2.062 1.438c.535-.843 1.272-1.543 2.628-1.543 1.528 0 2.318.85 2.544 2.431a15 15 0 0 0-2.236-.173c-4.125 0-6.068 1.867-6.068 4.336s1.943 3.99 4.804 3.99c3.139 0 5.013-2.115 5.781-4.735.798.361 1.348 1.204 1.348 2.47 0 3.387-3.907 5.232-7.22 5.232-4.885 0-8.077-3.207-8.077-8.424 0-6.392 4.223-10.487 9.9-10.487 3.808 0 5.69 1.671 6.97 3.914l2.108-1.475C21.44 2.078 18.331 0 13.663 0 6.227 0 1.168 5.277 1.168 12.934c0 7 4.953 11.066 10.856 11.066 4.878 0 9.809-2.846 9.809-7.716 0-2.545-1.46-4.231-3.569-5.187m-6.33 4.855c-1.077 0-2.026-.512-2.026-1.453 0-1.483 1.822-1.934 3.606-1.934.678 0 1.34.045 1.927.173-.422 1.927-1.671 3.215-3.508 3.214Z' },
    { name: 'Facebook', url: 'https://www.facebook.com/sharer/sharer.php?u={u}',
      path: 'M9.101 23.691v-7.98H6.627v-3.667h2.474v-1.58c0-4.085 1.848-5.978 5.858-5.978.401 0 .955.042 1.468.103a8.68 8.68 0 0 1 1.141.195v3.325a8.623 8.623 0 0 0-.653-.036 26.805 26.805 0 0 0-.733-.009c-.707 0-1.259.096-1.675.309a1.686 1.686 0 0 0-.679.622c-.258.42-.374.995-.374 1.752v1.297h3.919l-.386 2.103-.287 1.564h-3.246v8.245C19.396 23.238 24 18.179 24 12.044c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.628 3.874 10.35 9.101 11.647Z' },
    { name: 'WhatsApp', url: 'https://wa.me/?text={t}%20{u}',
      path: 'M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z' },
    { name: 'X', url: 'https://x.com/intent/tweet?text={t}&url={u}',
      path: 'M14.234 10.162 22.977 0h-2.072l-7.591 8.824L7.251 0H.258l9.168 13.343L.258 24H2.33l8.016-9.318L16.749 24h6.993zm-2.837 3.299-.929-1.329L3.076 1.56h3.182l5.965 8.532.929 1.329 7.754 11.09h-3.182z' },
  ];

  /** A row of round logos: one that copies `url`, then one for each platform. */
  function fillShare(host, url, text) {
    host.innerHTML =
      '<button type="button" title="複製連結" aria-label="複製連結">' +
      '<svg class="line-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 7H7a5 5 0 0 0 0 10h3M14 7h3a5 5 0 0 1 0 10h-3M8 12h8"/></svg></button>' +
      SHARE_TO.map(function (s) {
        var href = s.url.replace('{u}', encodeURIComponent(url)).replace('{t}', encodeURIComponent(text));
        return '<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener" title="' + s.name + '" aria-label="分享到 ' + s.name + '">' +
          '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + s.path + '"/></svg></a>';
      }).join('') +
      '<span class="share-said" role="status"></span>';
    var said = host.querySelector('.share-said');
    host.querySelector('button').addEventListener('click', function () {
      copyText(url).then(function (ok) {
        if (!ok) { window.prompt('複製這個連結來分享：', url); return; }
        said.textContent = '已複製連結';
        setTimeout(function () { said.textContent = ''; }, 2500);
      });
    });
  }

  function wireShelfActions() {
    var share = document.getElementById('shelf-share');
    // The address is fetched first: Safari only lets a tap copy text that is
    // already there.
    if (share) Market.me().then(function (me) {
      var url = location.origin + UserUrl.href(me);
      var note = document.getElementById('shelf-public');
      share.hidden = me.shelf_private; // the page would not show it
      fillShare(share, url, '來看看我在義守書店的書架');
      if (!note) return;
      note.innerHTML = me.shelf_private
        ? '你的書架現時不公開，所以不能分享。可在<a href="#/me">我的帳戶</a>設為公開。'
        : '書架會顯示在你的個人主頁。可在<a href="#/me">我的帳戶</a>設為不公開。';
      note.hidden = false;
    }).catch(function () { /* the shelf itself works without it */ });

    document.getElementById('shelf-import').addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var data = JSON.parse(String(reader.result));
          var incoming = Array.isArray(data) ? data : data.owned;
          if (!Array.isArray(incoming)) throw new Error('格式不符');
          // Merge rather than replace: an import should not silently drop books.
          incoming.forEach(function (entry) {
            if (typeof entry === 'string') { if (!Shelf.has(entry)) Shelf.add(entry, null); }
            else if (entry && entry.id && !Shelf.has(entry.id)) Shelf.add(entry.id, entry.price);
          });
          renderShelf();
        } catch (err) {
          alert('無法批量新增：' + err.message);
        }
      };
      reader.readAsText(file);
    });
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return false; });
    }
    return Promise.resolve(false);
  }

  /* ---------------- render: about ---------------- */

  function renderAbout() {
    var out = [];
    out.push('<div class="about">');
    out.push('<a class="backlink" href="' + backHref() + '">← 返回搜尋結果</a>');
    out.push('<h1>關於本站</h1>');
    out.push(
      // manifest, not rows.length: rows is the in-memory JSON array, which is
      // empty whenever the catalogue is large enough to use the SQLite
      // backend — which is always, at 446,090. This read「收錄 0 項書刊」on
      // the live site.
      '<p><strong>義守書店</strong>（justbooks.store）是一個靜態書刊資料目錄，收錄 ' +
        fmt(manifest.totalBooks || rows.length) +
        ' 項書刊，全部瀏覽與搜尋均在瀏覽器內完成。資料來自香港及臺灣的公開書目。</p>'
    );

    if (dbFallbackReason) {
      out.push(
        '<p class="lede">本站備有供大型目錄使用的 SQLite 資料庫，但在此無法使用：' +
          escapeHtml(dbFallbackReason) +
          '。現改用同一批紀錄的 JSON 版本，所見資料同樣正確。</p>'
      );
    }

    // The same line the footer carries, repeated here because the footer is
    // unreachable on the browse view: the result list loads more as you scroll
    // and there are 446,090 records, so scrolling to the bottom never ends.
    // This page is finite, and it is where someone looks when something is
    // wrong.
    out.push('<h2>版本</h2>');
    out.push('<p class="buildblock"><code id="about-build">…</code></p>');
    out.push('<p class="muted">最近的資料庫查詢及耗時（供回報問題用）：</p>');
    out.push('<pre class="timings" id="about-timings">—</pre>');
    out.push(
      '<p class="muted">上方第一段為資料庫檔名（含內容雜湊）、製作日期、' +
        '實際使用的後端（<code>sqlite</code> 或 <code>json shards</code>），' +
        '以及 Service Worker 的快取名稱。回報問題時請一併附上。</p>'
    );

    out.push(creditsHtml());

    out.push('<h2>資料如何整理</h2>');
    out.push(
      '<p>目錄紀錄採用 ISBD 標點，因此<em>「正書名 : 副題 = 並列書名 / 責任者說明」</em>會拆分為獨立欄位。ISBN、定價、頁數與尺寸皆從自由文本中解析。兩個欄位標示為<span class="derived">推算</span>：內容簡介由目錄欄位組成（原始資料沒有簡介），版權一行則為出版者加出版年份。</p><p>目錄分中英文兩冊出版，不少英文紀錄以並列書名記載中文書名。本站以中文書名為主，另一語言的書名顯示於其下。</p>'
    );

    out.push('<h2>重複紀錄</h2>');
    out.push(
      '<label class="switch"><input type="checkbox" id="grouping-toggle"' + (grouping ? ' checked' : '') + '> 相同的書目共用一張卡片</label>'
    );
    // Counted by the build with the same function the grid folds with, so a
    // rebuild cannot leave this paragraph quoting last month's catalogue.
    var dup = manifest.duplicates;
    out.push(
      '<p style="margin-top:8px">同一本書在目錄中可能有多於一筆紀錄' +
        (dup && dup.records
          ? '：全目錄 ' + fmt(manifest.totalBooks || 0) + ' 筆紀錄中，有 ' + fmt(dup.records) +
            ' 筆的 ISBN、書名、副題及出版年份完全相同，分屬 ' + fmt(dup.books) + ' 本書'
          : '') +
        '。瀏覽時這些紀錄共用一張卡片，卡片上註明「另有 N 筆相同書目」。</p>'
    );
    out.push(
      '<p>只在四項全部相同時才合併。套書各冊共用一個 ISBN（《民間私藏臺灣宗教資料彙編》34 冊同一書號，冊次寫在副題），' +
        '而同一個 ISBN 也可能有不同的書名著錄（<em>牛／Niu</em>、<em>吳煦斌／Wu Xubin</em>），兩者都有人搜尋。' +
        '這些紀錄一概各自顯示，不作取捨。關閉此選項後，每筆紀錄各佔一張卡片。</p>'
    );

    out.push('<h2>封面圖片</h2>');
    out.push(
      '<p>原始紀錄並不包含封面。封面已於製作資料時逐一以 ISBN 向 Google Books 查證' +
        (manifest.coversFound ? '，當中 ' + fmt(manifest.coversFound) + ' 項找到封面' : '') +
        '，其餘自動生成，瀏覽時不會再逐本查詢。英文書的封面則直接由 <a href="https://openlibrary.org/" rel="noreferrer">Open Library</a> 載入，未能載入時以自動生成的封面代替。香港出版的書刊大多未被掃描收錄：本目錄以上市公司年報、教科書及政府刊物為主，Open Library 幾乎沒有香港 ISBN，而有收錄的網上書店則拒絕程式存取。</p>'
    );
    out.push('</div>');

    el.about.innerHTML = out.join('');
    renderBuildId(); // the node above only exists once this is in the DOM
    var t = document.getElementById('about-timings');
    if (t) t.textContent = timingSummary();
    var group = document.getElementById('grouping-toggle');
    group.addEventListener('change', function () {
      grouping = group.checked;
      localStorage.setItem('grouping', grouping ? 'on' : 'off');
      // route() re-renders the grid on the way back to it, which resets this
      // anyway; dropped here so nothing can fold against the old setting in
      // between.
      shown = new Map();
      renderAbout();
    });
    document.title = '資料說明 — 義守書店';
  }

  /**
   * Who the catalogue's data comes from.
   *
   * Not optional, and not the place to economise: DATA.GOV.HK's terms ask for
   * the source to be identified, its ownership acknowledged and the
   * government, the organisation and DATA.GOV.HK attributed, and Taiwan's
   * Open Government Data License counts as never granted where the statement
   * in its appendix is missing. Open Library's records are ODC-BY.
   */
  function creditsHtml() {
    // The years held, from the manifest, so a new one is credited on arrival.
    function years(prefix) {
      var held = manifest.datasets
        .map(function (d) { return (new RegExp('^' + prefix + '-(\\d{4})$').exec(d.id) || [])[1]; })
        .filter(Boolean)
        .sort();
      if (!held.length) return '';
      return held[0] === held[held.length - 1] ? held[0] : held[0] + '–' + held[held.length - 1];
    }
    function a(url, text) {
      return '<a href="' + url + '" rel="noreferrer">' + text + '</a>';
    }
    return (
      '<h2>資料來源</h2>' +
      '<ul class="credits">' +
      '<li><strong>香港</strong>：康樂及文化事務署書刊註冊組（香港公共圖書館）' + years('hkpl') +
        ' 年「香港印刷書刊目錄」，經' + a('https://data.gov.hk/en-data/dataset/hk-lcsd-lib-lib-bro', '「資料一線通」DATA.GOV.HK') +
        ' 發佈。資料的知識產權屬香港特別行政區政府及有關機構所有，按' +
        a('https://data.gov.hk/en/terms-and-conditions', '使用條款') + '使用。</li>' +
      '<li><strong>臺灣</strong>：國家圖書館國際標準書號中心 ' + years('ncl') +
        ' 年' + a('https://data.gov.tw/dataset/6730', '「臺灣出版新書預告書訊」') +
        '。此開放資料依政府資料開放授權條款 (Open Government Data License) 進行公眾釋出，' +
        '使用者於遵守本條款各項規定之前提下，得利用之。政府資料開放授權條款：' +
        a('https://data.gov.tw/license', 'https://data.gov.tw/license') + '</li>' +
      '<li>國家圖書館館藏書目資訊，及全國圖書書目資訊網（NBINet）圖書聯合目錄。</li>' +
      '<li>' + a('https://openlibrary.org/', 'Open Library') + '（Internet Archive）的香港書刊紀錄、英文書資料及英文書封面，' +
        a('https://openlibrary.org/developers/licensing', '授權說明') + '。</li>' +
      '<li>' + a('https://3ook.com/', '3ook.com') + '、' +
        a('https://kubrick.com.hk/kubrick-publication.html', 'Kubrick') + ' 及' +
        a('https://www.btproduct.com/', '突破出版社') + '的書目。</li>' +
      '</ul>'
    );
  }

  /* ---------------- helpers ---------------- */

  function updateChrome() {
    el.footer.innerHTML =
      fmt(manifest.totalBooks || 0) +
      ' 項紀錄 · 製作於 ' +
      escapeHtml(String(manifest.generatedAt || '').slice(0, 10)) +
      ' · <a href="#/about">資料說明及來源</a>' +
      ' · <a href="/privacy">私隱政策</a>' +
      '<span class="build" id="build-id"></span>';

    renderBuildId();
  }

  /**
   * Which build this page is actually running.
   *
   * Not vanity — a diagnostic. The site is three things deployed separately:
   * the page, the manifest, and a 467 MiB database in R2 whose object name
   * carries its content hash. A service worker sits in front of all of it. So
   * "I deployed a fix and it is still broken" has several possible meanings,
   * and they are indistinguishable from the outside: a stale page, a stale
   * manifest pointing at the previous database, or a fix that simply did not
   * work.
   *
   * This says which database the page is querying, and which service worker
   * cache is answering for it. If the object name here does not match the one
   * the build printed, a reload is the whole problem.
   */
  function renderBuildId() {
    // Both places, because the footer cannot be reached while browsing.
    var nodes = [document.getElementById('build-id'), document.getElementById('about-build')]
      .filter(Boolean);
    if (!nodes.length) return;
    var node = {
      set textContent(v) { nodes.forEach(function (n) { n.textContent = v; }); },
      set title(v) { nodes.forEach(function (n) { n.title = v; }); },
    };

    var file = manifest.db && manifest.db.url ? manifest.db.url.split('/').pop() : '';
    // Production names carry the content hash — books-4f71445f.db — and the
    // hash alone is the useful part. A local build is plain books.db, which
    // has nothing to shorten, so it is shown whole rather than mangled into
    // the word "books".
    var hashed = /^books-([0-9a-f]{6,})\.db$/.exec(file);
    var object = hashed ? hashed[1] : file;
    var built = String((manifest.db && manifest.db.builtAt) || manifest.generatedAt || '').slice(0, 10);

    // Which backend is actually answering. This is the important one: when the
    // SQLite database cannot be used the app falls back to loading every index
    // shard — 109 files, 90 MB — and says so only on the About page. From the
    // outside that is indistinguishable from a slow database, and it is the
    // difference between a filter taking half a second and taking minutes.
    var backend = !sourcePrepared
      ? '…'
      : source === JsonSource ? 'json shards' : source === ApiSource ? 'api' : 'sqlite';

    var parts = [];
    if (object) parts.push('db ' + object);
    if (built) parts.push(built);
    parts.push(backend);

    function paint(worker) {
      node.textContent = parts.concat(worker ? ['sw ' + worker] : []).join(' · ');
      node.title =
        'Database object: ' + (file || '(none — reading the JSON shards)') +
        '\nBuilt: ' + built +
        '\nBackend: ' + backend +
        (dbFallbackReason ? ' — ' + dbFallbackReason : '') +
        '\nService worker: ' + (worker || 'not controlling this page') +
        '\n\nIf these look old, reload. The worker name matches the database hash.' +
        '\n"json shards" means the database could not be used and everything is' +
        '\nbeing read from 90 MB of JSON instead, which is very much slower.';
    }

    paint('');
    // The cache name is stamped with the database hash at build time, so the
    // two agreeing is proof the page, the manifest and the worker are one
    // build.
    if (navigator.serviceWorker && navigator.serviceWorker.controller && window.caches) {
      caches.keys().then(function (keys) {
        var mine = keys.filter(function (k) { return k.indexOf('jimbocho-') === 0; })[0] || '';
        paint(mine.replace('jimbocho-', ''));
      }).catch(function () {});
    }
  }

  function datasetById(id) {
    return manifest.datasets.filter(function (d) { return d.id === id; })[0] ||
      (window.Market && id === Market.COMMUNITY_DATASET.id ? Market.COMMUNITY_DATASET : undefined);
  }

  // The Hong Kong catalogue is Chinese and English only; the Taiwan feed adds
  // the language a translation was written in, so the facet is no longer a
  // two-value one.
  var LANGUAGE_NAMES = {
    zh: '中文',
    en: '英文',
    ja: '日文',
    ko: '韓文',
    fr: '法文',
    de: '德文',
    es: '西班牙文',
    vi: '越南文',
    th: '泰文',
    id: '印尼文',
  };

  /**
   * The library catalogue worth searching depends on where the book was
   * registered: a Taiwanese ISBN application is not in Hong Kong's public
   * library, and sending a reader there finds nothing.
   */
  function catalogueLink(book) {
    // A grid row carries the dataset as `_ds`; a full record, which is what
    // the detail view has, carries it as `dataset`.
    var dataset = datasetOf(book.dataset || book._ds);
    var region = dataset && dataset.region;
    if (region === 'Taiwan' || /臺灣|台灣/.test(String(region || ''))) {
      return link(
        'https://isbn.ncl.edu.tw/NEW_ISBNNet/main_DisplayBookList.php?Pfile=&FM=1&Ptype=001&searchtext=' +
          encodeURIComponent(book.title || ''),
        '全國新書資訊網'
      );
    }
    return link(
      'https://www.hkpl.gov.hk/en/search?q=' + encodeURIComponent(book.title || ''),
      '香港公共圖書館'
    );
  }

  function datasetOf(id) {
    if (!manifest || !manifest.datasets) return null;
    for (var i = 0; i < manifest.datasets.length; i++) {
      if (manifest.datasets[i].id === id) return manifest.datasets[i];
    }
    if (window.Market && id === Market.COMMUNITY_DATASET.id) return Market.COMMUNITY_DATASET;
    return null;
  }

  function languageName(code) {
    return LANGUAGE_NAMES[code] || code || '';
  }

  function displayName(facet, value) {
    return facet.name ? facet.name(value) : value;
  }

  function backHref() {
    var params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.sort !== 'relevance') params.set('sort', state.sort);
    Object.keys(state.filters).forEach(function (key) {
      var set = state.filters[key];
      if (set && set.size) params.set(key, [...set].join('|'));
    });
    var qs = params.toString();
    return '#/' + (qs ? '?' + qs : '');
  }

  function searchHref(term) {
    return '#/?q=' + encodeURIComponent(term);
  }

  function link(href, text) {
    return '<a class="btn" href="' + escapeAttr(href) + '" target="_blank" rel="noreferrer">' + escapeHtml(text) + ' ↗</a>';
  }

  function money(amount, currency) {
    try {
      return new Intl.NumberFormat('en-HK', { style: 'currency', currency: currency || 'HKD' }).format(amount);
    } catch (err) {
      return (currency || '') + ' ' + amount;
    }
  }

  function fmt(n) {
    return Number(n || 0).toLocaleString('en-US');
  }


  function titleCase(text) {
    return String(text).charAt(0).toUpperCase() + String(text).slice(1);
  }

  function highlight(text, terms) {
    var safe = escapeHtml(text);
    if (!terms || !terms.length) return safe;
    terms.forEach(function (term) {
      if (term.length < 1) return;
      var re = new RegExp('(' + term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
      safe = safe.replace(re, '<mark>$1</mark>');
    });
    return safe;
  }

  function escapeHtml(text) {
    return String(text === undefined || text === null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function escapeAttr(text) {
    return escapeHtml(text).replace(/'/g, '&#39;');
  }

  function hash(text) {
    var h = 0;
    for (var i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
    return h;
  }

  /**
   * The result count belongs beside 篩選 on a narrow screen and beside the
   * sort control on a wide one. It is moved rather than duplicated, so
   * there is only ever one element to write the number into — `el.count`
   * keeps pointing at the same node wherever it lands.
   */
  function initCountPlacement() {
    var head = document.getElementById('browse-head');
    var toolbar = document.querySelector('.toolbar');
    if (!head || !toolbar || !el.count || !window.matchMedia) return;
    var narrow = window.matchMedia('(max-width: 900px)');

    function place() {
      if (narrow.matches) {
        if (el.count.parentNode !== head) head.appendChild(el.count);
      } else if (el.count.parentNode !== toolbar) {
        toolbar.insertBefore(el.count, toolbar.firstChild);
      }
    }
    place();
    if (narrow.addEventListener) narrow.addEventListener('change', place);
    else if (narrow.addListener) narrow.addListener(place);
  }

  /**
   * The controls take a bite out of the search box on a narrow screen, which left
   * the full placeholder cut off mid-word. Shorter wording there instead.
   */
  function initSearchPlaceholder() {
    if (!el.q || !window.matchMedia) return;
    var narrow = window.matchMedia('(max-width: 900px)');
    var long = el.q.getAttribute('placeholder');
    var short = '搜尋書名、著者、ISBN…';

    function apply() {
      el.q.setAttribute('placeholder', narrow.matches ? short : long);
    }
    apply();
    if (narrow.addEventListener) narrow.addEventListener('change', apply);
    else if (narrow.addListener) narrow.addListener(apply);
  }

  /**
   * 'light', 'dark', or '' to follow the device. Chosen in 我的帳戶, so it
   * only counts while signed in: a signed-out reader has no way to reach the
   * setting, and must not be left in a theme they cannot change.
   */
  function chosenTheme() {
    if (!(window.Market && Market.account())) return '';
    var theme = localStorage.getItem('theme');
    return theme === 'dark' || theme === 'light' ? theme : '';
  }

  window.Theme = {
    get: chosenTheme,
    set: function (theme) {
      localStorage.setItem('theme', theme);
      applyTheme();
    },
    apply: applyTheme,
  };

  function applyTheme() {
    var theme = chosenTheme();
    if (theme === 'dark' || theme === 'light') document.documentElement.setAttribute('data-theme', theme);
    else document.documentElement.removeAttribute('data-theme');
    syncThemeColor(theme);
  }

  /**
   * Keep the status-bar / title-bar colour matched to the top bar. It matters
   * once the app is installed, where that strip is part of the window rather
   * than part of the browser.
   *
   * Two media-scoped <meta theme-color> tags cover the system-driven case with
   * no script at all. A browser uses the first one whose media matches, so the
   * only way to express "the visitor overrode the system" is to give both tags
   * the same colour; clearing the override puts each back to its own.
   */
  var THEME_COLOR = { light: '#f9f9f9', dark: '#131313' };

  function syncThemeColor(theme) {
    var light = document.getElementById('tc-light');
    var dark = document.getElementById('tc-dark');
    if (!light || !dark) return;
    // The loading screen is dark in either theme; it asks again when it ends.
    if (document.documentElement.classList.contains('splash')) {
      document.addEventListener('splashend', function () {
        syncThemeColor(chosenTheme());
      }, { once: true });
      return;
    }
    var forced = theme === 'dark' || theme === 'light' ? THEME_COLOR[theme] : null;
    light.setAttribute('content', forced || THEME_COLOR.light);
    dark.setAttribute('content', forced || THEME_COLOR.dark);
  }

  function setViewButtons() {
    document.querySelectorAll('.viewtoggle button').forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.view === state.view);
    });
  }

  function showSkeleton() {
    var frag = document.createDocumentFragment();
    for (var i = 0; i < 18; i++) {
      var card = document.createElement('div');
      card.className = 'card';
      var cover = document.createElement('div');
      cover.className = 'cover skeleton';
      var line = document.createElement('div');
      line.className = 'skeleton';
      line.style.height = '13px';
      card.appendChild(cover);
      card.appendChild(line);
      frag.appendChild(card);
    }
    el.grid.appendChild(frag);
  }
  // Started here, not above: the objects init() touches are assigned as it
  // reads down the file, so calling earlier finds them undefined.
  init();
})();
