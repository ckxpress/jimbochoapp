-- 神保町 search database, for Cloudflare D1.
--
-- Only what answering a query needs: the browse columns and the search index.
-- The `docs` blobs for the book page are loaded separately by sync.js, because
-- with them the database is past D1's 500 MB free-plan ceiling. See docs.sql.
--
-- The schema mirrors tools/build-sqlite.js so the same SQL answers both, and
-- so the client's mapSqlRow() needs no new shape.

DROP TABLE IF EXISTS facet_counts;
DROP TABLE IF EXISTS books_fts;
DROP TABLE IF EXISTS books;
-- Keyed by the rowids of `books`, which a fresh import renumbers, so keeping it
-- would attach details to the wrong books. The next sync reloads it.
DROP TABLE IF EXISTS docs;

CREATE TABLE books (
  rowid INTEGER PRIMARY KEY,
  id TEXT NOT NULL,
  dataset TEXT,
  title TEXT,
  parallel_title TEXT,
  title_display TEXT,
  zh_first INTEGER,
  subtitle TEXT,
  authors TEXT,
  publisher TEXT,
  year INTEGER,
  isbn TEXT,
  classification TEXT,
  language TEXT,
  series TEXT,
  ref TEXT,
  src INTEGER,
  price REAL,
  currency TEXT,
  forsale INTEGER,
  cover TEXT
);

-- Contentless, holding pre-computed overlapping bigrams — see site/tokenize.js.
-- Chinese has no spaces, so a word tokenizer indexes a whole title as one token
-- and 香港 matches nothing; trigram needs three characters and fails the very
-- common two-character query. Because the bigrams are computed before they are
-- stored, this needs no custom tokenizer and is portable to D1 unchanged.
--
-- contentless_delete=1 is what makes an incremental sync possible, and this is
-- the one place the D1 schema departs from build-sqlite.js. Without it a row
-- can only be removed by handing the index back the exact text it was indexed
-- with, and a wrong guess at that text is accepted in silence: it passes
-- integrity-check, leaves the old postings matching, and search goes on
-- returning rows whose text no longer contains the term. books.db in R2 is
-- never deleted from, so it does not need the option and does not carry it.
CREATE VIRTUAL TABLE books_fts USING fts5(
  search, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2"
);

-- Facet counts computed at build time, for the case that has no filter left
-- to narrow it: a facet is never narrowed by a filter on itself, so asking
-- "which publishers are there" on a publisher-filtered page means counting
-- the whole catalogue. Live, that is a 446,090-row GROUP BY — eight of them
-- per request, which exhausted D1's daily row allowance in a few dozen
-- requests. These rows answer it in an index seek instead.
--
-- scope '' is the whole catalogue; the rest are the per-scope counts the
-- static site already uses.
CREATE TABLE facet_counts (scope TEXT, facet TEXT, value TEXT, n INTEGER);
