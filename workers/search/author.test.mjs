// Author pages: what each address answers, and the page itself.
// Real SQLite, real schema. Run: npm run test:authors
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from './index.js';
import { authorPage } from './page.js';
import job from '../../tools/d1/authors.js';
import Tokenize from '../../site/tokenize.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const db = new DatabaseSync(':memory:');
for (const f of ['schema.sql', 'migrate.sql', 'indexes.sql', 'marketplace.sql', 'editions.sql']) db.exec(read('tools', 'd1', f));
const stmt = (sql, params) => ({
  bind: (...p) => stmt(sql, p),
  all: async () => ({ results: db.prepare(sql).all(...params), meta: { rows_read: 0 } }),
  first: async () => db.prepare(sql).get(...params) || null,
});
const env = { DB: { prepare: (sql) => stmt(sql, []) } };

let rowid = 0;
function add(authors, { title = '書 ' + (rowid + 1), isbn = '', dataset = 'hkpl-2025' } = {}) {
  rowid++;
  const id = dataset + ':' + rowid;
  db.prepare(`INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, subtitle, parallel_title, authors, publisher, year, isbn, classification, language, series, ref, src, price, currency, cover)
    VALUES (?, ?, ?, ?, ?, 0, '', '', ?, '商務', 2025, ?, '', 'zh', '', '', 0, NULL, '', '')`).run(rowid, id, dataset, title, title, authors, isbn);
  db.prepare('INSERT INTO books_fts (rowid, search) VALUES (?, ?)').run(rowid, Tokenize.indexTokens([title, authors, '商務'].join(' ')).join(' '));
  return id;
}
/** What tools/d1/authors.js would do, against this database. */
function makeTable() {
  db.exec(read('tools', 'd1', 'authors.sql'));
  const leads = new Map(db.prepare('SELECT id, lead FROM editions').all().map((r) => [r.id, r.lead]));
  const books = job.countBooks(leads, (onRow) => db.prepare('SELECT id, isbn, authors FROM books').all().forEach(onRow));
  const held = new Map(db.prepare('SELECT * FROM authors').all().map((r) => [r.name, r]));
  const plan = job.statements(held, job.wanted(books, held));
  for (const sql of plan.sql) db.exec(sql);
  return plan;
}

let failures = 0;
function check(name, ok, got) {
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok ? '' : '\n       got ' + JSON.stringify(got)));
}
const get = async (name, { method = 'GET', raw, query = '' } = {}) => {
  const res = await authorPage(new Request('https://justbooks.store/author/' + (raw ?? encodeURIComponent(name) + '/') + query, { method }),
    env, async () => read('site', 'index.html'));
  const html = await res.text();
  const rows = /id="scope-rows">([^]*?)<\/script>/.exec(html);
  return { status: res.status, to: res.headers.get('location'), html, titles: rows ? JSON.parse(rows[1]).map((r) => r.title) : [] };
};
const at = (slug) => 'https://justbooks.store/author/' + encodeURIComponent(slug) + '/';

add('西西, 也斯', { title: '合著的書' });
add('西西', { title: '我城' });
add('也斯等', { title: '也斯的書' });
add('西西弗', { title: '另一人的書' });
add('劉以鬯', { title: '西西研究' });
for (let i = 0; i < 65; i++) add('J. K. Rowling');
add('JK Rowling, Jack Thorne', { title: 'Cursed Child' });
add("O'Reilly & <b>Sons</b>");
add('佚名');
add('Garrett, Randall, 1927-1987', { title: 'Inverted' });
const paper = add('蔡明亮', { title: '郊遊', isbn: '9789888392001' });
const epub = add('蔡明亮', { title: '郊遊 (EPUB)', isbn: '9789888392018' });
add('蔡明亮', { title: '郊遊', isbn: '9789888392001', dataset: 'ncl-holdings' });
db.prepare('INSERT INTO editions (id, lead) VALUES (?, ?), (?, ?)').run(paper, paper, epub, paper);

for (const made of [false, true]) {
  const when = made ? '' : ', before the table is made';
  if (made) makeTable();
  let r = await get('西西');
  check('an author\'s page' + when, r.status === 200 && r.html.includes('<link rel="canonical" href="' + at('西西') + '"') && r.html.includes('<h1>西西 <small>作者'), r.status);
  check('has their books and those they wrote with others' + when, r.titles.slice().sort().join() === ['我城', '合著的書'].sort().join(), r.titles);
  check('and links to the other author' + when, /scope-near[^]*也斯<\/a>/.test(r.html));
  r = await get('也斯');
  check('whose page has the book too, and one with 等' + when, r.titles.slice().sort().join() === ['也斯的書', '合著的書'].sort().join(), r.titles);
  r = await get('Randall-Garrett');
  check('a name the source has the other way round' + when, r.titles.join() === 'Inverted', r);
  r = await get('蔡明亮');
  check('the formats of a book are one' + when, r.status === 200 && r.titles.length === 1 && r.html.includes('<strong>1</strong> 筆書目'), r.titles);
}
check('a second run has nothing to write', makeTable().sql.length === 0);

let r = await get('J.-K.-Rowling');
check('counts every spelling', r.status === 200 && r.html.includes('<strong>66</strong> 筆書目，第 1 頁，共 2 頁') && r.titles.length === 60, [r.status, r.titles.length]);
check('and leads to the next page', r.html.includes('?page=2">下一頁') && !r.html.includes('上一頁'));
const first = r.titles;
r = await get('J.-K.-Rowling', { query: '?page=2' });
check('which has the rest', r.status === 200 && r.titles.length === 6 && !r.titles.some((t) => first.includes(t)) && r.html.includes('上一頁') && !r.html.includes('下一頁') &&
  r.html.includes('rel="canonical" href="' + at('J.-K.-Rowling') + '?page=2"'), r.titles);
for (const n of ['3', '-1', '1.5']) check('no page ' + n, (await get('J.-K.-Rowling', { query: '?page=' + n })).status === 404);
r = await get('JK-Rowling');
check('another spelling moves', r.status === 301 && r.to === at('J.-K.-Rowling'), r);
r = await get('', { raw: encodeURIComponent('西西') });
check('so does an address without the last slash', r.status === 301 && r.to === at('西西'), r);

r = await get("O'Reilly-bSons-b");
check('a hostile name stays text', r.status === 200 && !r.html.includes('<b>Sons') && r.html.includes('&lt;b&gt;'), r.status);
check('no page for no name', (await get('佚名')).status === 404);
check('nor for someone only in a title', (await get('Cursed-Child')).status === 404);
r = await get('不存在的人');
check('an unknown address is a 404 that opens the app', r.status === 404 && r.html.includes('app.js') && r.html.includes('noindex'), r.status);
check('words that mean something to the search', (await get('", OR (')).status === 404);
r = await get('', { raw: '' });
check('/author/ is the list', r.status === 301 && r.to === 'https://justbooks.store/browse/', r);
r = await get('西西', { method: 'HEAD' });
check('HEAD', r.status === 200 && r.html === '', r.status);
check('a broken address is a 404', (await get('', { raw: '%E0%A4%A/' })).status === 404);

add('新 作者甲');
r = await get('新-作者甲');
check('an author added since', r.status === 200, r.status);
const list = await (await worker.fetch(new Request('https://api.test/api/authors?min=5'), env, {})).json();
check('the list for the build', JSON.stringify(list.authors) === JSON.stringify([['J. K. Rowling', 66]]), list);
db.exec("DELETE FROM books WHERE authors LIKE 'J%Rowling%'");
makeTable();
check('one with no books left goes from the table', !db.prepare("SELECT 1 FROM authors WHERE main = 'J. K. Rowling'").get());

process.exit(failures ? 1 : 0);
