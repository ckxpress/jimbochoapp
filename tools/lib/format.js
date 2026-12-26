'use strict';

/**
 * What a record is a copy of: 紙本, EPUB, PDF and so on. Shared by the Worker,
 * the database builder and tools/lib/editions.js, which joins the formats of
 * one book.
 *
 * No source has a column for it, but most say it somewhere: a word after the
 * ISBN, Taiwan's 裝訂, or a page count and a height in centimetres. A record
 * that says nothing gets '' here, and the site calls it 紙本 (ASSUMED).
 */
var BookFormat = (function () {
  // k, 26 Dec 2026: a record that does not say is a printed book.
  var ASSUMED = '紙本';

  // The first that fits wins: a paperback with a CD is a paperback, and the
  // exact kinds of ebook come before ebooks.
  var WORDS = [
    ['紙本', /[平精線]裝|平装|精装/],
    ['有聲書', /有聲|audio|mp3|m4a|\bwav\b/i],
    ['EPUB', /e-?pub(?!l)/i],
    ['PDF', /pdf/i],
    ['電子書', /電子|線上|網路版|html|e-?book|electronic|online|kindle|mobi|\be-?isbn/i],
    ['光碟', /^(cd|dvd|vcd|光碟|數位影音光碟)/i],
    ['紙本', /[膠軟硬盒]裝|經摺|活頁|裝幀|騎馬釘|穿線|蝴蝶裝|紙本|單張|印刷|pbk|hbk|hb\b|pb\b|paper|hard|soft|cloth|bound|spiral|loose-?leaf|stapled|print|case|board (book|page)/i],
  ];
  var TAPE = /(^|\s)(sound |audio|video ?)?cassettes?\b/i;
  var DISC = /^\s*[\d一二三四五六七八九十]+\s*(張|片|audio|video|sound|computer|UHD)?[ -]*(CD|DVD|VCD|BD|disc|[^;；+＋附頁面冊]*(CD|DVD|VCD|BD|光碟|唱片|影碟))/i;
  var ONLINE = /online resource|電子資源|線上資源|electronic resource/i;
  var EXTENT = /\d\s*\]?\s*(cm|公分|厘米|頁|面|葉|冊|(unnumbered )?pages?\b|p\b|v\b|volumes?\b|leaves)|^(冊|v\.|volumes)|paging|unpaged/i;

  function named(text) {
    for (var i = 0; text && i < WORDS.length; i++) if (WORDS[i][1].test(text)) return WORDS[i][0];
    return '';
  }

  /** `row` has the record's title, isbn and dataset, `doc` its other details. */
  function of(row, doc) {
    doc = doc || {};
    var said = '';
    // Of several ISBNs, the first is the one this record goes by.
    (doc.isbns || []).some(function (entry) {
      if (row.isbn && entry.isbn13 !== row.isbn && entry.isbn10 !== row.isbn) return false;
      said = named(entry.qualifier);
      return !!said;
    });
    if (said) return said;

    var notes = doc.notes || '';
    var binding = /(?:^|；)裝訂：([^；]*)/.exec(notes);
    said = named(binding && binding[1]);
    var kind = /^(數位平台電子書|電子書|有聲出版品)/.exec(notes);
    if (kind && (!said || said === '紙本')) return named(kind[1]);
    if (said) return said;

    var tail = /[\s(（\[](epub|pdf)\s*[)）\]]?$/i.exec(row.title || '');
    if (tail) return tail[1].toUpperCase();

    var extent = (doc.physical && doc.physical.raw) || '';
    if (ONLINE.test(extent)) return '電子書';
    if (DISC.test(extent)) return '光碟';
    if (TAPE.test(extent) && !/book/i.test(extent)) return /video/i.test(extent) ? '錄影帶' : '錄音帶';
    // 3ook.com sells nothing but ebooks, and does not say of which kind.
    if (row.dataset === '3ook') return /有聲/.test(row.title || '') ? '有聲書' : '電子書';
    return EXTENT.test(extent) ? '紙本' : '';
  }

  /**
   * A record's format, helped by the other records with its ISBN: an ISBN
   * belongs to one format of a book. Theirs count only if they agree. 電子書
   * is no help, since 3ook.com often lists an ebook under the printed book's.
   */
  function settle(own, others) {
    if (own && own !== '電子書') return own;
    var kinds = others.filter(function (f, i) { return f && f !== '電子書' && others.indexOf(f) === i; });
    if (kinds.length !== 1) return own;
    return !own || kinds[0] === 'EPUB' || kinds[0] === 'PDF' ? kinds[0] : own;
  }

  /* Of printed books: a hardback, one of several ways a paperback is sold
     (signed, first run, with a gift), or a plain paperback. */
  function binding(text) {
    if (/限定|限量|特裝|特典|首刷|簽名|親簽|典藏|珍藏|紀念|豪華|獨家|毛邊/.test(text || '')) return 'special';
    if (/精裝|精装|hardback|hardcover|hard ?bound|casebound|\bh[bc]\b|\bhbk/i.test(text || '')) return 'hard';
    return /平裝|平装|pbk|paperback|softcover|\bpb\b/i.test(text || '') ? 'soft' : '';
  }

  /** A record's own binding, as binding() names it. */
  function bindingOf(row, doc) {
    doc = doc || {};
    var entry = (doc.isbns || []).filter(function (e) { return !row.isbn || e.isbn13 === row.isbn; })[0];
    var tw = /(?:^|；)裝訂：([^；]*)/.exec(doc.notes || '');
    return binding(((entry && entry.qualifier) || '') + ' ' + ((tw && tw[1]) || ''));
  }

  /**
   * Every ISBN a record gives, as { isbn, format, note }: some name the
   * paperback, the hardback and the ebook in one record. `own` is the format
   * settled for the record itself, `note` what the source calls it.
   */
  function isbnsOf(row, doc, own) {
    var seen = {};
    var tw = /(?:^|；)裝訂：([^；]*)/.exec((doc && doc.notes) || '');
    var list = ((doc && doc.isbns) || []).filter(function (e) { return e.isbn13; });
    if (row.isbn && !list.some(function (e) { return e.isbn13 === row.isbn; })) list = [{ isbn13: row.isbn }].concat(list);
    return list.filter(function (e) {
      if (seen[e.isbn13]) return false;
      return (seen[e.isbn13] = true);
    }).map(function (e) {
      var mine = e.isbn13 === row.isbn;
      var format = named(e.qualifier) || (mine && own) || ASSUMED;
      var note = e.qualifier || (mine && tw && tw[1]) || '';
      return { isbn: e.isbn13, format: format, note: note.toUpperCase() === format ? '' : note };
    });
  }

  /** Lowest first: the paperback leads, then other printed books, then ebooks. */
  function rank(entry) {
    if (!entry.isbn) return 10;
    if (entry.format !== '紙本') {
      var at = ['EPUB', 'PDF', '電子書', '有聲書'].indexOf(entry.format);
      return at < 0 ? 9 : 4 + at;
    }
    // The number of the set a book belongs to is not the book's.
    if (/\bset\b|套|^全.*[冊集]|附件/.test(entry.note)) return 3.5;
    return { soft: 0, '': 1, special: 2, hard: 3 }[binding(entry.note)];
  }

  /**
   * What tells one printed edition from another on a card: "精裝 · 第二版".
   * '' for a first edition in paperback, which is what a card without one is.
   */
  function editionOf(row, doc) {
    var said = String((doc && doc.edition) || '').trim();
    if (/^(初版.*|第?[一1]版.*|1st ed\.?|first ed(ition|\.)?)$/i.test(said)) said = '';
    var hard = bindingOf(row, doc) === 'hard' && !/精裝|hard/i.test(said) ? '精裝' : '';
    return [hard, said].filter(Boolean).join(' · ');
  }

  return { of: of, settle: settle, editionOf: editionOf, bindingOf: bindingOf, isbnsOf: isbnsOf, rank: rank, ASSUMED: ASSUMED };
})();

module.exports = BookFormat;
