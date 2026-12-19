/**
 * The marketplace API: people list the copies they have, say what they want,
 * and ask each other for books. Jimbocho holds no stock and, for now, no
 * money — buyer and seller settle between themselves (FPS, PayMe, cash at a
 * meet-up) and the seller posts the book or hands it over. The request states
 * below are the ones a paid flow will need too, so payments slot in later
 * without a migration.
 *
 * Everything a person writes is live the moment it is saved: a book added
 * here is searchable at once, because it goes straight into the same `books`
 * and `books_fts` tables /api/search reads. Moderation happens afterwards,
 * from the `revisions` trail, rather than before.
 *
 * Every route but the public reads needs a Firebase ID token (auth.js).
 */
import { verifyIdToken, bearer, AuthError } from './auth.js';
import {
  buildCommunityRecord, bookRow, searchText, BOOK_COLUMNS,
  COMMUNITY, COMMUNITY_ROWID_BASE, InputError,
} from './record.js';

/* Writes one account may make in a rolling day. Generous for a person
 * listing a shelf, low enough that a stolen token or a script is a nuisance
 * rather than a flood. Admins are exempt. */
export const DAILY_WRITES = 400;

const CONDITIONS = new Set(['new', 'like-new', 'good', 'fair', 'poor']);
const DELIVERY = new Set(['post', 'meet', 'both']);
const MAX_PRICE = 100000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function nowIso() {
  return new Date().toISOString();
}

/** Time-ordered, unguessable ids: 10 chars of time, 16 of randomness. */
export function newId() {
  const t = Date.now().toString(36).padStart(10, '0');
  const r = new Uint8Array(10);
  crypto.getRandomValues(r);
  let s = '';
  for (const b of r) s += (b % 36).toString(36);
  return t + s;
}

/* ------------------------------------------------------------------ router */

/**
 * Returns a Response for /api/* routes this module owns, or null to let the
 * caller answer 404. `respond(body, status)` is index.js's json(), so CORS
 * headers are applied in one place.
 */
export async function handleMarket(request, env, respond) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const method = request.method;
  const seg = path.split('/').slice(2); // after '/api'

  const ctx = { env, url, request, user: null };
  try {
    // Public reads: no sign-in needed to see who has a book.
    if (method === 'GET' && path === '/api/copies') return respond(await listCopies(ctx), 200, noStore);
    if (method === 'GET' && path === '/api/book') return respond(await getBook(ctx), 200, noStore);
    if (method === 'GET' && seg[0] === 'users' && seg[1] && !seg[2]) return respond(await getUser(ctx, seg[1]), 200, noStore);

    const owned = ['me', 'books', 'copies', 'wants', 'requests', 'admin'];
    if (!owned.includes(seg[0])) return null;

    ctx.user = await authenticate(ctx);
    let out;
    if (path === '/api/me' && method === 'GET') out = await getMe(ctx);
    else if (path === '/api/me' && method === 'PATCH') out = await patchMe(ctx, await body(request));
    else if (path === '/api/books' && method === 'POST') out = await addBook(ctx, await body(request));
    else if (path === '/api/copies' && method === 'POST') out = await addCopy(ctx, await body(request));
    else if (seg[0] === 'copies' && seg[1] && method === 'PATCH') out = await patchCopy(ctx, seg[1], await body(request));
    else if (seg[0] === 'copies' && seg[1] && method === 'DELETE') out = await patchCopy(ctx, seg[1], { status: 'gone' });
    else if (path === '/api/me/copies' && method === 'GET') out = await myCopies(ctx);
    else if (path === '/api/wants' && method === 'POST') out = await addWant(ctx, await body(request));
    else if (seg[0] === 'wants' && seg[1] && method === 'DELETE') out = await removeWant(ctx, decodeURIComponent(seg[1]));
    else if (path === '/api/me/wants' && method === 'GET') out = await myWants(ctx);
    else if (path === '/api/requests' && method === 'POST') out = await addRequest(ctx, await body(request));
    else if (path === '/api/requests' && method === 'GET') out = await myRequests(ctx);
    else if (seg[0] === 'requests' && seg[1] && !seg[2] && method === 'GET') out = await getRequest(ctx, seg[1]);
    else if (seg[0] === 'requests' && seg[1] && seg[2] === 'messages' && method === 'POST') out = await addMessage(ctx, seg[1], await body(request));
    else if (seg[0] === 'requests' && seg[1] && seg[2] && method === 'POST') out = await moveRequest(ctx, seg[1], seg[2]);
    else if (path === '/api/admin/hide' && method === 'POST') out = await adminHide(ctx, await body(request));
    else if (path === '/api/admin/recent' && method === 'GET') out = await adminRecent(ctx);
    else if (path === '/api/me' && method === 'POST') out = await getMe(ctx);
    else throw new HttpError(404, 'not found');
    return respond(out, 200, noStore);
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    return respond({ error: String((err && err.message) || err) }, status, noStore);
  }
}

// Nothing here is cacheable: it is per-person, or it changes the moment
// someone lists or reserves a copy.
const noStore = { 'cache-control': 'no-store' };

async function body(request) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > 32 * 1024) throw new HttpError(413, 'request too large');
  try {
    const text = await request.text();
    if (text.length > 32 * 1024) throw new HttpError(413, 'request too large');
    return text ? JSON.parse(text) : {};
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'body is not JSON');
  }
}

/* ------------------------------------------------------------------ people */

/**
 * Verifies the token and returns the users row, creating it on first sight.
 * A suspended account can still read its own data but cannot write; that is
 * enforced in write().
 */
async function authenticate(ctx) {
  const { env } = ctx;
  const claims = await verifyIdToken(bearer(ctx.request), env.FIREBASE_PROJECT_ID, env.__authOpts);
  if (!claims.email || !claims.emailVerified) {
    // Email-link sign-in proves the address, so this only trips on some
    // other provider being switched on without this code knowing.
    throw new AuthError('this account has no verified email address', 403);
  }
  const admins = String(env.ADMIN_UIDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const role = admins.includes(claims.uid) ? 'admin' : 'user';
  let user = await env.DB.prepare('SELECT * FROM users WHERE uid = ?').bind(claims.uid).first();
  if (user && user.role !== role) {
    // ADMIN_UIDS is the source of truth for who is an admin, and the uid to
    // put in it is only known after someone's first sign-in — so the row
    // already exists by the time the list names them. Follow the list on
    // every request, in both directions.
    await env.DB.prepare('UPDATE users SET role = ?, updated_at = ? WHERE uid = ?')
      .bind(role, nowIso(), claims.uid).run();
    user = { ...user, role };
  }
  if (!user) {
    const at = nowIso();
    await env.DB.prepare(
      'INSERT OR IGNORE INTO users (uid, email, name, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(claims.uid, claims.email, defaultName(claims.email), role, 'active', at, at).run();
    user = await env.DB.prepare('SELECT * FROM users WHERE uid = ?').bind(claims.uid).first();
  }
  return user;
}

function defaultName(email) {
  return String(email || '').split('@')[0].slice(0, 40) || '書友';
}

function isAdmin(user) {
  return user && user.role === 'admin';
}

/** What anyone may see about a person. Never email or phone. */
function publicUser(u) {
  if (!u) return null;
  return { uid: u.uid, name: u.name, district: u.district || '', bio: u.bio || '', since: u.created_at };
}

async function getMe(ctx) {
  const u = ctx.user;
  return {
    user: { ...publicUser(u), email: u.email, phone: u.phone || '', role: u.role, status: u.status },
  };
}

async function patchMe(ctx, input) {
  const u = ctx.user;
  const next = {
    name: field(input, 'name', u.name, 40),
    district: field(input, 'district', u.district, 40),
    bio: field(input, 'bio', u.bio, 500),
    phone: phoneField(input, u.phone),
  };
  if (!next.name) throw new HttpError(400, 'a display name is required');
  await write(ctx, 'user.update', 'user:' + u.uid, pick(u, Object.keys(next)), next, [
    ctx.env.DB.prepare('UPDATE users SET name = ?, district = ?, bio = ?, phone = ?, updated_at = ? WHERE uid = ?')
      .bind(next.name, next.district, next.bio, next.phone, nowIso(), u.uid),
  ]);
  ctx.user = { ...u, ...next };
  return getMe(ctx);
}

function field(input, key, current, max) {
  if (!(key in input)) return current || '';
  const s = String(input[key] == null ? '' : input[key]).replace(/\s+/g, ' ').trim();
  if (s.length > max) throw new HttpError(400, key + ' is too long');
  return s;
}

/* A Hong Kong courier wants a phone number. Stored as typed, digits and a
 * leading +, and not verified: sign-in is email only for now. */
function phoneField(input, current) {
  if (!('phone' in input)) return current || '';
  const s = String(input.phone || '').replace(/[\s\-()]/g, '');
  if (s && !/^\+?\d{8,15}$/.test(s)) throw new HttpError(400, 'that does not look like a phone number');
  return s;
}

async function getUser(ctx, uid) {
  const u = await ctx.env.DB.prepare("SELECT * FROM users WHERE uid = ? AND status = 'active'").bind(uid).first();
  if (!u) throw new HttpError(404, 'no such person');
  const copies = await ctx.env.DB.prepare(
    "SELECT c.*, b.title_display AS title, b.authors, b.isbn FROM copies c LEFT JOIN books b ON b.id = c.book_id" +
    " WHERE c.uid = ? AND c.status = 'available' ORDER BY c.created_at DESC LIMIT 200"
  ).bind(uid).all();
  return { user: publicUser(u), copies: (copies.results || []).map(publicCopy) };
}

/* ------------------------------------------------------------------ writes */

/**
 * Runs `statements` and one revisions row in a single D1 batch, so a change
 * and its record land together or not at all. Also the rate limit and the
 * suspension check, so no write path can forget them.
 */
async function write(ctx, action, target, before, after, statements) {
  const { env, user } = ctx;
  if (user.status !== 'active') throw new HttpError(403, 'this account is suspended');
  if (!isAdmin(user)) {
    const since = new Date(Date.now() - 86400000).toISOString();
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM revisions WHERE uid = ? AND at > ?')
      .bind(user.uid, since).first('n');
    if (n >= DAILY_WRITES) throw new HttpError(429, 'daily limit reached; try again tomorrow');
  }
  const rev = env.DB.prepare('INSERT INTO revisions (uid, action, target, before, after, at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(user.uid, action, target, before == null ? null : JSON.stringify(before),
      after == null ? null : JSON.stringify(after), nowIso());
  return env.DB.batch([...statements, rev]);
}

function pick(obj, keys) {
  const out = {};
  for (const k of keys) out[k] = obj ? obj[k] : null;
  return out;
}

/* ------------------------------------------------------------------ books */

/**
 * Adds a book to the catalogue, live. If the ISBN is already catalogued
 * under the same title, that record is returned instead of a duplicate —
 * the reader almost always wants to list a copy of it, not a second card.
 */
async function addBook(ctx, input) {
  const { env } = ctx;
  let rec;
  try {
    rec = buildCommunityRecord(input);
  } catch (err) {
    if (err instanceof InputError) throw new HttpError(400, err.message);
    throw err;
  }

  if (rec.isbn && !input.force) {
    const same = await env.DB.prepare(
      'SELECT ' + BOOK_COLUMNS.join(', ') + ' FROM books WHERE isbn = ? LIMIT 20'
    ).bind(rec.isbn).all();
    const norm = (s) => String(s || '').replace(/[\s　.．。,，、:：;；=＝/／\-－–—]+/g, '').toLowerCase();
    const hit = (same.results || []).find((r) =>
      norm(r.title) === norm(rec.title) || norm(r.title_display) === norm(rec.title));
    if (hit) return { duplicate: true, book: hit };
  }

  rec.id = COMMUNITY + ':' + newId();
  rec.contributor = { uid: ctx.user.uid, name: ctx.user.name };
  rec.addedAt = nowIso();
  const row = bookRow(rec);

  // The next rowid in the community range. Two people adding a book in the
  // same instant race here; the loser's INSERT fails on the primary key and
  // the client retries, which is cheaper than a counter row every add touches.
  const max = await env.DB.prepare('SELECT MAX(rowid) AS m FROM books WHERE rowid >= ?')
    .bind(COMMUNITY_ROWID_BASE).first('m');
  const rowid = Math.max(COMMUNITY_ROWID_BASE, Number(max || 0) + 1);

  const at = rec.addedAt;
  await write(ctx, 'book.add', 'book:' + rec.id, null, rec, [
    env.DB.prepare(
      'INSERT INTO books (rowid, ' + BOOK_COLUMNS.join(', ') + ') VALUES (?, ' +
      BOOK_COLUMNS.map(() => '?').join(', ') + ')'
    ).bind(rowid, ...BOOK_COLUMNS.map((c) => row[c])),
    env.DB.prepare('INSERT INTO books_fts (rowid, search) VALUES (?, ?)').bind(rowid, searchText(row)),
    env.DB.prepare('INSERT INTO community_docs (id, uid, doc, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(rec.id, ctx.user.uid, JSON.stringify(rec), 'live', at, at),
    ...bumpCommunityCount(env, 1),
  ]);
  return { duplicate: false, book: row };
}

/* The whole-catalogue total is the sum of facet_counts' dataset rows (see
 * count() in index.js), so the community row has to move with every add and
 * hide or the total printed above the grid drifts. tools/d1/sync.js leaves
 * this one row alone. */
function bumpCommunityCount(env, delta) {
  return [
    env.DB.prepare(
      "INSERT INTO facet_counts (scope, facet, value, n) SELECT '', 'dataset', ?, 0" +
      " WHERE NOT EXISTS (SELECT 1 FROM facet_counts WHERE scope = '' AND facet = 'dataset' AND value = ?)"
    ).bind(COMMUNITY, COMMUNITY),
    env.DB.prepare(
      "UPDATE facet_counts SET n = MAX(0, n + ?) WHERE scope = '' AND facet = 'dataset' AND value = ?"
    ).bind(delta, COMMUNITY),
  ];
}

/**
 * One book, for the book page. Registry records are read from R2 by the
 * browser as before; this answers for community records, which are not in
 * R2 until the nightly export, and for everyone it adds who has a copy.
 */
async function getBook(ctx) {
  const id = ctx.url.searchParams.get('id') || '';
  if (!id) throw new HttpError(400, 'id is required');
  const { env } = ctx;
  const row = await env.DB.prepare('SELECT ' + BOOK_COLUMNS.join(', ') + ' FROM books WHERE id = ?').bind(id).first();
  let doc = null;
  if (id.startsWith(COMMUNITY + ':')) {
    const d = await env.DB.prepare("SELECT doc, status FROM community_docs WHERE id = ?").bind(id).first();
    if (!d || d.status !== 'live') throw new HttpError(404, 'no such book');
    doc = JSON.parse(d.doc);
  } else if (!row) {
    throw new HttpError(404, 'no such book');
  }
  const copies = await copiesFor(env, id);
  const wanted = await env.DB.prepare('SELECT COUNT(*) AS n FROM wants WHERE book_id = ?').bind(id).first('n');
  return { book: row, doc, copies, wanted: wanted || 0 };
}

/* ------------------------------------------------------------------ copies */

async function copiesFor(env, bookId) {
  const res = await env.DB.prepare(
    'SELECT c.*, u.name AS owner_name, u.district AS owner_district FROM copies c JOIN users u ON u.uid = c.uid' +
    " WHERE c.book_id = ? AND c.status IN ('available', 'reserved') AND u.status = 'active'" +
    ' ORDER BY c.status, c.price IS NULL, c.price, c.created_at LIMIT 100'
  ).bind(bookId).all();
  return (res.results || []).map(publicCopy);
}

function publicCopy(c) {
  return {
    id: c.id,
    book_id: c.book_id,
    uid: c.uid,
    owner: c.owner_name !== undefined ? { uid: c.uid, name: c.owner_name, district: c.owner_district || '' } : undefined,
    title: c.title,
    authors: c.authors,
    isbn: c.isbn,
    condition: c.condition || '',
    price: c.price,
    currency: c.currency,
    delivery: c.delivery,
    district: c.district || '',
    note: c.note || '',
    status: c.status,
    created_at: c.created_at,
  };
}

async function listCopies(ctx) {
  const book = ctx.url.searchParams.get('book') || '';
  if (!book) throw new HttpError(400, 'book is required');
  return { copies: await copiesFor(ctx.env, book) };
}

function copyFields(input, current) {
  const out = {};
  if (!current || 'condition' in input) {
    const v = String(input.condition || '').trim();
    if (v && !CONDITIONS.has(v)) throw new HttpError(400, 'unknown condition');
    out.condition = v;
  }
  if (!current || 'price' in input) {
    if (input.price === null || input.price === undefined || input.price === '') out.price = null;
    else {
      const p = Number(input.price);
      if (!Number.isFinite(p) || p < 0 || p > MAX_PRICE) throw new HttpError(400, 'price should be between 0 and ' + MAX_PRICE);
      out.price = Math.round(p * 100) / 100;
    }
  }
  if (!current || 'delivery' in input) {
    const v = String(input.delivery || 'both');
    if (!DELIVERY.has(v)) throw new HttpError(400, 'delivery is post, meet or both');
    out.delivery = v;
  }
  if (!current || 'district' in input) out.district = String(input.district || '').trim().slice(0, 40);
  if (!current || 'note' in input) {
    const n = String(input.note || '').trim();
    if (n.length > 1000) throw new HttpError(400, 'note is too long');
    out.note = n;
  }
  return out;
}

async function addCopy(ctx, input) {
  const { env, user } = ctx;
  const bookId = String(input.book_id || '');
  const book = await env.DB.prepare('SELECT id FROM books WHERE id = ?').bind(bookId).first();
  if (!book) throw new HttpError(404, 'no such book in the catalogue');
  const f = copyFields(input, null);
  const id = newId();
  const at = nowIso();
  const district = f.district || user.district || '';
  await write(ctx, 'copy.add', 'copy:' + id, null, { book_id: bookId, ...f }, [
    env.DB.prepare(
      'INSERT INTO copies (id, book_id, uid, condition, price, currency, delivery, district, note, status, created_at, updated_at)' +
      " VALUES (?, ?, ?, ?, ?, 'HKD', ?, ?, ?, 'available', ?, ?)"
    ).bind(id, bookId, user.uid, f.condition, f.price, f.delivery, district, f.note, at, at),
  ]);
  const wanters = await env.DB.prepare('SELECT COUNT(*) AS n FROM wants WHERE book_id = ? AND uid <> ?')
    .bind(bookId, user.uid).first('n');
  return { copy: { id, book_id: bookId, uid: user.uid, ...f, district, status: 'available', created_at: at }, wanted: wanters || 0 };
}

/**
 * Owners edit their copy, or withdraw it (status 'gone'). 'reserved' is set
 * by an accepted request, not by hand, and a reserved copy cannot be edited
 * out from under the buyer — cancel the request first.
 */
async function patchCopy(ctx, id, input) {
  const { env, user } = ctx;
  const c = await env.DB.prepare('SELECT * FROM copies WHERE id = ?').bind(id).first();
  if (!c || c.uid !== user.uid) throw new HttpError(404, 'no such copy of yours');
  if (c.status === 'reserved') throw new HttpError(409, 'this copy is reserved; cancel the request first');
  if (c.status === 'hidden') throw new HttpError(409, 'this copy was hidden by a moderator');
  const f = copyFields(input, c);
  if ('status' in input) {
    if (!['available', 'gone'].includes(input.status)) throw new HttpError(400, 'status is available or gone');
    f.status = input.status;
  }
  const keys = Object.keys(f);
  if (!keys.length) return { copy: publicCopy(c) };
  const statements = [
    env.DB.prepare('UPDATE copies SET ' + keys.map((k) => k + ' = ?').join(', ') + ', updated_at = ? WHERE id = ?')
      .bind(...keys.map((k) => f[k]), nowIso(), id),
  ];
  if (f.status === 'gone') {
    // Withdrawing a copy closes the open asks on it.
    statements.push(env.DB.prepare(
      "UPDATE requests SET status = 'declined', updated_at = ? WHERE copy_id = ? AND status = 'asked'"
    ).bind(nowIso(), id));
  }
  await write(ctx, 'copy.update', 'copy:' + id, pick(c, keys), f, statements);
  return { copy: publicCopy({ ...c, ...f }) };
}

async function myCopies(ctx) {
  const res = await ctx.env.DB.prepare(
    'SELECT c.*, b.title_display AS title, b.authors, b.isbn FROM copies c LEFT JOIN books b ON b.id = c.book_id' +
    " WHERE c.uid = ? AND c.status <> 'gone' ORDER BY c.updated_at DESC LIMIT 500"
  ).bind(ctx.user.uid).all();
  return { copies: (res.results || []).map(publicCopy) };
}

/* ------------------------------------------------------------------ wants */

async function addWant(ctx, input) {
  const { env, user } = ctx;
  const bookId = String(input.book_id || '');
  const book = await env.DB.prepare('SELECT id FROM books WHERE id = ?').bind(bookId).first();
  if (!book) throw new HttpError(404, 'no such book in the catalogue');
  let max = null;
  if (input.max_price !== undefined && input.max_price !== null && input.max_price !== '') {
    max = Number(input.max_price);
    if (!Number.isFinite(max) || max < 0 || max > MAX_PRICE) throw new HttpError(400, 'bad max_price');
  }
  await write(ctx, 'want.add', 'want:' + user.uid + ':' + bookId, null, { book_id: bookId, max_price: max }, [
    env.DB.prepare('INSERT OR REPLACE INTO wants (uid, book_id, max_price, created_at) VALUES (?, ?, ?, ?)')
      .bind(user.uid, bookId, max, nowIso()),
  ]);
  return { want: { book_id: bookId, max_price: max } };
}

async function removeWant(ctx, bookId) {
  await write(ctx, 'want.remove', 'want:' + ctx.user.uid + ':' + bookId, null, null, [
    ctx.env.DB.prepare('DELETE FROM wants WHERE uid = ? AND book_id = ?').bind(ctx.user.uid, bookId),
  ]);
  return { ok: true };
}

/** My wants, each with how many copies are available right now. */
async function myWants(ctx) {
  const res = await ctx.env.DB.prepare(
    'SELECT w.book_id, w.max_price, w.created_at, b.title_display AS title, b.authors, b.isbn,' +
    " (SELECT COUNT(*) FROM copies c WHERE c.book_id = w.book_id AND c.status = 'available' AND c.uid <> w.uid" +
    '   AND (w.max_price IS NULL OR c.price IS NULL OR c.price <= w.max_price)) AS available' +
    ' FROM wants w LEFT JOIN books b ON b.id = w.book_id WHERE w.uid = ? ORDER BY available DESC, w.created_at DESC LIMIT 500'
  ).bind(ctx.user.uid).all();
  return { wants: res.results || [] };
}

/* ------------------------------------------------------------------ requests */

const TRANSITIONS = {
  // action: [who may do it, from states, to state]
  accept: ['seller', ['asked'], 'accepted'],
  decline: ['seller', ['asked'], 'declined'],
  cancel: ['either', ['asked', 'accepted'], 'cancelled'],
  posted: ['seller', ['accepted'], 'posted'],
  received: ['buyer', ['accepted', 'posted'], 'received'],
};

async function addRequest(ctx, input) {
  const { env, user } = ctx;
  const copy = await env.DB.prepare('SELECT * FROM copies WHERE id = ?').bind(String(input.copy_id || '')).first();
  if (!copy || copy.status !== 'available') throw new HttpError(404, 'that copy is not available');
  if (copy.uid === user.uid) throw new HttpError(400, 'that copy is yours');
  if (!user.phone) throw new HttpError(409, 'add a phone number to your profile first, so the courier can reach you');
  const open = await env.DB.prepare(
    "SELECT id FROM requests WHERE copy_id = ? AND buyer_uid = ? AND status IN ('asked', 'accepted', 'posted')"
  ).bind(copy.id, user.uid).first();
  if (open) return { request: { id: open.id }, existing: true };

  const message = String(input.message || '').trim();
  if (message.length > 2000) throw new HttpError(400, 'message is too long');
  const id = newId();
  const at = nowIso();
  const statements = [
    env.DB.prepare(
      'INSERT INTO requests (id, copy_id, book_id, buyer_uid, seller_uid, status, created_at, updated_at)' +
      " VALUES (?, ?, ?, ?, ?, 'asked', ?, ?)"
    ).bind(id, copy.id, copy.book_id, user.uid, copy.uid, at, at),
  ];
  if (message) {
    statements.push(env.DB.prepare('INSERT INTO messages (id, request_id, sender_uid, body, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(newId(), id, user.uid, message, at));
  }
  await write(ctx, 'request.add', 'request:' + id, null, { copy_id: copy.id }, statements);
  return { request: { id, copy_id: copy.id, book_id: copy.book_id, status: 'asked', created_at: at }, existing: false };
}

async function loadRequest(ctx, id) {
  const r = await ctx.env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(id).first();
  const uid = ctx.user.uid;
  if (!r || (r.buyer_uid !== uid && r.seller_uid !== uid && !isAdmin(ctx.user))) {
    throw new HttpError(404, 'no such request');
  }
  return r;
}

async function moveRequest(ctx, id, action) {
  const t = TRANSITIONS[action];
  if (!t) throw new HttpError(404, 'not found');
  const { env, user } = ctx;
  const r = await loadRequest(ctx, id);
  const role = r.buyer_uid === user.uid ? 'buyer' : r.seller_uid === user.uid ? 'seller' : null;
  if (!role || (t[0] !== 'either' && t[0] !== role)) throw new HttpError(403, 'only the ' + t[0] + ' can do that');
  if (!t[1].includes(r.status)) throw new HttpError(409, 'this request is ' + r.status);

  const at = nowIso();
  // The status guard in the WHERE makes each move happen once even if two
  // tabs press the button together; the copy update is guarded the same way.
  const statements = [
    env.DB.prepare('UPDATE requests SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
      .bind(t[2], at, id, r.status),
  ];
  if (action === 'accept') {
    const copy = await env.DB.prepare('SELECT status FROM copies WHERE id = ?').bind(r.copy_id).first();
    if (!copy || copy.status !== 'available') throw new HttpError(409, 'that copy is no longer available');
    if (!user.phone) throw new HttpError(409, 'add a phone number to your profile first, so the courier can reach you');
    statements.push(
      env.DB.prepare("UPDATE copies SET status = 'reserved', updated_at = ? WHERE id = ? AND status = 'available'").bind(at, r.copy_id),
      // One copy, one buyer: the others asking for it are told no.
      env.DB.prepare("UPDATE requests SET status = 'declined', updated_at = ? WHERE copy_id = ? AND id <> ? AND status = 'asked'")
        .bind(at, r.copy_id, id)
    );
  } else if (action === 'cancel' && r.status === 'accepted') {
    statements.push(env.DB.prepare("UPDATE copies SET status = 'available', updated_at = ? WHERE id = ? AND status = 'reserved'")
      .bind(at, r.copy_id));
  } else if (action === 'received') {
    statements.push(env.DB.prepare("UPDATE copies SET status = 'gone', updated_at = ? WHERE id = ?").bind(at, r.copy_id));
  }
  await write(ctx, 'request.' + action, 'request:' + id, { status: r.status }, { status: t[2] }, statements);
  return getRequest(ctx, id);
}

/**
 * One request with its messages. The other side's phone number appears only
 * once the request is accepted, and only to the two people in it: the buyer
 * needs it to arrange a meet-up, the seller to fill in a courier form.
 */
async function getRequest(ctx, id) {
  const { env, user } = ctx;
  const r = await loadRequest(ctx, id);
  const [copy, book, buyer, seller, msgs] = await Promise.all([
    env.DB.prepare('SELECT * FROM copies WHERE id = ?').bind(r.copy_id).first(),
    env.DB.prepare('SELECT id, title_display AS title, authors, isbn FROM books WHERE id = ?').bind(r.book_id).first(),
    env.DB.prepare('SELECT * FROM users WHERE uid = ?').bind(r.buyer_uid).first(),
    env.DB.prepare('SELECT * FROM users WHERE uid = ?').bind(r.seller_uid).first(),
    env.DB.prepare('SELECT id, sender_uid, body, created_at FROM messages WHERE request_id = ? ORDER BY created_at LIMIT 500')
      .bind(id).all(),
  ]);
  const shared = ['accepted', 'posted', 'received'].includes(r.status);
  const side = (u) => ({ ...publicUser(u), phone: shared && u && u.uid !== user.uid ? u.phone || '' : undefined });
  return {
    request: {
      ...r,
      role: r.buyer_uid === user.uid ? 'buyer' : r.seller_uid === user.uid ? 'seller' : 'admin',
      copy: copy ? publicCopy(copy) : null,
      book,
      buyer: side(buyer),
      seller: side(seller),
      messages: msgs.results || [],
    },
  };
}

async function myRequests(ctx) {
  const res = await ctx.env.DB.prepare(
    'SELECT r.*, b.title_display AS title, ub.name AS buyer_name, us.name AS seller_name,' +
    ' (SELECT body FROM messages m WHERE m.request_id = r.id ORDER BY created_at DESC LIMIT 1) AS last_message' +
    ' FROM requests r LEFT JOIN books b ON b.id = r.book_id' +
    ' LEFT JOIN users ub ON ub.uid = r.buyer_uid LEFT JOIN users us ON us.uid = r.seller_uid' +
    ' WHERE r.buyer_uid = ? OR r.seller_uid = ? ORDER BY r.updated_at DESC LIMIT 200'
  ).bind(ctx.user.uid, ctx.user.uid).all();
  return {
    requests: (res.results || []).map((r) => ({ ...r, role: r.buyer_uid === ctx.user.uid ? 'buyer' : 'seller' })),
  };
}

async function addMessage(ctx, id, input) {
  const r = await loadRequest(ctx, id);
  if (ctx.user.uid !== r.buyer_uid && ctx.user.uid !== r.seller_uid) throw new HttpError(403, 'not your conversation');
  const text = String(input.body || '').trim();
  if (!text) throw new HttpError(400, 'message is empty');
  if (text.length > 2000) throw new HttpError(400, 'message is too long');
  const at = nowIso();
  const mid = newId();
  await write(ctx, 'message.add', 'request:' + id, null, null, [
    ctx.env.DB.prepare('INSERT INTO messages (id, request_id, sender_uid, body, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(mid, id, ctx.user.uid, text, at),
    ctx.env.DB.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').bind(at, id),
  ]);
  return { message: { id: mid, sender_uid: ctx.user.uid, body: text, created_at: at } };
}

/* ------------------------------------------------------------------ admin */

/**
 * Hide a community book, a copy, or a whole account and everything it
 * listed. Hiding, not deleting: the revisions trail keeps what was there,
 * and a wrong call can be put back by hand.
 */
async function adminHide(ctx, input) {
  if (!isAdmin(ctx.user)) throw new HttpError(403, 'admins only');
  const { env } = ctx;
  const kind = String(input.kind || '');
  const id = String(input.id || '');
  const at = nowIso();
  if (kind === 'copy') {
    await write(ctx, 'admin.hide', 'copy:' + id, null, null, [
      env.DB.prepare("UPDATE copies SET status = 'hidden', updated_at = ? WHERE id = ?").bind(at, id),
    ]);
  } else if (kind === 'book') {
    if (!id.startsWith(COMMUNITY + ':')) throw new HttpError(400, 'only community records can be hidden here');
    const row = await env.DB.prepare('SELECT rowid FROM books WHERE id = ?').bind(id).first();
    const statements = [
      env.DB.prepare("UPDATE community_docs SET status = 'hidden', updated_at = ? WHERE id = ?").bind(at, id),
      env.DB.prepare("UPDATE copies SET status = 'hidden', updated_at = ? WHERE book_id = ?").bind(at, id),
    ];
    if (row) {
      statements.push(
        env.DB.prepare('DELETE FROM books_fts WHERE rowid = ?').bind(row.rowid),
        env.DB.prepare('DELETE FROM books WHERE rowid = ?').bind(row.rowid),
        ...bumpCommunityCount(env, -1)
      );
    }
    await write(ctx, 'admin.hide', 'book:' + id, null, null, statements);
  } else if (kind === 'user') {
    await write(ctx, 'admin.suspend', 'user:' + id, null, null, [
      env.DB.prepare("UPDATE users SET status = 'suspended', updated_at = ? WHERE uid = ?").bind(at, id),
      env.DB.prepare("UPDATE copies SET status = 'hidden', updated_at = ? WHERE uid = ? AND status IN ('available', 'reserved')").bind(at, id),
    ]);
  } else {
    throw new HttpError(400, 'kind is copy, book or user');
  }
  return { ok: true };
}

/** The review list: the latest writes, newest first. */
async function adminRecent(ctx) {
  if (!isAdmin(ctx.user)) throw new HttpError(403, 'admins only');
  const res = await ctx.env.DB.prepare(
    "SELECT r.seq, r.uid, u.name, r.action, r.target, r.after, r.at FROM revisions r LEFT JOIN users u ON u.uid = r.uid" +
    " WHERE r.action IN ('book.add', 'copy.add', 'user.update') ORDER BY r.seq DESC LIMIT 200"
  ).all();
  return { recent: res.results || [] };
}
