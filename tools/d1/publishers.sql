-- Every publisher name in `books`, and the publisher it is a spelling of.
-- Written by publishers.js; read by workers/search/publisher.js.
CREATE TABLE IF NOT EXISTS publishers (
  name TEXT PRIMARY KEY,     -- as in books.publisher
  slug TEXT NOT NULL,        -- its address: /publisher/<slug>/ (site/scope-path.js)
  main TEXT NOT NULL,        -- the name the publisher's page is under
  total INTEGER NOT NULL     -- books under all the names that share `main`
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_publishers_slug ON publishers (slug);
CREATE INDEX IF NOT EXISTS idx_publishers_main ON publishers (main);
-- The publishers of about the same size, which each page links to.
CREATE INDEX IF NOT EXISTS idx_publishers_total ON publishers (total, name) WHERE name = main;
