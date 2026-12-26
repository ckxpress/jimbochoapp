/**
 * justbooks.store/isbn/<key>, as a page. /book/<key> redirects there.
 *
 * The site is static files on GitHub Pages and this Worker sits in front of
 * /isbn/* and /book/* only (the routes are set in the Cloudflare dashboard;
 * docs/book-urls.md).
 * It takes the site's own index.html and writes the book into it: the title
 * and cover a shared link previews with, the canonical address and schema.org
 * data for search engines, and the record itself, so the app draws the page
 * without asking for it again.
 *
 * justbooks.store/@<username> is done the same way (docs/usernames.md), and
 * so are /publisher/<name>/ (docs/publisher-pages.md) and /author/<name>/
 * (docs/author-pages.md).
 */
import BookUrl from '../../site/book-url.js';
import UserUrl from '../../site/user-url.js';
import { findBook } from './book.js';
import { findPerson, publicPage } from './market.js';
import { findPublisher } from './publisher.js';
import { authorBooks, findAuthor } from './author.js';
import AuthorNames from '../../site/author-names.js';
import ScopePath from '../../site/scope-path.js';
import ScopePage from '../../tools/lib/scope-page.js';

export const SITE = 'https://justbooks.store';
// Pictures are on the API's own address, as data/manifest.json has it.
const API = 'https://jimbocho-search.likerland.workers.dev';

const esc = (s) => String(s === null || s === undefined ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// JSON inside <script>: a title holding "</script>" must not end it.
const embed = (data) => JSON.stringify(data).replace(/</g, '\\u003c');

async function siteShell() {
  const res = await fetch(SITE + '/', { cf: { cacheTtl: 60, cacheEverything: true } });
  if (!res.ok) throw new Error('site answered ' + res.status);
  return res.text();
}

export async function bookPage(request, env, shell = siteShell) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
  const url = new URL(request.url);
  let key = url.pathname.replace(/^\/(isbn|book)\/?/, '').replace(/\/$/, '');
  try { key = decodeURIComponent(key); } catch (err) { /* not encoded properly: no such book */ }
  if (!key) return redirect('/');

  let book = null;
  let failed = false;
  try {
    book = await findBook(env, key);
  } catch (err) {
    // The app still opens and tries the catalogue itself. 503 tells a crawler
    // to come back rather than to forget the page.
    console.error('book page', key, err && err.message);
    failed = true;
  }
  if (book && url.pathname !== BookUrl.at(book.path)) return redirect(BookUrl.at(book.path) + url.search);

  const html = await shell();
  return new Response(request.method === 'HEAD' ? null : book ? render(html, book) : plain(html), {
    status: book ? 200 : failed ? 503 : 404,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': book ? 'public, max-age=300' : 'no-store',
    },
  });
}

/**
 * /publisher/<name>/. Another spelling of the name moves to the publisher's
 * own address. `booksOf(names, limit)` answers the first books under any of
 * the names, as { rows, total }.
 */
export function publisherPage(request, env, booksOf, shell = siteShell) {
  return namePage('publisher', request, shell, (key) => findPublisher(env, key),
    async ({ names, near }) => ({ names, near, ...(await booksOf(names)) }));
}

/** /author/<name>/, the same, with ?page=2 and on for the rest of the books. */
export function authorPage(request, env, shell = siteShell) {
  const n = Number(new URL(request.url).searchParams.get('page')) || 1;
  return namePage('author', request, shell, (key) => findAuthor(env, key), (found) => authorBooks(env, found, n));
}

/**
 * The page of a name. `find(key)` answers whose address it is, as { name, … },
 * or null; `load` of that answers what ScopePage.page() shows.
 */
async function namePage(facet, request, shell, find, load) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
  const url = new URL(request.url);
  const dir = '/' + ScopePath.SCOPE_DIR[facet] + '/';
  let key = url.pathname.slice(dir.length).replace(/\/$/, '');
  try { key = decodeURIComponent(key); } catch (err) { /* no such name */ }
  if (!key) return redirect('/browse/');

  let scope = null;
  let failed = false;
  try {
    const found = await find(key);
    if (found) {
      const at = ScopePath.scopeHref(facet, found.name);
      // Decoded, as clients differ in which characters of a name they encode.
      if (decodeURIComponent(at) !== dir + key + '/' || !url.pathname.endsWith('/')) return redirect(at + url.search, 300);
      const loaded = await load(found);
      if (loaded.rows.length) {
        scope = {
          facet,
          value: found.name,
          spec: ScopePage.FACETS[facet],
          dir: ScopePath.scopePath(facet, found.name).replace(/^\/|\/$/g, ''),
          ...loaded,
        };
      }
    }
  } catch (err) {
    console.error(facet + ' page', key, err && err.message);
    failed = true;
  }

  const html = await shell();
  const body = () => (scope
    ? ScopePage.page(html, scope, scope.value, scope.near.map((name) => ({
      name, dir: ScopePath.scopePath(facet, name).replace(/^\/|\/$/g, ''),
    })))
    : plain(html));
  return new Response(request.method === 'HEAD' ? null : body(), {
    status: scope ? 200 : failed ? 503 : 404,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': scope ? 'public, max-age=300' : 'no-store',
    },
  });
}

/**
 * /@<username>. An earlier username, a uid or capitals move to the
 * current address, for five minutes at a time: someone may be about to use
 * their one change. Kept out of search engines: members gave their names to
 * other readers, and were never asked about Google.
 */
export async function userPage(request, env, shell = siteShell) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
  const url = new URL(request.url);
  let key = url.pathname.replace(/^\/(@|%40)/i, '').replace(/\/$/, '');
  try { key = decodeURIComponent(key); } catch (err) { /* no such person */ }
  if (!key) return redirect('/');

  let page = null;
  let failed = false;
  try {
    const person = await findPerson(env, key);
    if (person) page = await publicPage(env, person);
  } catch (err) {
    console.error('user page', key, err && err.message);
    failed = true;
  }
  if (page && page.user.username && url.pathname !== UserUrl.href(page.user)) {
    return new Response(null, { status: 302, headers: { location: SITE + UserUrl.href(page.user), 'cache-control': 'public, max-age=300' } });
  }

  const html = await shell();
  return new Response(request.method === 'HEAD' ? null : plain(page ? renderUser(html, page) : html), {
    status: page ? 200 : failed ? 503 : 404,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function renderUser(html, { user, copies }) {
  const title = user.name + ' (@' + user.username + ')';
  const desc = user.bio || user.name + ' 在義守書店的個人主頁' + (copies.length ? '，有 ' + copies.length + ' 本書可索取或購買。' : '。');
  const url = SITE + UserUrl.href(user);
  const image = user.avatar ? API + user.avatar : SITE + '/icons/icon-512.png';

  html = put(html, /<title>[^<]*<\/title>/, '<title>' + esc(title) + ' — 義守書店</title>');
  html = meta(html, 'name', 'description', desc);
  html = meta(html, 'property', 'og:type', 'profile');
  html = meta(html, 'property', 'og:title', title);
  html = meta(html, 'property', 'og:description', desc);
  html = meta(html, 'property', 'og:image', image);
  html = meta(html, 'property', 'og:url', url);
  html = meta(html, 'name', 'twitter:title', title);
  html = meta(html, 'name', 'twitter:description', desc);
  html = meta(html, 'name', 'twitter:image', image);
  // The app draws the page itself; until then, not the catalogue.
  html = put(html, '<div id="browse-view">', '<div id="browse-view" hidden>');
  return put(html, '<div id="market-view" hidden></div>',
    '<div id="market-view"><div class="mk"><h1>' + esc(user.name) + '</h1></div></div>');
}

/* Permanent, but not for ever: an address can move again if a later import
 * tells two books apart, and browsers keep a bare 301 indefinitely. */
function redirect(to, seconds = 86400) {
  return new Response(null, { status: 301, headers: { location: SITE + to, 'cache-control': 'public, max-age=' + seconds } });
}

const plain = (html) => put(html, '</head>', '<meta name="robots" content="noindex" />\n  </head>');

/** Replaces one known piece of index.html, leaving the page as it was if it is gone. */
function put(html, find, by) {
  return html.replace(find, () => by);
}

function meta(html, attr, name, value) {
  return put(html, new RegExp('<meta ' + attr + '="' + name + '" content="[^"]*" ?/?>'),
    '<meta ' + attr + '="' + name + '" content="' + esc(value) + '" />');
}

export function render(html, book) {
  const { row } = book;
  const title = BookUrl.titleOf(row) || '無題';
  const full = title + (row.subtitle ? '：' + row.subtitle : '');
  const by = [row.authors, row.publisher, row.year].filter(Boolean).join(' · ');
  const isbn = row.show_isbn || BookUrl.isbnOf(row);
  const desc = [by, isbn && 'ISBN ' + isbn, '在義守書店查看資料、購買或轉讓二手書。'].filter(Boolean).join('。').replace(/。。/g, '。');
  const url = SITE + BookUrl.at(book.path);
  const image = /^https:\/\//.test(row.cover || '') ? row.cover : SITE + '/icons/icon-512.png';

  html = put(html, /<title>[^<]*<\/title>/, '<title>' + esc(title) + ' — 義守書店</title>');
  html = meta(html, 'name', 'description', desc);
  html = meta(html, 'property', 'og:type', 'book');
  html = meta(html, 'property', 'og:title', full);
  html = meta(html, 'property', 'og:description', desc);
  html = meta(html, 'property', 'og:image', image);
  html = meta(html, 'property', 'og:url', url);
  html = meta(html, 'name', 'twitter:title', full);
  html = meta(html, 'name', 'twitter:description', desc);
  html = meta(html, 'name', 'twitter:image', image);
  html = put(html, '</head>',
    '<link rel="canonical" href="' + esc(url) + '" />\n' +
    '    <script type="application/ld+json">' + embed(schemaOrg(book, full, url)) + '</script>\n  </head>');

  // What a crawler that runs no scripts reads. The app replaces it at once.
  html = put(html, '<div id="browse-view">', '<div id="browse-view" hidden>');
  html = put(html, '<div id="detail-view" hidden></div>',
    '<div id="detail-view"><div class="detail"><h1>' + esc(title) + '</h1>' +
      (row.subtitle ? '<p class="sub">' + esc(row.subtitle) + '</p>' : '') +
      (by ? '<p class="byline">' + esc(by) + '</p>' : '') +
      (row.isbns || []).map((e) => '<p>' + esc(e.format) + (e.isbn ? ' ISBN ' + e.isbn : '') + '</p>').join('') +
      (book.siblings.length
        ? '<ul class="siblings">' + book.siblings.map((s) =>
          '<li><a href="' + esc(BookUrl.at(s.path)) + '">' + esc(BookUrl.titleOf(s)) + '</a></li>').join('') + '</ul>'
        : '') +
      '</div></div>\n      <script type="application/json" id="book-data">' + embed(book) + '</script>');
  return html;
}

function schemaOrg({ row }, name, url) {
  const authors = AuthorNames.names(row.authors);
  return {
    '@context': 'https://schema.org',
    '@type': 'Book',
    '@id': url,
    url,
    name,
    ...(authors.length ? { author: authors.map((a) => ({ '@type': 'Person', name: a })) } : {}),
    ...(row.publisher ? { publisher: { '@type': 'Organization', name: row.publisher } } : {}),
    ...(row.year ? { datePublished: String(row.year) } : {}),
    ...(row.show_isbn || BookUrl.isbnOf(row) ? { isbn: row.show_isbn || row.isbn } : {}),
    ...(row.language && row.language !== 'und' ? { inLanguage: row.language } : {}),
    ...(/^https:\/\//.test(row.cover || '') ? { image: row.cover } : {}),
  };
}
