/* Runs the debug build on the connected phone or emulator and checks what the
 * app adds to the site. It only reads justbooks.store: nothing is sent.
 *
 *   node test/phone.mjs [folder for screenshots]
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';

const APP = 'store.justbooks.app';
const shots = process.argv[2] || 'build/shots';
mkdirSync(shots, { recursive: true });

const adb = (...args) => execFileSync('adb', args, { maxBuffer: 64 << 20 });
const sh = (command) => adb('shell', command).toString().trim();
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const shot = (name) => writeFileSync(`${shots}/${name}.png`, adb('exec-out', 'screencap', '-p'));

let failed = 0;
function check(what, ok, got) {
  console.log(`${ok ? '✓' : '✗'} ${what}${ok ? '' : `: ${JSON.stringify(got)}`}`);
  if (!ok) failed++;
}

/** Evaluates an expression in the app's page, over the WebView's own debugger. */
async function page(expression) {
  const pid = sh(`pidof ${APP}`);
  adb('forward', 'tcp:9333', `localabstract:webview_devtools_remote_${pid}`);
  const tabs = await (await fetch('http://127.0.0.1:9333/json')).json();
  const socket = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((open, no) => { socket.onopen = open; socket.onerror = no; });
  const answer = new Promise((got) => { socket.onmessage = (m) => got(JSON.parse(m.data)); });
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
  const { result } = await answer;
  socket.close();
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails.exception));
  return result.result.value;
}

async function until(expression, seconds = 60) {
  let last;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(1000)) {
    try { last = await page(expression); if (last) return last; } catch (e) { last = String(e); }
  }
  return last;
}

const open = (link) => sh(`am start -W -a android.intent.action.VIEW -d '${link}' ${APP}`);

// A fresh emulator says it has started before it is connected.
const online = () => sh('ping -c 1 -W 2 justbooks.store >/dev/null 2>&1 && echo yes || true') === 'yes';
for (let i = 0; i < 60 && !online(); i++) await wait(1000);

// "… isn't responding" boxes of other apps, common on a slow emulator, would
// cover this one. Its own are looked for at the end.
sh('settings put global hide_error_dialogs 1');

sh(`am force-stop ${APP}`);
sh(`pm clear ${APP}`);
sh('logcat -c');
sh(`am start -n ${APP}/.MainActivity`);
// The launch screen, then the page's own over it: the words must not move.
for (let i = 1; i <= 6; i++) { await wait(300); shot(`1-launch-${i}`); }
check('the site opens', (await until(`document.querySelectorAll('#grid .card:not(:has(.skeleton)), #grid a').length > 3 && location.host`)) === 'justbooks.store');
await wait(3000);
shot('2-home');
check('the site takes it for an installed app', await page(`matchMedia('(display-mode: standalone)').matches && sessionStorage.getItem('splashed') === '1'`));
check('other media queries still work', await page(`matchMedia('(min-width: 1px)').matches && !matchMedia('(min-width: 9999px)').matches`));

const codes = await page(`(async () => {
  // 9786267792230 drawn as bars.
  const L = ['0001101','0011001','0010011','0111101','0100011','0110001','0101111','0111011','0110111','0001011'];
  const flip = (s) => s.replace(/./g, (c) => 1 - c), back = (s) => [...s].reverse().join('');
  const d = [...'9786267792230'].map(Number), side = 'LGGLGL'; // for a first digit of 9
  const bits = '101' + d.slice(1, 7).map((n, i) => side[i] === 'L' ? L[n] : back(flip(L[n]))).join('') + '01010' + d.slice(7).map((n) => flip(L[n])).join('') + '101';
  const c = document.createElement('canvas'); c.width = 700; c.height = 500;
  const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 700, 500); x.fillStyle = '#000';
  [...bits].forEach((b, i) => { if (b === '1') x.fillRect(100 + i * 5, 120, 5, 240); });
  return (await new BarcodeDetector({ formats: ['ean_13'] }).detect(c)).map((f) => f.rawValue).join();
})()`).catch(String);
check('a barcode is read', codes === '9786267792230', codes);

await page(`(() => {
  const c = document.createElement('canvas'); c.width = c.height = 40;
  const a = document.createElement('a'); a.download = 'test-code.gif'; a.textContent = 'x';
  a.href = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  document.body.append(a); a.click(); a.remove();
  const b = document.createElement('a'); b.download = 'test-shelf.json';
  b.href = URL.createObjectURL(new Blob(['{"owned":[]}'], { type: 'application/json' })); b.click();
})()`);
await wait(3000);
const pictures = sh('ls /sdcard/Pictures/義守書店 2>&1 || true'), downloads = sh('ls /sdcard/Download 2>&1 || true');
check('the FPS code is saved to the album as a PNG', /test-code.*\.png/.test(pictures), pictures);
check('the shelf file is saved to Downloads', /test-shelf.*\.json/.test(downloads), downloads);

const camera = sh(`cmd package query-activities -a android.media.action.IMAGE_CAPTURE | grep -c packageName=`);
check('the emulator has a camera app', Number(camera) > 0, camera);
await until(`!document.documentElement.classList.contains('splash')`);
await page(`(() => {
  const input = document.createElement('input'); input.type = 'file'; input.accept = 'image/*'; input.setAttribute('capture', 'environment'); input.click();
})()`);
await wait(6000);
const front = sh('dumpsys activity activities | grep -m1 -E "topResumedActivity|mResumedActivity"');
check('拍照 opens the camera, not a file list', /camera/i.test(front) && !/documentsui/i.test(front), front);
shot('3-camera');
sh(`am start -n ${APP}/.MainActivity`);
// A key or link sent before a window can take it counts as the app not responding.
for (let i = 0; i < 30 && !sh('dumpsys window | grep mCurrentFocus || true').includes(APP); i++) await wait(1000);

open('https://justbooks.store/isbn/9786267792230');
check('a book link opens in the app', String(await until(`location.pathname.startsWith('/isbn/') && document.title.length > 0 && location.pathname`)).startsWith('/isbn/'));
await wait(4000);
shot('4-book');

// A made-up code: the page asks for the email address before it uses it.
open('https://justbooks.store/?mode=signIn&oobCode=not-a-real-code');
const asked = await until(`location.hash === '#/signin-confirm' && location.hash`);
check('a sign-in link reaches the sign-in page', asked === '#/signin-confirm', asked);
await wait(2000);
shot('5-sign-in-link');

// The form a browser uses to pass it on: appLink in site/market.js.
open('https://justbooks.store/isbn/9786267792230');
await until(`location.pathname.startsWith('/isbn/')`);
sh(`am start -W -c android.intent.category.BROWSABLE 'intent://justbooks.store/?mode=signIn&oobCode=not-a-real-code#Intent;scheme=https;package=${APP};end'`);
const passed = await until(`location.hash === '#/signin-confirm' && location.hash`);
check('a browser can pass a sign-in on to the app', passed === '#/signin-confirm', passed);

// The same link with no connection, in an app that has nothing saved yet.
sh('cmd connectivity airplane-mode enable');
sh(`pm clear ${APP}`);
await wait(3000);
open('https://justbooks.store/?mode=signIn&oobCode=not-a-real-code');
const offline = await until(`location.pathname === '/offline.html' && location.pathname`, 30);
check('without a connection the app says so', offline === '/offline.html', offline);
await wait(3000);
shot('6-offline');
// It is sometimes killed on its way out, after writing the file (status 137).
const windows = () => sh('rm -f /sdcard/window.xml; uiautomator dump /sdcard/window.xml >/dev/null || true; cat /sdcard/window.xml');
let seen = windows();
// Another app's "… isn't responding" box can come up in spite of the setting above.
const waitButton = seen.match(/android:id\/aerr_wait"[^>]*bounds="\[(\d+),(\d+)\]/);
if (waitButton) {
  sh(`input tap ${Number(waitButton[1]) + 20} ${Number(waitButton[2]) + 20}`);
  await wait(2000);
  seen = windows();
}
// The page's own text is not in there: a WebView lists it only for a screen reader.
check('and the launch screen makes way for it', seen.includes('webview') && !seen.includes('因為義') && await page(`document.body.innerText.includes('再試一次')`), seen.slice(-600));
sh('cmd connectivity airplane-mode disable');
const back = await until(`location.hash === '#/signin-confirm' && location.hash`, 90);
check('and opens the same link once connected', back === '#/signin-confirm', back || await page(`[location.href, navigator.onLine, history.length].join()`).catch(String));

// Named directly, as another app could. Newer Androids refuse this by themselves.
try { sh(`am start -n ${APP}/.MainActivity -a android.intent.action.VIEW -d 'https://example.com/'`); } catch { /* refused */ }
await wait(2000);
check('another site cannot be opened inside the app', (await page('location.host')) === 'justbooks.store');

sh(`am force-stop ${APP}`);
sh('cmd uimode night yes');
sh(`am start -n ${APP}/.MainActivity`);
await until(`document.querySelectorAll('#grid a').length > 3`);
await wait(4000);
check('dark mode follows the phone', await page(`matchMedia('(prefers-color-scheme: dark)').matches`));
shot('7-dark');
sh('cmd uimode night no');

const crashes = sh(`logcat -d -b crash | grep -c ${APP} || true`);
check('no crashes', crashes === '0', sh('logcat -d -b crash | tail -40'));

const stuck = sh(`logcat -d -b events | grep am_anr || true`);
if (stuck) console.log(`not responding at some point:\n${stuck}`);
check('the app never stops responding', !stuck.includes(APP), stuck);

console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
