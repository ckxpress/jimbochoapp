/**
 * The marketplace, in the browser: sign in, list the copies you have, ask
 * for the ones you want, and talk to the person on the other side.
 *
 * Kept out of app.js on purpose. app.js is the catalogue, and it works with
 * no account and no server; this file adds the parts that need both. app.js
 * calls in at four points — the router, the book page, the community record
 * lookup and the menu — and if auth-config.js is empty, none of them do
 * anything, so the catalogue is exactly what it was.
 *
 * Sign-in is Firebase email link, spoken to over its REST API rather than
 * through the Firebase SDK. The site has no npm dependencies and no build
 * step, the SDK would be the largest script on the page, and email link needs
 * three calls: send the link, exchange the code in it for tokens, and refresh
 * the ID token hourly. The Worker verifies the token; nothing here is trusted.
 *
 * Everything a person typed is escaped on the way into the page. Book titles,
 * names, notes and messages are all written by strangers.
 */
(function () {
  'use strict';

  var CONFIG = window.JIMBOCHO_AUTH || {};
  var ENABLED = !!(CONFIG.apiKey && CONFIG.projectId);
  var STORE = 'market.auth';
  var PENDING = 'market.pendingEmail';
  var api = ''; // the Worker's origin, from the manifest

  var CONDITION = { 'new': '全新', 'like-new': '近全新', good: '良好', fair: '尚可', poor: '有瑕疵' };
  var REQUEST_STATUS = {
    asked: '等待回覆', accepted: '已落單', declined: '已婉拒', cancelled: '已取消', posted: '已寄出', received: '已收到',
  };
  var PAYMENT_STATUS = {
    pending: '未付款', paid: '已付款', payout_due: '待轉賬給賣家', paid_out: '已轉賬給賣家', refund_due: '待退款', refunded: '已退款',
  };

  /* ---------------------------------------------------------------- utils */

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function price(p) {
    if (p === null || p === undefined) return '未定價';
    if (Number(p) === 0) return '免費送出';
    return 'HK$' + Number(p).toLocaleString('zh-HK');
  }

  function when(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return d.toLocaleDateString('zh-HK', { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function bookLink(id, title) {
    return '<a href="#/book/' + encodeURIComponent(id) + '">' + esc(title || id) + '</a>';
  }

  function userLink(u) {
    if (!u) return '';
    return '<a href="#/u/' + encodeURIComponent(u.uid) + '">' + esc(u.name || '書友') + '</a>';
  }

  /* ---------------------------------------------------------------- auth */

  function session() {
    var s = null;
    try { s = JSON.parse(localStorage.getItem(STORE) || 'null'); } catch (e) { s = null; }
    // A session from another Firebase project (the site moved from
    // jimbocho-app to justbooks-store) can never be accepted by the API.
    if (s && s.project !== CONFIG.projectId) {
      localStorage.removeItem(STORE);
      return null;
    }
    return s;
  }

  function saveSession(s) {
    if (s) localStorage.setItem(STORE, JSON.stringify(s));
    else localStorage.removeItem(STORE);
    updateMenu();
  }

  function signedIn() {
    return !!(session() && session().refreshToken);
  }

  function identity(path, body) {
    return fetch('https://identitytoolkit.googleapis.com/v1/' + path + '?key=' + encodeURIComponent(CONFIG.apiKey), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(firebaseError(data));
        return data;
      });
    });
  }

  function firebaseError(data) {
    var code = (data && data.error && data.error.message) || '';
    if (/INVALID_EMAIL/.test(code)) return '電郵地址格式不正確。';
    if (/INVALID_OOB_CODE|EXPIRED_OOB_CODE/.test(code)) return '登入連結已失效或用過了，請重新索取。';
    if (/TOO_MANY_ATTEMPTS/.test(code)) return '嘗試次數太多，請稍後再試。';
    if (/OPERATION_NOT_ALLOWED/.test(code)) return '電郵連結登入尚未啟用。';
    return '登入失敗（' + (code || '未知錯誤') + '）';
  }

  /* The link in the email comes back to the site's root with ?mode=signIn
     &oobCode=… (Firebase console → Authentication → Templates → action URL
     set to the site's own address). The code is exchanged here, then removed
     from the address bar so a reload or a shared URL does not replay it. */
  function sendLink(email) {
    var back = location.origin + location.pathname;
    // The sign-in email may be opened in another browser (a mail app's own),
    // where this one's storage is not: so the invite rides in the link too.
    var invite = localStorage.getItem(INVITE);
    if (invite) back += '?invite=' + encodeURIComponent(invite);
    localStorage.setItem(PENDING, email);
    return identity('accounts:sendOobCode', {
      requestType: 'EMAIL_SIGNIN',
      email: email,
      continueUrl: back,
      canHandleCodeInApp: true,
    });
  }

  function linkCode() {
    var params = new URLSearchParams(location.search);
    if (params.get('mode') === 'signIn' && params.get('oobCode')) return params.get('oobCode');
    // Opened through Firebase's own handler, which nests the original link.
    var nested = params.get('link') || params.get('continueUrl');
    if (nested) {
      try {
        var inner = new URL(nested).searchParams;
        if (inner.get('mode') === 'signIn' && inner.get('oobCode')) return inner.get('oobCode');
      } catch (e) { /* not a URL */ }
    }
    return '';
  }

  function finishLink(email, code) {
    return identity('accounts:signInWithEmailLink', { email: email, oobCode: code }).then(function (d) {
      localStorage.removeItem(PENDING);
      saveSession({
        project: CONFIG.projectId,
        email: d.email,
        idToken: d.idToken,
        refreshToken: d.refreshToken,
        exp: Date.now() + Number(d.expiresIn || 3600) * 1000,
      });
      history.replaceState(null, '', location.pathname + '#/me');
    });
  }

  function token() {
    var s = session();
    if (!s) return Promise.reject(new Error('signed-out'));
    if (s.idToken && s.exp - 60000 > Date.now()) return Promise.resolve(s.idToken);
    return fetch('https://securetoken.googleapis.com/v1/token?key=' + encodeURIComponent(CONFIG.apiKey), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(s.refreshToken),
    }).then(function (res) {
      return res.json().then(function (d) {
        if (!res.ok) {
          saveSession(null);
          throw new Error('signed-out');
        }
        s.idToken = d.id_token;
        s.refreshToken = d.refresh_token;
        s.exp = Date.now() + Number(d.expires_in || 3600) * 1000;
        saveSession(s);
        return s.idToken;
      });
    });
  }

  function signOut() {
    saveSession(null);
    me = null;
    location.hash = '#/';
    // The shelf and anything else held in memory for this account go too.
    location.reload();
  }

  /* ---------------------------------------------------------------- API */

  function call(method, path, body, needAuth) {
    var go = function (tok) {
      var headers = {};
      if (tok) headers.authorization = 'Bearer ' + tok;
      if (body) headers['content-type'] = 'application/json';
      var invite = tok && localStorage.getItem(INVITE);
      if (invite) headers['x-invite'] = invite;
      return fetch(api + path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined })
        .then(function (res) {
          return res.json().catch(function () { return {}; }).then(function (data) {
            if (!res.ok) {
              var err = new Error(data.error || ('HTTP ' + res.status));
              err.status = res.status;
              throw err;
            }
            return data;
          });
        });
    };
    if (needAuth === false) return go(null);
    if (!signedIn()) {
      var e = new Error('signed-out');
      e.status = 401;
      return Promise.reject(e);
    }
    return token().then(go);
  }

  var me = null;
  var payOn = false; // Airwallex configured on the Worker
  function loadMe(force) {
    if (me && !force) return Promise.resolve(me);
    return call('GET', '/api/me').then(function (d) {
      me = d.user;
      payOn = !!d.payments;
      localStorage.removeItem(INVITE); // a member now; the invite is spent
      return me;
    });
  }

  /* Refused because the profile lacks what a buyer or seller must have. */
  function needsProfile(err) {
    return !!err && /(phone number|FPS ID|SF pickup point) to your profile/.test(err.message || '');
  }

  /* Errors the reader can act on get said in words; a signed-out error
     sends them to sign in and back again. */
  function handle(err, host) {
    if (err && err.status === 403 && /invite only/.test(err.message || '')) {
      // Signed in with Firebase, but not a member: forget the sign-in.
      saveSession(null);
      me = null;
      host.innerHTML = '<h1>只限受邀加入</h1>' +
        '<p>義守書店目前只接受書友邀請加入。請向已加入的朋友索取邀請連結，打開連結後再登入。</p>' +
        (/used/.test(err.message) ? '<p class="mk-faint">這條邀請連結已經有人用過了。</p>' : '');
      return;
    }
    if (err && (err.status === 401 || err.message === 'signed-out')) {
      // The API refused the token: forget it, or the sign-in page (which
      // sends a signed-in reader to their account) and the account page
      // would bounce between each other for ever.
      if (err.status === 401) saveSession(null);
      sessionStorage.setItem('market.after', location.hash);
      location.hash = '#/signin';
      return;
    }
    if (needsProfile(err)) {
      // Buying or listing a book needs a phone number for the courier, buying
      // a 順豐自提點 to send it to, and listing a priced one an FPS ID. Send them to fill it
      // in, and back here afterwards.
      var needPoint = /SF pickup point/.test(err.message);
      alert(/FPS/.test(err.message)
        ? '請先在「我的帳戶」填寫手機號碼及收款戶口名稱，買家付款後我們會轉賬給你。填好後會帶你回到這裏。'
        : needPoint
          ? '請先在「我的帳戶」' + (/phone/.test(err.message) ? '填寫手機號碼及' : '') + '選擇順豐自提點，賣家會把書寄到那裏。填好後會帶你回到這裏。'
          : '請先在「我的帳戶」填寫手機號碼，方便速遞聯絡。填好後會帶你回到這裏。');
      if (/FPS/.test(err.message)) sessionStorage.setItem('market.needPayout', '1');
      else sessionStorage.removeItem('market.needPayout');
      if (needPoint) sessionStorage.setItem('market.needPoint', '1');
      else sessionStorage.removeItem('market.needPoint');
      sessionStorage.setItem('market.after', location.hash);
      location.hash = '#/me';
      return;
    }
    var msg = String((err && err.message) || err);
    if (/phone number/.test(msg)) msg = '請先在「我的帳戶」填寫手機號碼，方便速遞聯絡。';
    else if (/no such SF pickup point/.test(msg)) msg = '找不到這個順豐自提點，請重新搜尋並選擇。';
    else if (/waiting for the buyer to pay/.test(msg)) msg = '買家付款後才可以寄出。';
    else if (/pay for the book first/.test(msg)) msg = '請先付款。';
    else if (/not a valid Hong Kong mobile/.test(msg)) msg = '這不是有效的香港手機號碼（8 位數字，以 4 至 9 開頭）。如果是其他地區的手機，請更改區號。';
    else if (/needs a country code/.test(msg)) msg = '請在手機號碼前面的格子填寫區號，例如 +852。';
    else if (/FPS ID should be/.test(msg)) msg = '收款 FPS 應該是手機號碼（連區號）、電郵或 FPS 識別碼。';
    else if (/name on the receiving account/.test(msg)) msg = '請填寫收款戶口名稱。';
    else if (/payment provider/.test(msg)) msg = '付款服務暫時出錯，請稍後再試。';
    else if (/just bought this copy|not available/.test(msg)) msg = '這本書剛剛被其他書友買了。';
    else if (/cannot take orders/.test(msg)) msg = '這位賣家暫時未能接單。';
    else if (/already been sent/.test(msg)) msg = '書已經寄出，不能再標記為沒有了。';
    else if (/only mark it gone/.test(msg)) msg = '這本書已有人落單，只可以標記為「已沒有了」。';
    else if (/daily limit/.test(msg)) msg = '今天的操作次數已達上限，請明天再試。';
    else if (/suspended/.test(msg)) msg = '此帳戶已被暫停。';
    if (host) {
      var p = document.createElement('p');
      p.className = 'mk-error';
      p.textContent = msg;
      // A page that never loaded keeps its error; a placeholder alone after
      // the message fades reads as a page still loading.
      if (/^\s*載入中…\s*$/.test(host.textContent)) {
        host.innerHTML = '';
        host.appendChild(p);
        return;
      }
      host.prepend(p);
      // On a phone the top of the box can be a screen away from the button
      // that was pressed; an error out of sight reads as nothing happening.
      if (p.scrollIntoView) p.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(function () { p.remove(); }, 10000);
    } else {
      alert(msg);
    }
  }

  /* ---------------------------------------------------------------- menu */

  function updateMenu() {
    var link = document.getElementById('market-link');
    if (!link) return;
    link.hidden = !ENABLED;
    link.textContent = signedIn() ? '我的帳戶' : '登入';
    link.href = signedIn() ? '#/me' : '#/signin';
  }

  /* ---------------------------------------------------------------- views */

  var ROUTES = ['/signin', '/signin-confirm', '/me', '/requests', '/add'];
  var INVITE = 'market.invite'; // an invite code waiting to be spent on joining
  var pendingCode = '';

  function handles(path) {
    if (!ENABLED) return false;
    return ROUTES.indexOf(path) !== -1 || /^\/request\/[^/]+$/.test(path) || /^\/u\/[^/]+$/.test(path) ||
      /^\/invite\/[^/]+$/.test(path);
  }

  function render(path, host) {
    host.innerHTML = '<div class="mk"><p class="mk-faint">載入中…</p></div>';
    var box = host.firstChild;
    if (path === '/signin') return renderSignIn(box);
    if (path === '/signin-confirm') {
      if (!pendingCode) { location.hash = '#/signin'; return; }
      return renderConfirmEmail(host, pendingCode);
    }
    if (path === '/me') return renderMe(box);
    if (path === '/requests') return renderRequests(box);
    if (path === '/add') return renderAdd(box);
    var m = /^\/request\/(.+)$/.exec(path);
    if (m) return renderRequest(box, decodeURIComponent(m[1]));
    m = /^\/u\/(.+)$/.exec(path);
    if (m) return renderUser(box, decodeURIComponent(m[1]));
    m = /^\/invite\/(.+)$/.exec(path);
    if (m) return renderInvite(box, decodeURIComponent(m[1]));
  }

  /* #/invite/<code>: keep the code, then sign in as usual. */
  function renderInvite(box, code) {
    localStorage.setItem(INVITE, code.slice(0, 40));
    if (signedIn()) {
      box.innerHTML = '<h1>邀請</h1><p>你已經登入，不需要邀請。<a href="#/me">前往我的帳戶</a></p>';
      return;
    }
    location.hash = '#/signin';
  }

  function renderSignIn(box) {
    if (signedIn()) { location.hash = '#/me'; return; }
    var invited = !!localStorage.getItem(INVITE);
    box.innerHTML =
      '<h1>' + (invited ? '你獲邀加入義守書店' : '登入') + '</h1>' +
      '<p>輸入電郵地址，我們會寄一條登入連結給你，不用密碼。登入後可以上架你手上的書、索取別人的書。</p>' +
      (invited ? '' : '<p class="mk-faint">義守書店目前只限受邀加入：新書友請先打開朋友給你的邀請連結。已加入的書友直接登入即可。</p>') +
      '<form class="mk-form" id="mk-signin">' +
      '<label><span>電郵</span><input type="email" name="email" required autocomplete="email" inputmode="email"></label>' +
      '<button class="btn primary" type="submit">寄出登入連結</button>' +
      '</form><p class="mk-status" id="mk-status"></p>';
    var form = box.querySelector('#mk-signin');
    form.email.value = localStorage.getItem(PENDING) || '';
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var status = box.querySelector('#mk-status');
      var btn = form.querySelector('button');
      btn.disabled = true;
      status.textContent = '寄出中…';
      sendLink(form.email.value.trim()).then(function () {
        status.textContent = '已寄出。請打開電郵中的連結完成登入（可能在垃圾郵件匣）。';
      }, function (err) {
        status.textContent = err.message;
      }).then(function () { btn.disabled = false; });
    });
  }

  /* The link was opened on a device that did not ask for it, so the address
     is not in localStorage. Firebase requires it to match; ask for it. */
  function renderConfirmEmail(host, code) {
    host.innerHTML =
      '<div class="mk"><h1>完成登入</h1><p>請再輸入一次你的電郵地址，以確認是你本人。</p>' +
      '<form class="mk-form" id="mk-confirm"><label><span>電郵</span>' +
      '<input type="email" name="email" required autocomplete="email"></label>' +
      '<button class="btn primary" type="submit">登入</button></form><p class="mk-status"></p></div>';
    var form = host.querySelector('#mk-confirm');
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      finishLink(form.email.value.trim(), code).then(afterSignIn, function (err) {
        host.querySelector('.mk-status').textContent = err.message;
      });
    });
  }

  function afterSignIn() {
    var next = sessionStorage.getItem('market.after');
    sessionStorage.removeItem('market.after');
    location.hash = next || '#/me';
  }

  /* ------------------------------------------------------------- 順豐自提點 */

  var SF_KIND = { station: '順豐站', locker: '智能櫃', partner: '合作點' };
  var SF_SITE = 'https://hk.sf-express.com/hk/tc/more/sf-locker';
  var sfPoints = null;
  function loadSfPoints() {
    if (!sfPoints) {
      sfPoints = fetch('data/sf-points.json').then(function (r) {
        if (!r.ok) throw new Error('sf-points ' + r.status);
        return r.json();
      }).then(function (d) { return d.points; });
      sfPoints.catch(function () { sfPoints = null; }); // let the next try fetch again
    }
    return sfPoints;
  }

  function pointHtml(p) {
    return '<strong>' + esc(p.code) + '</strong>' +
      (p.unlisted ? '<div class="mk-faint">不在我們的名單上，請先到<a href="' + SF_SITE + '" target="_blank" rel="noopener">順豐網站</a>核對點碼和地址。</div>'
        : ' <span class="mk-tag">' + (SF_KIND[p.kind] || '') + '</span> ' + (p.kind === 'partner' ? esc(p.name || '') : '') +
          '<div>' + esc(p.address) + '</div>' + (p.hours ? '<div class="mk-faint">' + esc(p.hours) + '</div>' : ''));
  }

  /* Search by address, area or number, then tap one. Returns a function
     giving the chosen number, '' for none. */
  function pointPicker(host, current) {
    var chosen = current || null;
    host.innerHTML = '<label><span>順豐自提點</span><input type="search" autocomplete="off" enterkeyhint="search"' +
      ' placeholder="輸入地址、地區或點碼搜尋"></label>' +
      '<div class="mk-sf-chosen"></div><p class="mk-faint" role="status"></p><ul class="mk-sf-list"></ul>';
    var input = host.querySelector('input');
    var status = host.querySelector('[role=status]');
    var list = host.querySelector('.mk-sf-list');
    var timer = null;

    function drawChosen() {
      var el = host.querySelector('.mk-sf-chosen');
      el.innerHTML = chosen ? pointHtml(chosen) + '<button class="linkish" type="button">移除</button>' : '';
      if (chosen) el.querySelector('button').addEventListener('click', function () { chosen = null; drawChosen(); });
      if (!input.value) status.textContent = chosen ? '' : '買書時寄到這裏。只有你買書的賣家看得到。';
    }

    function search() {
      var q = input.value;
      if (!q.trim()) { list.innerHTML = ''; status.textContent = ''; drawChosen(); return; }
      loadSfPoints().then(function (points) {
        if (input.value !== q) return; // typed on since
        var r = window.searchSfPoints(points, q, 20);
        // A full number we do not have: a new locker, most likely.
        var typed = window.sfCode(q);
        if (typed && !(r.exact && r.total)) r = { exact: true, total: 1, points: [{ code: typed, unlisted: true }] };
        status.textContent = !r.total
          ? (q.trim().length < 2 ? '請輸入最少兩個字。' : '找不到。試試輸入地區、街名或屋苑名稱。')
          : r.exact ? '找到 ' + r.total + ' 個' + (r.total > r.points.length ? '，顯示首 ' + r.points.length + ' 個；加上街名可收窄' : '') + '。按一下選擇。'
            : '沒有完全相符的地址，以下是最接近的自提點。';
        list.innerHTML = r.points.map(function (p, i) {
          return '<li><button type="button" data-i="' + i + '">' +
            (p.unlisted ? '<strong>' + esc(p.code) + '</strong><div class="mk-faint">不在我們的名單上，仍然使用這個點碼</div>' : pointHtml(p)) +
            '</button></li>';
        }).join('');
        list.querySelectorAll('button').forEach(function (b) {
          b.addEventListener('click', function () {
            chosen = r.points[Number(b.dataset.i)];
            input.value = '';
            list.innerHTML = '';
            drawChosen();
            status.textContent = '已選擇。請按「儲存」。順豐的自提點會變動，請到順豐網站核對是否仍然營業。';
          });
        });
      }, function () { status.textContent = '未能載入順豐自提點名單，請稍後再試。'; });
    }

    input.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(search, 200); });
    // Enter would submit the profile with the search half done.
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); clearTimeout(timer); search(); }
    });
    drawChosen();
    return function () { return chosen ? chosen.code : ''; };
  }

  /* A mobile is a country code and a number. The code starts at +852 and can
     be changed. `other` is a saved FPS that is not a mobile: an email or an
     FPS ID, from before the two fields became one. */
  function splitMobile(id) {
    id = String(id || '');
    var hk = id.match(/^(?:\+?852-?)?(\d{8})$/);
    if (hk) return { code: '+852', number: hk[1] };
    var abroad = id.match(/^(\+\d{1,3})-(\d+)$/);
    if (abroad) return { code: abroad[1], number: abroad[2] };
    return { code: '+852', number: /^\+/.test(id) ? id : '', other: id };
  }

  function joinMobile(code, number) {
    number = number.trim();
    code = code.replace(/\D/g, '').replace(/^0+/, '');
    // A number typed with its own + keeps that code.
    if (!number || !code || number.charAt(0) === '+') return number;
    return '+' + code + '-' + number.replace(/\D/g, '');
  }

  function renderMe(box) {
    if (!signedIn()) { location.hash = '#/signin'; return; }
    Promise.all([loadMe(true), call('GET', '/api/me/copies'), call('GET', '/api/me/wants'), call('GET', '/api/requests')])
      .then(function (r) {
        var u = r[0];
        var copies = r[1].copies;
        var wants = r[2].wants;
        var requests = r[3].requests;
        var paid = u.payout ? splitMobile(u.payout.fps_id) : null;
        // Someone paid by FPS but with no phone saved: offer that mobile.
        var tel = splitMobile(u.phone || (paid && !paid.other ? u.payout.fps_id : ''));
        // Paid somewhere other than this mobile, from when there were two
        // fields. It stays so until they tick the box to change it.
        // The account name is asked for with the first priced listing
        // (listForm). Here it is only for correcting it, or when something
        // else was refused for want of it.
        var askName = payOn && (u.payout || sessionStorage.getItem('market.needPayout'));
        var elsewhere = payOn && paid && (paid.other || paid.code !== tel.code || paid.number !== tel.number);
        var open = requests.filter(function (q) { return ['asked', 'accepted', 'posted'].indexOf(q.status) !== -1; });
        box.innerHTML =
          '<h1>我的帳戶</h1>' +
          '<p class="mk-faint">' + esc(u.email) + ' · <button class="linkish" id="mk-signout" type="button">登出</button></p>' +
          '<div class="mk-actions"><a class="btn" href="#/requests">交易 ' + (open.length ? '<span class="badge">' + open.length + '</span>' : '') + '</a>' +
          '<a class="btn" href="#/add">新增一本目錄沒有的書</a>' +
          '<a class="btn ghost" href="#/u/' + encodeURIComponent(u.uid) + '">我的公開頁</a></div>' +
          '<h2 class="section-title">個人資料</h2>' +
          '<form class="mk-form" id="mk-profile">' +
          '<label><span>名稱</span><input name="name" maxlength="40" required value="' + esc(u.name) + '"></label>' +
          '<label><span>手機號碼</span><span class="mk-mobile">' +
          '<input name="phone_code" type="tel" maxlength="6" aria-label="區號" value="' + esc(tel.code) + '">' +
          '<input name="phone" type="tel" aria-label="手機號碼" value="' + esc(tel.number) + '"></span></label>' +
          '<p class="mk-faint">' + (payOn ? '用於 FPS 收款或順豐收貨' : '用於順豐收貨') + '。買書時，賣家會看到這個號碼，方便寄出；賣書時，我們不會向買家顯示。</p>' +
          (elsewhere
            ? '<div class="mk-elsewhere"><p>你現時的 FPS 收款是 <strong>' + esc(u.payout.fps_id) + '</strong>，與手機號碼不同。</p>' +
              '<label><input type="checkbox" name="payout_switch"> 改用上面的手機號碼收款</label></div>'
            : '') +
          '<div class="mk-sf" id="mk-sf"></div>' +
          '<label><span>簡介</span><textarea name="bio" maxlength="500" rows="2">' + esc(u.bio) + '</textarea></label>' +
          (askName
            ? '<label><span>收款戶口名稱</span><input name="payout_name" maxlength="80" placeholder="銀行戶口上的英文名" value="' +
              esc(u.payout ? u.payout.name : '') + '"></label>' +
              '<p class="mk-faint">須與銀行戶口姓名相同，只用於轉賬給你。</p>'
            : '') +
          '<button class="btn primary" type="submit">儲存</button> <span class="mk-status"></span></form>' +
          '<h2 class="section-title">邀請朋友</h2><div id="mk-invites"><p class="mk-faint">載入中…</p></div>' +
          '<h2 class="section-title">我上架的書（' + copies.length + '）</h2>' +
          (copies.length ? '<ul class="mk-list">' + copies.map(copyRowMine).join('') + '</ul>'
            : '<p class="mk-faint">還沒有。打開任何一本書的頁面，按「我有這本，上架」。</p>') +
          '<h2 class="section-title">想要的書（' + wants.length + '）</h2>' +
          (wants.length ? '<ul class="mk-list">' + wants.map(wantRow).join('') + '</ul>'
            : '<p class="mk-faint">在書的頁面按「想要這本」，有人上架時這裏會顯示。</p>') +
          (u.role === 'admin' && payOn ? '<h2 class="section-title">管理：待轉賬／退款</h2><div id="mk-payouts"><p class="mk-faint">載入中…</p></div>' : '') +
          (u.role === 'admin' ? '<h2 class="section-title">管理：最近新增</h2><div id="mk-admin"><p class="mk-faint">載入中…</p></div>' : '');

        box.querySelector('#mk-signout').addEventListener('click', signOut);
        var form = box.querySelector('#mk-profile');
        var sfPoint = pointPicker(box.querySelector('#mk-sf'), u.sf_point);
        form.addEventListener('submit', function (e) {
          e.preventDefault();
          var change = {
            name: form.name.value, phone: joinMobile(form.phone_code.value, form.phone.value), bio: form.bio.value,
          };
          change.sf_point = sfPoint();
          // Paid at the mobile, unless they are paid elsewhere and have not
          // asked to change. No account name yet: they are not selling.
          if (askName && (u.payout || form.payout_name.value.trim())) {
            var keep = elsewhere && !(form.payout_switch.checked && change.phone);
            if (!keep || form.payout_name.value.trim() !== u.payout.name) {
              change.payout_fps = keep ? u.payout.fps_id : change.phone;
              change.payout_name = form.payout_name.value;
            }
          }
          form.querySelector('.mk-status').textContent = ''; // an earlier 已儲存
          call('PATCH', '/api/me', change).then(function (d) {
            me = u = d.user;
            if (elsewhere && change.payout_fps && change.payout_fps === change.phone) {
              elsewhere = false;
              form.querySelector('.mk-elsewhere').remove();
            }
            form.querySelector('.mk-status').textContent = '已儲存';
            var back = sessionStorage.getItem('market.after');
            var ready = d.user.phone && (!sessionStorage.getItem('market.needPayout') || d.user.payout) && (!sessionStorage.getItem('market.needPoint') || d.user.sf_point);
            if (back && ready) {
              sessionStorage.removeItem('market.needPayout');
              sessionStorage.removeItem('market.needPoint');
              sessionStorage.removeItem('market.after');
              location.hash = back;
            }
          }, function (err) { handle(err, form); });
        });
        box.querySelectorAll('[data-withdraw]').forEach(function (b) {
          b.addEventListener('click', function () {
            if (!confirm('下架這本書？')) return;
            call('DELETE', '/api/copies/' + encodeURIComponent(b.dataset.withdraw)).then(function () {
              renderMe(box);
            }, function (err) { handle(err, box); });
          });
        });
        box.querySelectorAll('[data-unwant]').forEach(function (b) {
          b.addEventListener('click', function () {
            call('DELETE', '/api/wants/' + encodeURIComponent(b.dataset.unwant)).then(function () {
              renderMe(box);
            }, function (err) { handle(err, box); });
          });
        });
        if (u.role === 'admin') renderAdmin(box.querySelector('#mk-admin'));
        if (u.role === 'admin' && payOn) renderPayouts(box.querySelector('#mk-payouts'));
        renderInvites(box.querySelector('#mk-invites'));
      })
      .catch(function (err) { handle(err, box); });
  }

  function copyRowMine(c) {
    var status = c.status === 'reserved' ? '<span class="mk-tag">已有人落單</span>' : c.status === 'hidden' ? '<span class="mk-tag">已被隱藏</span>' : '';
    return '<li>' + bookLink(c.book_id, c.title) + ' ' + status +
      '<div class="mk-faint">' + esc(price(c.price)) + ' · ' + esc(CONDITION[c.condition] || '狀況未填') + '</div>' +
      (c.status === 'available' ? '<button class="linkish" type="button" data-withdraw="' + esc(c.id) + '">下架</button>' : '') +
      '</li>';
  }

  function wantRow(w) {
    return '<li>' + bookLink(w.book_id, w.title) +
      (w.available ? ' <span class="mk-tag mk-good">' + w.available + ' 本可索取</span>' : '') +
      '<div class="mk-faint">' + (w.max_price !== null && w.max_price !== undefined ? '預算 ' + esc(price(w.max_price)) : '不限預算') + '</div>' +
      '<button class="linkish" type="button" data-unwant="' + esc(w.book_id) + '">移除</button></li>';
  }

  function renderAdmin(host) {
    call('GET', '/api/admin/recent').then(function (d) {
      host.innerHTML = '<ul class="mk-list">' + d.recent.map(function (r) {
        var after = {};
        try { after = JSON.parse(r.after || '{}') || {}; } catch (e) { /* ignore */ }
        var target = String(r.target || '');
        var kind = target.split(':')[0];
        var id = target.slice(kind.length + 1);
        var label = r.action === 'book.add' ? '新增書目：' + (after.title || id)
          : r.action === 'copy.add' ? '上架：' + (after.book_id || '') : '更新資料';
        var hideKind = kind === 'book' ? 'book' : kind === 'copy' ? 'copy' : '';
        return '<li><span class="mk-faint">' + esc(when(r.at)) + '</span> ' +
          '<a href="#/u/' + encodeURIComponent(r.uid) + '">' + esc(r.name || r.uid) + '</a> · ' + esc(label) +
          (hideKind ? ' <button class="linkish" data-hide="' + esc(hideKind) + '" data-id="' + esc(id) + '">隱藏</button>' : '') +
          ' <button class="linkish" data-hide="user" data-id="' + esc(r.uid) + '">停用帳戶</button></li>';
      }).join('') + '</ul>';
      host.querySelectorAll('[data-hide]').forEach(function (b) {
        b.addEventListener('click', function () {
          if (!confirm('確定？')) return;
          call('POST', '/api/admin/hide', { kind: b.dataset.hide, id: b.dataset.id }).then(function () {
            b.replaceWith(document.createTextNode('已處理'));
          }, function (err) { handle(err, host); });
        });
      });
    }, function (err) { handle(err, host); });
  }

  /* What Jimbocho owes: transfer it in Airwallex (or the bank), then record
     it here with the reference. */
  /* Each member can invite three friends; admins any number. */
  function renderInvites(host, data) {
    if (!data) {
      call('GET', '/api/me/invites').then(function (d) { renderInvites(host, d); }, function (err) { handle(err, host); });
      return;
    }
    var base = location.origin + location.pathname + '#/invite/';
    var unlimited = data.left === null;
    host.innerHTML =
      '<p class="mk-faint">義守書店只限受邀加入。' + (unlimited ? '你是管理員，邀請沒有上限。' : '你還可以邀請 ' + data.left + ' 位朋友。') + '</p>' +
      (data.invites.length ? '<ul class="mk-list">' + data.invites.map(function (i) {
        return '<li>' + (i.used_uid
          ? '已加入：<a href="#/u/' + encodeURIComponent(i.used_uid) + '">' + esc(i.used_name || '書友') + '</a>'
          : '<input class="mk-invite-link" readonly value="' + esc(base + i.code) + '"> ' +
            '<button class="linkish" type="button" data-copy="' + esc(base + i.code) + '">複製</button> · ' +
            '<button class="linkish" type="button" data-drop="' + esc(i.code) + '">取消</button>') +
          ' <span class="mk-faint">' + esc(when(i.created_at)) + '</span></li>';
      }).join('') + '</ul>' : '') +
      (unlimited || data.left > 0 ? '<button class="btn" type="button" id="mk-invite-new">產生邀請連結</button>' : '');
    var add = host.querySelector('#mk-invite-new');
    if (add) add.addEventListener('click', function () {
      add.disabled = true;
      call('POST', '/api/me/invites').then(function (d) { renderInvites(host, d); }, function (err) { add.disabled = false; alert(err.message); });
    });
    host.querySelectorAll('[data-copy]').forEach(function (b) {
      b.addEventListener('click', function () {
        var done = function () { b.textContent = '已複製'; };
        if (navigator.clipboard) navigator.clipboard.writeText(b.dataset.copy).then(done, function () {});
        else { b.previousElementSibling.select(); document.execCommand('copy'); done(); }
      });
    });
    host.querySelectorAll('[data-drop]').forEach(function (b) {
      b.addEventListener('click', function () {
        call('DELETE', '/api/me/invites/' + encodeURIComponent(b.dataset.drop)).then(function (d) { renderInvites(host, d); },
          function (err) { alert(err.message); });
      });
    });
  }

  function renderPayouts(host) {
    call('GET', '/api/admin/payouts').then(function (d) {
      if (!d.payouts.length) { host.innerHTML = '<p class="mk-faint">沒有待處理的款項。</p>'; return; }
      host.innerHTML = '<ul class="mk-list">' + d.payouts.map(function (p) {
        var refund = p.status === 'refund_due';
        var head = refund ? '退款給買家 ' + esc(p.buyer_name) : '轉賬給賣家 ' + esc(p.seller_name);
        var amount = refund ? p.amount : p.payout;
        var where = refund
          ? '買家：' + esc(p.buyer_email || '') + (p.buyer_phone ? ' · ' + esc(p.buyer_phone) : '') + '（請聯絡買家取得 FPS）'
          : 'FPS ' + esc(p.seller_fps || '（未填）') + ' · ' + esc(p.seller_account_name || '');
        return '<li><strong>' + head + ' HK$' + esc(amount) + '</strong>' +
          (p.overdue ? ' <span class="mk-tag">寄出超過 14 天，買家未確認</span>' : '') +
          '<div class="mk-faint">' + bookLink(p.book_id || '', p.title) + ' · 付款 HK$' + esc(p.amount) +
          (p.fee ? '，平台費 HK$' + esc(p.fee) : '') + ' · ' + esc(when(p.paid_at)) + '</div>' +
          '<div class="mk-faint">' + where + '</div>' +
          (p.auto_error ? '<div class="mk-faint">自動轉賬失敗：' + esc(p.auto_error) + '</div>' : '') +
          '<a href="#/request/' + encodeURIComponent(p.request_id) + '">查看交易</a> · ' +
          (d.auto && p.status === 'payout_due'
            ? '<button class="linkish" type="button" data-auto="' + esc(p.id) + '">以 Airwallex 轉賬</button> · '
            : '') +
          '<button class="linkish" type="button" data-settle="' + (refund ? 'refunded' : 'paid_out') + '" data-id="' + esc(p.id) + '">' +
          (refund ? '我已退款，標記完成' : '我已轉賬，標記完成') + '</button>' +
          (p.overdue ? ' · <button class="linkish" type="button" data-settle="refunded" data-id="' + esc(p.id) + '">我已退款，標記完成</button>' : '') +
          '</li>';
      }).join('') + '</ul>';
      host.querySelectorAll('[data-auto]').forEach(function (b) {
        b.addEventListener('click', function () {
          b.disabled = true;
          b.textContent = '轉賬中…';
          call('POST', '/api/admin/payouts/' + encodeURIComponent(b.dataset.auto) + '/auto').then(function () {
            renderPayouts(host);
          }, function (err) {
            alert('自動轉賬失敗：' + err.message);
            renderPayouts(host);
          });
        });
      });
      host.querySelectorAll('[data-settle]').forEach(function (b) {
        b.addEventListener('click', function () {
          // Says what it records, so it is not mistaken for a status label.
          var ref = prompt((b.dataset.settle === 'refunded' ? '確認你已把款項退回買家' : '確認你已把款項轉賬給賣家') +
            '。轉賬參考編號（可留空）：', '');
          if (ref === null) return;
          call('POST', '/api/admin/payouts/' + encodeURIComponent(b.dataset.id), { done: b.dataset.settle, ref: ref }).then(function () {
            renderPayouts(host);
          }, function (err) { handle(err, host); });
        });
      });
    }, function (err) { handle(err, host); });
  }

  function renderRequests(box) {
    call('GET', '/api/requests').then(function (d) {
      var rows = d.requests;
      box.innerHTML = '<a class="backlink" href="#/me">← 我的帳戶</a><h1>交易</h1>' +
        (rows.length ? '<ul class="mk-list">' + rows.map(function (q) {
          var who = q.role === 'buyer' ? '向 ' + esc(q.seller_name) + ' 索取' : esc(q.buyer_name) + ' 想要';
          return '<li><a href="#/request/' + encodeURIComponent(q.id) + '">' + esc(q.title || q.book_id) + '</a>' +
            ' <span class="mk-tag">' + esc(REQUEST_STATUS[q.status] || q.status) + '</span>' +
            '<div class="mk-faint">' + who + ' · ' + esc(when(q.updated_at)) + '</div>' +
            (q.last_message ? '<div class="mk-quote">' + esc(q.last_message) + '</div>' : '') + '</li>';
        }).join('') + '</ul>' : '<p class="mk-faint">還沒有交易。</p>');
    }, function (err) { handle(err, box); });
  }

  /* What each side can do next, in the order the exchange goes. */
  var NEXT = {
    seller: {
      asked: [['accept', '接受', true], ['decline', '婉拒'], ['gone', '這本書已沒有了']],
      accepted: [['posted', '已寄出', true], ['gone', '這本書已沒有了']],
    },
    buyer: { asked: [['cancel', '取消索取']], accepted: [['received', '已收到', true], ['cancel', '取消']], posted: [['received', '已收到', true]] },
  };

  /* Where the parcel goes: the seller copies it, the buyer checks it. */
  function shipTo(q) {
    if (q.ship_to === undefined || q.role === 'admin') return '';
    return '<div class="mk-sf-chosen"><span class="mk-faint">' + (q.role === 'seller' ? '寄到買家的順豐自提點' : '寄到你的順豐自提點') + '</span><div>' +
      (q.ship_to ? pointHtml(q.ship_to) : q.role === 'seller' ? '買家還未選擇，請在訊息中提醒對方。' : '還未選擇。') + '</div>' +
      (q.role === 'buyer' && q.status === 'accepted' ? '<a href="#/me">' + (q.ship_to ? '更改' : '選擇自提點') + '</a>' : '') + '</div>';
  }

  function renderRequest(box, id) {
    call('GET', '/api/requests/' + encodeURIComponent(id)).then(function (d) {
      var q = d.request;
      var other = q.role === 'buyer' ? q.seller : q.buyer;
      var c = q.copy || {};
      var pay = q.payment;
      var paid = pay && pay.status !== 'pending';
      // Paid through Jimbocho: nothing is posted or received before the money is in.
      var waitingPay = q.pay_online && q.status === 'accepted' && !paid;
      var actions = ((NEXT[q.role] || {})[q.status] || []).filter(function (a) {
        return !(waitingPay && (a[0] === 'posted' || a[0] === 'received'));
      });
      if (waitingPay && q.role === 'buyer') actions.unshift(['pay', '以 FPS 付款 ' + price(c.price), true]);
      actions = actions.map(function (a) {
        return '<button class="btn' + (a[2] ? ' primary' : '') + '" type="button" data-act="' + a[0] + '">' + esc(a[1]) + '</button>';
      }).join(' ');
      var guide = {
        asked: q.role === 'seller' ? '接受後，這本書會為對方預留，你可以看到對方的電話。' : '等待對方回覆。',
        accepted: waitingPay
          ? (q.role === 'buyer'
            ? '請在 30 分鐘內經義守書店以 FPS 付款，否則訂單會自動取消。付款後賣家會寄出，你確認收到後款項才轉給賣家。'
            : '有書友買了這本書，等待對方付款（30 分鐘內未付款會自動取消）。付款後請寄出。如果書已經沒有了，請按「這本書已沒有了」。')
          : q.pay_online
            ? (q.role === 'seller' ? '買家已付款。請寄到買家的順豐自提點，然後按「已寄出」。如果書已經沒有了，請按「這本書已沒有了」，款項會退回買家。' : '已付款。收到書後按「已收到」，款項才會轉給賣家。')
            : '請在訊息中約定付款方式（FPS 或 PayMe）。' + (q.role === 'seller' ? '寄到買家的順豐自提點後按「已寄出」。' : '收到書後按「已收到」。'),
        posted: q.role === 'buyer' ? '收到書後請按「已收到」。' : '等待對方確認收到。',
        received: '交易完成。',
      }[q.status] || '';
      box.innerHTML = '<a class="backlink" href="#/requests">← 全部交易</a>' +
        '<h1>' + bookLink(q.book_id, q.book && q.book.title) + '</h1>' +
        '<p><span class="mk-tag">' + esc(REQUEST_STATUS[q.status] || q.status) + '</span> ' +
        (q.role === 'buyer' ? (c.price > 0 ? '賣家：' : '賣家／送書人：') : (c.price > 0 ? '買家：' : '索取者：')) + userLink(other) +
        (other && other.phone ? ' · 電話 <a href="tel:' + esc(other.phone) + '">' + esc(other.phone) + '</a>' : '') + '</p>' +
        '<p class="mk-faint">' + esc(price(c.price)) + ' · ' + esc(CONDITION[c.condition] || '狀況未填') + '</p>' +
        shipTo(q) +
        (c.note ? '<p class="mk-quote">' + esc(c.note) + '</p>' : '') +
        (pay ? '<p class="mk-faint">付款：' + esc(PAYMENT_STATUS[pay.status] || pay.status) + ' · HK$' + esc(pay.amount) +
          (q.role === 'seller' && pay.payout !== undefined ? '，你會收到 HK$' + esc(pay.payout) + (pay.fee ? '（扣除平台費 HK$' + esc(pay.fee) + '）' : '') : '') +
          '</p>' : '') +
        '<p>' + esc(guide) + '</p><div class="mk-actions">' + actions + '</div><div id="mk-pay"></div>' +
        '<h2 class="section-title">訊息</h2><ul class="mk-messages">' +
        q.messages.map(function (m) {
          if (m.sender_uid === 'system') return '<li class="mk-system"><span class="mk-faint">' + esc(m.body) + '</span></li>';
          var mine = m.sender_uid !== (other && other.uid);
          return '<li class="' + (mine ? 'mine' : '') + '"><div>' + esc(m.body) + '</div><span class="mk-faint">' + esc(when(m.created_at)) + '</span></li>';
        }).join('') + '</ul>' +
        (['declined', 'cancelled'].indexOf(q.status) === -1
          ? '<form class="mk-form" id="mk-msg"><textarea name="body" rows="2" maxlength="2000" required placeholder="寫訊息…"></textarea>' +
            '<button class="btn" type="submit">傳送</button></form>' : '');
      box.querySelectorAll('[data-act]').forEach(function (b) {
        b.addEventListener('click', function () {
          if (b.dataset.act === 'pay') { payNow(box, id, b); return; }
          if (b.dataset.act === 'gone' && !confirm('確定這本書已沒有了？訂單會取消，書會從架上移除' +
            (paid ? '，已付的款項會退回買家' : '') + '。')) return;
          b.disabled = true;
          call('POST', '/api/requests/' + encodeURIComponent(id) + '/' + b.dataset.act).then(function () {
            renderRequest(box, id);
          }, function (err) { b.disabled = false; handle(err, b.parentNode); });
        });
      });
      var form = box.querySelector('#mk-msg');
      if (form) {
        form.addEventListener('submit', function (e) {
          e.preventDefault();
          var text = form.body.value.trim();
          if (!text) return;
          call('POST', '/api/requests/' + encodeURIComponent(id) + '/messages', { body: text }).then(function () {
            renderRequest(box, id);
          }, function (err) { handle(err, form); });
        });
      }
    }, function (err) { handle(err, box); });
  }

  /* --------------------------------------------------------------- paying */

  var qrLib = null;
  function loadQrLib() {
    if (window.qrcode) return Promise.resolve(window.qrcode);
    if (qrLib) return qrLib;
    qrLib = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'vendor/qrcode.js';
      s.onload = function () { resolve(window.qrcode); };
      s.onerror = function () { qrLib = null; reject(new Error('could not load the QR code drawer')); };
      document.head.appendChild(s);
    });
    return qrLib;
  }

  var polling = null;
  function stopPolling() {
    if (polling) { clearInterval(polling); polling = null; }
  }

  /* Shows the FPS QR from Airwallex and waits for the bank to pay it. On a
     phone the reader cannot scan their own screen, so the QR can also be
     saved and opened from the photo album in the banking app. */
  function payNow(box, id, button) {
    var host = box.querySelector('#mk-pay');
    button.disabled = true;
    stopPolling();
    Promise.all([call('POST', '/api/requests/' + encodeURIComponent(id) + '/pay'), loadQrLib()]).then(function (r) {
      var d = r[0];
      if (!d.qrcode) { renderRequest(box, id); return; } // already paid
      var qr = r[1](0, 'M');
      qr.addData(d.qrcode);
      qr.make();
      var img = qr.createDataURL(6, 16);
      host.innerHTML = '<div class="mk-qr"><img alt="FPS 付款二維碼" width="240" height="240" src="' + img + '">' +
        '<p><strong>HK$' + esc(d.payment.amount) + '</strong> · 用銀行或電子錢包 app 掃描（轉數快 FPS）</p>' +
        '<p class="mk-faint">10 分鐘內有效。用同一部手機付款：<a download="yishou-fps.gif" href="' + img + '">儲存二維碼</a>，再在銀行 app 從相簿掃描。</p>' +
        '<p class="mk-faint mk-pay-status">等待付款…</p></div>';
      host.scrollIntoView && host.scrollIntoView({ behavior: 'smooth', block: 'center' });
      var started = Date.now();
      polling = setInterval(function () {
        if (!document.body.contains(host)) { stopPolling(); return; }
        if (Date.now() - started > 10 * 60000) {
          stopPolling();
          host.querySelector('.mk-pay-status').textContent = '二維碼已過期，請再按付款。';
          button.disabled = false;
          return;
        }
        call('GET', '/api/requests/' + encodeURIComponent(id) + '/pay').then(function (s) {
          if (s.payment && s.payment.status !== 'pending') { stopPolling(); renderRequest(box, id); }
        }, function () { /* keep waiting; a blip should not end it */ });
      }, 4000);
    }, function (err) { button.disabled = false; handle(err, button.parentNode); });
  }

  function renderUser(box, uid) {
    call('GET', '/api/users/' + encodeURIComponent(uid), null, false).then(function (d) {
      var u = d.user;
      box.innerHTML = '<h1>' + esc(u.name) + '</h1>' +
        '<p class="mk-faint">' + '自 ' + esc(when(u.since)) + ' 加入</p>' +
        (u.bio ? '<p>' + esc(u.bio) + '</p>' : '') +
        '<h2 class="section-title">可索取的書（' + d.copies.length + '）</h2>' +
        (d.copies.length ? '<ul class="mk-list">' + d.copies.map(function (c) {
          return '<li>' + bookLink(c.book_id, c.title) + '<div class="mk-faint">' + esc(price(c.price)) + ' · ' +
            esc(CONDITION[c.condition] || '狀況未填') + '</div></li>';
        }).join('') + '</ul>' : '<p class="mk-faint">目前沒有。</p>');
    }, function (err) { handle(err, box); });
  }

  function renderAdd(box) {
    if (!signedIn()) { sessionStorage.setItem('market.after', '#/add'); location.hash = '#/signin'; return; }
    box.innerHTML = '<a class="backlink" href="#/me">← 我的帳戶</a><h1>新增一本書</h1>' +
      '<p>目錄找不到你手上的書？在這裏加入，所有人立即可以搜尋到。請先用書名或 ISBN 搜尋一次，避免重複。</p>' +
      '<form class="mk-form" id="mk-add">' +
      '<label><span>書名 *</span><input name="title" required maxlength="300"></label>' +
      '<label><span>副題</span><input name="subtitle" maxlength="300"></label>' +
      '<label><span>作者</span><input name="authors" maxlength="600" placeholder="多位作者以逗號分隔"></label>' +
      '<label><span>出版社</span><input name="publisher" maxlength="200"></label>' +
      '<label><span>出版年份</span><input name="year" type="number" min="1400" max="2100" inputmode="numeric"></label>' +
      '<label><span>ISBN</span><input name="isbn" inputmode="numeric" maxlength="20"></label>' +
      '<label><span>叢書</span><input name="series" maxlength="200"></label>' +
      '<label><span>語言</span><select name="language"><option value="">自動判斷</option><option value="zh">中文</option>' +
      '<option value="en">英文</option><option value="ja">日文</option><option value="ko">韓文</option><option value="und">其他</option></select></label>' +
      '<label><span>備註</span><textarea name="notes" rows="2" maxlength="2000"></textarea></label>' +
      '<button class="btn primary" type="submit">加入目錄</button></form><div id="mk-add-result"></div>';
    var form = box.querySelector('#mk-add');
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var body = {};
      ['title', 'subtitle', 'authors', 'publisher', 'year', 'isbn', 'series', 'language', 'notes'].forEach(function (k) {
        if (form[k].value.trim()) body[k] = form[k].value.trim();
      });
      var btn = form.querySelector('button');
      btn.disabled = true;
      call('POST', '/api/books', body).then(function (d) {
        var out = box.querySelector('#mk-add-result');
        if (d.duplicate) {
          sessionStorage.setItem('market.listAfterAdd', d.book.id);
          out.innerHTML = '<p>目錄已有這本書：' + bookLink(d.book.id, d.book.title_display || d.book.title) +
            '。打開它的頁面就可以上架。</p>';
          btn.disabled = false;
        } else {
          // Adding a book only catalogues it; nobody can buy it until a copy
          // is listed. Almost everyone adding a book has it in hand, so the
          // book page opens with the listing form ready.
          sessionStorage.setItem('market.listAfterAdd', d.book.id);
          location.hash = '#/book/' + encodeURIComponent(d.book.id);
        }
      }, function (err) { btn.disabled = false; handle(err, form); });
    });
  }

  /* ---------------------------------------------------------------- book page */

  /**
   * Who has this book, and the two things a reader can do about it: list
   * their own copy, or ask for someone else's. Drawn below the book's links,
   * after the record itself, so a slow or failed answer never delays it.
   */
  function decorateDetail(book, root) {
    if (!ENABLED || !api || !book || !book.id) return;
    var head = root.querySelector('.detail-head');
    if (!head) return;
    var host = document.createElement('section');
    host.className = 'mk mk-book';
    host.innerHTML = '<h2 class="section-title">書友手上的這本書</h2><p class="mk-faint">載入中…</p>';
    head.after(host);

    var id = book.id;
    call('GET', '/api/book?id=' + encodeURIComponent(id), null, false).then(function (d) {
      var copies = d.copies || [];
      var mine = me && me.uid;
      host.innerHTML = '<h2 class="section-title">書友手上的這本書</h2>' +
        (copies.length ? '<ul class="mk-list">' + copies.map(function (c) {
          var own = mine && c.uid === mine;
          return '<li><strong>' + esc(price(c.price)) + '</strong> · ' + esc(CONDITION[c.condition] || '狀況未填') + ' · 寄到你的順豐自提點' +
            '<div>' + userLink(c.owner) + (c.status === 'reserved' ? ' <span class="mk-tag">已售出</span>' : '') + '</div>' +
            (c.note ? '<div class="mk-quote">' + esc(c.note) + '</div>' : '') +
            (c.status === 'available' && !own ? '<button class="btn primary" type="button" data-ask="' + esc(c.id) + '" data-price="' + esc(c.price === null || c.price === undefined ? '' : c.price) + '">' +
              (c.price === null || c.price === undefined ? '我想要' : Number(c.price) === 0 ? '免費索取' : '購買 ' + esc(price(c.price))) + '</button>' : '') +
            (own ? '<span class="mk-faint">（你上架的）</span>' : '') + '</li>';
        }).join('') + '</ul>' : '<p class="mk-faint">暫時沒有人上架這本書。你手上有的話，按「我有這本，上架」並填上價錢，其他書友就可以向你購買或索取。</p>') +
        (d.wanted ? '<p class="mk-faint">' + d.wanted + ' 位書友想要這本書。</p>' : '') +
        '<div class="mk-actions"><button class="btn primary" type="button" id="mk-list">我有這本，上架</button>' +
        '<button class="btn ghost" type="button" id="mk-want">想要這本</button></div><div id="mk-form-host"></div>';

      host.querySelectorAll('[data-ask]').forEach(function (b) {
        b.addEventListener('click', function () { askFor(b.dataset.ask, b.dataset.price, host, b); });
      });
      host.querySelector('#mk-want').addEventListener('click', function (e) {
        var b = e.currentTarget;
        call('POST', '/api/wants', { book_id: id }).then(function () {
          b.textContent = '已加入想要清單';
          b.disabled = true;
        }, function (err) { handle(err, host); });
      });
      host.querySelector('#mk-list').addEventListener('click', function () {
        if (!signedIn()) { handle({ status: 401 }); return; }
        listForm(host.querySelector('#mk-form-host'), id);
      });
      if (sessionStorage.getItem('market.listAfterAdd') === id && signedIn()) {
        sessionStorage.removeItem('market.listAfterAdd');
        var formHost = host.querySelector('#mk-form-host');
        formHost.insertAdjacentHTML('beforebegin', '<p class="mk-status">已加入目錄。填寫價錢和書況，就可以讓其他書友購買或索取。</p>');
        listForm(formHost, id);
        host.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else if (signedIn()) {
        var draft = takeDraft(id);
        if (draft) {
          var draftHost = host.querySelector('#mk-form-host');
          draftHost.insertAdjacentHTML('beforebegin', '<p class="mk-status">還差一步：核對資料後按「上架」，其他書友才會看到這本書。</p>');
          listForm(draftHost, id, draft);
          host.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }
    }, function () {
      host.remove(); // the record still stands on its own
    });
  }

  /* Buying is direct: the order is placed at once, then paid on its page. */
  function askFor(copyId, priceText, host, b) {
    if (!signedIn()) { handle({ status: 401 }); return; }
    var p = priceText === '' ? null : Number(priceText);
    var ask = p === null ? '確定要這本書？價錢未定，請之後在訊息中與賣家商討。'
      : p === 0 ? '確定索取這本免費的書？'
      : '確定以 ' + price(p) + ' 購買？' + (payOn ? '落單後請在 30 分鐘內以 FPS 付款。' : '');
    if (!confirm(ask)) return;
    b.disabled = true;
    call('POST', '/api/requests', { copy_id: copyId }).then(function (d) {
      location.hash = '#/request/' + encodeURIComponent(d.request.id);
    }, function (err) { b.disabled = false; handle(err, host); });
  }

  /* A listing not finished yet: carried from 我的書架 to the book page, and
     kept while the seller is away adding the phone number that
     listing needs. Without it they came back to a page with no form, and
     what they had typed was gone. */
  var DRAFT = 'market.listDraft';

  function keepDraft(bookId, fields) {
    try { sessionStorage.setItem(DRAFT, JSON.stringify({ id: bookId, fields: fields || {} })); } catch (e) { /* private mode */ }
  }

  function takeDraft(bookId) {
    try {
      var d = JSON.parse(sessionStorage.getItem(DRAFT) || 'null');
      if (!d || d.id !== bookId) return null;
      sessionStorage.removeItem(DRAFT);
      return d.fields || {};
    } catch (e) { return null; }
  }

  /** Opens a book's page with the listing form ready, at this price. */
  function openListing(bookId, askingPrice) {
    keepDraft(bookId, { price: typeof askingPrice === 'number' ? askingPrice : null });
    var to = '#/book/' + encodeURIComponent(bookId);
    // Already on the page: the hash would not change, so nothing would draw.
    if (location.hash === to) window.dispatchEvent(new HashChangeEvent('hashchange'));
    else location.hash = to;
  }

  function listForm(host, bookId, draft) {
    loadMe().then(function () {
      host.innerHTML = '<form class="mk-form" id="mk-copy">' +
        '<label><span>價錢 (HK$)</span><input name="price" type="number" min="0" step="1" inputmode="decimal" placeholder="0 = 免費送出；留空 = 未定價"></label>' +
        '<label><span>書況</span><select name="condition"><option value="">未填</option>' +
        Object.keys(CONDITION).map(function (k) { return '<option value="' + k + '">' + CONDITION[k] + '</option>'; }).join('') +
        '</select></label>' +
        '<label><span>備註</span><textarea name="note" rows="2" maxlength="1000" placeholder="例如：有筆記、書腰齊全"></textarea></label>' +
        // Asked once, by the first book with a price: free books need no payout.
        '<div id="mk-payee" hidden><label><span>收款戶口名稱</span><input name="payout_name" maxlength="80" placeholder="銀行戶口上的英文名"></label>' +
        '<p class="mk-faint">須與銀行戶口姓名相同，只用於轉賬給你。書款會以 FPS 轉到你的手機號碼' + (me.phone ? ' ' + esc(me.phone) : '') + '。</p></div>' +
        '<p class="mk-faint">有人購買後，你會看到對方的順豐自提點，把書寄到那裏。</p>' +
        '<button class="btn primary" type="submit">上架</button></form>';
      var form = host.querySelector('#mk-copy');
      ['price', 'condition', 'note', 'payout_name'].forEach(function (k) {
        if (draft && draft[k] !== null && draft[k] !== undefined) form[k].value = draft[k];
      });
      var payee = form.querySelector('#mk-payee');
      function needsName() { return payOn && !me.payout && Number(form.price.value) > 0; }
      function showPayee() {
        payee.hidden = !needsName();
        form.payout_name.required = !payee.hidden;
      }
      form.price.addEventListener('input', showPayee);
      showPayee();
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var name = form.payout_name.value.trim();
        var fields = {
          price: form.price.value === '' ? null : Number(form.price.value),
          condition: form.condition.value,
          note: form.note.value,
        };
        // With no phone yet, the listing is refused and they are sent to add
        // one; the name waits in the draft.
        var ready = needsName() && me.phone
          ? call('PATCH', '/api/me', { payout_fps: me.phone, payout_name: name }).then(function (d) { me = d.user; showPayee(); })
          : Promise.resolve();
        ready.then(function () {
          return call('POST', '/api/copies', Object.assign({ book_id: bookId }, fields));
        }).then(function (d) {
          host.innerHTML = '<p>已上架。' + (d.wanted ? d.wanted + ' 位書友想要這本書，他們會在帳戶頁看到。' : '') + '</p>';
          setTimeout(function () { location.reload(); }, 1200);
        }, function (err) {
          if (needsProfile(err) || (err && err.status === 401)) keepDraft(bookId, Object.assign({ payout_name: name }, fields));
          handle(err, form);
        });
      });
    }, function (err) {
      if (draft) keepDraft(bookId, draft);
      handle(err, host);
    });
  }

  /* ---------------------------------------------------------------- community records */

  function isCommunity(id) {
    return String(id || '').indexOf('community:') === 0;
  }

  /** The full record of a book someone added, in the shape the book page renders. */
  function communityRecord(id) {
    return call('GET', '/api/book?id=' + encodeURIComponent(id), null, false).then(function (d) {
      return d.doc || null;
    }, function () { return null; });
  }

  /* ---------------------------------------------------------------- start */

  /* An invite that came back inside the sign-in link (see sendLink). */
  function inviteFromLink() {
    var params = new URLSearchParams(location.search);
    var code = params.get('invite');
    var nested = params.get('link') || params.get('continueUrl');
    if (!code && nested) {
      try { code = new URL(nested).searchParams.get('invite'); } catch (e) { /* not a URL */ }
    }
    if (code) localStorage.setItem(INVITE, code.slice(0, 40));
  }

  function init(manifest) {
    inviteFromLink();
    api = String((manifest && manifest.api) || '').replace(/\/$/, '');
    if (!ENABLED || !api) { ENABLED = false; updateMenu(); return Promise.resolve(); }
    updateMenu();
    var code = linkCode();
    if (!code) {
      if (signedIn()) loadMe().catch(function () {});
      return Promise.resolve();
    }
    var email = localStorage.getItem(PENDING);
    if (email) {
      return finishLink(email, code).then(function () { afterSignIn(); }, function (err) {
        history.replaceState(null, '', location.pathname + '#/signin');
        alert(err.message);
      });
    }
    pendingCode = code;
    history.replaceState(null, '', location.pathname + '#/signin-confirm');
    return Promise.resolve();
  }

  /* 我的書架 on the account. app.js owns the shelf; these only move it. */
  function account() {
    var s = session();
    return s && s.refreshToken ? s.email || 'signed-in' : null;
  }

  function shelfMerge(items) {
    return call('POST', '/api/me/shelf/merge', { items: items }).then(function (d) { return d.items || {}; });
  }

  function shelfGet() {
    return call('GET', '/api/me/shelf').then(function (d) { return d.items || {}; });
  }

  function shelfPut(id, price) {
    return call('PUT', '/api/me/shelf/' + encodeURIComponent(id), { p: price });
  }

  function shelfDrop(id) {
    return call('DELETE', '/api/me/shelf/' + encodeURIComponent(id));
  }

  window.Market = {
    init: init,
    account: function () { return ENABLED ? account() : null; },
    enabled: function () { return ENABLED; },
    shelfMerge: shelfMerge,
    shelfGet: shelfGet,
    shelfPut: shelfPut,
    shelfDrop: shelfDrop,
    handles: handles,
    render: render,
    decorateDetail: decorateDetail,
    openListing: openListing,
    isCommunity: isCommunity,
    communityRecord: communityRecord,
    COMMUNITY_DATASET: {
      id: 'community',
      title: '書友新增',
      shortTitle: '書友新增',
      description: '由書友在義守書店新增、目錄中原本沒有的書。',
      provider: '義守書店書友',
      region: '',
      sources: [],
    },
  };
})();
