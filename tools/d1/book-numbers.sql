-- Gives every record that an ISBN cannot name its permanent number, for the
-- address /isbn/na<n> (site/book-url.js): no ISBN, or one that other records
-- share and that may turn out to be a set's.
--
-- Run after every deploy and every sync; only records without a number get
-- one. The table (marketplace.sql) is never dropped and a number is never
-- reused, so an address keeps its meaning through any re-import.
INSERT OR IGNORE INTO book_numbers (id)
SELECT id FROM books
WHERE (
    isbn IS NULL OR LENGTH(isbn) <> 13
    OR isbn IN (SELECT isbn FROM books WHERE isbn <> '' GROUP BY isbn HAVING COUNT(*) > 1)
  )
  AND id NOT IN (SELECT id FROM book_numbers)
ORDER BY rowid;
