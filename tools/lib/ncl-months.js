'use strict';

/**
 * Where each month of the Taiwan ISBN feed (dataset 6730) is downloaded from.
 *
 * The catalogue lists a rolling twelve months, and the newer ones sit under
 * addresses that cannot be worked out from the date, so a month registered
 * before it was published holds a guess that never starts working. Every
 * import therefore re-reads the listing and passes it through here.
 */

const PREDICTABLE = 'https://isbn.ncl.edu.tw/NEW_ISBNNet/opendata/';

/**
 * The sources for one year, in month order.
 *
 * @param {number} year
 * @param {Map<string, string>} listed   "2026-10" -> address, as advertised now
 * @param {object[]} existing            the sources already in datasets.json
 * @param {Date} now
 *
 * A listed address wins. A month the listing no longer carries keeps the
 * address it was last known by, because that is the only record of it: the
 * month has aged out and the address cannot be derived. Only a month never
 * seen in either falls back to the predictable form.
 */
function nclSources(year, listed, existing, now) {
  const known = new Map((existing || []).map((s) => [s.period, s]));
  const sources = [];

  for (let month = 1; month <= 12; month++) {
    // Months that have not started yet are left out entirely, rather than
    // registered and then reported missing on every future import.
    if (Date.UTC(year, month - 1, 1) > now.getTime()) break;

    const mm = String(month).padStart(2, '0');
    const key = year + '-' + mm;
    const predictable = PREDICTABLE + year + mm + '_isbn.csv';
    const address = listed.get(key);

    if (!address && known.has(key)) {
      sources.push(known.get(key));
      continue;
    }

    sources.push({
      url: address || predictable,
      // Either address may be the live one; try both before calling it missing.
      altUrls: address && address !== predictable ? [predictable] : [],
      label: key,
      language: '',
      period: key,
    });
  }

  return sources;
}

module.exports = { nclSources };
