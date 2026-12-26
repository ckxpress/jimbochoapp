/**
 * 神保町 search API.
 *
 * Why this exists: the site answered searches by reading a 473 MB SQLite file
 * in R2 over HTTP range requests, from the browser. That works, and browsing
 * is genuinely fast because the build precomputes a page per scope — but the
 * cost of anything not precomputed is serial round trips, and serial round
 * trips are latency times depth however good the network is.
 *
 * Measured on a Hong Kong 4G connection, which is the reader this is for:
 * 130 ms per request, about 49 requests for a cold search, so ~6 s; and a
 * publisher outside the 312 the build precomputes took over 45 s, because
 * counting facets means fetching every matching row one page at a time.
 * Precomputing all 38,053 publishers would need 1,163 MB, past what GitHub
 * Pages will host.
 *
 * Here the query runs beside the data, so a search is one round trip.
 */

import { avatarImage, handleMarket } from './market.js';
import { asBooks, COLUMNS, findBook, isbnSearch, listNumbers, withPaths } from './book.js';
import { authorPage, bookPage, publisherPage, userPage } from './page.js';
import { listAuthors } from './author.js';
import { listPublishers } from './publisher.js';
import Outside from '../../tools/d1/outside.js';

export { asBooks, COLUMNS, findBook, isbnSearch, withPaths };

/* Bumped by hand whenever this file changes, and returned with every search
 * response, so what is running can be told apart from what is in the
 * repository. Deploys now go through .github/workflows/worker.yml (wrangler
 * bundles market.js, auth.js and record.js with the shared site and tools
 * modules), so pasting this one file into the dashboard no longer works. */
const VERSION = '2026-12-27b';

const PAGE_MAX = 60;

/* How many values of one facet to return — the same cap the client holds. */
const FACET_LIMIT = 200;

/* How many matching rows a live facet count will look at. Beyond this the
   counts are a sample rather than a total, which the client shows with ≈.
   The alternative is reading every matching row of a broad query, eight
   times over, and billing says no. */
export const FACET_SCAN_CAP = 300;

/* The hard ceiling on a live COUNT(*).
 *
 * An exact count of a broad filter is inherently as expensive as the filter
 * is broad: 語言=中文 is 348,946 index entries read to print one number.
 * Most of those counts are precomputed (see count() below); this bounds what
 * is left, at the price of saying "20,000+" for a result set no reader is
 * going to page to the end of anyway. */
const COUNT_CAP = 20000;

/* Mirrors SQL_FACET in site/schema.js — the client sends facet keys, and the
   mapping from key to column lives in one place on each side. */
export const FACET_SQL = {
  publisher: 'publisher',
  year: "CASE WHEN year IS NULL THEN '' ELSE CAST(year AS TEXT) END",
  source: "dataset || '#' || COALESCE(src, 0)",
  classification: 'classification',
  language: 'language',
  dataset: 'dataset',
  availability: "CASE WHEN forsale = 1 THEN 'sale' WHEN forsale = 0 THEN 'nosale' ELSE '' END",
  identifier: "CASE WHEN isbn <> '' THEN 'isbn' ELSE '' END",
};

/* What a request actually costs, counted by the only party that knows.
 *
 * The caps above were chosen by arithmetic — 20,000 here, 300 there — and
 * never checked against a real request. `wrangler d1 info` cannot settle it
 * either: on 18 Nov 2026 its read_queries_24h sat at 0 through queries this
 * file had demonstrably just served, against the database id this Worker is
 * bound to. A counter that cannot see a query it received is not an
 * instrument to budget against.
 *
 * So the Worker reports its own bill. Every D1 result carries meta.rows_read;
 * summing it per request costs nothing and is exact. It leaves on the
 * response as x-rows-read, which makes the price of any query shape a curl
 * away, and a cache hit honestly reports 0 because a hit reads nothing.
 *
 * Wrapping env.DB rather than touching the five call sites keeps page(),
 * count() and facetCounts() unaware they are being metered — they take env,
 * so they take the wrapper. */
function meteredDb(db, meter) {
  const wrap = (stmt) => ({
    _d1: stmt,
    bind: (...args) => wrap(stmt.bind(...args)),
    all: async () => {
      const r = await stmt.all();
      meter.add(r && r.meta);
      return r;
    },
    /* .first() throws meta away, so this runs .all() and takes the head.
     * Every .first() in this file is a single-row aggregate — SUM or
     * COUNT — so nothing extra is materialised. */
    first: async (column) => {
      const r = await stmt.all();
      meter.add(r && r.meta);
      const row = r && r.results && r.results[0];
      if (!row) return null;
      return column === undefined ? row : row[column];
    },
  });
  return {
    prepare: (sql) => wrap(db.prepare(sql)),
    batch: async (stmts) => {
      const rs = await db.batch(stmts.map((st) => (st && st._d1) || st));
      for (const r of rs) meter.add(r && r.meta);
      return rs;
    },
  };
}

function newMeter() {
  return {
    rows: 0,
    queries: 0,
    add(m) {
      this.queries += 1;
      if (m && typeof m.rows_read === 'number') this.rows += m.rows_read;
    },
  };
}

/* Who may call this API from a browser. The site, and a local `npm start`
 * for development — the marketplace routes need a signed-in reader, and
 * there is no way to test sign-in against a page that cannot call them. */
// justbooks.store since Dec 2026; jimbocho.app kept while readers move over.
const ORIGINS = ['https://justbooks.store', 'https://jimbocho.app', 'http://localhost:8080'];

function corsFor(request) {
  const origin = request.headers.get('origin') || '';
  return {
    'access-control-allow-origin': ORIGINS.includes(origin) ? origin : ORIGINS[0],
    'access-control-allow-headers': 'authorization, content-type, x-invite',
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'access-control-max-age': '86400',
    vary: 'origin',
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsFor(request) });
    }
    if (/^\/(isbn|book)(\/|$)/.test(url.pathname)) return bookPage(request, env);
    if (/^\/publisher(\/|$)/.test(url.pathname)) return publisherPage(request, env, (names) => booksOf(env, names));
    if (/^\/author(\/|$)/.test(url.pathname)) return authorPage(request, env);
    if (/^\/(@|%40)/i.test(url.pathname)) return userPage(request, env);
    if (request.method === 'GET' && url.pathname.startsWith('/api/avatars/')) {
      return avatarImage(env, url.pathname.slice('/api/avatars/'.length));
    }
    if (url.pathname === '/api/record') {
      try {
        // key: any address a book page can have. id: one record, as the site
        // asked before Dec 2026; kept for pages still open from then.
        const key = url.searchParams.get('key');
        if (key !== null) {
          return json({ ...((await findBook(env, key)) || { row: null }), v: VERSION }, 200, {
            'cache-control': 'public, max-age=300',
          });
        }
        const id = url.searchParams.get('id') || '';
        return json({ ...(await bookRecord(env, id)), v: VERSION }, 200, {
          'cache-control': 'public, max-age=300',
        });
      } catch (err) {
        return json({ error: String(err && err.message || err), v: VERSION }, 500);
      }
    }
    if (url.pathname === '/api/book-numbers') {
      try {
        const after = clampInt(url.searchParams.get('after'), 0, 0, Number.MAX_SAFE_INTEGER);
        return json(await listNumbers(env, after), 200, { 'cache-control': 'no-store' });
      } catch (err) {
        return json({ error: String(err && err.message || err), v: VERSION }, 500);
      }
    }
    if (url.pathname === '/api/publishers' || url.pathname === '/api/authors') {
      try {
        const min = clampInt(url.searchParams.get('min'), 200, 5, Number.MAX_SAFE_INTEGER);
        const list = url.pathname === '/api/authors' ? { authors: await listAuthors(env, min) } : { publishers: await listPublishers(env, min) };
        return json(list, 200, { 'cache-control': 'public, max-age=300' });
      } catch (err) {
        return json({ error: String(err && err.message || err), v: VERSION }, 500);
      }
    }
    if (url.pathname === '/api/facet-counts') {
      try {
        const after = clampInt(url.searchParams.get('after'), 0, 0, Number.MAX_SAFE_INTEGER);
        return json(await listFacetCounts(env, after), 200, { 'cache-control': 'public, max-age=300' });
      } catch (err) {
        return json({ error: String(err && err.message || err), v: VERSION }, 500);
      }
    }
    if (url.pathname !== '/api/search') {
      const cors = corsFor(request);
      const respond = (body, status, headers) => json(body, status, { ...cors, ...(headers || {}) });
      const res = await handleMarket(request, env, respond);
      return res || respond({ error: 'not found' }, 404);
    }

    /* A Worker's own response is not cached at the edge by its cache-control
     * header the way an origin's would be — nothing is cached unless the
     * Worker puts it there. Without this every reader who opens the same
     * publisher, and every reader who hits the back button, pays full price
     * in D1 row reads for a byte-identical answer. The response depends on
     * the URL and nothing else: no cookies, no auth, one fixed CORS origin,
     * so the URL is the whole key.
     *
     * This was written expecting to be dormant: the Cache API is documented
     * as a no-op on a workers.dev subdomain. Measured on 2026-11-17 against
     * this deployment it is not — a repeated URL comes back `cf-cache-status:
     * HIT`, `x-cache: hit`, with an `age`, having read no rows. So the
     * five minutes below are real today. Treat that as observed rather than
     * guaranteed; it is Cloudflare's to change, and the custom domain in
     * wrangler.toml is still the place this is supported rather than lucky. */
    const cache = caches.default;
    const hit = await cache.match(request).catch(() => null);
    if (hit) {
      const r = new Response(hit.body, hit);
      r.headers.set('x-cache', 'hit');
      // Stored headers carry the numbers from the miss that filled this
      // entry; serving it again read nothing, and must not claim otherwise.
      r.headers.set('x-rows-read', '0');
      r.headers.set('x-d1-queries', '0');
      return r;
    }

    try {
      const q = (url.searchParams.get('q') || '').trim();
      const sort = url.searchParams.get('sort') || 'relevance';
      const offset = clampInt(url.searchParams.get('offset'), 0, 0, 100000);
      const limit = clampInt(url.searchParams.get('limit'), 18, 1, PAGE_MAX);
      const wantFacets = url.searchParams.get('facets') !== '0';
      // held=1: only the books readers hold, for the site to put on top of
      // a precomputed page. held=off: plain relevance (the shelf scanner
      // wants the best match, not the most-held one).
      const heldParam = url.searchParams.get('held') || '';

      // Filters arrive as repeated params: ?publisher=A&publisher=B&year=2024
      const filters = {};
      for (const key of Object.keys(FACET_SQL)) {
        const values = url.searchParams.getAll(key).filter(Boolean);
        if (values.length) filters[key] = values;
      }

      const meter = newMeter();
      const metered = { ...env, DB: meteredDb(env.DB, meter) };

      // ids=a,b,c: those records and nothing else, for the reader's shelf.
      // Answered here so the shelf does not depend on the catalogue file.
      const idsParam = url.searchParams.get('ids');
      if (idsParam !== null) {
        const rows = await withPaths(metered, await booksByIds(metered, idsParam.split(',').filter(Boolean).slice(0, IDS_MAX)));
        return json({ rows, total: rows.length, v: VERSION }, 200, {
          'cache-control': 'public, max-age=300',
          'x-rows-read': String(meter.rows),
          'x-d1-queries': String(meter.queries),
        });
      }

      const where = buildWhere((q && await isbnSearch(metered, q)) || q, filters);
      if (heldParam === '1') {
        const held = await asBooks(metered, await heldBooks(metered, where, sort, HELD_MAX));
        return json({ rows: held, total: held.length, v: VERSION }, 200, {
          'cache-control': 'public, max-age=300',
          'x-rows-read': String(meter.rows),
          'x-d1-queries': String(meter.queries),
        });
      }
      const rows = heldParam === 'off' || sort !== 'relevance'
        ? await page(metered, where, sort, limit, offset)
        : await heldFirstPage(metered, where, sort, limit, offset);
      const [placed, total, facets] = await Promise.all([
        // The shelf scanner looks for the very copy in the photo.
        heldParam === 'off' ? withPaths(metered, rows) : asBooks(metered, rows),
        count(metered, where, filters),
        wantFacets ? facetCounts(metered, where, filters) : {},
      ]);

      const res = json(
        // facetScan so the client marks ≈ at the cap the API actually used.
        // The file backend has its own, larger cap: reading 600 rows is
        // cheap there and expensive here, and a client that assumed one
        // number for both would mark the wrong counts approximate.
        // `taken` is how far this page moves the offset: several formats of one
        // book are one row. When everything fits here, the total is of books.
        {
          rows: placed,
          taken: rows.length,
          total: offset === 0 && rows.length < limit ? placed.length : total.n,
          totalExact: total.exact,
          facetScan: FACET_SCAN_CAP,
          facets,
          v: VERSION,
        },
        200,
        {
          // Short, because the catalogue is rebuilt and the same URL must not
          // keep answering from yesterday's import for long. Long enough that
          // a reader paging through one result set is not re-querying each
          // time.
          'cache-control': 'public, max-age=300',
          'x-cache': 'miss',
          'x-rows-read': String(meter.rows),
          'x-d1-queries': String(meter.queries),
        }
      );
      // Not awaited: the reader should not wait on the cache write, and on
      // a workers.dev subdomain it will not succeed at all.
      if (ctx && ctx.waitUntil) {
        ctx.waitUntil(cache.put(request, res.clone()).catch(() => {}));
      }
      return res;
    } catch (err) {
      return json({ error: String(err && err.message || err), v: VERSION }, 500);
    }
  },
};

/**
 * The WHERE clause and its bindings.
 *
 * `search` is the pre-tokenised bigram column; the caller has already turned
 * the query into an FTS5 MATCH expression with site/tokenize.js, which is why
 * the raw text is never interpolated here.
 */
export function buildWhere(match, filters, skipKey) {
  const clauses = [];
  const params = [];
  let from = 'books b';
  let filterCount = 0;

  if (match) {
    from = 'books_fts f JOIN books b ON b.rowid = f.rowid';
    clauses.push('f.books_fts MATCH ?');
    params.push(match);
  }

  for (const key of Object.keys(filters)) {
    if (key === skipKey) continue;
    const holes = filters[key].map(() => '?').join(',');
    clauses.push(FACET_SQL[key] + ' IN (' + holes + ')');
    params.push(...filters[key]);
    filterCount++;
  }

  return {
    from,
    sql: clauses.length ? ' WHERE ' + clauses.join(' AND ') : '',
    params,
    match,
    filterCount,
  };
}

/* How well the words fit, times how well known the book is.
 *
 * Words alone put "Atomic Habits" ninth for its own name, after journals and
 * workbooks that repeat it. The English titles from Open Library are numbered
 * most read first (tools/d1/outside.js), so the rowid says how well known one
 * is. The catalogue's own books, whose readers nobody counted, stand about
 * where the 50,000th of those does; among themselves their order is unchanged.
 * bm25() is negative, so a larger factor means further up. */
const RELEVANCE = 'bm25(books_fts) * CASE' +
  ' WHEN b.rowid < ' + Outside.ROWID_BASE + ' OR b.rowid >= ' + Outside.ROWID_END + ' THEN 1.5' +
  [[100, 5], [300, 3.5], [2000, 2.5], [10000, 2], [50000, 1.5], [150000, 1.2]]
    .map(([n, factor]) => ' WHEN b.rowid < ' + (Outside.ROWID_BASE + n) + ' THEN ' + factor).join('') +
  ' ELSE 1 END';

export function order(sort, hasMatch) {
  const t = 'b.zh_first, b.title_display';
  switch (sort) {
    case 'title': return t;
    case 'title-desc': return 'b.zh_first, b.title_display DESC';
    case 'year': return "b.year, b.cover = '', " + t;
    case 'year-desc': return "b.year DESC, b.cover = '' DESC, b.zh_first DESC, b.title_display DESC";
    case 'publisher': return "b.publisher, b.cover = '', " + t;
    default: return hasMatch ? RELEVANCE : "b.cover = '', " + t;
  }
}

/* How many readers hold each book: a copy listed and not yet gone. The
 * copies table is small next to books, so counting it per search is cheap;
 * when it is not, this becomes a table kept up to date on each listing. */
// Who holds a book: a copy listed and not yet gone, or the book on their
// signed-in shelf. Each reader counts once per book.
const HOLDINGS =
  "SELECT book_id, uid FROM copies WHERE status IN ('available', 'reserved')" +
  ' UNION SELECT book_id, uid FROM shelves';
const HELD_CTE =
  'WITH held AS (SELECT book_id, COUNT(*) AS n FROM (' + HOLDINGS + ') GROUP BY book_id) ';
const HELD_MAX = 500;

/** The held books matching a search, most-held first, then the usual order. */
export async function heldBooks(env, where, sort, max) {
  const from = 'held h JOIN books b ON b.id = h.book_id' +
    (where.match ? ' JOIN books_fts f ON f.rowid = b.rowid' : '');
  const sql = HELD_CTE + 'SELECT ' + COLUMNS + ', h.n AS holders FROM ' + from + where.sql +
    ' ORDER BY h.n DESC, ' + order(sort, !!where.match) + ' LIMIT ?';
  try {
    const res = await env.DB.prepare(sql).bind(...where.params, max).all();
    return res.results || [];
  } catch (err) {
    // No marketplace tables (a bare search database): nothing is held.
    if (/no such table/.test(String(err && err.message))) return [];
    throw err;
  }
}

/**
 * The default ranking: books more readers hold come first, by how many
 * hold them; everything else follows in the usual order. The held books are
 * few, so they are fetched whole and the page is cut from held + the rest.
 */
export async function heldFirstPage(env, where, sort, limit, offset) {
  const held = await heldBooks(env, where, sort, HELD_MAX);
  if (!held.length) return page(env, where, sort, limit, offset);
  const top = held.slice(offset, offset + limit);
  if (top.length === limit) return top;
  const rest = {
    ...where,
    sql: (where.sql ? where.sql + ' AND ' : ' WHERE ') +
      'b.id NOT IN (SELECT book_id FROM (' + HOLDINGS + '))',
  };
  const more = await page(env, rest, sort, limit - top.length, Math.max(0, offset - held.length));
  return top.concat(more);
}

export const IDS_MAX = 500;

/** Records by id, in batches under D1's 100-binding limit. Unknown ids are skipped. */
export async function booksByIds(env, ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const res = await env.DB.prepare(
      'SELECT ' + COLUMNS + ' FROM books b WHERE b.id IN (' + chunk.map(() => '?').join(',') + ')'
    ).bind(...chunk).all();
    out.push(...(res.results || []));
  }
  return out;
}

/**
 * Everything a book page shows, in one round trip: the row, the deflated
 * detail blob as hex, and the other records sharing its ISBN.
 *
 * `doc` is null until tools/d1/sync.js has loaded the `docs` table, which
 * waits for the paid plan (see D1_DOCS there). The browser then reads the
 * detail from the file in R2, as it always did.
 */
export async function bookRecord(env, id) {
  const all = (sql, ...params) => env.DB.prepare(sql).bind(...params).all().then((r) => r.results || []);
  const [rows, docs, siblings] = await Promise.all([
    all('SELECT ' + COLUMNS + ' FROM books b WHERE b.id = ?', id),
    all('SELECT hex(d.doc) AS doc FROM books b JOIN docs d ON d.rowid = b.rowid WHERE b.id = ?', id)
      .catch((err) => {
        if (/no such table/.test(String(err && err.message))) return [];
        throw err;
      }),
    all(
      'SELECT ' + COLUMNS + " FROM books b WHERE b.isbn = (SELECT isbn FROM books WHERE id = ? AND isbn <> '')" +
        ' AND b.id <> ? ORDER BY b.dataset, b.zh_first, b.title_display LIMIT 200',
      id, id
    ),
  ]);
  return { row: rows[0] || null, doc: docs.length ? docs[0].doc : null, siblings };
}

export async function page(env, where, sort, limit, offset) {
  const sql =
    'SELECT ' + COLUMNS + ' FROM ' + where.from + where.sql +
    ' ORDER BY ' + order(sort, !!where.match) + ' LIMIT ? OFFSET ?';
  const res = await env.DB.prepare(sql).bind(...where.params, limit, offset).all();
  return res.results || [];
}

/** The first books of a publisher under any of its names, for its page. */
export async function booksOf(env, names) {
  const filters = { publisher: names };
  const where = buildWhere('', filters);
  const [rows, total] = await Promise.all([
    page(env, where, 'relevance', PAGE_MAX, 0).then((found) => asBooks(env, found)),
    count(env, where, filters),
  ]);
  return { rows, total: total.n };
}

const COUNTS_PAGE = 20000;

/** Every precomputed count, a page at a time, for the site build to print the
 * same totals search does: books that live only in D1 are in no file it has. */
export async function listFacetCounts(env, after) {
  const res = await env.DB.prepare(
    'SELECT rowid AS at, scope, facet, value, n FROM facet_counts WHERE rowid > ? ORDER BY rowid LIMIT ' + COUNTS_PAGE
  ).bind(after).all();
  const rows = res.results || [];
  return {
    counts: rows.map((r) => [r.scope, r.facet, r.value, r.n]),
    next: rows.length === COUNTS_PAGE ? rows[rows.length - 1].at : null,
  };
}

/**
 * Sum the precomputed counts for some values of one facet, or null.
 *
 * Null means "not all of them were there", and the caller must count live —
 * never a partial sum, which would look like an answer and be wrong. The
 * table keeps the top 200 values per scope, so what goes missing is the long
 * tail, which is the cheap end to count anyway.
 */
async function sumFacet(env, scope, facet, values) {
  const holes = values.map(() => '?').join(',');
  const hit = await env.DB.prepare(
    'SELECT COUNT(*) AS found, SUM(n) AS n FROM facet_counts' +
    ' WHERE scope = ? AND facet = ? AND value IN (' + holes + ')'
  ).bind(scope, facet, ...values).first();
  if (!hit || hit.found !== values.length) return null;
  return hit.n || 0;
}

/**
 * How many records match — read rather than counted wherever possible.
 *
 * COUNT(*) has no shortcut: counting 語言=中文 exactly means reading all
 * 348,946 index entries, and D1 bills rows read. Two page views of a broad
 * filter cost more than the whole day's free allowance is worth spending on
 * a number printed above the grid.
 *
 * But the build already counted these. facet_counts holds n per value of
 * every facet, and a facet's values are disjoint — each record has exactly
 * one publisher, one language, one year — so for a request filtered on a
 * single facet the total is the sum of those rows, exact, for one read.
 *
 * The table keeps only the top 200 values per facet, which sounds like a gap
 * and is not: the values it leaves out are the rare ones, and a rare value is
 * precisely the one that is cheap to count live. The expensive values are
 * always present, because expensive means many records means top 200.
 *
 * Returns { n, exact }. Inexact means the live count hit COUNT_CAP.
 */
export async function count(env, where, filters) {
  const keys = filters ? Object.keys(filters) : [];

  // Nothing narrowing it at all: the whole catalogue. COUNT(*) on books is
  // 446,090 rows read for a number that never changes between imports, and
  // every dataset's count is already sitting in facet_counts — sixteen rows,
  // and they are complete, because every record belongs to exactly one.
  if (!where.match && keys.length === 0) {
    const all = await env.DB.prepare(
      "SELECT SUM(n) AS n FROM facet_counts WHERE scope = '' AND facet = 'dataset'"
    ).first();
    if (all && all.n) return { n: all.n, exact: true };
  }

  if (!where.match && keys.length === 1) {
    const hit = await sumFacet(env, '', keys[0], filters[keys[0]]);
    if (hit !== null) return { n: hit, exact: true };
  }

  // Two facets, and the build also counted each facet *within* each value of
  // every other one — scope 'language:zh', facet 'year', value '2024' is
  // 85,102. So 語言=中文 + 出版年份=2024 is one read rather than the 85,102
  // the live count would have to look at before it could say the number.
  // Either facet can play the scope; it has to hold a single value to be one.
  if (!where.match && keys.length === 2) {
    for (const [scopeKey, listKey] of [[keys[0], keys[1]], [keys[1], keys[0]]]) {
      if (filters[scopeKey].length !== 1) continue;
      const hit = await sumFacet(
        env, scopeKey + ':' + filters[scopeKey][0], listKey, filters[listKey]
      );
      if (hit !== null) return { n: hit, exact: true };
    }
  }

  // Counting the FTS table alone where nothing else narrows it: joining books
  // would visit a row per match for a number the index already knows.
  const inner = where.match && where.filterCount === 0
    ? 'SELECT 1 FROM books_fts WHERE books_fts MATCH ?'
    : 'SELECT 1 FROM ' + where.from + where.sql;
  // The LIMIT is inside the subquery so it bounds rows *read*, not just rows
  // returned — SQLite stops the scan once it has that many. One over the cap,
  // so the result says whether there were more.
  const res = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM (' + inner + ' LIMIT ' + (COUNT_CAP + 1) + ')'
  ).bind(...where.params).first();
  const n = (res && res.n) || 0;
  return n > COUNT_CAP ? { n: COUNT_CAP, exact: false } : { n, exact: true };
}

/**
 * Facet counts over the whole result set, exact.
 *
 * This is the part the file-over-HTTP version could not do: every facet needs
 * a column the browse index does not carry, so it had to fetch each matching
 * row, which is one network round trip per row. Here it is a GROUP BY next to
 * the data, and the counts are exact rather than sampled — no more ≈ markers.
 *
 * A facet is never narrowed by a filter on itself, so the reader can still see
 * the other values of a facet they have already filtered by and switch to one.
 */
export async function facetCounts(env, where, filters) {
  const out = {};
  const keys = Object.keys(FACET_SQL);

  const queries = keys.map((key) => {
    // A facet is never narrowed by a filter on itself, so a reader who has
    // picked one publisher can still see the others and switch.
    const w = buildWhere(where.match, filters, key);

    // Dropping that clause can leave nothing narrowing the query at all —
    // which is exactly what happens for the publisher facet on a
    // publisher-filtered page, the commonest request this API serves. As a
    // GROUP BY that reads all 446,090 rows, and with eight facets per
    // request it exhausted D1's five-million-row daily allowance in a few
    // dozen requests. The build already computes these counts; read them.
    if (!w.match && w.filterCount === 0) {
      return env.DB.prepare(
        "SELECT value AS v, n FROM facet_counts WHERE scope = '' AND facet = ?" +
        ' ORDER BY n DESC, value LIMIT ' + FACET_LIMIT
      ).bind(key);
    }

    // Still narrowed by something, so it has to be counted live — but over a
    // bounded number of rows. Past the cap the counts describe a sample, and
    // the client already marks sampled counts with ≈ rather than presenting
    // them as exact.
    const sql =
      'SELECT v, COUNT(*) AS n FROM (SELECT ' + FACET_SQL[key] + ' AS v FROM ' +
      w.from + w.sql + ' LIMIT ' + FACET_SCAN_CAP + ')' +
      " WHERE v <> '' GROUP BY v ORDER BY n DESC, v LIMIT " + FACET_LIMIT;
    return env.DB.prepare(sql).bind(...w.params);
  });

  const results = await env.DB.batch(queries);
  results.forEach((res, i) => {
    out[keys[i]] = (res.results || []).map((r) => ({ v: r.v, n: r.n }));
  });
  return out;
}

function clampInt(raw, fallback, min, max) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Every response carries the CORS header, errors included.
 *
 * It used to be attached only to the success path. The first real failure —
 * D1's daily row limit — therefore came back as a 500 with no header, and the
 * browser reported "No 'Access-Control-Allow-Origin' header is present". The
 * Worker was saying exactly what was wrong and the message could not be read.
 * An error nobody can see is worse than the error.
 */
function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // Search results are public and carry no credentials, so any origin
      // may read them; this also keeps one cached copy right for every origin.
      'access-control-allow-origin': '*',
      ...(headers || {}),
    },
  });
}
