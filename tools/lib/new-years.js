'use strict';

/**
 * Which years a yearly dataset is missing: everything after the newest one
 * registered, up to the current year. Older gaps are left alone, since a year
 * someone removed should not come back by itself.
 *
 * @param {object[]} datasets   the registry's datasets
 * @param {string} adapter      which yearly series to look at
 * @param {Date} now
 */
function newYears(datasets, adapter, now) {
  const years = datasets.filter((d) => d.adapter === adapter && d.year).map((d) => d.year);
  const out = [];
  if (!years.length) return out;
  for (let year = Math.max(...years) + 1; year <= now.getUTCFullYear(); year++) out.push(year);
  return out;
}

module.exports = { newYears };
