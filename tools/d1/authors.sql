-- The author names that have several spellings or several books, or an address
-- that does not have the words of the name, and the name each one's page is
-- under. Any other name is found through the search index.
-- Written by authors.js; read by workers/search/author.js.
CREATE TABLE IF NOT EXISTS authors (
  name TEXT PRIMARY KEY,     -- as site/author-names.js reads it from books.authors
  slug TEXT NOT NULL,        -- its address: /author/<slug>/ (site/scope-path.js)
  main TEXT NOT NULL,        -- the name the author's page is under
  total INTEGER NOT NULL     -- books under all the names that share `main`
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_authors_slug ON authors (slug);
CREATE INDEX IF NOT EXISTS idx_authors_main ON authors (main);
