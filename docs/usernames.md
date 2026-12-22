# Usernames and public pages

A member's public page is `justbooks.store/@<username>`. The design is
3ook.com's:

- Everyone gets a random username on joining: six letters.
- A member may change it **once**, in 我的帳戶. The first username keeps working
  as an address and is never given to anyone else.
- 5 to 20 of `a-z 0-9 - _`, never case-sensitive. A few names that would pass
  for the shop (`admin`, `justbooks`…) are refused. The rules are in
  `site/user-url.js`, shared by the browser and the Worker.
- The display name is separate, need not be unique, and can change any time. It
  starts as a Hong Kong place and something from nature, such as 旺角的極光
  (`workers/search/display-name.js`). Until 23 Dec 2026 it started as the first
  part of the email address; members from then keep the name they had.
- A picture is optional. The browser crops it to a 256 px square JPEG, so the
  original, and any location in it, is never uploaded.

`usernames` holds every name ever given; its keys are what enforce "unique" and
"once". `tools/d1/marketplace.sql` gives one to members from before usernames,
and the Worker to anyone new. Pictures are in `avatars`, served from
`/api/avatars/<id>`; a new picture has a new id.

## The Cloudflare route

As for books ([book-urls.md](book-urls.md)), GitHub Pages has no file for these
addresses, so the API Worker answers them. That needs two routes, added once:

> justbooks.store → Workers Routes → Add route
> Routes `justbooks.store/@*` and `justbooks.store/node/*`, Worker `jimbocho-search`

Without them GitHub Pages answers with `404.html`, which is the app: the page
still opens, but with status 404 and no name or picture when the link is shared.

The pages are marked `noindex`: members have not been asked whether search
engines may list them. Remove it in `userPage()` (`workers/search/page.js`).

## Other addresses

`/#/u/<uid>`, the address until Dec 2026, a first username, capitals, and
`/node/<username>`, the address for a few hours on 22 Dec 2026, all lead to the
current one. Keep the `/node/*` route for that.

Test: `npm run test:market`.
