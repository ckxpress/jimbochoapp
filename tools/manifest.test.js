'use strict';

/**
 * The Android manifests are copies of the ordinary one with other maskable
 * icons. Checks that the rest has not drifted, and that Chrome's icon choice
 * gives the logo to the launcher and the blank to the launch screen.
 *
 *   node tools/manifest.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, '..', 'site');
const read = (name) => JSON.parse(fs.readFileSync(path.join(SITE, name), 'utf8'));
const web = read('site.webmanifest');

// Densities each file serves; index.html switches above 3. Under 2 (rare now)
// the logo still shows on the launch screen.
const FILES = {
  'site-android.webmanifest': [2, 2.25, 2.55, 2.625, 2.75, 3],
  'site-android-hd.webmanifest': [3.1, 3.5, 4],
};

Object.keys(FILES).forEach((name) => {
  const android = read(name);
  assert.deepStrictEqual({ ...android, icons: 0 }, { ...web, icons: 0 }, name + ': only icons may differ');

  const masks = android.icons.filter((i) => i.purpose === 'maskable');
  masks.forEach((i) => {
    const png = fs.readFileSync(path.join(SITE, i.src));
    assert.strictEqual(png.readUInt32BE(16) + 'x' + png.readUInt32BE(20), i.sizes, i.src);
  });

  // Chromium's ManifestIconSelector: the smallest icon at least the ideal size.
  const pick = (dp, density) => masks
    .map((i) => ({ src: i.src, over: parseInt(i.sizes, 10) - Math.round(dp * density) }))
    .filter((i) => i.over >= 0)
    .sort((a, b) => a.over - b.over)[0].src;

  FILES[name].forEach((density) => {
    assert(/launcher/.test(pick(83, density)), name + ': launcher at ' + density);
    assert(/blank/.test(pick(128, density)), name + ': launch screen at ' + density);
  });
});

console.log('all passed');
