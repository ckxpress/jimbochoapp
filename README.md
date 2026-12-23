# 義守書店 · Just Books

**[justbooks.store](https://justbooks.store)** is a peer-to-peer secondhand
bookshop that started in Hong Kong. Members list the books they have, for sale
or for free, and buy directly from each other. The shop holds no stock.

Behind it is a searchable catalogue of **463,941 book records** from Hong Kong
and Taiwan, so listing a book usually means finding it rather than typing it in.
The interface is in Traditional Chinese.

![The catalogue in dark mode, with filters on the left and book covers on the right](docs/screenshot.jpg)

## What you can do

Anyone can:

- **Search and browse** by title, author, publisher, series or ISBN, and filter
  by publisher, year, category, language and more. Two-character Chinese
  searches such as 香港 work.
- **Open a book's page** at `/isbn/<isbn>`, with its details, the members who
  have a copy, and a link to the ebook when [3ook.com](https://3ook.com) sells it.
- **Install the site as an app** on a phone or computer.

Members can also:

- **Keep a bookshelf** (我的書架) and share it on a public page, `/@<username>`.
- **Add books by photo**: of a row of spines, a front cover, or a barcode. An
  English book the catalogue lacks is filled in from Open Library to be checked.
- **List a copy** at a price or for free, and mark books they want.
- **Buy a copy**, paying by FPS. The seller sends it by SF Express to the
  buyer's pickup point (順豐自提點). Delivery is within Hong Kong only.
- **Add a book** the catalogue does not have. It is searchable at once.

Joining is by invitation from a member for now.
[docs/marketplace.md](docs/marketplace.md) has the full rules for orders,
payments, payouts and invites.

## How it works

There is no framework and nothing to `npm install`. The site is plain HTML, CSS
and JavaScript, and the scripts use only Node built-ins.

```
browser ─┬─► GitHub Pages            the site, and precomputed browse views
         ├─► Cloudflare Worker       search, book pages, marketplace API
         │     ├─► D1                catalogue, members, listings, orders
         │     ├─► Workers AI        reads books from photos
         │     └─► Airwallex         FPS payments and payouts
         ├─► Firebase Auth           sign-in by email link
         └─► R2                      SQLite copy of the catalogue, as a fallback
```

| Path | What is there |
|---|---|
| `site/` | The website. `app.js` is the catalogue and bookshelf, `market.js` the marketplace |
| `site/data/` | The generated catalogue files, and the SF pickup points |
| `workers/search/` | The API Worker: search, book pages, marketplace, payments, photo reading |
| `tools/` | Scripts that import, build, check and publish the catalogue |
| `tools/adapters/` | One module for each source format |
| `tools/open-library/` | Picks the most read English books from Open Library's dumps and loads them into D1 |
| `tools/d1/` | The D1 tables, and the scripts that keep them in step with the catalogue |
| `sources/` | Source files that are kept in the repository |
| `datasets.json` | Which sources to import, and how |

Some names still say `jimbocho`, after the site's first address, jimbocho.app.
The API and the database file are served from those names, so leave them as they
are.

## Run it locally

You need Node 22 or later. Working on the catalogue data also needs the
`sqlite3` command with FTS5.

```bash
git clone https://github.com/ckxpress/justbooks-store.git
cd justbooks-store
npm start        # http://localhost:8080
```

There is no build step and you need no keys. **The local site uses the live
API**, so anything you do while signed in, such as listing a book, is real.

A full clone is large. [CONTRIBUTING.md](CONTRIBUTING.md) shows how to make a
smaller one, and how to work in a browser with Codespaces.

### Tests

```bash
npm run test:market     # accounts, listings, orders and payments
npm run test:books      # book pages and addresses
npm run test:worker     # what a search costs in database reads
npm run test:sf         # SF pickup points
npm run test:english    # which English titles are loaded, and their counts
npm run test:scan       # photo and barcode matching
npm run test:covers     # cover lookup
npm run test:manifest   # the published manifest
npm run test:years      # adding each new year's sources
npm run test:ncl        # Taiwan's monthly files
```

Pull requests that touch the Worker run the first five on GitHub.

## The catalogue

| Source | Records |
|---|---:|
| Taiwan: new book announcements, National Central Library ISBN centre, 2024–2026 | 181,472 |
| Hong Kong: Catalogue of Books Printed in Hong Kong, 2017–2026 | 121,352 |
| Taiwan: National Central Library holdings | 118,153 |
| Open Library: Hong Kong books before 2017 | 21,237 |
| Taiwan: NBINet union catalogue | 18,519 |
| 3ook.com ebooks | 2,773 |
| Breakthrough and Kubrick, two Hong Kong publishers | 435 |

These are the figures from the rebuild of 22 December 2026. Current ones are in
[`site/data/manifest.json`](site/data/manifest.json). About one record in five
(95,064) has a real cover; the rest get a generated one. Books added by members
are kept in D1 and are not counted here, and neither are the English titles
from Open Library that the English titles workflow loads there.

### Import data

```bash
npm run import -- --list        # what is registered
npm run import -- hkpl-2026     # import one source again
npm run import                  # import all of them, adding any new year
npm run 3ook                    # refresh the links to 3ook.com

# add a CSV or JSON file of your own
npm run import -- --file examples/sample-books.csv --id sample-shelf --title "Sample shelf"

npm run build:db -- --db-url "" # build a local database from the result
```

To search your own build on the local site, see
[CONTRIBUTING.md](CONTRIBUTING.md#working-on-the-catalogue-data).

Common column names, in English or Chinese, are recognised automatically. For
another format, write an adapter:
[CONTRIBUTING.md](CONTRIBUTING.md#adding-a-dataset) explains how.

## Deploying

GitHub Actions does all of it:

| Workflow | Runs | What it does |
|---|---|---|
| Deploy site | when `site/` changes on `main` | Publishes to GitHub Pages |
| Deploy API Worker | when the Worker changes on `main` | Tests it, updates the tables, deploys to Cloudflare |
| Refresh 3ook availability | daily | Updates the links to 3ook.com |
| Rebuild catalogue | weekly for 3ook.com, monthly for every source | Imports, rebuilds the database, updates D1 and R2, publishes |
| English titles | by hand | Adds the most read English books on Open Library to search, or removes them. By default it only shows the plan |

Deploying the Worker and rebuilding the catalogue need repository secrets. They
are listed at the top of each file in [`.github/workflows/`](.github/workflows),
and [docs/marketplace.md](docs/marketplace.md#turning-it-on) covers setting up
sign-in and payments. `npm run status` checks the live site from outside.

## More documentation

- [CONTRIBUTING.md](CONTRIBUTING.md): working on the code and adding sources
- [docs/marketplace.md](docs/marketplace.md): listings, orders, payments, invites
- [docs/book-urls.md](docs/book-urls.md): book addresses, and records that share a page
- [docs/usernames.md](docs/usernames.md): usernames and public pages
- [docs/d1-migration.md](docs/d1-migration.md): why search runs on D1, and how it is loaded
- [docs/open-issues.md](docs/open-issues.md): known problems and ideas

## Licence and data credits

The code is under the [GNU GPL v3](LICENSE). The book data is not covered by it
and stays under each source's own terms:

- **Hong Kong:** the Books Registration Office, Hong Kong Public Libraries,
  Leisure and Cultural Services Department, through
  [DATA.GOV.HK](https://data.gov.hk/en-data/dataset/hk-lcsd-lib-lib-bro). The
  Government of the Hong Kong SAR and the organisations concerned own the
  intellectual property. Used under the
  [terms of use](https://data.gov.hk/en/terms-and-conditions).
- **Taiwan:** the National Central Library's ISBN centre,
  [臺灣出版新書預告書訊](https://data.gov.tw/dataset/6730), 2024–2026, released
  under the [Open Government Data License](https://data.gov.tw/license). Also
  the National Central Library's holdings records and the NBINet union catalogue.
- **Open Library** (Internet Archive): see its
  [licensing page](https://openlibrary.org/developers/licensing).
- **3ook.com, [Kubrick](https://kubrick.com.hk/kubrick-publication.html) and
  [Breakthrough](https://www.btproduct.com/)**: their own book lists.
