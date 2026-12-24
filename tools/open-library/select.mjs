#!/usr/bin/env node
/**
 * Picks the most read English books out of Open Library's monthly dumps.
 *
 *   node tools/open-library/select.mjs <dir of dumps> <out.ndjson> [how many]
 *
 * The directory holds ol_dump_{reading-log,editions,works,authors}.txt.gz
 * (https://openlibrary.org/developers/dumps); fetch.sh downloads them.
 *
 * "Most read" is how many readers have put the book on an Open Library shelf:
 * want to read, reading or read. Each book gets one line, for one printed
 * English edition with an ISBN: the edition most readers chose, then the one
 * with the fuller record, then the newest. Lines are in order, most read first,
 * and a tenth more than asked for, to make up for books already held.
 *
 * The dumps are about 60 million lines, so each is read once, as a stream, and
 * a line is only parsed when it is about a book still in the running.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import Ean13 from '../../site/ean13.js';
import { isbnsOf, isPrintedEnglish, tidy } from '../../workers/search/lookup.js';

// One reader's shelf says little, and there are millions of such books.
const MIN_READERS = 2;

const [dir, out, count] = process.argv.slice(2);
if (!out) {
  console.error('usage: node tools/open-library/select.mjs <dir of dumps> <out.ndjson> [how many]');
  process.exit(2);
}
const WANTED = Number(count) || 500000;

function eachLine(name, each) {
  return new Promise((resolve, reject) => {
    const file = path.join(dir, 'ol_dump_' + name + '.txt.gz');
    const unzip = spawn('gzip', ['-dc', file], { stdio: ['ignore', 'pipe', 'inherit'] });
    let n = 0;
    let code = null;
    let read = false;
    // A dump cut short must stop the job, not make a smaller catalogue.
    const finish = () => {
      if (code === null || !read) return;
      if (code !== 0) return reject(new Error(file + ': gzip failed'));
      if (!n) return reject(new Error(file + ' is empty'));
      console.log('  ' + name + ': ' + n.toLocaleString('en-US') + ' lines');
      resolve();
    };
    readline.createInterface({ input: unzip.stdout, crlfDelay: Infinity })
      .on('line', (line) => { n++; each(line); })
      .on('close', () => { read = true; finish(); });
    unzip.on('error', reject);
    unzip.on('close', (c) => { code = c === null ? 1 : c; finish(); });
  });
}

const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);
const number = (re, s) => { const m = re.exec(s); return m ? Number(m[1]) : 0; };
const WORK = /\/works\/OL(\d+)W/;
const json = (line) => JSON.parse(line.slice(line.indexOf('{')));

const readers = new Map();        // work -> shelves it is on
const editionReaders = new Map(); // edition -> the same, where a reader said which
await eachLine('reading-log', (line) => {
  const work = number(WORK, line);
  if (!work) return;
  bump(readers, work);
  const edition = number(/\/books\/OL(\d+)M/, line);
  if (edition) bump(editionReaders, edition);
});
for (const [work, n] of readers) if (n < MIN_READERS) readers.delete(work);
console.log('  ' + readers.size.toLocaleString('en-US') + ' books with ' + MIN_READERS + ' readers or more');

const best = new Map(); // work -> its edition, as tidy() gives it, with a rank
await eachLine('editions', (line) => {
  const work = number(WORK, line);
  if (!readers.has(work)) return;
  const e = json(line);
  if (!isPrintedEnglish(e)) return;
  const isbn = isbnsOf(e).find(Ean13.isEnglish);
  if (!isbn) return;
  const book = tidy({
    key: e.key, title: [e.title_prefix, e.title].filter(Boolean).join(' '), subtitle: e.subtitle,
    publisher: (e.publishers || [])[0], date: e.publish_date, isbn,
  });
  if (!book || book.language !== 'en') return;
  book.cover = coverOf(e);
  const rank = [
    editionReaders.get(number(/OL(\d+)M/, e.key)) || 0,
    (book.publisher ? 1 : 0) + (book.year ? 1 : 0),
    book.year || 0,
  ];
  const held = best.get(work);
  if (held && !better(rank, held.rank)) return;
  best.set(work, { book, rank, authors: authorKeys(e) });
});

// The number of its first picture. Missing ones are left as null or -1.
function coverOf(edition) {
  return (edition.covers || []).find((id) => id > 0) || 0;
}

function better(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

// [{ key }] on an edition; [{ author: { key } }] on a work, or the key bare.
function authorKeys(record) {
  return (record.authors || [])
    .map((a) => a && (a.author || a))
    .map((a) => number(/OL(\d+)A/, String((a && a.key) || a || '')))
    .filter(Boolean).slice(0, 5);
}

const seen = new Set();
const chosen = [...best.keys()]
  .sort((a, b) => readers.get(b) - readers.get(a) || a - b)
  // Two works can claim one ISBN; the more read keeps it.
  .filter((work) => !seen.has(best.get(work).book.isbn) && seen.add(best.get(work).book.isbn));
// Some to spare: load.mjs leaves out those the catalogue has already.
chosen.length = Math.min(chosen.length, Math.ceil(WANTED * 1.1));
const picked = new Map(chosen.map((work) => [work, best.get(work)]));
best.clear();

await eachLine('works', (line) => {
  const work = number(/^\/type\/work\t\/works\/OL(\d+)W/, line);
  const pick = picked.get(work);
  if (!pick) return;
  const authors = authorKeys(json(line));
  if (authors.length) pick.authors = authors;
});

const names = new Map();
for (const pick of picked.values()) for (const a of pick.authors) names.set(a, '');
await eachLine('authors', (line) => {
  const author = number(/^\/type\/author\t\/authors\/OL(\d+)A/, line);
  if (names.has(author)) names.set(author, json(line).name || '');
});

const file = fs.createWriteStream(out);
let written = 0;
for (const [work, { book, authors }] of picked) {
  // As tidy() does for a lookup: a name with a comma would read as two.
  book.authors = [...new Set(authors.map((a) => String(names.get(a)).replace(/\s*,\s*/g, ' ').trim().slice(0, 120)))].filter(Boolean);
  if (!book.authors.length && !book.publisher) continue;
  file.write(JSON.stringify({ ...book, readers: readers.get(work) }) + '\n');
  written++;
}
await new Promise((resolve, reject) => file.on('error', reject).end(resolve));
console.log('✓ ' + written.toLocaleString('en-US') + ' books → ' + out);
if (!written) process.exit(1);
