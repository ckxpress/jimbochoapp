'use strict';

/**
 * The page of one publisher, author, category, year or language: its first
 * books and the way to the rest. tools/build-pages.js writes the last three as
 * files; publishers and authors, of which there are far more, are drawn by the
 * Worker when someone opens one (workers/search/page.js).
 *
 * Bundled into the Worker, so nothing here may use Node.
 */

const BookUrl = require('../../site/book-url.js');
const { SCOPE_DIR } = require('../../site/scope-path.js');

const ORIGIN = 'https://justbooks.store';

/* Which facets earn a page.
 *
 * `dataset` and `source` are which import a record came from — plumbing, of
 * interest to nobody searching for a book. `availability` and `identifier`
 * are states, not subjects. Publishing those would be ~160 pages competing
 * with the ones that matter for the same crawl budget. */
const FACETS = {
  publisher: { dir: SCOPE_DIR.publisher, label: '出版者', en: 'publisher' },
  author: { dir: SCOPE_DIR.author, label: '作者', en: 'author' },
  classification: { dir: SCOPE_DIR.classification, label: '類別', en: 'category' },
  year: { dir: SCOPE_DIR.year, label: '出版年份', en: 'year' },
  language: { dir: SCOPE_DIR.language, label: '語言', en: 'language' },
};
for (const [facet, spec] of Object.entries(FACETS)) {
  // SCOPE_DIR is what the app builds its links from; if a directory name is
  // ever changed in one place only, every one of those links 404s silently.
  if (!spec.dir) throw new Error('site/scope-path.js has no directory for ' + facet);
}

const esc = (s) => String(s === null || s === undefined ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const href = (p) => '/' + p.split('/').map(encodeURIComponent).join('/') + '/';

/* `values` is one value of the facet, or every spelling of a publisher. */
function appLink(facet, values) {
  return '/#/?' + facet + '=' + encodeURIComponent([].concat(values).join('|'));
}

function authorsOf(row) {
  const a = row.authors;
  if (!a) return '';
  if (Array.isArray(a)) return a.map((x) => (x && x.name) || x).filter(Boolean).join('、');
  return String(a);
}

function describe(scope, name) {
  const years = scope.rows.map((r) => r.year).filter((y) => typeof y === 'number');
  const span = years.length
    ? Math.min(...years) + '–' + Math.max(...years)
    : '';
  const titles = [...new Set(scope.rows.map((r) => r.title).filter(Boolean))].slice(0, 3);
  return [
    name + '：義守書店收錄 ' + scope.total.toLocaleString('en-US') + ' 種書刊',
    span ? '出版年份 ' + span : '',
    titles.length ? '包括《' + titles.join('》、《') + '》' : '',
  ].filter(Boolean).join('，') + '。';
}

/* The app's generated cover, reproduced so a book without artwork reads as a
 * book rather than as a failed image. Same hash and the same two stops as
 * fallbackCover() in site/app.js — if that changes, this should follow. */
function hue(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return h % 360;
}

/* A card as card() in site/app.js draws it, without its buttons. The app puts
 * its own in place of these, from #scope-rows. */
function bookItem(row) {
  const title = row.title || '無題';
  const meta = [authorsOf(row), row.publisher, row.year, row.show_isbn || row.isbn]
    .filter(Boolean).join(' · ');
  const h = hue(row.id || title);
  return '<article class="card"><div class="cover">' +
    '<div class="cover-fallback" style="background:linear-gradient(150deg,hsl(' +
      h + ' 42% 42%),hsl(' + ((h + 38) % 360) + ' 38% 28%))"><div class="ft">' + esc(title) + '</div></div>' +
    (row.cover ? '<img class="ready" src="' + esc(row.cover) + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">' : '') +
    '</div><div class="card-body"><h3 class="card-title"><a class="card-link" href="' + esc(BookUrl.href(row)) + '">' +
    esc(title) + '</a></h3>' +
    (meta ? '<p class="card-meta">' + esc(meta) + '</p>' : '') +
    (row.format ? '<p class="card-format">' + esc([row.format, row.edition].filter(Boolean).join(' · ')) + '</p>' : '') +
    '</div></article>';
}

/* schema.org, so a result can carry the count and the publisher rather than
   a bare title. ItemList is the honest type: this is a listing page, not one
   book's page. */
function jsonLd(scope, name, url) {
  return JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: '義守書店', item: ORIGIN + '/' },
          { '@type': 'ListItem', position: 2, name: scope.spec.label, item: ORIGIN + '/browse/' },
          { '@type': 'ListItem', position: 3, name: name, item: url },
        ],
      },
      {
        '@type': 'ItemList',
        name: name,
        numberOfItems: scope.total,
        itemListElement: scope.rows.slice(0, 60).map((r, i) => ({
          '@type': 'ListItem',
          position: i + 1,
          item: {
            '@type': 'Book',
            name: r.title || '',
            url: ORIGIN + BookUrl.href(r),
            ...(authorsOf(r) ? { author: { '@type': 'Person', name: authorsOf(r) } } : {}),
            ...(r.publisher ? { publisher: { '@type': 'Organization', name: r.publisher } } : {}),
            ...(r.isbn ? { isbn: r.isbn } : {}),
            ...(r.year ? { datePublished: String(r.year) } : {}),
          },
        })),
      },
    ],
  });
}

/* Every page here is the app itself with its content already in it, the way the
 * Worker writes a book into the page at /isbn/ (workers/search/page.js), so it
 * has the same top bar and look as the rest of the site. publish-dir.sh stamps
 * the script addresses.
 *
 * `parts` are [find, replacement] pairs. A piece that is no longer in
 * index.html stops the deploy rather than publishing a page without it. */
function appPage(shell, { title, name, desc, url, head }, parts) {
  let html = shell;
  const put = (find, by) => {
    const next = html.replace(find, () => by);
    if (next === html) throw new Error('site/index.html has changed: cannot find ' + find);
    html = next;
  };
  const meta = (attr, key, value) => put(
    new RegExp('<meta ' + attr + '="' + key + '" content="[^"]*" ?/?>'),
    '<meta ' + attr + '="' + key + '" content="' + esc(value) + '" />');

  put(/<title>[^<]*<\/title>/, '<title>' + esc(title) + '</title>\n    <link rel="canonical" href="' + esc(url) + '" />' + (head || ''));
  meta('name', 'description', desc);
  meta('property', 'og:title', name);
  meta('property', 'og:description', desc);
  meta('property', 'og:url', url);
  meta('name', 'twitter:title', name);
  meta('name', 'twitter:description', desc);
  put('<div id="browse-view">', '<div id="browse-view" hidden>');
  for (const [find, by] of parts) put(find, by);
  return html;
}

/* JSON inside a script element: "<" could close it early. */
const inScript = (json) => json.replace(/</g, '\\u003c');

/* An author's books are on numbered pages, `scope.page` of `scope.pages`. The
 * rest are a filter in the app, which has none for authors. */
function page(shell, scope, name, siblings) {
  const numbered = scope.pages > 1;
  const at = (n) => href(scope.dir) + (n > 1 ? '?page=' + n : '');
  const url = ORIGIN + at(scope.page || 1);
  const all = esc(scope.facet === 'author' ? '/#/?q=' + encodeURIComponent(name) : appLink(scope.facet, scope.names || scope.value));
  const shown = Math.min(scope.rows.length, scope.total);
  const turn = (n, text) => (n >= 1 && n <= scope.pages ? '<a class="btn" href="' + esc(at(n)) + '">' + text + '</a>' : '');
  const which = numbered ? '，第 ' + scope.page + ' 頁，共 ' + scope.pages + ' 頁' : shown < scope.total ? '，以下為首 ' + shown + ' 筆' : '';
  const more = numbered
    ? [turn(scope.page - 1, '上一頁'), turn(scope.page + 1, '下一頁')].filter(Boolean).join(' ')
    : shown < scope.total ? '<a class="btn" href="' + all + '">顯示全部 ' + scope.total.toLocaleString('en-US') + ' 筆</a>' : '';

  const body = '<div id="scope-view">\n' +
    '<div class="browse-head"><a class="btn to-filters" href="' + all + '">篩選</a>' +
    '<a class="btn on" href="/browse/">瀏覽</a>' +
    '<p class="count"><strong>' + scope.total.toLocaleString('en-US') + '</strong> 筆書目' + which + '</p></div>\n' +
    '<h1>' + esc(name) + ' <small>' + esc(scope.spec.label) + '</small></h1>\n' +
    '<div class="grid">\n' + scope.rows.map(bookItem).join('\n') + '\n</div>\n' +
    (more ? '<p class="scope-more">' + more + '</p>\n' : '') +
    (siblings.length
      ? '<nav class="scope-near"><h2>其他' + esc(scope.spec.label) + '</h2>\n' +
        siblings.map((s) => '<a href="' + esc(href(s.dir)) + '">' + esc(s.name) + '</a>').join('\n') +
        '\n</nav>\n'
      : '') +
    '<script type="application/json" id="scope-rows">' + inScript(JSON.stringify(scope.rows)) + '</script>\n</div>';

  return appPage(shell, {
    title: name + (scope.page > 1 ? '（第 ' + scope.page + ' 頁）' : '') + ' — 義守書店 justbooks.store',
    name,
    desc: describe(scope, name),
    url,
    head: '\n    <script type="application/ld+json">' + inScript(jsonLd(scope, name, url)) + '</script>',
  }, [['<div id="scope-view" hidden></div>', body]]);
}

module.exports = { ORIGIN, FACETS, esc, href, appLink, appPage, page };
