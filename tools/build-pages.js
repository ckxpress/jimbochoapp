#!/usr/bin/env node
/**
 * A real page per browsable scope, so the catalogue has addresses.
 *
 * Why this exists: on 24 Nov 2026 Google had indexed exactly one URL of this
 * site. Search Console's live test confirmed Googlebot does render the app —
 * covers, titles, the live count, all present — so rendering was never the
 * problem. Addressing was. The app routes on the URL hash, and a fragment is
 * not a separate URL, so 448,000 books and 766 scopes were one result that
 * could only ever match the word "jimbocho".
 *
 * Each page here carries its scope's first 60 books as ordinary HTML — title,
 * author, publisher, year, cover — with the title and description in the
 * markup rather than fetched afterwards. Google need not boot a browser to
 * read them, which at this many pages is the difference between being crawled
 * and being crawled eventually.
 *
 * These are generated into the publish directory and never committed. They
 * are derivable from site/data/page/*.json and the manifest, both of which
 * are in git, and ~600 files of regenerated HTML every week is exactly the
 * kind of thing site/data/books.db was kept out of history for.
 *
 * Usage: node tools/build-pages.js <dest>        (default _site)
 */

const fs = require('fs');
const path = require('path');
/* One implementation of the slug, shared with the app so a link in the
   catalogue and the file this writes cannot disagree. */
const zlib = require('zlib');
const BookUrl = require('../site/book-url.js');
const { editions, readCatalogue } = require('./lib/editions.js');
const { FACET_LIMIT } = require('../site/schema.js');
const { scopeSlug, scopePath, isPlaceholder } = require('../site/scope-path.js');
const { ORIGIN, FACETS, esc, href, appLink, appPage, page } = require('./lib/scope-page.js');

const ROOT = path.join(__dirname, '..');
const DEST = path.resolve(process.argv[2] || path.join(ROOT, '_site'));

/* A scope with four books in it is a page with nothing to say, and a few
 * hundred of those is how a site teaches a crawler that its pages are not
 * worth fetching. */
const MIN_BOOKS = 5;

/* Values that name the absence of a value. A page titled "[出版者不詳]"
 * describes nothing anyone searches for, and "未標示語言" groups books whose
 * only shared property is a gap in the record. They stay browsable in the
 * app; they do not get an address of their own. See isPlaceholder(). */

/* Publishers with this many books are listed under 瀏覽. All of them would be
 * tens of thousands of names. */
const BROWSE_MIN = 200;

/* Set once the Worker draws /publisher/ (publish-dir.sh asks): no files for
 * them then, and a page for each rather than for the few hundred largest. */
const PUBLISHER_PAGES = process.env.PUBLISHER_PAGES === '1';

/* The same for authors, who have no files in any case. */
const AUTHOR_PAGES = process.env.AUTHOR_PAGES === '1';
const BROWSE_MIN_AUTHOR = 100;

const LANGUAGES = {
  zh: '中文', en: '英文', ja: '日文', ko: '韓文', fr: '法文', de: '德文',
  es: '西班牙文', vi: '越南文', th: '泰文', id: '印尼文', und: '未標示語言',
};

/* ------------------------------------------------------------- scope set */

/* Every record of the catalogue, from the shards in git, sorted into books.
 * `isbns` have a page at /isbn/<isbn>; `volumes` are the ids of the later
 * volumes of a set, which share their ISBN with that page and are not on it.
 * `unnamed` are the ids whose page is at /isbn/na<number>: the record that
 * represents each of those volumes, and every book without an ISBN. Formats
 * of a book that move to its paperback's page are in neither. */
function catalogue(manifest) {
  const byIsbn = new Map();
  const unnamed = [];
  for (const ds of manifest.datasets) {
    for (const file of ds.files.index) {
      for (const row of JSON.parse(fs.readFileSync(path.join(ROOT, 'site', 'data', file), 'utf8'))) {
        const isbn = BookUrl.isbnOf(row);
        if (!isbn) { unnamed.push(row.id); continue; }
        if (!byIsbn.has(isbn)) byIsbn.set(isbn, []);
        byIsbn.get(isbn).push(row);
      }
    }
  }
  const { leads } = editions(readCatalogue(manifest));
  const moves = (id) => leads.has(id) && leads.get(id) !== id;
  const volumes = new Set();
  const isbns = [];
  for (const [isbn, rows] of byIsbn) {
    const [first, ...others] = BookUrl.books(rows);
    if (!moves(first[0].id)) isbns.push(isbn);
    for (const book of others) {
      unnamed.push(book[0].id);
      for (const row of book) volumes.add(row.id);
    }
  }
  return { isbns: isbns.sort(), volumes, unnamed: unnamed.filter((id) => !moves(id)) };
}

/* The keys of those ids. Their numbers are only in the database. Without an
 * answer the site still publishes, and the next deploy lists them. */
async function numberKeys(api, ids) {
  const wanted = new Set(ids);
  const numbers = [];
  try {
    for (let after = 0; after !== null;) {
      const res = await fetch(api + '/api/book-numbers?after=' + after, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const page = await res.json();
      for (const [n, id] of page.numbers) if (wanted.has(id)) numbers.push(n);
      after = page.next;
    }
  } catch (err) {
    console.error('! no book numbers (' + err.message + '): leaving ' +
      ids.length.toLocaleString('en-US') + ' books without an ISBN out of the sitemap');
    return [];
  }
  return numbers.map(BookUrl.numberKey);
}

/* The publishers with a page worth listing, all spellings of each counted
 * together, or null without an answer. */
async function livePublishers(api) {
  try {
    const res = await fetch(api + '/api/publishers?min=' + MIN_BOOKS, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const { publishers } = await res.json();
    if (!publishers.length) throw new Error('none');
    return publishers.map(([name, total, others]) => ({
      facet: 'publisher', value: name, name, names: [name, ...others], spec: FACETS.publisher,
      dir: scopePath('publisher', name).replace(/^\/|\/$/g, ''), total,
    }));
  } catch (err) {
    console.error('! no publishers (' + err.message + '): listing the largest of the last rebuild');
    return null;
  }
}

/* The authors worth listing, or null without an answer. */
async function liveAuthors(api) {
  try {
    const res = await fetch(api + '/api/authors?min=' + MIN_BOOKS, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const { authors } = await res.json();
    if (!authors.length) throw new Error('none');
    return authors.map(([name, total]) => ({
      facet: 'author', value: name, name, spec: FACETS.author,
      dir: scopePath('author', name).replace(/^\/|\/$/g, ''), total,
    }));
  } catch (err) {
    console.error('! no authors (' + err.message + '): leaving them out');
    return null;
  }
}

/* The counts search answers with, as "scope|facet" -> value -> n, or null
 * without an answer: the site then publishes with the counts of its own files.
 * Those lack the books that live only in D1 (tools/d1/outside.js). */
async function liveCounts(api) {
  const counts = new Map();
  try {
    for (let after = 0; after !== null;) {
      const res = await fetch(api + '/api/facet-counts?after=' + after, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const page = await res.json();
      for (const [scope, facet, value, n] of page.counts) {
        const list = scope + '|' + facet;
        if (!counts.has(list)) counts.set(list, new Map());
        counts.get(list).set(value, n);
      }
      after = page.next;
    }
  } catch (err) {
    console.error('! no live counts (' + err.message + '): publishing the counts of the last rebuild');
    return null;
  }
  return counts.has('|dataset') ? counts : null;
}

const wholeCatalogue = (counts) => [...counts.get('|dataset').values()].reduce((a, b) => a + b, 0);

/* Brings one precomputed view up to those counts. `scope` is '' or
 * "<facet>:<value>", as in facet_counts. */
function recount(counts, scope, view) {
  const facet = scope.slice(0, scope.indexOf(':'));
  const total = scope ? (counts.get('|' + facet) || new Map()).get(scope.slice(facet.length + 1)) : wholeCatalogue(counts);
  if (total) view.total = total;
  for (const [key, list] of Object.entries(view.facets || {})) {
    // A facet is never narrowed by itself: see precomputedFacets().
    const within = scope && key !== facet ? scope : '';
    const live = counts.get(within + '|' + key);
    if (!live) continue;
    const values = new Map(list.map((o) => [String(o.v), o.n]));
    for (const [v, n] of live) if (!within || values.has(v)) values.set(v, n);
    view.facets[key] = [...values].map(([v, n]) => ({ v, n })).sort((a, b) => b.n - a.n).slice(0, FACET_LIMIT);
  }
}

/* The same for the files the app fetches: its opening views, one per scope,
 * and the complete lists behind the filter panel's search boxes. */
function recountFiles(manifest, counts) {
  const dir = path.join(DEST, 'data');
  const edit = (file, change) => {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify(change(data) || data));
  };
  for (const [scope, file] of Object.entries(manifest.pages.scopes)) {
    const name = path.join(dir, manifest.pages.dir, file + '.json');
    if (fs.existsSync(name)) edit(name, (view) => recount(counts, scope, view));
  }
  if (manifest.firstPage) {
    edit(path.join(dir, manifest.firstPage.file), (data) => {
      for (const [lang, view] of Object.entries(data.scopes)) recount(counts, lang && 'language:' + lang, view);
    });
  }
  for (const facet of Object.keys((manifest.facetLists || {}).counts || {})) {
    const live = counts.get('|' + facet);
    if (!live) continue;
    edit(path.join(dir, manifest.facetLists.dir, facet + '.json'), (pairs) =>
      [...new Map([...pairs, ...live])].sort((a, b) => b[1] - a[1]));
  }
}

/* Marks those volumes in the precomputed views the app opens with, which
 * otherwise have only the ISBN to link by. Rows from the API know already. */
function markVolumes(manifest, volumes) {
  const dir = path.join(DEST, 'data');
  const files = fs.readdirSync(path.join(dir, manifest.pages.dir)).map((f) => path.join(dir, manifest.pages.dir, f));
  if (manifest.firstPage) files.push(path.join(dir, manifest.firstPage.file));
  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    let hit = false;
    for (const view of [data].concat(Object.values(data.scopes || {}))) {
      if (!Array.isArray(view.rows)) continue;
      for (const row of view.rows) if (volumes.has(row.id)) { row.vol = 1; hit = true; }
    }
    if (hit) fs.writeFileSync(file, JSON.stringify(data));
  }
}

function scopeList(manifest, counts) {
  const seen = new Map();   // slug path -> scope, to catch collisions
  const out = [];

  for (const [key, file] of Object.entries(manifest.pages.scopes)) {
    const facet = key.slice(0, key.indexOf(':'));
    const value = key.slice(key.indexOf(':') + 1);
    const spec = FACETS[facet];
    if (!spec) continue;

    if (isPlaceholder(value)) continue;

    const data = readPage(manifest, file);
    if (!data) continue;
    if (counts) recount(counts, key, data);
    if (data.total < MIN_BOOKS) continue;

    let dir = spec.dir + '/' + scopeSlug(value);
    if (seen.has(dir)) {
      // Two values that differ only in a character the slug drops — real in
      // this catalogue, where publishers appear with and without a colon.
      let n = 2;
      while (seen.has(dir + '-' + n)) n++;
      dir = dir + '-' + n;
    }
    seen.set(dir, key);

    out.push({ facet, value, spec, dir, total: data.total, rows: data.rows || [] });
  }
  return out;
}

function readPage(manifest, file) {
  const p = path.join(ROOT, 'site', 'data', manifest.pages.dir + file + '.json');
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    console.error('  ! unreadable: ' + p + ' — ' + err.message);
    return null;
  }
}

/* --------------------------------------------------------------- display */

function displayName(scope) {
  if (scope.facet === 'language') return LANGUAGES[scope.value] || scope.value;
  if (scope.facet === 'year') return scope.value + ' 年';
  return scope.value;
}

/* ----------------------------------------------------------------- pages */

/* /dataset/<id>/ was a page per import until 22 Dec 2026, listed in the
 * sitemap. A static host cannot redirect, so each address sends its visitor
 * to the index of the pages that remain. */
function movedPage() {
  return '<!doctype html>\n<html lang="zh-Hant-HK">\n<head>\n' +
    '<meta charset="utf-8">\n' +
    '<title>義守書店 justbooks.store</title>\n' +
    '<meta http-equiv="refresh" content="0; url=/browse/">\n' +
    '<link rel="canonical" href="' + ORIGIN + '/browse/">\n' +
    '</head>\n<body><p><a href="/browse/">瀏覽全部分類</a></p></body>\n</html>\n';
}

/* Each name links to its scope page; data-filter is the same scope as a
 * filter, which app.js opens for a reader in place of it. */
function indexPage(shell, groups, books) {
  const total = Object.values(groups).reduce((n, g) => n + g.length, 0);
  const body = Object.entries(groups).map(([facet, list]) => {
    const spec = FACETS[facet];
    return '<section><h2 id="' + spec.en + '">' + esc(spec.label) +
      ' <small>' + list.length + '</small></h2>\n<ul>\n' +
      list.map((s) => '<li><a href="' + esc(href(s.dir)) + '"' +
        // The app has no filter for authors: their pages have all their books.
        (facet === 'author' ? '' : ' data-filter="' + esc(appLink(s.facet, s.names || s.value)) + '"') + '>' +
        esc(s.name) + '</a> <span class="n">' + s.total.toLocaleString('en-US') + '</span></li>').join('\n') +
      '\n</ul></section>';
  }).join('\n');

  const title = '瀏覽全部分類 — 義守書店 justbooks.store';
  const desc = '義守書店的 ' + total + ' 個書刊分類：按出版者、' + (groups.author ? '作者、' : '') + '類別、出版年份及語言瀏覽香港及臺灣書目。';
  return appPage(shell, { title, name: title, desc, url: ORIGIN + '/browse/' }, [
    ['<div id="scopes-view" hidden>', '<div id="scopes-view">'],
    ['<p class="count" id="scopes-count"></p>',
      '<p class="count" id="scopes-count">共 <strong>' + books.toLocaleString('en-US') + '</strong> 筆書目</p>'],
    ['<div id="scopes"></div>', '<div id="scopes">\n<h1 class="sr-only">瀏覽全部分類</h1>\n' + body + '\n</div>'],
  ]);
}

/* ------------------------------------------------------------------ main */

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'site', 'data', 'manifest.json'), 'utf8'));

  if (!manifest.pages || !manifest.pages.scopes) {
    throw new Error('manifest has no pages.scopes — run npm run build:db first');
  }

  const { isbns, volumes, unnamed } = catalogue(manifest);
  markVolumes(manifest, volumes);

  const counts = await liveCounts(manifest.api);
  if (counts) {
    recountFiles(manifest, counts);
    manifest.totalBooks = wholeCatalogue(counts);
  }
  const scopes = scopeList(manifest, counts);
  for (const s of scopes) for (const row of s.rows) if (volumes.has(row.id)) row.vol = 1;
  for (const s of scopes) s.name = displayName(s);

  const publishers = PUBLISHER_PAGES ? await livePublishers(manifest.api) : null;
  const authors = AUTHOR_PAGES ? await liveAuthors(manifest.api) : null;
  const listed = (publishers ? publishers.filter((p) => p.total >= BROWSE_MIN) : scopes.filter((s) => s.facet === 'publisher'))
    .concat((authors || []).filter((a) => a.total >= BROWSE_MIN_AUTHOR), scopes.filter((s) => s.facet !== 'publisher'));

  const groups = {};
  for (const s of listed) (groups[s.facet] = groups[s.facet] || []).push(s);
  for (const list of Object.values(groups)) {
    list.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, 'zh-Hant'));
  }

  fs.mkdirSync(path.join(DEST, 'browse'), { recursive: true });
  const shell = fs.readFileSync(path.join(ROOT, 'site', 'index.html'), 'utf8');

  let written = 0;
  for (const s of scopes) {
    if (PUBLISHER_PAGES && s.facet === 'publisher') continue;
    // Crawl paths between siblings, so no page is reachable only from the
    // index: the six nearest by size, which keeps a small publisher next to
    // other small publishers rather than orphaned under the giants.
    const peers = groups[s.facet];
    const at = peers.indexOf(s);
    const siblings = peers.slice(Math.max(0, at - 3), at)
      .concat(peers.slice(at + 1, at + 4));

    const dir = path.join(DEST, s.dir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), page(shell, s, s.name, siblings));
    written++;
  }

  fs.writeFileSync(path.join(DEST, 'browse', 'index.html'), indexPage(shell, groups, manifest.totalBooks));
  for (const ds of manifest.datasets) {
    const dir = path.join(DEST, 'dataset', scopeSlug(ds.id));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), movedPage());
  }
  written++;

  const urls = [ORIGIN + '/', ORIGIN + '/browse/', ORIGIN + '/privacy']
    .concat(listed.filter((s) => s.facet !== 'author' && (!publishers || s.facet !== 'publisher')).map((s) => ORIGIN + href(s.dir)));
  fs.writeFileSync(path.join(DEST, 'sitemap-pages.xml'), sitemap(urls));

  // Books only once the Worker answers for them (publish-dir.sh asks): until
  // then GitHub Pages serves each with status 404, and listing 347,000 of
  // those is how a site teaches a crawler to stop asking.
  const maps = ['sitemap-pages.xml'];
  if (publishers) {
    fs.writeFileSync(path.join(DEST, 'sitemap-publishers.xml'),
      sitemap(publishers.slice(0, SITEMAP_MAX).map((p) => ORIGIN + href(p.dir))));
    maps.push('sitemap-publishers.xml');
  }
  if (authors) {
    authors.sort((a, b) => b.total - a.total);
    for (let i = 0; i < authors.length; i += SITEMAP_MAX) {
      const name = 'sitemap-authors-' + (i / SITEMAP_MAX + 1) + '.xml';
      fs.writeFileSync(path.join(DEST, name), sitemap(authors.slice(i, i + SITEMAP_MAX).map((a) => ORIGIN + href(a.dir))));
      maps.push(name);
    }
  }
  let keys = [];
  if (process.env.BOOK_PAGES === '1') {
    keys = isbns.concat(await numberKeys(manifest.api, unnamed));
    for (let i = 0; i < keys.length; i += SITEMAP_MAX) {
      const name = 'sitemap-books-' + (i / SITEMAP_MAX + 1) + '.xml.gz';
      const part = keys.slice(i, i + SITEMAP_MAX).map((key) => ORIGIN + BookUrl.at(key));
      fs.writeFileSync(path.join(DEST, name), zlib.gzipSync(sitemap(part)));
      maps.push(name);
    }
  }
  fs.writeFileSync(path.join(DEST, 'sitemap.xml'), sitemapIndex(maps));

  console.log('  ' + written.toLocaleString('en-US') + ' pages → ' + DEST);
  for (const [facet, list] of Object.entries(groups)) {
    console.log('    ' + FACETS[facet].label.padEnd(6) + String(list.length).padStart(5));
  }
  console.log('  sitemap.xml: ' + urls.length.toLocaleString('en-US') + ' pages, ' +
    (keys.length ? keys.length.toLocaleString('en-US') + ' books, ' +
      (keys.length - isbns.length).toLocaleString('en-US') + ' of them by number' : 'no books'));
}

// The protocol's own limit on one sitemap file.
const SITEMAP_MAX = 50000;

function sitemapIndex(names) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!-- Generated by tools/build-pages.js. Do not edit. -->\n' +
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    names.map((n) => '  <sitemap><loc>' + ORIGIN + '/' + n + '</loc></sitemap>').join('\n') +
    '\n</sitemapindex>\n';
}

function sitemap(urls) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!-- Generated by tools/build-pages.js. Do not edit. -->\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map((u) => '  <url><loc>' + esc(u) + '</loc></url>').join('\n') +
    '\n</urlset>\n';
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
