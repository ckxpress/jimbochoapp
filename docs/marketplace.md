# The marketplace

Jimbocho is becoming a place to pass secondhand books on: anyone, a reader or
a bookshop, can list the copies they have, for sale or free, and ask for
copies other people list. Jimbocho holds no stock. For now it holds no money
either. Buyer and seller agree payment between themselves (FPS, PayMe, cash at
a meet-up) in the request's messages, and the seller posts the book or hands
it over.

Design and decisions: [Live catalogue design doc](https://claude.ai/artifact/3b2ZBZoPyBk67z5wZ9XPBm).

## What a person can do

| | Where |
|---|---|
| Sign in with an email link (no password) | 登入 in the menu → `#/signin` |
| Set a display name, district and phone | `#/me` |
| Add a book the catalogue lacks, searchable at once | `#/add` |
| List a copy: price (0 = free), condition, post or meet-up | any book page → 我有這本，上架 |
| See who has a copy | any book page → 書友手上的這本書 |
| Mark a book as wanted, and see when copies appear | book page → 想要這本; `#/me` |
| Ask for a copy, then talk and settle | book page → 我想買 / 索取 → `#/request/<id>` |
| Hide a book or copy, suspend an account (admins) | `#/me` → 管理 |

A request goes **asked → accepted → posted → received**, or ends declined or
cancelled. Accepting reserves the copy and declines anyone else asking for it.
Only then does each side see the other's phone number, which a Hong Kong
courier needs. Email addresses are never shown to anyone.

## How it fits together

```
browser ── Firebase Auth REST (email link) ──► ID token
   │
   └──► Worker (workers/search) ──► D1 jimbocho-search
          /api/search          catalogue search, as before
          /api/me, /api/books, /api/copies, /api/wants,
          /api/requests, /api/admin/*        marketplace
```

- `site/market.js` is the UI. It talks to Firebase's REST API directly, with
  no SDK. `site/auth-config.js` holds the public Firebase config; while it is
  empty the marketplace is hidden and the site is exactly the catalogue.
- `workers/search/auth.js` verifies Firebase ID tokens with WebCrypto against
  Google's published keys. `market.js` is the API; `record.js` turns a typed
  book into a catalogue row using the importers' own normaliser and the
  site's tokenizer.
- `tools/d1/marketplace.sql` holds the tables. A book someone adds goes into
  `books` and `books_fts` with dataset `community` and a rowid from 10^12, so
  it is searchable the moment it is saved. `tools/d1/sync.js` leaves those
  rows alone, and `tools/d1/import.sh` refuses a full re-import that would
  drop them.
- Every write is logged in `revisions`: the moderation trail, and the
  per-account limit of 400 writes a day.

## Turning it on

1. **Firebase** (free Spark plan is enough for email link):
   create a project; Authentication → Sign-in method → Email/Password →
   enable **Email link (passwordless sign-in)**; Settings → Authorized domains
   → add `jimbocho.app`; Templates → Email address sign-in → customise the
   action URL to `https://jimbocho.app/`. Then copy the web app's `apiKey`
   and `projectId` into `site/auth-config.js`.
2. **Cloudflare**: give the `CLOUDFLARE_API_TOKEN` repository secret
   *Account → Workers Scripts : Edit* as well as D1 : Edit. Workers Paid
   (US$5/month) is recommended before real traffic: book pages and
   marketplace reads add D1 row reads.
3. **GitHub** → Settings → Secrets and variables → Actions → Variables:
   `FIREBASE_PROJECT_ID` = the project id, and `ADMIN_UIDS` = your Firebase
   uid (shown in Firebase → Authentication → Users after you first sign in).
4. Merge. `worker.yml` runs the tests, creates the tables and deploys the
   Worker; `deploy.yml` publishes the site.

## Testing

```sh
npm run test:market   # the whole API flow on node:sqlite, real RS256 tokens (Node 22+)
npm run test:worker   # the search API's metering, as before
```

## Not yet

- Payments (Stripe Connect, held until the buyer confirms receipt).
- Email alerts when a wanted book is listed; for now they show on `#/me`.
- Community books reach the R2 database, and so offline use and the static
  browse pages, only once the nightly export exists. Search and book pages
  have them at once.
- 我的書架 (the browser-only shelf) and listed copies are still separate.
