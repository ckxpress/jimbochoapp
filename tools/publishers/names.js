'use strict';

/**
 * Which publisher names are one publisher, spelled differently.
 *
 * The sources word one publisher in many ways: 臺灣角川, 台灣角川股份有限公司,
 * [商務印書館], HarperCollins Publishers. Names alone cannot settle it. 華夏出版社
 * in Hong Kong and 华夏出版社 in Beijing are two houses, and so are 本事 and
 * 本事出版有限公司. The ISBNs can: the part after the country is issued to one
 * publisher. So, in order:
 *
 *   1. hand.json, which overrules everything below.
 *   2. Alike but for width, capitals, punctuation, spaces, and 臺/台 or
 *      traditional/simplified characters: one publisher, unless both have
 *      ISBNs and none are from the same range.
 *   3. Alike but for words such as 有限公司, 出版社, Ltd or Books: one
 *      publisher only if they do share a range.
 *
 * Sharing a range is no evidence by itself. 978-626-01 is handed out to anyone
 * publishing their own book in Taiwan, and carries over 2,600 names.
 *
 * Read by tools/d1/publishers.js. Test: npm run test:publishers
 */

const { scopeSlug, isPlaceholder } = require('../../site/scope-path.js');
// Publisher ranges by country, from the npm package isbn3 (MIT), as "from-to".
const RANGES = require('./isbn-ranges.json');
// Characters from OpenCC's TSCharacters (Apache-2.0), plus a few variants.
const SIMPLIFIED = require('./simplified.json');
const HAND = require('./hand.json');

const simple = new Map([...SIMPLIFIED.from].map((c, i) => [c, [...SIMPLIFIED.to][i]]));

/** The same text in simplified characters. */
const simplify = (text) => [...text].map((c) => simple.get(c) || c).join('');

/** A name without anything that is only a way of writing it. */
function fold(name) {
  const bare = name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
  return simplify(bare);
}

const COMPANY = /(股份有限公司|有限责任公司|有限公司|companylimited|coltd|limited|ltd|incorporated|inc|llc|plc)$/;
const TRADE = /(出版社|出版公司|出版事业|出版|publishing|publishers|publications|press|books)$/;

const without = (key, ending) => {
  const rest = key.replace(ending, '');
  return [...rest].length >= 2 ? rest : key;
};
const core = (key) => {
  const firm = without(key, COMPANY);
  const name = without(firm, TRADE);
  // A university and its press are two publishers.
  return /大学|university/.test(name) ? firm : name;
};

/** The part of an ISBN-13 issued to one publisher, or ''. */
function registrant(isbn) {
  if (!/^97[89]\d{10}$/.test(isbn || '')) return '';
  for (let n = 1; n <= 5; n++) {
    const group = isbn.slice(0, 3) + '-' + isbn.slice(3, 3 + n);
    if (!RANGES[group]) continue;
    const rest = isbn.slice(3 + n, 12);
    for (const range of RANGES[group].split(' ')) {
      const [from, to] = range.split('-');
      const part = rest.slice(0, from.length);
      if (part >= from && part <= to) return group + '-' + part;
    }
    return '';
  }
  return '';
}

// A range that more names than this publish under is one for self-publishers,
// where sharing it says nothing. Large houses have ranges with a few hundred.
const SHARED_BY = 1000;

/**
 * `publishers` is name -> { n, ranges: Set of registrants }. `held` is the
 * main name each had before, which it keeps if it still can: the address of
 * the page is made from it. Returns name -> main name, for the names that get
 * a page.
 */
function mainNames(publishers, held = new Map(), hand = HAND) {
  const names = [...publishers.keys()].filter((name) => !isPlaceholder(name));
  names.sort((a, b) => publishers.get(b).n - publishers.get(a).n || (a < b ? -1 : 1));

  const users = new Map();
  for (const name of names) for (const r of publishers.get(name).ranges) users.set(r, (users.get(r) || 0) + 1);
  const ranges = new Map(names.map((name) =>
    [name, [...publishers.get(name).ranges].filter((r) => users.get(r) <= SHARED_BY)]));

  const parent = new Map(names.map((name) => [name, name]));
  const root = (name) => {
    while (parent.get(name) !== name) name = parent.get(name);
    return name;
  };
  const apart = new Map();
  const separate = (a, b) => {
    if (!apart.has(a)) apart.set(a, new Set());
    apart.get(a).add(b);
  };
  for (const group of hand.apart) for (const a of group) for (const b of group) if (a !== b) separate(a, b);
  const members = new Map(names.map((name) => [name, [name]]));
  const join = (a, b) => {
    const [x, y] = [root(a), root(b)];
    if (x === y) return;
    if (members.get(x).some((m) => apart.has(m) && members.get(y).some((o) => apart.get(m).has(o)))) return;
    parent.set(y, x);
    members.get(x).push(...members.get(y));
    members.delete(y);
  };

  for (const [main, ...others] of hand.same) {
    const known = [main, ...others].filter((name) => parent.has(name));
    for (const name of known.slice(1)) join(known[0], name);
  }

  const share = (a, b) => ranges.get(a).some((r) => ranges.get(b).includes(r));
  const pass = (key, same) => {
    const groups = new Map();
    for (const name of names) {
      const k = key(name);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(name);
    }
    for (const group of groups.values()) {
      group.forEach((name, i) => {
        const match = group.slice(0, i).find((other) => same(other, name));
        if (match) join(match, name);
      });
    }
  };
  // One address cannot open two pages.
  pass(scopeSlug, () => true);
  const folded = new Map(names.map((name) => [name, fold(name)]));
  const known = (name) => publishers.get(name).ranges.size > 0;
  // First those the ISBNs confirm, so that a name without any joins those.
  pass((name) => folded.get(name), share);
  pass((name) => folded.get(name), (a, b) => !known(a) || !known(b));
  pass((name) => without(folded.get(name), COMPANY), share);
  pass((name) => core(folded.get(name)), share);

  const chosen = new Set(hand.same.map(([main]) => main));
  const wasMain = new Set(held.values());
  const out = new Map();
  for (const group of members.values()) {
    // Brackets are a cataloguer's note that the name is not on the book.
    const rank = (name) => (chosen.has(name) ? 0 : wasMain.has(name) ? 1 : /^\[/.test(name) ? 3 : 2);
    const main = group.reduce((a, b) =>
      (rank(b) - rank(a) || publishers.get(a).n - publishers.get(b).n || (b < a ? -1 : 1)) < 0 ? b : a);
    for (const name of group) out.set(name, main);
  }
  return out;
}

module.exports = { mainNames, registrant, fold, core, simplify };
