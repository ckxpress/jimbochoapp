/**
 * The barcode reader against drawn barcodes, spoiled the way photos are.
 *
 *   node tools/ean13.test.js
 */
'use strict';

const { readIsbnBarcodes, checkDigitOk, isbnFrom, isEnglish } = require('../site/ean13.js');

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (ok || detail === undefined ? '' : '  — ' + JSON.stringify(detail)));
  if (!ok) failures++;
}

/* The EAN-13 patterns as published, written out rather than taken from the
   reader, so a mistake in its table cannot agree with itself. */
const LEFT = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const SETS = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
const flip = (s) => [...s].map((c) => (c === '0' ? '1' : '0')).join('');
function modules(code) {
  const right = (d) => flip(LEFT[d]);
  const g = (d) => [...right(d)].reverse().join('');
  const set = SETS[code[0]];
  return '101' + [...code.slice(1, 7)].map((d, i) => (set[i] === 'L' ? LEFT[d] : g(d))).join('') +
    '01010' + [...code.slice(7)].map(right).join('') + '101';
}

let seed = 5;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

/** A photo of a pale cover with a barcode on it. */
function photo(code, o) {
  o = { unit: 3, angle: 0, blur: 0, noise: 6, shade: 0, ...o };
  const w = 900, h = 700;
  const bars = modules(code);
  const rad = o.angle * Math.PI / 180;
  const gray = new Uint8Array(w * h);
  const over = 3; // samples per pixel side
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let s = 0; s < over * over; s++) {
        const px = x + ((s % over) + 0.5) / over - w / 2, py = y + (Math.floor(s / over) + 0.5) / over - h / 2;
        const u = (px * Math.cos(rad) + py * Math.sin(rad)) / o.unit + 47.5;
        const t = (-px * Math.sin(rad) + py * Math.cos(rad)) / o.unit;
        const inside = u >= 0 && u < 95 && Math.abs(t) < 30;
        v += inside && bars[Math.floor(u)] === '1' ? 40 : 215;
      }
      gray[y * w + x] = Math.max(0, Math.min(255,
        v / (over * over) * (1 - o.shade * x / w) + (rand() - 0.5) * 2 * o.noise));
    }
  }
  for (let r = 0; r < o.blur; r++) {
    const copy = gray.slice();
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      let sum = 0;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) sum += copy[(y + j) * w + x + i];
      gray[y * w + x] = sum / 9;
    }
  }
  return { gray, width: w, height: h };
}

console.log('\nean13\n');
const CODE = '9789620701238';
const seen = (o, code) => readIsbnBarcodes(photo(code || CODE, o)).join();

check('check digits', checkDigitOk(CODE) && !checkDigitOk('9789620701239') && !checkDigitOk('978962070123'));
check('an ISBN as printed', isbnFrom('ISBN 978-962-07-0123-8') === CODE && isbnFrom('0-306-40615-2') === '9780306406157');
check('a misread one is refused', isbnFrom('978-962-07-0123-9') === '' && isbnFrom('0-306-40615-3') === '' && isbnFrom('') === '');
check('which ISBNs are English', isEnglish('9780143127741') && isEnglish('9781985680000') && isEnglish('9798215925676') && !isEnglish(CODE) && !isEnglish('9791032305690') && !isEnglish(''));
check('a level barcode', seen({}) === CODE, seen({}));
check('upside down', seen({ angle: 180 }) === CODE);
check('on its side', seen({ angle: 90 }) === CODE);
for (const angle of [8, 22, 40, 67, -35, 128]) check('turned ' + angle + '°', seen({ angle }) === CODE, seen({ angle }));
check('small: 1.6 pixels to a bar', seen({ unit: 1.6 }) === CODE);
check('close up: 9 pixels to a bar', seen({ unit: 9 }) === CODE);
check('slightly out of focus', seen({ blur: 2 }) === CODE);
check('half in shadow', seen({ shade: 0.6 }) === CODE);
check('noisy', seen({ noise: 25 }) === CODE);
let right = 0;
for (let n = 0; n < 20; n++) {
  let c = (n % 2 ? '978' : '979') + String(Math.floor(rand() * 1e9)).padStart(9, '0');
  c += (10 - [...c].reduce((s, d, i) => s + d * (i % 2 ? 3 : 1), 0) % 10) % 10;
  if (seen({ unit: 2.4, angle: n - 10 }, c) === c) right++;
}
check('twenty other ISBNs', right === 20, right);
check('something that is not a book', seen({}, '4901234567894') === '', seen({}, '4901234567894'));

const stripes = { width: 900, height: 700, gray: new Uint8Array(900 * 700) };
for (let i = 0; i < stripes.gray.length; i++) stripes.gray[i] = rand() * 255;
check('noise is not a barcode', readIsbnBarcodes(stripes).length === 0);

console.log(failures ? '\n' + failures + ' failed\n' : '\nall passed\n');
process.exit(failures ? 1 : 0);
