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
const fs = require('fs');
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
  return {
    DB: {
      prepare: (sql) => statement(sql, []),
      batch: (stmts) => Promise.all(stmts.map((st) => st.__exec())),
    },
  };
}

function send(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

/** Handles the request, or returns false so the static server can have it. */
function handle(req, res, url) {
  if (/^\/(isbn\/|book\/|@)/.test(url.pathname)) {
    // The page the Worker writes in production, around the local index.html.
    const shell = () => fs.promises.readFile(path.join(__dirname, '..', '..', 'site', 'index.html'), 'utf8');
    import('../../workers/search/page.js')
      .then((P) => (/^\/(isbn|book)\//.test(url.pathname) ? P.bookPage : P.userPage)(new Request('http://localhost' + req.url), devEnv(), shell))
      .then(async (out) => {
        const headers = Object.fromEntries(out.headers);
        if (headers.location) headers.location = headers.location.replace(/^https:\/\/[^/]+/, '');
        res.writeHead(out.status, headers);
        res.end(await out.text());
      })
      .catch((err) => send(res, 500, { error: String((err && err.message) || err) }));
    return true;
  }
  if (url.pathname === '/api/record') {
    worker()
      .then((W) => (url.searchParams.has('key')
        ? W.findBook(devEnv(), url.searchParams.get('key')).then((b) => b || { row: null })
        : W.bookRecord(devEnv(), url.searchParams.get('id') || '')))
      .then((out) => send(res, 200, out), (err) => send(res, 500, { error: String((err && err.message) || err) }));
    return true;
  }
  if (url.pathname !== '/api/search') return false;

  worker()
    .then(async (W) => {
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

      const env = devEnv();
      const where = W.buildWhere((q && await W.isbnSearch(env, q)) || q, filters);
      const found = await W.page(env, where, sort, limit, offset);
      const rows = await W.asBooks(env, found);
      const total = await W.count(env, where, filters);
      const facets = wantFacets ? await W.facetCounts(env, where, filters) : {};

      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'access-control-allow-origin': '*',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({
        rows,
        taken: found.length,
        total: offset === 0 && found.length < limit ? rows.length : total.n,
        totalExact: total.exact,
        facetScan: W.FACET_SCAN_CAP,
        facets,
      }));
    })
    .catch((err) => {
      res.writeHead(500, {
        'content-type': 'application/json; charset=utf-8',
        'access-control-allow-origin': '*',
      });
      res.end(JSON.stringify({ error: String((err && err.message) || err) }));
    });

  return true;
}

module.exports = { handle };
