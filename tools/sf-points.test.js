'use strict';
// The 順豐自提點 search, against the list the site ships.
const { searchSfPoints, sfCode } = require('../site/sf-points.js');
const { points } = require('../site/data/sf-points.json');

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok ? '' : '\n       ' + JSON.stringify(detail)));
  if (!ok) failures++;
}
const top = (r) => r.points.slice(0, 5).map((p) => p.code + ' ' + p.address);

check('every point has a Hong Kong number and an address', points.every((p) => sfCode(p.code) === p.code && p.address), points.filter((p) => !p.address));
check('no number is listed twice', new Set(points.map((p) => p.code)).size === points.length);
check('stations, lockers and partner shops', ['station', 'locker', 'partner'].every((k) => points.some((p) => p.kind === k)));
check('hours never land in the name', !points.some((p) => /^\d\d:\d\d|小時$/.test(p.name || '')), points.filter((p) => /小時$/.test(p.name || '')).slice(0, 3));

let r = searchSfPoints(points, '旺角');
check('an area', r.exact && r.total > 5 && r.points.length <= 20, r.total);
r = searchSfPoints(points, 'h852fe01p');
check('a number, in any case', r.exact && r.total === 1 && r.points[0].code === 'H852FE01P', top(r));
r = searchSfPoints(points, '沙田 禾輋');
check('two words both match', r.exact && r.total > 0 && r.points.every((p) => /沙田/.test(p.address) && /禾輋/.test(p.address)), top(r));
r = searchSfPoints(points, '禾輋村');
check('村 finds 邨', r.total > 0 && r.points.every((p) => /禾輋/.test(p.address)), top(r));
r = searchSfPoints(points, '新界沙田大圍美田路30號美林邨美楓樓12樓1203室');
check('a full home address finds the points nearest it', !r.exact && /美林|美田路/.test(r.points[0].address), top(r));
r = searchSfPoints(points, '旺角亞皆老街8號朗豪坊辦公大樓30樓');
check('the area in an address outweighs a chance match elsewhere', r.total >= 5 && r.points.slice(0, 5).every((p) => /旺角/.test(p.address + p.district)), top(r));
r = searchSfPoints(points, '旺');
check('one character is too little', r.total === 0, r.total);
r = searchSfPoints(points, 'zzqqxx');
check('nonsense finds nothing', r.total === 0, top(r));

check('sfCode takes full-width and spaces', sfCode(' ｈ852 fe01p ') === 'H852FE01P');
check('sfCode refuses Macau and prose', sfCode('853A') === '' && sfCode('旺角') === '' && sfCode('852') === '');

console.log(failures ? '\n' + failures + ' failed' : '\nall passed');
process.exit(failures ? 1 : 0);
