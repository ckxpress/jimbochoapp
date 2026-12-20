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
  var DELIVERY = { post: '郵寄／速遞', meet: '面交', both: '郵寄或面交' };
  var REQUEST_STATUS = {
    asked: '等待回覆', accepted: '已接受', declined: '已婉拒', cancelled: '已取消', posted: '已寄出', received: '已收到',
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
    return '<a href="#/u/' + encodeURIComponent(u.uid) + '">' + esc(u.name || '書友') + '</a>' +
      (u.district ? ' <span class="mk-faint">· ' + esc(u.district) + '</span>' : '');
  }

  /* ---------------------------------------------------------------- auth */

  function session() {
    try { return JSON.parse(localStorage.getItem(STORE) || 'null'); } catch (e) { return null; }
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
     set to https://jimbocho.app/). The code is exchanged here, then removed
     from the address bar so a reload or a shared URL does not replay it. */
  function sendLink(email) {
    var back = location.origin + location.pathname;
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
  }

  /* ---------------------------------------------------------------- API */

  function call(method, path, body, needAuth) {
    var go = function (tok) {
      var headers = {};
      if (tok) headers.authorization = 'Bearer ' + tok;
      if (body) headers['content-type'] = 'application/json';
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
  function loadMe(force) {
    if (me && !force) return Promise.resolve(me);
    return call('GET', '/api/me').then(function (d) { me = d.user; return me; });
  }

  /* Errors the reader can act on get said in words; a signed-out error
     sends them to sign in and back again. */
  function handle(err, host) {
    if (err && (err.status === 401 || err.message === 'signed-out')) {
      sessionStorage.setItem('market.after', location.hash);
      location.hash = '#/signin';
      return;
    }
    if (err && /phone number/.test(err.message || '')) {
      // Accepting or asking for a book needs a phone number for the courier.
      // Send them to fill it in, and back here afterwards.
      alert('請先在「我的帳戶」填寫電話號碼，方便速遞聯絡。填好後會帶你回到這裏。');
      sessionStorage.setItem('market.after', location.hash);
      location.hash = '#/me';
      return;
    }
    var msg = String((err && err.message) || err);
    if (/phone number/.test(msg)) msg = '請先在「我的帳戶」填寫電話號碼，方便速遞聯絡。';
    else if (/daily limit/.test(msg)) msg = '今天的操作次數已達上限，請明天再試。';
    else if (/suspended/.test(msg)) msg = '此帳戶已被暫停。';
    if (host) {
      var p = document.createElement('p');
      p.className = 'mk-error';
      p.textContent = msg;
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
  var pendingCode = '';

  function handles(path) {
    if (!ENABLED) return false;
    return ROUTES.indexOf(path) !== -1 || /^\/request\/[^/]+$/.test(path) || /^\/u\/[^/]+$/.test(path);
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
  }

  function renderSignIn(box) {
    if (signedIn()) { location.hash = '#/me'; return; }
    box.innerHTML =
      '<h1>登入</h1>' +
      '<p>輸入電郵地址，我們會寄一條登入連結給你，不用密碼。登入後可以上架你手上的書、索取別人的書。</p>' +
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

  function renderMe(box) {
    if (!signedIn()) { location.hash = '#/signin'; return; }
    Promise.all([loadMe(true), call('GET', '/api/me/copies'), call('GET', '/api/me/wants'), call('GET', '/api/requests')])
      .then(function (r) {
        var u = r[0];
        var copies = r[1].copies;
        var wants = r[2].wants;
        var requests = r[3].requests;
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
          '<label><span>地區</span><input name="district" maxlength="40" placeholder="例如：旺角、沙田" value="' + esc(u.district) + '"></label>' +
          '<label><span>電話</span><input name="phone" type="tel" inputmode="tel" placeholder="速遞需要；交易確認後才會給對方看" value="' + esc(u.phone) + '"></label>' +
          '<label><span>簡介</span><textarea name="bio" maxlength="500" rows="2">' + esc(u.bio) + '</textarea></label>' +
          '<button class="btn primary" type="submit">儲存</button> <span class="mk-status"></span></form>' +
          '<h2 class="section-title">我上架的書（' + copies.length + '）</h2>' +
          (copies.length ? '<ul class="mk-list">' + copies.map(copyRowMine).join('') + '</ul>'
            : '<p class="mk-faint">還沒有。打開任何一本書的頁面，按「我有這本，上架」。</p>') +
          '<h2 class="section-title">想要的書（' + wants.length + '）</h2>' +
          (wants.length ? '<ul class="mk-list">' + wants.map(wantRow).join('') + '</ul>'
            : '<p class="mk-faint">在書的頁面按「想要這本」，有人上架時這裏會顯示。</p>') +
          (u.role === 'admin' ? '<h2 class="section-title">管理：最近新增</h2><div id="mk-admin"><p class="mk-faint">載入中…</p></div>' : '');

        box.querySelector('#mk-signout').addEventListener('click', signOut);
        var form = box.querySelector('#mk-profile');
        form.addEventListener('submit', function (e) {
          e.preventDefault();
          call('PATCH', '/api/me', {
            name: form.name.value, district: form.district.value, phone: form.phone.value, bio: form.bio.value,
          }).then(function (d) {
            me = d.user;
            form.querySelector('.mk-status').textContent = '已儲存';
            var back = sessionStorage.getItem('market.after');
            if (back && d.user.phone) {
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
      })
      .catch(function (err) { handle(err, box); });
  }

  function copyRowMine(c) {
    var status = c.status === 'reserved' ? '<span class="mk-tag">已預留</span>' : c.status === 'hidden' ? '<span class="mk-tag">已被隱藏</span>' : '';
    return '<li>' + bookLink(c.book_id, c.title) + ' ' + status +
      '<div class="mk-faint">' + esc(price(c.price)) + ' · ' + esc(CONDITION[c.condition] || '狀況未填') + ' · ' +
      esc(DELIVERY[c.delivery] || '') + '</div>' +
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
    seller: { asked: [['accept', '接受', true], ['decline', '婉拒']], accepted: [['posted', '已寄出／已交收', true], ['cancel', '取消']] },
    buyer: { asked: [['cancel', '取消索取']], accepted: [['received', '已收到', true], ['cancel', '取消']], posted: [['received', '已收到', true]] },
  };

  function renderRequest(box, id) {
    call('GET', '/api/requests/' + encodeURIComponent(id)).then(function (d) {
      var q = d.request;
      var other = q.role === 'buyer' ? q.seller : q.buyer;
      var c = q.copy || {};
      var actions = ((NEXT[q.role] || {})[q.status] || []).map(function (a) {
        return '<button class="btn' + (a[2] ? ' primary' : '') + '" type="button" data-act="' + a[0] + '">' + esc(a[1]) + '</button>';
      }).join(' ');
      var guide = {
        asked: q.role === 'seller' ? '接受後，這本書會為對方預留，雙方可以看到對方的電話。' : '等待對方回覆。',
        accepted: '請在訊息中約定付款（FPS、PayMe 或面交付款）及寄送方式。' + (q.role === 'seller' ? '寄出或交收後按「已寄出」。' : '收到書後按「已收到」。'),
        posted: q.role === 'buyer' ? '收到書後請按「已收到」。' : '等待對方確認收到。',
        received: '交易完成。',
      }[q.status] || '';
      box.innerHTML = '<a class="backlink" href="#/requests">← 全部交易</a>' +
        '<h1>' + bookLink(q.book_id, q.book && q.book.title) + '</h1>' +
        '<p><span class="mk-tag">' + esc(REQUEST_STATUS[q.status] || q.status) + '</span> ' +
        (q.role === 'buyer' ? '賣家／送書人：' : '索取者：') + userLink(other) +
        (other && other.phone ? ' · 電話 <a href="tel:' + esc(other.phone) + '">' + esc(other.phone) + '</a>' : '') + '</p>' +
        '<p class="mk-faint">' + esc(price(c.price)) + ' · ' + esc(CONDITION[c.condition] || '狀況未填') + ' · ' +
        esc(DELIVERY[c.delivery] || '') + (c.district ? ' · ' + esc(c.district) : '') + '</p>' +
        (c.note ? '<p class="mk-quote">' + esc(c.note) + '</p>' : '') +
        '<p>' + esc(guide) + '</p><div class="mk-actions">' + actions + '</div>' +
        '<h2 class="section-title">訊息</h2><ul class="mk-messages">' +
        q.messages.map(function (m) {
          var mine = m.sender_uid !== (other && other.uid);
          return '<li class="' + (mine ? 'mine' : '') + '"><div>' + esc(m.body) + '</div><span class="mk-faint">' + esc(when(m.created_at)) + '</span></li>';
        }).join('') + '</ul>' +
        (['declined', 'cancelled'].indexOf(q.status) === -1
          ? '<form class="mk-form" id="mk-msg"><textarea name="body" rows="2" maxlength="2000" required placeholder="寫訊息…"></textarea>' +
            '<button class="btn" type="submit">傳送</button></form>' : '');
      box.querySelectorAll('[data-act]').forEach(function (b) {
        b.addEventListener('click', function () {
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

  function renderUser(box, uid) {
    call('GET', '/api/users/' + encodeURIComponent(uid), null, false).then(function (d) {
      var u = d.user;
      box.innerHTML = '<h1>' + esc(u.name) + '</h1>' +
        '<p class="mk-faint">' + (u.district ? esc(u.district) + ' · ' : '') + '自 ' + esc(when(u.since)) + ' 加入</p>' +
        (u.bio ? '<p>' + esc(u.bio) + '</p>' : '') +
        '<h2 class="section-title">可索取的書（' + d.copies.length + '）</h2>' +
        (d.copies.length ? '<ul class="mk-list">' + d.copies.map(function (c) {
          return '<li>' + bookLink(c.book_id, c.title) + '<div class="mk-faint">' + esc(price(c.price)) + ' · ' +
            esc(CONDITION[c.condition] || '狀況未填') + ' · ' + esc(DELIVERY[c.delivery] || '') + '</div></li>';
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
          return '<li><strong>' + esc(price(c.price)) + '</strong> · ' + esc(CONDITION[c.condition] || '狀況未填') +
            ' · ' + esc(DELIVERY[c.delivery] || '') + (c.district ? ' · ' + esc(c.district) : '') +
            '<div>' + userLink(c.owner) + (c.status === 'reserved' ? ' <span class="mk-tag">已預留</span>' : '') + '</div>' +
            (c.note ? '<div class="mk-quote">' + esc(c.note) + '</div>' : '') +
            (c.status === 'available' && !own ? '<button class="btn" type="button" data-ask="' + esc(c.id) + '">' +
              (Number(c.price) === 0 ? '索取' : '我想買') + '</button>' : '') +
            (own ? '<span class="mk-faint">（你上架的）</span>' : '') + '</li>';
        }).join('') + '</ul>' : '<p class="mk-faint">暫時沒有人上架這本書。你手上有的話，按「我有這本，上架」並填上價錢，其他書友就可以向你購買或索取。</p>') +
        (d.wanted ? '<p class="mk-faint">' + d.wanted + ' 位書友想要這本書。</p>' : '') +
        '<div class="mk-actions"><button class="btn primary" type="button" id="mk-list">我有這本，上架</button>' +
        '<button class="btn ghost" type="button" id="mk-want">想要這本</button></div><div id="mk-form-host"></div>';

      host.querySelectorAll('[data-ask]').forEach(function (b) {
        b.addEventListener('click', function () { askFor(b.dataset.ask, host); });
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
      }
    }, function () {
      host.remove(); // the record still stands on its own
    });
  }

  function askFor(copyId, host) {
    if (!signedIn()) { handle({ status: 401 }); return; }
    var message = prompt('給對方的訊息（可留空）：', '你好，我想要這本書。');
    if (message === null) return;
    call('POST', '/api/requests', { copy_id: copyId, message: message }).then(function (d) {
      location.hash = '#/request/' + encodeURIComponent(d.request.id);
    }, function (err) { handle(err, host); });
  }

  function listForm(host, bookId) {
    loadMe().then(function (u) {
      host.innerHTML = '<form class="mk-form" id="mk-copy">' +
        '<label><span>價錢 (HK$)</span><input name="price" type="number" min="0" step="1" inputmode="decimal" placeholder="0 = 免費送出；留空 = 未定價"></label>' +
        '<label><span>書況</span><select name="condition"><option value="">未填</option>' +
        Object.keys(CONDITION).map(function (k) { return '<option value="' + k + '">' + CONDITION[k] + '</option>'; }).join('') +
        '</select></label>' +
        '<label><span>交收</span><select name="delivery">' +
        Object.keys(DELIVERY).map(function (k) { return '<option value="' + k + '"' + (k === 'both' ? ' selected' : '') + '>' + DELIVERY[k] + '</option>'; }).join('') +
        '</select></label>' +
        '<label><span>地區</span><input name="district" maxlength="40" value="' + esc(u.district) + '"></label>' +
        '<label><span>備註</span><textarea name="note" rows="2" maxlength="1000" placeholder="例如：有筆記、書腰齊全"></textarea></label>' +
        '<button class="btn primary" type="submit">上架</button></form>';
      var form = host.querySelector('#mk-copy');
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        call('POST', '/api/copies', {
          book_id: bookId,
          price: form.price.value === '' ? null : Number(form.price.value),
          condition: form.condition.value,
          delivery: form.delivery.value,
          district: form.district.value,
          note: form.note.value,
        }).then(function (d) {
          host.innerHTML = '<p>已上架。' + (d.wanted ? d.wanted + ' 位書友想要這本書，他們會在帳戶頁看到。' : '') + '</p>';
          setTimeout(function () { location.reload(); }, 1200);
        }, function (err) { handle(err, form); });
      });
    }, function (err) { handle(err, host); });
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

  function init(manifest) {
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

  window.Market = {
    init: init,
    handles: handles,
    render: render,
    decorateDetail: decorateDetail,
    isCommunity: isCommunity,
    communityRecord: communityRecord,
    COMMUNITY_DATASET: {
      id: 'community',
      title: '書友新增',
      shortTitle: '書友新增',
      description: '由書友在神保町新增、目錄中原本沒有的書。',
      provider: '神保町書友',
      region: '',
      sources: [],
    },
  };
})();
