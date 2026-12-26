/**
 * Which book an address names, and which address a book has. The rules are
 * site/book-url.js; this is the part that needs the database.
 */
import BookUrl from '../../site/book-url.js';
import Outside from '../../tools/d1/outside.js';
import BookFormat from '../../tools/lib/format.js';
import Card from '../../tools/lib/card.js';
import docCodec from '../../tools/lib/doc-codec.js';
import { normalize as N } from './record.js';

export const COLUMNS =
  'b.id, b.dataset, b.title, b.parallel_title, b.subtitle, b.authors, b.publisher,' +
  ' b.year, b.isbn, b.classification, b.language, b.series, b.ref, b.src,' +
  ' b.price, b.currency, b.forsale, b.cover';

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
    'SELECT ' + COLUMNS + ' FROM books b WHERE b.isbn IN (' + holes + ')');
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.isbn)) out.set(r.isbn, []);
    out.get(r.isbn).push(r);
  }
  return out;
}

/** The details as sync.js stores them, deflated and read as hex. */
async function inflate(hex) {
  const bytes = Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return docCodec.decodeDoc(JSON.parse(await new Response(stream).text()));
}

/**
 * id -> the book each of `rows` belongs to, as its formats: the leading one
 * first, each a list of the records that share its ISBN, representative first.
 * Which ISBNs are one book is in `editions` (tools/lib/editions.js).
 */
async function booksOfRows(env, rows) {
  const shared = await sharing(env, rows.map(BookUrl.isbnOf).filter(Boolean));
  const unitOf = (row) => {
    const same = BookUrl.isbnOf(row) && BookUrl.sameBook(shared.get(row.isbn) || [row], row.id);
    return same ? same.records : [row];
  };
  const units = new Map(rows.map((row) => [row.id, unitOf(row)]));

  let members = [];
  try {
    members = await inChunks(env, [...new Set([...units.values()].map((u) => u[0].id))], (holes) =>
      'SELECT DISTINCT m.lead, ' + COLUMNS + ' FROM editions e JOIN editions m ON m.lead = e.lead' +
      ' JOIN books b ON b.id = m.id WHERE e.id IN (' + holes + ')');
  } catch (err) {
    if (!missingTable(err)) throw err;
  }
  const more = [...new Set(members.map(BookUrl.isbnOf))].filter((isbn) => isbn && !shared.has(isbn));
  for (const [isbn, found] of await sharing(env, more)) shared.set(isbn, found);

  const byLead = new Map();
  const leadOf = new Map();
  for (const { lead, ...row } of members) {
    if (leadOf.has(row.id)) continue;
    leadOf.set(row.id, lead);
    if (!byLead.has(lead)) byLead.set(lead, []);
    byLead.get(lead)[row.id === lead ? 'unshift' : 'push'](unitOf(row));
  }
  return new Map([...units].map(([id, unit]) => {
    const book = byLead.get(leadOf.get(unit[0].id));
    // Not if the table is older than the books, and its lead is gone.
    const whole = book && book[0][0].id === leadOf.get(unit[0].id);
    return [id, whole ? book : [unit]];
  }));
}

/** id -> the details of each of `rows` that has some. */
async function docsOf(env, rows) {
  // Neither of these has a row in docs.
  const ids = [...new Set(rows.map((r) => r.id))].filter((id) => !/^(community|open-library):/.test(id));
  let docs = [];
  try {
    docs = await inChunks(env, ids, (holes) =>
      'SELECT b.id, hex(d.doc) AS doc FROM books b JOIN docs d ON d.rowid = b.rowid WHERE b.id IN (' + holes + ')');
  } catch (err) {
    if (!missingTable(err)) throw err;
  }
  return new Map(await Promise.all(docs.filter((d) => d.doc).map(async (d) => [d.id, await inflate(d.doc).catch(() => null)])));
}

/** id -> { card, path } of the book each of `rows` belongs to. */
async function cardsOf(env, rows) {
  const books = await booksOfRows(env, rows);
  const distinct = [...new Map([...books.values()].map((units) => [units[0][0].id, units])).values()];
  const [docs, paths] = await Promise.all([docsOf(env, distinct.flat(2)), pathsOf(env, distinct.map((u) => u[0]))]);
  const cards = new Map(distinct.map((units) => {
    const id = units[0][0].id;
    return [id, { ...Card.cardOf(units, (r) => docs.get(r.id)), path: paths.get(id) }];
  }));
  return { books, docs, cards: new Map(rows.map((row) => [row.id, cards.get(books.get(row.id)[0][0].id)])) };
}

/** The key of each book, by the id of the record that represents it. */
async function pathsOf(env, units) {
  const isFirst = (unit) => BookUrl.isbnOf(unit[0]);
  const shared = await sharing(env, units.map(isFirst).filter(Boolean));
  const own = units.map((u) => u[0]).filter((row) => {
    const same = BookUrl.isbnOf(row) && BookUrl.sameBook(shared.get(row.isbn) || [row], row.id);
    return !same || !same.first;
  });
  const numbers = own.length ? await numbersOf(env, own.map((r) => r.id)) : new Map();
  const apart = new Set(own.map((r) => r.id));
  return new Map(units.map(([row]) => [row.id, apart.has(row.id) ? numbered(row.id, numbers) : row.isbn]));
}

/**
 * Each row as it is, with its own `format` and the `path` of its book's page:
 * its key, which BookUrl.at() makes an address. For what names a particular
 * record, such as a shelf or a barcode that was scanned.
 */
export async function withPaths(env, rows) {
  const { books, docs, cards } = await cardsOf(env, rows);
  return rows.map((row) => {
    const unit = books.get(row.id).find((u) => u.some((r) => r.id === row.id));
    const of = (r) => BookFormat.of(r, docs.get(r.id));
    return { ...row, format: BookFormat.settle(of(row), unit.map(of)) || BookFormat.ASSUMED, path: cards.get(row.id).path };
  });
}

/** One row for each book among `rows`, whichever of its formats they are. */
export async function asBooks(env, rows) {
  const { cards } = await cardsOf(env, rows);
  const out = new Map();
  for (const row of rows) {
    const { isbns, ...card } = cards.get(row.id);
    const had = out.get(card.id);
    if (!had) out.set(card.id, row.holders ? { ...card, holders: row.holders } : card);
    else if (row.holders) had.holders = (had.holders || 0) + row.holders;
  }
  return [...out.values()];
}

/** id -> the ids of every record of the same book, itself included. */
export async function sameBookIds(env, ids) {
  const rows = await inChunks(env, [...new Set(ids)], (holes) =>
    'SELECT ' + COLUMNS + ' FROM books b WHERE b.id IN (' + holes + ')');
  const books = await booksOfRows(env, rows);
  return new Map(ids.map((id) => [id, books.has(id) ? books.get(id).flat().map((r) => r.id) : [id]]));
}

/**
 * The ISBNs to search for when someone searches for one. A record may name
 * more ISBNs than the one it is indexed by, and people type hyphens and the
 * older ten digits. Null when the search is not for an ISBN.
 */
export async function isbnSearch(env, match) {
  const typed = match.replace(/ AND |["*]/g, '');
  if (!/^(97[89]\d{10}|\d{9}[\dx])$/i.test(typed)) return null;
  const { isbn } = BookUrl.parse(typed);
  if (!isbn) return null;
  const more = await recordsNaming(env, isbn);
  return [isbn, ...new Set(more.map((r) => r.isbn).filter(Boolean))].map((s) => '"' + s + '"').join(' OR ');
}

/** Records that give this ISBN only among their details. */
async function recordsNaming(env, isbn) {
  try {
    return await all(env, 'SELECT b.id, b.isbn FROM other_isbns o JOIN books b ON b.id = o.id WHERE o.isbn = ? LIMIT 40', [isbn]);
  } catch (err) {
    if (missingTable(err)) return [];
    throw err;
  }
}

/**
 * Everything a book page shows, for whatever key was asked: an ISBN,
 * a number, or a record's id.
 *
 *   row      the book: tools/lib/card.js, led by the paperback
 *   doc      its deflated details as hex, or `full` for one a reader added
 *   path     its own key; differs from the key when the page has moved, or
 *            the key names another of its formats
 *   same     the records combined into it, itself first
 *   siblings other books carrying the same ISBN, each with its path
 *
 * Null when there is no such book.
 */
export async function findBook(env, key) {
  const want = BookUrl.parse(key);
  let id = want.id;
  let row = null;
  if (want.number) {
    const hit = await all(env, 'SELECT id FROM book_numbers WHERE n = ?', [want.number])
      .catch((err) => { if (missingTable(err)) return []; throw err; });
    if (!hit.length) return null;
    id = hit[0].id;
  }
  if (want.isbn) {
    const rows = await all(env, 'SELECT ' + COLUMNS + ' FROM books b WHERE b.isbn = ? LIMIT ' + SHARED_MAX, [want.isbn]);
    if (rows.length) row = BookUrl.books(rows)[0][0];
    else id = ((await recordsNaming(env, want.isbn))[0] || {}).id;
  }
  if (!row && id) row = (await all(env, 'SELECT ' + COLUMNS + ' FROM books b WHERE b.id = ?', [id]))[0];
  if (!row) return null;

  const { books, cards } = await cardsOf(env, [row]);
  const units = books.get(row.id);
  const { path, ids, ...card } = cards.get(row.id);
  const lead = units[0][0];

  // One address per book: the other volumes of a set, each once.
  const shared = BookUrl.isbnOf(lead) ? (await sharing(env, [lead.isbn])).get(lead.isbn) : [lead];
  const others = BookUrl.isbnOf(lead) ? BookUrl.books(shared).filter((b) => b[0].id !== lead.id) : [];
  const paths = await pathsOf(env, others);
  return {
    row: card,
    ...(await details(env, lead)),
    path,
    same: units.flat(),
    siblings: others.map(([r]) => ({ ...r, path: paths.get(r.id) })),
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
