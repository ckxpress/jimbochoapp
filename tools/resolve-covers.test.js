/**
 * Does the cover resolver skip the ISBN-10 twin when ISBN-13 already found a
 * cover, without skipping separate editions of the same book?
 *
 *   node tools/resolve-covers.test.js
 */
'use strict';

const { editionGroups, planGroups, resolveGroups } = require('./resolve-covers.js');

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (detail ? '  — ' + detail : ''));
  if (!ok) failures++;
}

async function run() {
  console.log('\nresolve-covers\n');

  /* ---- 1. edition grouping ---- */
  {
    const records = [
      {
        isbn: '9789881234560',
        isbns: [
          { isbn13: '9789881234560', isbn10: '9881234560' }, // hardback
          { isbn13: '9789881234577', isbn10: '9881234579' }, // paperback
        ],
      },
      // Duplicate of the hardback from another dataset — must deduplicate.
      {
        isbn: '9789881234560',
        isbns: [{ isbn13: '9789881234560', isbn10: '9881234560' }],
      },
      // 979-prefix ISBN-13 (no ISBN-10 exists).
      {
        isbn: '9791000000001',
        isbns: [{ isbn13: '9791000000001' }],
      },
      // Bare rec.isbn without isbns[].
      {
        isbn: '9780000000012',
      },
    ];

    const groups = editionGroups(records);
    check(
      'keeps separate isbns[] entries as separate groups and deduplicates across records',
      groups.length === 4 &&
        groups[0].join(',') === '9789881234560,9881234560' &&
        groups[1].join(',') === '9789881234577,9881234579' &&
        groups[2].join(',') === '9791000000001' &&
        groups[3].join(',') === '9780000000012',
      JSON.stringify(groups)
    );

    // If one record only has ISBN-10 and a later record carries the pair, they
    // merge into one group with ISBN-13 still tried first.
    const merged = editionGroups([
      { isbn: '9881234560' },
      { isbns: [{ isbn13: '9789881234560', isbn10: '9881234560' }] },
    ]);
    check(
      'merges a standalone ISBN-10 with its later pair and puts ISBN-13 first',
      merged.length === 1 && merged[0].join(',') === '9789881234560,9881234560',
      JSON.stringify(merged)
    );
  }

  /* ---- 2. planning against an existing cache ---- */
  {
    const groups = [
      ['9781111111111', '111111111X'], // isbn13 already hit, isbn10 uncached -> skip both
      ['9782222222222', '222222222X'], // isbn13 cached miss, isbn10 uncached -> probe isbn10 only
      ['9783333333333', '333333333X'], // isbn10 already hit, isbn13 uncached -> skip both
      ['9784444444444', '444444444X'], // both cached misses -> skip both
      ['9785555555555', '555555555X'], // neither cached -> probe both
    ];
    const cache = {
      '9781111111111': 'https://books.google.com/cover/1',
      '9782222222222': null,
      '333333333X': 'https://books.google.com/cover/3',
      '9784444444444': null,
      '444444444X': null,
    };

    const inc = planGroups(groups, cache, { recheck: false });
    check(
      'incremental plan skips uncached twin when its partner already resolved',
      inc.pending.length === 2 &&
        inc.pending[0].join(',') === '222222222X' &&
        inc.pending[1].join(',') === '9785555555555,555555555X' &&
        inc.skippedCachedTwins === 2,
      'pending=' + JSON.stringify(inc.pending) + ' skippedCachedTwins=' + inc.skippedCachedTwins
    );

    const recheck = planGroups(groups, cache, { recheck: true });
    check(
      'recheck plan keeps every full group so ISBN-13 runs before ISBN-10',
      recheck.pending.length === 5 &&
        recheck.pending.every((g) => g.length === 2) &&
        recheck.skippedCachedTwins === 0,
      recheck.pending.length + ' groups'
    );
  }

  /* ---- 3. live skipping, fallback, concurrency, and separate editions ---- */
  {
    const records = [
      {
        // Two editions on one record: hardback hits on ISBN-13, paperback misses
        // on ISBN-13 and hits on ISBN-10.
        isbns: [
          { isbn13: '9781000000001', isbn10: '1000000001' },
          { isbn13: '9781000000002', isbn10: '1000000002' },
        ],
      },
      {
        // Single edition that misses on both.
        isbns: [{ isbn13: '9781000000003', isbn10: '1000000003' }],
      },
    ];
    const covers = {
      '9781000000001': 'https://books.google.com/cover/hb',
      '1000000001': 'https://books.google.com/cover/hb-10',
      '1000000002': 'https://books.google.com/cover/pb-10',
    };
    const probed = [];
    const probeStub = async (isbn) => {
      probed.push(isbn);
      // Async yield so concurrent workers would race if pairs were split.
      await new Promise((r) => setTimeout(r, 5));
      return covers[isbn] || null;
    };

    const cache = {};
    const { pending } = planGroups(editionGroups(records), cache, { recheck: false });
    const stats = await resolveGroups(pending, cache, { probe: probeStub, concurrency: 6 });

    check(
      'skips ISBN-10 twin when ISBN-13 hits, even under concurrency',
      !probed.includes('1000000001') && stats.skipped === 1,
      'probed=' + JSON.stringify(probed)
    );
    check(
      'still probes separate isbns[] edition and falls back to its ISBN-10 on miss',
      probed.includes('9781000000002') &&
        probed.includes('1000000002') &&
        cache['1000000002'] === covers['1000000002'],
      'pb=' + cache['1000000002']
    );
    check(
      'probes both ISBN-13 and ISBN-10 when ISBN-13 misses',
      probed.includes('9781000000003') &&
        probed.includes('1000000003') &&
        cache['9781000000003'] === null &&
        cache['1000000003'] === null,
      'done=' + stats.done + ' found=' + stats.found
    );

    // A follow-up incremental run with the populated cache must do zero probes.
    const nextPlan = planGroups(editionGroups(records), cache, { recheck: false });
    check(
      'subsequent incremental run skips the uncached ISBN-10 twin of the hit',
      nextPlan.pending.length === 0 && nextPlan.skippedCachedTwins === 1,
      JSON.stringify(nextPlan)
    );
  }

  /* ---- 4. --limit budgeting and resumption across runs ---- */
  {
    const records = [
      { isbns: [{ isbn13: '9782000000001', isbn10: '2000000001' }] }, // hits on 13 -> 1 lookup, skips 10
      { isbns: [{ isbn13: '9782000000002', isbn10: '2000000002' }] }, // misses on 13 -> hits limit before 10
      { isbns: [{ isbn13: '9782000000003', isbn10: '2000000003' }] }, // untouched in run 1
    ];
    const hits = new Set(['9782000000001', '2000000002', '9782000000003']);
    const groups = editionGroups(records);
    const cache = {};

    const probedRun1 = [];
    const run1 = await resolveGroups(planGroups(groups, cache).pending, cache, {
      concurrency: 1,
      limit: 2,
      probe: async (isbn) => {
        probedRun1.push(isbn);
        return hits.has(isbn) ? 'https://books.google.com/cover/' + isbn : null;
      },
    });
    check(
      'limit caps actual lookups and does not charge skipped twins against the budget',
      run1.done === 2 &&
        run1.skipped === 1 &&
        probedRun1.join(',') === '9782000000001,9782000000002',
      JSON.stringify({ run1, probedRun1 })
    );

    // Run 2 picks up 2000000002 (whose 13 missed) and group 3, while skipping 2000000001.
    const probedRun2 = [];
    const plan2 = planGroups(groups, cache);
    const run2 = await resolveGroups(plan2.pending, cache, {
      concurrency: 4,
      probe: async (isbn) => {
        probedRun2.push(isbn);
        return hits.has(isbn) ? 'https://books.google.com/cover/' + isbn : null;
      },
    });
    check(
      'next run resumes cleanly from cached misses while keeping skipped twins skipped',
      plan2.skippedCachedTwins === 1 &&
        run2.done === 2 &&
        run2.found === 2 &&
        run2.skipped === 1 &&
        !probedRun2.includes('2000000001') &&
        probedRun2.includes('2000000002') &&
        probedRun2.includes('9782000000003') &&
        !probedRun2.includes('2000000003'),
      JSON.stringify({ plan2, run2, probedRun2 })
    );

    // High concurrency still never exceeds limit.
    const probedCap = [];
    const capRes = await resolveGroups(
      [
        ['9783000000001', '3000000001'],
        ['9783000000002', '3000000002'],
        ['9783000000003', '3000000003'],
        ['9783000000004', '3000000004'],
      ],
      {},
      {
        concurrency: 6,
        limit: 2,
        probe: async (isbn) => {
          probedCap.push(isbn);
          await new Promise((r) => setTimeout(r, 5));
          return null;
        },
      }
    );
    check(
      'limit is never exceeded even when concurrency is higher than limit',
      capRes.done === 2 && probedCap.length === 2,
      'probed=' + probedCap.length
    );
  }

  /* ---- 5. --recheck ---- */
  {
    const groups = [
      ['9784000000001', '4000000001'],
      ['9784000000002', '4000000002'],
    ];
    const cache = {
      '9784000000001': 'https://books.google.com/old/1',
      '4000000001': 'https://books.google.com/old/1',
      '9784000000002': 'https://books.google.com/old/2',
      '4000000002': 'https://books.google.com/old/2',
    };
    const probed = [];
    const { pending } = planGroups(groups, cache, { recheck: true });
    const res = await resolveGroups(pending, cache, {
      concurrency: 4,
      probe: async (isbn) => {
        probed.push(isbn);
        if (isbn === '9784000000001') return 'https://books.google.com/new/1';
        return null;
      },
    });
    check(
      'recheck skips ISBN-10 when ISBN-13 hits and re-probes ISBN-10 when ISBN-13 misses',
      probed.includes('9784000000001') &&
        !probed.includes('4000000001') &&
        probed.includes('9784000000002') &&
        probed.includes('4000000002') &&
        cache['9784000000001'] === 'https://books.google.com/new/1' &&
        cache['9784000000002'] === null &&
        cache['4000000002'] === null &&
        res.skipped === 1,
      JSON.stringify({ probed, res })
    );
  }

  console.log(failures ? '\n✗ ' + failures + ' failed\n' : '\n✓ all passed\n');
  process.exit(failures ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
