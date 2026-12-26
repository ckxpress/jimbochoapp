'use strict';

/**
 * One entry for a book and all its formats, for a search result, a list or
 * its page. Shared by the Worker and the database builder, so that a
 * precomputed card is the one search would answer.
 */

const BookUrl = require('../../site/book-url.js');
const BookFormat = require('./format.js');

// What the leading format may lack and the others have. Not the year, the
// price or the category, which are each format's own.
const FILL = ['authors', 'cover', 'series', 'language'];

/**
 * `units` are the book's formats, the lead first, each a list of the records
 * that share an ISBN, its representative first (site/book-url.js). `docOf`
 * gives a record's other details, or nothing.
 *
 * Returns the lead's row with
 *   format     what it is a copy of
 *   edition    which edition, unless it is an ordinary first one
 *   show_isbn  the ISBN to show: the paperback's, if there is one
 *   isbns      [{ isbn, format, note }] of every format, the paperback first
 *   ids        every record in it
 */
function cardOf(units, docOf) {
  const row = BookUrl.combine(units[0]);
  const isbns = [];
  for (const records of units) {
    const own = records.map((r) => BookFormat.of(r, docOf(r)));
    const format = BookFormat.settle(own[0], own) || BookFormat.ASSUMED;
    for (const r of records) {
      const given = BookFormat.isbnsOf(r, docOf(r), format);
      if (!given.length) given.push({ isbn: '', format, note: '' });
      for (const e of given) {
        const had = isbns.find((x) => (e.isbn ? x.isbn === e.isbn : x.format === e.format));
        if (!had) isbns.push(e);
        else if (!had.note && e.isbn && e.format === had.format) had.note = e.note;
      }
    }
    if (records === units[0]) continue;
    const other = BookUrl.combine(records);
    for (const k of FILL) if (!row[k] && other[k]) row[k] = other[k];
  }
  // An entry without an ISBN says nothing once its format is listed with one.
  const list = isbns
    .filter((e) => e.isbn || !isbns.some((x) => x.isbn && x.format === e.format))
    .sort((a, b) => BookFormat.rank(a) - BookFormat.rank(b));
  return {
    ...row,
    format: list[0].format,
    edition: units[0].map((r) => BookFormat.editionOf(r, docOf(r))).find(Boolean) || '',
    show_isbn: list[0].isbn,
    isbns: list,
    ids: units.flat().map((r) => r.id),
  };
}

module.exports = { cardOf };
