'use strict';

/**
 * /api/search for `npm start`, answered from site/data/books.db.
 *
 * The production answer comes from a Cloudflare Worker over D1. Without a
 * local equivalent there is no way to develop or test the client against the
 * API at all: the Worker allows the jimbocho.app origin, so a page on
 * localhost cannot call it, and pointing local development at production
 * would mean every refresh querying the live database.
 *
 * The SQL is not reimplemented here. buildWhere(), order() and COLUMNS are
 * imported from the Worker itself, so the two cannot drift into answering the
 * same question differently — which is the failure that would be hardest to
 * notice, because both halves would look right in isolation.
 *
 * Correctness over speed: this runs the sqlite3 CLI per query, which is fine
 * for one developer and nothing like how the Worker executes.
 */

const { execFile } = require('child_process');
const path = require('path');

const DB = path.join(__dirname, '..', '..', 'site', 'data', 'books.db');
let workerPromise = null;

function worker() {
  // The Worker is an ES module and this is CommonJS, so it is loaded through
  // a dynamic import rather than required.
  if (!workerPromise) workerPromise = import('../../workers/search/index.js');
  return workerPromise;
}

function run(sql, params) {
  // The sqlite3 CLI takes no bind parameters, so they are inlined here with
  // the same quoting the build uses. Only this dev path does it; the Worker
  // binds properly.
  let i = 0;
  const bound = sql.replace(/\?/g, () => {
    const v = params[i++];
    if (v === null || v === undefined) return 'NULL';
    return typeof v === 'number' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'";
  });
  return new Promise((resolve, reject) => {
    execFile('sqlite3', ['-json', DB, bound], { maxBuffer: 1 << 28 }, (err, stdout) => {
      if (err) return reject(err);
      const out = String(stdout).trim();
      try {
        resolve(out ? JSON.parse(out) : []);
      } catch (e) {
        reject(e);
      }
    });
  });
}

/**
 * A stand-in for D1's binding, backed by the sqlite3 CLI.
 *
 * This exists so the Worker's own page(), count() and facetCounts() run here
 * unchanged. Rebuilding those queries locally was the first version, and it
 * was already wrong within the hour: the Worker grew a fast path that reads
 * precomputed facet counts instead of a whole-catalogue GROUP BY, and the
 * local copy knew nothing about it. Two implementations of one query drifting
 * apart is the bug that looks correct from either side.
 */
function devEnv() {
  const statement = (sql, params) => {
    const exec = () => run(sql, params).then((results) => ({ results }));
    return {
      bind: (...bound) => statement(sql, bound),
      all: exec,
      first: () => exec().then((r) => r.results[0] || null),
      __exec: exec,
    };
  };
  const db = {
    prepare: (sql) => statement(sql, []),
    batch: (stmts) => Promise.all(stmts.map((st) => st.__exec())),
  };
  // Local site/data/books.db stores `docs` keyed by rowid matching `books.rowid`
  // rather than a separate `docs(id, doc)` D1 database. Rewrite that single
  // point lookup so the Worker's own bookById() runs locally unchanged.
  const docsDb = {
    prepare: (sql) => {
      const translated = sql.replace(
        /FROM docs WHERE id = \?/i,
        'FROM books b JOIN docs d ON d.rowid = b.rowid WHERE b.id = ?'
      );
      return statement(translated, []);
    },
    batch: (stmts) => Promise.all(stmts.map((st) => st.__exec())),
  };
  return { DB: db, DOCS_DB: docsDb };
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function sendHtml(res, status, body) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

/** Handles the request, or returns false so the static server can have it. */
function handle(req, res, url) {
  const p = url.pathname;
  const isBookPage = p === '/book' || p.startsWith('/book/');
  const isApi = p === '/api/search' || p === '/api/book' || p === '/api/books' || p === '/api/siblings';
  if (!isApi && !isBookPage) return false;

  worker()
    .then(async (W) => {
      const env = devEnv();

      if (p === '/api/search') {
        const q = (url.searchParams.get('q') || '').trim();
        const sort = url.searchParams.get('sort') || 'relevance';
        const offset = Number(url.searchParams.get('offset') || 0) || 0;
        const limit = Math.min(60, Number(url.searchParams.get('limit') || 18) || 18);
        const wantFacets = url.searchParams.get('facets') !== '0';

        const filters = {};
        for (const key of Object.keys(W.FACET_SQL)) {
          const values = url.searchParams.getAll(key).filter(Boolean);
          if (values.length) filters[key] = values;
        }

        const where = W.buildWhere(q, filters);
        const rows = await W.page(env, where, sort, limit, offset);
        const total = await W.count(env, where, filters);
        const facets = wantFacets ? await W.facetCounts(env, where, filters) : {};

        return sendJson(res, 200, {
          rows,
          total: total.n,
          totalExact: total.exact,
          facetScan: W.FACET_SCAN_CAP,
          facets,
        });
      }

      if (p === '/api/book') {
        const id = (url.searchParams.get('id') || '').trim();
        if (!id) return sendJson(res, 400, { error: 'missing id' });
        const result = await W.bookById(env, id);
        if (!result) return sendJson(res, 404, { error: 'not found', code: 'BOOK_NOT_FOUND' });
        return sendJson(res, 200, result);
      }

      if (p === '/api/books') {
        const ids = [...new Set(url.searchParams.getAll('id').map((v) => String(v || '').trim()).filter(Boolean))];
        if (ids.length > W.BOOKS_MAX) return sendJson(res, 400, { error: 'too many ids (max ' + W.BOOKS_MAX + ')' });
        const rows = await W.booksByIds(env, ids);
        return sendJson(res, 200, { rows });
      }

      if (p === '/api/siblings') {
        const isbn = (url.searchParams.get('isbn') || '').trim();
        const exclude = (url.searchParams.get('exclude') || '').trim();
        const rows = await W.siblings(env, isbn, exclude);
        return sendJson(res, 200, { rows });
      }

      let id = (url.searchParams.get('id') || '').trim();
      if (!id && p.startsWith('/book/')) {
        try { id = decodeURIComponent(p.slice('/book/'.length)).trim(); } catch (err) {
          return sendHtml(res, 400, '<!doctype html><meta charset="utf-8"><p>Invalid book id.</p>');
        }
      }
      if (!id) return sendHtml(res, 400, '<!doctype html><meta charset="utf-8"><p>Missing book id.</p>');
      const result = await W.bookById(env, id);
      if (!result) return sendHtml(res, 404, '<!doctype html><meta charset="utf-8"><p>Not found.</p>');
      return sendHtml(res, 200, W.renderBookPage(result.row, result.doc, url.href));
    })
    .catch((err) => {
      sendJson(res, 500, { error: String((err && err.message) || err) });
    });

  return true;
}

module.exports = { handle };
