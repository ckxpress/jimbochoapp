#!/usr/bin/env node
'use strict';

/**
 * Brings the `editions` and `other_isbns` tables (editions.sql) up to date
 * with the catalogue in git: which ISBNs are formats of one book
 * (tools/lib/editions.js). Only what changed is written.
 *
 *   node tools/d1/editions.js <database-name>
 *   node tools/d1/editions.js <database-name> --dry               plan only
 *   node tools/d1/editions.js <database-name> --against <file.db>  write to a file
 *
 * It reads site/data rather than D1: the rules need each record's binding,
 * edition and authors, and D1 has those only deflated. Run after every Worker
 * deploy and every sync. The Worker leaves out a book whose lead is gone.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeReader } = require('./remote.js');
const { lit, batch, apply } = require('./statements.js');
const { editions, readCatalogue } = require('../lib/editions.js');

const MANIFEST = path.join(__dirname, '..', '..', 'site', 'data', 'manifest.json');
const SCHEMA = path.join(__dirname, 'editions.sql');
const PAGE = 50000;

function readAll(reader, table, a, b) {
  const rows = [];
  if (!reader.query("SELECT name FROM sqlite_master WHERE name = '" + table + "'").rows.length) return rows;
  for (let last = null; ;) {
    const after = last ? ' WHERE (' + a + ', ' + b + ') > (' + lit(last[a]) + ', ' + lit(last[b]) + ')' : '';
    const page = reader.query('SELECT ' + a + ', ' + b + ' FROM ' + table + after + ' ORDER BY ' + a + ', ' + b + ' LIMIT ' + PAGE).rows;
    if (!page.length) return rows;
    rows.push(...page);
    last = page[page.length - 1];
  }
}

/** SQL that turns what D1 holds into `want`, and how many rows it touches. */
function statements(held, want) {
  const had = new Map(held.editions.map((r) => [r.id, r.lead]));
  const sets = [...want.leads].filter(([id, lead]) => had.get(id) !== lead);
  const dels = [...had.keys()].filter((id) => !want.leads.has(id));
  const pair = ([isbn, id]) => '(' + lit(isbn) + ',' + lit(id) + ')';
  const hadIsbns = new Set(held.other.map((r) => pair([r.isbn, r.id])));
  const wantIsbns = new Set(want.extra.map(pair));
  const addIsbns = [...wantIsbns].filter((p) => !hadIsbns.has(p));
  const delIsbns = [...hadIsbns].filter((p) => !wantIsbns.has(p));
  return {
    sql: [
      ...batch(dels.map(lit), 'DELETE FROM editions WHERE id IN (', ');'),
      ...batch(sets.map(pair), 'INSERT OR REPLACE INTO editions (id, lead) VALUES ', ';'),
      ...batch(delIsbns, 'DELETE FROM other_isbns WHERE (isbn, id) IN (VALUES ', ');'),
      ...batch(addIsbns, 'INSERT OR IGNORE INTO other_isbns (isbn, id) VALUES ', ';'),
    ],
    sets: sets.length + addIsbns.length,
    dels: dels.length + delIsbns.length,
  };
}

function main(args) {
  const dbName = args[0];
  const at = args.indexOf('--against');
  const against = at === -1 ? null : args[at + 1];
  if (!dbName || dbName.startsWith('--')) {
    console.error('usage: node tools/d1/editions.js <database-name> [--dry] [--against <file.db>]');
    process.exit(2);
  }
  const reader = makeReader({ dbName, against });
  const held = { editions: readAll(reader, 'editions', 'id', 'lead'), other: readAll(reader, 'other_isbns', 'isbn', 'id') };
  const want = editions(readCatalogue(JSON.parse(fs.readFileSync(MANIFEST, 'utf8'))));
  // A catalogue cut short must not take most books apart again.
  if (want.leads.size < held.editions.length / 2) {
    throw new Error('found ' + want.leads.size + ' formats to join where there were ' + held.editions.length + ': not writing');
  }
  const plan = statements(held, want);
  console.log(new Set(want.leads.values()).size.toLocaleString('en-US') + ' books in several formats, ' +
    want.leads.size.toLocaleString('en-US') + ' formats; ' +
    plan.sets.toLocaleString('en-US') + ' rows to write, ' + plan.dels.toLocaleString('en-US') + ' to remove');
  if (args.includes('--dry')) return;
  if (against) {
    execFileSync('sqlite3', [against], { input: fs.readFileSync(SCHEMA, 'utf8') + plan.sql.join('\n') });
    return;
  }
  apply(dbName, 'editions', SCHEMA, plan.sql);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { statements };
