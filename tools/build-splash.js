#!/usr/bin/env node
'use strict';

/**
 * Draws the iOS launch images in site/splash/ by photographing #splash in
 * site/index.html at every size its apple-touch-startup-image links name.
 *
 *   node tools/build-splash.js
 *
 * Run by hand after changing the loading screen; the images are committed.
 * Needs Playwright with Chromium, which the site itself does not.
 */

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const SITE = path.join(__dirname, '..', 'site');
const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf8');
const css = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
const splash = /<div id="splash"[\s\S]*?<\/div>/.exec(html)[0];
const links = [...html.matchAll(/pixel-ratio: (\d)\)[^>]*href="splash\/(\d+)x(\d+)\.png"/g)];

(async () => {
  const out = path.join(SITE, 'splash');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out);
  const browser = await chromium.launch();
  for (const [, ratio, w, h] of links) {
    const page = await browser.newPage({
      viewport: { width: w / ratio, height: h / ratio },
      deviceScaleFactor: Number(ratio),
    });
    await page.setContent('<!doctype html><html class="splash"><style>' + css + '</style>' + splash);
    await page.screenshot({ path: path.join(out, w + 'x' + h + '.png') });
    await page.close();
  }
  await browser.close();
  console.log(links.length + ' launch images → site/splash/');
})();
