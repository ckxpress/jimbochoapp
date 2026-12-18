#!/usr/bin/env node
'use strict';

/**
 * Exports the deflated `docs` blobs from site/data/books.db into resumable SQL
 * chunks for the `jimbocho-docs` D1 database (binding: DOCS_DB).
 *
 *   node tools/build-d1-docs.js [--rows 500] [--db path] [--out DIR]
 *
 * Every statement is an idempotent `INSERT OR REPLACE INTO docs (id, hash, doc)`
 * carrying the raw-deflated blob already compressed by tools/build-sqlite.js.
 * Re-running a chunk after a transient D1 504 is always safe.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const DEFAULT_DB = path.join(__dirname, '..', 'site', 'data', 'books.db');
const DEFAULT_OUT = path.join(__dirname, '..', 'build', 'd1-docs');
const PAGE = 5000;

function lit(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  return "'" + String(v).replace(/'/g, "''") + "'";
}

/** Stable 16-char hash of a doc payload (hex blob or legacy JSON text). */
function hashDoc(docHex, docType) {
  const h = crypto.createHash('sha1');
  h.update(docType || 'blob');
  h.update(':');
  h.update(String(docHex || ''), 'utf8');
  return h.digest('base64').slice(0, 16);
}

function docLiteral(docVal, docType) {
  if (docType === 'blob') return "X'" + String(docVal || '') + "'";
  return lit(docVal);
}

function queryJson(dbPath, sql) {
  const out = execFileSync('sqlite3', ['-json', dbPath, sql], { maxBuffer: 1 << 28 }).toString().trim();
  return out ? JSON.parse(out) : [];
}

function exportDocs(options) {
  const dbPath = (options && options.db) || DEFAULT_DB;
  const outDir = (options && options.out) || DEFAULT_OUT;
  const perChunk = (options && options.rows) || 500;

  if (!fs.existsSync(dbPath)) throw new Error('No ' + dbPath + ' — run `npm run build:db` first.');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const total = queryJson(dbPath, 'SELECT COUNT(*) AS n FROM docs')[0].n;
  const chunks = [];
  let pending = [];
  let written = 0;

  const flush = () => {
    if (!pending.length) return;
    const file = 'docs-' + String(chunks.length).padStart(4, '0') + '.sql';
    const sql = pending.join('\n') + '\n';
    fs.writeFileSync(path.join(outDir, file), sql);
    chunks.push({ file, rows: pending.length, bytes: Buffer.byteLength(sql) });
    pending = [];
  };

  let after = -1;
  for (;;) {
    const rows = queryJson(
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
      const hash = hashDoc(r.doc, r.doc_type);
      pending.push(
        'INSERT OR REPLACE INTO docs (id, hash, doc) VALUES (' +
        lit(r.id) + ',' + lit(hash) + ',' + docLiteral(r.doc, r.doc_type) + ');'
      );
      written++;
      if (pending.length >= perChunk) flush();
    }
  }
  flush();

  const manifest = {
    builtAt: new Date().toISOString(),
    rows: written,
    totalDocsInDb: total,
    chunks,
  };
  fs.writeFileSync(path.join(outDir, 'chunks.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

function main() {
  const args = process.argv.slice(2);
  const argOf = (name, fallback) => {
    const i = args.indexOf(name);
    return i === -1 ? fallback : args[i + 1];
  };
  const db = argOf('--db', DEFAULT_DB);
  const out = argOf('--out', DEFAULT_OUT);
  const rows = Number(argOf('--rows', 500)) || 500;

  console.log('Exporting docs from ' + db + ', ' + rows + ' per chunk…');
  const manifest = exportDocs({ db, out, rows });
  const bytes = manifest.chunks.reduce((a, c) => a + c.bytes, 0);
  console.log(
    '  ' + manifest.rows.toLocaleString() + ' docs in ' + manifest.chunks.length +
    ' chunk files (' + (bytes / 1048576).toFixed(1) + ' MB SQL) → ' + out
  );
  console.log('  Apply them with: sh tools/d1/import-docs.sh <docs-database-name>');
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('\n✗ ' + (err && err.message ? err.message : String(err)));
    process.exit(1);
  }
}

module.exports = { exportDocs, hashDoc, docLiteral };
