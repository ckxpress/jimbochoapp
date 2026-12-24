#!/usr/bin/env node
/**
 * Plans adding the books select.mjs picked to D1, or taking them all out. The
 * plan is chunks of SQL in build/d1/sync, which tools/d1/sync.sh applies;
 * nothing is written to D1 here. Afterwards the counts need
 * `node tools/d1/sync.js <database> --facets`, applied the same way.
 *
 *   node tools/open-library/load.mjs <database> <books.ndjson> [how many]
 *   node tools/open-library/load.mjs <database> --remove
 *
 * `--against <file.db>` reads a SQLite file in D1's place, for a rehearsal.
 *
 * Only books the catalogue lacks are added, going by ISBN, so running it again
 * after a failure carries on where it stopped. "How many" is what D1 should
 * hold in the end, not how many more to add. Titles it holds already get the
 * link to their cover, where that is missing or has changed.
 *
 * Removing keeps any book a member has on a shelf, for sale or on a wish list,
 * or that an order is about.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import Outside from '../d1/outside.js';
import Remote from '../d1/remote.js';
import { BOOK_COLUMNS, bookRow, buildCommunityRecord, searchText } from '../../workers/search/record.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(ROOT, 'build', 'd1', 'sync');
const { DATASET, ROWID_BASE, ROWID_END } = Outside;

const args = process.argv.slice(2);
const at = args.indexOf('--against');
const against = at === -1 ? null : args.splice(at, 2)[1];
const [dbName, file, count] = args;
if (!file) {
  console.error('usage: node tools/open-library/load.mjs <database> <books.ndjson> [how many] | --remove');
  process.exit(2);
}
const WANTED = Number(count) || 500000;

// D1 takes statements up to 100 KB; a file of a few MB is one short import,
// during which the database answers nobody.
const STATEMENT_BYTES = 80000;
const CHUNK_BYTES = 2000000;
const REMOVE_STEP = 20000;
const WRITES_PER_BOOK = 11; // the row, its nine indexes and the search entry
const WRITES_PER_COVER = 7; // the row and the six indexes that put covers first
const COVERS_PER_STATEMENT = 3000; // 80 KB
const COVERS_PER_CHUNK = 6000;

// By cover number, which Open Library does not limit as it does lookups by
// ISBN. M is about 180 pixels wide; site/app.js asks for L on a book's page.
const COVER = ['https://covers.openlibrary.org/b/id/', '-M.jpg'];
const coverUrl = (id) => (id > 0 ? COVER.join(id) : '');

const { query } = Remote.makeReader({ dbName, against });
const OURS = 'rowid >= ' + ROWID_BASE + ' AND rowid < ' + ROWID_END;

const chunks = [];
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
function emit(kind, sql, statements) {
  const name = kind + '-' + String(chunks.length).padStart(4, '0') + '.sql';
  fs.writeFileSync(path.join(OUT, name), sql);
  chunks.push({ file: name, kind, statements });
}

const have = query('SELECT COUNT(*) AS n, MAX(rowid) AS top FROM books WHERE ' + OURS).rows[0];
console.log('D1 holds ' + have.n.toLocaleString('en-US') + ' titles from Open Library');
const books = { inserted: 0, updated: 0, deleted: 0 };
if (file === '--remove') planRemoval();
else await planLoad();

fs.writeFileSync(path.join(OUT, 'plan.json'), JSON.stringify({
  builtAt: new Date().toISOString(),
  database: dbName,
  books,
  facets: { changed: 0, removed: 0 },
  estimatedWrites: (books.inserted + books.deleted) * WRITES_PER_BOOK + books.updated * WRITES_PER_COVER,
  chunks,
}, null, 2) + '\n');
console.log('  ' + chunks.length + ' chunk files → build/d1/sync');

function planRemoval() {
  const kept = 'id NOT IN (SELECT book_id FROM copies UNION SELECT book_id FROM wants' +
    ' UNION SELECT book_id FROM requests UNION SELECT book_id FROM shelves)';
  books.deleted = query('SELECT COUNT(*) AS n FROM books WHERE ' + OURS + ' AND ' + kept).rows[0].n;
  console.log('  ' + books.deleted.toLocaleString('en-US') + ' to remove; ' +
    (have.n - books.deleted).toLocaleString('en-US') + ' stay because a member has them');
  if (!books.deleted) return;
  for (let from = ROWID_BASE; from <= have.top; from += REMOVE_STEP) {
    const which = ' WHERE rowid >= ' + from + ' AND rowid < ' + (from + REMOVE_STEP) + ' AND ' + kept;
    // The search entries first: they are found through the rows.
    emit('delete', 'DELETE FROM books_fts WHERE rowid IN (SELECT rowid FROM books' + which + ');\n' +
      'DELETE FROM books' + which + ';\n', 2);
  }
}

async function planLoad() {
  const isbns = heldIsbns();
  const { titles, covers } = heldTitles();
  console.log('  ' + isbns.size.toLocaleString('en-US') + ' English ISBNs in the catalogue already');

  const skipped = { 'already in the catalogue': 0, 'not a usable record': 0 };
  const sample = [];
  let rowid = Math.max(ROWID_BASE - 1, have.top || 0);
  let least = 0;
  let pictured = 0;
  let recovered = [];

  let sql = '';
  let statements = 0;
  let rows = [];
  let entries = [];
  let bytes = 0;
  // OR REPLACE, and the search entry deleted first, so that a chunk which
  // half-applied can be run again.
  const endStatement = () => {
    if (!rows.length) return;
    const ids = rows.map((r) => r.rowid);
    sql += 'INSERT OR REPLACE INTO books (rowid, ' + BOOK_COLUMNS.join(', ') + ') VALUES\n' + rows.map((r) => r.sql).join(',\n') + ';\n' +
      'DELETE FROM books_fts WHERE rowid BETWEEN ' + ids[0] + ' AND ' + ids[ids.length - 1] + ';\n' +
      'INSERT INTO books_fts (rowid, search) VALUES\n' + entries.join(',\n') + ';\n';
    statements += 3;
    rows = [];
    entries = [];
    bytes = 0;
  };
  const endChunk = () => {
    endStatement();
    if (sql) emit('insert', sql, statements);
    sql = '';
    statements = 0;
  };

  // A few thousand at a time: each is a short write, and running it again
  // changes nothing.
  const endCovers = () => {
    if (!recovered.length) return;
    let sql = '';
    for (let i = 0; i < recovered.length; i += COVERS_PER_STATEMENT) {
      sql += 'UPDATE books SET cover = ' + lit(COVER[0]) + ' || v.column2 || ' + lit(COVER[1]) + ' FROM (VALUES\n' +
        recovered.slice(i, i + COVERS_PER_STATEMENT).join(',\n') + ') AS v WHERE books.rowid = v.column1;\n';
    }
    emit('update', sql, Math.ceil(recovered.length / COVERS_PER_STATEMENT));
    recovered = [];
  };

  for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
    const book = JSON.parse(line);
    const held = covers.get(book.openlibrary);
    if (held) {
      covers.delete(book.openlibrary);
      const cover = coverUrl(book.cover);
      if (cover) pictured++;
      if (cover && cover !== held.cover) {
        recovered.push('(' + held.rowid + ',' + book.cover + ')');
        books.updated++;
        if (recovered.length === COVERS_PER_CHUNK) endCovers();
      }
      continue;
    }
    if (have.n + books.inserted >= WANTED) continue;
    const row = rowOf(book);
    if (!row) { skipped['not a usable record']++; continue; }
    // By title too: Open Library has some books twice, and next month's pick may
    // be another edition of one loaded before.
    if (isbns.has(row.isbn) || titles.has(titleKey(row))) { skipped['already in the catalogue']++; continue; }
    isbns.add(row.isbn);
    titles.add(titleKey(row));
    rowid++;
    books.inserted++;
    if (row.cover) pictured++;
    least = book.readers;
    if (sample.length < 10 || rowid % 25000 === 0) sample.push(book.readers + '  ' + [row.title, row.authors, row.publisher, row.year, row.isbn].join(' · '));

    const value = '(' + [rowid, ...BOOK_COLUMNS.map((c) => row[c])].map(lit).join(',') + ')';
    const entry = '(' + rowid + ',' + lit(searchText(row)) + ')';
    if (bytes + Buffer.byteLength(value) > STATEMENT_BYTES) endStatement();
    if (Buffer.byteLength(sql) + bytes > CHUNK_BYTES) endChunk();
    rows.push({ rowid, sql: value });
    entries.push(entry);
    bytes += Buffer.byteLength(value) + 2;
  }
  endChunk();
  endCovers();

  console.log('\nPlan');
  console.log('  ' + books.inserted.toLocaleString('en-US') + ' books to add' +
    (books.inserted ? ', each on the shelves of ' + least + ' Open Library readers or more' : ''));
  console.log('  ' + books.updated.toLocaleString('en-US') + ' books already there to give a cover');
  console.log('  ' + pictured.toLocaleString('en-US') + ' of ' + (have.n + books.inserted).toLocaleString('en-US') + ' will have a cover' +
    (covers.size ? '; ' + covers.size.toLocaleString('en-US') + ' already there are not in this pick and stay as they are' : ''));
  for (const [why, n] of Object.entries(skipped)) console.log('  ' + n.toLocaleString('en-US') + ' left out: ' + why);
  console.log('  about ' + (books.inserted * WRITES_PER_BOOK + books.updated * WRITES_PER_COVER).toLocaleString('en-US') + ' rows written, ' +
    'and ' + Math.round((books.inserted * 710 + books.updated * 50) / 1e6).toLocaleString('en-US') + ' MB more in D1');
  if (sample.length) console.log('\nThe first ten, and one in 25,000 (readers, then the record):\n  ' + sample.join('\n  '));
}

/** The `books` row, by the rules a book added on the site goes through. */
function rowOf(book) {
  try {
    const rec = buildCommunityRecord({ ...book, language: 'en' });
    rec.id = DATASET + ':' + rec.openlibrary;
    return rec.isbn && rec.openlibrary ? { ...bookRow(rec), dataset: DATASET, cover: coverUrl(book.cover) } : null;
  } catch (err) {
    if (err.status === 400) return null;
    throw err;
  }
}

function heldIsbns() {
  const held = new Set();
  // The ranges Ean13.isEnglish() accepts.
  for (const [from, to] of [['9780', '9782'], ['9798', '9799']]) {
    let after = from;
    for (;;) {
      const page = query("SELECT DISTINCT isbn FROM books WHERE isbn > '" + after + "' AND isbn < '" + to + "' ORDER BY isbn LIMIT 50000").rows;
      if (!page.length) break;
      for (const r of page) held.add(r.isbn);
      after = page[page.length - 1].isbn;
    }
  }
  return held;
}

/** The titles loaded before, and by edition the row each is and its cover. */
function heldTitles() {
  const titles = new Set();
  const covers = new Map();
  let after = ROWID_BASE - 1;
  for (;;) {
    const page = query('SELECT rowid, id, title, authors, cover FROM books WHERE rowid > ' + after + ' AND rowid < ' + ROWID_END + ' ORDER BY rowid LIMIT 50000').rows;
    if (!page.length) return { titles, covers };
    for (const r of page) {
      titles.add(titleKey(r));
      covers.set(r.id.slice(DATASET.length + 1), { rowid: r.rowid, cover: r.cover || '' });
    }
    after = page[page.length - 1].rowid;
  }
}

function titleKey(row) {
  return row.title.toLowerCase() + '|' + String(row.authors || '').split(', ')[0].toLowerCase();
}

function lit(v) {
  if (v === null || v === undefined) return 'NULL';
  return typeof v === 'number' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'";
}
