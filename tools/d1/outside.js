'use strict';

/**
 * The English titles loaded from Open Library (tools/open-library), which live
 * only in D1: they are not in git, in site/data/books.db or in the sitemap.
 *
 * What the tools that do handle those three need to know about them: which
 * rows they are, and what they add to the counts in `facet_counts`.
 */

const { FACET_LIMIT } = require('../../site/schema.js');

const DATASET = 'open-library';

/* Between the catalogue's own rows, numbered from 1, and the ones members add,
 * from 10^12 (workers/search/record.js). Inserted most read first. */
const ROWID_BASE = 500000000000;
const ROWID_END = 1000000000000;

/* What these rows can hold of each facet; classification and availability are
 * always empty. The keys are those of SQL_FACET in site/schema.js. */
const VALUES = {
  dataset: () => DATASET,
  source: () => DATASET + '#0',
  language: (r) => r.language || '',
  publisher: (r) => r.publisher || '',
  year: (r) => (r.year === null || r.year === undefined ? '' : String(r.year)),
  identifier: () => 'isbn',
};

const keyOf = (scope, facet, value) => JSON.stringify([scope, facet, value]);

/** What rows of { publisher, year, language } add to facet_counts: key -> n. */
function countFacets(rows) {
  const facets = Object.keys(VALUES);
  const counts = new Map();
  const add = (scope, facet, value) => {
    const k = keyOf(scope, facet, value);
    counts.set(k, (counts.get(k) || 0) + 1);
  };
  for (const row of rows) {
    const values = facets.map((f) => VALUES[f](row));
    facets.forEach((facet, i) => {
      if (!values[i]) return;
      add('', facet, values[i]);
      facets.forEach((other, j) => {
        if (i !== j && values[j]) add(facet + ':' + values[i], other, values[j]);
      });
    });
  }
  return counts;
}

/**
 * The facet_counts D1 should hold: the build's, plus these books.
 *
 * The build keeps the largest 200 values of each list. A value it left out has
 * a number we do not know, and a number that is wrong is worse than none: the
 * Worker counts live when one is missing. So a list within a scope only has its
 * existing values raised, while in the whole catalogue's lists, which readers
 * see, `countOwn(facet, values)` says how many of its own books the catalogue
 * has for the large values that are missing.
 */
function mergeFacets(own, outside, countOwn) {
  const out = new Map(own);
  const missing = {};
  for (const [k, n] of outside) {
    if (own.has(k)) { out.set(k, own.get(k) + n); continue; }
    const [scope, facet, value] = JSON.parse(k);
    if (scope === '') (missing[facet] = missing[facet] || []).push([value, n]);
  }
  for (const facet of Object.keys(missing)) {
    const top = missing[facet].sort((a, b) => b[1] - a[1]).slice(0, FACET_LIMIT);
    const held = countOwn(facet, top.map(([value]) => value));
    for (const [value, n] of top) out.set(keyOf('', facet, value), n + (held.get(value) || 0));
  }
  return out;
}

module.exports = { DATASET, ROWID_BASE, ROWID_END, countFacets, mergeFacets, keyOf };
