#!/usr/bin/env node
'use strict';

/**
 * Works out the smallest set of statements that would make D1 match the
 * database this build just produced, and writes them as chunks for
 * tools/d1/sync.sh to apply.
 *
 *   node tools/d1/sync.js <database-name>
 *   node tools/d1/sync.js <database-name> --dry   plan only, apply nothing
 *   node tools/d1/sync.js <database-name> --facets   the counts alone, after
 *                                 tools/open-library has added or removed books
 *
 * Why this exists: a full re-import is 4,748,153 writes, and the D1 free plan
 * allows 100,000 a day — 47 days. Yet the three "Rebuild catalogue" commits in
 * this repository's history each changed eighteen lines and reported identical
 * counts. Almost nothing moves between rebuilds, and almost nothing is what
 * should be written.
 *
 * How the two sides are compared, and why it is done this way:
 *
 * The whole of `books` is read back from D1 and hashed here. That costs
 * 446,090 rows read, which is 9% of a day's read allowance and buys the one
 * property that matters — the plan is computed against what D1 actually holds
 * rather than against a record of what was last sent. A local ledger would be
 * smaller and would eventually be wrong, and being wrong here is not loud: it
 * writes a delta that silently leaves the two databases disagreeing.
 *
 * Paging is by `rowid >` rather than OFFSET. OFFSET re-walks the rows it skips,
 * so 446 pages of 1,000 would read about 100 million rows instead of 446,090.
 *
 * Rowids are D1's, not the build's. build-sqlite.js numbers rows positionally,
 * so inserting one record into the first dataset shifts every rowid after it
 * and a "delta" becomes a rewrite of the whole table. Rows are therefore
 * matched on `id`, which is stable, and an existing row keeps whatever rowid
 * D1 gave it. New rows are allocated above the current maximum.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const zlib = require('zlib');
const { makeReader, PAGE } = require('./remote.js');
const Outside = require('./outside.js');
const { SQL_FACET } = require('../../site/schema.js');

const ROOT = path.join(__dirname, '..', '..');
const DB = path.join(ROOT, 'site', 'data', 'books.db');
const OUT = path.join(ROOT, 'build', 'd1', 'sync');

const COLUMNS = [
  'id', 'dataset', 'title', 'parallel_title', 'title_display', 'zh_first',
  'subtitle', 'authors', 'publisher', 'year', 'isbn', 'classification',
  'language', 'series', 'ref', 'src', 'price', 'currency', 'forsale', 'cover',
];
// The fields site/tokenize.js is fed, in the order insertBook() uses. Kept
// here as its own list because the search text must be built identically or
// the index and the rows drift apart.
const FTS_FIELDS = ['title', 'subtitle', 'parallel_title', 'authors', 'publisher',
  'series', 'classification', 'isbn', 'ref', 'year'];

/* D1's eight indexes on `books`, by the columns each one is built from —
 * tools/d1/indexes.sql is the source, and this must follow it.
 *
 * SQLite rewrites an index when the UPDATE's SET list names any column that
 * index is built from, whether or not the value actually moved. So which
 * columns an update sets decides what it costs, which is why the statement
 * below sets only the ones that changed rather than all twenty. */
const INDEX_COLUMNS = [
  ['idx_isbn', ['isbn']],
  ['idx_dataset', ['dataset', 'src']],
  ['idx_browse', ['cover', 'zh_first', 'title_display']],
  ['idx_browse_publisher', ['publisher', 'cover', 'zh_first', 'title_display']],
  ['idx_browse_class', ['classification', 'cover', 'zh_first', 'title_display']],
  ['idx_browse_year', ['year', 'cover', 'zh_first', 'title_display']],
  ['idx_browse_lang', ['language', 'cover', 'zh_first', 'title_display']],
  ['idx_browse_dataset', ['dataset', 'cover', 'zh_first', 'title_display']],
];
const INDEXES = INDEX_COLUMNS.length;

const PER_CHUNK = 500;      // statements per chunk file
// A plan bigger than this is not an incremental sync; it is a re-import
// wearing one. Stop and say so rather than spending a week of quota.
const SANE_WRITES = 600000;

// The book-page details are about 125 MB, which takes D1 past the free plan's
// 500 MB per database — and a full database refuses every write, marketplace
// orders included. So they are loaded only when told the account is on
// Workers Paid. Leave it on afterwards: off means they stop being updated.
const WITH_DOCS = process.env.D1_DOCS === '1';
// Per INSERT, kept under D1's 100 KB statement cap, and per chunk file.
const DOC_STATEMENT_BYTES = 80000;
const DOC_CHUNK_BYTES = 1500000;

// Books people add on the site; see isCommunityFacet() below.
const COMMUNITY = 'community';

const args = process.argv.slice(2);
const DB_NAME = args[0];
const DRY = args.includes('--dry');
const FACETS_ONLY = args.includes('--facets');
// Read the "remote" side from a SQLite file instead of D1. For rehearsing a
// sync against a copy before letting it near the live database, and for
// testing this file at all without spending read quota.
const AGAINST = args.indexOf('--against') === -1 ? null : args[args.indexOf('--against') + 1];

let reader = null;

if (!DB_NAME || DB_NAME.startsWith('--')) {
  console.error('usage: node tools/d1/sync.js <database-name> [--dry] [--against <file.db>]');
  process.exit(2);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});

async function main() {
  if (!fs.existsSync(DB)) throw new Error('No ' + DB + ' — run `npm run build:db` first.');
  reader = makeReader({ dbName: DB_NAME, against: AGAINST });

  if (FACETS_ONLY) {
    const none = { inserts: [], updates: [], deletes: [], writes: 0 };
    const facets = diffFacets(readRemoteFacets(), wantedFacets());
    console.log('  ' + facets.sets.length.toLocaleString() + ' counts change, ' + facets.dels.length.toLocaleString() + ' go');
    if (!DRY) write(none, facets, null);
    return;
  }

  console.log('Reading what D1 holds' + (AGAINST ? ' (standing in: ' + AGAINST + ')' : '') + '…');
  const remote = readRemoteBooks();
  console.log('  ' + remote.byId.size.toLocaleString() + ' rows, ' +
    remote.reads.toLocaleString() + ' rows read, max rowid ' + remote.maxRowid.toLocaleString());

  console.log('Reading what this build produced…');
  const local = readLocalBooks();
  console.log('  ' + local.size.toLocaleString() + ' rows');

  const plan = diffBooks(local, remote);
  const facets = diffFacets(readRemoteFacets(), wantedFacets());

  const docs = WITH_DOCS ? diffDocs(plan, remote, readRemoteDocs(), readLocalDocHashes()) : null;

  report(plan, facets, remote, docs);

  if (DRY) {
    console.log('\n--dry: nothing written.');
    return;
  }
  if (plan.writes + facets.writes > SANE_WRITES) {
    console.error('\n✗ ' + (plan.writes + facets.writes).toLocaleString() +
      ' writes is past the sanity limit of ' + SANE_WRITES.toLocaleString() + '.');
    console.error('  That is a re-import, not a sync. Use tools/d1/import.sh, or');
    console.error('  raise SANE_WRITES if this really is what you meant.');
    process.exit(1);
  }

  write(plan, facets, docs);
}

/* ---------------------------------------------------------------- reading */

/* Two kinds of book live only in D1: English titles from Open Library (rowids
 * from 5 x 10^11 — see outside.js) and books people add on the site (from
 * 10^12 — see workers/search/record.js). This build never contains them, so
 * to the diff they would look like rows that disappeared, and the plan would
 * delete every one. They are not the build's to manage: only rows below both
 * are read, which also keeps theirs out of the maximum that new registry rows
 * are allocated above. */

/** Every registry row of `books` as D1 holds it, hashed, keyed by id. */
function readRemoteBooks() {
  const byId = new Map();
  let maxRowid = 0;
  const seen = reader.pageBooks(COLUMNS, (rows) => {
    for (const r of rows) {
      byId.set(r.id, { rowid: r.rowid, hash: hashRow(r), row: r });
      if (r.rowid > maxRowid) maxRowid = r.rowid;
    }
  }, Outside.ROWID_BASE);
  return { byId: byId, reads: seen.reads, maxRowid: maxRowid };
}

function readLocalBooks() {
  const byId = new Map();
  let after = -1;
  for (;;) {
    const rows = localJson(
      'SELECT rowid, ' + COLUMNS.join(', ') + ' FROM books WHERE rowid > ' + after +
      ' ORDER BY rowid LIMIT ' + PAGE
    );
    if (!rows.length) break;
    for (const r of rows) {
      byId.set(r.id, { hash: hashRow(r), row: r });
      after = r.rowid;
    }
  }
  return byId;
}

function localJson(sql) {
  const out = execFileSync('sqlite3', ['-json', DB, sql], { maxBuffer: 1 << 28 }).toString().trim();
  return out ? JSON.parse(out) : [];
}

function readRemoteFacets() {
  const map = new Map();
  let offset = 0;
  for (;;) {
    // OFFSET is safe here only because facet_counts is 95,750 rows and has no
    // stable key to page by — the quadratic re-walk that rules it out for
    // `books` costs a few million reads here rather than a hundred million.
    const res = reader.query(
      'SELECT scope, facet, value, n FROM facet_counts ORDER BY scope, facet, value' +
      ' LIMIT ' + PAGE + ' OFFSET ' + offset
    );
    if (!res.rows.length) break;
    for (const r of res.rows) map.set(facetKey(r), r.n);
    offset += res.rows.length;
  }
  return map;
}

function readLocalFacets() {
  const map = new Map();
  for (const r of localJson('SELECT scope, facet, value, n FROM facet_counts')) {
    map.set(facetKey(r), r.n);
  }
  return map;
}

/** This build's counts, with the English titles D1 holds added to them. */
function wantedFacets() {
  const rows = [];
  let after = Outside.ROWID_BASE - 1;
  for (;;) {
    // Four short columns, so a page can be far larger than one of `books`.
    const page = reader.query(
      'SELECT rowid, publisher, year, language FROM books WHERE rowid > ' + after +
      ' AND rowid < ' + Outside.ROWID_END + ' ORDER BY rowid LIMIT 50000'
    ).rows;
    if (!page.length) break;
    for (const r of page) rows.push(r);
    after = page[page.length - 1].rowid;
  }
  if (rows.length) console.log('  ' + rows.length.toLocaleString() + ' titles from Open Library counted in');
  return Outside.mergeFacets(readLocalFacets(), Outside.countFacets(rows), countOwn);
}

/** How many of this build's books have each of these values of a facet. */
function countOwn(facet, values) {
  const expr = SQL_FACET[facet].replace(/\bb\./g, '');
  return new Map(localJson(
    'SELECT ' + expr + ' AS v, COUNT(*) AS n FROM books WHERE ' + expr + ' IN (' + values.map(lit).join(', ') + ') GROUP BY 1'
  ).map((r) => [r.v, r.n]));
}

/** rowid -> hash for every detail blob D1 holds; empty before the first load. */
function readRemoteDocs() {
  const map = new Map();
  if (!reader.query("SELECT name FROM sqlite_master WHERE name = 'docs'").rows.length) return map;
  let after = -1;
  for (;;) {
    // Two short columns, so a page can be far larger than one of `books`.
    const rows = reader.query(
      'SELECT rowid, hash FROM docs WHERE rowid > ' + after + ' ORDER BY rowid LIMIT 50000'
    ).rows;
    if (!rows.length) return map;
    for (const r of rows) map.set(r.rowid, r.hash);
    after = rows[rows.length - 1].rowid;
  }
}

/** Hands every local detail blob to `each(id, hex)`, a page at a time. */
function eachLocalDoc(each) {
  let after = -1;
  for (;;) {
    const rows = localJson(
      'SELECT b.rowid, b.id, hex(d.doc) AS doc FROM books b JOIN docs d ON d.rowid = b.rowid' +
      ' WHERE b.rowid > ' + after + ' ORDER BY b.rowid LIMIT ' + PAGE
    );
    if (!rows.length) return;
    for (const r of rows) each(r.id, r.doc);
    after = rows[rows.length - 1].rowid;
  }
}

/* Of the text rather than the blob: a new zlib may deflate the same record to
 * different bytes, which would rewrite the whole table for nothing. */
function readLocalDocHashes() {
  const byId = new Map();
  eachLocalDoc((id, hex) => {
    const text = zlib.inflateRawSync(Buffer.from(hex, 'hex'));
    byId.set(id, crypto.createHash('sha1').update(text).digest('base64').slice(0, 16));
  });
  return byId;
}

function facetKey(r) {
  return JSON.stringify([r.scope, r.facet, r.value]);
}

/* ---------------------------------------------------------------- diffing */

function hashRow(r) {
  const h = crypto.createHash('sha1');
  for (const c of COLUMNS) h.update(String(r[c] === null || r[c] === undefined ? '' : r[c]), 'utf8');
  return h.digest('base64').slice(0, 16);
}

function searchText(row) {
  const { indexTokens } = require('../../site/tokenize.js');
  return indexTokens(FTS_FIELDS.map((f) => row[f]).filter(Boolean).join(' ')).join(' ');
}


function cell(v) {
  return v === null || v === undefined ? '' : String(v);
}

/** Which of COLUMNS differ between two rows, in COLUMNS order. */
function changedColumns(before, after) {
  const out = [];
  for (const c of COLUMNS) if (cell(before[c]) !== cell(after[c])) out.push(c);
  return out;
}

function diffBooks(local, remote) {
  const inserts = [];
  const updates = [];
  const deletes = [];
  // How many rows each column was responsible for. A sync nobody expected is
  // nearly always one column moving under everything — a rebuild that changed
  // how one value is derived — and the tally says so in one line instead of
  // leaving it to be guessed at from the total.
  const byColumn = new Map();

  let nextRowid = remote.maxRowid + 1;
  for (const [id, l] of local) {
    const r = remote.byId.get(id);
    if (!r) { inserts.push({ rowid: nextRowid++, row: l.row }); continue; }
    if (r.hash === l.hash) continue;

    const changed = changedColumns(r.row, l.row);
    for (const c of changed) byColumn.set(c, (byColumn.get(c) || 0) + 1);
    // The search index is built from FTS_FIELDS alone, so if none of those
    // moved the posting list is already right and rewriting it is two writes
    // per row for no change. A cover arriving is the common case here.
    const ftsChanged = FTS_FIELDS.some((f) => changed.indexOf(f) !== -1);
    const indexes = INDEX_COLUMNS
      .filter(([, cols]) => cols.some((c) => changed.indexOf(c) !== -1)).length;
    updates.push({ rowid: r.rowid, row: l.row, changed, ftsChanged, indexes });
  }
  for (const [id, r] of remote.byId) {
    if (!local.has(id)) deletes.push({ rowid: r.rowid, id: id });
  }

  // One row touched is one write to `books` plus one to each index the
  // statement makes SQLite rewrite, plus the FTS row. Measured from the
  // reindex: building one index over the table wrote exactly one row per book.
  // A whole row arriving or leaving touches all eight; an update touches only
  // the indexes built from the columns it sets.
  const writes =
    inserts.length * (1 + INDEXES + 1) +   // the extra FTS delete is a no-op
    deletes.length * (1 + INDEXES + 1) +
    updates.reduce((n, u) => n + 1 + u.indexes + (u.ftsChanged ? 2 : 0), 0);
  return { inserts, updates, deletes, writes, byColumn };
}

/** Planned against the rowids `books` will have once `plan` is applied. */
function diffDocs(plan, remote, held, local) {
  const rowids = new Map(plan.inserts.map((i) => [i.row.id, i.rowid]));
  const sets = new Map();
  const wanted = new Set();
  for (const [id, hash] of local) {
    const rowid = rowids.has(id) ? rowids.get(id) : remote.byId.get(id).rowid;
    wanted.add(rowid);
    if (held.get(rowid) !== hash) sets.set(id, { rowid, hash });
  }
  const dels = [...held.keys()].filter((rowid) => !wanted.has(rowid));
  return { sets, dels, writes: sets.size + dels.length };
}

/* The Worker keeps the community dataset's own count current as books are
 * added and hidden; the whole-catalogue total is summed from these rows. */
function isCommunityFacet(k) {
  const [scope, facet, value] = JSON.parse(k);
  return (facet === 'dataset' && value === COMMUNITY) || scope === 'dataset:' + COMMUNITY;
}

function diffFacets(remote, local) {
  const sets = [];
  const dels = [];
  for (const [k, n] of local) if (!isCommunityFacet(k) && remote.get(k) !== n) sets.push({ k, n });
  for (const k of remote.keys()) if (!local.has(k) && !isCommunityFacet(k)) dels.push(k);
  // facet_counts carries two indexes.
  const writes = (sets.length + dels.length) * 3;
  return { sets, dels, writes };
}

/* ---------------------------------------------------------------- output */

function lit(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  return "'" + String(v).replace(/'/g, "''") + "'";
}

function report(plan, facets, remote, docs) {
  const writes = plan.writes + facets.writes + (docs ? docs.writes : 0);
  const line = (k, v) => console.log('  ' + k.padEnd(28) + String(v).padStart(12));
  console.log('\nPlan');
  line('books inserted', plan.inserts.length.toLocaleString());
  line('books updated', plan.updates.length.toLocaleString());
  if (plan.updates.length) {
    line('  of those, reindexed', plan.updates.filter((u) => u.ftsChanged).length.toLocaleString());
  }
  line('books deleted', plan.deletes.length.toLocaleString());
  line('facet counts changed', facets.sets.length.toLocaleString());
  line('facet counts removed', facets.dels.length.toLocaleString());
  if (docs) line('book details written', docs.sets.size.toLocaleString());
  if (docs) line('book details removed', docs.dels.length.toLocaleString());
  console.log('  ' + '-'.repeat(40));
  line('estimated writes', writes.toLocaleString());
  line('rows read to plan it', remote.reads.toLocaleString());
  if (plan.byColumn && plan.byColumn.size) {
    console.log('\n  What moved, by the number of rows each column accounts for:');
    const ranked = [...plan.byColumn.entries()].sort((a, b) => b[1] - a[1]);
    for (const [col, n] of ranked.slice(0, 8)) {
      console.log('    ' + col.padEnd(26) + n.toLocaleString().padStart(12));
    }
    if (ranked.length > 8) console.log('    … and ' + (ranked.length - 8) + ' more');
  }

  const days = writes / 100000;
  console.log('\n  ' + (days <= 1
    ? 'Fits inside one day of the free write allowance.'
    : days.toFixed(1) + ' days of the free write allowance — sync.sh is resumable.'));
}

function write(plan, facets, docs) {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  const chunks = [];
  const emit = (kind, statements, perChunk) => {
    const size = perChunk || PER_CHUNK;
    for (let i = 0; i < statements.length; i += size) {
      const part = statements.slice(i, i + size);
      const name = kind + '-' + String(chunks.length).padStart(4, '0') + '.sql';
      fs.writeFileSync(path.join(OUT, name), part.join('\n') + '\n');
      chunks.push({ file: name, kind: kind, statements: part.length });
    }
  };

  // Deletes first: a row leaving frees nothing that an insert needs, but doing
  // them first keeps the table from briefly holding both an old row and its
  // replacement under two rowids if an id is ever recycled.
  emit('delete', plan.deletes.flatMap((d) => [
    'DELETE FROM books_fts WHERE rowid = ' + d.rowid + ';',
    'DELETE FROM books WHERE rowid = ' + d.rowid + ';',
  ]));

  emit('update', plan.updates.flatMap((u) => {
    const statements = [
      'UPDATE books SET ' + u.changed.map((c) => c + ' = ' + lit(u.row[c])).join(', ') +
        ' WHERE rowid = ' + u.rowid + ';',
    ];
    if (u.ftsChanged) {
      statements.push(
        'DELETE FROM books_fts WHERE rowid = ' + u.rowid + ';',
        'INSERT INTO books_fts (rowid, search) VALUES (' + u.rowid + ', ' + lit(searchText(u.row)) + ');'
      );
    }
    return statements;
  }));

  // INSERT OR REPLACE, and every FTS insert preceded by a delete of the same
  // rowid, so that re-running a chunk is harmless. A chunk that fails partway
  // is the normal case over this many round trips, and the runner's answer is
  // to run it again — which a plain INSERT would turn into a constraint error
  // on `books` and, worse, a duplicate posting list in books_fts.
  emit('insert', plan.inserts.flatMap((i) => [
    'INSERT OR REPLACE INTO books (rowid, ' + COLUMNS.join(', ') + ') VALUES (' + i.rowid + ', ' +
      COLUMNS.map((c) => lit(i.row[c])).join(', ') + ');',
    'DELETE FROM books_fts WHERE rowid = ' + i.rowid + ';',
    'INSERT INTO books_fts (rowid, search) VALUES (' + i.rowid + ', ' + lit(searchText(i.row)) + ');',
  ]));

  const facetStatements = [];
  for (const k of facets.dels) {
    const [scope, facet, value] = JSON.parse(k);
    facetStatements.push('DELETE FROM facet_counts WHERE scope = ' + lit(scope) +
      ' AND facet = ' + lit(facet) + ' AND value = ' + lit(value) + ';');
  }
  for (const s of facets.sets) {
    const [scope, facet, value] = JSON.parse(s.k);
    // Delete-then-insert rather than UPDATE: facet_counts has no unique key,
    // so an UPDATE that matched two rows would be silently wrong.
    facetStatements.push('DELETE FROM facet_counts WHERE scope = ' + lit(scope) +
      ' AND facet = ' + lit(facet) + ' AND value = ' + lit(value) + ';');
    facetStatements.push('INSERT INTO facet_counts (scope, facet, value, n) VALUES (' +
      lit(scope) + ', ' + lit(facet) + ', ' + lit(value) + ', ' + s.n + ');');
  }
  emit('facets', facetStatements);
  if (docs && docs.writes) emitDocs(docs, emit);

  fs.writeFileSync(
    path.join(OUT, 'plan.json'),
    JSON.stringify({
      builtAt: new Date().toISOString(),
      database: DB_NAME,
      books: { inserted: plan.inserts.length, updated: plan.updates.length, deleted: plan.deletes.length },
      facets: { changed: facets.sets.length, removed: facets.dels.length },
      estimatedWrites: plan.writes + facets.writes + (docs ? docs.writes : 0),
      chunks: chunks,
    }, null, 2) + '\n'
  );

  console.log('\n  ' + chunks.length + ' chunk files → build/d1/sync');
  console.log('  Apply them with: sh tools/d1/sync.sh ' + DB_NAME);
}

/** Last, so a book's row is in place before its details are. */
function emitDocs(docs, emit) {
  emit('docs', [fs.readFileSync(path.join(__dirname, 'docs.sql'), 'utf8').trim()]);
  emit('docs', docs.dels.map((rowid) => 'DELETE FROM docs WHERE rowid = ' + rowid + ';'));

  let values = [];
  let bytes = 0;
  let chunkBytes = 0;
  let statements = [];
  const endStatement = () => {
    if (values.length) statements.push('INSERT OR REPLACE INTO docs (rowid, hash, doc) VALUES ' + values.join(',') + ';');
    values = [];
    bytes = 0;
  };
  const endChunk = () => {
    endStatement();
    emit('docs', statements, statements.length || 1);
    statements = [];
    chunkBytes = 0;
  };
  eachLocalDoc((id, hex) => {
    const set = docs.sets.get(id);
    if (!set) return;
    const value = '(' + set.rowid + ',' + lit(set.hash) + ",X'" + hex + "')";
    if (value.length > 99000) throw new Error(id + ": details are too close to D1's 100 KB statement cap");
    if (bytes + value.length > DOC_STATEMENT_BYTES) endStatement();
    values.push(value);
    bytes += value.length;
    chunkBytes += value.length;
    if (chunkBytes >= DOC_CHUNK_BYTES) endChunk();
  });
  endChunk();
}
