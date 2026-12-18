/**
 * End-to-end unit tests for Stage 1 Worker routes (/api/book, /api/books,
 * /api/siblings, /book/:id) and DOC_FIELDS drift guard against site/doc-codec.js.
 *
 *   node workers/search/stage1.test.mjs
 */
import zlib from 'zlib';
import { createRequire } from 'module';
import worker, { DOC_FIELDS, BOOKS_MAX, inflateDocValue, renderBookPage } from './index.js';

const require = createRequire(import.meta.url);
const codec = require('../../site/doc-codec.js');

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (detail ? '  — ' + detail : ''));
  if (!ok) failures++;
}

// Controllable Cache API stub.
const cacheStore = new Map();
globalThis.caches = {
  default: {
    match: async (req) => {
      const hit = cacheStore.get(req.url);
      return hit ? hit.clone() : null;
    },
    put: async (req, res) => {
      cacheStore.set(req.url, res.clone());
    },
  },
};

const sampleBooks = new Map([
  ['ncl:1', {
    id: 'ncl:1',
    dataset: 'ncl-2025',
    title: '香港文學散步',
    parallel_title: '',
    subtitle: '增訂版',
    authors: '小思',
    publisher: '商務印書館',
    year: 2025,
    isbn: '9789620740001',
    classification: '文學',
    language: 'zh',
    series: '香港文化叢書',
    ref: '',
    src: 0,
    price: 128,
    currency: 'HKD',
    forsale: 1,
    cover: 'https://books.google.com/cover/1',
  }],
  ['hkpl:2', {
    id: 'hkpl:2',
    dataset: 'hkpl-2025',
    title: 'Walks in Hong Kong Literature',
    parallel_title: '香港文學散步（英文平行版）',
    subtitle: '',
    authors: 'Lo Wai Luen',
    publisher: 'Commercial Press',
    year: 2025,
    isbn: '9789620740001',
    classification: '文學',
    language: 'en',
    series: '',
    ref: '',
    src: 0,
    price: 140,
    currency: 'HKD',
    forsale: 1,
    cover: '',
  }],
  ['xss:3', {
    id: 'xss:3',
    dataset: 'ncl-2025',
    title: 'Book </script><img src=x onerror=alert(1)>',
    parallel_title: '',
    subtitle: '',
    authors: 'A & B',
    publisher: 'Test "Pub"',
    year: 2026,
    isbn: '9780000000003',
    classification: '',
    language: 'zh',
    series: '',
    ref: '',
    src: 0,
    price: null,
    currency: '',
    forsale: null,
    cover: '',
  }],
]);

const doc1Array = codec.encodeDoc({
  place: '香港',
  dateRaw: '2025-05',
  edition: '修訂三版',
  physical: { raw: '240 頁 : 插圖 ; 21 公分', pages: 240 },
  authors: [{ name: '小思', display: '小思' }],
  description: { text: '香港文學地景導覽。', source: 'dataset' },
});
const doc1Hex = zlib.deflateRawSync(JSON.stringify(doc1Array), { level: 9 }).toString('hex').toUpperCase();

const sampleDocs = new Map([
  ['ncl:1', { doc: doc1Hex, doc_type: 'blob' }],
  ['hkpl:2', { doc: JSON.stringify({ place: 'Hong Kong', notes: 'Legacy JSON text row' }), doc_type: 'text' }],
]);

let queryCount = 0;
function makeDb(handler) {
  const mk = (sql, params) => ({
    bind: (...p) => mk(sql, p),
    async all() {
      queryCount++;
      const { results, read } = handler(sql, params);
      return { results, meta: { rows_read: read, rows_written: 0 } };
    },
    async first() {
      const r = await this.all();
      return r.results[0] || null;
    },
  });
  return {
    prepare: (sql) => mk(sql, []),
    batch: async (stmts) => Promise.all(stmts.map((s) => s.all())),
  };
}

const searchDb = makeDb((sql, params) => {
  if (sql.includes('WHERE b.id = ?')) {
    const row = sampleBooks.get(params[0]);
    return { results: row ? [row] : [], read: 1 };
  }
  if (sql.includes('WHERE b.id IN (')) {
    const rows = params.map((id) => sampleBooks.get(id)).filter(Boolean);
    return { results: rows, read: params.length };
  }
  if (sql.includes('WHERE b.isbn = ? AND b.id <> ?')) {
    const rows = [...sampleBooks.values()].filter((r) => r.isbn === params[0] && r.id !== params[1]);
    return { results: rows, read: Math.max(1, rows.length) };
  }
  return { results: [], read: 0 };
});

const docsDb = makeDb((sql, params) => {
  const hit = sampleDocs.get(params[0]);
  return { results: hit ? [hit] : [], read: 1 };
});

const ctx = { waitUntil: (p) => p };

console.log('\nworker stage 1\n');

/* ---- 1. DOC_FIELDS drift guard ---- */
check(
  'DOC_FIELDS in Worker matches site/doc-codec.js exactly',
  JSON.stringify(DOC_FIELDS) === JSON.stringify(codec.DOC_FIELDS),
  DOC_FIELDS.length + ' fields'
);

/* ---- 2. /api/book with DOCS_DB ---- */
{
  cacheStore.clear();
  const url = 'https://api.jimbocho.app/api/book?id=ncl:1';
  const res = await worker.fetch(new Request(url), { DB: searchDb, DOCS_DB: docsDb }, ctx);
  const body = await res.json();
  const decoded = codec.decodeDoc(body.doc);

  check(
    '/api/book returns row + inflated doc with DOCS_DB bound',
    res.status === 200 &&
      body.hasDoc === true &&
      body.row.id === 'ncl:1' &&
      decoded.edition === '修訂三版' &&
      decoded.place === '香港' &&
      res.headers.get('x-d1-queries') === '2' &&
      res.headers.get('x-rows-read') === '2' &&
      res.headers.get('x-cache') === 'miss',
    'edition=' + decoded.edition + ' queries=' + res.headers.get('x-d1-queries')
  );

  // Repeat request hits edge cache with zero D1 reads.
  const before = queryCount;
  const hit = await worker.fetch(new Request(url), { DB: searchDb, DOCS_DB: docsDb }, ctx);
  check(
    '/api/book serves cached hit with zero extra D1 queries',
    hit.status === 200 &&
      hit.headers.get('x-cache') === 'hit' &&
      hit.headers.get('x-rows-read') === '0' &&
      queryCount === before,
    'extraQueries=' + (queryCount - before)
  );

  // Legacy plain JSON text doc in DOCS_DB also decodes cleanly.
  const legacyRes = await worker.fetch(
    new Request('https://api.jimbocho.app/api/book?id=hkpl:2'),
    { DB: searchDb, DOCS_DB: docsDb },
    ctx
  );
  const legacyBody = await legacyRes.json();
  check(
    '/api/book handles legacy plain JSON text docs',
    legacyRes.status === 200 && legacyBody.hasDoc === true && legacyBody.doc.notes === 'Legacy JSON text row',
    legacyBody.doc && legacyBody.doc.notes
  );
}

/* ---- 3. /api/book without DOCS_DB (rollout fallback) & errors ---- */
{
  cacheStore.clear();
  const res = await worker.fetch(
    new Request('https://api.jimbocho.app/api/book?id=ncl:1'),
    { DB: searchDb },
    ctx
  );
  const body = await res.json();
  check(
    '/api/book reports hasDoc=false when DOCS_DB is not bound',
    res.status === 200 && body.hasDoc === false && body.doc === null && res.headers.get('x-d1-queries') === '1',
    'hasDoc=' + body.hasDoc
  );

  const missing = await worker.fetch(
    new Request('https://api.jimbocho.app/api/book?id=nope'),
    { DB: searchDb, DOCS_DB: docsDb },
    ctx
  );
  const missingBody = await missing.json();
  check(
    '/api/book returns 404 with BOOK_NOT_FOUND code and does not cache it',
    missing.status === 404 && missingBody.code === 'BOOK_NOT_FOUND' && !cacheStore.has(missing.url)
  );

  const bad = await worker.fetch(
    new Request('https://api.jimbocho.app/api/book'),
    { DB: searchDb, DOCS_DB: docsDb },
    ctx
  );
  check('/api/book returns 400 when id is missing', bad.status === 400);
}

/* ---- 4. /api/books (batch shelf lookup) ---- */
{
  cacheStore.clear();
  const res = await worker.fetch(
    new Request('https://api.jimbocho.app/api/books?id=hkpl:2&id=missing&id=ncl:1&id=hkpl:2'),
    { DB: searchDb },
    ctx
  );
  const body = await res.json();
  check(
    '/api/books preserves caller order, deduplicates, and skips unknown ids',
    res.status === 200 && body.rows.map((r) => r.id).join(',') === 'hkpl:2,ncl:1',
    body.rows.map((r) => r.id).join(',')
  );

  const manyParams = Array.from({ length: BOOKS_MAX + 1 }, (_, i) => 'id=book:' + i).join('&');
  const tooMany = await worker.fetch(
    new Request('https://api.jimbocho.app/api/books?' + manyParams),
    { DB: searchDb },
    ctx
  );
  check('/api/books rejects batches larger than BOOKS_MAX', tooMany.status === 400, 'status=' + tooMany.status);
}

/* ---- 5. /api/siblings ---- */
{
  cacheStore.clear();
  const res = await worker.fetch(
    new Request('https://api.jimbocho.app/api/siblings?isbn=9789620740001&exclude=ncl:1'),
    { DB: searchDb },
    ctx
  );
  const body = await res.json();
  check(
    '/api/siblings returns other records sharing the ISBN',
    res.status === 200 && body.rows.length === 1 && body.rows[0].id === 'hkpl:2',
    body.rows.map((r) => r.id).join(',')
  );
}

/* ---- 6. /book/:id OG + JSON-LD preview pages ---- */
{
  cacheStore.clear();
  const res = await worker.fetch(
    new Request('https://api.jimbocho.app/book/ncl%3A1'),
    { DB: searchDb, DOCS_DB: docsDb },
    ctx
  );
  const body = await res.text();
  check(
    '/book/:id renders HTML with OG tags, cover, doc description, and JSON-LD Book',
    res.status === 200 &&
      res.headers.get('content-type').startsWith('text/html') &&
      body.includes('<meta property="og:title" content="香港文學散步">') &&
      body.includes('<meta property="og:image" content="https://books.google.com/cover/1">') &&
      body.includes('香港文學地景導覽。') &&
      body.includes('"@type":"Book"') &&
      body.includes('https://jimbocho.app/#/book/ncl%3A1'),
    'len=' + body.length
  );

  // Chinese parallel_title takes precedence over Latin title in OG title.
  const enRes = await worker.fetch(
    new Request('https://api.jimbocho.app/book?id=hkpl:2'),
    { DB: searchDb, DOCS_DB: docsDb },
    ctx
  );
  const enHtml = await enRes.text();
  check(
    '/book prefers Chinese parallel_title over Latin title',
    enRes.status === 200 && enHtml.includes('<meta property="og:title" content="香港文學散步（英文平行版）">')
  );

  // XSS / </script> escape check.
  const xssHtml = renderBookPage(sampleBooks.get('xss:3'), null, 'https://api.jimbocho.app/book/xss%3A3');
  check(
    'renderBookPage escapes HTML and prevents </script> breakout in JSON-LD',
    !xssHtml.includes('<img src=x') &&
      !xssHtml.includes('Book </script>') &&
      xssHtml.includes('\\u003c/script>'),
    'escaped cleanly'
  );

  const notFound = await worker.fetch(
    new Request('https://api.jimbocho.app/book/does-not-exist'),
    { DB: searchDb, DOCS_DB: docsDb },
    ctx
  );
  check('/book/:id returns 404 HTML for unknown book', notFound.status === 404);

  const badMethod = await worker.fetch(
    new Request('https://api.jimbocho.app/api/book?id=ncl:1', { method: 'POST' }),
    { DB: searchDb, DOCS_DB: docsDb },
    ctx
  );
  check('non-GET requests return 405', badMethod.status === 405);
}

/* ---- 7. inflateDocValue handles raw byte arrays (D1 native BLOB shape) ---- */
{
  const rawBytes = Array.from(zlib.deflateRawSync(JSON.stringify(doc1Array)));
  const inflated = await inflateDocValue(rawBytes, 'blob');
  check(
    'inflateDocValue inflates native D1 number[] BLOB arrays',
    Array.isArray(inflated) && codec.decodeDoc(inflated).edition === '修訂三版'
  );
}

console.log(failures ? '\n✗ ' + failures + ' failed\n' : '\n✓ all passed\n');
process.exit(failures ? 1 : 0);
