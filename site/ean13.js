/**
 * Reads the ISBN barcodes in a photograph.
 *
 * Chrome on Android has BarcodeDetector built in; Safari, which is every
 * browser on an iPhone, does not. A book's barcode is always the same kind,
 * an EAN-13 beginning 978 or 979, so reading just that one is short enough to
 * keep here rather than ship a general decoder.
 *
 * Lines are drawn across the photo at several angles, and along each one the
 * widths between dark and light are compared with the EAN patterns. A number counts once two lines agree on it and its check
 * digit is right.
 *
 * A pure function over one grey channel, like spine-split.js, and tested the
 * same way: tools/ean13.test.js.
 */
(function (root) {
  'use strict';

  /* Widths of the four runs of each digit on the left ("L", odd parity). The
     right side uses the same widths; "G" is L backwards. */
  var L = [
    [3, 2, 1, 1], [2, 2, 2, 1], [2, 1, 2, 2], [1, 4, 1, 1], [1, 1, 3, 2],
    [1, 2, 3, 1], [1, 1, 1, 4], [1, 3, 1, 2], [1, 2, 1, 3], [3, 1, 1, 2],
  ];
  var G = L.map(function (p) { return p.slice().reverse(); });
  /* Which of the six left digits are G, for each first digit. */
  var PARITY = {
    LLLLLL: 0, LLGLGG: 1, LLGGLG: 2, LLGGGL: 3, LGLLGG: 4,
    LGGLLG: 5, LGGGLL: 6, LGLGLG: 7, LGLGGL: 8, LGGLGL: 9,
  };

  function checkDigitOk(isbn) {
    if (!/^\d{13}$/.test(isbn)) return false;
    var sum = 0;
    for (var i = 0; i < 13; i++) sum += Number(isbn[i]) * (i % 2 ? 3 : 1);
    return sum % 10 === 0;
  }

  /** The ISBN-13 in what was read or typed, from either length, or ''. */
  function isbnFrom(text) {
    var s = String(text || '').toUpperCase().replace(/[^0-9X]/g, '');
    if (/^97[89]\d{10}$/.test(s)) return checkDigitOk(s) ? s : '';
    if (!/^\d{9}[\dX]$/.test(s)) return '';
    var sum = 0;
    var i;
    for (i = 0; i < 10; i++) sum += (s[i] === 'X' ? 10 : Number(s[i])) * (10 - i);
    if (sum % 11) return '';
    s = '978' + s.slice(0, 9);
    for (i = 0; i < 10; i++) if (checkDigitOk(s + i)) return s + i;
    return '';
  }

  /** Whether an ISBN-13 was issued for an English-speaking country: 978-0, 978-1
      and 979-8. These are looked up at Open Library when the catalogue lacks
      them. */
  function isEnglish(isbn) {
    return /^(978[01]|9798)\d+$/.test(isbn || '');
  }

  /**
   * @param image {{ gray: Uint8Array, width: number, height: number }}
   * @returns {string[]} the ISBNs seen, most often seen first
   */
  function readIsbnBarcodes(image) {
    var votes = {};
    // Barcodes are nearly always level or on their side, so those first.
    var angles = [0, 90, 15, -15, 75, 105, 30, -30, 60, 120, 45, -45];
    for (var a = 0; a < angles.length; a++) {
      scanAngle(image, angles[a], votes);
      if (a >= 1 && agreed(votes).length) break;
    }
    return agreed(votes);
  }

  function agreed(votes) {
    return Object.keys(votes)
      .filter(function (isbn) { return votes[isbn] >= 2; })
      .sort(function (x, y) { return votes[y] - votes[x]; });
  }

  function scanAngle(image, degrees, votes) {
    var w = image.width;
    var h = image.height;
    var rad = degrees * Math.PI / 180;
    var dx = Math.cos(rad);
    var dy = Math.sin(rad);
    var half = Math.ceil((Math.abs(w * dx) + Math.abs(h * dy)) / 2);
    var across = (Math.abs(w * dy) + Math.abs(h * dx)) / 2;
    // A barcode on a book is about a tenth of its height or more.
    var gap = Math.max(4, Math.min(w, h) / 90);

    for (var off = -across + gap / 2; off < across; off += gap) {
      var cx = w / 2 - dy * off;
      var cy = h / 2 + dx * off;
      var line = new Float32Array(2 * half);
      var n = 0;
      for (var t = -half; t < half; t++) {
        var x = cx + dx * t;
        var y = cy + dy * t;
        if (x < 0 || y < 0 || x >= w - 1 || y >= h - 1) continue;
        line[n++] = sample(image.gray, w, x, y);
      }
      if (n < 95) continue;
      // Sensitive for a soft photo, then coarse for a grainy one.
      var found = {};
      readLine(line, n, 14, found);
      readLine(line, n, 60, found);
      Object.keys(found).forEach(function (isbn) { votes[isbn] = (votes[isbn] || 0) + 1; });
    }
  }

  function sample(gray, w, x, y) {
    var x0 = x | 0;
    var y0 = y | 0;
    var fx = x - x0;
    var fy = y - y0;
    var i = y0 * w + x0;
    return (gray[i] * (1 - fx) + gray[i + 1] * fx) * (1 - fy) +
      (gray[i + w] * (1 - fx) + gray[i + w + 1] * fx) * fy;
  }

  /**
   * `step` is how many grey levels a change must be to count: below it is
   * grain. The line becomes its alternating peaks and dips, and each edge is
   * where it passes halfway between one and the next. That follows shadows,
   * and thin bars that a soft focus has turned grey, without having to guess
   * how large the barcode is.
   */
  function readLine(line, n, step, found) {
    var turns = [];
    var hi = 0;
    var lo = 0;
    var i;
    for (i = 1; i < n; i++) {
      var rising = turns.length && turns[turns.length - 1].dark;
      if (line[i] > line[hi]) hi = i;
      if (line[i] < line[lo]) lo = i;
      if ((rising || !turns.length) && line[hi] - line[i] >= step) {
        turns.push({ at: hi, dark: false });
        lo = i;
      } else if ((!rising || !turns.length) && line[i] - line[lo] >= step) {
        turns.push({ at: lo, dark: true });
        hi = i;
      }
    }
    // The margin after the last bar has no further turn to announce it.
    if (turns.length) turns.push(turns[turns.length - 1].dark ? { at: hi, dark: false } : { at: lo, dark: true });

    var edges = [];
    for (i = 0; i + 1 < turns.length; i++) {
      var middle = (line[turns[i].at] + line[turns[i + 1].at]) / 2;
      var x = turns[i].at;
      while (x < turns[i + 1].at && (line[x + 1] < middle) === turns[i].dark) x++;
      edges.push({ at: x + (middle - line[x]) / (line[x + 1] - line[x] || 1), dark: turns[i + 1].dark });
    }

    var widths = [];
    for (i = 0; i + 1 < edges.length; i++) widths.push(edges[i + 1].at - edges[i].at);
    var backwards = widths.slice().reverse();
    for (i = 0; i + 59 <= widths.length; i++) {
      // 59 runs begin and end dark, so the same test serves both directions.
      if (!edges[i].dark) continue;
      var isbn = decode(widths, i) || decode(backwards, widths.length - i - 59);
      if (isbn) found[isbn] = true;
    }
  }

  /** 59 runs: guard 3, six digits 24, middle 5, six digits 24, guard 3. */
  function decode(widths, at) {
    var total = 0;
    var i;
    for (i = 0; i < 59; i++) total += widths[at + i];
    var unit = total / 95;
    if (unit < 0.8) return '';
    var guards = [0, 1, 2, 27, 28, 29, 30, 31, 56, 57, 58];
    for (i = 0; i < guards.length; i++) {
      var g = widths[at + guards[i]] / unit;
      if (g < 0.3 || g > 2) return '';
    }

    var parity = '';
    var digits = '';
    for (i = 0; i < 12; i++) {
      var hit = digit(widths, at + (i < 6 ? 3 + i * 4 : 32 + (i - 6) * 4), i < 6);
      if (!hit) return '';
      if (i < 6) parity += hit.set;
      digits += hit.value;
    }
    var first = PARITY[parity];
    if (first === undefined) return '';
    var isbn = first + digits;
    return /^97[89]/.test(isbn) && checkDigitOk(isbn) ? isbn : '';
  }

  function digit(widths, at, left) {
    var sum = widths[at] + widths[at + 1] + widths[at + 2] + widths[at + 3];
    var best = null;
    var bestError = 0.9; // of seven modules, summed over the four runs
    for (var set = 0; set < (left ? 2 : 1); set++) {
      var table = set ? G : L;
      for (var v = 0; v < 10; v++) {
        var error = 0;
        for (var k = 0; k < 4; k++) {
          var d = widths[at + k] * 7 / sum - table[v][k];
          error += d * d;
        }
        if (error < bestError) { bestError = error; best = { value: v, set: set ? 'G' : 'L' }; }
      }
    }
    return best;
  }

  var api = { readIsbnBarcodes: readIsbnBarcodes, checkDigitOk: checkDigitOk, isbnFrom: isbnFrom, isEnglish: isEnglish };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.Ean13 = api;
})(typeof window !== 'undefined' ? window : null);
