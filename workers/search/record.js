/**
 * A book someone adds by hand, turned into the same three things an import
 * produces: the `books` row, the search text, and the full record.
 *
 * The normalisation is the importers' own (tools/lib/normalize.js, which in
 * turn shares site/derive.js and site/entities.js), and the search text is
 * site/tokenize.js — the same rule CONTRIBUTING.md states for the browser and
 * the build: one implementation, every consumer. A community record that
 * tokenised differently from a registry one would be a record search cannot
 * find.
 */
import N from '../../tools/lib/normalize.js';
import tokenize from '../../site/tokenize.js';

export const COMMUNITY = 'community';

/* Registry rows are numbered from 1 by build-sqlite.js and tools/d1/sync.js
 * allocates new ones above the highest it sees. Community rows start far
 * above anything an import will reach, and sync.js leaves this range alone,
 * so an import planned while someone is adding a book cannot hand out the
 * same rowid and overwrite it with INSERT OR REPLACE. */
export const COMMUNITY_ROWID_BASE = 1000000000000;

const CJK = /[㐀-䶿一-鿿豈-﫿぀-ヿ가-힯]/;

const LIMITS = {
  title: 300, subtitle: 300, parallelTitle: 300, author: 120, authors: 10,
  publisher: 200, series: 200, classification: 100, notes: 2000, language: 8,
};

const LANGS = new Set(['zh', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'pt', 'it', 'ru', 'vi', 'th', 'id', 'ms', 'und']);

export class InputError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

function text(v, max) {
  const s = N.clean(v);
  if (s.length > max) throw new InputError('too long: ' + s.slice(0, 20) + '…');
  return s;
}

/**
 * Validates what a reader typed and returns the record in importer shape,
 * without id (the caller mints it). Throws InputError on anything it cannot
 * accept.
 */
export function buildCommunityRecord(input) {
  input = input || {};
  const title = text(input.title, LIMITS.title);
  if (!title) throw new InputError('a title is required');

  const rawAuthors = Array.isArray(input.authors)
    ? input.authors
    : String(input.authors || '').split(/[,，、;；\n]/);
  const authors = rawAuthors
    .map((a) => text(a, LIMITS.author))
    .filter(Boolean)
    .slice(0, LIMITS.authors)
    .map((name) => {
      const display = N.displayName(name);
      return display === name ? { name } : { name, display };
    });

  let isbns = [];
  if (input.isbn) {
    isbns = N.parseIsbns(String(input.isbn));
    if (!isbns.length) throw new InputError('that ISBN is not 10 or 13 digits');
    for (const i of isbns) {
      if (!validIsbn13(i.isbn13)) throw new InputError('that ISBN has a wrong check digit');
    }
  }

  let year = null;
  if (input.year !== undefined && input.year !== null && input.year !== '') {
    year = parseInt(input.year, 10);
    const max = new Date().getUTCFullYear() + 2;
    if (!Number.isFinite(year) || year < 1400 || year > max) throw new InputError('year should be between 1400 and ' + max);
  }

  const language = String(input.language || '').trim().toLowerCase().slice(0, LIMITS.language) ||
    (CJK.test(title) ? 'zh' : 'und');
  if (!LANGS.has(language)) throw new InputError('unknown language code');

  const seriesTitle = text(input.series, LIMITS.series);

  const rec = {
    id: '',
    dataset: COMMUNITY,
    title,
    subtitle: text(input.subtitle, LIMITS.subtitle),
    parallelTitle: text(input.parallelTitle, LIMITS.parallelTitle),
    authors,
    publisher: text(input.publisher, LIMITS.publisher),
    year,
    series: seriesTitle ? { title: seriesTitle } : null,
    classification: text(input.classification, LIMITS.classification),
    notes: text(input.notes, LIMITS.notes),
    isbn: isbns.length ? isbns[0].isbn13 || isbns[0].isbn10 : '',
    isbns,
    language,
  };
  // The Open Library edition its details came from, when they did (lookup.js).
  if (/^OL\d+M$/.test(input.openlibrary || '')) rec.openlibrary = input.openlibrary;
  // The generated one says a book was published in Hong Kong; these were not.
  rec.description = rec.openlibrary ? null : N.buildDescription(rec);
  rec.copyright = N.buildCopyright(rec);
  return rec;
}

function validIsbn13(d) {
  if (!/^\d{13}$/.test(d || '')) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(d[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10 === Number(d[12]);
}

function displayTitleOf(rec) {
  if (!CJK.test(rec.title || '') && CJK.test(rec.parallelTitle || '')) return rec.parallelTitle;
  return rec.title || '';
}

/** The `books` row, column for column as tools/build-sqlite.js insertBook() writes it. */
export function bookRow(rec) {
  const authors = (rec.authors || []).map((a) => a.display || a.name).join(', ');
  const display = displayTitleOf(rec);
  return {
    id: rec.id,
    dataset: COMMUNITY,
    title: rec.title || '',
    parallel_title: rec.parallelTitle || '',
    title_display: display,
    zh_first: CJK.test(display) ? 0 : 1,
    subtitle: rec.subtitle || '',
    authors,
    publisher: rec.publisher || '',
    year: rec.year || null,
    isbn: rec.isbn || '',
    classification: rec.classification || '',
    language: rec.language || '',
    series: rec.series ? rec.series.title : '',
    ref: rec.ref || '',
    src: 0,
    price: null,
    currency: '',
    forsale: null,
    cover: '',
  };
}

/** The FTS text, built from the fields and in the order insertBook() uses. */
export function searchText(row) {
  return tokenize.indexTokens(
    [row.title, row.subtitle, row.parallel_title, row.authors, row.publisher,
      row.series, row.classification, row.isbn, row.ref, row.year]
      .filter(Boolean)
      .join(' ')
  ).join(' ');
}

export const BOOK_COLUMNS = [
  'id', 'dataset', 'title', 'parallel_title', 'title_display', 'zh_first',
  'subtitle', 'authors', 'publisher', 'year', 'isbn', 'classification',
  'language', 'series', 'ref', 'src', 'price', 'currency', 'forsale', 'cover',
];

export { N as normalize };
