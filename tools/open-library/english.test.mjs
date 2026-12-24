// Which books are picked from Open Library's dumps, and what they do to the
// catalogue's counts. Run: npm run test:english
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import Outside from '../d1/outside.js';

let failures = 0;
function check(name, ok, got) {
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok ? '' : '\n       got ' + JSON.stringify(got)));
}

/* ---- the pick */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'english-'));
const lines = { 'reading-log': [], editions: [], works: [], authors: [] };
const record = (dump, type, key, more) =>
  lines[dump].push(['/type/' + type, key, 1, '2026-01-01', JSON.stringify({ key, ...more })].join('\t'));
const shelve = (work, times, edition) => {
  for (let i = 0; i < times; i++) lines['reading-log'].push('/works/OL' + work + 'W\t' + (edition ? '/books/OL' + edition + 'M' : '') + '\tWant to Read\t2026-01-01');
};
const ENG = [{ key: '/languages/eng' }];
const edition = (n, work, title, isbn, more) =>
  record('editions', 'edition', '/books/OL' + n + 'M', { title, works: [{ key: '/works/OL' + work + 'W' }], isbn_13: [isbn], languages: ENG, publishers: ['P'], ...more });
const work = (n, ...authors) =>
  record('works', 'work', '/works/OL' + n + 'W', { authors: authors.map((a) => ({ author: { key: '/authors/OL' + a + 'A' } })) });

shelve(1, 3, 11); shelve(1, 2);
edition(11, 1, 'Atomic Habits', '9780735211292', { publishers: ['Avery'], publish_date: 'Oct 16, 2018', covers: [null, -1, 555, 556] });
edition(12, 1, 'Atomic Habits', '9781847941831', { publish_date: '2024' });
edition(13, 1, 'Atomic Habits', '9780593207093', { physical_format: 'Audio CD' });
work(1, 1);
shelve(2, 9);
edition(21, 2, 'Nobody Chose an Edition', '9780306406157', { publish_date: '1980' });
edition(22, 2, 'Nobody Chose an Edition', '9780140328721', { publish_date: '1999' });
work(2, 1, 2);
shelve(3, 9); edition(31, 3, 'Le Livre', '9780141439518', { languages: [{ key: '/languages/fre' }] });
shelve(4, 9); edition(41, 4, 'Hong lou meng', '9787020002207');
shelve(5, 9); edition(51, 5, 'Untitled Thriller', '9780061120084');
shelve(6, 1); edition(61, 6, 'One Reader', '9780062315007');
shelve(7, 4); edition(71, 7, 'Another Work, Same ISBN', '9780735211292');
record('authors', 'author', '/authors/OL1A', { name: 'King, Jr.' });
record('authors', 'author', '/authors/OL2A', { name: 'B. Author' });
for (const [name, list] of Object.entries(lines)) {
  fs.writeFileSync(path.join(dir, 'ol_dump_' + name + '.txt.gz'), zlib.gzipSync(list.join('\n') + '\n'));
}
const out = path.join(dir, 'out.ndjson');
const select = path.join(path.dirname(fileURLToPath(import.meta.url)), 'select.mjs');
const run = () => execFileSync(process.execPath, ['--no-warnings', select, dir, out, '10'], { stdio: 'pipe' });
run();
const picked = fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
check('most read first, one line a book, nothing foreign, untitled, little read or twice',
  picked.map((b) => b.title).join('|') === 'Nobody Chose an Edition|Atomic Habits', picked);
check('the edition readers chose wins over a newer one', picked[1].isbn === '9780735211292' && picked[1].year === 2018, picked[1]);
check('else the newest', picked[0].year === 1999, picked[0]);
check('its first real picture, or none', picked[1].cover === 555 && picked[0].cover === 0, picked);
check('authors in order, a comma in a name removed', picked[0].authors.join('|') === 'King Jr.|B. Author', picked[0]);

const works = path.join(dir, 'ol_dump_works.txt.gz');
fs.writeFileSync(works, fs.readFileSync(works).subarray(0, -12));
let stopped = false;
try { run(); } catch (err) { stopped = true; }
check('a dump cut short stops the job', stopped);
fs.rmSync(dir, { recursive: true });

/* ---- the counts */
const k = Outside.keyOf;
const outside = Outside.countFacets([
  { publisher: 'Penguin', year: 2020, language: 'en' },
  { publisher: 'Penguin', year: null, language: 'en' },
  { publisher: '', year: 2020, language: 'en' },
]);
check('counted whole and within each other', outside.get(k('', 'publisher', 'Penguin')) === 2 &&
  outside.get(k('language:en', 'year', '2020')) === 2 && outside.get(k('publisher:Penguin', 'language', 'en')) === 2 &&
  !outside.has(k('', 'publisher', '')), [...outside]);
const asked = [];
const merged = Outside.mergeFacets(
  new Map([[k('', 'language', 'en'), 10], [k('language:en', 'year', '2020'), 5], [k('', 'publisher', '東立'), 7]]),
  outside,
  (facet, values) => { asked.push(facet); return new Map(facet === 'publisher' ? [['Penguin', 4]] : []); });
check('added to what the catalogue has', merged.get(k('', 'language', 'en')) === 13 && merged.get(k('language:en', 'year', '2020')) === 7 &&
  merged.get(k('', 'publisher', '東立')) === 7, [...merged]);
check('a value the build left out is counted, not guessed', merged.get(k('', 'publisher', 'Penguin')) === 6 && asked.includes('publisher'), [...merged]);
check('and within a scope is left to the live count', !merged.has(k('year:2020', 'publisher', 'Penguin')) && !merged.has(k('language:en', 'publisher', 'Penguin')), [...merged]);

console.log(failures ? '\n' + failures + ' failed' : '\nall passed');
process.exit(failures ? 1 : 0);
