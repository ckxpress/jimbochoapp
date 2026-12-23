# The marketplace

Jimbocho is becoming a place to pass secondhand books on: anyone, a reader or
a bookshop, can list the copies they have, for sale or free, and ask for
copies other people list. Jimbocho holds no stock. For now it holds no money
either. Buyer and seller agree payment between themselves (FPS, PayMe)
in the request's messages, and the seller sends the book by SF to the buyer's
順豐自提點. There are no meet-ups, and it is Hong Kong only.

Design and decisions: [Live catalogue design doc](https://claude.ai/artifact/3b2ZBZoPyBk67z5wZ9XPBm).

## What a person can do

| | Where |
|---|---|
| Sign in with a 6-digit code or a link, by email (no password) | 登入 in the top bar → `#/signin` |
| Set a picture, and choose a username, once ([usernames.md](usernames.md)) | `#/me` |
| Set a display name, phone and 順豐自提點 (found by address, area or number) | `#/me` |
| Add a book the catalogue lacks, searchable at once | `#/add` |
| List a copy: price (0 = free), condition (needs a mobile, and an FPS account name for a priced copy) | any book page → 我有這本，上架 |
| See who has a copy | any book page → 書友手上的這本書 |
| Mark a book as wanted, and see when copies appear | book page → 想要這本; `#/me` |
| Buy or take a copy at once, then talk and settle | book page → 購買 / 免費索取 → `#/request/<id>` |
| Say a sold book is gone: cancels the order, unlists the copy | order page → 這本書已沒有了 |
| Hide a book or copy, suspend an account (admins) | `#/me` → 管理 |

Buying is direct: there is no seller approval. Pressing 購買 places the
order (**accepted**) and reserves the copy in one D1 batch, so two buyers
pressing at once cannot both get it. It then goes **accepted → posted →
received**, or ends cancelled. The seller sees the buyer's mobile from
the start, which SF needs for the parcel. The buyer is not sent the seller's
(it is also their FPS number); they write through the order's messages. Email
addresses are never shown.

A buyer needs a phone and a 順豐自提點 (`sf_points` table, `sf_point` on
`PATCH /api/me`) before ordering. Only the seller sees it, as `ship_to` on the
order, and only while the order is open. The list of points is
`site/data/sf-points.json`, built by hand from the PDFs SF publishes
(`tools/fetch-sf-points.py`, which says how old each is); the search
(`site/sf-points.js`) runs in the browser, so what someone types about where
they live is not sent anywhere. The locker list lags SF's, so a well-formed
number that is not on it is accepted and shown as unlisted.

The seller can press **這本書已沒有了** (`POST /api/requests/:id/gone`, or
`PATCH /api/copies/:id` with status `gone`) until the book is posted: the
order is cancelled, the copy unlisted, and a paid order goes to 待退款.

Requests made before buying went direct (**asked**) can still be accepted or
declined; a new order on the same copy declines them.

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
   → add `justbooks.store`. (The action URL can stay Firebase's default: its
   handler sends the reader back to the page that asked for the link.) Then copy the web app's `apiKey`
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

## FPS payments (Airwallex)

When the Worker has Airwallex keys, a priced copy is paid for through
Jimbocho by FPS. Free copies, and everything when the keys are absent, work
as before: the two people settle between themselves.

1. Listing a priced copy needs a **手機號碼** on 我的帳戶 and a
   **收款戶口名稱**, which Airwallex requires for every payout. The name is
   asked for once, in the listing form of the first book with a price, and
   can then be corrected on 我的帳戶. The one mobile is for the courier and for FPS; the country code
   starts at +852 and can be changed, and with +852 the number must be a Hong
   Kong mobile (8 digits, starting 4-9). Members who saved a different FPS
   (another number, an email, an FPS ID) when it had its own field are still
   paid there until they tick 改用上面的手機號碼收款.
   A buyer orders.
   An order not paid within **30 minutes** lapses: it is cancelled and the
   copy freed the next time anyone opens the book page or tries to buy it
   (no timer). Each new QR restarts the 30 minutes.
2. Buyer taps **以 FPS 付款**. The Worker creates an Airwallex PaymentIntent
   (HKD, the copy's price) and confirms it as an FPS web QR; the page draws
   it (`site/vendor/qrcode.js`, MIT) and offers it as an image for paying
   from the same phone. A QR lasts 10 minutes; tapping again makes a new one
   for the same intent.
3. Airwallex calls `POST /api/airwallex/webhook` with
   `payment_intent.succeeded`; the page also polls, and the Worker asks
   Airwallex directly, in case the webhook is late. The seller can mark the
   book posted only once it is paid.
4. Buyer confirms receipt → the payment is **待轉賬給賣家**. An admin sees it
   under 我的帳戶 → 管理：待轉賬／退款, with the seller's FPS and the amount
   less `PLATFORM_FEE_PERCENT`, pays it from Airwallex, and records it.
5. Cancelled after paying, or a QR paid after cancelling → **待退款**: FPS
   through Airwallex has no API refund, so the admin pays the buyer back the
   same way. Books posted 14 days ago and never confirmed show there too.

**Automatic payouts.** With the repository variable `AUTO_PAYOUT` = `1`, the
buyer's 確認收到 makes the Worker pay the seller straight away: an Airwallex
transfer (`/api/v1/transfers/create`, LOCAL, FPS) of the amount less the fee,
from the HKD wallet, to the seller's FPS (`fps_identifier` for a 7 or 9 digit
ID, `phone_number` +852-nnnnnnnn for a mobile (or its own country code), `email_address`). The transfer's
request id is `payout-<payment id>`, so a retry cannot pay twice. The payment
becomes 已轉賬 with `settled_ref` `airwallex:<transfer id>`. If Airwallex
refuses (not enough balance — FPS takings settle T+1 —, a key without
transfer access, a bad FPS ID), the payment stays on the admin list with the
reason and a 以 Airwallex 轉賬 button to try again; paying by hand still works.
The API key then needs Payouts access (create and read transfers) as well as
Payment Acceptance. Refunds stay manual.

**The name on bank records.** The Worker sends "Just Books" (`STATEMENT_NAME`
in `pay.js`) as the payment's `descriptor` and at the start of each payout's
`reference`. That does not replace the other party's name:

- Buyer paying: Airwallex's
  [FPS page](https://www.airwallex.com/docs/payments/payment-methods/apac/fps)
  says "Airwallex (Hong Kong) Limited will appear as the recipient", so the
  descriptor cannot change the payee.
- Seller being paid: the payer is the Airwallex account owner by default.
  Another payer name needs Pay On Behalf Of, which Airwallex
  [approves case by case](https://www.airwallex.com/docs/payouts/transfers/create-a-transfer).
  Whether the reference is shown depends on the seller's bank.

Setup:

1. Airwallex → Developer → API keys: create a key with Payment Acceptance
   access. Make sure FPS is enabled as a payment method.
2. Airwallex → Developer → Webhooks: add
   `https://jimbocho-search.likerland.workers.dev/api/airwallex/webhook`
   for `payment_intent.succeeded`, and copy its secret.
3. GitHub → Settings → Secrets and variables → Actions → **Secrets**:
   `AIRWALLEX_CLIENT_ID`, `AIRWALLEX_API_KEY`, `AIRWALLEX_WEBHOOK_SECRET`.
   **Variables** (optional): `PLATFORM_FEE_PERCENT` (default 0), and
   `AIRWALLEX_BASE` = `https://api-demo.airwallex.com` to try the sandbox.
4. Re-run the *Deploy API Worker* workflow. Its summary says whether
   payments are on.

## 我的書架 and the ranking

The shelf lives in the `shelves` table (`GET /api/me/shelf`, `POST
/api/me/shelf/merge`, `PUT`/`DELETE /api/me/shelf/:id`) and is read from there
on each page load; the page keeps it in memory only. Adding a book needs an
account, so ＋ 我有 sends a signed-out reader to sign in. A shelf left in a
browser from before (localStorage `shelf.owned`, or carried from jimbocho.app)
is merged into the account at the next signed-in load and then removed.
Writes are optimistic and undone with a message if the API refuses them.
With sign-in not configured (local `npm start` without auth-config), the
shelf falls back to localStorage.

A member's shelf is on their public page (`GET /api/users/:key/shelf`, 60 books
at a time), without the prices they noted. They can turn that off in 我的帳戶
(`shelf_private` on `PATCH /api/me`, a row in `private_shelves`); the API then
refuses the shelf to everyone else, and the page says nothing about it. A
private shelf still counts in the ranking, which names nobody.

The default ranking counts, per book, the distinct readers who have it on
their shelf or have a copy listed (available or reserved).

## Sign-in emails with a code

A link in an email opens in the browser, and on iPhone and iPad the Home
Screen app does not share a sign-in with the browser. So the email carries a
6-digit code too, typed into the page or app that asked for it.

- `POST /api/signin-email` (`{ email, invite }`) does the invite check below,
  then sends the email from `signin@justbooks.store` and returns an `id` that
  only the asking page holds. `POST /api/signin-code` (`{ id, code }`) swaps a
  right code for a one-time Firebase `oobCode`, and the page signs in with it
  as if the link had been opened. Accounts are the same Firebase users either
  way.
- A code lasts 10 minutes, works once and allows 5 tries. An address is sent
  at most 5 an hour and 10 a day. Codes and ids are stored only as hashes
  (`signin_codes`), for a day.
- Whenever the Worker cannot send one (not set up, over a limit, Google or
  Cloudflare failing), it answers `{ sent: false }` and the site asks Firebase
  for its own email, with a link only. The reason is in the Worker's logs.

It is off until both of these are done:

1. **Cloudflare** → Compute → Email Service → Email Sending → Onboard Domain →
   `justbooks.store`. Needs Workers Paid, which includes 3,000 emails a month.
2. **Google Cloud**, project `justbooks-store` → IAM & Admin → Service
   Accounts → create one with only the role **Firebase Authentication Admin** →
   Keys → Add key → JSON. Save the whole file as the repository secret
   `FIREBASE_SERVICE_ACCOUNT`, then run the *Deploy API Worker* workflow.

To go back to Firebase's email, delete the secret from GitHub and from the
Worker (Settings → Variables and Secrets).

## Invite-only sign-up

A new account needs an invite. Before the sign-in email is sent,
`POST /api/signin-email` (or `/api/signin-check`, which only checks) looks at
`{ email, invite }`; an address that is not a member's, with no unused invite, gets 403 and the page says the shop
is invite only instead of sending anything. That answer reveals whether an
address is a member's, so one connection gets 20 of either per clock hour, then
429 (`signin_checks`).

The check is a courtesy, not the lock: Firebase itself would send an email to
anyone, but the Worker only creates a member (`users` row) for an admin, or
for a request that carries an unused invite code in `x-invite`; anyone else
gets 403 `invite only`, and the site signs them out with an explanation.

Each member can make 3 invites (`GET`/`POST /api/me/invites`, `DELETE
/api/me/invites/:code` withdraws an unused one); admins have no limit. A link
is `https://justbooks.store/#/invite/<code>`: the site keeps the code, sends
the reader to sign in, and also puts it in the sign-in email's link
(`?invite=`) in case that is opened in another browser. Existing members are
unaffected. Repository variable `OPEN_SIGNUP` = `1` lets anyone join again.

## Testing

```sh
npm run test:market   # the whole API flow on node:sqlite, real RS256 tokens (Node 22+)
npm run test:sf       # the 順豐自提點 search and its list
npm run test:worker   # the search API's metering, as before
```

## Not yet

- Automatic payouts to sellers (made by hand from Airwallex for now).
- Email alerts when a wanted book is listed; for now they show on `#/me`.
- Community books reach the R2 database, and so offline use and the static
  browse pages, only once the nightly export exists. Search and book pages
  have them at once.
- 我的書架 and listed copies are still separate: a price on the shelf is a
  private note, never sent to anyone else, and only a listed copy (`copies`) can be bought. The shelf's
  「上架出售」 opens the listing form with that price filled in.
