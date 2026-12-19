// End-to-end test of the marketplace API against a real SQLite with the real
// D1 schema, and real RS256 tokens checked by the real verifier — only the
// key server is stubbed. Run: npm run test:market (Node 22+, for node:sqlite).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from './index.js';
import { resetKeyCache, JWKS_URL } from './auth.js';
import { COMMUNITY_ROWID_BASE } from './record.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
globalThis.caches = { default: { match: async () => null, put: async () => {} } };

/* ------------------------------------------------ a D1 over node:sqlite */

function d1(db) {
  const norm = (v) => (v === undefined ? null : v);
  const stmt = (sql, params) => ({
    sql,
    params,
    bind: (...p) => stmt(sql, p.map(norm)),
    async all() {
      const s = db.prepare(sql);
      const results = /^\s*(SELECT|WITH)/i.test(sql) ? s.all(...(params || [])) : (s.run(...(params || [])), []);
      return { results, meta: { rows_read: 0 } };
    },
    async first(col) {
      const row = db.prepare(sql).get(...(params || []));
      if (!row) return null;
      return col === undefined ? row : row[col];
    },
    async run() {
      const r = db.prepare(sql).run(...(params || []));
      return { meta: { changes: r.changes } };
    },
    _exec() {
      const s = db.prepare(sql);
      if (/^\s*(SELECT|WITH)/i.test(sql)) return { results: s.all(...(params || [])) };
      s.run(...(params || []));
      return { results: [] };
    },
  });
  return {
    prepare: (sql) => stmt(sql, []),
    async batch(list) {
      db.exec('BEGIN');
      try {
        const out = list.map((s) => s._exec());
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

const db = new DatabaseSync(':memory:');
for (const f of ['schema.sql', 'migrate.sql', 'indexes.sql', 'marketplace.sql']) {
  db.exec(fs.readFileSync(path.join(root, 'tools', 'd1', f), 'utf8'));
}
// One registry record, the way an import leaves it.
db.exec(`INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, authors, publisher, year, isbn, language)
  VALUES (7, 'hkpl-2025:1', 'hkpl-2025', '香港文學史', '香港文學史', 0, '陳國球', '商務', 2025, '9789620701238', 'zh')`);
db.exec("INSERT INTO facet_counts VALUES ('', 'dataset', 'hkpl-2025', 1)");

/* ------------------------------------------------ tokens */

const PROJECT = 'jimbocho-test';
const { publicKey, privateKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify']
);
const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
let keyFetches = 0;
const fakeFetch = async (url) => {
  if (url !== JWKS_URL) throw new Error('unexpected fetch ' + url);
  keyFetches++;
  return new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'cache-control': 'public, max-age=3600' } });
};

const b64u = (buf) => Buffer.from(buf).toString('base64url');
async function token(uid, email, over) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }));
  const claims = b64u(JSON.stringify({
    iss: 'https://securetoken.google.com/' + PROJECT, aud: PROJECT, sub: uid, email, email_verified: true,
    iat: now - 10, exp: now + 3600, auth_time: now - 10, ...(over || {}),
  }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(header + '.' + claims));
  return header + '.' + claims + '.' + b64u(sig);
}

const env = {
  DB: d1(db),
  FIREBASE_PROJECT_ID: PROJECT,
  ADMIN_UIDS: 'admin-k',
  __authOpts: { fetch: fakeFetch },
};
resetKeyCache();

async function call(method, p, tok, bodyObj) {
  const headers = { origin: 'https://jimbocho.app' };
  if (tok) headers.authorization = 'Bearer ' + tok;
  if (bodyObj) headers['content-type'] = 'application/json';
  const res = await worker.fetch(
    new Request('https://api.test' + p, { method, headers, body: bodyObj ? JSON.stringify(bodyObj) : undefined }),
    env, { waitUntil: () => {} }
  );
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  return { status: res.status, json, headers: res.headers };
}

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok || detail === undefined ? '' : '\n       ' + JSON.stringify(detail)));
  if (!ok) failures++;
}

/* ------------------------------------------------ the flow */

const A = await token('seller-a', 'a@example.com');
const B = await token('buyer-b', 'b@example.com');
const K = await token('admin-k', 'k@example.com');

let r = await call('GET', '/api/me');
check('no token → 401', r.status === 401, r);

r = await call('GET', '/api/me', await token('x', 'x@example.com', { aud: 'someone-else' }));
check('token for another project → 401', r.status === 401, r);

r = await call('GET', '/api/me', await token('x', 'x@example.com', { exp: Math.floor(Date.now() / 1000) - 3600 }));
check('expired token → 401', r.status === 401, r);

r = await call('GET', '/api/me', A.slice(0, -4) + 'AAAA');
check('tampered signature → 401', r.status === 401, r);

r = await call('GET', '/api/me', A);
check('first sign-in creates the account', r.status === 200 && r.json.user.uid === 'seller-a' && r.json.user.name === 'a', r);
check('keys fetched once and cached', keyFetches === 1, keyFetches);

r = await call('OPTIONS', '/api/me');
check('preflight allows the auth header', r.status === 204 && /authorization/.test(r.headers.get('access-control-allow-headers')), r.status);

r = await call('POST', '/api/books', A, { title: '香港文學史', isbn: '978-962-07-0123-8' });
check('same ISBN and title → the existing record, not a duplicate', r.status === 200 && r.json.duplicate === true && r.json.book.id === 'hkpl-2025:1', r);

r = await call('POST', '/api/books', A, { title: '油麻地舊書店', isbn: '9789620701235' });
check('bad ISBN check digit → 400', r.status === 400, r);

r = await call('POST', '/api/books', A, { title: '油麻地舊書店', authors: '西西, 也斯', year: 1998, publisher: '素葉' });
check('add a book → live community record', r.status === 200 && r.json.duplicate === false && /^community:/.test(r.json.book.id), r);
const bookId = r.json.book.id;
const row = db.prepare('SELECT rowid, dataset FROM books WHERE id = ?').get(bookId);
check('community rowid is in its own range', row && row.rowid >= COMMUNITY_ROWID_BASE && row.dataset === 'community', row);

r = await call('GET', '/api/search?q=' + encodeURIComponent('"油麻" AND "麻地"') + '&facets=0');
check('it is searchable at once', r.status === 200 && r.json.rows.some((x) => x.id === bookId), r.json);
check('the catalogue total includes it', r.status === 200, r.json);
r = await call('GET', '/api/search?facets=0');
check('whole-catalogue total counts community records', r.json.total === 2, r.json.total);

r = await call('GET', '/api/book?id=' + encodeURIComponent(bookId));
check('book page reads the community doc', r.status === 200 && r.json.doc.title === '油麻地舊書店' && r.json.doc.contributor.uid === 'seller-a', r);

r = await call('POST', '/api/copies', A, { book_id: bookId, condition: 'good', price: 80, delivery: 'both', district: '油尖旺' });
check('list a copy', r.status === 200 && r.json.copy.status === 'available', r);
const copyId = r.json.copy.id;

r = await call('POST', '/api/copies', A, { book_id: bookId, condition: 'mint' });
check('unknown condition → 400', r.status === 400, r);

r = await call('POST', '/api/wants', B, { book_id: 'hkpl-2025:1', max_price: 50 });
check('want a registry book', r.status === 200, r);

r = await call('GET', '/api/copies?book=' + encodeURIComponent(bookId));
check('anyone sees who has a copy, without email or phone',
  r.status === 200 && r.json.copies.length === 1 && r.json.copies[0].owner.name === 'a' &&
  !JSON.stringify(r.json).includes('a@example.com'), r);

r = await call('POST', '/api/requests', B, { copy_id: copyId, message: '想要！' });
check('request without a phone number → 409', r.status === 409, r);

await call('PATCH', '/api/me', B, { phone: '9123 4567', district: '沙田' });
r = await call('POST', '/api/requests', B, { copy_id: copyId, message: '想要！' });
check('request a copy', r.status === 200 && r.json.request.status === 'asked', r);
const reqId = r.json.request.id;

r = await call('POST', '/api/requests', A, { copy_id: copyId });
check('cannot request your own copy', r.status === 400 || r.status === 409, r);

r = await call('POST', '/api/requests/' + reqId + '/accept', B);
check('buyer cannot accept', r.status === 403, r);

r = await call('POST', '/api/requests/' + reqId + '/accept', A);
check('seller without phone cannot accept', r.status === 409, r);
await call('PATCH', '/api/me', A, { phone: '+85298765432' });

r = await call('GET', '/api/requests/' + reqId, B);
check('phone hidden before acceptance', r.json.request.seller.phone === undefined || r.json.request.seller.phone === '', r.json.request.seller);

r = await call('POST', '/api/requests/' + reqId + '/accept', A);
check('seller accepts', r.status === 200 && r.json.request.status === 'accepted', r);
check('accepting reserves the copy', db.prepare('SELECT status FROM copies WHERE id = ?').get(copyId).status === 'reserved');

r = await call('GET', '/api/requests/' + reqId, B);
check('buyer now sees the seller phone', r.json.request.seller.phone === '+85298765432', r.json.request.seller);
check('buyer never sees the seller email', !JSON.stringify(r.json).includes('a@example.com'));

r = await call('PATCH', '/api/copies/' + copyId, A, { price: 1 });
check('reserved copy cannot be edited', r.status === 409, r);

r = await call('POST', '/api/requests/' + reqId + '/messages', B, { body: '順豐到付，謝謝' });
check('message the seller', r.status === 200, r);

r = await call('POST', '/api/requests/' + reqId + '/received', A);
check('seller cannot mark received', r.status === 403, r);
r = await call('POST', '/api/requests/' + reqId + '/posted', A);
check('seller marks posted', r.status === 200 && r.json.request.status === 'posted', r);
r = await call('POST', '/api/requests/' + reqId + '/received', B);
check('buyer marks received', r.status === 200 && r.json.request.status === 'received', r);
check('received copy is gone', db.prepare('SELECT status FROM copies WHERE id = ?').get(copyId).status === 'gone');

r = await call('GET', '/api/requests', B);
check('buyer lists their requests', r.status === 200 && r.json.requests.length === 1 && r.json.requests[0].last_message === '順豐到付，謝謝', r);

r = await call('POST', '/api/admin/hide', A, { kind: 'book', id: bookId });
check('non-admin cannot hide', r.status === 403, r);

// The admin's uid is only known after their first sign-in, so ADMIN_UIDS
// names an account that already exists as an ordinary user.
const L = await token('late-admin', 'l@example.com');
r = await call('GET', '/api/me', L);
check('signs in as a user first', r.json.user.role === 'user', r.json.user);
env.ADMIN_UIDS = 'admin-k,late-admin';
r = await call('GET', '/api/me', L);
check('becomes admin once ADMIN_UIDS names them', r.json.user.role === 'admin', r.json.user);
env.ADMIN_UIDS = 'admin-k';
r = await call('GET', '/api/me', L);
check('and stops being one when removed', r.json.user.role === 'user', r.json.user);
r = await call('POST', '/api/admin/hide', K, { kind: 'book', id: bookId });
check('admin hides a community book', r.status === 200, r);
check('hidden book leaves search', !db.prepare('SELECT 1 FROM books WHERE id = ?').get(bookId));
r = await call('GET', '/api/search?facets=0');
check('and the total', r.json.total === 1, r.json.total);
r = await call('GET', '/api/book?id=' + encodeURIComponent(bookId));
check('hidden book page → 404', r.status === 404, r);

r = await call('POST', '/api/admin/hide', K, { kind: 'user', id: 'seller-a' });
r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1' });
check('suspended account cannot write', r.status === 403, r);

const revs = db.prepare('SELECT COUNT(*) AS n FROM revisions').get().n;
check('every write left a revision', revs >= 12, revs);

console.log(failures ? '\n' + failures + ' failed' : '\nall passed');
process.exit(failures ? 1 : 0);
