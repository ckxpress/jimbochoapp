/**
 * End-to-end SQLite test for tools/build-d1-docs.js and tools/d1/sync-docs.js.
 *
 * Builds a small books.db with real deflate-raw docs blobs, exports it into
 * chunks, imports those chunks into a stand-in remote docs DB, and verifies:
 *   1. Planning against a matching remote produces 0 writes and 0 chunks.
 *   2. Inserts, updates, and deletes in local books.db produce the minimal
 *      delta and converge the remote DB byte-for-byte.
 *   3. Re-running sync after applying the delta produces 0 writes.
 *
 *   node tools/d1/sync-docs.test.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const { encodeDoc } = require('../../site/doc-codec.js');
const { exportDocs } = require('../build-d1-docs.js');
const { planDocsSync } = require('./sync-docs.js');

const SCHEMA = path.join(__dirname, 'docs-schema.sql');

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (detail ? '  — ' + detail : ''));
  if (!ok) failures++;
}

function sqlExec(dbPath, sql) {
  execFileSync('sqlite3', [dbPath], { input: sql, stdio: ['pipe', 'inherit', 'inherit'] });
}

function sqlJson(dbPath, sql) {
  const out = execFileSync('sqlite3', ['-json', dbPath, sql]).toString().trim();
  return out ? JSON.parse(out) : [];
}

function deflateHex(rec) {
  return zlib.deflateRawSync(JSON.stringify(encodeDoc(rec)), { level: 9 }).toString('hex').toUpperCase();
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimbocho-docs-test-'));
try {
  console.log('\nd1 docs export & sync\n');

  const localDb = path.join(tmpDir, 'local.db');
  const remoteDb = path.join(tmpDir, 'remote.db');
  const exportDir = path.join(tmpDir, 'export');
  const syncDir = path.join(tmpDir, 'sync');

  // 1. Seed a realistic local books.db (books + deflated docs joined on rowid).
  sqlExec(
    localDb,
    'CREATE TABLE books (rowid INTEGER PRIMARY KEY, id TEXT NOT NULL);\n' +
    'CREATE TABLE docs (rowid INTEGER PRIMARY KEY, doc BLOB NOT NULL);\n' +
    "INSERT INTO books (rowid, id) VALUES (1, 'ncl:1'), (2, 'ncl:2'), (3, 'hkpl:3');\n" +
    "INSERT INTO docs (rowid, doc) VALUES (1, X'" + deflateHex({ place: '臺北', edition: '初版' }) + "');\n" +
    "INSERT INTO docs (rowid, doc) VALUES (2, X'" + deflateHex({ place: '香港', notes: '精裝本' }) + "');\n" +
    "INSERT INTO docs (rowid, doc) VALUES (3, X'" + deflateHex({ place: '九龍', dateRaw: '2025-11' }) + "');\n"
  );

  // 2. Export into chunks (2 per chunk to exercise multi-chunk export) and apply to remoteDb.
  const manifest = exportDocs({ db: localDb, out: exportDir, rows: 2 });
  check(
    'exportDocs writes expected rows across multiple chunks',
    manifest.rows === 3 && manifest.chunks.length === 2,
    'rows=' + manifest.rows + ' chunks=' + manifest.chunks.length
  );

  sqlExec(remoteDb, fs.readFileSync(SCHEMA, 'utf8'));
  for (const c of manifest.chunks) {
    sqlExec(remoteDb, fs.readFileSync(path.join(exportDir, c.file), 'utf8'));
  }
  const initialCount = sqlJson(remoteDb, 'SELECT COUNT(*) AS n FROM docs')[0].n;
  check('imported chunks populate remote docs table completely', initialCount === 3, 'count=' + initialCount);

  // 3. Diff when both databases match -> zero writes.
  const noop = planDocsSync({
    dbName: 'jimbocho-docs',
    db: localDb,
    against: remoteDb,
    out: syncDir,
    quiet: true,
  });
  check(
    'sync plans zero writes when remote already matches local',
    noop.plan.writes === 0 && noop.manifest.chunks.length === 0,
    'writes=' + noop.plan.writes
  );

  // 4. Mutate localDb: delete hkpl:3, update ncl:2's doc, insert 3ook:4 (and shift rowids!).
  sqlExec(
    localDb,
    'DELETE FROM docs; DELETE FROM books;\n' +
    "INSERT INTO books (rowid, id) VALUES (10, '3ook:4'), (11, 'ncl:1'), (12, 'ncl:2');\n" +
    "INSERT INTO docs (rowid, doc) VALUES (10, X'" + deflateHex({ place: '香港', description: { text: '新書' } }) + "');\n" +
    "INSERT INTO docs (rowid, doc) VALUES (11, X'" + deflateHex({ place: '臺北', edition: '初版' }) + "');\n" +
    "INSERT INTO docs (rowid, doc) VALUES (12, X'" + deflateHex({ place: '香港', notes: '修訂平裝本' }) + "');\n"
  );

  const delta = planDocsSync({
    dbName: 'jimbocho-docs',
    db: localDb,
    against: remoteDb,
    out: syncDir,
    quiet: true,
  });
  check(
    'sync detects exact insert/update/delete delta even when local rowids shift',
    delta.plan.inserts.length === 1 &&
      delta.plan.updates.length === 1 &&
      delta.plan.deletes.length === 1 &&
      delta.plan.writes === 6,
    JSON.stringify({
      ins: delta.plan.inserts.map((x) => x.id),
      upd: delta.plan.updates.map((x) => x.id),
      del: delta.plan.deletes,
      writes: delta.plan.writes,
    })
  );

  // 5. Apply delta chunks to remoteDb and verify exact convergence + idempotency.
  for (const c of delta.manifest.chunks) {
    sqlExec(remoteDb, fs.readFileSync(path.join(syncDir, c.file), 'utf8'));
  }

  const localRows = sqlJson(
    localDb,
    'SELECT b.id AS id, hex(d.doc) AS doc FROM books b JOIN docs d ON d.rowid = b.rowid ORDER BY b.id'
  );
  const remoteRows = sqlJson(remoteDb, 'SELECT id, hex(doc) AS doc FROM docs ORDER BY id');
  check(
    'applying delta makes remote docs match local byte-for-byte',
    JSON.stringify(localRows) === JSON.stringify(remoteRows),
    remoteRows.map((r) => r.id).join(',')
  );

  // Re-applying the same chunks must be harmless (idempotent).
  for (const c of delta.manifest.chunks) {
    sqlExec(remoteDb, fs.readFileSync(path.join(syncDir, c.file), 'utf8'));
  }
  const afterReplay = planDocsSync({
    dbName: 'jimbocho-docs',
    db: localDb,
    against: remoteDb,
    out: syncDir,
    quiet: true,
  });
  check(
    're-applying delta chunks is idempotent and leaves zero drift',
    afterReplay.plan.writes === 0 && afterReplay.manifest.chunks.length === 0,
    'writes=' + afterReplay.plan.writes
  );

  console.log(failures ? '\n✗ ' + failures + ' failed\n' : '\n✓ all passed\n');
  process.exit(failures ? 1 : 0);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
