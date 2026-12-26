'use strict';

// Which formats are one book, and what D1 is told. Run: npm run test:editions
const { editions, digest } = require('./lib/editions.js');
const BookFormat = require('./lib/format.js');
const { cardOf } = require('./lib/card.js');
const { statements } = require('./d1/editions.js');

let failures = 0;
function check(name, ok, got) {
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok ? '' : '\n       got ' + JSON.stringify(got)));
}

let n = 0;
const book = (binding, more) => ({
  id: 'ncl-2024:' + ++n, dataset: 'ncl-2024', title: '不明白', publisher: '飛地出版', year: 2024, edition: '初版',
  isbn: String(9786269836000 + n), authors: [{ name: '甲乙' }], notes: '裝訂：' + binding, ...more,
});
/** The groups the records end up in, by position, each led by the first. */
function groups(...records) {
  const { leads } = editions(records.map(digest));
  const at = (id) => records.findIndex((r) => r.id === id);
  const out = new Map();
  for (const [id, lead] of leads) out.set(lead, [...(out.get(lead) || []), id]);
  return [...out].map(([lead, ids]) => [at(lead), ...ids.filter((id) => id !== lead).map(at)].join('+')).sort().join(' ');
}
const is = (name, want, ...records) => { const got = groups(...records); check(name, got === want, got); };

is('paper, EPUB and PDF are one book, led by the paperback', '2+0+1', book('EPUB'), book('PDF'), book('平裝'));
is('the paperback before the hardback', '1+0', book('精裝'), book('平裝'));
is('without paper the EPUB leads', '1+0', book('PDF'), book('EPUB'));
is('a record that does not say is paper', '1+0', book('EPUB'), book('', { notes: '' }));
is('two paperbacks stay two', '', book('平裝'), book('平裝'));
is('an ebook joins the paperback of its own edition', '1+2', book('平裝'), book('平裝', { edition: '二版' }), book('EPUB', { edition: '2版' }));
is('or neither, if it could be either', '', book('平裝'), book('平裝'), book('EPUB'));
is('not another publisher', '', book('平裝'), book('EPUB', { publisher: '春山出版' }));
is('not another author', '', book('平裝'), book('EPUB', { authors: [{ name: '丙丁' }] }));
is('not another subtitle', '', book('平裝', { subtitle: '上' }), book('EPUB', { subtitle: '下' }));
is('not years apart', '', book('平裝', { edition: '' }), book('EPUB', { year: 2010 }));
is('punctuation and an English title aside', '0+1', book('平裝', { title: '不明白= I do not understand' }), book('EPUB', { title: '不,明白' }));
is('a disc is not the book', '', book('平裝'), book('光碟', { notes: '', physical: { raw: '1張DVD' } }));

const first = { subtitle: '香港法律101. 2024年6月', physical: { raw: 'xv, 218 頁', pages: 218 } };
const again = { ...first, subtitle: '香港法律101. 2024年7月', edition: '第2版', isbn: '' };
is('a reprint without an ISBN joins the book it repeats', '0+1+2', book('平裝', first), book('平裝', again), book('', { ...again, subtitle: '香港法律101. 2024年8月', edition: '第3版' }));
is('not with other pages', '', book('平裝', first), book('平裝', { ...again, physical: { raw: '230 頁', pages: 230 } }));
is('not a new edition with an ISBN', '', book('平裝', first), book('平裝', { ...again, isbn: '9786269836999' }));
const ed = (edition, notes) => BookFormat.editionOf({}, { edition, notes });
check('a card names the edition, but not a first one', ed('第二版') === '第二版' && ed('初版') === '' && ed('第1版') === '' && ed('') === '' &&
  ed('初版', '裝訂：精裝') === '精裝' && ed('11版') === '11版' && ed('2nd ed') === '2nd ed', [ed('11版'), ed('初版', '裝訂：精裝')]);

const two = book('平裝', { isbns: [{ isbn13: '9786269999991', qualifier: '精裝' }] });
check('an ISBN only the details give is kept', JSON.stringify(editions([digest(two)]).extra) === JSON.stringify([['9786269999991', two.id]]));

const paper = book('平裝', { isbns: [] });
const hard = book('精裝', { isbns: [] });
const card = cardOf([[{ ...hard }], [{ ...paper }]], (r) => (r.id === hard.id ? hard : paper));
check('the card shows the ISBN of the paperback', card.show_isbn === paper.isbn && card.isbns.length === 2 && card.ids.length === 2, card);
check('the number of a set comes after the book\'s', BookFormat.rank({ isbn: '1', format: '紙本', note: '全套 : 平裝' }) > BookFormat.rank({ isbn: '1', format: '紙本', note: '平裝' }));

const want = { leads: new Map([['a', 'a'], ['b', 'a']]), extra: [['1', 'a']] };
let plan = statements({ editions: [], other: [] }, want);
check('an empty table is filled', plan.sets === 3 && plan.dels === 0, plan);
plan = statements({ editions: [{ id: 'a', lead: 'a' }, { id: 'b', lead: 'a' }], other: [{ isbn: '1', id: 'a' }] }, want);
check('nothing is written twice', plan.sql.length === 0, plan);
plan = statements({ editions: [{ id: 'b', lead: 'b' }, { id: 'c', lead: 'b' }], other: [] }, want);
check('changes are written, and what is gone removed', plan.sets === 3 && plan.dels === 1, plan);

console.log(failures ? '\n' + failures + ' failed' : '\nall passed');
process.exit(failures ? 1 : 0);
