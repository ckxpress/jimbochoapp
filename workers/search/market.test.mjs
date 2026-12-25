// End-to-end test of the marketplace API against a real SQLite with the real
// D1 schema, and real RS256 tokens checked by the real verifier — only the
// key server is stubbed. Run: npm run test:market (Node 22+, for node:sqlite).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from './index.js';
import { resetKeyCache, JWKS_URL } from './auth.js';
import { fpsRouting } from './pay.js';
import { COMMUNITY_ROWID_BASE } from './record.js';
import UserUrl from '../../site/user-url.js';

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

const SF = JSON.parse(fs.readFileSync(path.join(root, 'site', 'data', 'sf-points.json'), 'utf8')).points;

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
  OPEN_SIGNUP: '1', // the invite tests near the end switch it off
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
check('first sign-in creates the account', r.status === 200 && r.json.user.uid === 'seller-a' && r.json.user.email === 'a@example.com', r);
const nameA = r.json.user.name;
check('with a display name that is not from the email', /^[\u4e00-\u9fff]+的[\u4e00-\u9fff]+$/.test(nameA), nameA);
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

// The registry book page. `docs` waits for the paid plan, so both states count.
r = await call('GET', '/api/record?id=hkpl-2025:1');
check('book page answers without the docs table', r.status === 200 && r.json.row.title === '香港文學史' && r.json.doc === null, r);
db.exec(fs.readFileSync(path.join(root, 'tools', 'd1', 'docs.sql'), 'utf8'));
db.exec("INSERT INTO docs VALUES (7, 'h', X'0AFF')");
db.exec("INSERT INTO books (rowid, id, dataset, title, isbn) VALUES (8, 'ncl-2025:1', 'ncl-2025', '同書', '9789620701238')");
r = await call('GET', '/api/record?id=hkpl-2025:1');
check('book page has the detail and the same-ISBN record', r.json.doc === '0AFF' && r.json.siblings.length === 1 && r.json.siblings[0].id === 'ncl-2025:1', r);
r = await call('GET', '/api/record?id=nope');
check('an unknown book is null, not an error', r.status === 200 && r.json.row === null && r.json.siblings.length === 0, r);
db.exec("DELETE FROM books WHERE rowid = 8");

r = await call('POST', '/api/copies', A, { book_id: bookId, condition: 'good', price: 80 });
check('listing needs a phone number, since anyone may buy at once', r.status === 409 && /phone/.test(r.json.error), r);
await call('PATCH', '/api/me', A, { phone: '+85298765432' });
r = await call('POST', '/api/copies', A, { book_id: bookId, condition: 'good', price: 80 });
check('list a copy', r.status === 200 && r.json.copy.status === 'available', r);
const copyId = r.json.copy.id;

r = await call('POST', '/api/copies', A, { book_id: bookId, condition: 'mint' });
check('unknown condition → 400', r.status === 400, r);

r = await call('POST', '/api/wants', B, { book_id: 'hkpl-2025:1', max_price: 50 });
check('want a registry book', r.status === 200, r);

r = await call('GET', '/api/copies?book=' + encodeURIComponent(bookId));
check('anyone sees who has a copy, without email or phone',
  r.status === 200 && r.json.copies.length === 1 && r.json.copies[0].owner.name === nameA &&
  !JSON.stringify(r.json).includes('a@example.com'), r);

r = await call('POST', '/api/requests', B, { copy_id: copyId, message: '想要！' });
check('request without a phone number → 409', r.status === 409, r);

await call('PATCH', '/api/me', B, { phone: '9123 4567' });
r = await call('POST', '/api/requests', B, { copy_id: copyId });
check('request without a 順豐自提點 → 409', r.status === 409 && /SF pickup point/.test(r.json.error), r);
r = await call('PATCH', '/api/me', B, { sf_point: 'NOSUCH1' });
check('something that is not an SF number → 400', r.status === 400, r);
r = await call('PATCH', '/api/me', B, { sf_point: '853A' });
check('a Macau number → 400: Hong Kong only', r.status === 400, r);
r = await call('PATCH', '/api/me', B, { sf_point: SF[0].code.toLowerCase() });
check('the pickup point is saved with its address', r.status === 200 && r.json.user.sf_point.address === SF[0].address, r);
r = await call('GET', '/api/users/buyer-b');
check('the public page does not show the pickup point', r.status === 200 && !JSON.stringify(r.json).includes(SF[0].code), r);
r = await call('POST', '/api/requests', B, { copy_id: copyId, message: '想要！' });
check('buying is direct: the order is placed at once', r.status === 200 && r.json.request.status === 'accepted', r);
const reqId = r.json.request.id;
check('buying reserves the copy', db.prepare('SELECT status FROM copies WHERE id = ?').get(copyId).status === 'reserved');
check('the message goes with the order', db.prepare('SELECT body FROM messages WHERE request_id = ?').get(reqId).body === '想要！');

r = await call('POST', '/api/requests', B, { copy_id: copyId });
check('buying again returns the same order', r.status === 200 && r.json.existing === true && r.json.request.id === reqId, r);

const C = await token('buyer-c', 'c@example.com');
await call('PATCH', '/api/me', C, { phone: '6123 4567', sf_point: SF[1].code });
r = await call('POST', '/api/requests', C, { copy_id: copyId });
check('a second buyer cannot buy a sold copy', r.status === 409, r);

r = await call('POST', '/api/requests', A, { copy_id: copyId });
check('cannot request your own copy', r.status === 400 || r.status === 409, r);

r = await call('POST', '/api/requests/' + reqId + '/accept', A);
check('nothing to accept any more', r.status === 409, r);

r = await call('GET', '/api/requests/' + reqId, B);
check('buyer is not sent the seller phone', !('phone' in r.json.request.seller) && !JSON.stringify(r.json).includes('98765432'), r.json.request);
{
  const s = await call('GET', '/api/requests/' + r.json.request.id, A);
  check('seller sees the buyer phone, for the parcel', s.json.request.buyer.phone === '+852-91234567', s.json.request.buyer);
}
check('buyer never sees the seller email', !JSON.stringify(r.json).includes('a@example.com'));
r = await call('GET', '/api/requests/' + reqId, A);
check('seller sees where to send the book', r.json.request.ship_to.code === SF[0].code, r.json.request.ship_to);
await call('PATCH', '/api/me', B, { sf_point: 'H852ZZ99P' });
r = await call('GET', '/api/requests/' + reqId, A);
check('a number not on our list is kept, and says so', r.json.request.ship_to.code === 'H852ZZ99P' && r.json.request.ship_to.unlisted === true, r.json.request.ship_to);
await call('PATCH', '/api/me', B, { sf_point: SF[0].code });

r = await call('PATCH', '/api/copies/' + copyId, A, { price: 1 });
check('an ordered copy cannot be edited', r.status === 409, r);

r = await call('POST', '/api/requests/' + reqId + '/messages', B, { body: '順豐到付，謝謝' });
check('message the seller', r.status === 200, r);

r = await call('POST', '/api/requests/' + reqId + '/received', A);
check('seller cannot mark received', r.status === 403, r);
r = await call('POST', '/api/requests/' + reqId + '/posted', A);
check('seller marks posted', r.status === 200 && r.json.request.status === 'posted', r);
r = await call('POST', '/api/requests/' + reqId + '/received', B);
check('buyer marks received', r.status === 200 && r.json.request.status === 'received', r);
r = await call('GET', '/api/requests/' + reqId, A);
check('once received, the seller no longer sees the pickup point', !r.json.request.ship_to, r.json.request.ship_to);
check('received copy is gone', db.prepare('SELECT status FROM copies WHERE id = ?').get(copyId).status === 'gone');

r = await call('GET', '/api/requests', B);
check('buyer lists their requests', r.status === 200 && r.json.requests.length === 1 && r.json.requests[0].last_message === '順豐到付，謝謝', r);
{
  const bookId = r.json.requests[0].book_id;
  const before = db.prepare('SELECT cover FROM books WHERE id = ?').get(bookId).cover;
  db.prepare('UPDATE books SET cover = ? WHERE id = ?').run('https://example.com/cover.jpg', bookId);
  const s = await call('GET', '/api/requests', B);
  check('each request comes with the cover of its book', s.json.requests[0].cover === 'https://example.com/cover.jpg', s);
  db.prepare('UPDATE books SET cover = ? WHERE id = ?').run(before, bookId);
}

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
    aw.descriptor = bodyIn.descriptor;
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
  if (u.pathname === '/api/v1/transfers/create') {
    aw.transfers = aw.transfers || [];
    if (aw.failTransfer) return Response.json({ code: 'insufficient_fund', message: 'Insufficient balance' }, { status: 400 });
    aw.transfers.push(bodyIn);
    return Response.json({ id: 'tr_' + bodyIn.request_id, status: 'PROCESSING' });
  }
  throw new Error('unexpected Airwallex call ' + url);
};

r = await call('GET', '/api/me', A);
check('payments off without Airwallex keys', r.json.payments === false, r.json);
Object.assign(env, { AIRWALLEX_CLIENT_ID: 'cid', AIRWALLEX_API_KEY: 'key', AIRWALLEX_WEBHOOK_SECRET: 'whsec', AIRWALLEX_BASE: 'https://aw.test', PLATFORM_FEE_PERCENT: '10' });

r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', condition: 'good', price: 60, delivery: 'post' });
check('a priced copy cannot be listed without an FPS ID', r.status === 409 && /FPS ID/.test(r.json.error), r);
r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', price: 0 });
check('a free copy can', r.status === 200, r);
const freeEarly = r.json.copy.id;
r = await call('PATCH', '/api/copies/' + freeEarly, A, { price: 20 });
check('nor priced later without one', r.status === 409 && /FPS ID/.test(r.json.error), r);

r = await call('PATCH', '/api/me', A, { payout_fps: 'not an id', payout_name: 'Chan Tai Man' });
check('bad FPS ID → 400', r.status === 400, r);
r = await call('PATCH', '/api/me', A, { payout_fps: '9876 5432', payout_name: 'CHAN TAI MAN' });
check('seller saves an FPS ID', r.status === 200 && r.json.user.payout.fps_id === '+852-98765432', r);
for (const bad of ['+852-21234567', '+852-9876543', '+852-987654321', '+85212345678', '21234567']) {
  r = await call('PATCH', '/api/me', A, { payout_fps: bad, payout_name: 'CHAN TAI MAN' });
  check('not a Hong Kong mobile: ' + bad, r.status === 400 && /valid Hong Kong mobile/.test(r.json.error), r);
}
for (const [typed, kept, type] of [
  ['+852-9876 5432', '+852-98765432', 'phone_number'], ['+86-138 1234 5678', '+86-13812345678', 'phone_number'],
  ['1234567', '1234567', 'fps_identifier'], ['123456789', '123456789', 'fps_identifier'],
  ['tai-man@example.com', 'tai-man@example.com', 'email_address'],
]) {
  r = await call('PATCH', '/api/me', A, { payout_fps: typed, payout_name: 'CHAN TAI MAN' });
  const route = fpsRouting(kept);
  check('FPS taken and routed: ' + typed, r.status === 200 && r.json.user.payout.fps_id === kept && route.type === type && route.value === kept, r);
}
check('an old bare number still routes', fpsRouting('98765432').value === '+852-98765432');
for (const bad of ['+852-21234567', '1234567', '+13812345678', 'a@b.co']) {
  r = await call('PATCH', '/api/me', A, { phone: bad });
  check('not a mobile for the profile: ' + bad, r.status === 400, r);
}
r = await call('PATCH', '/api/me', A, { phone: '+852-98765432' });
check('a new phone alone leaves the FPS as it was', r.json.user.payout.fps_id === 'tai-man@example.com', r);
r = await call('PATCH', '/api/me', A, { payout_fps: '+13812345678', payout_name: 'CHAN TAI MAN' });
check('a foreign number needs its code set apart', r.status === 400, r);
await call('PATCH', '/api/me', A, { payout_fps: '98765432', payout_name: 'CHAN TAI MAN' });
{
  // What the listing form sends with a seller's first priced book.
  const before = (await call('GET', '/api/me', A)).json.user;
  r = await call('PATCH', '/api/me', A, { payout_fps: before.phone, payout_name: 'CHAN TAI MAN' });
  check('payout details alone leave the rest of the profile', r.status === 200 && r.json.user.name === before.name &&
    r.json.user.phone === before.phone && r.json.user.payout.fps_id === before.phone, r);
}
r = await call('GET', '/api/users/seller-a');
check('the FPS ID is not public', !JSON.stringify(r.json).includes('98765432'), r.json);

r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', condition: 'good', price: 60, delivery: 'post' });
const paidCopy = r.json.copy.id;
r = await call('POST', '/api/requests', B, { copy_id: paidCopy });
const payReq = r.json.request.id;
r = await call('GET', '/api/requests/' + payReq, B);
check('then a buyer orders it, to pay online', r.status === 200 && r.json.request.status === 'accepted' && r.json.request.pay_online === true && r.json.request.payment === null, r);

r = await call('POST', '/api/requests/' + payReq + '/posted', A);
check('cannot post before the buyer pays', r.status === 409 && /waiting/.test(r.json.error), r);
r = await call('POST', '/api/requests/' + payReq + '/received', B);
check('buyer cannot confirm receipt unpaid', r.status === 409, r);

r = await call('POST', '/api/requests/' + payReq + '/pay', A);
check('seller cannot pay', r.status === 403, r);

r = await call('POST', '/api/requests/' + payReq + '/pay', B);
check('buyer gets an FPS QR', r.status === 200 && /^000201/.test(r.json.qrcode) && r.json.payment.amount === 60 && r.json.payment.status === 'pending', r);
check('the payment is described as Just Books', aw.descriptor === 'Just Books', aw.descriptor);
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
check('admin sees what to pay and where', owed && owed.payout === 54 && owed.seller_fps === '+852-98765432' && owed.seller_account_name === 'CHAN TAI MAN' && !!owed.book_id, r.json);
r = await call('POST', '/api/admin/payouts/' + owed.id, K, { done: 'refunded' });
check('cannot refund a payout that is due', r.status === 409, r);
r = await call('POST', '/api/admin/payouts/' + owed.id, K, { done: 'paid_out', ref: 'AWX-123' });
check('admin records the payout', r.status === 200 && db.prepare('SELECT status, settled_ref FROM payments WHERE id = ?').get(owed.id).settled_ref === 'AWX-123', r);
r = await call('GET', '/api/admin/payouts', K);
check('and it leaves the list', r.json.payouts.length === 0, r.json);

// Automatic payout once the book arrives (AUTO_PAYOUT=1).
async function paidSale(price) {
  let x = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', condition: 'good', price, delivery: 'post' });
  x = await call('POST', '/api/requests', B, { copy_id: x.json.copy.id });
  const rid = x.json.request.id;
  await call('POST', '/api/requests/' + rid + '/pay', B);
  const pay = db.prepare('SELECT * FROM payments WHERE request_id = ?').get(rid);
  aw.intents[pay.intent_id].status = 'SUCCEEDED';
  await call('GET', '/api/requests/' + rid + '/pay', B);
  await call('POST', '/api/requests/' + rid + '/posted', A);
  return { rid, pid: pay.id };
}
env.AUTO_PAYOUT = '1';
{
  const { rid, pid } = await paidSale(50);
  r = await call('POST', '/api/requests/' + rid + '/received', B);
  const row = db.prepare('SELECT status, settled_ref FROM payments WHERE id = ?').get(pid);
  const t = aw.transfers && aw.transfers[aw.transfers.length - 1];
  check('receipt pays the seller automatically', r.status === 200 && row.status === 'paid_out' && row.settled_ref === 'airwallex:tr_payout-' + pid, row);
  check('the payout reference is Just Books and the whole order id', t && t.reference === 'Just Books ' + rid && t.reference.length <= 35, t && t.reference);
  check('the transfer is the payout, by FPS to the seller', t && t.transfer_amount === 45 && t.transfer_currency === 'HKD' && t.transfer_method === 'LOCAL' &&
    t.beneficiary.bank_details.local_clearing_system === 'FPS' && t.beneficiary.bank_details.account_routing_type1 === 'phone_number' &&
    t.beneficiary.bank_details.account_routing_value1 === '+852-98765432' && t.beneficiary.bank_details.account_name === 'CHAN TAI MAN', t);
}
{
  aw.failTransfer = true;
  const { rid, pid } = await paidSale(20);
  r = await call('POST', '/api/requests/' + rid + '/received', B);
  check('a failed payout does not fail the receipt', r.status === 200 && db.prepare('SELECT status FROM payments WHERE id = ?').get(pid).status === 'payout_due', r);
  r = await call('GET', '/api/admin/payouts', K);
  const item = r.json.payouts.find((x) => x.id === pid);
  check('admin sees why it failed', r.json.auto === true && item && /Insufficient/.test(item.auto_error), r.json);
  aw.failTransfer = false;
  r = await call('POST', '/api/admin/payouts/' + pid + '/auto', B);
  check('only an admin can retry', r.status === 403, r);
  r = await call('POST', '/api/admin/payouts/' + pid + '/auto', K);
  check('admin retries it', r.status === 200 && db.prepare('SELECT status FROM payments WHERE id = ?').get(pid).status === 'paid_out', r);
}
env.AUTO_PAYOUT = '';

// Paid, then cancelled: the buyer is owed a refund.
r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', condition: 'fair', price: 30, delivery: 'meet' });
const c2 = r.json.copy.id;
r = await call('POST', '/api/requests', B, { copy_id: c2 });
const req2 = r.json.request.id;
await call('POST', '/api/requests/' + req2 + '/pay', B);
const int2 = db.prepare('SELECT intent_id FROM payments WHERE request_id = ?').get(req2).intent_id;
aw.intents[int2].status = 'SUCCEEDED';
r = await call('GET', '/api/requests/' + req2 + '/pay', B);
check('polling finds the payment without a webhook', r.json.payment.status === 'paid', r.json);
r = await call('POST', '/api/requests/' + req2 + '/cancel', B);
check('cancel after paying', r.status === 200, r);
check('the buyer is owed a refund', db.prepare('SELECT status FROM payments WHERE request_id = ?').get(req2).status === 'refund_due');
r = await call('GET', '/api/admin/payouts', K);
check('refund shows for the admin', r.json.payouts.length === 1 && r.json.payouts[0].status === 'refund_due', r.json);

// The seller no longer has the book: the order is cancelled, the copy unlisted.
{
  const { rid } = await paidSale(40); // paid and already posted
  let x = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', price: 35, delivery: 'post' });
  const gc = x.json.copy.id;
  x = await call('POST', '/api/requests', B, { copy_id: gc });
  const gr = x.json.request.id;
  await call('POST', '/api/requests/' + gr + '/pay', B);
  const gp = db.prepare('SELECT * FROM payments WHERE request_id = ?').get(gr);
  aw.intents[gp.intent_id].status = 'SUCCEEDED';
  await call('GET', '/api/requests/' + gr + '/pay', B);
  r = await call('POST', '/api/requests/' + gr + '/gone', B);
  check('only the seller can say the book is gone', r.status === 403, r);
  r = await call('POST', '/api/requests/' + gr + '/gone', A);
  check('seller marks the book gone: order cancelled', r.status === 200 && r.json.request.status === 'cancelled', r);
  check('the copy leaves the listing', db.prepare('SELECT status FROM copies WHERE id = ?').get(gc).status === 'gone');
  check('the buyer is owed a refund', db.prepare('SELECT status FROM payments WHERE id = ?').get(gp.id).status === 'refund_due');
  r = await call('POST', '/api/requests/' + rid + '/gone', A);
  check('not once the book is on its way', r.status === 409, r);

  // The same from the seller's list of copies.
  x = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', price: 25, delivery: 'post' });
  const gc2 = x.json.copy.id;
  x = await call('POST', '/api/requests', B, { copy_id: gc2 });
  const gr2 = x.json.request.id;
  r = await call('PATCH', '/api/copies/' + gc2, A, { status: 'gone' });
  check('withdrawing an ordered copy cancels the order', r.status === 200 &&
    db.prepare('SELECT status FROM requests WHERE id = ?').get(gr2).status === 'cancelled' &&
    db.prepare('SELECT status FROM copies WHERE id = ?').get(gc2).status === 'gone', r);
}

// An unpaid order lapses after 30 minutes and someone else may buy the copy.
{
  let x = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', price: 15, delivery: 'post' });
  const ec = x.json.copy.id;
  x = await call('POST', '/api/requests', B, { copy_id: ec });
  const er = x.json.request.id;
  r = await call('POST', '/api/requests', C, { copy_id: ec });
  check('a fresh unpaid order still holds the copy', r.status === 409, r);
  db.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').run(new Date(Date.now() - 31 * 60000).toISOString(), er);
  r = await call('POST', '/api/requests', C, { copy_id: ec });
  check('after 30 minutes unpaid, another buyer gets it', r.status === 200 && r.json.request.status === 'accepted', r);
  check('the lapsed order is cancelled, with a note', db.prepare('SELECT status FROM requests WHERE id = ?').get(er).status === 'cancelled' &&
    /自動取消/.test(db.prepare("SELECT body FROM messages WHERE request_id = ? AND sender_uid = 'system'").get(er).body));
}

// Free copies never involve payment.
await call('PATCH', '/api/me', A, { payout_fps: '' });
r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', price: 0 });
r = await call('POST', '/api/requests', B, { copy_id: r.json.copy.id });
const req3 = r.json.request.id;
r = await call('GET', '/api/requests/' + req3, B);
check('a free copy needs no FPS ID', r.status === 200 && r.json.request.pay_online === false, r);
r = await call('POST', '/api/requests/' + req3 + '/posted', A);
check('and can be posted at once', r.status === 200, r);

// A priced copy listed before the seller removed their FPS ID cannot be bought.
r = await call('POST', '/api/requests', C, { copy_id: freeEarly });
check('a free copy still can', r.status === 200, r);
db.prepare("INSERT INTO copies (id, book_id, uid, price, currency, delivery, status, created_at, updated_at) VALUES ('old-priced', 'hkpl-2025:1', 'seller-a', 50, 'HKD', 'post', 'available', '2026-01-01', '2026-01-01')").run();
r = await call('POST', '/api/requests', C, { copy_id: 'old-priced' });
check('a seller who cannot be paid cannot take orders', r.status === 409 && /cannot take orders/.test(r.json.error), r);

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

/* ------------------------------------------------ held books rank first */
{
  db.exec("DELETE FROM copies");
  db.exec(`INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, authors, publisher, year, isbn, language, cover)
    VALUES (20, 'hkpl-2025:a', 'hkpl-2025', '香港小說選甲', '香港小說選甲', 0, '甲', '商務', 2020, '', 'zh', ''),
           (21, 'hkpl-2025:b', 'hkpl-2025', '香港小說選乙', '香港小說選乙', 0, '乙', '商務', 2021, '', 'zh', ''),
           (22, 'hkpl-2025:c', 'hkpl-2025', '香港小說選丙', '香港小說選丙', 0, '丙', '商務', 2022, '', 'zh', '')`);
  for (const [rowid, title] of [[20, '香港小說選甲'], [21, '香港小說選乙'], [22, '香港小說選丙']]) {
    const { indexTokens } = await import('../../site/tokenize.js');
    db.prepare('INSERT INTO books_fts (rowid, search) VALUES (?, ?)').run(rowid, indexTokens(title).join(' '));
  }
  const at = new Date().toISOString();
  const ins = db.prepare("INSERT INTO copies (id, book_id, uid, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
  ins.run('h1', 'hkpl-2025:c', 'u1', 'available', at, at);
  ins.run('h2', 'hkpl-2025:c', 'u2', 'available', at, at);
  ins.run('h3', 'hkpl-2025:c', 'u2', 'available', at, at); // same person twice counts once
  ins.run('h4', 'hkpl-2025:b', 'u3', 'reserved', at, at);
  ins.run('h5', 'hkpl-2025:a', 'u4', 'gone', at, at);      // given away: no longer held
  const ids = (j) => j.rows.map((x) => x.id);
  r = await call('GET', '/api/search?facets=0&publisher=' + encodeURIComponent('商務') + '&limit=10');
  check('browse: most-held first, then held, then the rest', JSON.stringify(ids(r.json).slice(0, 2)) === '["hkpl-2025:c","hkpl-2025:b"]' && r.json.total === ids(r.json).length, ids(r.json));
  check('no book appears twice', new Set(ids(r.json)).size === ids(r.json).length, ids(r.json));
  r = await call('GET', '/api/search?facets=0&publisher=' + encodeURIComponent('商務') + '&limit=1&offset=2');
  const third = ids(r.json)[0];
  check('paging continues past the held books', third && third !== 'hkpl-2025:c' && third !== 'hkpl-2025:b', ids(r.json));
  r = await call('GET', '/api/search?facets=0&q=' + encodeURIComponent('"香港" AND "小說"'));
  check('search: held first too', ids(r.json)[0] === 'hkpl-2025:c' && r.json.rows[0].holders === 2, ids(r.json));
  r = await call('GET', '/api/search?facets=0&held=1&q=' + encodeURIComponent('"香港" AND "小說"'));
  check('held=1 lists only held books, with counts', JSON.stringify(r.json.rows.map((x) => [x.id, x.holders])) === '[["hkpl-2025:c",2],["hkpl-2025:b",1]]', r.json.rows);
  r = await call('GET', '/api/search?facets=0&sort=year&publisher=' + encodeURIComponent('商務'));
  check('an explicit sort is left alone', ids(r.json)[0] === 'hkpl-2025:a', ids(r.json));
  r = await call('GET', '/api/search?facets=0&held=off&q=' + encodeURIComponent('"香港" AND "小說"'));
  check('held=off is plain relevance', r.json.rows.every((x) => x.holders === undefined), ids(r.json));
  // 我的書架 on the account counts as holding the book.
  r = await call('POST', '/api/me/shelf/merge', B, { items: { 'hkpl-2025:a': { p: 30, at: '2026-12-01T00:00:00Z' }, 'hkpl-2025:b': {} } });
  check('shelf merge returns the whole shelf', r.status === 200 && Object.keys(r.json.items).sort().join() === 'hkpl-2025:a,hkpl-2025:b' && r.json.items['hkpl-2025:a'].p === 30, r.json);
  r = await call('PUT', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:c'), B, { p: 12 });
  check('shelf put', r.status === 200, r.json);
  r = await call('PUT', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:a'), B, { p: 'x' });
  check('shelf put rejects a bad price', r.status === 400, r.json);
  r = await call('DELETE', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:b'), B);
  r = await call('GET', '/api/me/shelf', B);
  check('shelf get after put + delete', Object.keys(r.json.items).sort().join() === 'hkpl-2025:a,hkpl-2025:c' && r.json.items['hkpl-2025:c'].p === 12, r.json);
  r = await call('GET', '/api/me/shelf');
  check('shelf needs sign-in', r.status === 401, r.status);
  r = await call('POST', '/api/me/shelf/merge', A, { items: { 'hkpl-2025:a': {} } });
  check('suspended account cannot write its shelf', r.status === 403, r.status);
  r = await call('GET', '/api/search?facets=0&held=1&q=' + encodeURIComponent('"香港" AND "小說"'));
  check('shelf books count as held, once per reader', JSON.stringify(r.json.rows.map((x) => [x.id, x.holders])) === '[["hkpl-2025:c",3],["hkpl-2025:a",1],["hkpl-2025:b",1]]', r.json.rows.map((x) => [x.id, x.holders]));
  r = await call('GET', '/api/search?facets=0&publisher=' + encodeURIComponent('商務') + '&limit=10');
  check('browse with shelves: no book twice', new Set(ids(r.json)).size === ids(r.json).length && ids(r.json)[0] === 'hkpl-2025:c', ids(r.json));

  r = await call('GET', '/api/search?ids=hkpl-2025:b,nope,hkpl-2025:a');
  check('ids= returns those books only, skipping unknown ids', JSON.stringify(ids(r.json).sort()) === '["hkpl-2025:a","hkpl-2025:b"]', ids(r.json));
}

/* ------------------------------------------------ invite-only sign-up */
env.OPEN_SIGNUP = '';
{
  const N = await token('newcomer-n', 'n@example.com');
  r = await call('GET', '/api/me', N);
  check('a stranger cannot join', r.status === 403 && /invite only/.test(r.json.error), r);
  check('and no account was made', !db.prepare("SELECT 1 FROM users WHERE uid = 'newcomer-n'").get());
  const callInv = async (method, p, tok, code) => {
    const res = await worker.fetch(new Request('https://api.test' + p, {
      method, headers: { origin: 'https://justbooks.store', authorization: 'Bearer ' + tok, 'x-invite': code },
    }), env, { waitUntil: () => {} });
    return { status: res.status, json: await res.json() };
  };
  r = await callInv('GET', '/api/me', N, 'made-up');
  check('a made-up invite does not work', r.status === 403, r);

  const codes = [];
  for (let i = 0; i < 3; i++) {
    r = await call('POST', '/api/me/invites', B);
    codes.push(r.json.invites[r.json.invites.length - 1].code);
  }
  check('a member gets three invites', r.status === 200 && r.json.left === 0 && codes.length === 3, r.json);
  r = await call('POST', '/api/me/invites', B);
  check('and no fourth', r.status === 409, r);
  r = await call('DELETE', '/api/me/invites/' + codes[2], B);
  check('an unused invite can be withdrawn, freeing a slot', r.json.left === 1, r.json);

  r = await callInv('GET', '/api/me', N, codes[0]);
  check('an invite lets a newcomer join', r.status === 200 && r.json.user.uid === 'newcomer-n', r);
  r = await call('GET', '/api/me/invites', B);
  check('the inviter sees who joined', r.json.invites[0].used_uid === 'newcomer-n', r.json);
  r = await call('DELETE', '/api/me/invites/' + codes[0], B);
  check('a used invite stays', r.json.invites.length === 2, r.json);
  const M = await token('newcomer-m', 'm@example.com');
  r = await callInv('GET', '/api/me', M, codes[0]);
  const ask = async (email, invite, ip) => {
    const res = await worker.fetch(new Request('https://api.test/api/signin-check', {
      method: 'POST', headers: { origin: 'https://justbooks.store', 'content-type': 'application/json', 'cf-connecting-ip': ip || '192.0.2.1' },
      body: JSON.stringify({ email, invite }),
    }), env, { waitUntil: () => {} });
    return { status: res.status, json: await res.json() };
  };
  let s = await ask('nobody@example.com');
  check('sign-in check: an unknown address is told invite only', s.status === 403 && s.json.error === 'invite only', s);
  s = await ask('B@Example.com');
  check('sign-in check: a member may sign in, whatever the case', s.status === 200, s);
  s = await ask('nobody@example.com', codes[1]);
  check('sign-in check: an unused invite lets a newcomer in', s.status === 200, s);
  s = await ask('nobody@example.com', codes[0]);
  check('sign-in check: a used invite is refused as used', s.status === 403 && /used/.test(s.json.error), s);
  s = await ask('b@example.com', codes[0]);
  check('sign-in check: a member with a used invite may still sign in', s.status === 200, s);
  s = await ask('nobody@example.com', codes[2]);
  check('sign-in check: a withdrawn invite is refused', s.status === 403 && /no such/.test(s.json.error), s);
  s = await ask('');
  check('sign-in check: an address is required', s.status === 400, s);
  for (let i = 0; i < 20; i++) s = await ask('nobody@example.com', '', '2001:db8::' + (i + 1));
  check('sign-in check: twenty an hour are answered', s.status === 403, s);
  s = await ask('b@example.com', '', '2001:db8:0:0:1::1');
  check('sign-in check: then the whole /64 is refused, members or not', s.status === 429, s);
  s = await ask('b@example.com', '', '2001:db8:0:1::1');
  check('sign-in check: other connections are not', s.status === 200, s);
  db.exec("UPDATE signin_checks SET hour = '2026-01-01T00'");
  s = await ask('b@example.com', '', '2001:db8::1');
  check('sign-in check: the count starts again next hour', s.status === 200 && db.prepare('SELECT COUNT(*) AS n FROM signin_checks').get().n === 1, s);

  check('an invite works once', r.status === 403 && /used/.test(r.json.error), r);
  r = await call('GET', '/api/me', N);
  check('a member stays a member without the invite', r.status === 200, r);

  // The page asks for several things at once after the first sign-in: here
  // one request joins while another is between its two looks at the database.
  const P = await token('newcomer-p', 'p@example.com');
  const DB = env.DB;
  let other = null;
  env.DB = Object.create(DB, { prepare: { value: (sql) => {
    const st = DB.prepare(sql);
    if (other || !sql.startsWith('SELECT * FROM invites')) return st;
    return { bind: (...a) => ({ first: async () => {
      env.DB = DB;
      other = await callInv('GET', '/api/me', P, codes[1]);
      return st.bind(...a).first();
    } }) };
  } } });
  r = await callInv('GET', '/api/me/shelf', P, codes[1]);
  env.DB = DB;
  check('requests sent together by a newcomer are all let in', other && other.status === 200 && r.status === 200, { other, r });

  for (let i = 0; i < 5; i++) r = await call('POST', '/api/me/invites', K);
  check('an admin has no limit', r.status === 200 && r.json.left === null && r.json.invites.length === 5, r.json);
  r = await worker.fetch(new Request('https://api.test/api/me', { method: 'OPTIONS', headers: { origin: 'https://justbooks.store' } }), env, {});
  check('CORS allows PUT and the invite header', /PUT/.test(r.headers.get('access-control-allow-methods')) && /x-invite/.test(r.headers.get('access-control-allow-headers')));
}

/* A second record of the same book shares its page, so its copies and wants
 * show there whichever record they were filed under. */
{
  db.exec(`INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, isbn, language)
    VALUES (8, 'ncl-nbinet:1', 'ncl-nbinet', '香港文學史 / 陳國球', '香港文學史 / 陳國球', 0, '9789620701238', 'zh')`);
  const own = db.prepare("SELECT COUNT(*) AS n FROM copies WHERE book_id = 'hkpl-2025:1' AND status IN ('available', 'reserved')").get().n;
  db.exec(`INSERT INTO copies (id, book_id, uid, price, status, created_at, updated_at)
    SELECT 'dup-copy', 'ncl-nbinet:1', uid, 5, 'available', '2026', '2026' FROM users WHERE status = 'active' AND uid <> 'newcomer-n' LIMIT 1`);
  for (const id of ['hkpl-2025:1', 'ncl-nbinet:1']) {
    const r = await call('GET', '/api/book?id=' + id);
    check('copies under every record of the book: ' + id, r.json.copies.length === own + 1, r.json);
  }
  const N = await token('newcomer-n', 'n@example.com');
  await call('POST', '/api/wants', N, { book_id: 'hkpl-2025:1', max_price: 5 });
  const r = await call('GET', '/api/me/wants', N);
  check('a want sees a copy filed under the other record', r.json.wants[0].available >= 1, r.json);
}

/* ------------------------------------------------ usernames and pictures */
{
  const { userPage } = await import('./page.js');
  const sql = fs.readFileSync(path.join(root, 'tools', 'd1', 'marketplace.sql'), 'utf8');
  db.exec("UPDATE users SET status = 'active' WHERE uid = 'seller-a'"); // suspended above
  let r = await call('GET', '/api/me', A);
  const first = r.json.user.username;
  check('everyone has a random username', /^[a-hjkmnp-z]{6}$/.test(first) && r.json.user.username_changed === false, r.json.user);

  db.exec("INSERT INTO users (uid, email, name, created_at, updated_at) VALUES ('old-1', 'o1@example.com', '舊書友', '2026', '2026'), ('old-2', 'o2@example.com', '另一位', '2026', '2026')");
  db.exec(sql);
  const old = db.prepare("SELECT username FROM usernames WHERE uid LIKE 'old-%'").all().map((x) => x.username);
  check('members from before get one', old.length === 2 && old[0] !== old[1] && old.every((n) => /^[a-hjkmnp-z]{6}$/.test(n)), old);
  r = await call('GET', '/api/me', A);
  check('running the script again changes nobody', r.json.user.username === first, r.json.user);

  for (const bad of ['', 'abcd', 'a'.repeat(21), 'with space', '書友書友書', 'a/b/c']) {
    r = await call('POST', '/api/me/username', A, { username: bad });
    check('not a username: "' + bad + '"', r.status === 400, r);
  }
  for (const no of ['Admin', old[0]]) {
    r = await call('POST', '/api/me/username', A, { username: no });
    check('taken: ' + no, r.status === 409 && /taken/.test(r.json.error), r);
    r = await call('GET', '/api/usernames/' + no);
    check('and said so beforehand', r.json.available === false, r.json);
  }
  r = await call('GET', '/api/usernames/ckxpress');
  check('a free name', r.json.available === true, r.json);
  r = await call('POST', '/api/me/username', A, { username: ' @CKXpress ' });
  check('chosen, in lower case', r.status === 200 && r.json.user.username === 'ckxpress' && r.json.user.username_changed === true, r);
  r = await call('POST', '/api/me/username', A, { username: 'second' });
  check('only once', r.status === 409 && /already/.test(r.json.error), r);
  r = await call('POST', '/api/me/username', B, { username: first });
  check("a first username stays its owner's", r.status === 409 && /taken/.test(r.json.error), r);

  // Both pass every check before either writes: the table itself decides.
  const results = await Promise.all(['race-one', 'race-two'].map((username) => call('POST', '/api/me/username', K, { username })));
  check('two changes at once: one wins', results.map((x) => x.status).sort().join() === '200,409', results);

  for (const key of ['ckxpress', first, 'seller-a']) {
    r = await call('GET', '/api/users/' + key);
    check('found by ' + key, r.status === 200 && r.json.user.username === 'ckxpress' && !('email' in r.json.user) && !('phone' in r.json.user), r.json);
  }
  r = await call('GET', '/api/users/nobody-here');
  check('nobody', r.status === 404, r);

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  r = await call('PUT', '/api/me/avatar', A, { image: Buffer.from('<svg onload=alert(1)>').toString('base64') });
  check('only a JPEG', r.status === 400, r);
  r = await call('PUT', '/api/me/avatar', A, { image: Buffer.concat([jpeg, Buffer.alloc(200 * 1024)]).toString('base64') });
  check('and a small one', r.status === 413, r);
  r = await call('PUT', '/api/me/avatar', A, { image: jpeg.toString('base64') });
  const pic = r.json.user.avatar;
  check('a picture', r.status === 200 && /^\/api\/avatars\/\w+$/.test(pic), r);
  const get = (p) => worker.fetch(new Request('https://api.test' + p), env, {});
  let res = await get(pic);
  check('is served as it was sent', res.status === 200 && res.headers.get('content-type') === 'image/jpeg' &&
    Buffer.from(await res.arrayBuffer()).equals(jpeg), res.status);
  r = await call('PUT', '/api/me/avatar', A, { image: jpeg.toString('base64') });
  check('a new one has a new address, and the old is gone', r.json.user.avatar !== pic && (await get(pic)).status === 404, r.json);

  const shell = async () => fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8');
  const open = (p, e) => userPage(new Request('https://justbooks.store' + p), e || env, shell);
  db.exec("UPDATE users SET bio = '</title><b>$&' WHERE uid = 'seller-a'");
  res = await open('/@ckxpress');
  let html = await res.text();
  check('/@ckxpress is a page', res.status === 200 && html.includes('(@ckxpress) — 義守書店</title>') &&
    html.includes('content="https://justbooks.store/@ckxpress"') && html.includes('likerland.workers.dev' + r.json.user.avatar) &&
    html.includes('noindex') && !html.includes('<b>$&'), res.status);
  for (const p of ['/@' + first, '/@CKXpress', '/%40ckxpress', '/@seller-a', '/@ckxpress/']) {
    res = await open(p);
    check(p + ' leads there', res.status === 302 && res.headers.get('location') === 'https://justbooks.store/@ckxpress', res.status);
  }
  for (const [p, name] of [['/@ckxpress', 'ckxpress'], ['/%40ckxpress', 'ckxpress'], ['/node/ckxpress', null], ['/@', null], ['/isbn/1', null], ['/', null]]) {
    check('the app reads ' + p, UserUrl.keyIn(p) === name, UserUrl.keyIn(p));
  }
  res = await worker.fetch(new Request('https://justbooks.store/@'), env, {});
  check('/@ alone goes home', res.status === 301 && res.headers.get('location') === 'https://justbooks.store/', res.status);
  res = await open('/@nobody-here');
  check('an unknown name is a 404 that opens the app', res.status === 404 && (await res.text()).includes('app.js'), res.status);
  res = await open('/@ckxpress', { DB: { prepare() { throw new Error('down'); } } });
  check('a database fault is a 503', res.status === 503, res.status);

  r = await call('DELETE', '/api/me/avatar', A);
  check('a picture can be removed', r.json.user.avatar === '', r.json);
  db.exec("UPDATE users SET status = 'suspended' WHERE uid = 'old-1'");
  r = await call('GET', '/api/users/' + old[0]);
  check('a suspended member has no page', r.status === 404, r);
}

/* ------------------------------------------------ the shelf in public */
{
  const { userPage } = await import('./page.js');
  const shell = async () => fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8');
  const shelf = '/api/users/ckxpress/shelf';
  db.exec("DELETE FROM shelves WHERE uid = 'seller-a'");
  await call('PUT', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:1'), A, { p: 4321 });
  await call('PUT', '/api/me/shelf/' + encodeURIComponent('gone:1'), A, { p: null });
  let r = await call('GET', '/api/me', A);
  check('a shelf is public to begin with', r.json.user.shelf_private === false, r.json.user);
  r = await call('GET', '/api/users/ckxpress');
  check('the public page counts the shelf, less books no longer catalogued', r.json.shelf === 1, r.json);
  r = await call('GET', shelf);
  check('and lists it, with addresses', r.status === 200 && r.json.total === 1 && r.json.rows[0].id === 'hkpl-2025:1' && r.json.rows[0].path === '9789620701238', r.json);
  check('without the price noted on it', !JSON.stringify(r.json).includes('4321'), r.json);
  r = await call('GET', shelf + '?offset=1');
  check('a page past the end is empty', r.status === 200 && r.json.rows.length === 0 && r.json.total === 1, r.json);
  r = await call('GET', '/api/users/nobody-here/shelf');
  check('nobody has no shelf', r.status === 404, r);

  r = await call('PATCH', '/api/me', A, { shelf_private: 'false' });
  check('only true or false', r.status === 400, r);
  const before = (await call('GET', '/api/me', A)).json.user;
  r = await call('PATCH', '/api/me', A, { shelf_private: true });
  check('made private, and nothing else changes', r.status === 200 && r.json.user.shelf_private === true &&
    JSON.stringify({ ...r.json.user, shelf_private: false }) === JSON.stringify(before), r.json);
  for (const key of ['ckxpress', 'seller-a']) {
    r = await call('GET', '/api/users/' + key + '/shelf');
    check('a private shelf is refused by ' + key, r.status === 403 && !r.json.rows, r);
    r = await call('GET', '/api/users/' + key + '/shelf', B);
    check('to other members too', r.status === 403, r);
    r = await call('GET', '/api/users/' + key);
    check('and the page only says there is none', r.status === 200 && r.json.shelf === null && Array.isArray(r.json.copies), r.json);
  }
  const res = await userPage(new Request('https://justbooks.store/@ckxpress'), env, shell);
  check('the link preview still works', res.status === 200 && !(await res.text()).includes('書架上有'), res.status);
  r = await call('PATCH', '/api/me', A, { bio: 'x' });
  check('saving the profile leaves it private', r.json.user.shelf_private === true, r.json);
  r = await call('GET', '/api/me/shelf', A);
  check('the owner still has it', Object.keys(r.json.items).length === 2, r.json);
  r = await call('PATCH', '/api/me', A, { shelf_private: false });
  r = await call('GET', shelf);
  check('and can show it again', r.status === 200, r);
}

/* ------------------------------------------------ names made from emails */
{
  const { execFileSync } = await import('node:child_process');
  const run = () => db.exec(execFileSync(process.execPath,
    ['--no-warnings', path.join(root, 'tools', 'd1', 'rename-email-names.mjs')], { encoding: 'utf8' }));
  const add = (uid, email, name) => db.prepare(
    "INSERT INTO users (uid, email, name, created_at, updated_at) VALUES (?, ?, ?, '2026-12-20', '2026-12-20')").run(uid, email, name);
  const update = (uid, before, after) => db.prepare(
    "INSERT INTO revisions (uid, action, target, before, after, at) VALUES (?, 'user.update', ?, ?, ?, '2026-12-21')")
    .run(uid, 'user:' + uid, JSON.stringify({ name: before }), JSON.stringify({ name: after }));
  const nameOf = (uid) => db.prepare('SELECT name FROM users WHERE uid = ?').get(uid).name;
  const random = /^[\u4e00-\u9fff]+的[\u4e00-\u9fff]+$/;
  add('e-1', 'chan.taiman@example.com', 'chan.taiman');
  add('e-2', 'x'.repeat(50) + '@example.com', 'x'.repeat(40));
  add('e-3', 'wong@example.com', '黃小姐');
  add('e-4', 'lee@example.com', 'lee');
  update('e-4', '李', 'lee');
  add('e-5', 'ho@example.com', 'ho');
  update('e-5', 'ho', 'ho'); // saved a phone number, not a name
  const names = db.prepare("SELECT uid, name FROM users WHERE uid NOT LIKE 'e-%'").all();
  run();
  check('a name from an email is replaced', ['e-1', 'e-2', 'e-5'].every((u) => random.test(nameOf(u))), ['e-1', 'e-2', 'e-5'].map(nameOf));
  check('a chosen one stays', nameOf('e-3') === '黃小姐' && nameOf('e-4') === 'lee', [nameOf('e-3'), nameOf('e-4')]);
  check('nobody else is touched', names.every((n) => nameOf(n.uid) === n.name));
  const given = nameOf('e-1');
  run();
  check('and only once', nameOf('e-1') === given, [given, nameOf('e-1')]);
  update('e-1', given, 'chan.taiman');
  db.exec("UPDATE users SET name = 'chan.taiman' WHERE uid = 'e-1'");
  run();
  check('someone may choose their old name again', nameOf('e-1') === 'chan.taiman', nameOf('e-1'));
}

/* ------------------------------------------------ English books, from Open Library */
{
  const { DAILY_LOOKUPS } = await import('./lookup.js');
  env.OPEN_SIGNUP = '1';
  env.OPENLIBRARY_CONTACT = 'shop@example.com';
  const member = await token('u-look', 'look@example.com');
  const look = (tok, query) => call('GET', '/api/lookup?' + new URLSearchParams(query), tok);
  const ISBN = '9780143127741';
  let asked = [];
  let answer = {};
  env.__lookupFetch = async (url, options) => {
    asked.push({ url, options });
    const said = Object.keys(answer).find((part) => url.includes(part));
    if (answer[said] instanceof Error) throw answer[said];
    return answer[said] instanceof Response ? answer[said] : new Response(JSON.stringify(said ? answer[said] : {}));
  };

  check('signed out cannot look up', (await look(undefined, { isbn: ISBN })).status === 401);
  check('a wrong check digit is refused', (await look(member, { isbn: '9780143127742' })).status === 400);
  check('so is nothing at all', (await look(member, {})).status === 400);
  let r = await look(member, { isbn: '9789620701238' });
  check('a Hong Kong ISBN is not asked about', r.status === 200 && r.json.books.length === 0 && asked.length === 0, r.json);

  answer = { ['ISBN:' + ISBN]: { ['ISBN:' + ISBN]: {
    key: '/books/OL26631800M', title: ' The Body  Keeps the Score', subtitle: 'Brain, Mind, and Body', publish_date: 'Sep 08, 2015',
    authors: [{ name: 'Bessel van der Kolk' }, { name: 'King, Jr.' }], publishers: [{ name: 'Penguin Group' }],
  } } };
  r = await look(member, { isbn: '0-14-312774-8' });
  const book = r.json.books && r.json.books[0];
  check('an ISBN-10 finds its book, in the form\'s words', r.status === 200 && r.json.books.length === 1 && book.title === 'The Body Keeps the Score' &&
    book.authors === 'Bessel van der Kolk, King Jr.' && book.publisher === 'Penguin Group' && book.year === 2015 && book.isbn === ISBN && book.language === 'en', r.json);
  check('Open Library is told who asks', /justbooks\.store; shop@example\.com/.test(asked[0].options.headers['user-agent']), asked[0].options.headers);
  check('nothing is in the catalogue yet', !db.prepare('SELECT 1 FROM books WHERE isbn = ?').get(ISBN));
  await look(member, { isbn: ISBN });
  check('asked once', asked.length === 1, asked.length);

  r = await call('POST', '/api/books', member, book);
  check('and saved as it stands', r.status === 200 && r.json.duplicate === false && r.json.book.isbn === ISBN && r.json.book.year === 2015, r.json);
  check('with where it came from', JSON.parse(db.prepare('SELECT doc FROM community_docs WHERE id = ?').get(r.json.book.id).doc).openlibrary === 'OL26631800M');
  r = await call('GET', '/api/search?q=' + ISBN);
  check('searchable at once', r.json.rows.length === 1, r.json);

  asked = [];
  answer = {};
  await look(member, { isbn: '9780670785933' });
  r = await look(member, { isbn: '9780670785933' });
  check('a book it lacks is remembered too', r.json.books.length === 0 && asked.length === 1);
  db.exec("UPDATE outside_books SET at = '2020-01-01T00:00:00.000Z'");
  await look(member, { isbn: '9780670785933' });
  check('for a month', asked.length === 2 && db.prepare('SELECT COUNT(*) AS n FROM outside_books').get().n === 1);
  answer = { 'ISBN:9780062316097': { 'ISBN:9780062316097': { title: 'Untitled 9402' } } };
  check('a placeholder title is no book', (await look(member, { isbn: '9780062316097' })).json.books.length === 0);

  const edition = (key, isbn, over) => ({ key: '/books/' + key, title: 'The Body Keeps the Score', isbn_13: isbn ? [isbn] : undefined, publishers: ['Viking'], publish_date: '2014', languages: [{ key: '/languages/eng' }], ...over });
  asked = [];
  answer = {
    'search.json': { docs: [{ key: '/works/OL2W', title: 'Workbook for The Body Keeps the Score' }, { key: '/works/OL1W', title: 'The Body Keeps the Score', author_name: ['Bessel van der Kolk'] }] },
    '/works/OL1W/editions': { entries: [
      edition('OL9M', '9780099590088', { title: 'The Body Keeps the Score: a Graphic History', publish_date: '2098' }),
      edition('OL1M', '9780670785933'),
      edition('OL2M', '9780143127741', { publishers: ['Penguin Group'], publish_date: 'Sep 08, 2015' }),
      edition('OL3M', null, { isbn_10: ['0241003989'], languages: undefined, publish_date: '2020' }),
      edition('OL4M', '9780593412701', { physical_format: 'eAudiobook' }),
      edition('OL5M', '9798890981967', { title: 'Cuerpo Lleva la Cuenta', languages: [{ key: '/languages/spa' }] }),
      edition('OL6M', '9788932473291', { languages: undefined }),
      edition('OL7M', null),
      edition('OL8M', '9780670785933'),
    ] },
  };
  r = await look(member, { title: 'Body keeps the score', author: 'Van der Kolk', publisher: 'Penguin' });
  check('a title gives the printed English editions, the publisher\'s first', r.json.books.map((b) => b.openlibrary).join() === 'OL2M,OL3M,OL1M,OL9M' && r.json.books[3].year === null &&
    r.json.books[1].isbn === '9780241003985' && r.json.books[0].authors === 'Bessel van der Kolk', r.json);
  check('in two questions', asked.length === 2, asked.map((a) => a.url));
  check('a title nothing like it finds nothing', (await look(member, { title: 'Cooking for one' })).json.books.length === 0);

  asked = [];
  answer = { 'ISBN:9780316731027': new Error('secret upstream detail') };
  r = await look(member, { isbn: '9780316731027' });
  check('a dropped connection is tried again, then a plain 502', r.status === 502 && asked.length === 2 && !/secret/.test(r.json.error), r);
  asked = [];
  answer = { 'ISBN:9780316731027': new Response('slow down', { status: 429 }) };
  r = await look(member, { isbn: '9780316731027' });
  check('told to slow down, it does', r.status === 502 && asked.length === 1, r);
  answer = {};
  check('and a failure is not remembered', (await look(member, { isbn: '9780316731027' })).status === 200);

  db.prepare('UPDATE outside_lookups SET n = ? WHERE uid = ?').run(DAILY_LOOKUPS, 'u-look');
  check('the day has a limit', (await look(member, { isbn: '9781906598877' })).status === 429);
  check('but kept answers are free', (await look(member, { isbn: '9780316731027' })).status === 200);
  delete env.__lookupFetch;
  delete env.OPENLIBRARY_CONTACT;
  env.OPEN_SIGNUP = '';
}

/* ------------------------------------------------ reading a photo */
{
  const { photoIn, DAILY_PHOTOS } = await import('./recognize.js');
  const image = '/9j/' + 'A'.repeat(200);
  const says = (content) => ({ choices: [{ message: { content } }] });
  const book = { title: ' 香港  文學史 ', subtitle: '', author: '陳國球', publisher: '商務', volume: '', isbn: '' };
  env.OPEN_SIGNUP = '1';
  const member = await token('u-photo', 'photo@example.com');
  const read = (tok, img) => call('POST', '/api/recognize', tok, { image: img || image });
  const seen = (kind) => says(JSON.stringify({ kind, books: [book, book] }));

  let r = await read(member);
  check('without the binding it says so', r.status === 503, r);
  let asked = null;
  env.AI = { run: async (model, req) => { asked = { model, req }; return seen('cover'); } };
  check('signed out is refused', (await read()).status === 401);
  check('something not a JPEG is refused', (await read(member, 'iVBORw0KGgo=')).status === 400);
  check('nothing was asked of the model for those', asked === null);
  r = await read(member);
  check('a cover is one book, tidied', r.status === 200 && r.json.kind === 'cover' && r.json.books.length === 1 && r.json.books[0].title === '香港 文學史', r.json);
  check('the photo goes in as an image', asked.req.messages[0].content[0].image_url.url === 'data:image/jpeg;base64,' + image);
  env.AI.run = async () => seen('spine');
  r = await read(member);
  check('a shelf is all of them, and counts down', r.json.kind === 'spine' && r.json.books.length === 2 && r.json.left === DAILY_PHOTOS - 2, r.json);

  env.AI.run = async () => { throw new Error('secret upstream detail'); };
  r = await read(member);
  check('a model error is a plain 502', r.status === 502 && !/secret/.test(r.json.error), r);
  env.AI.run = async () => says('Sorry, I cannot see any books.');
  check('so is an answer that is not JSON', (await read(member)).status === 502);

  db.prepare('UPDATE photo_reads SET n = ? WHERE uid = ?').run(DAILY_PHOTOS, 'u-photo');
  env.AI.run = async () => { throw new Error('should not be reached'); };
  check('the day has a limit', (await read(member)).status === 429);
  env.AI.run = async () => says('{"books": []}');
  db.prepare("INSERT INTO photo_reads VALUES ('admin-k', date('now'), 9999)").run();
  r = await read(await token('admin-k', 'k@example.com'));
  check('but not for an admin', r.status === 200 && r.json.left === null, r);
  db.prepare("UPDATE users SET status = 'suspended' WHERE uid = 'u-photo'").run();
  check('a suspended member is refused', (await read(member)).status === 403);

  const cut = '```json\n{"kind": "spine", "books": [' + JSON.stringify(book) + ', {"title": "活';
  const kept = photoIn(says(cut));
  check('a shelf cut short keeps its kind and the whole books', kept.kind === 'spine' && kept.books.length === 1, kept);
  check('an answer already parsed', photoIn({ response: { kind: 'back', books: [book] } }).kind === 'back');
  check('without a kind, several books are a shelf', photoIn(says(JSON.stringify({ books: [book, book] }))).books.length === 2);
  check('and one is a cover', photoIn(says(JSON.stringify({ kind: 'selfie', books: [book] }))).kind === 'cover');
  check('entries with nothing to go on are dropped', photoIn(says('{"books":[{"title":"","isbn":""},null]}')).books.length === 0);
  delete env.AI;
  env.OPEN_SIGNUP = '';
}

const revs = db.prepare('SELECT COUNT(*) AS n FROM revisions').get().n;
check('every write left a revision', revs >= 12, revs);

console.log(failures ? '\n' + failures + ' failed' : '\nall passed');
process.exit(failures ? 1 : 0);
