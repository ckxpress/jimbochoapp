'use strict';

/**
 * What a record is a copy of: 紙本, EPUB, PDF and so on, for telling apart
 * the entries one title has. Shared by the Worker and the database builder.
 *
 * No source has a column for it, but most say it somewhere: a word after the
 * ISBN, Taiwan's 裝訂, or a page count and a height in centimetres. A record
 * that says nothing gets '' and the site shows nothing, rather than a guess.
 */
var BookFormat = (function () {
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

  return { of: of, settle: settle };
})();

module.exports = BookFormat;
