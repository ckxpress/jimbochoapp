// Which publisher names are merged. Run: npm run test:publishers
import names from './names.js';
import ScopePath from '../../site/scope-path.js';

let failures = 0;
function check(name, ok, got) {
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok ? '' : '\n       got ' + JSON.stringify(got)));
}
/** main name of each, from { name: [books, isbn…] }. */
function group(list, hand = { same: [], apart: [] }, held) {
  const p = new Map(Object.entries(list).map(([name, [n, ...isbns]]) =>
    [name, { n, ranges: new Set(isbns.map(names.registrant).filter(Boolean)) }]));
  return Object.fromEntries(names.mainNames(p, held, hand));
}

check('the publisher in an ISBN', names.registrant('9789620701238') === '978-962-07' && names.registrant('9780140449136') === '978-0-14' &&
  names.registrant('9787508012345') === '978-7-5080' && names.registrant('') === '' && names.registrant('4712927508007') === '',
  ['9789620701238', '9780140449136', '9787508012345'].map(names.registrant));

let g = group({ 臺灣角川: [9], 台灣角川: [2], '[臺灣角川]': [3], 'W. W. Norton': [5], 'W.W.Norton': [1], 商務印書館: [4], 商务印书馆: [1] });
check('one name, written differently', g['台灣角川'] === '臺灣角川' && g['[臺灣角川]'] === '臺灣角川' && g['W.W.Norton'] === 'W. W. Norton' && g['商务印书馆'] === '商務印書館', g);
g = group({ 華夏出版社: [9, '9789881911100'], 华夏出版社: [3, '9787508012345'] });
check('not when their ISBNs are different publishers\'', g['华夏出版社'] === '华夏出版社', g);

g = group({ 突破出版社: [9, '9789888392001'], 突破出版: [3, '9789888392018'], 東立: [9], 東立出版社有限公司: [2] });
check('company words are dropped only where the ISBNs agree', g['突破出版'] === '突破出版社' && g['東立出版社有限公司'] === '東立出版社有限公司', g);
g = group({ 香港城市大學: [9, '9789629370001'], 香港城市大學出版社: [3, '9789629370018'] });
check('a university is not its press', new Set(Object.values(g)).size === 2, g);

g = group({ '[甲乙書店]': [9], 甲乙書店: [1] });
check('the name without brackets leads', g['[甲乙書店]'] === '甲乙書店', g);
g = group({ 甲乙書店: [9], '甲乙 書店': [1] }, undefined, new Map([['甲乙 書店', '甲乙 書店'], ['甲乙書店', '甲乙 書店']]));
check('and the one that led before still does', g['甲乙書店'] === '甲乙 書店', g);

g = group({ Tor: [9], 'Tor Books': [3], 'T.O.R.': [1] }, { same: [['Tor Books', 'Tor']], apart: [['Tor', 'T.O.R.']] });
check('hand.json overrules', g.Tor === 'Tor Books' && g['T.O.R.'] === 'T.O.R.', g);
g = group({ 'A/B': [2], 'A-B': [1], '[s.n.]': [5], '[S.n]': [5], '出版者不詳]': [2], '[The Author?]': [1] });
check('one address, one publisher; and none for no name', g['A-B'] === 'A/B' && Object.keys(g).length === 2, g);
check('names that only look like none', !['Author House', 'SNP', '自印集', 'Un', '東立'].some(ScopePath.isPlaceholder));

process.exit(failures ? 1 : 0);
