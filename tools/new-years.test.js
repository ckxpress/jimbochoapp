'use strict';

// Run with `npm run test:years`.

const assert = require('assert');
const { newYears } = require('./lib/new-years');

const reg = [2024, 2026].map((year) => ({ adapter: 'hkpl-bro', year })).concat({ adapter: '3ook' });
const at = (date) => newYears(reg, 'hkpl-bro', new Date(date));

assert.deepStrictEqual(at('2026-12-31T23:59:59Z'), []);
assert.deepStrictEqual(at('2027-01-05T18:00:00Z'), [2027]);
assert.deepStrictEqual(at('2028-01-05T18:00:00Z'), [2027, 2028], 'catches up after a missed year');
assert.deepStrictEqual(newYears(reg, 'ncl-isbn', new Date('2027-01-05T00:00:00Z')), [], 'a series nobody imports');

console.log('new-years: ok');
