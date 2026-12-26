// Publisher pages: what each address answers, and the page itself.
// Real SQLite, real schema. Run: npm run test:publishers
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker, { booksOf } from './index.js';
import { publisherPage } from './page.js';
import job from '../../tools/d1/publishers.js';
import names from '../../tools/publishers/names.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const db = new DatabaseSync(':memory:');
for (const f of ['schema.sql', 'migrate.sql', 'indexes.sql', 'marketplace.sql']) db.exec(read('tools', 'd1', f));
const stmt = (sql, params) => ({
  bind: (...p) => stmt(sql, p),
  all: async () => ({ results: db.prepare(sql).all(...params), meta: { rows_read: 0 } }),
  first: async () => db.prepare(sql).get(...params) || null,
});
const env = { DB: { prepare: (sql) => stmt(sql, []) } };

let rowid = 0;
function add(publisher, count, isbn = '') {
  for (let i = 0; i < count; i++) {
    rowid++;
    db.prepare(`INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, subtitle, parallel_title, authors, publisher, year, isbn, classification, language, series, ref, src, price, currency, cover)
      VALUES (?, ?, 'hkpl-2025', ?, ?, 0, '', '', '', ?, 2025, ?, '', 'zh', '', '', 0, NULL, '', '')`)
      .run(rowid, 'hkpl-2025:' + rowid, '書 ' + rowid, '書 ' + rowid, publisher, i ? '' : isbn);
  }
}
/** What tools/d1/publishers.js would do, against this database. */
function makeTable() {
  db.exec(read('tools', 'd1', 'publishers.sql'));
  const books = new Map();
  for (const r of db.prepare("SELECT publisher, isbn FROM books WHERE publisher <> ''").all()) {
    if (!books.has(r.publisher)) books.set(r.publisher, { n: 0, ranges: new Set() });
    books.get(r.publisher).n++;
    if (names.registrant(r.isbn)) books.get(r.publisher).ranges.add(names.registrant(r.isbn));
  }
  const held = new Map(db.prepare('SELECT * FROM publishers').all().map((r) => [r.name, r]));
  const plan = job.statements(held, job.wanted(books, held));
  for (const sql of plan.sql) db.exec(sql);
  return plan;
}

let failures = 0;
function check(name, ok, got) {
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok ? '' : '\n       got ' + JSON.stringify(got)));
}
const get = async (name, method = 'GET', raw) => {
  const res = await publisherPage(new Request('https://justbooks.store/publisher/' + (raw ?? encodeURIComponent(name) + '/'), { method }),
    env, (n) => booksOf(env, n), async () => read('site', 'index.html'));
  return { status: res.status, to: res.headers.get('location'), html: await res.text() };
};
const at = (slug) => 'https://justbooks.store/publisher/' + encodeURIComponent(slug) + '/';

add('突破出版社', 70, '9789888392001');
add('突破出版', 5, '9789888392018');
add("O'Reilly & <b>Sons</b>, Inc.", 2);
add('一本書店', 1);
add('[s.n.]', 3);

let r = await get('一本書店');
check('a page before the table is made', r.status === 200 && r.html.includes('<h1>一本書店 '), r.status);
makeTable();
check('a second run has nothing to write', makeTable().sql.length === 0);

r = await get('突破出版社');
check('a publisher\'s page', r.status === 200 && r.html.includes('<link rel="canonical" href="' + at('突破出版社') + '"'), r.status);
check('counts every spelling', r.html.includes('<strong>75</strong> 筆書目') && JSON.parse(/id="scope-rows">([^]*?)<\/script>/.exec(r.html)[1]).length === 60);
check('the rest are a filter on all of them', r.html.includes('/#/?publisher=' + encodeURIComponent('突破出版社|突破出版') + '">顯示全部 75 筆'));
check('and it links to others', /scope-near[^]*一本書店/.test(r.html));
r = await get('突破出版');
check('another spelling moves', r.status === 301 && r.to === at('突破出版社'), r);
r = await get('', 'GET', encodeURIComponent('突破出版社'));
check('so does an address without the last slash', r.status === 301 && r.to === at('突破出版社'), r);
r = await get('一本書店');
check('one book is enough', r.status === 200 && r.html.includes('<strong>1</strong> 筆書目'), r.status);

r = await get('', 'GET', "O'Reilly-b-Sons-b-%2C-Inc./");
check('an unknown address is a 404 that opens the app', r.status === 404 && r.html.includes('app.js') && r.html.includes('noindex'), r.status);
const slug = db.prepare("SELECT slug FROM publishers WHERE name LIKE 'O''%'").get().slug;
r = await get(slug);
check('a hostile name stays text', r.status === 200 && !r.html.includes('<b>Sons') && r.html.includes('O\'Reilly &amp; &lt;b&gt;'), [slug, r.status]);
r = await get('', 'GET', encodeURIComponent(slug).replace(/%2C/g, ',') + '/');
check('however it is encoded', r.status === 200, r);
r = await get('[s.n.]');
check('no page for no name', r.status === 404, r.status);
r = await get('', 'GET', '');
check('/publisher/ is the list', r.status === 301 && r.to === 'https://justbooks.store/browse/', r);
r = await get('突破出版社', 'HEAD');
check('HEAD', r.status === 200 && r.html === '', r.status);
r = await get('', 'GET', '%E0%A4%A/');
check('a broken address is a 404', r.status === 404, r.status);

add('新 書店', 1);
r = await get('新-書店');
check('a publisher added since', r.status === 200, r.status);
const list = await (await worker.fetch(new Request('https://api.test/api/publishers?min=5'), env, {})).json();
check('the list for the build', JSON.stringify(list.publishers) === JSON.stringify([['突破出版社', 75, ['突破出版']]]), list);
db.exec("DELETE FROM books WHERE publisher = '一本書店'");
r = await get('一本書店');
check('a publisher with no books left', r.status === 404, r.status);
makeTable();
check('goes from the table', !db.prepare("SELECT 1 FROM publishers WHERE name = '一本書店'").get());

process.exit(failures ? 1 : 0);
