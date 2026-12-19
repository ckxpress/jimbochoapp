/**
 * Who is asking: Firebase Authentication ID tokens, checked here.
 *
 * Firebase signs a reader in (email link, for now) and hands the browser an
 * ID token, an RS256 JWT signed with one of Google's rotating keys. The
 * browser sends it as `Authorization: Bearer …`. Checking it needs no
 * Firebase SDK and no call to Google per request: the public keys are
 * fetched once and cached for as long as Google's cache-control allows, and
 * the signature is verified with WebCrypto, which Workers and Node both have.
 *
 * The checks are the ones Firebase documents for verifying an ID token
 * without its Admin SDK: RS256, a known `kid`, unexpired, issued in the past,
 * audience = the project id, issuer = securetoken.google.com/<project>, and a
 * non-empty subject, which is the uid.
 */

export const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

// Tolerance for clocks that disagree by a little. Firebase tokens live an hour.
const SKEW_SECONDS = 300;

let cachedKeys = null; // { at, maxAge, byKid: Map<kid, CryptoKey> }

/** For tests: forget the cached keys. */
export function resetKeyCache() {
  cachedKeys = null;
}

async function keys(fetchImpl, now) {
  if (cachedKeys && now - cachedKeys.at < cachedKeys.maxAge) return cachedKeys.byKid;
  const res = await fetchImpl(JWKS_URL);
  if (!res.ok) throw new AuthError('could not fetch signing keys (' + res.status + ')', 503);
  const body = await res.json();
  const byKid = new Map();
  for (const jwk of body.keys || []) {
    if (!jwk.kid) continue;
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    byKid.set(jwk.kid, key);
  }
  const cc = res.headers && res.headers.get ? res.headers.get('cache-control') || '' : '';
  const m = /max-age=(\d+)/.exec(cc);
  cachedKeys = { at: now, maxAge: m ? Number(m[1]) : 3600, byKid };
  return byKid;
}

export class AuthError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status || 401;
  }
}

function b64urlBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlJson(s) {
  return JSON.parse(new TextDecoder().decode(b64urlBytes(s)));
}

/**
 * Returns the token's claims ({ uid, email, emailVerified, … }) or throws
 * AuthError. `opts.now` (seconds) and `opts.fetch` exist for tests.
 */
export async function verifyIdToken(token, projectId, opts) {
  opts = opts || {};
  if (!projectId) throw new AuthError('sign-in is not configured on this server', 503);
  if (!token) throw new AuthError('not signed in');
  const now = opts.now || Math.floor(Date.now() / 1000);
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new AuthError('malformed token');

  let header, claims;
  try {
    header = b64urlJson(parts[0]);
    claims = b64urlJson(parts[1]);
  } catch (err) {
    throw new AuthError('malformed token');
  }
  if (header.alg !== 'RS256') throw new AuthError('unexpected token algorithm');

  const byKid = await keys(opts.fetch || fetch, now);
  const key = byKid.get(header.kid);
  if (!key) throw new AuthError('unknown signing key');

  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    b64urlBytes(parts[2]),
    new TextEncoder().encode(parts[0] + '.' + parts[1])
  );
  if (!ok) throw new AuthError('bad signature');

  if (typeof claims.exp !== 'number' || claims.exp + SKEW_SECONDS < now) throw new AuthError('token expired');
  if (typeof claims.iat !== 'number' || claims.iat - SKEW_SECONDS > now) throw new AuthError('token issued in the future');
  if (typeof claims.auth_time === 'number' && claims.auth_time - SKEW_SECONDS > now) {
    throw new AuthError('token authenticated in the future');
  }
  if (claims.aud !== projectId) throw new AuthError('token is for another project');
  if (claims.iss !== 'https://securetoken.google.com/' + projectId) throw new AuthError('token from another issuer');
  if (!claims.sub || typeof claims.sub !== 'string') throw new AuthError('token has no subject');

  return {
    uid: claims.sub,
    email: claims.email || null,
    emailVerified: claims.email_verified === true,
    claims,
  };
}

/** The bearer token on a request, or ''. */
export function bearer(request) {
  const h = request.headers.get('authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : '';
}
