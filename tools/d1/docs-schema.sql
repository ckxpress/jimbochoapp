-- 神保町 full-record `docs` database, for Cloudflare D1 (binding: DOCS_DB).
--
-- Holds the deflated positional-array records that the book page and `/book`
-- OG preview route read (~124 MB for ~449k books), kept in its own D1 database
-- so both `jimbocho-search` (~342 MB) and `jimbocho-docs` (~140 MB) stay well
-- under D1's 500 MB free-tier ceiling with room to grow toward 1M books.
--
-- Keyed by stable `id` (not positional `rowid`, which shifts across rebuilds).
-- `hash` is the truncated SHA-1 of the raw deflated bytes so `sync-docs.js`
-- can diff 449k rows by reading `id, hash` (~50 B/row) instead of streaming
-- 124 MB of blobs back out of D1.

DROP TABLE IF EXISTS docs;

CREATE TABLE docs (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  doc BLOB NOT NULL
);
