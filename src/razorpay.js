/**
 * SWADZY V4.0.4 — RAZORPAY PAYMENT GATEWAY MODULE
 * Server-side order creation, HMAC-SHA256 payment & webhook signature verification, and refunds.
 * HARD RULE: Online payment is OFF by default and controlled by one server-side setting:
 *   ENABLE_ONLINE_PAYMENT="true" (plus valid RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET).
 * Even if Razorpay keys exist in env, online payment stays disabled until ENABLE_ONLINE_PAYMENT="true".
 */

export const ONLINE_PAYMENT_DISABLED_LABEL = 'Abhi available nahi';
export const ONLINE_PAYMENT_DISABLED_MESSAGE = 'Online Payment abhi available nahi hai. Kripya Cash on Delivery (COD) chunein.';

function hexFromBuffer(buf) {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualHex(a, b) {
  const s1 = String(a || '').toLowerCase();
  const s2 = String(b || '').toLowerCase();
  if (!s1.length || s1.length !== s2.length) return false;
  let diff = 0;
  for (let i = 0; i < s1.length; i++) diff |= s1.charCodeAt(i) ^ s2.charCodeAt(i);
  return diff === 0;
}

export function isRazorpayConfigured(env) {
  const id = String(env?.RAZORPAY_KEY_ID || '').trim();
  const secret = String(env?.RAZORPAY_KEY_SECRET || '').trim();
  if (!id || !secret) return false;
  if (/YOUR_|REPLACE_|PLACEHOLDER/i.test(id) || /YOUR_|REPLACE_|PLACEHOLDER/i.test(secret)) return false;
  return /^rzp_(test|live)_/.test(id);
}

export function isOnlinePaymentEnabled(env) {
  const flag = String(env?.ENABLE_ONLINE_PAYMENT ?? '').trim().toLowerCase();
  return (flag === 'true' || flag === '1') && isRazorpayConfigured(env);
}

export async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(String(message)));
  return hexFromBuffer(sig);
}

export async function verifyRazorpayPaymentSignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature, secret }) {
  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature || !secret) return false;
  const expected = await hmacSha256Hex(secret, `${razorpayOrderId}|${razorpayPaymentId}`);
  return timingSafeEqualHex(expected, razorpaySignature);
}

export async function verifyRazorpayWebhookSignature({ rawBody, signature, webhookSecret }) {
  if (!rawBody || !signature || !webhookSecret) return false;
  const expected = await hmacSha256Hex(webhookSecret, rawBody);
  return timingSafeEqualHex(expected, signature);
}

export async function createRazorpayOrder(env, { amountPaise, currency = 'INR', receipt, notes = {} }) {
  if (!isOnlinePaymentEnabled(env)) {
    throw Object.assign(new Error(ONLINE_PAYMENT_DISABLED_MESSAGE), { status: 503 });
  }
  const amount = Math.round(Number(amountPaise || 0));
  if (amount < 100) {
    throw Object.assign(new Error('Minimum online payment amount is ₹1.00 (100 paise).'), { status: 400 });
  }
  const auth = btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`);
  const res = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ amount, currency, receipt: String(receipt).slice(0, 40), notes })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(data?.error?.description || `Razorpay order creation failed (${res.status})`), { status: 502 });
  }
  return data;
}

export async function createRazorpayRefund(env, { paymentId, amountPaise, notes = {} }) {
  if (!isOnlinePaymentEnabled(env)) {
    throw Object.assign(new Error(ONLINE_PAYMENT_DISABLED_MESSAGE), { status: 503 });
  }
  const auth = btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`);
  const res = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/refund`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ amount: Math.round(Number(amountPaise)), notes })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(data?.error?.description || `Razorpay refund failed (${res.status})`), { status: 502 });
  }
  return data;
}
