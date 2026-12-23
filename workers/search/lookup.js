/**
 * English books the catalogue lacks, found at Open Library:
 *
 *   GET /api/lookup?isbn=9780143127741
 *   GET /api/lookup?title=…&author=…&publisher=…
 *
 * The most read ones are loaded in advance (tools/open-library); millions more
 * are in print. The site asks here when a member has one of those, and
 * once they have checked the details it is added like any other new book
 * (POST /api/books). Nothing enters the catalogue from here by itself.
 *
 * Only for members, and only so many a day. Answers are kept for a month,
 * a book not found included, so that Open Library is asked once.
 */
import Ean13 from '../../site/ean13.js';

/* Questions a member may put to Open Library in a day (UTC): a few full
 * shelves. Admins are exempt, and an answer already kept is free. */
export const DAILY_LOOKUPS = 200;

const BASE = 'https://openlibrary.org';
const KEEP_DAYS = 30;
const TIMEOUT = 8000;
const MAX_EDITIONS = 8;

export class LookupError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function lookup({ env, user, url }, ask = fetch) {
  if (user.status !== 'active') throw new LookupError(403, 'this account is suspended');
  const q = (name) => clean(url.searchParams.get(name)).slice(0, 200);
  const isbn = Ean13.isbnFrom(q('isbn'));
  const title = q('title');
  if (!isbn && (q('isbn') || !title)) throw new LookupError(400, 'an ISBN or a title is required');
  if (isbn && !Ean13.isEnglish(isbn)) return { books: [] };

  const author = q('author');
  const publisher = q('publisher');
  const key = isbn ? 'isbn:' + isbn : 'title:' + [title, author, publisher].map(fold).join('|');
  const since = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString();
  const kept = await env.DB.prepare('SELECT answer FROM outside_books WHERE key = ? AND at > ?').bind(key, since).first('answer');
  if (kept) return { books: JSON.parse(kept) };

  await spend(env, user);
  const get = (path) => fetchJson(env, ask, path);
  let books;
  try {
    books = isbn ? await byIsbn(get, isbn) : await byTitle(get, title, author, publisher);
  } catch (err) {
    console.error('lookup', key, String((err && err.message) || err));
    throw new LookupError(502, 'Open Library did not answer');
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM outside_books WHERE at <= ?').bind(since),
    env.DB.prepare('INSERT OR REPLACE INTO outside_books (key, answer, at) VALUES (?, ?, ?)')
      .bind(key, JSON.stringify(books), new Date().toISOString()),
  ]);
  return { books };
}

async function spend(env, user) {
  if (user.role === 'admin') return;
  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare('DELETE FROM outside_lookups WHERE day < ?').bind(day).run();
  const n = await env.DB.prepare(
    'INSERT INTO outside_lookups (uid, day, n) VALUES (?, ?, 1) ON CONFLICT (uid, day) DO UPDATE SET n = n + 1 RETURNING n'
  ).bind(user.uid, day).first('n');
  if (n > DAILY_LOOKUPS) throw new LookupError(429, 'no lookups left today');
}

/* Open Library asks callers to say who they are and how to reach them, and
 * allows three requests a second instead of one to those who do. The address
 * is a secret, OPENLIBRARY_CONTACT, because this repository is public. */
async function fetchJson(env, ask, path) {
  const contact = env.OPENLIBRARY_CONTACT;
  const options = {
    headers: { accept: 'application/json', 'user-agent': 'JustBooks/1.0 (' + ['https://justbooks.store', contact].filter(Boolean).join('; ') + ')' },
  };
  for (let tries = 1; ; tries++) {
    try {
      const res = await ask(BASE + path, { ...options, signal: AbortSignal.timeout(TIMEOUT) });
      if (res.ok) return await res.json();
      throw new Error('HTTP ' + res.status);
    } catch (err) {
      // It drops a connection now and then; being told to slow down is final.
      if (tries === 2 || /HTTP 4/.test(err.message)) throw err;
    }
  }
}

async function byIsbn(get, isbn) {
  const found = (await get('/api/books?format=json&jscmd=data&bibkeys=ISBN:' + isbn))['ISBN:' + isbn];
  const book = found && tidy({
    key: found.key,
    title: found.title,
    subtitle: found.subtitle,
    authors: names(found.authors),
    publisher: names(found.publishers)[0],
    date: found.publish_date,
    isbn,
  });
  return book ? [book] : [];
}

/**
 * The printed English editions of the book that best fits a title: with that
 * very title first, then by the publisher on the cover, then the newest.
 */
async function byTitle(get, title, author, publisher) {
  const search = new URLSearchParams({ title, language: 'eng', limit: '5', fields: 'key,title,author_name' });
  if (author) search.set('author', author);
  const works = ((await get('/search.json?' + search)).docs || []);
  const work = works.find((w) => fold(w.title) === fold(title)) || works.find((w) => alike(w.title, title));
  if (!work || !/^\/works\/OL\d+W$/.test(work.key)) return [];

  const editions = (await get(work.key + '/editions.json?limit=100')).entries || [];
  const seen = new Set();
  const wanted = fold(publisher);
  // Its graphic edition or a volume of it comes after the book itself.
  const sameTitle = (b) => (fold(b.title) === fold(title) ? 1 : 0);
  return editions
    .filter((e) => isPrintedEnglish(e) && alike(e.title, title))
    .map((e) => tidy({
      key: e.key,
      title: e.title,
      subtitle: e.subtitle,
      authors: work.author_name,
      publisher: (e.publishers || [])[0],
      date: e.publish_date,
      isbn: isbnsOf(e).find(Boolean),
    }))
    .filter((b) => b && Ean13.isEnglish(b.isbn) && !seen.has(b.isbn) && seen.add(b.isbn))
    .sort((a, b) => sameTitle(b) - sameTitle(a) || sameName(b.publisher, wanted) - sameName(a.publisher, wanted) || (b.year || 0) - (a.year || 0))
    .slice(0, MAX_EDITIONS);
}

/** An Open Library edition on paper, and in English as far as it says. */
export function isPrintedEnglish(e) {
  return !/audio|cd|cassette|kindle|e-?book|electronic/i.test(e.physical_format || '') &&
    (!e.languages || !e.languages.length || e.languages.some((l) => l.key === '/languages/eng'));
}

export const isbnsOf = (e) => [].concat(e.isbn_13 || [], e.isbn_10 || []).map(Ean13.isbnFrom);

/** In the words of the new-book form, or null for a record with no real title. */
export function tidy({ key, title, subtitle, authors, publisher, date, isbn }) {
  title = clean(title).slice(0, 300);
  if (!title || /^untitled\b/i.test(title)) return null;
  const said = Number((/\b(1[4-9]\d\d|20\d\d)\b/.exec(date || '') || [])[1]) || null;
  // A date years ahead is a slip, and the form would refuse it.
  const year = said && said <= new Date().getUTCFullYear() + 2 ? said : null;
  return {
    title,
    subtitle: clean(subtitle).slice(0, 300),
    // The form separates authors with commas, so "King, Jr." must not hold one.
    authors: [...new Set((authors || []).map((a) => clean(a).replace(/\s*,\s*/g, ' ').slice(0, 120)))].filter(Boolean).slice(0, 5).join(', '),
    publisher: clean(publisher).slice(0, 200),
    year,
    isbn: isbn || '',
    language: /[㐀-鿿]/.test(title) ? 'zh' : 'en',
    openlibrary: String(key || '').replace('/books/', ''),
  };
}

function names(list) {
  return (list || []).map((x) => x && x.name).filter(Boolean);
}

function clean(s) {
  return String(s === null || s === undefined ? '' : s).replace(/\s+/g, ' ').trim();
}

/** Letters and digits only, without a leading article. */
function fold(s) {
  return clean(s).toLowerCase().normalize('NFKD').replace(/^(the|an?)\s+/, '').replace(/[^\p{L}\p{N}]/gu, '');
}

/** One title begins the other: a cover or a record may leave a subtitle off. */
function alike(a, b) {
  a = fold(a);
  b = fold(b);
  return !!a && !!b && (a.startsWith(b) || b.startsWith(a));
}

function sameName(name, wanted) {
  name = fold(name);
  return !!wanted && !!name && (name.includes(wanted) || wanted.includes(name)) ? 1 : 0;
}
