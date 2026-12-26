#!/usr/bin/env node
'use strict';

/**
 * Brings the `authors` table (authors.sql) up to date with the books D1 holds:
 * which names are one author (tools/authors/names.js), and how many books each
 * has. Only what changed is written.
 *
 *   node tools/d1/authors.js <database-name>
 *   node tools/d1/authors.js <database-name> --dry             plan only
 *   node tools/d1/authors.js <database-name> --against <file.db>  read a file
 *
 * Run after editions.js, whose table says which records are one book. A name
 * added since has its page at once, only not merged with its other spellings.
 */

const path = require('path');
const { makeReader } = require('./remote.js');
const { lit, batch, apply } = require('./statements.js');
const { mainNames } = require('../authors/names.js');
const AuthorNames = require('../../site/author-names.js');
const { scopeSlug } = require('../../site/scope-path.js');
const { indexTokens } = require('../../site/tokenize.js');

const SCHEMA = path.join(__dirname, 'authors.sql');
const PAGE = 50000;
// Fewer than this and one spelling, and the Worker finds the books itself,
const MIN_BOOKS = 5;
// unless the address lost a character that parts words: Viction:ary, S&S.
const sameWords = (name) => indexTokens(scopeSlug(name)).join(' ') === indexTokens(name).join(' ');

/** Every row of `table`, a page at a time, by its key. */
function readTable(reader, table, key, columns, onRow) {
  if (!reader.query("SELECT name FROM sqlite_master WHERE name = '" + table + "'").rows.length) return;
  for (let after = null; ;) {
    const { rows } = reader.query('SELECT ' + columns + ' FROM ' + table +
      (after === null ? '' : ' WHERE ' + key + ' > ' + lit(after)) + ' ORDER BY ' + key + ' LIMIT ' + PAGE);
    rows.forEach(onRow);
    if (rows.length < PAGE) return;
    after = rows[rows.length - 1][key];
  }
}

/**
 * name -> the books it is on, from an `each` that hands over every row.
 * A book in several formats, or from several sources, counts once.
 */
function countBooks(leads, each) {
  const books = new Map();
  const byIsbn = new Map();
  each((r) => {
    if (!r.authors) return;
    const lead = leads.get(r.id);
    if (lead && r.isbn) byIsbn.set(r.isbn, lead);
    for (const name of AuthorNames.names(r.authors)) {
      if (!books.has(name)) books.set(name, new Set());
      books.get(name).add(lead || r.isbn || r.id);
    }
  });
  for (const [name, set] of books) books.set(name, new Set([...set].map((b) => byIsbn.get(b) || b)));
  return books;
}

/** The rows the table should have, by name. */
function wanted(books, held) {
  const main = mainNames(new Map([...books].map(([name, set]) => [name, set.size])),
    new Map([...held].map(([name, r]) => [name, r.main])));
  const groups = new Map();
  for (const [name, m] of main) {
    if (!groups.has(m)) groups.set(m, []);
    groups.get(m).push(name);
  }
  const out = new Map();
  for (const [m, names] of groups) {
    const total = names.length === 1 ? books.get(m).size : new Set(names.flatMap((name) => [...books.get(name)])).size;
    if (names.length === 1 && total < MIN_BOOKS && sameWords(m)) continue;
    for (const name of names) out.set(name, { name, slug: scopeSlug(name), main: m, total });
  }
  return out;
}

/** SQL that turns `held` into `want`. */
function statements(held, want) {
  const sets = [...want.values()].filter((w) => {
    const h = held.get(w.name);
    return !h || h.slug !== w.slug || h.main !== w.main || h.total !== w.total;
  });
  const dels = [...held.keys()].filter((name) => !want.has(name));
  return {
    sql: [
      ...batch(dels.map(lit), 'DELETE FROM authors WHERE name IN (', ');'),
      ...batch(sets.map((s) => '(' + [s.name, s.slug, s.main, s.total].map(lit).join(',') + ')'),
        'INSERT OR REPLACE INTO authors (name, slug, main, total) VALUES ', ';'),
    ],
    sets: sets.length,
    dels: dels.length,
  };
}

function main(args) {
  const dbName = args[0];
  const at = args.indexOf('--against');
  const against = at === -1 ? null : args[at + 1];
  if (!dbName || dbName.startsWith('--')) {
    console.error('usage: node tools/d1/authors.js <database-name> [--dry] [--against <file.db>]');
    process.exit(2);
  }
  const reader = makeReader({ dbName, against });
  const leads = new Map();
  readTable(reader, 'editions', 'id', 'id, lead', (r) => leads.set(r.id, r.lead));
  const books = countBooks(leads, (onRow) => readTable(reader, 'books', 'rowid', 'rowid, id, isbn, authors', onRow));
  const held = new Map();
  readTable(reader, 'authors', 'name', 'name, slug, main, total', (r) => held.set(r.name, r));
  const want = wanted(books, held);
  // An answer cut short must not take half the authors apart.
  if (want.size < held.size / 2) {
    throw new Error('found ' + want.size + ' author names where there were ' + held.size + ': not writing');
  }
  const plan = statements(held, want);
  const n = (x) => x.toLocaleString('en-US');
  const mains = [...want.values()].filter((w) => w.name === w.main);
  console.log(n(books.size) + ' names; ' + n(want.size - mains.length) + ' are another spelling, ' +
    n(mains.filter((w) => w.total >= MIN_BOOKS).length) + ' authors have ' + MIN_BOOKS + ' or more books; ' +
    n(plan.sets) + ' rows to write, ' + n(plan.dels) + ' to remove');
  if (args.includes('--dry') || against) return;

  apply(dbName, 'authors', SCHEMA, plan.sql);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { countBooks, wanted, statements };
