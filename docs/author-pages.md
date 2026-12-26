# Author pages

Every named author has a page at `justbooks.store/author/<name>/`, however few
books they have. A book by several people is on the page of each. Other
spellings of a name move to its page (301). Each book still shows its authors
as they were recorded.

## Who a book's authors are

A book has one line for all of them. `site/author-names.js` takes it apart: it
splits co-authors, puts back names that hold a comma (`ABC Co., Ltd.`,
`Beethoven, Ludwig van, 1770-1827`), and leaves out what is not the name, such
as 等, 編寫, `illustrated by` and dates. 佚名, Various and the like get no page.
Translators and illustrators whom a source lists as authors have pages too.

## Which names are one author

The rules are in `tools/authors/names.js`: names that differ only in how they
are written, a role left on the end (王文華文) and a translated name with or
without the original in brackets. Of the 222,000 names in git (Dec 2026), about
6,500 are another spelling.

Nothing in the catalogue tells two people with the same name apart, so they
share a page. The exception is where a library added a note, 陳大為 (法律),
which has its own.

`tools/authors/hand.json` overrules the rules:

- `same`: these names are one author, and the first is the one shown.
- `apart`: these are never merged.

The next Worker deploy, which editing that file starts, applies it.

## How it works

There is no column to look an author up by. The Worker
(`workers/search/author.js`) finds the books whose author line may have the
name with the search index, then reads each line. So a book added a moment ago
is on its authors' pages at once.

`tools/d1/authors.js` keeps the `authors` table in D1, which has only the names
with several spellings, five or more books, or an address that lost part of the
name (`Viction:ary`). It runs after each Worker deploy, each rebuild that syncs
D1, and each load of English titles. Until then a new name in the last group
has no page, and a new spelling has one of its own.

This needs one route, set once in the Cloudflare dashboard:

> justbooks.store → Workers Routes → Add route
> Route `justbooks.store/author/*`, Worker `jimbocho-search`

Then run **Deploy site** once. `publish-dir.sh` checks that the route works, and
only then links authors to these pages and lists those with five or more books
in `sitemap-authors-1.xml`. Until then an author's name is a search, as before.
瀏覽 lists authors with 100 or more.

Test: `npm run test:authors`.
