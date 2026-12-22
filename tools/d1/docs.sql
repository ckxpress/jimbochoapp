-- The part of each record only the book page shows, deflated exactly as
-- build-sqlite.js wrote it. rowid is the book's rowid in D1's own `books`.
-- `hash` is of the uncompressed text, so sync.js can tell what changed without
-- reading the blobs back.
CREATE TABLE IF NOT EXISTS docs (rowid INTEGER PRIMARY KEY, hash TEXT NOT NULL, doc BLOB NOT NULL);
