/**
 * The address of a book: /isbn/<ISBN>, or /isbn/na<number> when the ISBN
 * cannot name it. One implementation for the browser, the Worker and the
 * build, because a link one of them writes must be a page the others know.
 *
 * Measured over 463,941 records (Dec 2026):
 *
 *   347,438 different ISBNs, 28,713 of them on more than one record;
 *    80,589 records have no ISBN at all.
 *
 * Nearly every shared ISBN is one book catalogued by several sources, often
 * under titles that do not match (with and without the volume, the subtitle or
 * the English title), so title comparison would split them wrongly. Those
 * records become one page.
 *
 * The exception is a set whose volumes all carry the set's one ISBN: 1,307
 * ISBNs, 6,827 books. They are told apart by where the titles differ. The
 * ISBN registries (hkpl-YYYY, ncl-YYYY) hold one record per registered
 * book, so two different titles for one ISBN *there* are two books. In the
 * library catalogues they are two librarians.
 *
 * The first volume of a set keeps the ISBN address and lists the others.
 */
(function (root) {
  'use strict';

  var REGISTRY = /^(hkpl|ncl)-\d{4}$/;
  var CJK = /[㐀-䶿一-鿿豈-﫿]/;
  // As site/dedupe.js: cataloguers punctuate the same title differently.
  var STRIP = /[\s　.．。,，、:：;；=＝/／\-－–—]+/g;

  function norm(s) {
    return String(s === null || s === undefined ? '' : s).replace(STRIP, '').toLowerCase();
  }

  /* Rows arrive as D1 holds them (parallel_title, dataset) or as the browser
     maps them (parallelTitle, _ds). */
  function datasetOf(row) { return row.dataset || row._ds || String(row.id).split(':')[0]; }

  function titleOf(row) {
    var parallel = row.parallel_title || row.parallelTitle || '';
    return !CJK.test(row.title || '') && CJK.test(parallel) ? parallel : row.title || '';
  }

  function nameOf(row) { return norm(titleOf(row)) + '|' + norm(row.subtitle); }

  /** The ISBN if it can be an address, or ''. */
  function isbnOf(row) {
    var isbn = String((row && row.isbn) || '');
    return /^\d{13}$/.test(isbn) ? isbn : '';
  }

  function byRank(a, b) {
    var ra = REGISTRY.test(datasetOf(a)) ? 0 : 1;
    var rb = REGISTRY.test(datasetOf(b)) ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }

  /**
   * Splits every record of one ISBN into books. Each book is a list of its
   * records, the one that represents it first; the first book is the one at
   * /isbn/<ISBN>.
   */
  function books(rows) {
    var sorted = rows.slice().sort(byRank);
    var out = [];
    var named = {};
    sorted.forEach(function (row) {
      if (!REGISTRY.test(datasetOf(row))) return;
      var name = nameOf(row);
      if (!named[name]) out.push(named[name] = []);
      named[name].push(row);
    });
    var isSet = out.length > 1;
    if (!out.length) out.push([]);
    sorted.forEach(function (row) {
      if (REGISTRY.test(datasetOf(row))) return;
      var home = named[nameOf(row)];
      // Someone adding a volume the registry lacks means that volume.
      if (!home && isSet && datasetOf(row) === 'community') out.push(home = []);
      (home || out[0]).push(row);
    });
    return out;
  }

  /** The records of the same book as `id`, given every record of its ISBN. */
  function sameBook(rows, id) {
    var all = books(rows);
    for (var i = 0; i < all.length; i++) {
      for (var j = 0; j < all[i].length; j++) {
        if (all[i][j].id === id) return { records: all[i], first: i === 0 };
      }
    }
    return null;
  }

  /* What the representing record lacks, from the others. Never the title: a
     registry's title says which volume it is, and a library's may not. */
  var FILL = ['authors', 'publisher', 'year', 'classification', 'series', 'cover', 'forsale'];

  /** One row for the book, in D1's column names. */
  function combine(records) {
    var out = Object.assign({}, records[0]);
    records.slice(1).forEach(function (r) {
      FILL.forEach(function (k) {
        if ((out[k] === null || out[k] === undefined || out[k] === '') && r[k]) out[k] = r[k];
      });
      if (typeof out.price !== 'number' && typeof r.price === 'number') {
        out.price = r.price;
        out.currency = r.currency;
      }
      if (!out.language || out.language === 'und') out.language = r.language || out.language;
    });
    return out;
  }

  /** An id as a path segment. ':' is legal there and far easier to read. */
  function encodeId(id) {
    return encodeURIComponent(id).replace(/%3A/g, ':');
  }

  /** The address for a key: an ISBN, na<number> or an id. */
  function at(key) { return '/isbn/' + key; }

  /** The key for a book's permanent number: na048213. It grows past 999,999. */
  function numberKey(n) { return 'na' + String(n).padStart(6, '0'); }

  /** The key in an address, still encoded, or null if it is not a book's.
   * /book/ is where books were on 22 Dec 2026. */
  function keyIn(pathname) {
    var m = /^\/(?:isbn|book)\/([^/]+)\/?$/.exec(pathname);
    return m ? m[1] : null;
  }

  /**
   * The best address a record alone can give. `path` is set by the search
   * API, and `vol` by the build on the later volumes of a set. An id always
   * works as an address: it leads on to the book's own.
   */
  function href(row) {
    return at(row.path || (!row.vol && isbnOf(row)) || encodeId(row.id));
  }

  function isbn13(s) {
    s = s.replace(/[\s-]/g, '').toUpperCase();
    if (/^\d{13}$/.test(s)) return s;
    if (!/^\d{9}[\dX]$/.test(s)) return '';
    var d = '978' + s.slice(0, 9);
    var sum = 0;
    for (var i = 0; i < 12; i++) sum += Number(d[i]) * (i % 2 ? 3 : 1);
    return d + ((10 - (sum % 10)) % 10);
  }

  /** What a key asks for: { isbn }, { number } or { id }. */
  function parse(key) {
    key = String(key || '');
    if (key.indexOf(':') !== -1) return { id: key };
    // b48213 is how na048213 was first written.
    var number = /^(?:na0*|b)([1-9]\d{0,14})$/i.exec(key);
    if (number) return { number: Number(number[1]) };
    var isbn = isbn13(key);
    return isbn ? { isbn: isbn } : { id: key };
  }

  var api = {
    isbnOf: isbnOf, books: books, sameBook: sameBook, combine: combine,
    encodeId: encodeId, at: at, numberKey: numberKey, keyIn: keyIn, href: href, parse: parse, titleOf: titleOf,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.BookUrl = api;
})(typeof window !== 'undefined' ? window : null);
