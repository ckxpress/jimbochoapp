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
  const headers = { origin: 'https://justbooks.store' };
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

/* ------------------------------------------------ paying by FPS through Airwallex */

const aw = { intents: {}, logins: 0, creates: 0 };
env.__fetch = async (url, init) => {
  const u = new URL(url);
  const bodyIn = init && init.body ? JSON.parse(init.body) : {};
  if (u.pathname === '/api/v1/authentication/login') {
    aw.logins++;
    if (init.headers['x-api-key'] !== 'key') return new Response('{"code":"unauthorized"}', { status: 401 });
    return Response.json({ token: 'tok', expires_at: new Date(Date.now() + 1800000).toISOString() });
  }
  if (init.headers.authorization !== 'Bearer tok') return new Response('{}', { status: 401 });
  if (u.pathname === '/api/v1/pa/payment_intents/create') {
    aw.creates++;
    const id = 'int_' + bodyIn.request_id;
    aw.intents[id] = aw.intents[id] || { id, amount: bodyIn.amount, currency: bodyIn.currency, merchant_order_id: bodyIn.merchant_order_id, status: 'REQUIRES_PAYMENT_METHOD' };
    return Response.json(aw.intents[id]);
  }
  let m = u.pathname.match(/^\/api\/v1\/pa\/payment_intents\/([^/]+)\/confirm$/);
  if (m) {
    const it = aw.intents[m[1]];
    if (bodyIn.payment_method.type !== 'fps' || bodyIn.payment_method.fps.flow !== 'webqr') return new Response('{}', { status: 400 });
    it.status = it.status === 'SUCCEEDED' ? 'SUCCEEDED' : 'REQUIRES_CUSTOMER_ACTION';
    return Response.json({ ...it, next_action: { type: 'render_qrcode', qrcode: '00020101021226' + it.id } });
  }
  m = u.pathname.match(/^\/api\/v1\/pa\/payment_intents\/([^/]+)$/);
  if (m) return Response.json(aw.intents[m[1]]);
  throw new Error('unexpected Airwallex call ' + url);
};

r = await call('GET', '/api/me', A);
check('payments off without Airwallex keys', r.json.payments === false, r.json);
Object.assign(env, { AIRWALLEX_CLIENT_ID: 'cid', AIRWALLEX_API_KEY: 'key', AIRWALLEX_WEBHOOK_SECRET: 'whsec', AIRWALLEX_BASE: 'https://aw.test', PLATFORM_FEE_PERCENT: '10' });

r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', condition: 'good', price: 60, delivery: 'post' });
const paidCopy = r.json.copy.id;
r = await call('POST', '/api/requests', B, { copy_id: paidCopy });
const payReq = r.json.request.id;

r = await call('POST', '/api/requests/' + payReq + '/pay', B);
check('cannot pay before the seller accepts', r.status === 409, r);

r = await call('POST', '/api/requests/' + payReq + '/accept', A);
check('seller without an FPS ID cannot accept a priced copy', r.status === 409 && /FPS ID/.test(r.json.error), r);

r = await call('PATCH', '/api/me', A, { payout_fps: 'not an id', payout_name: 'Chan Tai Man' });
check('bad FPS ID → 400', r.status === 400, r);
r = await call('PATCH', '/api/me', A, { payout_fps: '9876 5432', payout_name: 'CHAN TAI MAN' });
check('seller saves an FPS ID', r.status === 200 && r.json.user.payout.fps_id === '98765432', r);
r = await call('GET', '/api/users/seller-a');
check('the FPS ID is not public', !JSON.stringify(r.json).includes('98765432'), r.json);

r = await call('POST', '/api/requests/' + payReq + '/accept', A);
check('then accepts', r.status === 200 && r.json.request.pay_online === true && r.json.request.payment === null, r);

r = await call('POST', '/api/requests/' + payReq + '/posted', A);
check('cannot post before the buyer pays', r.status === 409 && /waiting/.test(r.json.error), r);
r = await call('POST', '/api/requests/' + payReq + '/received', B);
check('buyer cannot confirm receipt unpaid', r.status === 409, r);

r = await call('POST', '/api/requests/' + payReq + '/pay', A);
check('seller cannot pay', r.status === 403, r);

r = await call('POST', '/api/requests/' + payReq + '/pay', B);
check('buyer gets an FPS QR', r.status === 200 && /^000201/.test(r.json.qrcode) && r.json.payment.amount === 60 && r.json.payment.status === 'pending', r);
check('buyer does not see the fee split', r.json.payment.fee === undefined, r.json.payment);
r = await call('POST', '/api/requests/' + payReq + '/pay', B);
check('a second QR reuses the same intent', r.status === 200 && aw.creates === 1 && Object.keys(aw.intents).length === 1, aw);
check('the Airwallex token is reused', aw.logins === 1, aw.logins);
const intentId = Object.keys(aw.intents)[0];

r = await call('GET', '/api/requests/' + payReq + '/pay', B);
check('still pending before the scan', r.json.payment.status === 'pending', r.json);

// Webhook: a bad signature is refused, a good one marks it paid.
async function hook(event, secret, ts) {
  const raw = JSON.stringify(event);
  ts = String(ts || Date.now());
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ts + raw))).toString('hex');
  const res = await worker.fetch(new Request('https://api.test/api/airwallex/webhook', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-timestamp': ts, 'x-signature': sig }, body: raw,
  }), env, { waitUntil: () => {} });
  return { status: res.status, json: await res.json() };
}
aw.intents[intentId].status = 'SUCCEEDED';
const ev = { name: 'payment_intent.succeeded', data: { object: aw.intents[intentId] } };
r = await hook(ev, 'wrong');
check('webhook with a bad signature → 401', r.status === 401, r);
r = await hook(ev, 'whsec', Date.now() - 3600000);
check('webhook too old → 401', r.status === 401, r);
r = await hook({ name: 'payment_intent.succeeded', data: { object: { ...aw.intents[intentId], amount: 1 } } }, 'whsec');
check('webhook with the wrong amount does not mark paid',
  db.prepare('SELECT status FROM payments WHERE request_id = ?').get(payReq).status === 'pending', r);
r = await hook(ev, 'whsec');
check('signed webhook marks it paid', r.status === 200 && db.prepare('SELECT status FROM payments WHERE request_id = ?').get(payReq).status === 'paid', r);
r = await hook(ev, 'whsec');
check('a repeated webhook is harmless', r.status === 200, r);

r = await call('GET', '/api/requests/' + payReq, A);
check('seller sees it paid, and what they will get', r.json.request.payment.status === 'paid' && r.json.request.payment.payout === 54, r.json.request.payment);

r = await call('POST', '/api/requests/' + payReq + '/posted', A);
check('seller posts once paid', r.status === 200, r);
r = await call('POST', '/api/requests/' + payReq + '/received', B);
check('buyer confirms receipt', r.status === 200, r);
check('the seller is now owed', db.prepare('SELECT status FROM payments WHERE request_id = ?').get(payReq).status === 'payout_due');

r = await call('GET', '/api/admin/payouts', A);
check('non-admin cannot see payouts', r.status === 403, r);
r = await call('GET', '/api/admin/payouts', K);
const owed = r.json.payouts && r.json.payouts[0];
check('admin sees what to pay and where', owed && owed.payout === 54 && owed.seller_fps === '98765432' && owed.seller_account_name === 'CHAN TAI MAN', r.json);
r = await call('POST', '/api/admin/payouts/' + owed.id, K, { done: 'refunded' });
check('cannot refund a payout that is due', r.status === 409, r);
r = await call('POST', '/api/admin/payouts/' + owed.id, K, { done: 'paid_out', ref: 'AWX-123' });
check('admin records the payout', r.status === 200 && db.prepare('SELECT status, settled_ref FROM payments WHERE id = ?').get(owed.id).settled_ref === 'AWX-123', r);
r = await call('GET', '/api/admin/payouts', K);
check('and it leaves the list', r.json.payouts.length === 0, r.json);

// Paid, then cancelled: the buyer is owed a refund.
r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', condition: 'fair', price: 30, delivery: 'meet' });
const c2 = r.json.copy.id;
r = await call('POST', '/api/requests', B, { copy_id: c2 });
const req2 = r.json.request.id;
await call('POST', '/api/requests/' + req2 + '/accept', A);
await call('POST', '/api/requests/' + req2 + '/pay', B);
const int2 = Object.keys(aw.intents).find((k) => k !== intentId);
aw.intents[int2].status = 'SUCCEEDED';
r = await call('GET', '/api/requests/' + req2 + '/pay', B);
check('polling finds the payment without a webhook', r.json.payment.status === 'paid', r.json);
r = await call('POST', '/api/requests/' + req2 + '/cancel', A);
check('cancel after paying', r.status === 200, r);
check('the buyer is owed a refund', db.prepare('SELECT status FROM payments WHERE request_id = ?').get(req2).status === 'refund_due');
r = await call('GET', '/api/admin/payouts', K);
check('refund shows for the admin', r.json.payouts.length === 1 && r.json.payouts[0].status === 'refund_due', r.json);

// Free copies never involve payment.
r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', price: 0 });
r = await call('POST', '/api/requests', B, { copy_id: r.json.copy.id });
const req3 = r.json.request.id;
await call('PATCH', '/api/me', A, { payout_fps: '' });
r = await call('POST', '/api/requests/' + req3 + '/accept', A);
check('a free copy needs no FPS ID', r.status === 200 && r.json.request.pay_online === false, r);
r = await call('POST', '/api/requests/' + req3 + '/posted', A);
check('and can be posted at once', r.status === 200, r);

// A new Firebase project gives everyone a new uid. Same verified email →
// same account, with everything they listed and traded.
{
  const before = db.prepare("SELECT COUNT(*) AS n FROM copies WHERE uid = 'seller-a'").get().n;
  const A2 = await token('seller-a-new', 'A@example.com');
  r = await call('GET', '/api/me', A2);
  check('new uid, same email → the same account', r.status === 200 && r.json.user.uid === 'seller-a-new' && r.json.user.phone === '+85298765432', r.json);
  check('their copies moved', db.prepare("SELECT COUNT(*) AS n FROM copies WHERE uid = 'seller-a-new'").get().n === before && before > 0);
  check('their trades moved', db.prepare("SELECT COUNT(*) AS n FROM requests WHERE seller_uid = 'seller-a'").get().n === 0);
  check('their book record names the new uid',
    JSON.parse(db.prepare('SELECT doc FROM community_docs WHERE id = ?').get(bookId).doc).contributor.uid === 'seller-a-new');
  check('no second account', db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'a@example.com'").get().n === 1);
  // Signing in with the old project again moves it back: either way it is
  // one account, owned by whoever holds the address.
  r = await call('GET', '/api/me', A);
  check('and adopts back', r.json.user.uid === 'seller-a' && r.json.user.phone === '+85298765432', r.json);
}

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
