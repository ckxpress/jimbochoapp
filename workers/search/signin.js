/**
 * Our own sign-in email: a 6-digit code and a link, in place of Firebase's
 * email, which can only carry a link. A link opens in the browser, and on
 * iPhone and iPad the Home Screen app does not share a sign-in with it; a
 * code is typed into whichever page or app asked for it.
 *
 * Firebase still does the signing in. For a right code this asks Firebase for
 * a fresh email link and hands its one-time oobCode to the page, which
 * exchanges it exactly as it would after a tap on a link. So a member is the
 * same Firebase user whichever way they come in, and there are no accounts or
 * tokens of our own here.
 *
 * What a leaked database would show: not the codes. A row is keyed by the
 * SHA-256 of an unguessable id that only the asking page holds, and the code
 * is stored as an HMAC keyed by that id, so six digits cannot be tried out
 * against it.
 *
 * Configuration, on the Worker (off, and the site uses Firebase's own email,
 * without both):
 *   FIREBASE_SERVICE_ACCOUNT  secret; the JSON key of a service account whose
 *                             only role is Firebase Authentication Admin
 *   EMAIL                     send_email binding (Cloudflare Email Service)
 */

export const SITE = 'https://justbooks.store/';
export const FROM = { email: 'signin@justbooks.store', name: '義守書店' };

export const CODE_MINUTES = 10;
export const CODE_TRIES = 5;
/* Codes sent to one address. With five tries each, someone who keeps asking
 * for another person's code gets 50 guesses a day at a million. Past the
 * limit the site falls back to Firebase's link, so it locks nobody out. */
export const CODES_HOURLY = 5;
export const CODES_DAILY = 10;

const TOKEN_URL = 'https://oauth2.googleapis.com/token';

export function codesEnabled(env) {
  return !!(env.EMAIL && env.FIREBASE_SERVICE_ACCOUNT && env.FIREBASE_PROJECT_ID);
}

function fetcher(env) {
  return env.__fetch || fetch;
}

const utf8 = (s) => new TextEncoder().encode(s);
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/* ---------------------------------------------------------------- Firebase */

/* Google's access token lasts an hour. One per isolate, renewed a minute
 * early; keyed by the key's id so a replaced secret is picked up. */
let cached = null;

async function accessToken(env) {
  const account = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  if (cached && cached.key === account.private_key_id && cached.until > Date.now()) return cached.token;

  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64url(utf8(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: account.private_key_id }))) + '.' +
    b64url(utf8(JSON.stringify({
      iss: account.client_email,
      scope: 'https://www.googleapis.com/auth/identitytoolkit',
      aud: TOKEN_URL,
      iat: now,
      exp: now + 3600,
    })));
  const der = Uint8Array.from(atob(account.private_key.replace(/-----[^-]+-----|\s/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const jwt = unsigned + '.' + b64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, utf8(unsigned)));

  const res = await fetcher(env)(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + jwt,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error('Google refused the service account (' + res.status + ' ' + (data.error || '') + ')');
  cached = { key: account.private_key_id, token: data.access_token, until: Date.now() + (Number(data.expires_in || 3600) - 60) * 1000 };
  return data.access_token;
}

/** A one-time code that signs `email` in, without Firebase emailing it. */
async function oobCode(env, email) {
  const res = await fetcher(env)(
    'https://identitytoolkit.googleapis.com/v1/projects/' + encodeURIComponent(env.FIREBASE_PROJECT_ID) + '/accounts:sendOobCode', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + await accessToken(env) },
      body: JSON.stringify({
        requestType: 'EMAIL_SIGNIN',
        email,
        continueUrl: SITE,
        canHandleCodeInApp: true,
        returnOobLink: true,
      }),
    });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.oobCode) {
    throw new Error('Firebase gave no sign-in link (' + res.status + ' ' + ((data.error && data.error.message) || '') + ')');
  }
  return data.oobCode;
}

/* ------------------------------------------------------------------- codes */

function sixDigits() {
  const n = new Uint32Array(1);
  // Above the last whole million the remainder would favour low numbers.
  do crypto.getRandomValues(n); while (n[0] >= 4294000000);
  return String(n[0] % 1000000).padStart(6, '0');
}

async function rowKey(id) {
  return hex(await crypto.subtle.digest('SHA-256', utf8(id)));
}

async function codeHash(id, code) {
  const key = await crypto.subtle.importKey('raw', utf8(id), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, utf8(code)));
}

const ago = (ms) => new Date(Date.now() - ms).toISOString();

/**
 * Emails a code and a link. Returns { sent: true, id, minutes }, where `id`
 * is for the asking page to send back with the code; or { sent: false } if
 * this cannot send one, and the site then asks Firebase for its own email.
 */
export async function sendCode(env, email, invite) {
  if (!codesEnabled(env)) return { sent: false };
  const id = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const code = sixDigits();
  const key = await rowKey(id);

  await env.DB.prepare('DELETE FROM signin_codes WHERE created_at < ?').bind(ago(864e5)).run();
  // Counted and inserted in one statement, so that asking many times at once
  // does not get past the limits.
  const row = await env.DB.prepare(
    'INSERT INTO signin_codes (id_hash, email, code_hash, tries, created_at, expires_at)' +
    ' SELECT ?1, ?2, ?3, 0, ?4, ?5' +
    ' WHERE (SELECT COUNT(*) FROM signin_codes WHERE email = ?2 AND created_at > ?6) < ?7' +
    ' AND (SELECT COUNT(*) FROM signin_codes WHERE email = ?2) < ?8 RETURNING id_hash'
  ).bind(key, email.toLowerCase(), await codeHash(id, code), ago(0), ago(-CODE_MINUTES * 60000),
    ago(36e5), CODES_HOURLY, CODES_DAILY).first();
  if (!row) return { sent: false };

  try {
    const link = SITE + '?mode=signIn&oobCode=' + encodeURIComponent(await oobCode(env, email)) +
      (invite ? '&invite=' + encodeURIComponent(invite) : '');
    await env.EMAIL.send({ to: email, from: FROM, ...message(code, link) });
  } catch (err) {
    console.error('sign-in email', (err && err.code) || '', (err && err.message) || err);
    await env.DB.prepare('DELETE FROM signin_codes WHERE id_hash = ?').bind(key).run();
    return { sent: false };
  }
  return { sent: true, id, minutes: CODE_MINUTES };
}

/**
 * Checks a typed code. Returns { oobCode, email } for the page to sign in
 * with, { left } after a wrong one, or null if the code has expired, been
 * used or run out of tries.
 */
export async function checkCode(env, id, code) {
  if (!codesEnabled(env)) return null;
  const key = await rowKey(id);
  // The try is counted before the code is looked at, so guesses sent at the
  // same moment each cost one.
  const row = await env.DB.prepare(
    'UPDATE signin_codes SET tries = tries + 1' +
    ' WHERE id_hash = ? AND used_at IS NULL AND expires_at > ? AND tries < ? RETURNING email, code_hash, tries'
  ).bind(key, ago(0), CODE_TRIES).first();
  if (!row) return null;
  if (await codeHash(id, code) !== row.code_hash) return { left: CODE_TRIES - row.tries };

  // Fetched before the code is spent: if Firebase is down it can be retried.
  const oob = await oobCode(env, row.email);
  const won = await env.DB.prepare('UPDATE signin_codes SET used_at = ? WHERE id_hash = ? AND used_at IS NULL RETURNING id_hash')
    .bind(ago(0), key).first();
  return won ? { oobCode: oob, email: row.email } : null;
}

/* ------------------------------------------------------------------- email */

function message(code, link) {
  const href = link.replace(/&/g, '&amp;');
  return {
    subject: code + ' 是你的義守書店登入碼',
    text: '你的義守書店登入碼：' + code + '\n\n' +
      '請在索取登入碼的頁面或 App 輸入，' + CODE_MINUTES + ' 分鐘內有效。\n\n' +
      '或者打開以下連結，在瀏覽器登入：\n' + link + '\n\n' +
      '請勿把登入碼或連結交給任何人。如果你沒有要求登入，不用理會這封電郵。\n',
    html: '<!doctype html><html lang="zh-HK"><body style="margin:0;padding:32px 20px;background:#F9F9F9;color:#131313;' +
      'font-family:-apple-system,BlinkMacSystemFont,\'PingFang HK\',\'Noto Sans HK\',\'Microsoft JhengHei\',sans-serif;font-size:16px;line-height:1.7">' +
      '<div style="max-width:440px;margin:0 auto">' +
      '<p style="margin:0 0 20px;font-size:20px;font-weight:700">義守書店</p>' +
      '<p style="margin:0 0 8px">你的登入碼：</p>' +
      '<p style="margin:0 0 8px;font-size:36px;font-weight:700;letter-spacing:6px;font-family:ui-monospace,Menlo,Consolas,monospace">' + code + '</p>' +
      '<p style="margin:0 0 28px">請在索取登入碼的頁面或 App 輸入，' + CODE_MINUTES + ' 分鐘內有效。</p>' +
      '<p style="margin:0 0 8px">或者直接在瀏覽器登入：</p>' +
      '<p style="margin:0 0 28px"><a href="' + href + '" style="display:inline-block;padding:10px 20px;border-radius:8px;' +
      'background:#50E3C2;color:#131313;text-decoration:none;font-weight:600">在瀏覽器登入</a></p>' +
      '<p style="margin:0;font-size:14px;color:#666">請勿把登入碼或連結交給任何人。如果你沒有要求登入，不用理會這封電郵。</p>' +
      '</div></body></html>',
  };
}
