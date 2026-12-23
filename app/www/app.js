/* Runs inside the phone app, before any of the site's own scripts, on every
 * page of justbooks.store. The site itself does not know about the app: what
 * a browser would give it and a WebView does not is filled in here.
 *
 * Phone is app/android/app/src/main/java/store/justbooks/app/Phone.java, and
 * app/ios/App/App/Phone.swift on an iPhone.
 */
(function () {
  'use strict';

  if (window !== window.top) return;

  function phone(method, options) {
    return window.Capacitor.nativePromise('Phone', method, options || {});
  }

  /* ---------------- an installed app, as far as the site can tell ---------------- */

  // So the site shows its loading screen and never offers to install itself.
  var realMatchMedia = window.matchMedia;
  window.matchMedia = function (query) {
    var asked = /^\s*\(\s*display-mode\s*:\s*standalone\s*\)\s*$/.test(query);
    return realMatchMedia.call(window, asked ? 'all' : query);
  };
  // How Safari says it. The site then allows for the clock above the page.
  if (/iPhone/.test(navigator.userAgent)) {
    Object.defineProperty(navigator, 'standalone', { value: true });
  }

  /* ---------------- barcodes ---------------- */

  // The site already looks for this and falls back to its own reader when it
  // is missing, fails, or finds nothing (site/shelf-scan.js).
  window.BarcodeDetector = function () {};
  window.BarcodeDetector.getSupportedFormats = function () { return Promise.resolve(['ean_13']); };
  window.BarcodeDetector.prototype.detect = function (canvas) {
    var jpeg = canvas.toDataURL('image/jpeg', 0.92).split(',')[1];
    return phone('barcodes', { image: jpeg }).then(function (found) {
      return found.codes.map(function (code) { return { rawValue: code, format: 'ean_13' }; });
    });
  };

  /* ---------------- saving a file ---------------- */

  // A WebView ignores <a download>. The site uses it for the FPS code, which
  // has to reach the photo album to be paid on the same phone, and for the
  // shelf's backup file.
  function local(a) {
    return a.hasAttribute('download') && /^(data|blob):/.test(a.href);
  }

  function save(a) {
    var name = a.download || 'justbooks';
    fetch(a.href).then(function (res) { return res.blob(); }).then(function (blob) {
      return new Promise(function (resolve, reject) {
        var reader = new FileReader();
        reader.onload = function () { resolve(String(reader.result).split(',')[1] || ''); };
        reader.onerror = function () { reject(reader.error); };
        reader.readAsDataURL(blob);
      }).then(function (data) {
        return phone('save', { name: name, type: blob.type, data: data });
      });
    }).catch(function (err) {
      alert('未能儲存檔案：' + (err && err.message));
    });
  }

  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[download]');
    if (!a || !local(a)) return;
    e.preventDefault();
    save(a);
  }, true);

  // A link that was never put in the page gets no event the listener above
  // could see.
  var realClick = HTMLElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (!this.isConnected && local(this)) save(this);
    else realClick.call(this);
  };

  /* ---------------- the strips behind the clock and the buttons ---------------- */

  var root, dark = null;

  function bars() {
    var theme = root.getAttribute('data-theme');
    var now = root.classList.contains('splash') ||
      (theme ? theme === 'dark' : realMatchMedia.call(window, '(prefers-color-scheme: dark)').matches);
    if (now === dark) return;
    dark = now;
    phone('bars', { dark: now });
  }

  /* ---------------- handing over from the app's own loading screen ---------------- */

  document.addEventListener('DOMContentLoaded', function () {
    root = document.documentElement;
    bars();
    new MutationObserver(bars).observe(root, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    realMatchMedia.call(window, '(prefers-color-scheme: dark)').addEventListener('change', bars);
    // Two frames: the page's copy of the screen has been drawn by then.
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { phone('ready'); });
    });
  });
})();
