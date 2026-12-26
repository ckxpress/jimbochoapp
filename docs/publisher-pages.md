# Publisher pages

Every named publisher has a page at `justbooks.store/publisher/<name>/`, however
few books it has. Other spellings of its name move there (301). Each book keeps
the name it was recorded with.

## Which names are one publisher

The rules are in `tools/publishers/names.js`: names that differ only in how they
are written, or in words such as 有限公司 and Ltd, checked against the publisher
part of their ISBNs. `tools/publishers/hand.json` overrules them:

- `same`: these names are one publisher, and the first is the one shown.
- `apart`: these are never merged.

To correct a wrong merge, edit that file. The next Worker deploy, which the edit
starts, applies it.

Of the 38,784 names in git (Dec 2026), about 3,100 are another spelling. Names
that also carry a distributor (`木馬文化…出版 : 遠足文化…發行`, about 1,850) are
not taken apart: each has its own page.

## How it works

`tools/d1/publishers.js` reads every book in D1 and keeps the `publishers` table
there up to date. It runs after each Worker deploy, each rebuild that syncs D1,
and each load of English titles. A publisher added in between has a page at once,
but is not merged until then.

The Worker draws the page (`publisherPage` in `workers/search/page.js`) with the
layout `tools/build-pages.js` uses for categories, years and languages.

This needs one route, set once in the Cloudflare dashboard:

> justbooks.store → Workers Routes → Add route
> Route `justbooks.store/publisher/*`, Worker `jimbocho-search`

Add it only after a Worker with these pages is deployed: until then the Worker
would answer 404 for the pages that exist as files. Then run **Deploy site**
once. `publish-dir.sh` checks that the route works, and only then links books to
these pages, stops writing files for the largest publishers, and lists
publishers with five or more books in `sitemap-publishers.xml`. 瀏覽 lists those
with 200 or more.

Test: `npm run test:publishers`.
