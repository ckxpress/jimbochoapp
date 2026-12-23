-- The marketplace: people, the copies they hold, what they want, and the
-- exchanges between them. Additive and idempotent, so it is safe to run on
-- every deploy and every import — the same contract as migrate.sql.
--
-- Unlike everything else in this database, these rows exist nowhere else.
-- books.db in R2 is rebuilt from public datasets and D1 can always be
-- re-imported from it; a copy someone listed or a message they sent cannot.
-- So nothing in tools/d1 may DROP these tables, and import.sh refuses to run
-- schema.sql (which drops `books`) while community records exist.
--
-- Identity is Firebase Authentication's uid. Firebase holds the sign-in
-- (email link only, for now); everything else about a person is here.

CREATE TABLE IF NOT EXISTS users (
  uid TEXT PRIMARY KEY,
  email TEXT,
  name TEXT,
  district TEXT,             -- no longer used: see sf_points
  bio TEXT,
  phone TEXT,                -- for the courier and FPS; a buyer's is shown to the seller
                             -- of an accepted request. Not verified.
  role TEXT NOT NULL DEFAULT 'user',      -- 'user' | 'admin'
  status TEXT NOT NULL DEFAULT 'active',  -- 'active' | 'suspended'
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Members who keep 我的書架 off their public page. No row = public. Its own
-- table for the same reason as payout_accounts.
CREATE TABLE IF NOT EXISTS private_shelves (
  uid TEXT PRIMARY KEY,
  updated_at TEXT NOT NULL
);

-- The full record of a book someone added to the catalogue. Registry records
-- keep theirs in the R2 `docs` blob; a community record has no R2 copy until
-- the nightly export, so its doc lives here and the book page reads it from
-- the Worker. The browse/search row itself is in `books`, dataset 'community'.
CREATE TABLE IF NOT EXISTS community_docs (
  id TEXT PRIMARY KEY,       -- books.id, 'community:<ulid>'
  uid TEXT NOT NULL,
  doc TEXT NOT NULL,         -- JSON, the same record shape the importers build
  status TEXT NOT NULL DEFAULT 'live',    -- 'live' | 'hidden'
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_community_docs_uid ON community_docs(uid, created_at);

-- One physical book someone has. price NULL = not priced yet (ask me),
-- 0 = free to a good home.
CREATE TABLE IF NOT EXISTS copies (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  condition TEXT,            -- 'new' | 'like-new' | 'good' | 'fair' | 'poor'
  price REAL,
  currency TEXT NOT NULL DEFAULT 'HKD',
  delivery TEXT NOT NULL DEFAULT 'both',  -- no longer used: every copy goes
  district TEXT,                          -- by SF to the buyer's 順豐自提點
  note TEXT,
  status TEXT NOT NULL DEFAULT 'available', -- 'available' | 'reserved' | 'gone' | 'hidden'
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_copies_book ON copies(book_id, status);
CREATE INDEX IF NOT EXISTS idx_copies_uid ON copies(uid, status);

CREATE TABLE IF NOT EXISTS wants (
  uid TEXT NOT NULL,
  book_id TEXT NOT NULL,
  max_price REAL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (uid, book_id)
);
CREATE INDEX IF NOT EXISTS idx_wants_book ON wants(book_id);

-- B asks A for a copy. Payment is settled between them for now (FPS, PayMe,
-- cash at a meet-up); the states are the same ones a paid flow will need.
--   asked → accepted → posted → received
--   asked → declined | cancelled;  accepted → cancelled
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  copy_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  buyer_uid TEXT NOT NULL,
  seller_uid TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'asked',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_requests_buyer ON requests(buyer_uid, updated_at);
CREATE INDEX IF NOT EXISTS idx_requests_seller ON requests(seller_uid, updated_at);
CREATE INDEX IF NOT EXISTS idx_requests_copy ON requests(copy_id, status);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  sender_uid TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_request ON messages(request_id, created_at);

-- Every write, append-only: who did what to which row, and what it held
-- before. It is the moderation trail, the undo, and the per-account rate
-- limit (writes by uid in the last day).
CREATE TABLE IF NOT EXISTS revisions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  before TEXT,
  after TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revisions_uid ON revisions(uid, at);
CREATE INDEX IF NOT EXISTS idx_revisions_target ON revisions(target);

-- Where a seller is paid. Kept out of `users` because SQLite has no
-- ADD COLUMN IF NOT EXISTS, and this file must stay safe to run twice.
-- fps_id is an FPS proxy: a mobile number, an email or an FPS ID. Shown
-- only to admins, who make the payout.
CREATE TABLE IF NOT EXISTS payout_accounts (
  uid TEXT PRIMARY KEY,
  fps_id TEXT NOT NULL,
  name TEXT NOT NULL,        -- account holder's name, as the bank has it
  updated_at TEXT NOT NULL
);

-- A buyer's FPS payment for one request, taken through Airwallex into
-- Jimbocho's account and paid on to the seller once the book arrives.
--   pending → paid → payout_due → paid_out
--   paid → refund_due → refunded            (cancelled after paying)
-- The payment row's id is the Airwallex merchant_order_id.
CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  buyer_uid TEXT NOT NULL,
  seller_uid TEXT NOT NULL,
  amount REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'HKD',
  fee REAL NOT NULL DEFAULT 0,  -- Jimbocho's cut; the seller gets amount - fee
  intent_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  paid_at TEXT,
  released_at TEXT,          -- buyer confirmed receipt: the seller is owed
  settled_at TEXT,           -- paid out or refunded
  settled_ref TEXT,          -- the admin's note: transfer reference
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_payments_intent ON payments(intent_id);

-- Each reader's 順豐自提點: the number of the SF Station or SF Locker their
-- books are sent to. Its address is looked up in site/data/sf-points.json.
-- Private: shown only to the seller of a book they have ordered. Its own
-- table for the same reason as payout_accounts.
CREATE TABLE IF NOT EXISTS sf_points (
  uid TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 我的書架 for signed-in readers: the books they own, whether or not they
-- have listed a copy. Counted in the "most readers hold it" ranking.
-- price is the asking price they noted on the shelf, NULL if none.
CREATE TABLE IF NOT EXISTS shelves (
  uid TEXT NOT NULL,
  book_id TEXT NOT NULL,
  price REAL,
  added_at TEXT,
  PRIMARY KEY (uid, book_id)
);
CREATE INDEX IF NOT EXISTS idx_shelves_book ON shelves(book_id);

-- The latest automatic payout attempt for a payment (AUTO_PAYOUT=1): the
-- Airwallex transfer it made, or why it could not, for the admin list.
CREATE TABLE IF NOT EXISTS payout_attempts (
  payment_id TEXT PRIMARY KEY,
  transfer_id TEXT,
  status TEXT,               -- Airwallex's transfer status, or 'error'
  error TEXT,
  at TEXT NOT NULL
);

-- Invite-only sign-up: a new account needs an unused invite code, unless
-- OPEN_SIGNUP is "1" or the account is an admin. Each member may hold up to
-- three invites (admins any number); an unused one can be withdrawn.
CREATE TABLE IF NOT EXISTS invites (
  code TEXT PRIMARY KEY,
  inviter_uid TEXT NOT NULL,
  used_by TEXT,              -- the uid that joined with it
  created_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_invites_inviter ON invites(inviter_uid);

-- How often each connection asked /api/signin-check this clock hour, to stop
-- a list of addresses being run through it. Past hours are deleted on use.
CREATE TABLE IF NOT EXISTS signin_checks (
  ip TEXT NOT NULL,
  hour TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (ip, hour)
);

-- Photos each member had read by /api/recognize today (UTC), since each one
-- costs money. Past days are deleted on use. The photos are not kept.
CREATE TABLE IF NOT EXISTS photo_reads (
  uid TEXT NOT NULL,
  day TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (uid, day)
);

-- What Open Library said about a book the catalogue lacks (/api/lookup), kept
-- for a month so that it is asked once. '[]' is a book it lacks too. A copy:
-- a member's checked version goes into `books` like any other they add.
CREATE TABLE IF NOT EXISTS outside_books (
  key TEXT PRIMARY KEY,      -- 'isbn:9780143127741' or 'title:…|author|publisher'
  answer TEXT NOT NULL,      -- JSON
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outside_books_at ON outside_books(at);

-- Questions each member had put to Open Library today (UTC).
CREATE TABLE IF NOT EXISTS outside_lookups (
  uid TEXT NOT NULL,
  day TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (uid, day)
);

-- The number in /isbn/na<n>, for a book its ISBN cannot name. Handed out by
-- book-numbers.sql and by addBook(), once, and never reused: people share and
-- bookmark these addresses, and the rowids in `books` change on a re-import.
CREATE TABLE IF NOT EXISTS book_numbers (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE    -- books.id
);

-- Usernames: /@<username>. Everyone gets a random one on joining (seq 0:
-- six letters, without the i, l and o that look like digits, as on 3ook.com)
-- and may choose their own once (seq 1). The highest seq is the current one.
-- Rows are never deleted: the first name keeps leading to its owner and
-- cannot be taken by anyone else. The two keys are what enforce "unique" and
-- "once", even for two requests at the same instant.
CREATE TABLE IF NOT EXISTS usernames (
  username TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (uid, seq)
);

-- Members from before usernames. The Worker does this itself for anyone new
-- (giveUsername in market.js), so later runs find nobody. OR IGNORE: should
-- two names ever collide, the next run or the next sign-in tries again.
INSERT OR IGNORE INTO usernames (username, uid, seq, created_at)
  SELECT substr('abcdefghjkmnpqrstuvwxyz', 1 + abs(random() % 23), 1) || substr('abcdefghjkmnpqrstuvwxyz', 1 + abs(random() % 23), 1) ||
    substr('abcdefghjkmnpqrstuvwxyz', 1 + abs(random() % 23), 1) || substr('abcdefghjkmnpqrstuvwxyz', 1 + abs(random() % 23), 1) ||
    substr('abcdefghjkmnpqrstuvwxyz', 1 + abs(random() % 23), 1) || substr('abcdefghjkmnpqrstuvwxyz', 1 + abs(random() % 23), 1),
    uid, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM users WHERE uid NOT IN (SELECT uid FROM usernames);

-- A profile picture: a JPEG of at most 256 px, in base64. The id is new for
-- every picture and is its address (/api/avatars/<id>), so it can be cached
-- for good.
CREATE TABLE IF NOT EXISTS avatars (
  uid TEXT PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  jpeg TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- A user with their current username and picture.
CREATE VIEW IF NOT EXISTS people AS
  SELECT u.*,
    (SELECT n.username FROM usernames n WHERE n.uid = u.uid ORDER BY n.seq DESC LIMIT 1) AS username,
    (SELECT MAX(n.seq) FROM usernames n WHERE n.uid = u.uid) AS renamed,
    (SELECT a.id FROM avatars a WHERE a.uid = u.uid) AS avatar
  FROM users u;
