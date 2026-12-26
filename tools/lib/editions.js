'use strict';

/**
 * Which books are one book in several formats: the paperback, the hardback,
 * the EPUB and the PDF, each registered under an ISBN of its own. The site
 * shows them as one, led by the paperback.
 *
 * Records that share an ISBN are already one book (site/book-url.js). This
 * joins those books to each other when everything known about them agrees:
 *
 *   - the title and subtitle, but for punctuation, width and capitals
 *   - the publisher, under any of its spellings (tools/publishers/names.js),
 *     or an author where a record names no publisher
 *   - the edition, where both give one
 *   - an author, where both give one
 *   - the year, within one, unless both the author and the edition match
 *
 * and only across formats, a special edition (首刷限定版, 特裝版) not being one
 * where the ordinary one exists. Two paperbacks with two ISBNs stay two books: they
 * are as often two volumes or a new edition as a reprint. When an ebook would
 * fit more than one printed book it joins the one of its own year and edition,
 * or none.
 *
 * A reprint registered without an ISBN joins the printed book it repeats: the
 * same title, publisher and author, and the same number of pages. The Hong Kong
 * list gives such printings a month at the end of the subtitle.
 *
 * Used by tools/d1/editions.js, build-sqlite.js and build-pages.js.
 * Test: npm run test:editions
 */

const fs = require('fs');
const path = require('path');
const BookUrl = require('../../site/book-url.js');
const BookFormat = require('./format.js');
const { mainNames, registrant } = require('../publishers/names.js');

const DATA = path.join(__dirname, '..', '..', 'site', 'data');

const fold = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}+#]/gu, '').replace(/臺/g, '台');

/** Without the "= English title" and "(EPUB)" some sources put in the title. */
const plain = (title) => String(title || '')
  .replace(/\s*[(（\[]?\s*(epub|pdf|電子書|電子版|有聲書)\s*[)）\]]?\s*$/i, '')
  .replace(/([㐀-鿿].*?)\s*[=＝].*$/, '$1');

const titleKeys = (r) => {
  const title = plain(r.title);
  const keys = [fold(title + plain(r.subtitle))];
  // "書名= English" with the rest of the English title as its subtitle.
  if (title !== r.title && /^[^㐀-鿿\d]+$/.test(r.subtitle)) keys.push(fold(title));
  return keys;
};

const NUMBERS = { 初: '1', 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9', 十: '10' };
/** "初版", "第1版", "1版" and "1st ed." alike. '' when it is not a number. */
function editionKey(text) {
  const t = fold(text);
  const m = /(\d+)(?:版|st|nd|rd|th)/.exec(t) || /([初一二三四五六七八九十])版/.exec(t);
  return m ? NUMBERS[m[1]] || m[1] : t;
}

/** What the rules need of a record as the importers write it. */
function digest(rec) {
  const row = { id: rec.id, dataset: rec.dataset, title: rec.title, parallelTitle: rec.parallelTitle || '', subtitle: rec.subtitle || '', isbn: rec.isbn || '' };
  return {
    ...row,
    format: BookFormat.of(row, rec),
    binding: BookFormat.bindingOf(row, rec),
    publisher: rec.publisher || '',
    year: Number(rec.year) || 0,
    edition: editionKey(rec.edition),
    authors: (rec.authors || []).map((a) => fold(a.display || a.name)).filter((a) => a.length > 1),
    pages: (rec.physical && Number(rec.physical.pages)) || 0,
    isbns: (rec.isbns || []).map((e) => e.isbn13).filter(Boolean),
  };
}

/** Every record of the catalogue in git, digested. */
function readCatalogue(manifest) {
  const out = [];
  for (const ds of manifest.datasets) {
    for (const file of ds.files.full) {
      for (const rec of JSON.parse(fs.readFileSync(path.join(DATA, file), 'utf8'))) out.push(digest({ ...rec, dataset: rec.dataset || ds.id }));
    }
  }
  return out;
}

/** The records of one book: what the page at one address combines. */
function unitOf(records) {
  const first = (k) => (records.find((r) => r[k]) || {})[k] || '';
  const format = BookFormat.settle(records[0].format, records.map((r) => r.format));
  const paper = !format || format === '紙本';
  return {
    id: records[0].id,
    isbn: records[0].isbn,
    kind: paper ? 'paper:' + (first('binding') || 'soft') : format,
    stated: !!format,
    keys: [...new Set(records.flatMap(titleKeys).filter(Boolean))],
    publishers: records.map((r) => r.publisher).filter(Boolean),
    year: first('year') || 0,
    edition: first('edition'),
    pages: first('pages') || 0,
    printing: fold(plain(records[0].title) + plain(records[0].subtitle).replace(/[.\s]*\d{4}\s*年(\s*\d{1,2}\s*月)?\s*$/, '')),
    authors: [...new Set(records.flatMap((r) => r.authors))],
  };
}

const KINDS = ['paper:soft', 'paper:hard', 'paper:special', 'EPUB', 'PDF', '電子書', '有聲書'];

const alike = (a, b) => a === b || (a.length > 2 && b.includes(a)) || (b.length > 2 && a.includes(b));

function agree(a, b) {
  const people = a.authors.some((x) => b.authors.some((y) => alike(x, y)));
  if (a.authors.length && b.authors.length && !people) return false;
  if (!(a.mains.some((m) => b.mains.includes(m)) || (people && (!a.mains.length || !b.mains.length)))) return false;
  if (a.edition && b.edition && a.edition !== b.edition) return false;
  if (!a.year || !b.year || Math.abs(a.year - b.year) <= 1) return true;
  return people && !!a.edition && a.edition === b.edition;
}

/** Joins units that share a title. Each group is [lead, ...others]. */
function join(units) {
  if (units.some((u) => /soft|hard/.test(u.kind))) units = units.filter((u) => u.kind !== 'paper:special');
  const order = (u) => KINDS.indexOf(u.kind) * 4 + (u.isbn ? 0 : 2) + (u.stated ? 0 : 1);
  const groups = [];
  for (const u of units.slice().sort((a, b) => order(a) - order(b) || (a.id < b.id ? -1 : 1))) {
    let fits = groups.filter((g) => !g.some((m) => m.kind === u.kind) && g.every((m) => agree(m, u)));
    if (fits.length > 1) fits = fits.filter(([lead]) => lead.year === u.year && lead.edition === u.edition);
    if (fits.length === 1) fits[0].push(u);
    else groups.push([u]);
  }
  return groups.filter((g) => g.length > 1);
}

/** Adds to `leads` each reprint without an ISBN that repeats just one book. */
function joinReprints(units, leads) {
  const paper = units.filter((u) => u.kind.startsWith('paper:') && u.pages && u.authors.length && u.mains.length);
  const keyOf = (u) => u.printing + '|' + u.pages;
  const printed = new Map();
  for (const u of paper) {
    if (!u.isbn) continue;
    if (!printed.has(keyOf(u))) printed.set(keyOf(u), []);
    printed.get(keyOf(u)).push(u);
  }
  for (const u of paper) {
    if (u.isbn || leads.has(u.id)) continue;
    const fits = (printed.get(keyOf(u)) || []).filter((b) => b.mains.some((m) => u.mains.includes(m)) &&
      b.authors.some((x) => u.authors.some((y) => alike(x, y))) && Math.abs(b.year - u.year) <= 2);
    if (fits.length !== 1) continue;
    const lead = leads.get(fits[0].id) || fits[0].id;
    leads.set(lead, lead);
    leads.set(u.id, lead);
  }
}

/**
 * {
 *   leads: book -> the book that leads it, both by the id of the record that
 *          represents them; leads are in it too, under themselves
 *   extra: [isbn, id] for ISBNs only a record's details give, so that a search
 *          for one can find it
 * }
 */
function editions(records) {
  const byIsbn = new Map();
  const books = [];
  const publishers = new Map();
  for (const r of records) {
    const isbn = BookUrl.isbnOf(r);
    if (!isbn) books.push([r]);
    else if (byIsbn.has(isbn)) byIsbn.get(isbn).push(r);
    else byIsbn.set(isbn, [r]);
    if (!r.publisher) continue;
    if (!publishers.has(r.publisher)) publishers.set(r.publisher, { n: 0, ranges: new Set() });
    const p = publishers.get(r.publisher);
    p.n++;
    const range = registrant(r.isbn);
    if (range) p.ranges.add(range);
  }
  for (const shared of byIsbn.values()) books.push(...BookUrl.books(shared));
  const main = mainNames(publishers, new Map());

  const byTitle = new Map();
  const units = [];
  for (const records of books) {
    const u = unitOf(records);
    if (!KINDS.includes(u.kind)) continue; // a disc or a tape is not the book
    u.mains = [...new Set(u.publishers.map((p) => main.get(p) || p))];
    units.push(u);
    for (const key of u.keys) {
      if (!byTitle.has(key)) byTitle.set(key, []);
      byTitle.get(key).push(u);
    }
  }

  const leads = new Map();
  for (const named of byTitle.values()) {
    if (named.length < 2) continue;
    // A book already joined under another of its titles stays where it is.
    for (const [lead, ...others] of join(named.filter((u) => !leads.has(u.id)))) {
      for (const u of [lead, ...others]) leads.set(u.id, lead.id);
    }
  }

  joinReprints(units, leads);

  const extra = [];
  for (const r of records) for (const isbn of new Set(r.isbns)) if (!byIsbn.has(isbn)) extra.push([isbn, r.id]);
  return { leads, extra };
}

module.exports = { editions, digest, readCatalogue };
