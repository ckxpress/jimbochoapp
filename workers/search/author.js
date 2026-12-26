/**
 * Which author an address names, and the books that name them.
 *
 * `books.authors` is one line for all of a book's authors, so there is no
 * column to look an author up by. The search index finds the lines that might
 * name one and site/author-names.js reads who they do name. The `authors`
 * table, made by tools/d1/authors.js, only says which names are one author.
 */
import AuthorNames from '../../site/author-names.js';
import BookUrl from '../../site/book-url.js';
import ScopePath from '../../site/scope-path.js';
import Tokenize from '../../site/tokenize.js';
import { asBooks, COLUMNS } from './book.js';

const all = (env, sql, ...params) => env.DB.prepare(sql).bind(...params).all().then((r) => r.results || []);

const orNone = (err) => {
  if (/no such table/.test(String(err && err.message))) return [];
  throw err;
};

const PAGE = 60;
// The most spellings one name has is under ten.
const NAMES_MAX = 30;
// The most books one name has is about a thousand.
const LINES_MAX = 5000;

/** Rows of the books whose author line has every word of one of `names`. */
function linesWith(env, names, columns) {
  const words = names.map((name) => [...new Set(Tokenize.indexTokens(name))]).filter((w) => w.length);
  if (!words.length) return [];
  const match = words.map((w) => '(' + w.map((t) => '"' + t + '"').join(' AND ') + ')').join(' OR ');
  // The index has the title and publisher too. A word of the name has to be
  // in the author line itself.
  const longest = [...new Set(words.map((w) => w.reduce((a, b) => (b.length > a.length ? b : a))))];
  return all(env,
    'SELECT ' + columns + ' FROM books_fts f JOIN books b ON b.rowid = f.rowid' +
      ' WHERE f.books_fts MATCH ? AND (' + longest.map(() => 'instr(lower(b.authors), ?) > 0').join(' OR ') + ')' +
      ' LIMIT ' + LINES_MAX,
    match, ...longest);
}

/** { name, names }, the main name first, or null. */
export async function findAuthor(env, key) {
  const [hit] = await all(env, 'SELECT main FROM authors WHERE slug = ? LIMIT 1', key).catch(orNone);
  if (hit) {
    const names = await all(env, 'SELECT name FROM authors WHERE main = ? LIMIT ' + NAMES_MAX, hit.main);
    return { name: hit.main, names: [hit.main, ...names.map((r) => r.name).filter((n) => n !== hit.main)] };
  }
  // The table leaves out authors of few books whose address has the very words
  // of the name, for the index to find.
  if (ScopePath.isPlaceholder(key)) return null;
  const names = new Set();
  for (const row of await linesWith(env, [key], 'b.authors')) {
    for (const name of AuthorNames.names(row.authors)) if (ScopePath.scopeSlug(name) === key) names.add(name);
  }
  const [name] = [...names].sort();
  return name ? { name, names: [...names] } : null;
}

/**
 * Page `n` of an author's books, each once whichever formats it is in, as
 * { rows, total, page, pages, near }. `near` are the people they share most
 * books with.
 */
export async function authorBooks(env, { names }, n) {
  const wanted = new Set(names);
  const lines = (await linesWith(env, names, COLUMNS + ', b.title_display, b.zh_first'))
    .filter((row) => AuthorNames.names(row.authors).some((name) => wanted.has(name)));

  const books = await distinct(env, lines);
  const text = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  // As a search lists them: books with a cover first, then Chinese, by title.
  books.sort((a, b) => !a.cover - !b.cover || a.zh_first - b.zh_first || text(a.title_display, b.title_display) || text(a.id, b.id));

  const pages = Math.ceil(books.length / PAGE);
  const slice = Number.isInteger(n) && n > 0 ? books.slice((n - 1) * PAGE, n * PAGE) : [];
  const counts = new Map();
  for (const row of books) {
    for (const name of AuthorNames.names(row.authors)) {
      if (!wanted.has(name) && !ScopePath.isPlaceholder(name)) counts.set(name, (counts.get(name) || 0) + 1);
    }
  }
  return {
    rows: await asBooks(env, slice.map(({ title_display, zh_first, ...row }) => row)),
    total: books.length,
    page: n,
    pages,
    near: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([name]) => name),
  };
}

/** One row for each book: records that share an ISBN, or are its formats, are one. */
async function distinct(env, rows) {
  const byIsbn = new Map();
  const units = [];
  for (const row of rows) {
    const isbn = BookUrl.isbnOf(row);
    if (!isbn) units.push(row);
    else if (byIsbn.has(isbn)) byIsbn.get(isbn).push(row);
    else byIsbn.set(isbn, [row]);
  }
  for (const same of byIsbn.values()) units.push(...BookUrl.books(same).map((book) => BookUrl.combine(book)));

  const leads = new Map();
  for (let i = 0; i < units.length; i += 90) {
    const ids = units.slice(i, i + 90).map((r) => r.id);
    const found = await all(env, 'SELECT id, lead FROM editions WHERE id IN (' + ids.map(() => '?').join(',') + ')', ...ids).catch(orNone);
    for (const r of found) leads.set(r.id, r.lead);
  }
  const out = new Map();
  for (const row of units) {
    const book = leads.get(row.id) || row.id;
    if (!out.has(book) || row.id === book) out.set(book, row);
  }
  return [...out.values()];
}

/** Every author with at least `min` books, as [name, total]. */
export async function listAuthors(env, min) {
  const rows = await all(env, 'SELECT name, total FROM authors WHERE name = main AND total >= ? ORDER BY name', min);
  return rows.map((r) => [r.name, r.total]);
}
