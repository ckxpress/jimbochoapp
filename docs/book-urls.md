# Book addresses

| | |
|---|---|
| a book with an ISBN | `justbooks.store/isbn/9786267792230` |
| a book without one, or a later volume of a set | `justbooks.store/isbn/na048213` |

The rules are in `site/book-url.js`, shared by the browser, the Worker and the
build.

## Which records share a page

Of 463,941 records (Dec 2026), 80,590 have no usable ISBN and the rest carry
347,437 different ones. 28,713 ISBNs are on more than one record:

- **27,406 are one book** catalogued by several sources. They share a page. The
  registry's record leads, and what it lacks is filled in from the others.
- **1,307 are sets** whose volumes (6,827 of them) all carry the set's ISBN.
  Each volume has a page: the first at the ISBN, the others at `/isbn/na…`,
  linked to each other.

Titles do not tell the two apart, because libraries word one book's title in
different ways. The ISBN registries do: they hold one record per registered
book, so two titles for one ISBN there are two books.

Copies, wants and shelves still point at record ids. The marketplace API looks
under every record of the book, so nothing had to be moved.

## The numbers

`book_numbers` in D1. `tools/d1/book-numbers.sql` gives one to each record that
needs it, after every Worker deploy and every sync. Never drop the table: a
number is never reused, and people share these links.

The address pads the number to six digits. After 999,999 it has seven, and the
older addresses stay as they are.

## How a page is served

GitHub Pages cannot answer for 430,000 addresses, so the API Worker sits in
front of `/isbn/*` and `/book/*` (`workers/search/page.js`) and writes the book into the
site's own `index.html`: title, description, cover, canonical link, schema.org
data and the record. Shared links preview, search engines see one page per
book, and the app draws it without another request.

This needs two routes, set once in the Cloudflare dashboard and kept across
deploys:

> justbooks.store → Workers Routes → Add route
> Routes `justbooks.store/isbn/*` and `justbooks.store/book/*`, Worker
> `jimbocho-search`

Without them, GitHub Pages answers with `404.html`, which is a copy of the app:
the book still opens, but with status 404 and no preview. `publish-dir.sh`
checks for this and lists books in the sitemap only when the `/isbn/*`
route works, so run **Deploy site** once after adding it.

The build knows the ISBNs from the files in git and asks the API for the
numbers (`/api/book-numbers`). If that fails, only the `na` books are left out,
until the next deploy.

## One book in several formats

The paperback, the EPUB and the PDF of a book each have an ISBN. They are one
entry in every list, and one page, at the paperback's ISBN; the page lists every
ISBN with its format. The other ISBNs redirect (301) to it and are not in the
sitemap, and a search for any of them finds the paperback.

The rules are in `tools/lib/editions.js`: the title, subtitle, publisher, author
and edition must agree, and only different formats are joined, so two paperbacks
with two ISBNs stay two books, told apart by the edition on the card (第二版). A
reprint registered without an ISBN joins the book it repeats, if the number of
pages is the same. Without a paperback the hardback leads, then
EPUB, PDF, 電子書 and 有聲書. A record that states no format counts as paper.

`tools/d1/editions.js` writes the answer to D1 after every Worker deploy and
catalogue sync. Lists precomputed by the build change at the next rebuild.
Test: `npm run test:editions`.

## Other addresses

- `/#/book/<record id>`, the address until Dec 2026, is changed to the new one
  by the app. The server never sees what follows a `#`.
- `/book/<isbn>` and `/book/b48213`, the addresses for a few hours on 22 Dec
  2026, redirect (301). Keep the `/book/*` route for them.
- `/isbn/<record id>`, an ISBN-10 and an ISBN with hyphens redirect (301).

Test: `npm run test:books`.
