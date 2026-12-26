-- Books that are one book in several formats, each with an ISBN of its own, by
-- the id of the record that represents each (site/book-url.js). `lead` is the
-- one shown, the paperback where there is one; it is here too, under itself.
-- Written by editions.js; read by workers/search/book.js.
CREATE TABLE IF NOT EXISTS editions (
  id TEXT PRIMARY KEY,
  lead TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_editions_lead ON editions (lead);
-- ISBNs that a record gives beside its own, and no record has as its own.
CREATE TABLE IF NOT EXISTS other_isbns (
  isbn TEXT NOT NULL,
  id TEXT NOT NULL,
  PRIMARY KEY (isbn, id)
) WITHOUT ROWID;
