'use strict';

/**
 * Which author names are one name, spelled differently.
 *
 * Nothing in the catalogue says who a person is, so a page is of a name: two
 * people called 陳志明 share one, and always will until a source tells them
 * apart. What is merged is therefore only what is the same name for certain:
 *
 *   1. hand.json, which overrules everything below.
 *   2. Alike but for width, capitals, punctuation, accents, 臺/台, or
 *      traditional/simplified characters. "J. K. Rowling" is "JK Rowling",
 *      but "Li Na" is not "Lina".
 *   3. A name with a role at its end that names also end in, 王文華文 (文 for
 *      文字), if the catalogue also has the name without. Not for names of
 *      two characters: 陳平原 is not 陳平.
 *   4. A translated name with the original in brackets, 彼得.杜拉克(Peter F.
 *      Drucker), and the same without, if only one original goes with it.
 *
 * A library's note that tells namesakes apart, 陳大為 (法律), is kept: that is
 * a page of its own.
 *
 * Read by tools/d1/authors.js. Test: npm run test:authors
 */

const { scopeSlug, isPlaceholder } = require('../../site/scope-path.js');
const { CJK } = require('../../site/author-names.js');
const { simplify } = require('../publishers/names.js');
const HAND = require('./hand.json');

const CJK_ALL = new RegExp(CJK.source, 'g');

/** A name without anything that is only a way of writing it. */
function fold(name) {
  const plain = name.normalize('NFKC').toLowerCase()
    .replace(/[a-z\u00c0-\u024f\u1e00-\u1eff]+/g, (w) => w.normalize('NFD').replace(/[\u0300-\u036f]/g, ''))
    .replace(/['’‘]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    // Words matter in English and spaces do not in Chinese.
    .replace(CJK_ALL, ' $& ').replace(/ +/g, ' ').trim()
    .replace(new RegExp('(?<=' + CJK.source + ') (?=' + CJK.source + ')', 'g'), '')
    // Initials: "j k rowling" and "jk rowling".
    .replace(/(?<=(?:^| )[a-z]) (?=[a-z](?: |$))/g, '');
  return simplify(plain);
}

const ROLE = /[原總主副文圖著編譯撰註注校輯述選講改合審口攝曲詞作繪]$|(?:故事|設計|企劃|編輯|選注|校注|譯寫)$/;
// The importers take these off names that really end in them, such as
// 池田大作, so the longer is as likely to be the name: the one with more books.
const PERHAPS = /[作繪合]$/;

/** 彼得.杜拉克(Peter F. Drucker) as ['彼得.杜拉克', 'Peter F. Drucker'], or null. */
function translated(name) {
  const m = /^([^()（）]+?)\s*[(（]([^()（）]*[a-z][^()（）]*)[)）]$/i.exec(name);
  if (!m || !CJK.test(m[1]) || CJK.test(m[2])) return null;
  return /[.．·‧・•]/.test(m[1]) || [...m[1]].length > 4 ? [m[1], m[2]] : null;
}

/**
 * `counts` is name -> books. `held` is the main name each had before, which it
 * keeps if it still can: the address of the page is made from it. Returns
 * name -> main name, for the names that get a page.
 */
function mainNames(counts, held = new Map(), hand = HAND) {
  const names = [...counts.keys()].filter((name) => !isPlaceholder(name));
  names.sort((a, b) => counts.get(b) - counts.get(a) || (a < b ? -1 : 1));

  const parent = new Map(names.map((name) => [name, name]));
  const root = (name) => {
    while (parent.get(name) !== name) name = parent.get(name);
    return name;
  };
  const members = new Map(names.map((name) => [name, [name]]));
  const apart = new Map();
  for (const group of hand.apart) {
    for (const a of group) apart.set(a, new Set([...(apart.get(a) || []), ...group.filter((b) => b !== a)]));
  }
  /** Puts the names of `b` under the main name of `a`. */
  const join = (a, b) => {
    const [x, y] = [root(a), root(b)];
    if (x === y) return;
    if (members.get(x).some((m) => apart.has(m) && members.get(y).some((o) => apart.get(m).has(o)))) return;
    parent.set(y, x);
    members.get(x).push(...members.get(y));
    members.delete(y);
  };

  for (const group of hand.same) {
    const known = group.filter((name) => parent.has(name));
    for (const name of known.slice(1)) join(known[0], name);
  }

  // `names` is sorted, so the first with a key has the most books.
  const by = (key) => {
    const first = new Map();
    for (const name of names) {
      const k = key(name);
      if (first.has(k)) join(first.get(k), name);
      else first.set(k, name);
    }
    return first;
  };
  // One address cannot open two pages.
  by(scopeSlug);
  const folded = by(fold);

  const books = (name) => members.get(root(name)).reduce((n, m) => n + counts.get(m), 0);
  for (const name of names) {
    const key = fold(name);
    const rest = fold(name.replace(ROLE, ''));
    const without = rest !== key && [...rest].length >= 3 && folded.get(rest);
    if (!without) continue;
    if (PERHAPS.test(name) && books(name) > books(without)) join(name, without);
    else join(without, name);
  }

  const originals = new Map();
  for (const name of names) {
    const t = translated(name);
    if (!t) continue;
    const key = fold(t[0]);
    if (!originals.has(key)) originals.set(key, new Map());
    originals.get(key).set(fold(t[1]), name);
  }
  for (const [key, found] of originals) {
    if (found.size !== 1 || !folded.has(key)) continue;
    const [whole] = found.values();
    const plain = folded.get(key);
    if (books(plain) > books(whole)) join(plain, whole);
    else join(whole, plain);
  }

  const wasMain = new Set(held.values());
  const out = new Map();
  for (const [main, group] of members) {
    const before = hand.same.some(([m]) => m === main) ? null : group.find((name) => wasMain.has(name) && fold(name) === fold(main));
    for (const name of group) out.set(name, before || main);
  }
  return out;
}

module.exports = { mainNames, fold };
