'use strict';

/**
 * The Android manifest is a copy of the ordinary one with other maskable
 * icons. Checks that the rest has not drifted, and that Chrome's icon choice
 * still gives the logo to the launcher and the blank to the launch screen.
 *
 *   node tools/manifest.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, '..', 'site');
const read = (name) => JSON.parse(fs.readFileSync(path.join(SITE, name), 'utf8'));
const web = read('site.webmanifest');
const android = read('site-android.webmanifest');

assert.deepStrictEqual({ ...android, icons: 0 }, { ...web, icons: 0 }, 'only icons may differ');

const masks = android.icons.filter((i) => i.purpose === 'maskable');
masks.forEach((i) => assert(fs.existsSync(path.join(SITE, i.src)), i.src));

// Chromium's ManifestIconSelector: the smallest icon at least the ideal size.
const pick = (dp, density) => masks
  .map((i) => ({ src: i.src, over: parseInt(i.sizes, 10) - Math.round(dp * density) }))
  .filter((i) => i.over >= 0)
  .sort((a, b) => a.over - b.over)[0].src;

// Below 2.6 (720p phones) the logo still shows on the launch screen: one file
// cannot be both big enough for 4x launchers and too small for those.
[2.625, 2.75, 3, 3.5, 4].forEach((density) => {
  assert.strictEqual(pick(83, density), 'icons/icon-maskable-332.png', 'launcher at ' + density);
  assert.strictEqual(pick(128, density), 'icons/splash-blank-512.png', 'launch screen at ' + density);
});

console.log('all passed');
