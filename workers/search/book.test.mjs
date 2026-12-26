// Book addresses: which records share a page, what each address answers, and
// the page itself. Real SQLite, real schema. Run: npm run test:books
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from './index.js';
import { bookPage } from './page.js';
import { sameBookIds } from './book.js';
import zlib from 'node:zlib';
import BookUrl from '../../site/book-url.js';
import BookFormat from '../../tools/lib/format.js';
import docCodec from '../../tools/lib/doc-codec.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
globalThis.caches = { default: { match: async () => null, put: async () => {} } };
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');

const db = new DatabaseSync(':memory:');
for (const f of ['schema.sql', 'migrate.sql', 'indexes.sql', 'marketplace.sql']) db.exec(read('tools', 'd1', f));

const stmt = (sql, params) => ({
  bind: (...p) => stmt(sql, p),
  all: async () => ({ results: db.prepare(sql).all(...params), meta: { rows_read: 0 } }),
  first: async (col) => {
    const row = db.prepare(sql).get(...params);
    return !row ? null : col === undefined ? row : row[col];
  },
});
const env = { DB: { prepare: (sql) => stmt(sql, []), batch: (list) => Promise.all(list.map((s) => s.all())) } };

let rowid = 0;
function add(id, isbn, title, more = {}) {
  const r = { subtitle: '', parallel_title: '', authors: '', publisher: '', year: 2025, classification: '', series: '', cover: '', price: null, currency: '', ...more };
  db.prepare(`INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, subtitle, parallel_title, authors, publisher, year, isbn, classification, language, series, ref, src, price, currency, cover)
    VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 'zh', ?, '', 0, ?, ?, ?)`)
    .run(++rowid, id, id.split(':')[0], title, title, r.subtitle, r.parallel_title, r.authors, r.publisher, r.year, isbn, r.classification, r.series, r.price, r.currency, r.cover);
}

// One book, three records, no two titles alike.
add('ncl-nbinet:9786267792230', '9786267792230', '徹底的信仰,根本的療癒', { authors: '楊定一', cover: 'https://books.google.com/c?a=1&b=2' });
add('ncl-nbinet:9786267792230-2', '9786267792230', '徹底的信仰, 根本的療癒');
add('ncl-2026:9786267792230', '9786267792230', '徹底的信仰,根本的療癒= Radical faith', { price: 600, currency: 'TWD', classification: '心理勵志' });
// A set: two volumes registered under one ISBN, and a shop's record of it.
add('3ook:0xabc', '9789888317851', '茶葉全書');
add('hkpl-2017:2017-2', '9789888317851', '茶葉全書. 下');
add('hkpl-2017:2017-1', '9789888317851', '茶葉全書. 上');
// No ISBN; an id needing encoding; a title out to break the page.
add('ncl-holdings:005345438', '', '舊書');
add('ncl-nbinet:古文字-2013', '', '</script><b>"$&"</b>');
add('hkpl-2025:1', '9789620701238', '香港文學史');
add('open-library:OL26836265M', '9780735211292', 'Atomic Habits', { authors: 'James Clear, Someone Else', publisher: 'Avery', year: 2018 });
db.exec("INSERT INTO facet_counts VALUES ('', 'dataset', 'ncl-2026', 9), ('language:en', 'year', '2018', 1)");
db.exec(read('tools', 'd1', 'book-numbers.sql'));

let failures = 0;
function check(name, ok, got) {
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok ? '' : '\n       got ' + JSON.stringify(got)));
}
const shell = async () => read('site', 'index.html');
const get = async (p, method) => {
  const res = await bookPage(new Request('https://justbooks.store' + p, { method: method || 'GET' }), env, shell);
  return { status: res.status, to: res.headers.get('location'), html: await res.text() };
};
const api = async (p) => (await worker.fetch(new Request('https://api.test' + p), env, { waitUntil() {} })).json();
const number = (id) => db.prepare('SELECT n FROM book_numbers WHERE id = ?').get(id)?.n;
const at = (p) => 'https://justbooks.store' + BookUrl.at(p);

/* ---- one page per book */
let d = await api('/api/record?key=9786267792230');
check('records of one ISBN are one book', d.same.length === 3 && d.siblings.length === 0, d);
check('the registry record represents it', d.row.id === 'ncl-2026:9786267792230', d.row);
check('filled in from the others', d.row.authors === '楊定一' && d.row.price === 600 && !!d.row.cover, d.row);
d = await api('/api/record?key=ncl-nbinet:9786267792230-2');
check('any of its records leads to the same address', d.path === '9786267792230', d.path);

d = await api('/api/record?key=9789888317851');
check('a set: the first volume has the ISBN', d.row.id === 'hkpl-2017:2017-1', d.row);
check('and the unnumbered record of the set', d.same.length === 2 && d.same[1].id === '3ook:0xabc', d.same);
const vol2 = BookUrl.numberKey(number('hkpl-2017:2017-2'));
check('the other volume has its own number', d.siblings.length === 1 && d.siblings[0].path === vol2, d.siblings);
d = await api('/api/record?key=' + vol2);
check('which opens it, and links back', d.row.id === 'hkpl-2017:2017-2' && d.siblings[0].path === '9789888317851', d);

/* ---- numbers */
check('no number where the ISBN is enough', number('hkpl-2025:1') === undefined);
const before = number('ncl-holdings:005345438');
db.exec("DELETE FROM books WHERE id = 'ncl-nbinet:9786267792230-2'");
add('ncl-holdings:new', '', '新紀錄');
db.exec(read('tools', 'd1', 'book-numbers.sql'));
check('numbers stay put when run again', number('ncl-holdings:005345438') === before);
check('and are not reused', number('ncl-holdings:new') === Math.max(...db.prepare('SELECT n FROM book_numbers').all().map((r) => r.n)));

d = await api('/api/book-numbers');
check('the sitemap can list the numbers', d.next === null && d.numbers.some(([n, id]) => n === before && id === 'ncl-holdings:005345438'), d);
d = await api('/api/book-numbers?after=' + before);
check('from any point on', d.numbers.length > 0 && d.numbers.every(([n]) => n > before), d);

/* ---- search rows */
d = await api('/api/search?ids=hkpl-2025:1,hkpl-2017:2017-2,ncl-holdings:005345438,hkpl-2017:2017-1&held=off');
const paths = Object.fromEntries(d.rows.map((r) => [r.id, r.path]));
check('search results carry their address', paths['hkpl-2025:1'] === '9789620701238' &&
  paths['hkpl-2017:2017-2'] === vol2 && paths['hkpl-2017:2017-1'] === '9789888317851' &&
  paths['ncl-holdings:005345438'] === BookUrl.numberKey(before), paths);

/* ---- formats */
const f = (row, doc) => BookFormat.of(row, doc);
const tw = (binding, kind) => ({ notes: (kind ? kind + '；' : '') + '分級：普遍級；裝訂：' + binding + '；出版形式：單行本' });
check('Taiwan says it in 裝訂', f({}, tw('平裝')) === '紙本' && f({}, tw('EPUB', '數位平台電子書')) === 'EPUB' &&
  f({}, tw('PDF', '數位平台電子書 (EPS)')) === 'PDF' && f({}, tw('線上有聲書(MP3)', '有聲出版品')) === '有聲書' &&
  f({}, tw('HTML', '數位平台電子書')) === '電子書' && f({}, tw('平裝附MP3光碟')) === '紙本');
check('the word after the ISBN the record goes by', f({ isbn: '9789888417643' }, { physical: { raw: '21 厘米 28, 240 頁' }, isbns: [
  { isbn13: '9789888417650', qualifier: '平裝' }, { isbn13: '9789888417643', qualifier: '電子版' }] }) === '電子書' &&
  f({ isbn: '9786263335417' }, { isbns: [{ isbn13: '9786263335417', qualifier: 'electronic bk. ; PDF' }] }) === 'PDF');
check('or how it is described', f({}, { physical: { raw: '188 p. : ill. ; 30 cm. + 1 CD' } }) === '紙本' &&
  f({}, { physical: { raw: '1張DVD(約129分) : 有聲, 彩色 ; 4 3/4吋' } }) === '光碟' &&
  f({}, { physical: { raw: '1 online resource (33 pages)' } }) === '電子書');
check('3ook.com sells ebooks', f({ dataset: '3ook', title: '離' }, {}) === '電子書');
check('no guess where nothing is said', f({ title: "People's Republic" }, { notes: '主題：Dialogues (Plato)、Republic (Plato)' }) === '' && f({}, null) === '');

const doc = (id, rec) => db.prepare('INSERT INTO docs (rowid, hash, doc) SELECT rowid, ?, ? FROM books WHERE id = ?')
  .run('x', zlib.deflateRawSync(Buffer.from(JSON.stringify(docCodec.encodeDoc(rec)))), id);
add('ncl-2024:9786269836222', '9786269836222', '不明白');
add('ncl-holdings:005340114', '9786269836222', '不明白');
add('ncl-2024:9786269836239', '9786269836239', '不明白');
add('3ook:0xdef', '9786269836239', '不明白');
add('3ook:0x123', '9789620701238', '香港文學史');
const formats = async () => Object.fromEntries((await api('/api/search?ids=ncl-2024:9786269836222,ncl-holdings:005340114,ncl-2024:9786269836239,3ook:0xdef,3ook:0x123,hkpl-2025:1,open-library:OL26836265M')).rows.map((r) => [r.id, r.format]));
let got = await formats();
check('no details loaded: rows still come, as paper unless an ebook shop\'s', Object.keys(got).length === 7 && got['ncl-2024:9786269836222'] === '紙本' && got['3ook:0xdef'] === '電子書', got);
db.exec(read('tools', 'd1', 'docs.sql'));
doc('ncl-2024:9786269836222', tw('平裝'));
doc('ncl-holdings:005340114', { notes: '國圖入藏年度：2024' });
doc('ncl-2024:9786269836239', tw('EPUB', '數位平台電子書 (EPS)'));
doc('3ook:0xdef', {});
doc('3ook:0x123', {});
doc('hkpl-2025:1', { notes: '內容以簡體字排版' });
got = await formats();
check('search rows say paper or EPUB', got['ncl-2024:9786269836222'] === '紙本' && got['ncl-2024:9786269836239'] === 'EPUB', got);
check('a record that does not say takes it from its ISBN', got['ncl-holdings:005340114'] === '紙本' && got['3ook:0xdef'] === 'EPUB', got);
check('but not from an ebook shop listing the printed ISBN', got['hkpl-2025:1'] === '紙本' && got['3ook:0x123'] === '電子書', got);
check('what does not say is paper', got['open-library:OL26836265M'] === '紙本', got);
d = await api('/api/record?key=9786269836239');
check('the book page has it too', d.row.format === 'EPUB', d.row);

/* ---- one book in several formats, each with an ISBN (tools/d1/editions.sql) */
db.exec(read('tools', 'd1', 'editions.sql'));
db.exec(`INSERT INTO editions VALUES ('ncl-2024:9786269836222', 'ncl-2024:9786269836222'), ('ncl-2024:9786269836239', 'ncl-2024:9786269836222');
  INSERT INTO other_isbns VALUES ('9786269836246', 'ncl-2024:9786269836222')`);
db.prepare('UPDATE books SET cover = ? WHERE id = ?').run('https://c/epub.jpg', 'ncl-2024:9786269836239');
for (const id of ['ncl-2024:9786269836222', 'ncl-holdings:005340114', 'ncl-2024:9786269836239', '3ook:0xdef']) {
  const row = db.prepare('SELECT rowid, isbn FROM books WHERE id = ?').get(id);
  db.prepare('INSERT INTO books_fts (rowid, search) VALUES (?, ?)').run(row.rowid, '不 明 白 ' + row.isbn);
}
const find = (q) => api('/api/search?facets=0&q=' + encodeURIComponent(q));
d = await find('"不" AND "明" AND "白"*');
check('a search lists the book once, as the paperback', d.rows.length === 1 && d.rows[0].id === 'ncl-2024:9786269836222' &&
  d.rows[0].show_isbn === '9786269836222' && d.rows[0].format === '紙本', d.rows);
check('with every record of it, and the cover another format has', d.rows[0].ids.length === 4 && d.rows[0].cover === 'https://c/epub.jpg', d.rows[0]);
check('one book is counted, and four records passed', d.total === 1 && d.taken === 4, d);
d = await api('/api/search?facets=0&limit=1&q=' + encodeURIComponent('"不"'));
check('a page moves on by records', d.rows.length === 1 && d.taken === 1 && d.total === 4, d);
for (const q of ['"9786269836222"*', '"9786269836239"*', '"9786269836246"*', '"978" AND "626" AND "98362" AND "39"*']) {
  d = await find(q);
  check('searching ' + q + ' finds the paperback', d.rows.length === 1 && d.rows[0].show_isbn === '9786269836222', d.rows);
}
d = await api('/api/record?key=9786269836239');
check('the page is the paperback\'s, whichever ISBN is asked for', d.path === '9786269836222' && d.row.id === 'ncl-2024:9786269836222' && d.same.length === 4, d);
check('and lists each ISBN with its format', d.row.isbns.map((e) => e.isbn + e.format).join() === '9786269836222紙本,9786269836239EPUB', d.row.isbns);
d = await get('/isbn/9786269836239');
check('the address of the EPUB moves to it', d.status === 301 && d.to === at('9786269836222'), d);
d = await api('/api/record?key=9786269836246');
check('as does an ISBN only the details give', d.path === '9786269836222', d);
d = await api('/api/search?ids=3ook:0xdef');
check('a shelf keeps the copy it has, linked to the book', d.rows[0].id === '3ook:0xdef' && d.rows[0].format === 'EPUB' && d.rows[0].path === '9786269836222', d.rows);
got = (await sameBookIds(env, ['3ook:0xdef'])).get('3ook:0xdef');
check('copies of any format are offered together', got.length === 4 && got.includes('ncl-2024:9786269836222'), got);
db.exec("DELETE FROM books WHERE id = 'ncl-2024:9786269836222'");
d = await api('/api/record?key=9786269836239');
check('a lead that is gone leaves the other formats a page', d.path === '9786269836239' && d.row.format === 'EPUB', d);

/* ---- the page */
let r = await get('/isbn/9786267792230');
check('a book page', r.status === 200 && r.html.includes('<link rel="canonical" href="' + at('9786267792230') + '" />'), r.status);
check('title, preview and cover', /<title>徹底的信仰[^<]*— 義守書店<\/title>/.test(r.html) &&
  r.html.includes('property="og:image" content="https://books.google.com/c?a=1&amp;b=2"') &&
  r.html.includes('property="og:url" content="' + at('9786267792230') + '"'));
check('the record is in the page', JSON.parse(/id="book-data">([^]*?)<\/script>/.exec(r.html)[1]).path === '9786267792230');
check('schema.org', JSON.parse(/ld\+json">([^]*?)<\/script>/.exec(r.html)[1]).isbn === '9786267792230');
for (const [from, to] of [
  ['9786267792230', '9786267792230'],
  ['978-626-7792-23-0', '9786267792230'],
  ['9786267792230/', '9786267792230'],
  ['ncl-nbinet%3A9786267792230', '9786267792230'],
  ['ncl-holdings:005345438', BookUrl.numberKey(before)],
  ['b' + before, BookUrl.numberKey(before)],
  [BookUrl.numberKey(before), BookUrl.numberKey(before)],
  ['9620701232', '9789620701238'],
]) {
  r = await get('/book/' + from);
  check('/book/' + from + ' moves to ' + to, r.status === 301 && r.to === at(to), r);
}
r = await get('/isbn/' + vol2);
check('a numbered book has a page', /^na\d{6}$/.test(vol2) && r.status === 200 && r.html.includes('<link rel="canonical" href="https://justbooks.store/isbn/' + vol2 + '" />'), [vol2, r.status]);
r = await get('/isbn/na' + before);
check('without the zeros it moves', r.status === 301 && r.to === at(BookUrl.numberKey(before)), r);
check('numbers are padded, and may grow', BookUrl.numberKey(48213) === 'na048213' && BookUrl.numberKey(1234567) === 'na1234567' &&
  BookUrl.parse('na048213').number === 48213 && BookUrl.parse('na1234567').number === 1234567);
r = await get('/isbn/na000000');
check('there is no book 0', r.status === 404, r.status);
r = await get('/isbn/978-626-7792-23-0');
check('hyphens under /isbn/', r.status === 301 && r.to === 'https://justbooks.store/isbn/9786267792230', r);
r = await get(BookUrl.at(BookUrl.numberKey(number('ncl-nbinet:古文字-2013'))));
check('a hostile title stays text', r.status === 200 && !r.html.includes('<b>"') && r.html.includes('&lt;/script&gt;&lt;b&gt;&quot;$&amp;&quot;'), r.status);
r = await get('/isbn/9789999999999');
check('an unknown book is a 404 that still opens the app', r.status === 404 && r.html.includes('app.js') && r.html.includes('noindex'), r.status);
r = await get('/book/%E0%A4%A');
check('a broken address is a 404', r.status === 404, r.status);
r = await get('/isbn/9786267792230', 'HEAD');
check('HEAD', r.status === 200 && r.html === '', r);
const down = { DB: { prepare() { throw new Error('D1 is down'); } } };
let res = await bookPage(new Request(at('9786267792230')), down, shell);
check('a database fault is a 503 with the app', res.status === 503 && (await res.text()).includes('app.js'), res.status);

/* ---- a title loaded from Open Library, which is only its row */
d = await api('/api/record?key=9780735211292');
check('an Open Library title has a full record of its own', d.path === '9780735211292' && d.doc === null &&
  d.full.authors.length === 2 && d.full.authors[0].name === 'James Clear' && d.full.isbns[0].isbn13 === '9780735211292' &&
  d.full.openlibrary === 'OL26836265M' && !d.full.description, d);
d = await get('/isbn/9780735211292');
check('and a page', d.status === 200 && d.html.includes('Atomic Habits'), d.status);

/* ---- the book itself comes before those that copy its name */
const known = [['Atomic Habits Journal', 400000], ['Atomic Habits', 0], ['Atomic Habits Workbook for Atomic Habits', 1500]];
known.forEach(([title, n], i) => {
  add('open-library:OL' + (i + 1) + 'M', '', title);
  db.prepare('UPDATE books SET rowid = ? WHERE rowid = ?').run(500000000000 + n, rowid);
  db.prepare('INSERT INTO books_fts (rowid, search) VALUES (?, ?)').run(500000000000 + n, title.toLowerCase());
});
d = await api('/api/search?facets=0&q=' + encodeURIComponent('"atomic" AND "habits"*'));
check('a search puts the best known book first', d.rows.map((r) => r.id).join() === 'open-library:OL2M,open-library:OL3M,open-library:OL1M', d);

/* ---- the counts, for the site build */
d = await api('/api/facet-counts');
check('every count is listed, and where the next page starts', d.counts.length === 2 && d.next === null &&
  JSON.stringify(d.counts[1]) === '["language:en","year","2018",1]', d);
d = await api('/api/facet-counts?after=1');
check('from there on', d.counts.length === 1, d);

/* ---- before the numbers table exists */
db.exec('DROP TABLE book_numbers');
d = await api('/api/record?key=ncl-holdings:005345438');
check('without numbers, the id is the address', d.path === 'ncl-holdings:005345438', d);
check('BookUrl.href falls back the same way', BookUrl.href({ id: 'ncl-holdings:005345438' }) === '/isbn/ncl-holdings:005345438');

console.log(failures ? '\n' + failures + ' failed' : '\nall passed');
process.exit(failures ? 1 : 0);
