/**
 * Airwallex, for taking a buyer's FPS payment.
 *
 * Only what the marketplace needs: sign in with the API key, create a
 * PaymentIntent, confirm it as an FPS web QR, read it back, and check the
 * signature on a webhook. The money lands in Jimbocho's own Airwallex
 * account; paying the seller is a payout made from there (market.js keeps
 * the list of what is owed).
 *
 * Configuration, all on the Worker:
 *   AIRWALLEX_CLIENT_ID, AIRWALLEX_API_KEY  secrets; payments are off without them
 *   AIRWALLEX_WEBHOOK_SECRET                secret for the webhook endpoint
 *   AIRWALLEX_BASE                          defaults to production;
 *                                           https://api-demo.airwallex.com for the sandbox
 *
 * Docs: https://www.airwallex.com/docs/payments/payment-methods/apac/fps
 * FPS through Airwallex is QR only, HKD, settles T+1, and has no refunds or
 * disputes through the API — a refund is a payout back to the buyer.
 */

const PROD = 'https://api.airwallex.com';

/** The name we ask for on both sides' bank records. The bank still names the
 *  other party itself: see "The name on bank records" in docs/marketplace.md. */
export const STATEMENT_NAME = 'Just Books';

export class PayError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status || 502;
  }
}

export function paymentsEnabled(env) {
  return !!(env.AIRWALLEX_CLIENT_ID && env.AIRWALLEX_API_KEY);
}

function base(env) {
  return String(env.AIRWALLEX_BASE || PROD).replace(/\/+$/, '');
}

function fetcher(env) {
  return env.__fetch || fetch;
}

/* The access token lasts 30 minutes. One per isolate, renewed a minute
 * early; keyed by client id so a changed secret is picked up. */
let cached = null;
export function resetTokenCache() {
  cached = null;
}

async function accessToken(env) {
  const key = env.AIRWALLEX_CLIENT_ID;
  if (cached && cached.key === key && cached.until > Date.now()) return cached.token;
  const res = await fetcher(env)(base(env) + '/api/v1/authentication/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-client-id': env.AIRWALLEX_CLIENT_ID,
      'x-api-key': env.AIRWALLEX_API_KEY,
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token) throw new PayError('payment provider sign-in failed (' + res.status + ')');
  const exp = Date.parse(data.expires_at || '') || Date.now() + 25 * 60000;
  cached = { key, token: data.token, until: exp - 60000 };
  return data.token;
}

async function aw(env, method, path, body) {
  const tok = await accessToken(env);
  const res = await fetcher(env)(base(env) + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new PayError('payment provider: ' + (data.message || data.code || res.status));
  }
  return data;
}

/**
 * `requestId` makes the create idempotent at Airwallex: asking twice with
 * the same id returns the same intent, so a retry after a timeout is safe.
 */
export function createIntent(env, { requestId, amount, orderId, description }) {
  return aw(env, 'POST', '/api/v1/pa/payment_intents/create', {
    request_id: requestId,
    amount,
    currency: 'HKD',
    merchant_order_id: orderId,
    descriptor: STATEMENT_NAME,
    metadata: description ? { book: String(description).slice(0, 100) } : undefined,
  });
}

/** Confirms the intent as an FPS QR. Each call gives a fresh code valid
 *  for ten minutes; returns the string to draw as a QR code. */
export async function fpsQr(env, intentId, requestId) {
  const data = await aw(env, 'POST', '/api/v1/pa/payment_intents/' + encodeURIComponent(intentId) + '/confirm', {
    request_id: requestId,
    payment_method: { type: 'fps', fps: { flow: 'webqr' } },
  });
  const next = data.next_action || {};
  if (!next.qrcode) throw new PayError('payment provider returned no QR code');
  return { qrcode: next.qrcode, status: data.status };
}

export function getIntent(env, intentId) {
  return aw(env, 'GET', '/api/v1/pa/payment_intents/' + encodeURIComponent(intentId));
}

/* ------------------------------------------------------------------ webhook */

const WEBHOOK_SKEW_MS = 5 * 60000;

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * HMAC-SHA256 over x-timestamp followed by the raw body, hex, compared with
 * x-signature. The body must be the bytes as received, before any parsing.
 */
export async function verifyWebhook(env, headers, rawBody, now) {
  const secret = env.AIRWALLEX_WEBHOOK_SECRET;
  if (!secret) return false;
  const ts = headers.get('x-timestamp') || '';
  const sig = (headers.get('x-signature') || '').toLowerCase();
  if (!ts || !sig) return false;
  if (Math.abs((now || Date.now()) - Number(ts)) > WEBHOOK_SKEW_MS) return false;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const mac = hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ts + rawBody)));
  if (mac.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < mac.length; i++) diff |= mac.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

/* ------------------------------------------------------------------ payouts */

/*
 * Paying the seller from the Airwallex HKD wallet by FPS, once the buyer has
 * confirmed receipt. Off unless AUTO_PAYOUT is "1", because it needs an API
 * key that may create transfers, not only accept payments; with it off the
 * admin pays by hand from the list, as before.
 *
 * Docs: https://www.airwallex.com/docs/payouts/payout-network/bank-accounts/hong-kong-sar
 * FPS takes a proxy instead of an account number: an FPS ID (7-9 digits),
 * a phone number as +852-nnnnnnnn (or another country code), or an email
 * address.
 */
export function payoutsEnabled(env) {
  return paymentsEnabled(env) && String(env.AUTO_PAYOUT || '') === '1';
}

/** The FPS proxy a seller gave, as Airwallex's routing type and value. */
export function fpsRouting(fpsId) {
  const raw = String(fpsId || '').trim();
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(raw)) return { type: 'email_address', value: raw };
  // A mobile from elsewhere, kept with its country code set apart: +86-138…
  if (/^\+(?!852)\d{1,3}-\d{4,14}$/.test(raw)) return { type: 'phone_number', value: raw };
  const v = raw.replace(/[\s\-()]/g, '');
  // A Hong Kong mobile: 8 digits, with or without +852 / 852 in front.
  let m = v.match(/^(?:\+?852)?([4-9]\d{7})$/);
  if (m) return { type: 'phone_number', value: '+852-' + m[1] };
  if (/^\d{7}$|^\d{9}$/.test(v)) return { type: 'fps_identifier', value: v };
  throw new PayError('cannot tell what kind of FPS ID "' + v + '" is', 400);
}

/**
 * One FPS transfer. `requestId` makes it idempotent at Airwallex, so a retry
 * after a timeout cannot pay the seller twice.
 */
export function createFpsTransfer(env, { requestId, amount, fpsId, name, reference }) {
  const route = fpsRouting(fpsId);
  return aw(env, 'POST', '/api/v1/transfers/create', {
    request_id: requestId,
    beneficiary: {
      entity_type: 'PERSONAL',
      type: 'BANK_ACCOUNT',
      bank_details: {
        account_currency: 'HKD',
        account_name: name,
        bank_country_code: 'HK',
        local_clearing_system: 'FPS',
        account_routing_type1: route.type,
        account_routing_value1: route.value,
      },
    },
    transfer_amount: amount,
    transfer_currency: 'HKD',
    source_currency: 'HKD',
    transfer_method: 'LOCAL',
    reason: 'goods_purchased',
    reference: String(reference || '').slice(0, 35),
  });
}
