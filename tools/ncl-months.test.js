'use strict';

// Run with `npm run test:ncl`.

const assert = require('assert');
const { nclSources } = require('./lib/ncl-months');

const NOW = new Date('2026-12-22T00:00:00Z');
const guess = (stamp) => 'https://isbn.ncl.edu.tw/NEW_ISBNNet/opendata/' + stamp + '_isbn.csv';
const source = (period, url, altUrls) => ({ url, altUrls: altUrls || [], label: period, language: '', period });
const find = (sources, period) => sources.find((s) => s.period === period);

// The failure this exists for: a month registered as a guess before it came out.
{
  const out = nclSources(2026, new Map([['2026-10', 'https://x/uuid-10']]), [source('2026-10', guess('202610'))], NOW);
  assert.deepStrictEqual(find(out, '2026-10'), source('2026-10', 'https://x/uuid-10', [guess('202610')]));
}

// A month that has aged out of the listing keeps its underivable address.
{
  const old = source('2026-05', 'https://x/uuid-05', [guess('202605')]);
  assert.deepStrictEqual(find(nclSources(2026, new Map(), [old], NOW), '2026-05'), old);
}

// A month that has begun since the last import is added; a future one is not.
{
  const existing = [source('2026-11', guess('202611'))];
  assert.strictEqual(find(nclSources(2026, new Map(), existing, NOW), '2026-12').url, guess('202612'));
  const early = nclSources(2026, new Map(), [], new Date('2026-03-15T00:00:00Z'));
  assert.deepStrictEqual(early.map((s) => s.period), ['2026-01', '2026-02', '2026-03']);
}

// The current registry, with the listing unreachable, loses and changes nothing.
{
  for (const d of require('../datasets.json').datasets.filter((d) => d.adapter === 'ncl-isbn')) {
    const out = nclSources(d.year, new Map(), d.sources, NOW);
    for (const s of d.sources) assert.deepStrictEqual(find(out, s.period), s);
  }
}

console.log('ncl-months: ok');
