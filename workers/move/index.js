/**
 * jimbocho.app → justbooks.store.
 *
 * A plain 301 would lose every reader's shelf: 我的書架 lives in the
 * browser's storage for the old address, and the new address cannot read it.
 * So every path on jimbocho.app answers with this one small page instead. It
 * runs at the old origin, reads the shelf there, and goes to the same place on
 * justbooks.store with the shelf in the URL fragment (#carry=…), which the
 * browser never sends to any server. site/app.js merges it on arrival.
 * Readers with no shelf go straight through.
 *
 * Crawlers and anything else without JavaScript get the same address on the
 * new domain from the meta refresh and the canonical link.
 *
 * Deploy: Cloudflare → Workers & Pages → Create → "Hello World" Worker, name
 * it jimbocho-move, paste this file, Deploy. Then the Worker's Settings →
 * Domains & Routes → Add → Custom domain → jimbocho.app (and www.jimbocho.app
 * if it was in use). Leave db.jimbocho.app alone: the catalogue database is
 * still served from there.
 */
const TO = 'https://justbooks.store';

export default {
  async fetch(request) {
    const url = new URL(request.url);
    // Files the old address served directly — the database manifest, icons,
    // the service worker — go by a real redirect; only pages get the shelf hand-over.
    if (url.pathname !== '/' && !url.pathname.endsWith('.html')) {
      return Response.redirect(TO + url.pathname + url.search, 301);
    }
    const dest = TO + url.pathname + url.search;
    return new Response(page(dest), {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=3600',
        link: '<' + dest + '>; rel="canonical"',
      },
    });
  },
};

function page(dest) {
  const d = JSON.stringify(dest).replace(/</g, '\\u003c');
  const attr = dest.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  return `<!DOCTYPE html>
<html lang="zh-Hant-HK">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>神保町已搬到 justbooks.store</title>
<link rel="canonical" href="${attr}">
<noscript><meta http-equiv="refresh" content="0; url=${attr}"></noscript>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:32em;margin:15vh auto;padding:0 1em;color:#333}</style>
</head>
<body>
<p>神保町已搬到 <a href="${attr}">justbooks.store</a>，正在帶你過去…</p>
<script>
(function () {
  var dest = ${d};
  var to = location.hash || '';
  var carry = '';
  try {
    // 我的書架 (site/app.js, Shelf.key). Old v1 shelves were a list of ids.
    var raw = JSON.parse(localStorage.getItem('shelf.owned') || 'null');
    var items = {};
    if (Array.isArray(raw)) raw.forEach(function (id) { if (typeof id === 'string') items[id] = { p: null, at: null }; });
    else if (raw && raw.items) items = raw.items;
    if (Object.keys(items).length) {
      var bytes = new TextEncoder().encode(JSON.stringify({ items: items, to: to }));
      var bin = '';
      for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      carry = '#carry=' + btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
    }
  } catch (e) { /* storage blocked: go without the shelf */ }
  location.replace(dest + (carry || to));
})();
</script>
</body>
</html>`;
}
