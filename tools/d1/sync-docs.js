#!/usr/bin/env node
'use strict';

/**
 * Computes the minimal delta to bring a D1 `docs` database (`jimbocho-docs`)
 * in line with the locally built site/data/books.db, and writes resumable SQL
 * chunks for tools/d1/sync-docs.sh to apply.
 *
 *   node tools/d1/sync-docs.js <docs-database-name> [--dry] [--against <file.db>]
 *
 * Only `id` and `hash` are read back from D1 (paged by `id >`, never OFFSET),
 * avoiding both quadratic re-walks and streaming ~124 MB of blobs back out.
 * Each changed or new row costs ~2 D1 writes (table row + PRIMARY KEY index).
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeReader, PAGE } = require('./remote.js');
const { hashDoc, docLiteral } = require('../build-d1-docs.js');

const ROOT = path.join(__dirname, '..', '..');
const DEFAULT_DB = path.join(ROOT, 'site', 'data', 'books.db');
const DEFAULT_OUT = path.join(ROOT, 'build', 'd1', 'sync-docs');
const PER_CHUNK = 250; // smaller than books sync because each row carries a deflated blob
const SANE_WRITES = 600000;

function lit(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  return "'" + String(v).replace(/'/g, "''") + "'";
}

function localJson(dbPath, sql) {
  const out = execFileSync('sqlite3', ['-json', dbPath, sql], { maxBuffer: 1 << 28 }).toString().trim();
  return out ? JSON.parse(out) : [];
}

function readRemoteHashes(reader) {
  const byId = new Map();
  let after = null;
  let reads = 0;
  for (;;) {
    const where = after === null ? '' : ' WHERE id > ' + lit(after);
    const res = reader.query('SELECT id, hash FROM docs' + where + ' ORDER BY id LIMIT ' + PAGE);
    if (!res.rows.length) break;
    reads += (res.meta && res.meta.rows_read) || res.rows.length;
    for (const r of res.rows) {
      byId.set(r.id, r.hash);
      after = r.id;
    }
  }
  return { byId, reads };
}

function readLocalDocs(dbPath) {
  const byId = new Map();
  let after = -1;
  for (;;) {
    const rows = localJson(
      dbPath,
      'SELECT b.rowid AS rowid, b.id AS id,' +
      " CASE WHEN typeof(d.doc) = 'blob' THEN hex(d.doc) ELSE d.doc END AS doc," +
      ' typeof(d.doc) AS doc_type' +
      ' FROM books b JOIN docs d ON d.rowid = b.rowid' +
      ' WHERE b.rowid > ' + after + ' ORDER BY b.rowid LIMIT ' + PAGE
    );
    if (!rows.length) break;
    for (const r of rows) {
      after = r.rowid;
      byId.set(r.id, { hash: hashDoc(r.doc, r.doc_type), doc: r.doc, docType: r.doc_type });
    }
  }
  return byId;
}

function diffDocs(local, remoteById) {
  const inserts = [];
  const updates = [];
  const deletes = [];

  for (const [id, entry] of local) {
    const remoteHash = remoteById.get(id);
    if (remoteHash === undefined) {
      inserts.push({ id, ...entry });
    } else if (remoteHash !== entry.hash) {
      updates.push({ id, ...entry });
    }
  }
  for (const id of remoteById.keys()) {
    if (!local.has(id)) deletes.push(id);
  }

  // Table row + PRIMARY KEY index on `id` = 2 writes per touched row.
  const writes = (inserts.length + updates.length + deletes.length) * 2;
  return { inserts, updates, deletes, writes };
}

function writePlan(outDir, dbName, plan) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const chunks = [];
  const emit = (kind, statements) => {
    for (let i = 0; i < statements.length; i += PER_CHUNK) {
      const part = statements.slice(i, i + PER_CHUNK);
      const file = kind + '-' + String(chunks.length).padStart(4, '0') + '.sql';
      fs.writeFileSync(path.join(outDir, file), part.join('\n') + '\n');
      chunks.push({ file, kind, statements: part.length });
    }
  };

  emit('delete', plan.deletes.map((id) => 'DELETE FROM docs WHERE id = ' + lit(id) + ';'));

  const upserts = plan.updates.concat(plan.inserts).map((item) =>
    'INSERT OR REPLACE INTO docs (id, hash, doc) VALUES (' +
    lit(item.id) + ', ' + lit(item.hash) + ', ' + docLiteral(item.doc, item.docType) + ');'
  );
  emit('upsert', upserts);

  const manifest = {
    builtAt: new Date().toISOString(),
    database: dbName,
    docs: {
      inserted: plan.inserts.length,
      updated: plan.updates.length,
      deleted: plan.deletes.length,
    },
    estimatedWrites: plan.writes,
    chunks,
  };
  fs.writeFileSync(path.join(outDir, 'plan.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

function planDocsSync(options) {
  const dbName = options.dbName;
  const localDb = options.db || DEFAULT_DB;
  const outDir = options.out || DEFAULT_OUT;
  const against = options.against || null;
  const dry = Boolean(options.dry);
  const quiet = Boolean(options.quiet);

  if (!fs.existsSync(localDb)) throw new Error('No ' + localDb + ' — run `npm run build:db` first.');
  const reader = makeReader({ dbName, against });

  if (!quiet) console.log('Reading remote docs hashes' + (against ? ' (standing in: ' + against + ')' : '') + '…');
  const remote = readRemoteHashes(reader);
  if (!quiet) console.log('  ' + remote.byId.size.toLocaleString() + ' docs, ' + remote.reads.toLocaleString() + ' rows read');

  if (!quiet) console.log('Reading local docs…');
  const local = readLocalDocs(localDb);
  if (!quiet) console.log('  ' + local.size.toLocaleString() + ' docs');

  const plan = diffDocs(local, remote.byId);

  if (!quiet) {
    const line = (k, v) => console.log('  ' + k.padEnd(28) + String(v).padStart(12));
    console.log('\nDocs plan');
    line('docs inserted', plan.inserts.length.toLocaleString());
    line('docs updated', plan.updates.length.toLocaleString());
    line('docs deleted', plan.deletes.length.toLocaleString());
    console.log('  ' + '-'.repeat(40));
    line('estimated writes', plan.writes.toLocaleString());
    line('rows read to plan it', remote.reads.toLocaleString());
  }

  if (dry) {
    if (!quiet) console.log('\n--dry: nothing written.');
    return { plan, remote, manifest: null };
  }

  if (plan.writes > SANE_WRITES) {
    throw new Error(
      plan.writes.toLocaleString() + ' writes is past the sanity limit of ' +
      SANE_WRITES.toLocaleString() + '. Use tools/build-d1-docs.js + tools/d1/import-docs.sh instead.'
    );
  }

  const manifest = writePlan(outDir, dbName, plan);
  if (!quiet) {
    console.log('\n  ' + manifest.chunks.length + ' chunk files → ' + outDir);
    console.log('  Apply them with: sh tools/d1/sync-docs.sh ' + dbName);
  }
  return { plan, remote, manifest };
}

function main() {
  const args = process.argv.slice(2);
  const dbName = args[0];
  if (!dbName || dbName.startsWith('--')) {
    console.error('usage: node tools/d1/sync-docs.js <docs-database-name> [--dry] [--against <file.db>]');
    process.exit(2);
  }
  const argOf = (name, fallback) => {
    const i = args.indexOf(name);
    return i === -1 ? fallback : args[i + 1];
  };
  planDocsSync({
    dbName,
    dry: args.includes('--dry'),
    against: argOf('--against', null),
    db: argOf('--db', DEFAULT_DB),
    out: argOf('--out', DEFAULT_OUT),
  });
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('\n✗ ' + (err && err.stack ? err.stack : String(err)));
    process.exit(1);
  }
}

module.exports = { planDocsSync, diffDocs, readRemoteHashes, readLocalDocs };
