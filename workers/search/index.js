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

/* Bumped by hand whenever this file changes.
 *
 * The Worker is deployed by pasting this file into the dashboard editor,
 * because `wrangler deploy` needs permissions the D1 token deliberately does
 * not carry. A paste leaves no deployment record and no version, so there was
 * no way to tell whether what is running is what is in the repository —
 * which matters most exactly when something is wrong and the first question
 * is whether the fix is even live. The answer now comes back with every
 * response. */
const VERSION = '2026-12-17a';

const PAGE_MAX = 60;
export const BOOKS_MAX = 100;
export const SIBLINGS_MAX = 200;
const SITE_ORIGIN = 'https://jimbocho.app';

/* Mirrors DOC_FIELDS in site/doc-codec.js (kept inline so this Worker stays a
 * single self-contained file for dashboard paste deploys; guarded by tests). */
export const DOC_FIELDS = [
  'place',
  'dateRaw',
  'edition',
  'notes',
  'physical',
  'isbns',
  'series',
  'authors',
  'price',
  'issn',
  'serial',
  'frequency',
  'statementOfResponsibility',
  'titleFull',
  'extra',
  'description',
  'copyright',
];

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

export const COLUMNS =
  'b.id, b.dataset, b.title, b.parallel_title, b.subtitle, b.authors, b.publisher,' +
  ' b.year, b.isbn, b.classification, b.language, b.series, b.ref, b.src,' +
  ' b.price, b.currency, b.forsale, b.cover';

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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const isBookPage = path === '/book' || path.startsWith('/book/');
    const isApi = path === '/api/search' || path === '/api/book' || path === '/api/books' || path === '/api/siblings';
    if (!isApi && !isBookPage) return json({ error: 'not found', v: VERSION }, 404);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json({ error: 'method not allowed', v: VERSION }, 405);
    }

    /* A Worker's own response is not cached at the edge by its cache-control
     * header the way an origin's would be — nothing is cached unless the
     * Worker puts it there. Without this every reader who opens the same
     * publisher, book, or shared shelf pays full price in D1 row reads for a
     * byte-identical answer. Every route here is public and read-only, so the
     * URL is the whole key.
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
      const meter = newMeter();
      const metered = {
        ...env,
        DB: meteredDb(env.DB, meter),
        DOCS_DB: env.DOCS_DB ? meteredDb(env.DOCS_DB, meter) : null,
      };
      const metaHeaders = () => ({
        // Short, because the catalogue is rebuilt and the same URL must not
        // keep answering from yesterday's import for long. Long enough that
        // a reader paging through results or opening shared links is not
        // re-querying D1 each time.
        'cache-control': 'public, max-age=300',
        'x-cache': 'miss',
        'x-rows-read': String(meter.rows),
        'x-d1-queries': String(meter.queries),
      });

      let res;
      if (path === '/api/search') {
        res = await handleSearch(url, metered, metaHeaders);
      } else if (path === '/api/book') {
        res = await handleBook(url, metered, metaHeaders);
      } else if (path === '/api/books') {
        res = await handleBooks(url, metered, metaHeaders);
      } else if (path === '/api/siblings') {
        res = await handleSiblings(url, metered, metaHeaders);
      } else {
        res = await handleBookPage(url, metered, metaHeaders);
      }

      // Only cache 200 responses, and never block the reader on the cache write.
      if (res.status === 200 && ctx && ctx.waitUntil) {
        ctx.waitUntil(cache.put(request, res.clone()).catch(() => {}));
      }
      return res;
    } catch (err) {
      return json({ error: String(err && err.message || err), v: VERSION }, 500);
    }
  },
};

async function handleSearch(url, metered, metaHeaders) {
  const q = (url.searchParams.get('q') || '').trim();
  const sort = url.searchParams.get('sort') || 'relevance';
  const offset = clampInt(url.searchParams.get('offset'), 0, 0, 100000);
  const limit = clampInt(url.searchParams.get('limit'), 18, 1, PAGE_MAX);
  const wantFacets = url.searchParams.get('facets') !== '0';

  // Filters arrive as repeated params: ?publisher=A&publisher=B&year=2024
  const filters = {};
  for (const key of Object.keys(FACET_SQL)) {
    const values = url.searchParams.getAll(key).filter(Boolean);
    if (values.length) filters[key] = values;
  }

  const where = buildWhere(q, filters);
  const rows = await page(metered, where, sort, limit, offset);
  const total = await count(metered, where, filters);
  const facets = wantFacets ? await facetCounts(metered, where, filters) : {};

  return json(
    // facetScan so the client marks ≈ at the cap the API actually used.
    // The file backend has its own, larger cap: reading 600 rows is
    // cheap there and expensive here, and a client that assumed one
    // number for both would mark the wrong counts approximate.
    { rows, total: total.n, totalExact: total.exact, facetScan: FACET_SCAN_CAP, facets, v: VERSION },
    200,
    metaHeaders()
  );
}

async function handleBook(url, metered, metaHeaders) {
  const id = (url.searchParams.get('id') || '').trim();
  if (!id) return json({ error: 'missing id', v: VERSION }, 400);

  const result = await bookById(metered, id);
  if (!result) return json({ error: 'not found', code: 'BOOK_NOT_FOUND', v: VERSION }, 404);

  return json(
    { row: result.row, doc: result.doc, hasDoc: result.hasDoc, v: VERSION },
    200,
    metaHeaders()
  );
}

async function handleBooks(url, metered, metaHeaders) {
  const raw = url.searchParams.getAll('id');
  const ids = [];
  const seen = new Set();
  for (const v of raw) {
    const id = String(v || '').trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  if (!ids.length) return json({ rows: [], v: VERSION }, 200, metaHeaders());
  if (ids.length > BOOKS_MAX) {
    return json({ error: 'too many ids (max ' + BOOKS_MAX + ')', v: VERSION }, 400);
  }

  const rows = await booksByIds(metered, ids);
  return json({ rows, v: VERSION }, 200, metaHeaders());
}

async function handleSiblings(url, metered, metaHeaders) {
  const isbn = (url.searchParams.get('isbn') || '').trim();
  const exclude = (url.searchParams.get('exclude') || '').trim();
  if (!isbn) return json({ rows: [], v: VERSION }, 200, metaHeaders());

  const rows = await siblings(metered, isbn, exclude);
  return json({ rows, v: VERSION }, 200, metaHeaders());
}

async function handleBookPage(url, metered, metaHeaders) {
  let id = (url.searchParams.get('id') || '').trim();
  if (!id && url.pathname.startsWith('/book/')) {
    try {
      id = decodeURIComponent(url.pathname.slice('/book/'.length)).trim();
    } catch (err) {
      return html('<!doctype html><meta charset="utf-8"><title>Bad request</title><p>Invalid book id.</p>', 400);
    }
  }
  if (!id) {
    return html('<!doctype html><meta charset="utf-8"><title>Not found — 神保町</title><p>Missing book id.</p>', 400);
  }

  const result = await bookById(metered, id);
  if (!result) {
    return html(
      '<!doctype html><html lang="zh-Hant-HK"><meta charset="utf-8">' +
      '<title>找不到書目 — 神保町 jimbocho.app</title>' +
      '<p>找不到此書目記錄。<a href="' + SITE_ORIGIN + '/">返回神保町</a></p></html>',
      404
    );
  }

  return html(renderBookPage(result.row, result.doc, url.href), 200, metaHeaders());
}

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

export function order(sort, hasMatch) {
  const t = 'b.zh_first, b.title_display';
  switch (sort) {
    case 'title': return t;
    case 'title-desc': return 'b.zh_first, b.title_display DESC';
    case 'year': return "b.year, b.cover = '', " + t;
    case 'year-desc': return "b.year DESC, b.cover = '' DESC, b.zh_first DESC, b.title_display DESC";
    case 'publisher': return "b.publisher, b.cover = '', " + t;
    default: return hasMatch ? 'bm25(books_fts)' : "b.cover = '', " + t;
  }
}

export async function page(env, where, sort, limit, offset) {
  const sql =
    'SELECT ' + COLUMNS + ' FROM ' + where.from + where.sql +
    ' ORDER BY ' + order(sort, !!where.match) + ' LIMIT ? OFFSET ?';
  const res = await env.DB.prepare(sql).bind(...where.params, limit, offset).all();
  return res.results || [];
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

/**
 * One book's browse row plus its full `docs` payload when DOCS_DB is bound.
 *
 * Both queries fire in parallel so a book page pays one Worker round trip and
 * two index seeks (`idx_id` on `books`, PRIMARY KEY on `docs`). When DOCS_DB
 * is not bound yet, `hasDoc` is false so the client can fall back to the R2
 * database file seamlessly during rollout.
 */
export async function bookById(env, id) {
  const rowQuery = env.DB.prepare(
    'SELECT ' + COLUMNS + ' FROM books b WHERE b.id = ? LIMIT 1'
  ).bind(id).first();

  const docQuery = env.DOCS_DB
    ? env.DOCS_DB.prepare(
        "SELECT CASE WHEN typeof(doc) = 'blob' THEN hex(doc) ELSE doc END AS doc," +
        ' typeof(doc) AS doc_type FROM docs WHERE id = ? LIMIT 1'
      ).bind(id).first()
    : Promise.resolve(null);

  const [row, docRow] = await Promise.all([rowQuery, docQuery]);
  if (!row) return null;

  const doc = docRow ? await inflateDocValue(docRow.doc, docRow.doc_type) : null;
  return { row, doc, hasDoc: docRow !== null };
}

/**
 * Batch lookup for "我的書架" and shared shelf links — preserves requested ID
 * order and omits unknown IDs, matching SqliteSource.byIds().
 */
export async function booksByIds(env, ids) {
  if (!ids || !ids.length) return [];
  const slice = ids.slice(0, BOOKS_MAX);
  const holes = slice.map(() => '?').join(',');
  const res = await env.DB.prepare(
    'SELECT ' + COLUMNS + ' FROM books b WHERE b.id IN (' + holes + ')'
  ).bind(...slice).all();
  const byId = new Map();
  for (const r of res.results || []) byId.set(r.id, r);
  const out = [];
  for (const id of slice) {
    const hit = byId.get(id);
    if (hit) out.push(hit);
  }
  return out;
}

/**
 * Every other record carrying the same ISBN, using idx_isbn.
 * Mirrors SqliteSource.siblings() in site/app.js.
 */
export async function siblings(env, isbn, exclude) {
  if (!isbn) return [];
  const res = await env.DB.prepare(
    'SELECT ' + COLUMNS + ' FROM books b WHERE b.isbn = ? AND b.id <> ?' +
    ' ORDER BY b.dataset, b.zh_first, b.title_display LIMIT ' + SIBLINGS_MAX
  ).bind(isbn, exclude || '').all();
  return res.results || [];
}

/**
 * Inflates a `docs.doc` value into the parsed JSON payload (either the
 * positional array from site/doc-codec.js or a legacy object).
 *
 * Accepts hex-encoded raw-deflate blobs (from SQL `hex(doc)`), raw byte
 * buffers/arrays, or plain JSON text.
 */
export async function inflateDocValue(value, docType) {
  if (value === null || value === undefined || value === '') return null;
  if (docType === 'text' || (typeof value === 'string' && /^[\s]*[\[{]/.test(value))) {
    try { return JSON.parse(value); } catch (err) { return null; }
  }

  let bytes;
  if (typeof value === 'string') {
    bytes = hexToBytes(value);
  } else if (value instanceof Uint8Array) {
    bytes = value;
  } else if (value instanceof ArrayBuffer) {
    bytes = new Uint8Array(value);
  } else if (Array.isArray(value)) {
    bytes = new Uint8Array(value);
  } else {
    return null;
  }
  if (!bytes || !bytes.length) return null;

  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const text = await new Response(stream).text();
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}

function hexToBytes(hex) {
  const clean = String(hex).trim();
  if (!clean || clean.length % 2 !== 0) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    const b = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(b)) return null;
    out[i] = b;
  }
  return out;
}

export function decodeDocFields(value) {
  if (!value) return {};
  if (!Array.isArray(value)) return value;
  const out = {};
  for (let i = 0; i < value.length && i < DOC_FIELDS.length; i++) {
    if (value[i] !== null && value[i] !== undefined) out[DOC_FIELDS[i]] = value[i];
  }
  return out;
}

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

function displayTitle(row) {
  const title = String(row.title || '');
  const parallel = String(row.parallel_title || '');
  if (!CJK_RE.test(title) && CJK_RE.test(parallel)) return parallel;
  return title || parallel || row.id;
}

function secondaryTitle(row, primary) {
  const parts = [];
  if (row.subtitle) parts.push(row.subtitle);
  const other = primary === row.parallel_title ? row.title : row.parallel_title;
  if (other && other !== primary) parts.push(other);
  return parts.join(' · ');
}

/**
 * Lightweight, crawlable HTML card with Open Graph + JSON-LD Book metadata for
 * shared book links (`/book/<id>` or `/book?id=<id>`).
 */
export function renderBookPage(row, rawDoc, pageUrl) {
  const doc = decodeDocFields(rawDoc);
  const title = displayTitle(row);
  const sub = secondaryTitle(row, title);
  const appUrl = SITE_ORIGIN + '/#/book/' + encodeURIComponent(row.id);
  const canonical = pageUrl || (SITE_ORIGIN + '/book/' + encodeURIComponent(row.id));

  const authors = Array.isArray(doc.authors) && doc.authors.length
    ? doc.authors.map((a) => (typeof a === 'string' ? a : (a.display || a.name || ''))).filter(Boolean)
    : (row.authors ? String(row.authors).split(', ').filter(Boolean) : []);

  const summaryBits = [
    authors.length ? authors.join('、') : '',
    row.publisher || '',
    row.year ? String(row.year) : '',
    row.isbn ? 'ISBN ' + row.isbn : '',
    row.classification || '',
  ].filter(Boolean);
  const desc = (doc.description && doc.description.text)
    || (summaryBits.length ? summaryBits.join(' · ') + ' — 神保町香港及臺灣書刊目錄' : '神保町香港及臺灣書刊目錄');
  const image = row.cover || (SITE_ORIGIN + '/apple-touch-icon.png');
  const pageTitle = title + ' — 神保町 jimbocho.app';

  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Book',
    name: title,
    ...(sub ? { alternateName: sub } : {}),
    ...(authors.length ? { author: authors.map((name) => ({ '@type': 'Person', name })) } : {}),
    ...(row.publisher ? { publisher: { '@type': 'Organization', name: row.publisher } } : {}),
    ...(row.year ? { datePublished: String(row.year) } : {}),
    ...(row.isbn ? { isbn: row.isbn } : {}),
    ...(row.language ? { inLanguage: row.language } : {}),
    ...(row.cover ? { image: row.cover } : {}),
    url: appUrl,
  };

  const rows = [
    ['作者', authors.join('、')],
    ['出版者', row.publisher],
    ['出版年份', doc.dateRaw || (row.year ? String(row.year) : '')],
    ['ISBN', row.isbn],
    ['類別', row.classification],
    ['叢書', (doc.series && doc.series.title) || row.series],
    ['版次', doc.edition],
    ['稽核項', doc.physical && doc.physical.raw],
  ].filter(([, v]) => v);

  return '<!doctype html>\n<html lang="zh-Hant-HK">\n<head>\n' +
    '<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<title>' + escHtml(pageTitle) + '</title>\n' +
    '<meta name="description" content="' + escHtml(desc) + '">\n' +
    '<link rel="canonical" href="' + escHtml(canonical) + '">\n' +
    '<link rel="icon" type="image/png" sizes="32x32" href="' + SITE_ORIGIN + '/favicon.png">\n' +
    '<meta property="og:type" content="book">\n' +
    '<meta property="og:site_name" content="神保町">\n' +
    '<meta property="og:title" content="' + escHtml(title) + '">\n' +
    '<meta property="og:description" content="' + escHtml(desc) + '">\n' +
    '<meta property="og:image" content="' + escHtml(image) + '">\n' +
    '<meta property="og:url" content="' + escHtml(canonical) + '">\n' +
    (row.isbn ? '<meta property="book:isbn" content="' + escHtml(row.isbn) + '">\n' : '') +
    (row.year ? '<meta property="book:release_date" content="' + escHtml(String(row.year)) + '">\n' : '') +
    '<meta name="twitter:card" content="summary">\n' +
    '<meta name="twitter:title" content="' + escHtml(title) + '">\n' +
    '<meta name="twitter:description" content="' + escHtml(desc) + '">\n' +
    '<meta name="twitter:image" content="' + escHtml(image) + '">\n' +
    '<script type="application/ld+json">' + JSON.stringify(ld).replace(/</g, '\\u003c') + '</script>\n' +
    '<style>' +
      'body{font-family:-apple-system,BlinkMacSystemFont,"Noto Sans TC","PingFang HK",sans-serif;margin:0;color:#1d1d1f;background:#faf8f5;line-height:1.6}' +
      'header{display:flex;justify-content:space-between;align-items:center;padding:14px 20px;border-bottom:1px solid #e6e1d8;background:#fff}' +
      'header a{text-decoration:none;color:inherit}header .brand{font-weight:700}header small{font-weight:400;color:#666}' +
      'main{max-width:720px;margin:28px auto;padding:0 20px}' +
      '.card{display:flex;gap:24px;flex-wrap:wrap;background:#fff;border:1px solid #e6e1d8;border-radius:12px;padding:24px}' +
      '.cover{width:140px;flex-shrink:0;border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.12);object-fit:cover}' +
      '.meta{flex:1;min-width:220px}h1{margin:0 0 6px;font-size:1.45rem;line-height:1.3}' +
      '.sub{margin:0 0 14px;color:#555;font-size:.95rem}' +
      'dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:0 0 18px;font-size:.92rem}' +
      'dt{color:#666}dd{margin:0}' +
      '.cta{display:inline-block;padding:10px 16px;border-radius:8px;background:#1d1d1f;color:#fff;text-decoration:none;font-weight:600;font-size:.95rem}' +
    '</style>\n' +
    '</head>\n<body>\n' +
    '<header><a class="brand" href="' + SITE_ORIGIN + '/">神保町 <small>jimbocho.app</small></a>' +
    '<a href="' + escHtml(appUrl) + '">在目錄中開啟 →</a></header>\n' +
    '<main><article class="card">' +
    (row.cover ? '<img class="cover" src="' + escHtml(row.cover) + '" alt="' + escHtml(title) + '">' : '') +
    '<div class="meta"><h1>' + escHtml(title) + '</h1>' +
    (sub ? '<p class="sub">' + escHtml(sub) + '</p>' : '') +
    (rows.length ? '<dl>' + rows.map(([k, v]) => '<dt>' + escHtml(k) + '</dt><dd>' + escHtml(v) + '</dd>').join('') + '</dl>' : '') +
    '<a class="cta" href="' + escHtml(appUrl) + '">在神保町目錄中開啟 →</a>' +
    '</div></article></main>\n</body>\n</html>\n';
}

function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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
      'access-control-allow-origin': 'https://jimbocho.app',
      ...(headers || {}),
    },
  });
}

function html(body, status, headers) {
  return new Response(body, {
    status: status || 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      ...(headers || {}),
    },
  });
}
