# Contributing to 義守書店 · Just Books

[justbooks.store](https://justbooks.store) is a peer-to-peer secondhand bookshop
on top of a catalogue of Hong Kong and Taiwan books. The [README](README.md)
says what it does and how the parts fit together. This page is about changing it.

There is no framework, no npm dependency and no build step for the site. Every
script uses Node built-ins. If `npm install` ever becomes necessary, something
has gone wrong. The phone app in `app/` is the one exception, and has its own
[README](app/README.md).

## Running it

You need no credentials for anything here except deploying.

```bash
git clone https://github.com/ckxpress/justbooks-store.git
cd justbooks-store
npm start          # http://localhost:8080
```

Use Node 22 or later. To build the catalogue database you also need `sqlite3`
with FTS5 (`apt install sqlite3`; macOS ships one).

**The local site talks to the live API**, because the committed manifest names
it. Search works straight away, and so do sign-in and the marketplace: a book
you list from localhost is really listed. Keep port 8080, which is the only
local address the API accepts for signed-in requests.

### In a browser, including on an iPad

On GitHub, choose **Code → Codespaces → Create codespace**. It comes with Node
22 and `sqlite3`, and forwards port 8080. Then run `npm start`.

### A smaller clone

The `site/data/*.full.*.json` files are 504 MiB of the 715 MiB checked out, and
running the site does not need them. This skips them, and takes about 260 MiB
of disk in all:

```bash
git clone --filter=blob:none --no-checkout https://github.com/ckxpress/justbooks-store.git
cd justbooks-store
git sparse-checkout set --no-cone '/*' '!/site/data/*.full.*.json'
git checkout
```

Run `git sparse-checkout disable` to fetch them later. `npm run build:db` and
`npm run covers` need them.

## Making a change

1. Work on a branch and open a pull request against `main`.
2. Run the tests for what you touched. They need no network or credentials.
3. Merging deploys: a change under `site/` publishes the site, and a change to
   the Worker or the files it shares deploys the Worker.

| If you change | Run |
|---|---|
| Accounts, listings, orders, payments | `npm run test:market` |
| Book pages and addresses | `npm run test:books` |
| Search in the Worker | `npm run test:worker` |
| SF pickup points | `npm run test:sf` |
| Photo and barcode matching | `npm run test:scan` |
| Cover lookup | `npm run test:covers` |
| The published manifest | `npm run test:manifest` |
| The phone app | see [app/README.md](app/README.md) |
| Dataset years and Taiwan's monthly files | `npm run test:years`, `npm run test:ncl` |

For ideas, see [docs/open-issues.md](docs/open-issues.md). Some of it was
written before search moved to D1, so check that an item still applies.

### Things to know first

**Some code is shared, on purpose.** The browser, the build and the Worker use
the same files under `site/`, including `tokenize.js`, `derive.js`,
`book-url.js`, `user-url.js` and `sf-points.js`. A search must be split into
words exactly as the index was, or 香港 matches nothing. Change the shared file
rather than making a copy, and check everything that uses it.

**Changing tokenisation means rebuilding the index.** The live index was built
with the current rules.

**Count requests and rows, not just bytes.** Search runs on D1, which bills by
rows read. Every search response reports its cost in the `x-rows-read` header.

**The published site must stay small.** GitHub Pages allows 1 GB and stops a
deploy after 10 minutes; one of 462 MB failed that way. The site is now about
161 MiB before its generated pages, because `tools/publish-dir.sh` leaves out
the `*.full.*.json` files.

**The database file in R2 is only a fallback.** Cloudflare does not cache files
over 512 MB, and it is past that. This matters only when the API cannot be
reached, since search and book pages read D1.

**Readers see one catalogue.** Datasets exist in the data and the tools, but the
site does not name them or filter by them.

## Working on the catalogue data

```bash
npm run import -- --list            # what is registered
npm run import -- hkpl-2026         # import one source again
npm run build:db -- --db-url ""     # build a local database
```

`--db-url ""` makes the manifest point at your local database instead of the
published one. Search still goes to the live API until you also change `api` in
`site/data/manifest.json`:

```json
"api": "http://localhost:8080"
```

`npm start` then answers searches from the database you built. The marketplace
does not work in this mode, because the local server only does search and book
details. **Do not commit either manifest change.**

Do not run `npm run covers` casually. It asks Google Books about each ISBN not
already in `cache/covers.json`, which holds the answers from several hundred
thousand earlier requests.

## Adding a dataset

A new source of Hong Kong or Taiwan books is one of the most useful things to
add. If it is a CSV or JSON file with ordinary column names, no code is needed:

```bash
npm run import -- --file books.csv --id my-source --title "My source"
```

For any other format, write an adapter: a module in `tools/adapters/` that turns
a fetched file into records.

```js
'use strict';
const { buildRecord } = require('../lib/record');

function parse(ctx) {
  // ctx.text is the fetched file; ctx.source describes where it came from.
  return rows.map((row) => buildRecord({ title, authors, publisher, year, isbn, /* … */ }, ctx));
}

module.exports = { parse, id: 'my-source', label: 'Human-readable name' };
```

`tools/adapters/ncl-isbn.js` is the clearest one to read first. Add yours to
`ADAPTERS` in `tools/import.js`, then import with it:

```bash
npm run import -- --url https://host/file.csv --id my-source --title "My source" --adapter my-source
```

Four things to get right:

- **Check that the filter filtered.** An Open Library import once brought in
  33,500 books from outside Hong Kong and reported success. Read a sample by hand.
- **Check the script of the titles.** Only 4% of the Open Library titles are in
  Chinese characters, so a Chinese search misses nearly all of them.
- **Keep it as its own dataset.** Then a bad import can be removed cleanly with
  `npm run import -- --remove my-source`.
- **Check the licence, and add the credit.** If the source needs one, add it to
  `creditsHtml()` in `site/app.js` and to the README. The Hong Kong and Taiwan
  credits there are required by their terms and must stay.

## What not to do

**Do not work around a source that has refused you.** HKALL requires a login
and is members-only. NBINet's union catalogue is a hosted Primo whose
`robots.txt` disallows `/primaws`, the only machine-readable path — so it is
off limits, even though its records are exactly what this project wants. Asking
the library is the open route; `docs/ncl-data-request.md` and
`docs/julac-data-request.md` are the letters.

**Do not disguise the client to get past a block.** The importer's browser
user-agent is a documented decision about a specific catalogue that answers
this project's own identifier with a 404 page. It is not a licence to spoof
past a 503, and rotating addresses is not either.

**Mind the module constants in `tools/build-sqlite.js`.** `main()` is called at
module level, and `const` is not hoisted, so a constant declared below that
call is in the temporal dead zone and throws at run time. This has broken the
build four times. Every module-level `const` goes above `main()`.

## Deploying

This part is for the maintainer. GitHub Actions does all of it, so it needs no
computer: the site and the Worker deploy when a change reaches `main`, and
**Rebuild catalogue** runs weekly for 3ook.com and monthly for every source.

To rebuild by hand, run **Rebuild catalogue** from the Actions tab. Name the
datasets to import only those, and tick the D1 option, or search will not see
the new books.

- The rebuild uploads the database before it publishes the site, because the
  manifest gives the file's exact size. Each database gets a new name, and
  `tools/prune-r2.sh` keeps the live one and the one before it.
- `npm run deploy` pushes the `gh-pages` branch, which GitHub Pages no longer
  publishes from. Use the **Deploy site** workflow instead.
- After a rebuild, `npm run status` checks the live site from outside.
- [docs/marketplace.md](docs/marketplace.md) covers the settings for sign-in,
  payments and invites.
