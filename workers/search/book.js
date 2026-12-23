/**
 * Which book an address names, and which address a book has. The rules are
 * site/book-url.js; this is the part that needs the database.
 */
import BookUrl from '../../site/book-url.js';
import Outside from '../../tools/d1/outside.js';
import { normalize as N } from './record.js';

export const COLUMNS =
  'b.id, b.dataset, b.title, b.parallel_title, b.subtitle, b.authors, b.publisher,' +
  ' b.year, b.isbn, b.classification, b.language, b.series, b.ref, b.src,' +
  ' b.price, b.currency, b.forsale, b.cover';

// Only what telling books apart needs.
const NAMING = 'b.id, b.dataset, b.title, b.parallel_title, b.subtitle, b.isbn';

// The most records one ISBN has is 166 (Halsbury's Laws of Hong Kong).
const SHARED_MAX = 400;

const all = (env, sql, params) => env.DB.prepare(sql).bind(...params).all().then((r) => r.results || []);

/** `make(holes)` run over `values` in batches under D1's 100-binding limit. */
async function inChunks(env, values, make) {
  const jobs = [];
  for (let i = 0; i < values.length; i += 90) {
    const chunk = values.slice(i, i + 90);
    jobs.push(all(env, make(chunk.map(() => '?').join(',')), chunk));
  }
  return (await Promise.all(jobs)).flat();
}

function missingTable(err) {
  return /no such table/.test(String(err && err.message));
}

/** id -> permanent number. Empty before tools/d1/book-numbers.sql has run. */
async function numbersOf(env, ids) {
  try {
    const rows = await inChunks(env, ids, (holes) => 'SELECT id, n FROM book_numbers WHERE id IN (' + holes + ')');
    return new Map(rows.map((r) => [r.id, r.n]));
  } catch (err) {
    if (missingTable(err)) return new Map();
    throw err;
  }
}

const NUMBERS_PAGE = 10000;

/**
 * The numbers handed out after `after`, as [n, id], for the build to list
 * these books in the sitemap. `next` is the `after` of the next page, or null.
 */
export async function listNumbers(env, after) {
  const rows = await all(env, 'SELECT n, id FROM book_numbers WHERE n > ? ORDER BY n LIMIT ' + NUMBERS_PAGE, [after]);
  return {
    numbers: rows.map((r) => [r.n, r.id]),
    next: rows.length === NUMBERS_PAGE ? rows[rows.length - 1].n : null,
  };
}

const numbered = (id, numbers) => (numbers.has(id) ? BookUrl.numberKey(numbers.get(id)) : BookUrl.encodeId(id));

/** isbn -> every record that carries it. */
async function sharing(env, isbns) {
  const rows = await inChunks(env, [...new Set(isbns)], (holes) =>
    'SELECT ' + NAMING + ' FROM books b WHERE b.isbn IN (' + holes + ')');
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.isbn)) out.set(r.isbn, []);
    out.get(r.isbn).push(r);
  }
  return out;
}

/** Adds `path` to each row: its key, which BookUrl.at() makes an address. */
export async function withPaths(env, rows) {
  const shared = await sharing(env, rows.map(BookUrl.isbnOf).filter(Boolean));
  const own = new Map(); // id -> the record that represents its book
  for (const row of rows) {
    const same = BookUrl.isbnOf(row) && BookUrl.sameBook(shared.get(row.isbn) || [row], row.id);
    if (!same) own.set(row.id, row.id);
    else if (!same.first) own.set(row.id, same.records[0].id);
  }
  const numbers = own.size ? await numbersOf(env, [...new Set(own.values())]) : new Map();
  return rows.map((row) => ({
    ...row,
    path: own.has(row.id) ? numbered(own.get(row.id), numbers) : row.isbn,
  }));
}

/** id -> the ids of every record of the same book, itself included. */
export async function sameBookIds(env, ids) {
  const rows = await inChunks(env, [...new Set(ids)], (holes) =>
    'SELECT ' + NAMING + ' FROM books b WHERE b.id IN (' + holes + ')');
  const shared = await sharing(env, rows.map(BookUrl.isbnOf).filter(Boolean));
  const out = new Map(ids.map((id) => [id, [id]]));
  for (const row of rows) {
    const same = BookUrl.isbnOf(row) && BookUrl.sameBook(shared.get(row.isbn), row.id);
    if (same) out.set(row.id, same.records.map((r) => r.id));
  }
  return out;
}

/**
 * Everything a book page shows, for whatever key was asked: an ISBN,
 * a number, or a record's id.
 *
 *   row      the book, one record filled in from the others of the same book
 *   doc      its deflated details as hex, or `full` for one a reader added
 *   path     its own key; differs from the key when the page has moved
 *   same     the records combined into it, itself first
 *   siblings other books carrying the same ISBN, each with its path
 *
 * Null when there is no such book.
 */
export async function findBook(env, key) {
  const want = BookUrl.parse(key);
  let id = want.id;
  let rows;
  if (want.number) {
    const hit = await all(env, 'SELECT id FROM book_numbers WHERE n = ?', [want.number])
      .catch((err) => { if (missingTable(err)) return []; throw err; });
    if (!hit.length) return null;
    id = hit[0].id;
  }
  if (want.isbn) {
    rows = await all(env, 'SELECT ' + COLUMNS + ' FROM books b WHERE b.isbn = ? LIMIT ' + SHARED_MAX, [want.isbn]);
    if (!rows.length) return null;
  } else {
    rows = await all(env, 'SELECT ' + COLUMNS + ' FROM books b WHERE b.id = ?', [id]);
    if (!rows.length) return null;
    const isbn = BookUrl.isbnOf(rows[0]);
    if (isbn) rows = await all(env, 'SELECT ' + COLUMNS + ' FROM books b WHERE b.isbn = ? LIMIT ' + SHARED_MAX, [isbn]);
  }

  const books = BookUrl.isbnOf(rows[0]) ? BookUrl.books(rows) : [rows];
  const at = want.isbn ? 0 : Math.max(0, books.findIndex((b) => b.some((r) => r.id === id)));
  const mine = books[at];
  // One address per book: the other volumes of a set, each once.
  const others = books.filter((b, i) => i !== at).map((b) => b[0]);
  const numbers = await numbersOf(env, books.map((b) => b[0].id));
  const pathOf = (i) => (i === 0 && BookUrl.isbnOf(rows[0])) || numbered(books[i][0].id, numbers);

  return {
    row: BookUrl.combine(mine),
    ...(await details(env, mine[0])),
    path: pathOf(at),
    same: mine,
    siblings: others.map((r) => ({ ...r, path: pathOf(books.findIndex((b) => b[0] === r)) })),
  };
}

async function details(env, row) {
  const id = row.id;
  if (row.dataset === Outside.DATASET) return { doc: null, full: outsideRecord(row) };
  if (id.startsWith('community:')) {
    const d = await all(env, "SELECT doc FROM community_docs WHERE id = ? AND status = 'live'", [id]);
    return { doc: null, full: d.length ? JSON.parse(d[0].doc) : null };
  }
  try {
    const d = await all(env, 'SELECT hex(d.doc) AS doc FROM books b JOIN docs d ON d.rowid = b.rowid WHERE b.id = ?', [id]);
    return { doc: d.length ? d[0].doc : null };
  } catch (err) {
    if (missingTable(err)) return { doc: null };
    throw err;
  }
}

/** An Open Library title is only its row: there is no more to keep of it. */
function outsideRecord(row) {
  const rec = {
    id: row.id,
    dataset: row.dataset,
    title: row.title,
    subtitle: row.subtitle || '',
    parallelTitle: '',
    authors: (row.authors || '').split(', ').filter(Boolean).map((name) => ({ name })),
    publisher: row.publisher || '',
    year: row.year,
    series: null,
    classification: '',
    notes: '',
    isbn: row.isbn,
    isbns: N.parseIsbns(row.isbn),
    language: row.language,
    openlibrary: row.id.slice(Outside.DATASET.length + 1),
  };
  // No description: the generated one would say it was published in Hong Kong.
  rec.copyright = N.buildCopyright(rec);
  return rec;
}
