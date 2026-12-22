/**
 * Finding a 順豐自提點 (an SF Station or SF Locker) by its number or by an
 * address.
 *
 * The whole Hong Kong list is a small file (site/data/sf-points.json, written
 * by tools/fetch-sf-points.js), so the search runs here, in the browser, and
 * what a reader types about where they live is never sent anywhere.
 *
 * A reader may type an area (旺角), a number (H852FA91P) or their own full
 * address, which no pickup point has. So: points containing every word typed
 * come first, and when there are none, the points sharing the most pairs of
 * neighbouring characters with what was typed — the same street or estate.
 */

/** A Hong Kong number as SF writes them: 852M, 852A3004, H852FE01P. Macau's
 *  start with 853. SF's published list lags its newest lockers, so a number
 *  can be right without being on it. */
var SF_CODE = /^H?852[A-Z0-9]{1,8}$/;

function sfCode(s) {
  var code = String(s || '').normalize('NFKC').replace(/\s+/g, '').toUpperCase();
  return SF_CODE.test(code) ? code : '';
}

/** One spelling for characters and widths that addresses mix freely. */
function normalizeAddress(s) {
  return String(s || '').normalize('NFKC').toLowerCase()
    .replace(/臺/g, '台').replace(/邨/g, '村').replace(/舖/g, '鋪')
    .replace(/[\s,，、。.．()（）\-–—_/#'"「」]+/g, ' ').trim();
}

function pointText(p) {
  return normalizeAddress([p.code, p.district, p.address, p.name].join(' '));
}

function pairs(s) {
  var out = {};
  s.split(' ').forEach(function (word) {
    for (var i = 0; i < word.length - 1; i++) out[word.slice(i, i + 2)] = true;
  });
  return Object.keys(out);
}

/**
 * @returns {{exact: boolean, total: number, points: object[]}} exact is false
 *   when the points are only near what was typed.
 */
function searchSfPoints(points, query, limit) {
  var max = limit || 20;
  var q = normalizeAddress(query);
  if (q.replace(/ /g, '').length < 2) return { exact: true, total: 0, points: [] };
  var words = q.split(' ');
  var hits = points.filter(function (p) {
    var text = pointText(p);
    // Spaces in a printed address fall anywhere, so look past them too.
    var solid = text.replace(/ /g, '');
    return words.every(function (w) { return text.indexOf(w) !== -1 || solid.indexOf(w) !== -1; });
  });
  if (hits.length) return { exact: true, total: hits.length, points: hits.slice(0, max) };

  // Rare pairs say more than common ones: 朗豪 finds one building, 九龍 half
  // the city.
  var wanted = pairs(q);
  var texts = points.map(function (p) { return pointText(p).replace(/ /g, ''); });
  var weight = {};
  wanted.forEach(function (w) {
    var n = texts.filter(function (t) { return t.indexOf(w) !== -1; }).length;
    weight[w] = n ? Math.log(1 + points.length / n) : 0;
  });
  // An area named in the address outweighs everything else: 朗豪坊 in 旺角 must
  // not lead to 朗屏 in 元朗. The stations' districts are the area names.
  var all = wanted.reduce(function (sum, w) { return sum + weight[w]; }, 0);
  var solidQuery = q.replace(/ /g, '');
  var areas = {};
  points.forEach(function (p) {
    var area = normalizeAddress(p.district);
    if (area.length > 1 && solidQuery.indexOf(area) !== -1) areas[area] = true;
  });
  areas = Object.keys(areas);
  var scored = points.map(function (p, i) {
    var score = areas.some(function (a) { return texts[i].indexOf(a) !== -1; }) ? all : 0;
    wanted.forEach(function (w) { if (weight[w] && texts[i].indexOf(w) !== -1) score += weight[w]; });
    return { p: p, score: score, i: i };
  }).filter(function (s) { return s.score > 0; });
  scored.sort(function (a, b) { return b.score - a.score || a.i - b.i; });
  // Those close to the best match, and a few more in the same area in case the
  // nearest is a residents-only locker; the rest share only a stray pair.
  var near = scored.filter(function (s, rank) { return s.score >= scored[0].score * (rank < 8 ? 0.25 : 0.6); });
  return { exact: false, total: near.length, points: near.slice(0, max).map(function (s) { return s.p; }) };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { sfCode: sfCode, searchSfPoints: searchSfPoints, normalizeAddress: normalizeAddress };
}
if (typeof window !== 'undefined') {
  window.sfCode = sfCode;
  window.searchSfPoints = searchSfPoints;
}
