/**
 * SWADZY V4.0 — PREMIUM PRODUCTION CLOUDFLARE WORKER BACKEND
 * Built strictly atop the approved Stage 1 Bug-Fixed foundation.
 * Preserves every Stage 1 security fix while adding V4.0 enterprise automation,
 * Razorpay gateway structure (credential-gated), wallet ledger, settlements,
 * auto/manual rider dispatch, KDS priority/delay alerts, restaurant staff RBAC,
 * multi-city/zone support, notifications, and login/audit trails.
 */
import {
  assertValidDocId,
  parseOptionalCoord,
  LEGACY_DEFAULT_REWA_COORDS,
  isDefaultLegacyRewaCoords,
  haversineKm,
  DEFAULT_PRICE_POINT_STEP_PAISE,
  MARKUP_ROUNDING_MODES,
  getMarkupOptionsFromSettings,
  computeSellingPriceDetails,
  computeSellingPricePaise,
  resolveVariantBasePricePaise,
  resolvePublicVariantPricePaise,
  normalizeCouponDoc,
  computeDeliveryFeePaise,
  computePeakHourChargePaise,
  computeCommissionAndSettlement,
  computeRiderEarningsPaise,
  calculateOrderPricing
} from './pricing.js';
import {
  isFcmVapidConfigured,
  sanitizeFcmToken,
  buildFcmV1Payload,
  sendFcmToTokens
} from './fcm.js';
import {
  formatIstDateString,
  normalizeReportDateIst,
  buildDailyReport
} from './reports.js';
import {
  ONLINE_PAYMENT_DISABLED_LABEL,
  ONLINE_PAYMENT_DISABLED_MESSAGE,
  isRazorpayConfigured,
  isOnlinePaymentEnabled,
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
  createRazorpayOrder,
  createRazorpayRefund
} from './razorpay.js';

export {
  assertValidDocId,
  parseOptionalCoord,
  LEGACY_DEFAULT_REWA_COORDS,
  isDefaultLegacyRewaCoords,
  haversineKm,
  DEFAULT_PRICE_POINT_STEP_PAISE,
  MARKUP_ROUNDING_MODES,
  getMarkupOptionsFromSettings,
  computeSellingPriceDetails,
  computeSellingPricePaise,
  resolveVariantBasePricePaise,
  resolvePublicVariantPricePaise,
  normalizeCouponDoc,
  computeDeliveryFeePaise,
  computePeakHourChargePaise,
  computeCommissionAndSettlement,
  computeRiderEarningsPaise,
  calculateOrderPricing,
  ONLINE_PAYMENT_DISABLED_LABEL,
  ONLINE_PAYMENT_DISABLED_MESSAGE,
  isRazorpayConfigured,
  isOnlinePaymentEnabled,
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
  isFcmVapidConfigured,
  sanitizeFcmToken,
  buildFcmV1Payload,
  sendFcmToTokens,
  formatIstDateString,
  normalizeReportDateIst,
  buildDailyReport
};

const ITERATIONS = 100000;
const MIN_PBKDF2_ITERATIONS = 10000;
const MAX_PBKDF2_ITERATIONS = 100000;
const MAX_LOGIN_FAILURES = 5;
const MAX_IP_LOGIN_FAILURES = 20;
const LOCK_DURATION_MS = 15 * 60 * 1000;
const OTP_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;
const MAX_BATCH_OPS = 450;
const TERMINAL_ORDER_STATES = ['DELIVERED', 'CANCELLED', 'REJECTED'];

let cachedSaRaw = null;
let cachedSa = null;
let cachedPrivKey = null;
let cachedAccessToken = null;
let cachedAccessTokenExp = 0;
let cachedCerts = null;
let cachedCertsExp = 0;
const cachedPubKeys = new Map();

export function __resetWorkerCachesForTests() {
  cachedSaRaw = null;
  cachedSa = null;
  cachedPrivKey = null;
  cachedAccessToken = null;
  cachedAccessTokenExp = 0;
  cachedCerts = null;
  cachedCertsExp = 0;
  cachedPubKeys.clear();
}

function getCorsHeaders(request, env) {
  const origin = request?.headers?.get('Origin');
  if (!origin) return {};
  const reqOrigin = request?.url ? new URL(request.url).origin : '';
  const allowedList = String(env?.ALLOWED_ORIGINS || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  if (origin === reqOrigin || allowedList.includes(origin)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Razorpay-Signature',
      'Vary': 'Origin'
    };
  }
  return { 'Vary': 'Origin' };
}

function json(data, status = 200, request = null, env = null) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      ...getCorsHeaders(request, env)
    }
  });
}

async function readJsonBody(request) {
  let parsed;
  try {
    parsed = await request.json();
  } catch (_) {
    throw Object.assign(new Error('Invalid JSON request body.'), { status: 400 });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('Request body must be a JSON object.'), { status: 400 });
  }
  return parsed;
}

export function sanitizePhoneForCall(phone) {
  const cleaned = String(phone || '').replace(/[^+\d]/g, '').slice(0, 16);
  return cleaned.replace(/\+/g, '').length >= 7 ? cleaned : '';
}

export function validateSafeImageUrl(url, label = 'Image URL') {
  const clean = String(url ?? '').trim();
  if (!clean) return '';
  if (clean.length > 500) {
    throw Object.assign(new Error(`${label} is too long (max 500 chars).`), { status: 400 });
  }
  if (/[\s"'()<>\\]/.test(clean)) {
    throw Object.assign(new Error(`${label} contains invalid characters.`), { status: 400 });
  }
  if (/^https?:\/\//i.test(clean)) return clean;
  if (/^\/api\/media\/[A-Za-z0-9_-]{4,96}$/.test(clean)) return clean;
  if (/^\/assets\/[A-Za-z0-9_./-]+$/.test(clean) && !clean.includes('..') && !clean.startsWith('//')) {
    return clean;
  }
  throw Object.assign(new Error(`${label} must start with https://, http://, /assets/, or /api/media/`), { status: 400 });
}

export function generateSecureId(prefix = 'id') {
  const rand = new Uint8Array(6);
  crypto.getRandomValues(rand);
  const hex = Array.from(rand).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now().toString(36)}_${hex}`;
}

export function generateSecureOtp(digits = 4) {
  const min = 10 ** (digits - 1);
  const range = 9 * min;
  const maxUint32 = 0x100000000;
  const limit = maxUint32 - (maxUint32 % range);
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return String(min + (buf[0] % range));
  }
}

function timingSafeEqualStr(a, b) {
  const s1 = String(a ?? '');
  const s2 = String(b ?? '');
  const len = Math.max(s1.length, s2.length);
  let diff = s1.length ^ s2.length;
  for (let i = 0; i < len; i++) diff |= (s1.charCodeAt(i) || 0) ^ (s2.charCodeAt(i) || 0);
  return diff === 0;
}

function b64urlEncode(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  if (typeof str !== 'string' || !str.length) throw new Error('Empty base64url segment');
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function pemToArrayBuffer(pem) {
  const clean = String(pem || '').replace(/-----BEGIN [^-]+-----/, '').replace(/-----END [^-]+-----/, '').replace(/\s+/g, '');
  const bin = atob(clean);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

// ==================== PBKDF2 PASSWORD HASHING ====================
export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' }, key, 256);
  const toB64 = (u8) => btoa(String.fromCharCode(...u8));
  return `pbkdf2_sha256$${ITERATIONS}$${toB64(salt)}$${toB64(new Uint8Array(bits))}`;
}

export async function verifyPassword(password, storedHash) {
  try {
    if (!storedHash || typeof storedHash !== 'string' || !storedHash.startsWith('pbkdf2_sha256$')) return false;
    const parts = storedHash.split('$');
    if (parts.length !== 4) return false;
    const iters = Number(parts[1]);
    if (!Number.isInteger(iters) || iters < MIN_PBKDF2_ITERATIONS || iters > MAX_PBKDF2_ITERATIONS) return false;
    const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const salt = fromB64(parts[2]);
    const expected = fromB64(parts[3]);
    if (!salt.length || expected.length !== 32) return false;
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(password ?? '')), 'PBKDF2', false, ['deriveBits']);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: iters, hash: 'SHA-256' }, key, 256));
    if (bits.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < bits.length; i++) diff |= bits[i] ^ expected[i];
    return diff === 0;
  } catch (_) {
    return false;
  }
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ==================== FIREBASE SERVICE ACCOUNT & CACHED JWT KEYS ====================
function getServiceAccount(env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    throw new Error('Worker secret FIREBASE_SERVICE_ACCOUNT_JSON is not configured.');
  }
  if (cachedSa && cachedSaRaw === env.FIREBASE_SERVICE_ACCOUNT_JSON) return cachedSa;
  cachedSaRaw = env.FIREBASE_SERVICE_ACCOUNT_JSON;
  cachedSa = JSON.parse(cachedSaRaw);
  cachedPrivKey = null;
  return cachedSa;
}

async function getPrivateKey(env) {
  const sa = getServiceAccount(env);
  if (cachedPrivKey) return cachedPrivKey;
  cachedPrivKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return cachedPrivKey;
}

async function signRs256Jwt(payload, env) {
  const header = { alg: 'RS256', typ: 'JWT' };
  const enc = new TextEncoder();
  const data = `${b64urlEncode(enc.encode(JSON.stringify(header)))}.${b64urlEncode(enc.encode(JSON.stringify(payload)))}`;
  const key = await getPrivateKey(env);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(data));
  return `${data}.${b64urlEncode(new Uint8Array(sig))}`;
}

async function createFirebaseCustomToken(env, uid, claims) {
  const sa = getServiceAccount(env);
  const now = Math.floor(Date.now() / 1000);
  return signRs256Jwt({
    iss: sa.client_email,
    sub: sa.client_email,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: now,
    exp: now + 3600,
    uid,
    claims
  }, env);
}

async function getGoogleAccessToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedAccessToken && now < cachedAccessTokenExp - 60) return cachedAccessToken;
  const sa = getServiceAccount(env);
  const assertion = await signRs256Jwt({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  }, env);

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${encodeURIComponent(assertion)}`
  });
  const data = await res.json();
  if (!res.ok) throw new Error('Failed to get Google OAuth token: ' + (data.error_description || res.status));
  cachedAccessToken = data.access_token;
  cachedAccessTokenExp = now + Number(data.expires_in || 3600);
  return cachedAccessToken;
}

// ==================== FIRESTORE REST HELPERS ====================
function parseStrictFiniteNumber(raw, label, { min = -Infinity, max = Infinity, round = true } = {}) {
  if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') {
    throw Object.assign(new Error(`Valid numeric value required for ${label}.`), { status: 400 });
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw Object.assign(new Error(`Valid numeric value required for ${label}.`), { status: 400 });
  }
  const val = round ? Math.round(n) : n;
  return Math.max(min, Math.min(max, val));
}

function toFsValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return { nullValue: null };
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFsValue) } };
  if (typeof v === 'object') {
    const fields = {};
    for (const [k, val] of Object.entries(v)) {
      if (val !== undefined) fields[k] = toFsValue(val);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(v) };
}

function toFsFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) fields[k] = toFsValue(v);
  }
  return fields;
}

function fromFsValue(v) {
  if (!v || 'nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return v.stringValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFsValue);
  if ('mapValue' in v) {
    const obj = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) obj[k] = fromFsValue(val);
    return obj;
  }
  return null;
}

function docToObj(doc) {
  if (!doc || !doc.fields) return null;
  const obj = {};
  for (const [k, v] of Object.entries(doc.fields)) obj[k] = fromFsValue(v);
  return obj;
}

function fsBaseUrl(env) {
  const sa = getServiceAccount(env);
  return `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
}

function fsDocName(env, path) {
  const sa = getServiceAccount(env);
  return `projects/${sa.project_id}/databases/(default)/documents/${path}`;
}

async function fsGetRaw(env, path, transaction = undefined) {
  const token = await getGoogleAccessToken(env);
  const qs = transaction ? `?transaction=${encodeURIComponent(transaction)}` : '';
  const res = await fetch(`${fsBaseUrl(env)}/${path}${qs}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore GET ${path} failed: ${res.status}`);
  return await res.json();
}

async function fsGet(env, path, transaction = undefined) {
  const doc = await fsGetRaw(env, path, transaction);
  return doc ? docToObj(doc) : null;
}

async function fsList(env, collection, pageSize = 200, maxPages = 20) {
  const token = await getGoogleAccessToken(env);
  const results = [];
  let pageToken = '';
  for (let page = 0; page < maxPages; page++) {
    const qs = new URLSearchParams({ pageSize: String(pageSize) });
    if (pageToken) qs.set('pageToken', pageToken);
    const res = await fetch(`${fsBaseUrl(env)}/${collection}?${qs.toString()}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res.status === 404) return results;
    if (!res.ok) throw new Error(`Firestore LIST ${collection} failed: ${res.status}`);
    const data = await res.json();
    for (const d of (data.documents || [])) {
      results.push({ _id: d.name.split('/').pop(), ...docToObj(d) });
    }
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return results;
}

async function fsRunQuery(env, structuredQuery) {
  const token = await getGoogleAccessToken(env);
  const res = await fetch(`${fsBaseUrl(env)}:runQuery`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery })
  });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`Firestore runQuery failed: ${res.status} ${await res.text()}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) return [];
  const results = [];
  for (const row of rows) {
    if (row && row.document && row.document.name) {
      results.push({
        _id: row.document.name.split('/').pop(),
        ...docToObj(row.document)
      });
    }
  }
  return results;
}

async function fsBeginTransaction(env) {
  const token = await getGoogleAccessToken(env);
  const res = await fetch(`${fsBaseUrl(env)}:beginTransaction`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ options: { readWrite: {} } })
  });
  if (!res.ok) throw new Error('Could not start Firestore transaction.');
  const { transaction } = await res.json();
  return transaction;
}

async function fsBatchWrite(env, writes, transaction = undefined) {
  if (!writes.length) return true;
  const token = await getGoogleAccessToken(env);
  if (transaction) {
    const res = await fetch(`${fsBaseUrl(env)}:commit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ writes, transaction })
    });
    if (!res.ok) {
      const txt = await res.text();
      const err = new Error(`Firestore transaction commit failed: ${res.status} ${txt}`);
      err.status = res.status === 409 || /FAILED_PRECONDITION|ABORTED|ALREADY_EXISTS/.test(txt) ? 409 : 500;
      throw err;
    }
    return true;
  }

  for (let i = 0; i < writes.length; i += MAX_BATCH_OPS) {
    const chunk = writes.slice(i, i + MAX_BATCH_OPS);
    const res = await fetch(`${fsBaseUrl(env)}:commit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ writes: chunk })
    });
    if (!res.ok) {
      const txt = await res.text();
      const err = new Error(`Firestore batch commit failed: ${res.status} ${txt}`);
      err.status = res.status === 409 || /FAILED_PRECONDITION|ABORTED|ALREADY_EXISTS/.test(txt) ? 409 : 500;
      throw err;
    }
  }
  return true;
}

function makeUpdateWrite(env, path, obj, currentDocument = undefined) {
  const w = { update: { name: fsDocName(env, path), fields: toFsFields(obj) } };
  if (currentDocument) w.currentDocument = currentDocument;
  return w;
}

function makePatchWrite(env, path, partialObj, currentDocument = undefined) {
  const fieldPaths = Object.keys(partialObj).filter((k) => partialObj[k] !== undefined);
  const w = {
    update: { name: fsDocName(env, path), fields: toFsFields(partialObj) },
    updateMask: { fieldPaths }
  };
  if (currentDocument) w.currentDocument = currentDocument;
  return w;
}

function makeDeleteWrite(env, path) {
  return { delete: fsDocName(env, path) };
}

function makeAuditWrite(env, { actorUid, actorRole, action, targetId, details = '' }) {
  const logId = generateSecureId('log');
  return makeUpdateWrite(env, `auditLogs/${logId}`, {
    logId,
    actorUid: String(actorUid || 'system'),
    actorRole: String(actorRole || 'system'),
    action: String(action || ''),
    targetId: String(targetId || ''),
    details: String(details || '').slice(0, 300),
    createdAt: new Date().toISOString()
  });
}

function makeNotificationWrite(env, { targetUid, targetRole = 'customer', title, body, orderId = null, type = 'order' }) {
  if (!targetUid) return null;
  const notifId = generateSecureId('ntf');
  return makeUpdateWrite(env, `notifications/${notifId}`, {
    notifId,
    targetUid: String(targetUid),
    targetRole: String(targetRole),
    type: String(type),
    title: String(title || '').slice(0, 120),
    body: String(body || '').slice(0, 400),
    orderId: orderId || null,
    read: false,
    createdAt: new Date().toISOString()
  });
}

async function fsRollback(env, transaction) {
  if (!transaction) return;
  try {
    const token = await getGoogleAccessToken(env);
    await fetch(`${fsBaseUrl(env)}:rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ transaction })
    });
  } catch (_) {}
}

// ==================== FIREBASE ID TOKEN VERIFICATION ====================
async function verifyFirebaseIdToken(env, idToken) {
  if (!idToken) throw Object.assign(new Error('Missing Authorization Bearer token.'), { status: 401 });
  const parts = String(idToken).split('.');
  if (parts.length !== 3) throw Object.assign(new Error('Malformed token.'), { status: 401 });

  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch (_) {
    throw Object.assign(new Error('Malformed token encoding.'), { status: 401 });
  }

  if (header?.alg !== 'RS256' || !header?.kid) {
    throw Object.assign(new Error('Invalid token algorithm or key ID.'), { status: 401 });
  }

  const sa = getServiceAccount(env);
  const now = Math.floor(Date.now() / 1000);

  if (payload.aud !== sa.project_id) throw Object.assign(new Error('Invalid token audience.'), { status: 401 });
  if (payload.iss !== `https://securetoken.google.com/${sa.project_id}`) throw Object.assign(new Error('Invalid token issuer.'), { status: 401 });
  if (!payload.sub || typeof payload.sub !== 'string') throw Object.assign(new Error('Invalid token subject.'), { status: 401 });
  if (!payload.exp || Number(payload.exp) <= now) throw Object.assign(new Error('Token expired. Please sign in again.'), { status: 401 });
  if (payload.iat && Number(payload.iat) > now + 300) throw Object.assign(new Error('Token issued in the future.'), { status: 401 });

  let pubKey = cachedPubKeys.get(header.kid);
  if (!pubKey || !cachedCerts || now > cachedCertsExp) {
    if (!cachedCerts || now > cachedCertsExp) {
      const r = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
      if (!r.ok) throw Object.assign(new Error('Failed to fetch Firebase signing keys.'), { status: 503 });
      const jwks = await r.json();
      cachedCerts = jwks.keys || [];
      cachedCertsExp = now + 3600;
      cachedPubKeys.clear();
    }
    const jwk = cachedCerts.find((k) => k.kid === header.kid);
    if (!jwk) throw Object.assign(new Error('Unknown signing key.'), { status: 401 });
    pubKey = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    cachedPubKeys.set(header.kid, pubKey);
  }

  let sigBytes;
  try {
    sigBytes = b64urlDecode(parts[2]);
  } catch (_) {
    throw Object.assign(new Error('Malformed token signature.'), { status: 401 });
  }

  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    pubKey,
    sigBytes,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  if (!valid) throw Object.assign(new Error('Invalid token signature.'), { status: 401 });
  return payload;
}

async function requireAuth(request, env, allowedRoles = []) {
  const authHeader = request.headers.get('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const claims = await verifyFirebaseIdToken(env, token);
  const uid = claims.user_id || claims.sub;
  const role = claims.role || 'customer';

  if (allowedRoles.length && !allowedRoles.includes(role)) {
    throw Object.assign(new Error(`Forbidden: requires ${allowedRoles.join(' or ')} role (current: ${role}).`), { status: 403 });
  }

  if (['superadmin', 'restaurant', 'kitchen', 'rider'].includes(role)) {
    const needsRestCheck = (role === 'restaurant' || role === 'kitchen') && Boolean(claims.restaurantId);
    const [sess, rest] = await Promise.all([
      fsGet(env, `staff_sessions/${uid}`),
      needsRestCheck ? fsGet(env, `restaurants/${claims.restaurantId}`) : Promise.resolve(null)
    ]);
    if (!sess || sess.disabled === true || Number(sess.sessionVersion) !== Number(claims.sessionVersion)) {
      throw Object.assign(new Error('Session revoked or expired. Please login again.'), { status: 401 });
    }
    if (rest && (rest.suspended === true || rest.approvalStatus === 'suspended')) {
      throw Object.assign(new Error('Restaurant account is suspended.'), { status: 403 });
    }
  }
  return { uid, role, claims };
}

// ==================== V4.2.0 CUSTOMER AUTH VERIFICATION & PROFILE SYNC ====================
export function evaluateCustomerAuthClaims(claims) {
  const rawProvider = String(claims?.firebase?.sign_in_provider || '').toLowerCase();
  const isGoogle = rawProvider === 'google.com';
  const isPhone = rawProvider === 'phone';
  // Security Rule 1 & 2: Google & Firebase Phone OTP identities are verified by Firebase; Email/Password requires email_verified === true
  const emailVerified = (isGoogle || isPhone) ? true : claims?.email_verified === true;
  const authProvider = isGoogle
    ? 'google'
    : (isPhone ? 'phone' : (rawProvider === 'password' ? 'password' : (rawProvider || 'password')));
  const accountStatus = emailVerified ? 'ACTIVE' : 'PENDING_VERIFICATION';
  const email = String(claims?.email || '').trim().toLowerCase();
  const phoneNumber = sanitizePhoneForCall(claims?.phone_number || '');
  const fullName = String(claims?.name || '').trim().slice(0, 80);
  return { isGoogle, isPhone, emailVerified, phoneVerified: isPhone, phoneNumber, authProvider, accountStatus, email, fullName };
}

export function assertVerifiedCustomerForCommerce(claims, role = 'customer') {
  if (role === 'superadmin') return;
  const { emailVerified } = evaluateCustomerAuthClaims(claims);
  if (!emailVerified) {
    throw Object.assign(
      new Error('Email verification required before placing an order or using Cash on Delivery (COD).'),
      { status: 403, code: 'EMAIL_NOT_VERIFIED' }
    );
  }
}

async function handleCustomerAuthSync(request, env) {
  const { uid, claims } = await requireAuth(request, env, ['customer']);
  const b = await readJsonBody(request).catch(() => ({}));

  // Security Rule 8: Never allow customers to assign Admin, Restaurant, Kitchen, or Rider roles
  if (b.role !== undefined && String(b.role).trim().toLowerCase() !== 'customer') {
    return json({ error: 'Forbidden: customers cannot assign privileged roles.', code: 'ROLE_ESCALATION_BLOCKED' }, 403, request, env);
  }

  const verifiedMeta = evaluateCustomerAuthClaims(claims);
  const cleanFullName = String(
    b.fullName || b.displayName || verifiedMeta.fullName || (verifiedMeta.email ? verifiedMeta.email.split('@')[0] : 'Customer')
  ).trim().slice(0, 80);
  const cleanPhone = b.phoneNumber !== undefined
    ? sanitizePhoneForCall(b.phoneNumber)
    : (b.phone !== undefined ? sanitizePhoneForCall(b.phone) : undefined);

  const emailHash = verifiedMeta.email ? await sha256Hex(verifiedMeta.email) : null;
  const emailIndexPath = emailHash ? `customer_email_index/${emailHash}` : null;

  const MAX_SYNC_ATTEMPTS = 2;
  for (let attempt = 0; attempt < MAX_SYNC_ATTEMPTS; attempt++) {
    const transaction = await fsBeginTransaction(env);
    try {
      const [existingRaw, emailIdxRaw] = await Promise.all([
        fsGetRaw(env, `customerProfiles/${uid}`, transaction),
        emailIndexPath ? fsGetRaw(env, emailIndexPath, transaction) : Promise.resolve(null)
      ]);
      const existing = docToObj(existingRaw);
      const emailIdx = docToObj(emailIdxRaw);

      // Duplicate account guard: block a different UID from claiming an already-indexed customer email
      if (emailIdx && emailIdx.uid && emailIdx.uid !== uid) {
        await fsRollback(env, transaction);
        return json({
          error: 'A Swadzy account with this email already exists. Please sign in with your original login method.',
          code: 'DUPLICATE_EMAIL_CONFLICT'
        }, 409, request, env);
      }

      const nowIso = new Date().toISOString();
      const nextAccountStatus = existing?.accountStatus === 'SUSPENDED'
        ? 'SUSPENDED'
        : verifiedMeta.accountStatus;

      let nextProvider = verifiedMeta.authProvider;
      if (existing?.authProvider && existing.authProvider !== verifiedMeta.authProvider) {
        const set = new Set(String(existing.authProvider).split('+').concat([verifiedMeta.authProvider]).filter(Boolean));
        nextProvider = set.has('google') && set.has('password') ? 'google+password' : verifiedMeta.authProvider;
      }

      const writes = [];
      let finalProfile;

      if (existingRaw && existing) {
        const existingName = String(existing.fullName || existing.displayName || '').trim();
        const emailPrefix = verifiedMeta.email ? verifiedMeta.email.split('@')[0] : '';
        const effectiveName = (b.fullName && String(b.fullName).trim().length >= 2 && (!existingName || existingName === emailPrefix))
          ? cleanFullName
          : (existingName || cleanFullName);
        const effectivePhone = cleanPhone !== undefined ? cleanPhone : (existing.phoneNumber || existing.phone || '');

        const patch = {
          fullName: effectiveName,
          displayName: effectiveName,
          email: verifiedMeta.email || existing.email || '',
          emailVerified: verifiedMeta.emailVerified,
          phoneNumber: effectivePhone,
          phone: effectivePhone,
          phoneVerified: existing.phoneVerified === true,
          authProvider: nextProvider,
          role: 'customer',
          accountStatus: nextAccountStatus,
          createdAt: existing.createdAt || nowIso,
          updatedAt: nowIso
        };
        writes.push(makePatchWrite(env, `customerProfiles/${uid}`, patch, { updateTime: existingRaw.updateTime }));
        finalProfile = { ...existing, ...patch, uid };
      } else {
        finalProfile = {
          uid,
          fullName: cleanFullName,
          displayName: cleanFullName,
          email: verifiedMeta.email,
          emailVerified: verifiedMeta.emailVerified,
          phoneNumber: cleanPhone || '',
          phone: cleanPhone || '',
          phoneVerified: false,
          authProvider: nextProvider,
          role: 'customer',
          accountStatus: nextAccountStatus,
          walletBalancePaise: 0,
          savedAddresses: [],
          favorites: [],
          city: '',
          zone: '',
          orderCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso
        };
        writes.push(makeUpdateWrite(env, `customerProfiles/${uid}`, finalProfile, { exists: false }));
      }

      if (emailIndexPath) {
        const idxDoc = {
          uid,
          email: verifiedMeta.email,
          authProvider: nextProvider,
          createdAt: emailIdx?.createdAt || nowIso,
          updatedAt: nowIso
        };
        writes.push(makeUpdateWrite(
          env,
          emailIndexPath,
          idxDoc,
          emailIdxRaw ? { updateTime: emailIdxRaw.updateTime } : { exists: false }
        ));
      }

      await fsBatchWrite(env, writes, transaction);
      return json({ ok: true, profile: finalProfile }, 200, request, env);
    } catch (err) {
      await fsRollback(env, transaction);
      if (err.status === 409) {
        if (attempt < MAX_SYNC_ATTEMPTS - 1) continue;
        return json({ error: 'Profile sync conflict. Please retry.' }, 409, request, env);
      }
      throw err;
    }
  }
  return json({ error: 'Profile sync conflict. Please retry.' }, 409, request, env);
}

function buildRiderJobDoc(orderId, { rOrd, cOrd, aOrd, rest = null, nowIso, assignedRiderUid = null, assignedRiderName = null, assignedRiderPhone = null, estimatedRiderPayPaise = 2500 }) {
  const src = cOrd || rOrd || aOrd || {};
  const paymentMethod = cOrd?.paymentMethod || 'COD';
  const totalPaise = Number(cOrd?.totalPaise ?? aOrd?.totalPaise ?? rOrd?.baseSubtotalPaise ?? 0);
  return {
    orderId,
    restaurantId: rOrd?.restaurantId || cOrd?.restaurantId || aOrd?.restaurantId || '',
    restaurantName: rOrd?.restaurantName || cOrd?.restaurantName || aOrd?.restaurantName || 'Restaurant',
    restaurantLat: parseOptionalCoord(rest?.lat ?? cOrd?.restaurantLat ?? rOrd?.restaurantLat, -90, 90),
    restaurantLng: parseOptionalCoord(rest?.lng ?? cOrd?.restaurantLng ?? rOrd?.restaurantLng, -180, 180),
    restaurantPhone: sanitizePhoneForCall(rest?.phone || cOrd?.restaurantPhone || rOrd?.restaurantPhone || ''),
    customerPhone: sanitizePhoneForCall(cOrd?.deliveryAddressSnapshot?.phone || cOrd?.customerPhone || ''),
    deliveryAddressSnapshot: cOrd?.deliveryAddressSnapshot || { line1: 'Customer address pending' },
    customerInstructions: cOrd?.customerInstructions || rOrd?.customerInstructions || '',
    deliveryInstructions: cOrd?.deliveryInstructions || '',
    receiverDetails: cOrd?.receiverDetails || null,
    amountToCollectPaise: paymentMethod === 'COD' ? totalPaise : 0,
    paymentMethod,
    distanceKm: cOrd?.distanceKm ?? aOrd?.distanceKm ?? null,
    riderPayPaise: Number(aOrd?.estimatedRiderPayPaise ?? estimatedRiderPayPaise),
    itemCount: (rOrd?.itemSnapshots || cOrd?.itemSnapshots || []).reduce((s, i) => s + Number(i.quantity || 1), 0),
    orderStatus: assignedRiderUid ? 'RIDER_ASSIGNED' : 'READY_FOR_PICKUP',
    assignedRiderUid,
    assignedRiderName: assignedRiderName || null,
    assignedRiderPhone: assignedRiderPhone ? sanitizePhoneForCall(assignedRiderPhone) : null,
    rejectedByUids: [],
    createdAt: src.createdAt || nowIso,
    updatedAt: nowIso
  };
}

// Finds nearest approved, non-suspended, online rider with no active job
async function findAutoAssignRider(env, rest) {
  const [riders, jobs] = await Promise.all([
    fsList(env, 'riderProfiles'),
    fsList(env, 'riderJobs')
  ]);
  const busyUids = new Set(
    jobs
      .filter((j) => j.assignedRiderUid && ['RIDER_ASSIGNED', 'OUT_FOR_DELIVERY'].includes(j.orderStatus))
      .map((j) => j.assignedRiderUid)
  );
  const eligible = riders.filter((r) =>
    r.approvalStatus === 'approved' &&
    r.suspended !== true &&
    r.availability === true &&
    !r.activeOrderId &&
    !busyUids.has(r.riderUid || r._id)
  );
  if (!eligible.length) return null;

  eligible.sort((a, b) => {
    const da = (rest && parseOptionalCoord(a.lastLat, -90, 90) !== null && parseOptionalCoord(a.lastLng, -180, 180) !== null)
      ? (haversineKm(rest.lat, rest.lng, a.lastLat, a.lastLng) ?? 999)
      : 500;
    const db = (rest && parseOptionalCoord(b.lastLat, -90, 90) !== null && parseOptionalCoord(b.lastLng, -180, 180) !== null)
      ? (haversineKm(rest.lat, rest.lng, b.lastLat, b.lastLng) ?? 999)
      : 500;
    return da - db;
  });
  return eligible[0];
}

// ==================== AUTH & LOGIN ====================
async function handleLogin(request, env) {
  const body = await readJsonBody(request);
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!email || !password) return json({ error: 'Email and password are required.' }, 400, request, env);

  // Prefer Cloudflare's edge-verified CF-Connecting-IP (cannot be spoofed by client); fallback for local dev/tests
  const cfIp = String(request.headers.get('CF-Connecting-IP') || '').trim();
  const fwdIp = String(request.headers.get('X-Forwarded-For') || '').split(',')[0].trim();
  const clientIp = cfIp || fwdIp || 'local_unknown';

  const emailKey = await sha256Hex(email);
  const ipHashFull = await sha256Hex(clientIp);
  const ipEmailHash = await sha256Hex(`${clientIp}:${email}`);
  const pairRlPath = `login_rate_limits/ipe_${ipEmailHash}`;
  const ipRlPath = `login_rate_limits/ip_${ipHashFull}`;

  const saEmail = String(env.SUPERADMIN_EMAIL || '').trim().toLowerCase();
  const saHash = String(env.SUPERADMIN_PASSWORD_HASH || '').trim();
  const isSuperAttempt = Boolean(saEmail && email === saEmail);

  const [pairRlDoc, ipRlDoc, secondDoc] = await Promise.all([
    fsGet(env, pairRlPath),
    fsGet(env, ipRlPath),
    isSuperAttempt ? fsGet(env, 'staff_sessions/superadmin_primary') : fsGet(env, `staff_credentials/${emailKey}`)
  ]);

  const nowMs = Date.now();
  const normalizeRl = (doc) => {
    if (!doc) return { failures: 0, lockedUntilMs: 0 };
    if (doc.lockedUntilMs && nowMs >= Number(doc.lockedUntilMs)) return { failures: 0, lockedUntilMs: 0 };
    return { failures: Number(doc.failures || 0), lockedUntilMs: Number(doc.lockedUntilMs || 0) };
  };
  const pairRl = normalizeRl(pairRlDoc);
  const ipRl = normalizeRl(ipRlDoc);

  if (pairRl.lockedUntilMs && nowMs < pairRl.lockedUntilMs) {
    const minsLeft = Math.ceil((pairRl.lockedUntilMs - nowMs) / 60000);
    return json({ error: `Too many failed attempts from your network. Try again in ${minsLeft} min(s).` }, 429, request, env);
  }
  if (ipRl.lockedUntilMs && nowMs < ipRl.lockedUntilMs) {
    const minsLeft = Math.ceil((ipRl.lockedUntilMs - nowMs) / 60000);
    return json({ error: `Too many failed login attempts from this network. Try again in ${minsLeft} min(s).` }, 429, request, env);
  }

  const recordLoginHistory = (success, role, uid = '') => {
    const id = generateSecureId('lgn');
    return makeUpdateWrite(env, `loginHistory/${id}`, {
      entryId: id,
      emailHash: emailKey.slice(0, 16),
      email,
      uid,
      role,
      success,
      ipHash: `ip_${ipHashFull.slice(0, 16)}`,
      createdAt: new Date(nowMs).toISOString()
    });
  };

  const recordFailure = async (msg, roleGuess = 'unknown') => {
    const pairFailures = pairRl.failures + 1;
    const ipFailures = ipRl.failures + 1;
    const writes = [
      makeUpdateWrite(env, pairRlPath, {
        failures: pairFailures,
        lockedUntilMs: pairFailures >= MAX_LOGIN_FAILURES ? nowMs + LOCK_DURATION_MS : 0
      }),
      makeUpdateWrite(env, ipRlPath, {
        failures: ipFailures,
        lockedUntilMs: ipFailures >= MAX_IP_LOGIN_FAILURES ? nowMs + LOCK_DURATION_MS : 0
      }),
      recordLoginHistory(false, roleGuess)
    ];
    await fsBatchWrite(env, writes);
    return json({ error: msg }, 401, request, env);
  };

  if (isSuperAttempt) {
    if (!saHash) return json({ error: 'Worker secret SUPERADMIN_PASSWORD_HASH is not configured.' }, 500, request, env);
    if (!(await verifyPassword(password, saHash))) return recordFailure('Invalid credentials.', 'superadmin');

    const uid = 'superadmin_primary';
    const existingSess = secondDoc;
    const sessionVersion = Number(existingSess?.sessionVersion || 1);
    const writes = [recordLoginHistory(true, 'superadmin', uid)];
    if (pairRlDoc && (pairRlDoc.failures > 0 || pairRlDoc.lockedUntilMs > 0)) {
      writes.push(makeUpdateWrite(env, pairRlPath, { failures: 0, lockedUntilMs: 0 }));
    }
    if (!existingSess || existingSess.disabled === true || existingSess.role !== 'superadmin' || Number(existingSess.sessionVersion) !== sessionVersion) {
      writes.push(makeUpdateWrite(env, `staff_sessions/${uid}`, { sessionVersion, disabled: false, role: 'superadmin' }));
    }
    const [customToken] = await Promise.all([
      createFirebaseCustomToken(env, uid, { role: 'superadmin', sessionVersion }),
      fsBatchWrite(env, writes)
    ]);
    return json({ customToken, role: 'superadmin', uid, email }, 200, request, env);
  }

  const cred = secondDoc;
  if (!cred || cred.disabled === true || !(await verifyPassword(password, cred.passwordHash))) {
    return recordFailure('Invalid email or password.', cred?.role || 'staff');
  }
  if (['restaurant', 'kitchen'].includes(cred.role) && cred.restaurantId) {
    const rest = await fsGet(env, `restaurants/${cred.restaurantId}`);
    if (rest && (rest.suspended === true || rest.approvalStatus === 'suspended')) {
      return json({ error: 'Restaurant account is suspended.' }, 403, request, env);
    }
  }

  const sessionVersion = Number(cred.sessionVersion || 1);
  const claims = { role: cred.role, sessionVersion };
  if (cred.restaurantId) claims.restaurantId = cred.restaurantId;
  if (cred.riderId) claims.riderId = cred.riderId;

  const writes = [
    makeUpdateWrite(env, `staff_sessions/${cred.uid}`, {
      role: cred.role,
      restaurantId: cred.restaurantId || null,
      riderId: cred.riderId || null,
      sessionVersion,
      disabled: false
    }),
    recordLoginHistory(true, cred.role, cred.uid)
  ];
  if (pairRlDoc && (pairRlDoc.failures > 0 || pairRlDoc.lockedUntilMs > 0)) {
    writes.push(makeUpdateWrite(env, pairRlPath, { failures: 0, lockedUntilMs: 0 }));
  }

  const [customToken] = await Promise.all([
    createFirebaseCustomToken(env, cred.uid, claims),
    fsBatchWrite(env, writes)
  ]);
  return json({
    customToken,
    role: cred.role,
    uid: cred.uid,
    email: cred.email || email,
    restaurantId: cred.restaurantId || null,
    riderId: cred.riderId || null
  }, 200, request, env);
}

// ==================== CUSTOMER PROFILE, ADDRESSES, WISHLIST & NOTIFICATIONS ====================
async function handleCustomerProfileSave(request, env) {
  const { uid, role, claims } = await requireAuth(request, env, ['customer', 'superadmin']);
  const b = await readJsonBody(request);

  if (role !== 'superadmin' && b.role !== undefined && String(b.role).trim().toLowerCase() !== 'customer') {
    return json({ error: 'Forbidden: customers cannot assign privileged roles.', code: 'ROLE_ESCALATION_BLOCKED' }, 403, request, env);
  }

  const verifiedMeta = evaluateCustomerAuthClaims(claims);
  const transaction = await fsBeginTransaction(env);
  try {
    const existingRaw = await fsGetRaw(env, `customerProfiles/${uid}`, transaction);
    const existing = docToObj(existingRaw);
    const nowIso = new Date().toISOString();

    const safePatch = { updatedAt: nowIso };
    const reqName = b.fullName !== undefined ? b.fullName : b.displayName;
    if (reqName !== undefined) {
      const cleanN = String(reqName || '').trim().slice(0, 80);
      safePatch.fullName = cleanN;
      safePatch.displayName = cleanN;
    }
    const reqPhone = b.phoneNumber !== undefined ? b.phoneNumber : b.phone;
    if (reqPhone !== undefined) {
      const cleanP = String(reqPhone || '').trim().slice(0, 20);
      safePatch.phoneNumber = cleanP;
      safePatch.phone = cleanP;
    }
    if (b.city !== undefined) safePatch.city = String(b.city || '').trim().slice(0, 60);
    if (b.zone !== undefined) safePatch.zone = String(b.zone || '').trim().slice(0, 60);
    if (b.pushPermission !== undefined) safePatch.pushPermission = String(b.pushPermission).slice(0, 20);
    if (b.fcmToken !== undefined) safePatch.fcmToken = String(b.fcmToken || '').slice(0, 300);
    if (typeof b.allowRestaurantContact === 'boolean') safePatch.allowRestaurantContact = b.allowRestaurantContact;

    if (Array.isArray(b.savedAddresses)) {
      const cityFallback = safePatch.city !== undefined ? safePatch.city : (existing?.city || '');
      safePatch.savedAddresses = b.savedAddresses.slice(0, 10).map((a) => ({
        id: String(a?.id || generateSecureId('addr')).slice(0, 48),
        label: String(a?.label || 'Home').trim().slice(0, 40),
        line1: String(a?.line1 || '').trim().slice(0, 200),
        landmark: String(a?.landmark || '').trim().slice(0, 120),
        city: String(a?.city || cityFallback).trim().slice(0, 60),
        lat: parseOptionalCoord(a?.lat, -90, 90),
        lng: parseOptionalCoord(a?.lng, -180, 180)
      })).filter((a) => a.line1.length >= 3);
    }
    if (Array.isArray(b.favorites)) {
      safePatch.favorites = [...new Set(b.favorites.map((x) => String(x || '').trim()).filter((x) => /^[A-Za-z0-9_-]{2,96}$/.test(x)))].slice(0, 50);
    }

    let finalProfile;
    if (existingRaw && existing) {
      // AUDIT-03 FIX: Patch ONLY safe profile fields inside transaction — NEVER overwrite walletBalancePaise or orderCount!
      await fsBatchWrite(env, [
        makePatchWrite(env, `customerProfiles/${uid}`, safePatch, { updateTime: existingRaw.updateTime })
      ], transaction);
      finalProfile = { ...existing, ...safePatch, uid };
    } else {
      finalProfile = {
        uid,
        fullName: verifiedMeta.fullName || '',
        displayName: verifiedMeta.fullName || '',
        email: verifiedMeta.email,
        emailVerified: verifiedMeta.emailVerified,
        phoneNumber: '',
        phone: '',
        phoneVerified: false,
        authProvider: verifiedMeta.authProvider,
        role: 'customer',
        accountStatus: verifiedMeta.accountStatus,
        walletBalancePaise: 0,
        savedAddresses: [],
        favorites: [],
        city: '',
        zone: '',
        orderCount: 0,
        createdAt: nowIso,
        ...safePatch
      };
      await fsBatchWrite(env, [
        makeUpdateWrite(env, `customerProfiles/${uid}`, finalProfile, { exists: false })
      ], transaction);
    }
    return json({ ok: true, profile: finalProfile }, 200, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Profile updated concurrently. Please retry.' }, 409, request, env);
    throw err;
  }
}

async function handleNotificationsRead(request, env) {
  const { uid, role } = await requireAuth(request, env, ['customer', 'restaurant', 'kitchen', 'rider', 'superadmin']);
  const b = await readJsonBody(request);
  const ids = Array.isArray(b.notifIds) ? b.notifIds.slice(0, 50) : (b.notifId ? [b.notifId] : []);
  if (!ids.length) return json({ error: 'notifId or notifIds required.' }, 400, request, env);
  const writes = [];
  for (const rawId of ids) {
    const id = assertValidDocId(rawId, 'notifId');
    const doc = await fsGet(env, `notifications/${id}`);
    if (doc && (doc.targetUid === uid || role === 'superadmin')) {
      writes.push(makePatchWrite(env, `notifications/${id}`, { read: true, readAt: new Date().toISOString() }));
    }
  }
  if (writes.length) await fsBatchWrite(env, writes);
  return json({ ok: true, updated: writes.length }, 200, request, env);
}

// ==================== PAYMENT GATEWAY (RAZORPAY + COD) ====================
async function handlePaymentConfig(request, env) {
  const enabled = isOnlinePaymentEnabled(env);
  return json({
    codEnabled: true,
    razorpayEnabled: enabled,
    onlinePaymentLabel: enabled ? 'Online Payment (Razorpay UPI / Cards)' : ONLINE_PAYMENT_DISABLED_LABEL,
    disabledMessage: ONLINE_PAYMENT_DISABLED_MESSAGE,
    razorpayKeyId: enabled ? env.RAZORPAY_KEY_ID : null,
    statusNote: enabled ? 'Online payment enabled' : ONLINE_PAYMENT_DISABLED_LABEL
  }, 200, request, env);
}

async function handleRazorpayCreateOrder(request, env) {
  const { uid, claims } = await requireAuth(request, env, ['customer']);
  assertVerifiedCustomerForCommerce(claims, 'customer');
  if (!isOnlinePaymentEnabled(env)) {
    return json({ error: ONLINE_PAYMENT_DISABLED_MESSAGE }, 503, request, env);
  }
  const b = await readJsonBody(request);
  const orderId = assertValidDocId(b.orderId, 'orderId');
  const cOrd = await fsGet(env, `customerOrders/${orderId}`);
  if (!cOrd) return json({ error: 'Order not found.' }, 404, request, env);
  if (cOrd.customerUid !== uid) return json({ error: 'Forbidden.' }, 403, request, env);
  if (cOrd.paymentMethod !== 'RAZORPAY' || cOrd.paymentStatus === 'PAID') {
    return json({ error: 'Order is not awaiting Razorpay payment.' }, 400, request, env);
  }

  const rzpOrder = await createRazorpayOrder(env, {
    amountPaise: cOrd.totalPaise,
    receipt: orderId,
    notes: { orderId, customerUid: uid }
  });

  const nowIso = new Date().toISOString();
  const paymentId = generateSecureId('pay');
  await fsBatchWrite(env, [
    makeUpdateWrite(env, `payments/${paymentId}`, {
      paymentId,
      orderId,
      customerUid: uid,
      gateway: 'RAZORPAY',
      razorpayOrderId: rzpOrder.id,
      amountPaise: cOrd.totalPaise,
      status: 'CREATED',
      createdAt: nowIso,
      updatedAt: nowIso
    }),
    makePatchWrite(env, `customerOrders/${orderId}`, { razorpayOrderId: rzpOrder.id, updatedAt: nowIso }),
    makePatchWrite(env, `adminOrders/${orderId}`, { razorpayOrderId: rzpOrder.id, updatedAt: nowIso })
  ]);
  return json({ ok: true, keyId: env.RAZORPAY_KEY_ID, razorpayOrderId: rzpOrder.id, amountPaise: cOrd.totalPaise, currency: 'INR' }, 200, request, env);
}

async function handleRazorpayVerify(request, env) {
  const { uid, claims } = await requireAuth(request, env, ['customer']);
  assertVerifiedCustomerForCommerce(claims, 'customer');
  if (!isOnlinePaymentEnabled(env)) {
    return json({ error: ONLINE_PAYMENT_DISABLED_MESSAGE }, 503, request, env);
  }
  const b = await readJsonBody(request);
  const orderId = assertValidDocId(b.orderId, 'orderId');
  const razorpayOrderId = String(b.razorpay_order_id || b.razorpayOrderId || '').trim();
  const razorpayPaymentId = String(b.razorpay_payment_id || b.razorpayPaymentId || '').trim();
  const razorpaySignature = String(b.razorpay_signature || b.razorpaySignature || '').trim();

  const [cOrd, aOrd] = await Promise.all([
    fsGet(env, `customerOrders/${orderId}`),
    fsGet(env, `adminOrders/${orderId}`)
  ]);
  if (!cOrd) return json({ error: 'Order not found.' }, 404, request, env);
  if (cOrd.customerUid !== uid) return json({ error: 'Forbidden.' }, 403, request, env);
  if (TERMINAL_ORDER_STATES.includes(cOrd.orderStatus)) {
    return json({ error: `Cannot verify payment for ${cOrd.orderStatus} order.` }, 409, request, env);
  }
  if (cOrd.razorpayOrderId !== razorpayOrderId) {
    return json({ error: 'Razorpay order ID mismatch.' }, 400, request, env);
  }

  const valid = await verifyRazorpayPaymentSignature({
    razorpayOrderId,
    razorpayPaymentId,
    razorpaySignature,
    secret: env.RAZORPAY_KEY_SECRET
  });
  const nowIso = new Date().toISOString();
  if (!valid) {
    await fsBatchWrite(env, [
      makePatchWrite(env, `customerOrders/${orderId}`, { paymentStatus: 'PAYMENT_FAILED', orderStatus: 'PAYMENT_FAILED', updatedAt: nowIso }),
      ...(aOrd ? [makePatchWrite(env, `adminOrders/${orderId}`, { paymentStatus: 'PAYMENT_FAILED', orderStatus: 'PAYMENT_FAILED', updatedAt: nowIso })] : [])
    ]);
    return json({ error: 'Invalid payment signature.' }, 400, request, env);
  }

  if (cOrd.paymentStatus === 'PAID') {
    return json({ ok: true, orderId, paymentStatus: 'PAID', idempotent: true }, 200, request, env);
  }

  const rest = cOrd.restaurantId ? await fsGet(env, `restaurants/${cOrd.restaurantId}`) : null;
  const payDocId = generateSecureId('payv');
  await fsBatchWrite(env, [
    makePatchWrite(env, `customerOrders/${orderId}`, { paymentStatus: 'PAID', razorpayPaymentId, orderStatus: 'PLACED', updatedAt: nowIso }),
    makePatchWrite(env, `restaurantOrders/${orderId}`, { orderStatus: 'PLACED', updatedAt: nowIso }),
    ...(aOrd ? [makePatchWrite(env, `adminOrders/${orderId}`, { paymentStatus: 'PAID', razorpayPaymentId, orderStatus: 'PLACED', updatedAt: nowIso })] : []),
    makeUpdateWrite(env, `payments/${payDocId}`, {
      paymentId: payDocId, orderId, customerUid: uid, gateway: 'RAZORPAY',
      razorpayOrderId, razorpayPaymentId, amountPaise: cOrd.totalPaise, status: 'PAID', createdAt: nowIso
    }),
    makeNotificationWrite(env, { targetUid: uid, targetRole: 'customer', title: 'Payment Verified', body: `Payment confirmed for Order #${orderId}.`, orderId, type: 'payment' }),
    ...(rest?.ownerUid ? [makeNotificationWrite(env, { targetUid: rest.ownerUid, targetRole: 'restaurant', title: 'New Incoming Order!', body: `Paid Order #${orderId} awaiting acceptance.`, orderId, type: 'order' })] : [])
  ].filter(Boolean));
  return json({ ok: true, orderId, paymentStatus: 'PAID' }, 200, request, env);
}

async function handleRazorpayWebhook(request, env) {
  if (!isOnlinePaymentEnabled(env)) {
    return json({ error: ONLINE_PAYMENT_DISABLED_MESSAGE }, 503, request, env);
  }
  const webhookSecret = String(env?.RAZORPAY_WEBHOOK_SECRET || '').trim();
  if (!webhookSecret) return json({ error: 'Razorpay webhook secret not configured.' }, 503, request, env);
  const rawBody = await request.text();
  const signature = request.headers.get('X-Razorpay-Signature') || '';
  const valid = await verifyRazorpayWebhookSignature({ rawBody, signature, webhookSecret });
  if (!valid) return json({ error: 'Invalid webhook signature.' }, 401, request, env);

  const event = JSON.parse(rawBody);
  const eventName = String(event.event || '');
  const payEntity = event?.payload?.payment?.entity || {};
  const orderId = payEntity?.notes?.orderId;
  if (orderId && /^[A-Za-z0-9_-]{2,96}$/.test(orderId)) {
    const nowIso = new Date().toISOString();
    const [cOrd, aOrd] = await Promise.all([
      fsGet(env, `customerOrders/${orderId}`),
      fsGet(env, `adminOrders/${orderId}`)
    ]);
    if (cOrd) {
      if (eventName === 'payment.captured' && cOrd.paymentStatus !== 'PAID') {
        await fsBatchWrite(env, [
          makePatchWrite(env, `customerOrders/${orderId}`, { paymentStatus: 'PAID', razorpayPaymentId: payEntity.id || null, updatedAt: nowIso }),
          ...(aOrd ? [makePatchWrite(env, `adminOrders/${orderId}`, { paymentStatus: 'PAID', razorpayPaymentId: payEntity.id || null, updatedAt: nowIso })] : [])
        ]);
      } else if (eventName === 'payment.failed' && cOrd.paymentStatus !== 'PAID') {
        await fsBatchWrite(env, [
          makePatchWrite(env, `customerOrders/${orderId}`, { paymentStatus: 'PAYMENT_FAILED', orderStatus: 'PAYMENT_FAILED', updatedAt: nowIso }),
          ...(aOrd ? [makePatchWrite(env, `adminOrders/${orderId}`, { paymentStatus: 'PAYMENT_FAILED', orderStatus: 'PAYMENT_FAILED', updatedAt: nowIso })] : [])
        ]);
      }
    }
  }
  return json({ ok: true, received: eventName }, 200, request, env);
}

// ==================== ADMIN MANAGEMENT, CONTENT, FINANCE & AUTOMATION ====================
async function handleAdminCreateRestaurant(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const name = String(b.name || '').trim();
  const address = String(b.address || '').trim();
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  const cuisines = Array.isArray(b.cuisines) ? b.cuisines.map((x) => String(x).trim()).filter(Boolean) : String(b.cuisines || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (name.length < 2 || address.length < 3 || !email.includes('@') || password.length < 8 || !cuisines.length) {
    return json({ error: 'Name, address, cuisines, valid email and 8+ char password are required.' }, 400, request, env);
  }
  const logoUrl = validateSafeImageUrl(b.logoUrl, 'Logo URL');
  const rawBanner = b.bannerUrl !== undefined ? b.bannerUrl : b.imageUrl;
  const bannerUrl = validateSafeImageUrl(rawBanner, 'Banner URL');
  const imageUrl = bannerUrl || validateSafeImageUrl(b.imageUrl, 'Image URL');

  const emailKey = await sha256Hex(email);
  const existing = await fsGet(env, `staff_credentials/${emailKey}`);
  if (existing) return json({ error: 'This email is already registered to another staff/restaurant account.' }, 409, request, env);

  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 20) || 'rest';
  const restaurantId = generateSecureId(`rest_${slug}`);
  const uid = `staff_${restaurantId}`;
  const passwordHash = await hashPassword(password);
  const nowIso = new Date().toISOString();

  const restDoc = {
    restaurantId, ownerUid: uid, name, phone: String(b.phone || '').trim(), imageUrl,
    logoUrl,
    bannerUrl,
    description: String(b.description || '').trim(), address, loginEmail: email,
    city: String(b.city || '').trim().slice(0, 60),
    zone: String(b.zone || '').trim().slice(0, 60),
    lat: (parseOptionalCoord(b.lat, -90, 90) !== null && parseOptionalCoord(b.lng, -180, 180) !== null) ? parseOptionalCoord(b.lat, -90, 90) : null,
    lng: (parseOptionalCoord(b.lat, -90, 90) !== null && parseOptionalCoord(b.lng, -180, 180) !== null) ? parseOptionalCoord(b.lng, -180, 180) : null,
    locationAccuracyMeters: Number.isFinite(Number(b.locationAccuracyMeters)) ? Math.max(0, Math.round(Number(b.locationAccuracyMeters))) : null,
    locationVerified: Boolean(parseOptionalCoord(b.lat, -90, 90) !== null && parseOptionalCoord(b.lng, -180, 180) !== null),
    deliveryRadiusKm: b.deliveryRadiusKm !== undefined && b.deliveryRadiusKm !== '' && b.deliveryRadiusKm !== null ? parseStrictFiniteNumber(b.deliveryRadiusKm, 'deliveryRadiusKm', { min: 0, max: 50, round: false }) : 0,
    cuisines, openingHours: String(b.openingHours || '10:00 AM - 11:00 PM'),
    isOpen: true, approvalStatus: 'approved', suspended: false, featured: Boolean(b.featured),
    markupEnabled: b.markupEnabled !== false,
    markupBps: b.markupBps !== undefined ? parseStrictFiniteNumber(b.markupBps, 'markupBps', { min: 0, max: 5000 }) : 1000,
    commissionBps: b.commissionBps !== undefined ? parseStrictFiniteNumber(b.commissionBps, 'commissionBps', { min: 0, max: 5000 }) : 1500,
    deliveryFeePaise: b.deliveryFeeInr !== undefined ? Math.round(parseStrictFiniteNumber(b.deliveryFeeInr, 'deliveryFeeInr', { min: 0, max: 10000, round: false }) * 100) : 2500,
    minimumOrderPaise: b.minimumOrderInr !== undefined ? Math.round(parseStrictFiniteNumber(b.minimumOrderInr, 'minimumOrderInr', { min: 0, max: 100000, round: false }) * 100) : 9900,
    defaultPrepMins: b.defaultPrepMins !== undefined ? parseStrictFiniteNumber(b.defaultPrepMins, 'defaultPrepMins', { min: 5, max: 120 }) : 20,
    ratingAvg: 4.5, ratingCount: 0, createdAt: nowIso, updatedAt: nowIso
  };

  await fsBatchWrite(env, [
    makeUpdateWrite(env, `staff_credentials/${emailKey}`, {
      uid, email, role: 'restaurant', restaurantId, passwordHash, sessionVersion: 1, disabled: false, createdAt: nowIso
    }, { exists: false }),
    makeUpdateWrite(env, `staff_sessions/${uid}`, { role: 'restaurant', restaurantId, sessionVersion: 1, disabled: false }),
    makeUpdateWrite(env, `restaurants/${restaurantId}`, restDoc),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'RESTAURANT_CREATED', targetId: restaurantId, details: name })
  ]);
  return json({ ok: true, restaurantId, restaurant: restDoc }, 201, request, env);
}

async function recalculateMenuItemsForRestaurants(env, restMap, platformSettings) {
  const [privItems, pubItems] = await Promise.all([
    fsList(env, 'restaurantMenuItems'),
    fsList(env, 'menuItems')
  ]);
  const pubById = new Map(pubItems.map((m) => [m.itemId || m._id, m]));
  const nowIso = new Date().toISOString();
  const writes = [];

  for (const priv of privItems) {
    const itemId = priv.itemId || priv._id;
    const rest = restMap.get(priv.restaurantId);
    if (!rest) continue;
    const existingPub = pubById.get(itemId);
    const basePricePaise = Math.max(0, Math.round(Number(priv.basePricePaise || 0)));
    if (basePricePaise <= 0) continue;

    const markupOpts = getMarkupOptionsFromSettings(rest, platformSettings, {
      noMarkup: Boolean(existingPub?.noMarkup),
      mrpPaise: existingPub?.mrpPaise || null
    });
    const priceInfo = computeSellingPriceDetails(basePricePaise, markupOpts);

    const rawVars = Array.isArray(priv.variants) ? priv.variants : [];
    const pubVars = rawVars.map((v) => {
      const vBase = resolveVariantBasePricePaise(basePricePaise, v);
      const vInfo = computeSellingPriceDetails(vBase, markupOpts);
      return {
        name: v.name,
        basePricePaise: vBase,
        pricePaise: vInfo.sellingPricePaise,
        actualMarkupPaise: vInfo.actualMarkupPaise,
        markupBps: vInfo.markupBps,
        priceMode: 'ABSOLUTE'
      };
    });

    if (existingPub) {
      writes.push(makePatchWrite(env, `menuItems/${itemId}`, {
        basePricePaise,
        pricePaise: priceInfo.sellingPricePaise,
        actualMarkupPaise: priceInfo.actualMarkupPaise,
        markupBps: priceInfo.markupBps,
        variants: pubVars,
        updatedAt: nowIso
      }));
    }
  }
  if (writes.length) await fsBatchWrite(env, writes);
  return writes.length;
}

async function handleAdminToggleRestaurant(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const restaurantId = assertValidDocId(b.restaurantId, 'restaurantId');
  const existing = await fsGet(env, `restaurants/${restaurantId}`);
  if (!existing) return json({ error: 'Restaurant not found.' }, 404, request, env);

  const patch = { updatedAt: new Date().toISOString() };
  if (typeof b.isOpen === 'boolean') patch.isOpen = b.isOpen;
  if (typeof b.markupEnabled === 'boolean') patch.markupEnabled = b.markupEnabled;
  if (typeof b.featured === 'boolean') patch.featured = b.featured;
  if (typeof b.suspended === 'boolean') patch.suspended = b.suspended;
  if (b.markupBps !== undefined) patch.markupBps = parseStrictFiniteNumber(b.markupBps, 'markupBps', { min: 0, max: 5000 });
  if (b.commissionBps !== undefined) patch.commissionBps = parseStrictFiniteNumber(b.commissionBps, 'commissionBps', { min: 0, max: 5000 });
  if (b.deliveryRadiusKm !== undefined) patch.deliveryRadiusKm = parseStrictFiniteNumber(b.deliveryRadiusKm, 'deliveryRadiusKm', { min: 0, max: 50, round: false });
  if (b.deliveryFeePaise !== undefined) patch.deliveryFeePaise = parseStrictFiniteNumber(b.deliveryFeePaise, 'deliveryFeePaise', { min: 0, max: 1000000 });
  if (b.minimumOrderPaise !== undefined) patch.minimumOrderPaise = parseStrictFiniteNumber(b.minimumOrderPaise, 'minimumOrderPaise', { min: 0, max: 10000000 });
  if (b.city !== undefined) patch.city = String(b.city).trim().slice(0, 60);
  if (b.zone !== undefined) patch.zone = String(b.zone).trim().slice(0, 60);
  if (b.lat !== undefined || b.lng !== undefined) {
    const newLat = parseOptionalCoord(b.lat, -90, 90);
    const newLng = parseOptionalCoord(b.lng, -180, 180);
    if ((newLat === null) !== (newLng === null)) {
      return json({ error: 'Both valid latitude and longitude are required to set shop location.' }, 400, request, env);
    }
    patch.lat = newLat;
    patch.lng = newLng;
    patch.locationVerified = Boolean(newLat !== null && newLng !== null);
    if (b.locationAccuracyMeters !== undefined) {
      patch.locationAccuracyMeters = newLat !== null && Number.isFinite(Number(b.locationAccuracyMeters))
        ? Math.max(0, Math.round(Number(b.locationAccuracyMeters)))
        : null;
    }
  }
  if (b.logoUrl !== undefined) patch.logoUrl = validateSafeImageUrl(b.logoUrl, 'Logo URL');
  if (b.bannerUrl !== undefined) {
    const cleanBanner = validateSafeImageUrl(b.bannerUrl, 'Banner URL');
    patch.bannerUrl = cleanBanner;
    patch.imageUrl = cleanBanner;
  } else if (b.imageUrl !== undefined) {
    const cleanImg = validateSafeImageUrl(b.imageUrl, 'Image URL');
    patch.imageUrl = cleanImg;
    patch.bannerUrl = cleanImg;
  }
  if (b.approvalStatus && ['approved', 'pending', 'suspended'].includes(String(b.approvalStatus))) {
    patch.approvalStatus = String(b.approvalStatus);
    if (patch.approvalStatus === 'suspended') patch.suspended = true;
    if (patch.approvalStatus === 'approved' && b.suspended === undefined) patch.suspended = false;
  }

  const writes = [
    makePatchWrite(env, `restaurants/${restaurantId}`, patch),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'RESTAURANT_UPDATED', targetId: restaurantId, details: JSON.stringify(patch).slice(0, 280) })
  ];

  // BUG 3 & ISSUE 5 FIX: Suspend or reactivate owner AND all restaurantStaff (kitchen + manager).
  // Any staff disabled earlier by Owner OR by Admin stays disabled after restaurant reactivation!
  if (typeof patch.suspended === 'boolean') {
    const isSuspending = patch.suspended === true;
    const cleanOwnerEmail = String(existing.loginEmail || '').trim().toLowerCase();
    const ownerUid = existing.ownerUid || `staff_${restaurantId}`;

    const [ownerCred, restStaffDocs] = await Promise.all([
      cleanOwnerEmail ? sha256Hex(cleanOwnerEmail).then((k) => fsGet(env, `staff_credentials/${k}`).then((c) => ({ emailKey: k, cred: c }))) : Promise.resolve({ emailKey: null, cred: null }),
      fsRunQuery(env, {
        from: [{ collectionId: 'restaurantStaff' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'restaurantId' },
            op: 'EQUAL',
            value: { stringValue: restaurantId }
          }
        },
        limit: 200
      })
    ]);

    if (ownerCred.cred && ownerCred.emailKey) {
      const nextVer = Number(ownerCred.cred.sessionVersion || 1) + 1;
      const ownerManuallyDisabled = Boolean(
        ownerCred.cred.disabledByAdmin === true ||
        ownerCred.cred.manuallyDisabled === true ||
        (isSuspending && ownerCred.cred.disabled === true && ownerCred.cred.suspendedByRestaurant !== true)
      );
      const effectiveOwnerDisabled = isSuspending ? true : ownerManuallyDisabled;
      writes.push(makePatchWrite(env, `staff_credentials/${ownerCred.emailKey}`, {
        disabled: effectiveOwnerDisabled,
        manuallyDisabled: ownerManuallyDisabled,
        suspendedByRestaurant: isSuspending && !ownerManuallyDisabled,
        sessionVersion: nextVer,
        updatedAt: patch.updatedAt
      }));
      writes.push(makeUpdateWrite(env, `staff_sessions/${ownerCred.cred.uid || ownerUid}`, {
        role: ownerCred.cred.role || 'restaurant',
        restaurantId: ownerCred.cred.restaurantId || restaurantId,
        riderId: null,
        sessionVersion: nextVer,
        disabled: effectiveOwnerDisabled
      }));
    } else if (ownerUid) {
      writes.push(makePatchWrite(env, `staff_sessions/${ownerUid}`, { disabled: isSuspending }));
    }

    const staffCredPairs = await Promise.all(
      restStaffDocs.map(async (st) => {
        const stEmail = String(st.email || '').trim().toLowerCase();
        const emailKey = stEmail ? await sha256Hex(stEmail) : null;
        const cred = emailKey ? await fsGet(env, `staff_credentials/${emailKey}`) : null;
        return { st, emailKey, cred };
      })
    );

    for (const { st, emailKey, cred } of staffCredPairs) {
      const staffUid = st.staffUid || st._id;
      if (!staffUid || staffUid === ownerUid) continue;
      // Preserve BOTH owner-disabled AND admin-disabled states across restaurant suspend -> reactivate
      const staffManuallyDisabled = Boolean(
        st.disabled === true ||
        st.disabledByAdmin === true ||
        cred?.disabledByAdmin === true ||
        cred?.manuallyDisabled === true ||
        (isSuspending && cred?.disabled === true && cred?.suspendedByRestaurant !== true)
      );
      const effectiveDisabled = isSuspending ? true : staffManuallyDisabled;
      const nextVer = Number(cred?.sessionVersion || 1) + 1;
      if (cred && emailKey) {
        writes.push(makePatchWrite(env, `staff_credentials/${emailKey}`, {
          disabled: effectiveDisabled,
          manuallyDisabled: staffManuallyDisabled,
          suspendedByRestaurant: isSuspending && !staffManuallyDisabled,
          sessionVersion: nextVer,
          updatedAt: patch.updatedAt
        }));
      }
      writes.push(makeUpdateWrite(env, `staff_sessions/${staffUid}`, {
        role: st.role || cred?.role || 'kitchen',
        restaurantId,
        riderId: null,
        sessionVersion: nextVer,
        disabled: effectiveDisabled
      }));
    }
  }

  await fsBatchWrite(env, writes);

  let repricedItems = 0;
  if (patch.markupEnabled !== undefined || patch.markupBps !== undefined) {
    const platformSettings = await fsGet(env, 'platformSettings/public');
    const updatedRest = { ...existing, ...patch, restaurantId };
    repricedItems = await recalculateMenuItemsForRestaurants(env, new Map([[restaurantId, updatedRest]]), platformSettings);
  }
  return json({ ok: true, restaurantId, patch, repricedItems }, 200, request, env);
}

async function handleRestaurantProfileUpdate(request, env) {
  const { uid, role, claims } = await requireAuth(request, env, ['restaurant', 'superadmin']);
  const b = await readJsonBody(request);
  const restaurantId = role === 'restaurant' ? claims.restaurantId : String(b.restaurantId || '');
  assertValidDocId(restaurantId, 'restaurantId');
  const existing = await fsGet(env, `restaurants/${restaurantId}`);
  if (!existing) return json({ error: 'Restaurant not found.' }, 404, request, env);

  const checkUrl = (u, label = 'Image URL') => validateSafeImageUrl(u, label);

  const patch = { updatedAt: new Date().toISOString() };
  if (b.description !== undefined) patch.description = String(b.description).trim().slice(0, 400);
  if (b.phone !== undefined) patch.phone = String(b.phone).trim().slice(0, 30);
  if (b.openingHours !== undefined) patch.openingHours = String(b.openingHours).trim().slice(0, 120);
  if (b.schedule !== undefined && typeof b.schedule === 'object') patch.schedule = b.schedule;
  if (b.logoUrl !== undefined) patch.logoUrl = checkUrl(b.logoUrl, 'Logo URL');
  if (b.bannerUrl !== undefined) { const u = checkUrl(b.bannerUrl, 'Banner URL'); patch.bannerUrl = u; patch.imageUrl = u; }
  if (b.imageUrl !== undefined) patch.imageUrl = checkUrl(b.imageUrl);
  if (typeof b.isOpen === 'boolean') {
    if (b.isOpen === true && role !== 'superadmin' && existing.approvalStatus !== 'approved') {
      return json({ error: 'Your restaurant is pending Admin KYC verification and cannot go live yet.' }, 403, request, env);
    }
    patch.isOpen = b.isOpen;
  }
  if (b.defaultPrepMins !== undefined) patch.defaultPrepMins = parseStrictFiniteNumber(b.defaultPrepMins, 'defaultPrepMins', { min: 5, max: 120 });
  if (b.deliveryRadiusKm !== undefined) patch.deliveryRadiusKm = parseStrictFiniteNumber(b.deliveryRadiusKm, 'deliveryRadiusKm', { min: 0, max: 50, round: false });
  if (b.minimumOrderPaise !== undefined) patch.minimumOrderPaise = parseStrictFiniteNumber(b.minimumOrderPaise, 'minimumOrderPaise', { min: 0, max: 10000000 });
  if (Array.isArray(b.cuisines)) patch.cuisines = b.cuisines.map((x) => String(x).trim()).filter(Boolean).slice(0, 15);
  if (b.lat !== undefined || b.lng !== undefined) {
    const newLat = parseOptionalCoord(b.lat, -90, 90);
    const newLng = parseOptionalCoord(b.lng, -180, 180);
    if ((newLat === null) !== (newLng === null)) {
      return json({ error: 'Both valid latitude and longitude are required to set shop location.' }, 400, request, env);
    }
    patch.lat = newLat;
    patch.lng = newLng;
    patch.locationVerified = Boolean(newLat !== null && newLng !== null);
    if (b.locationAccuracyMeters !== undefined) {
      patch.locationAccuracyMeters = newLat !== null && Number.isFinite(Number(b.locationAccuracyMeters))
        ? Math.max(0, Math.round(Number(b.locationAccuracyMeters)))
        : null;
    }
  }

  await fsBatchWrite(env, [
    makePatchWrite(env, `restaurants/${restaurantId}`, patch),
    makeAuditWrite(env, { actorUid: uid, actorRole: role, action: 'RESTAURANT_PROFILE_SAVED', targetId: restaurantId, details: 'Owner/Admin profile update' })
  ]);
  return json({ ok: true, restaurantId, patch }, 200, request, env);
}

async function handleRestaurantStaffCreate(request, env) {
  const { uid: actorUid, role, claims } = await requireAuth(request, env, ['restaurant', 'superadmin']);
  const b = await readJsonBody(request);
  const restaurantId = role === 'restaurant' ? claims.restaurantId : String(b.restaurantId || '');
  assertValidDocId(restaurantId, 'restaurantId');

  const rest = await fsGet(env, `restaurants/${restaurantId}`);
  if (!rest) return json({ error: 'Restaurant not found.' }, 404, request, env);
  if (rest.suspended === true || rest.approvalStatus === 'suspended') {
    return json({ error: 'Cannot create staff for a suspended restaurant.' }, 403, request, env);
  }

  const name = String(b.name || '').trim();
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  const staffRole = String(b.staffRole || 'kitchen') === 'restaurant' ? 'restaurant' : 'kitchen';
  if (!name || !email.includes('@') || password.length < 8) {
    return json({ error: 'Name, valid email, and 8+ char password are required.' }, 400, request, env);
  }
  const emailKey = await sha256Hex(email);
  if (await fsGet(env, `staff_credentials/${emailKey}`)) {
    return json({ error: 'Email already registered.' }, 409, request, env);
  }
  const staffUid = generateSecureId('rstaff');
  const passwordHash = await hashPassword(password);
  const nowIso = new Date().toISOString();

  await fsBatchWrite(env, [
    makeUpdateWrite(env, `staff_credentials/${emailKey}`, {
      uid: staffUid, email, role: staffRole, restaurantId, passwordHash, sessionVersion: 1, disabled: false, createdAt: nowIso
    }, { exists: false }),
    makeUpdateWrite(env, `staff_sessions/${staffUid}`, { role: staffRole, restaurantId, sessionVersion: 1, disabled: false }),
    makeUpdateWrite(env, `restaurantStaff/${staffUid}`, {
      staffUid, restaurantId, name, email, role: staffRole, disabled: false, createdAt: nowIso
    }),
    makeAuditWrite(env, { actorUid, actorRole: role, action: 'RESTAURANT_STAFF_CREATED', targetId: staffUid, details: `${restaurantId} (${staffRole})` })
  ]);
  return json({ ok: true, staffUid, role: staffRole }, 201, request, env);
}

async function handleRestaurantStaffToggle(request, env) {
  const { uid: actorUid, role, claims } = await requireAuth(request, env, ['restaurant', 'superadmin']);
  const b = await readJsonBody(request);
  const staffUid = assertValidDocId(b.staffUid, 'staffUid');
  const staffDoc = await fsGet(env, `restaurantStaff/${staffUid}`);
  if (!staffDoc) return json({ error: 'Staff member not found.' }, 404, request, env);
  if (role === 'restaurant' && staffDoc.restaurantId !== claims.restaurantId) {
    return json({ error: 'Forbidden.' }, 403, request, env);
  }
  const disabled = typeof b.disabled === 'boolean' ? b.disabled : !staffDoc.disabled;
  if (!disabled && staffDoc.restaurantId) {
    const rest = await fsGet(env, `restaurants/${staffDoc.restaurantId}`);
    if (rest && (rest.suspended === true || rest.approvalStatus === 'suspended')) {
      return json({ error: 'Cannot activate staff while restaurant is suspended.' }, 403, request, env);
    }
  }
  // Restaurant owner cannot override an admin-imposed staff disable
  if (!disabled && role === 'restaurant' && staffDoc.disabledByAdmin === true) {
    return json({ error: 'This staff account was disabled by Super Admin. Contact Admin to re-enable.' }, 403, request, env);
  }
  const emailKey = await sha256Hex(String(staffDoc.email || '').toLowerCase());
  const cred = await fsGet(env, `staff_credentials/${emailKey}`);
  const nextVersion = Number(cred?.sessionVersion || 1) + 1;
  const nowIso = new Date().toISOString();
  const staffPatch = { disabled, updatedAt: nowIso };
  if (role === 'superadmin') staffPatch.disabledByAdmin = disabled;
  const writes = [
    makePatchWrite(env, `restaurantStaff/${staffUid}`, staffPatch),
    makeUpdateWrite(env, `staff_sessions/${staffUid}`, {
      role: staffDoc.role, restaurantId: staffDoc.restaurantId, sessionVersion: nextVersion, disabled
    }),
    makeAuditWrite(env, { actorUid, actorRole: role, action: 'RESTAURANT_STAFF_TOGGLED', targetId: staffUid, details: `disabled=${disabled}` })
  ];
  if (cred) {
    const credPatch = { disabled, manuallyDisabled: disabled, sessionVersion: nextVersion, updatedAt: nowIso };
    if (role === 'superadmin') credPatch.disabledByAdmin = disabled;
    if (!disabled) credPatch.suspendedByRestaurant = false;
    writes.push(makePatchWrite(env, `staff_credentials/${emailKey}`, credPatch));
  }
  await fsBatchWrite(env, writes);
  return json({ ok: true, staffUid, disabled }, 200, request, env);
}

async function handleAdminResetStaffPassword(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const { email, newPassword, disabled } = await readJsonBody(request);
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return json({ error: 'Staff email is required.' }, 400, request, env);

  const emailKey = await sha256Hex(cleanEmail);
  const cred = await fsGet(env, `staff_credentials/${emailKey}`);
  if (!cred) return json({ error: 'Staff account not found.' }, 404, request, env);

  if (disabled === false && cred.restaurantId) {
    const rest = await fsGet(env, `restaurants/${cred.restaurantId}`);
    if (rest && (rest.suspended === true || rest.approvalStatus === 'suspended')) {
      return json({ error: 'Cannot activate staff while restaurant is suspended.' }, 403, request, env);
    }
  }

  const nowIso = new Date().toISOString();
  const nextVersion = Number(cred.sessionVersion || 1) + 1;
  const updated = { ...cred, sessionVersion: nextVersion, updatedAt: nowIso };
  if (newPassword) {
    if (String(newPassword).length < 8) return json({ error: 'New password must be at least 8 characters.' }, 400, request, env);
    updated.passwordHash = await hashPassword(String(newPassword));
  }
  if (typeof disabled === 'boolean') {
    updated.disabled = disabled;
    updated.disabledByAdmin = disabled;
    updated.manuallyDisabled = disabled;
    if (!disabled) updated.suspendedByRestaurant = false;
  }

  const writes = [
    makeUpdateWrite(env, `staff_credentials/${emailKey}`, updated),
    makeUpdateWrite(env, `staff_sessions/${cred.uid}`, {
      role: cred.role, restaurantId: cred.restaurantId || null, riderId: cred.riderId || null,
      sessionVersion: nextVersion, disabled: Boolean(updated.disabled)
    }),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'STAFF_CREDENTIALS_UPDATED', targetId: cred.uid, details: `v${nextVersion} disabled=${Boolean(updated.disabled)}` })
  ];

  // Issue 5 FIX: Sync admin disable/enable state into restaurantStaff/{uid} too so restaurant reactivation never re-enables admin-disabled staff
  if (typeof disabled === 'boolean' && cred.uid) {
    const staffDoc = await fsGet(env, `restaurantStaff/${cred.uid}`);
    if (staffDoc) {
      writes.push(makePatchWrite(env, `restaurantStaff/${cred.uid}`, {
        disabled,
        disabledByAdmin: disabled,
        updatedAt: nowIso
      }));
    }
  }

  await fsBatchWrite(env, writes);
  return json({ ok: true, sessionVersion: nextVersion, disabled: Boolean(updated.disabled) }, 200, request, env);
}

async function handleAdminCreateRider(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const name = String(b.name || '').trim();
  const phone = String(b.phone || '').trim();
  const vehicle = String(b.vehicle || '').trim();
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  if (!name || !email.includes('@') || password.length < 8) {
    return json({ error: 'Rider name, valid email and 8+ char password required.' }, 400, request, env);
  }
  const emailKey = await sha256Hex(email);
  if (await fsGet(env, `staff_credentials/${emailKey}`)) return json({ error: 'Email already in use.' }, 409, request, env);

  const riderId = generateSecureId('rider');
  const uid = `staff_${riderId}`;
  const passwordHash = await hashPassword(password);
  const nowIso = new Date().toISOString();

  await fsBatchWrite(env, [
    makeUpdateWrite(env, `staff_credentials/${emailKey}`, {
      uid, email, role: 'rider', riderId, passwordHash, sessionVersion: 1, disabled: false, createdAt: nowIso
    }, { exists: false }),
    makeUpdateWrite(env, `staff_sessions/${uid}`, { role: 'rider', riderId, sessionVersion: 1, disabled: false }),
    makeUpdateWrite(env, `riderProfiles/${uid}`, {
      riderUid: uid, riderId, name, phone, vehicle, email,
      city: String(b.city || '').trim().slice(0, 60),
      zone: String(b.zone || '').trim().slice(0, 60),
      approvalStatus: 'approved', suspended: false, availability: true,
      completedDeliveries: 0, rejectedCount: 0, totalEarningsPaise: 0, incentiveEarnedPaise: 0, codHoldingPaise: 0,
      createdAt: nowIso, updatedAt: nowIso
    }),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'RIDER_CREATED', targetId: uid, details: name })
  ]);
  return json({ ok: true, riderId, uid }, 201, request, env);
}

async function handleAdminUpdateRider(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const riderUid = assertValidDocId(b.riderUid, 'riderUid');
  const existing = await fsGet(env, `riderProfiles/${riderUid}`);
  if (!existing) return json({ error: 'Rider not found.' }, 404, request, env);

  const patch = { updatedAt: new Date().toISOString() };
  if (b.approvalStatus && ['approved', 'pending', 'suspended'].includes(String(b.approvalStatus))) {
    patch.approvalStatus = String(b.approvalStatus);
    if (patch.approvalStatus === 'suspended') { patch.suspended = true; patch.availability = false; }
    if (patch.approvalStatus === 'approved' && b.suspended === undefined) patch.suspended = false;
  }
  if (typeof b.suspended === 'boolean') {
    patch.suspended = b.suspended;
    if (b.suspended) patch.availability = false;
  }
  if (typeof b.availability === 'boolean' && !patch.suspended) patch.availability = b.availability;

  const writes = [
    makePatchWrite(env, `riderProfiles/${riderUid}`, patch),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'RIDER_UPDATED', targetId: riderUid, details: JSON.stringify(patch) })
  ];
  if (typeof patch.suspended === 'boolean') {
    const cleanEmail = String(existing.email || '').trim().toLowerCase();
    let updatedViaCred = false;
    if (cleanEmail) {
      const emailKey = await sha256Hex(cleanEmail);
      const cred = await fsGet(env, `staff_credentials/${emailKey}`);
      if (cred) {
        const nextVer = Number(cred.sessionVersion || 1) + 1;
        writes.push(makePatchWrite(env, `staff_credentials/${emailKey}`, { disabled: patch.suspended, sessionVersion: nextVer, updatedAt: patch.updatedAt }));
        writes.push(makeUpdateWrite(env, `staff_sessions/${riderUid}`, {
          role: 'rider',
          restaurantId: null,
          riderId: cred.riderId || existing.riderId || null,
          sessionVersion: nextVer,
          disabled: patch.suspended
        }));
        updatedViaCred = true;
      }
    }
    if (!updatedViaCred) {
      writes.push(makePatchWrite(env, `staff_sessions/${riderUid}`, { disabled: patch.suspended }));
    }
  }
  await fsBatchWrite(env, writes);
  return json({ ok: true, riderUid, patch }, 200, request, env);
}

async function handleAdminAssignRider(request, env, ctx = null) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const orderId = assertValidDocId(b.orderId, 'orderId');
  const riderUid = assertValidDocId(b.riderUid, 'riderUid');

  const transaction = await fsBeginTransaction(env);
  try {
    const [jobDoc, riderDoc, cDoc, rDoc, aOrd] = await Promise.all([
      fsGetRaw(env, `riderJobs/${orderId}`, transaction),
      fsGetRaw(env, `riderProfiles/${riderUid}`, transaction),
      fsGetRaw(env, `customerOrders/${orderId}`, transaction),
      fsGetRaw(env, `restaurantOrders/${orderId}`, transaction),
      fsGet(env, `adminOrders/${orderId}`, transaction)
    ]);
    const rider = docToObj(riderDoc);
    if (!riderDoc || !rider || rider.approvalStatus !== 'approved' || rider.suspended) {
      await fsRollback(env, transaction);
      return json({ error: 'Selected rider is not approved or is suspended.' }, 400, request, env);
    }
    const job = docToObj(jobDoc);
    const cOrd = docToObj(cDoc);
    const rOrd = docToObj(rDoc);
    if (!rOrd && !job) {
      await fsRollback(env, transaction);
      return json({ error: 'Order not found.' }, 404, request, env);
    }
    const status = job?.orderStatus || rOrd?.orderStatus || cOrd?.orderStatus;
    if (!['READY_FOR_PICKUP', 'RIDER_ASSIGNED'].includes(status)) {
      await fsRollback(env, transaction);
      return json({ error: `Cannot assign rider when order is ${status}.` }, 400, request, env);
    }
    if (cOrd && TERMINAL_ORDER_STATES.includes(cOrd.orderStatus)) {
      await fsRollback(env, transaction);
      return json({ error: `Cannot assign rider to ${cOrd.orderStatus} order.` }, 409, request, env);
    }

    const prevRiderUid = job?.assignedRiderUid || cOrd?.assignedRiderUid || null;
    const [rest, prevRiderDoc] = await Promise.all([
      (rOrd?.restaurantId || cOrd?.restaurantId)
        ? fsGet(env, `restaurants/${rOrd?.restaurantId || cOrd?.restaurantId}`, transaction)
        : Promise.resolve(null),
      (prevRiderUid && prevRiderUid !== riderUid)
        ? fsGetRaw(env, `riderProfiles/${prevRiderUid}`, transaction)
        : Promise.resolve(null)
    ]);
    const prevRider = docToObj(prevRiderDoc);

    const nowIso = new Date().toISOString();
    const riderName = String(rider.name || 'Rider');
    const riderPhone = sanitizePhoneForCall(rider.phone || '');
    const nextJob = job
      ? { ...job, assignedRiderUid: riderUid, assignedRiderName: riderName, assignedRiderPhone: riderPhone, orderStatus: 'RIDER_ASSIGNED', updatedAt: nowIso }
      : buildRiderJobDoc(orderId, { rOrd, cOrd, aOrd, rest, nowIso, assignedRiderUid: riderUid, assignedRiderName: riderName, assignedRiderPhone: riderPhone });

    const jobCond = jobDoc ? { updateTime: jobDoc.updateTime } : { exists: false };
    const writes = [
      makeUpdateWrite(env, `riderJobs/${orderId}`, nextJob, jobCond),
      makePatchWrite(env, `riderProfiles/${riderUid}`, { activeOrderId: orderId, updatedAt: nowIso }, { updateTime: riderDoc.updateTime }),
      ...(prevRiderDoc && prevRider?.activeOrderId === orderId
        ? [makePatchWrite(env, `riderProfiles/${prevRiderUid}`, { activeOrderId: null, updatedAt: nowIso }, { updateTime: prevRiderDoc.updateTime })]
        : []),
      ...(cDoc ? [makePatchWrite(env, `customerOrders/${orderId}`, { orderStatus: 'RIDER_ASSIGNED', assignedRiderUid: riderUid, assignedRiderName: riderName, assignedRiderPhone: riderPhone, updatedAt: nowIso }, { updateTime: cDoc.updateTime })] : []),
      ...(rDoc ? [makePatchWrite(env, `restaurantOrders/${orderId}`, { orderStatus: 'RIDER_ASSIGNED', assignedRiderName: riderName, assignedRiderPhone: riderPhone, updatedAt: nowIso }, { updateTime: rDoc.updateTime })] : []),
      ...(aOrd ? [makePatchWrite(env, `adminOrders/${orderId}`, { orderStatus: 'RIDER_ASSIGNED', assignedRiderUid: riderUid, updatedAt: nowIso })] : []),
      makeNotificationWrite(env, { targetUid: riderUid, targetRole: 'rider', title: 'New Delivery Assigned', body: `Admin assigned Order #${orderId} to you.`, orderId, type: 'assignment' }),
      ...(cOrd?.customerUid ? [makeNotificationWrite(env, { targetUid: cOrd.customerUid, targetRole: 'customer', title: 'Rider Assigned', body: `${riderName} is on the way to pick up Order #${orderId}.`, orderId, type: 'order' })] : []),
      makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'RIDER_MANUALLY_ASSIGNED', targetId: orderId, details: riderUid })
    ].filter(Boolean);

    await fsBatchWrite(env, writes, transaction);
    const aarPushes = [
      dispatchFcmPushToUids(env, [riderUid], {
        title: 'New Delivery Assigned!',
        body: `Admin assigned Order #${orderId} to you.`,
        url: '/rider.html',
        tag: `rider-job-${orderId}`,
        data: { type: 'assignment', orderId }
      }),
      ...(cOrd?.customerUid ? [dispatchFcmPushToUids(env, [cOrd.customerUid], {
        title: 'Rider Assigned!',
        body: `${riderName} is on the way to pick up Order #${orderId}.`,
        url: '/index.html',
        tag: `order-${orderId}`,
        data: { type: 'order', orderId, status: 'RIDER_ASSIGNED' }
      })] : [])
    ];
    const awaitedAar = schedulePush(ctx, Promise.all(aarPushes));
    if (awaitedAar) await awaitedAar;
    return json({ ok: true, orderId, assignedRiderUid: riderUid }, 200, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Order state changed concurrently. Please refresh.' }, 409, request, env);
    throw err;
  }
}

async function handleAdminCodReconcile(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const riderUid = assertValidDocId(b.riderUid, 'riderUid');
  const settledPaise = Math.round(Number(b.amountPaise));
  if (!Number.isFinite(settledPaise) || settledPaise <= 0) return json({ error: 'Settlement amount must be a valid number greater than 0.' }, 400, request, env);

  const transaction = await fsBeginTransaction(env);
  try {
    const riderDoc = await fsGetRaw(env, `riderProfiles/${riderUid}`, transaction);
    if (!riderDoc) {
      await fsRollback(env, transaction);
      return json({ error: 'Rider not found.' }, 404, request, env);
    }
    const rider = docToObj(riderDoc);
    const currentHolding = Math.max(0, Math.round(Number(rider.codHoldingPaise || 0)));
    if (settledPaise > currentHolding) {
      await fsRollback(env, transaction);
      return json({ error: `Cannot settle more than rider COD holding (₹${(currentHolding / 100).toFixed(2)}).` }, 400, request, env);
    }
    const nextHolding = currentHolding - settledPaise;
    const entryId = generateSecureId('cod');
    const nowIso = new Date().toISOString();

    await fsBatchWrite(env, [
      makePatchWrite(env, `riderProfiles/${riderUid}`, { codHoldingPaise: nextHolding, updatedAt: nowIso }, { updateTime: riderDoc.updateTime }),
      makeUpdateWrite(env, `codLedger/${entryId}`, {
        entryId, riderUid, type: 'SETTLEMENT_DEPOSIT', amountPaise: -settledPaise,
        balanceAfterPaise: nextHolding, note: String(b.note || 'COD cash deposited to Swadzy').slice(0, 200),
        recordedBy: adminUid, createdAt: nowIso
      }),
      makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'COD_RECONCILED', targetId: riderUid, details: `settled=${settledPaise}` })
    ], transaction);
    return json({ ok: true, riderUid, codHoldingPaise: nextHolding }, 200, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Rider COD balance changed concurrently. Please retry.' }, 409, request, env);
    throw err;
  }
}

async function handleAdminRiderIncentive(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const riderUid = assertValidDocId(b.riderUid, 'riderUid');
  const amountPaise = Math.round(Number(b.amountPaise));
  if (!Number.isFinite(amountPaise) || amountPaise <= 0) return json({ error: 'Incentive amount must be a valid positive number.' }, 400, request, env);

  const transaction = await fsBeginTransaction(env);
  try {
    const riderDoc = await fsGetRaw(env, `riderProfiles/${riderUid}`, transaction);
    if (!riderDoc) {
      await fsRollback(env, transaction);
      return json({ error: 'Rider not found.' }, 404, request, env);
    }
    const rider = docToObj(riderDoc);
    const nextIncentive = Math.max(0, Math.round(Number(rider.incentiveEarnedPaise || 0))) + amountPaise;
    const nextTotal = Math.max(0, Math.round(Number(rider.totalEarningsPaise || 0))) + amountPaise;
    const nowIso = new Date().toISOString();

    await fsBatchWrite(env, [
      makePatchWrite(env, `riderProfiles/${riderUid}`, { incentiveEarnedPaise: nextIncentive, totalEarningsPaise: nextTotal, updatedAt: nowIso }, { updateTime: riderDoc.updateTime }),
      makeNotificationWrite(env, { targetUid: riderUid, targetRole: 'rider', title: 'Incentive Credited!', body: `₹${(amountPaise / 100).toFixed(0)} bonus credited: ${String(b.reason || 'Performance bonus')}`, type: 'incentive' }),
      makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'RIDER_INCENTIVE_CREDITED', targetId: riderUid, details: `${amountPaise} paise` })
    ].filter(Boolean), transaction);
    return json({ ok: true, riderUid, incentiveEarnedPaise: nextIncentive, totalEarningsPaise: nextTotal }, 200, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Rider profile updated concurrently. Please retry.' }, 409, request, env);
    throw err;
  }
}

async function handleAdminWalletCredit(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const customerUid = assertValidDocId(b.customerUid, 'customerUid');
  const deltaPaise = Math.round(Number(b.amountPaise));
  if (!Number.isFinite(deltaPaise) || deltaPaise === 0) return json({ error: 'Valid non-zero amountPaise required.' }, 400, request, env);

  const transaction = await fsBeginTransaction(env);
  try {
    const profileDoc = await fsGetRaw(env, `customerProfiles/${customerUid}`, transaction);
    const profile = profileDoc ? docToObj(profileDoc) : { uid: customerUid, walletBalancePaise: 0, savedAddresses: [], favorites: [] };
    const currentBal = Math.max(0, Math.round(Number(profile.walletBalancePaise || 0)));
    const nextBal = currentBal + deltaPaise;
    if (nextBal < 0) {
      await fsRollback(env, transaction);
      return json({ error: 'Wallet balance cannot go below ₹0.' }, 400, request, env);
    }

    const entryId = generateSecureId('wlt');
    const nowIso = new Date().toISOString();
    const reason = String(b.reason || (deltaPaise > 0 ? 'Admin wallet credit' : 'Admin wallet adjustment')).slice(0, 200);
    const cond = profileDoc ? { updateTime: profileDoc.updateTime } : { exists: false };

    await fsBatchWrite(env, [
      makeUpdateWrite(env, `customerProfiles/${customerUid}`, { ...profile, walletBalancePaise: nextBal, updatedAt: nowIso }, cond),
      makeUpdateWrite(env, `walletLedger/${entryId}`, {
        entryId, customerUid, type: deltaPaise > 0 ? 'CREDIT' : 'DEBIT',
        amountPaise: deltaPaise, balanceAfterPaise: nextBal, reason, orderId: b.orderId || null, createdAt: nowIso
      }),
      makeNotificationWrite(env, { targetUid: customerUid, targetRole: 'customer', title: 'Swadzy Wallet Updated', body: `${deltaPaise > 0 ? 'Credited' : 'Debited'} ₹${(Math.abs(deltaPaise) / 100).toFixed(2)}: ${reason}`, type: 'wallet' }),
      makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'WALLET_ADJUSTED', targetId: customerUid, details: `${deltaPaise} paise (${reason})` })
    ].filter(Boolean), transaction);
    return json({ ok: true, customerUid, walletBalancePaise: nextBal }, 200, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Customer wallet changed concurrently. Please retry.' }, 409, request, env);
    throw err;
  }
}

async function handleAdminCreateRefund(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const orderId = assertValidDocId(b.orderId, 'orderId');
  const mode = String(b.mode || 'WALLET').toUpperCase();
  if (!['WALLET', 'RAZORPAY'].includes(mode)) {
    return json({ error: 'Refund mode must be WALLET or RAZORPAY.' }, 400, request, env);
  }
  const reason = String(b.reason || 'Order refund').slice(0, 250);

  const transaction = await fsBeginTransaction(env);
  try {
    const [cDoc, aOrd] = await Promise.all([
      fsGetRaw(env, `customerOrders/${orderId}`, transaction),
      fsGet(env, `adminOrders/${orderId}`, transaction)
    ]);
    if (!cDoc) {
      await fsRollback(env, transaction);
      return json({ error: 'Order not found.' }, 404, request, env);
    }
    const cOrd = docToObj(cDoc);

    // QA-CRIT-01 FIX: Prevent double refunds
    if (cOrd.paymentStatus === 'REFUNDED' || cOrd.refundId) {
      await fsRollback(env, transaction);
      return json({ error: 'Order has already been refunded.' }, 409, request, env);
    }
    // BUG-02 FIX: Never issue a refund while an order is still active/in-progress (prevents refund + free food)
    if (!TERMINAL_ORDER_STATES.includes(String(cOrd.orderStatus || ''))) {
      await fsRollback(env, transaction);
      return json({ error: `Cannot refund an active (${cOrd.orderStatus}) order. Cancel it first or wait until delivery.` }, 400, request, env);
    }

    // QA-CRIT-01 FIX: Compute actual paid refundable amount (never refund unpaid COD cash)
    const isOrderPaid = ['PAID', 'COD_COLLECTED'].includes(String(cOrd.paymentStatus || ''));
    const walletPaidNotRefunded = cOrd.walletRefunded ? 0 : Math.max(0, Math.round(Number(cOrd.walletUsedPaise || 0)));
    const paidOutsideWallet = isOrderPaid ? Math.max(0, Math.round(Number(cOrd.totalPaise || 0))) : 0;
    const maxRefundable = paidOutsideWallet + walletPaidNotRefunded;

    if (maxRefundable <= 0) {
      await fsRollback(env, transaction);
      return json({ error: 'Cannot issue refund: no payment or unrefunded wallet amount was collected for this order.' }, 400, request, env);
    }

    const rawReqAmt = b.amountPaise !== undefined && b.amountPaise !== null && b.amountPaise !== '' ? Math.round(Number(b.amountPaise)) : maxRefundable;
    if (!Number.isFinite(rawReqAmt) || rawReqAmt <= 0) {
      await fsRollback(env, transaction);
      return json({ error: 'Valid positive refund amount required.' }, 400, request, env);
    }
    const amountPaise = Math.min(maxRefundable, rawReqAmt);

    let gatewayRefundId = null;
    if (mode === 'RAZORPAY') {
      if (!isOnlinePaymentEnabled(env)) {
        await fsRollback(env, transaction);
        return json({ error: ONLINE_PAYMENT_DISABLED_MESSAGE }, 503, request, env);
      }
      if (!cOrd.razorpayPaymentId || !isOrderPaid) {
        await fsRollback(env, transaction);
        return json({ error: 'Order has no verified Razorpay payment. Refund to Customer Wallet instead.' }, 400, request, env);
      }
      const rzpRef = await createRazorpayRefund(env, { paymentId: cOrd.razorpayPaymentId, amountPaise, notes: { orderId, reason } });
      gatewayRefundId = rzpRef.id || null;
    }

    const nowIso = new Date().toISOString();
    const refundId = generateSecureId('ref');
    const writes = [
      makeUpdateWrite(env, `refunds/${refundId}`, {
        refundId, orderId, customerUid: cOrd.customerUid, mode, amountPaise, reason,
        gatewayRefundId, status: 'PROCESSED', createdBy: adminUid, createdAt: nowIso
      }, { exists: false }),
      makePatchWrite(env, `customerOrders/${orderId}`, {
        paymentStatus: 'REFUNDED', refundId, refundAmountPaise: amountPaise, walletRefunded: true, updatedAt: nowIso
      }, { updateTime: cDoc.updateTime }),
      ...(aOrd ? [makePatchWrite(env, `adminOrders/${orderId}`, { paymentStatus: 'REFUNDED', refundId, refundAmountPaise: amountPaise, updatedAt: nowIso })] : []),
      makeNotificationWrite(env, { targetUid: cOrd.customerUid, targetRole: 'customer', title: 'Refund Processed', body: `₹${(amountPaise / 100).toFixed(2)} refunded via ${mode} for Order #${orderId}.`, orderId, type: 'refund' }),
      makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'REFUND_CREATED', targetId: orderId, details: `${mode} ${amountPaise} paise` })
    ].filter(Boolean);

    if (mode === 'WALLET') {
      const profileDoc = await fsGetRaw(env, `customerProfiles/${cOrd.customerUid}`, transaction);
      const profile = profileDoc ? docToObj(profileDoc) : { uid: cOrd.customerUid, walletBalancePaise: 0, savedAddresses: [], favorites: [] };
      const nextBal = Math.max(0, Math.round(Number(profile.walletBalancePaise || 0))) + amountPaise;
      const wId = generateSecureId('wlt');
      const cond = profileDoc ? { updateTime: profileDoc.updateTime } : { exists: false };
      writes.push(makeUpdateWrite(env, `customerProfiles/${cOrd.customerUid}`, { ...profile, walletBalancePaise: nextBal, updatedAt: nowIso }, cond));
      writes.push(makeUpdateWrite(env, `walletLedger/${wId}`, {
        entryId: wId, customerUid: cOrd.customerUid, type: 'REFUND_CREDIT', amountPaise,
        balanceAfterPaise: nextBal, reason: `Refund #${orderId}: ${reason}`, orderId, createdAt: nowIso
      }));
    }

    await fsBatchWrite(env, writes, transaction);
    return json({ ok: true, refundId, orderId, amountPaise, mode, status: 'PROCESSED' }, 201, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Order refund state changed concurrently. Please refresh.' }, 409, request, env);
    throw err;
  }
}

async function handleAdminGenerateSettlement(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const restaurantId = assertValidDocId(b.restaurantId, 'restaurantId');
  const [rest, allOrders, existingSettlements] = await Promise.all([
    fsGet(env, `restaurants/${restaurantId}`),
    fsList(env, 'adminOrders'),
    fsList(env, 'settlements')
  ]);
  if (!rest) return json({ error: 'Restaurant not found.' }, 404, request, env);

  const alreadySettledOrderIds = new Set(existingSettlements.flatMap((s) => Array.isArray(s.orderIds) ? s.orderIds : []));
  const candidateIds = allOrders
    .filter((o) =>
      o.restaurantId === restaurantId &&
      o.orderStatus === 'DELIVERED' &&
      !o.settlementId &&
      !alreadySettledOrderIds.has(o.orderId || o._id)
    )
    .map((o) => o.orderId || o._id)
    .slice(0, 200);

  if (!candidateIds.length) return json({ error: 'No unsettled delivered orders found for this restaurant.' }, 400, request, env);

  const transaction = await fsBeginTransaction(env);
  try {
    const orderDocs = await Promise.all(candidateIds.map((id) => fsGetRaw(env, `adminOrders/${id}`, transaction)));
    let baseTotalPaise = 0, commissionTotalPaise = 0, netPayoutPaise = 0;
    const orderIds = [];
    const settlementId = generateSecureId('settle');
    const nowIso = new Date().toISOString();
    const orderPatchWrites = [];

    for (let i = 0; i < candidateIds.length; i++) {
      const doc = orderDocs[i];
      if (!doc) continue;
      const o = docToObj(doc);
      if (o.restaurantId !== restaurantId || o.orderStatus !== 'DELIVERED' || o.settlementId) continue;
      const oid = o.orderId || candidateIds[i];
      orderIds.push(oid);
      const calc = computeCommissionAndSettlement({
        baseSubtotalPaise: o.baseSubtotalPaise,
        sellingSubtotalPaise: o.sellingSubtotalPaise,
        commissionBps: o.commissionBps ?? rest.commissionBps ?? 1500
      });
      baseTotalPaise += Number(o.baseSubtotalPaise || 0);
      commissionTotalPaise += Number(o.commissionPaise ?? calc.commissionPaise);
      netPayoutPaise += Number(o.restaurantNetPayoutPaise ?? calc.restaurantNetPayoutPaise);
      orderPatchWrites.push(makePatchWrite(
        env,
        `adminOrders/${oid}`,
        { settlementId, updatedAt: nowIso },
        { updateTime: doc.updateTime }
      ));
    }

    if (!orderIds.length) {
      await fsRollback(env, transaction);
      return json({ error: 'No unsettled delivered orders found for this restaurant.' }, 400, request, env);
    }

    const doc = {
      settlementId, restaurantId, restaurantName: rest.name,
      orderCount: orderIds.length, orderIds,
      baseTotalPaise, commissionTotalPaise, netPayoutPaise,
      status: 'PENDING', createdBy: adminUid, createdAt: nowIso, updatedAt: nowIso
    };
    await fsBatchWrite(env, [
      makeUpdateWrite(env, `settlements/${settlementId}`, doc, { exists: false }),
      ...orderPatchWrites,
      makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'SETTLEMENT_GENERATED', targetId: settlementId, details: `${restaurantId} orders=${orderIds.length} net=${netPayoutPaise}` })
    ], transaction);
    return json({ ok: true, settlement: doc }, 201, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Settlement conflict: one or more orders were settled concurrently. Please refresh.' }, 409, request, env);
    throw err;
  }
}

async function handleAdminMarkSettlementPaid(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const settlementId = assertValidDocId(b.settlementId, 'settlementId');

  const transaction = await fsBeginTransaction(env);
  try {
    const doc = await fsGetRaw(env, `settlements/${settlementId}`, transaction);
    if (!doc) {
      await fsRollback(env, transaction);
      return json({ error: 'Settlement not found.' }, 404, request, env);
    }
    const existing = docToObj(doc);
    if (existing.status === 'PAID') {
      await fsRollback(env, transaction);
      return json({ error: 'Settlement is already marked as PAID.' }, 409, request, env);
    }
    const nowIso = new Date().toISOString();
    const refNo = String(b.referenceNo || '').trim().slice(0, 80);
    await fsBatchWrite(env, [
      makePatchWrite(env, `settlements/${settlementId}`, { status: 'PAID', referenceNo: refNo, paidAt: nowIso, updatedAt: nowIso }, { updateTime: doc.updateTime }),
      makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'SETTLEMENT_PAID', targetId: settlementId, details: refNo })
    ], transaction);
    return json({ ok: true, settlementId, status: 'PAID' }, 200, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Settlement updated concurrently. Please refresh.' }, 409, request, env);
    throw err;
  }
}

async function handleAdminBannerSave(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const bannerId = b.bannerId ? assertValidDocId(b.bannerId, 'bannerId') : generateSecureId('ban');
  const title = String(b.title || '').trim();
  if (title.length < 2) return json({ error: 'Banner title required.' }, 400, request, env);
  const doc = {
    bannerId, title: title.slice(0, 120),
    subtitle: String(b.subtitle || '').trim().slice(0, 200),
    couponCode: String(b.couponCode || '').trim().toUpperCase().slice(0, 40),
    active: b.active !== false,
    updatedAt: new Date().toISOString()
  };
  await fsBatchWrite(env, [
    makeUpdateWrite(env, `banners/${bannerId}`, doc),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'BANNER_SAVED', targetId: bannerId, details: title })
  ]);
  return json({ ok: true, banner: doc }, 200, request, env);
}

async function handleAdminBannerDelete(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const bannerId = assertValidDocId(b.bannerId, 'bannerId');
  await fsBatchWrite(env, [
    makeDeleteWrite(env, `banners/${bannerId}`),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'BANNER_DELETED', targetId: bannerId })
  ]);
  return json({ ok: true, bannerId }, 200, request, env);
}

async function handleAdminCategorySave(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const name = String(b.name || '').trim();
  if (name.length < 2) return json({ error: 'Category name required.' }, 400, request, env);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || generateSecureId('cat');
  const categoryId = b.categoryId ? assertValidDocId(b.categoryId, 'categoryId') : `cat_${slug}`;
  const doc = {
    categoryId, name: name.slice(0, 60), icon: String(b.icon || '🍽️').slice(0, 8),
    active: b.active !== false, sortOrder: Math.round(Number(b.sortOrder || 0)), updatedAt: new Date().toISOString()
  };
  await fsBatchWrite(env, [
    makeUpdateWrite(env, `categories/${categoryId}`, doc),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'CATEGORY_SAVED', targetId: categoryId, details: name })
  ]);
  return json({ ok: true, category: doc }, 200, request, env);
}

async function handleAdminCategoryDelete(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const categoryId = assertValidDocId(b.categoryId, 'categoryId');
  await fsBatchWrite(env, [
    makeDeleteWrite(env, `categories/${categoryId}`),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'CATEGORY_DELETED', targetId: categoryId })
  ]);
  return json({ ok: true, categoryId }, 200, request, env);
}

async function handleAdminZoneSave(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const city = String(b.city || '').trim();
  const zoneName = String(b.zoneName || '').trim();
  if (city.length < 2 || zoneName.length < 2) return json({ error: 'City and zone name are required.' }, 400, request, env);
  const zoneId = b.zoneId ? assertValidDocId(b.zoneId, 'zoneId') : generateSecureId('zone');
  const doc = {
    zoneId, city: city.slice(0, 60), zoneName: zoneName.slice(0, 80),
    active: b.active !== false,
    extraDeliveryFeePaise: Math.max(0, Math.round(Number(b.extraDeliveryFeePaise || 0))),
    updatedAt: new Date().toISOString()
  };
  await fsBatchWrite(env, [
    makeUpdateWrite(env, `serviceZones/${zoneId}`, doc),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'ZONE_SAVED', targetId: zoneId, details: `${city} - ${zoneName}` })
  ]);
  return json({ ok: true, zone: doc }, 200, request, env);
}

async function handleAdminBroadcastNotification(request, env, ctx = null) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const title = String(b.title || '').trim();
  const body = String(b.body || '').trim();
  const audience = String(b.audience || 'customers'); // customers | riders | all
  if (title.length < 2 || body.length < 3) return json({ error: 'Title and message are required.' }, 400, request, env);

  const targets = [];
  if (audience === 'customers' || audience === 'all') {
    const custs = await fsList(env, 'customerProfiles');
    custs.forEach((c) => targets.push({ uid: c.uid || c._id, role: 'customer' }));
  }
  if (audience === 'riders' || audience === 'all') {
    const riders = await fsList(env, 'riderProfiles');
    riders.forEach((r) => targets.push({ uid: r.riderUid || r._id, role: 'rider' }));
  }
  const writes = targets.slice(0, 400).map((t) =>
    makeNotificationWrite(env, { targetUid: t.uid, targetRole: t.role, title, body, type: 'broadcast' })
  ).filter(Boolean);
  writes.push(makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'NOTIFICATION_BROADCAST', targetId: audience, details: `${title} (${targets.length} recipients)` }));
  await fsBatchWrite(env, writes);
  if (targets.length) {
    const bp = schedulePush(ctx, dispatchFcmPushToUids(env, targets.slice(0, 400).map((t) => t.uid), {
      title, body, url: audience === 'riders' ? '/rider.html' : '/index.html', tag: 'swadzy-broadcast', data: { type: 'broadcast' }
    }));
    if (bp) await bp;
  }
  return json({ ok: true, sentCount: targets.length }, 200, request, env);
}

async function handleAdminSyncRiderJobs(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const [restOrders, custOrders, admOrders, existingJobs, allRests] = await Promise.all([
    fsList(env, 'restaurantOrders'),
    fsList(env, 'customerOrders'),
    fsList(env, 'adminOrders'),
    fsList(env, 'riderJobs'),
    fsList(env, 'restaurants')
  ]);
  const cMap = new Map(custOrders.map((o) => [o.orderId || o._id, o]));
  const aMap = new Map(admOrders.map((o) => [o.orderId || o._id, o]));
  const jMap = new Map(existingJobs.map((j) => [j.orderId || j._id, j]));
  const rMap = new Map(allRests.map((r) => [r.restaurantId || r._id, r]));
  const nowIso = new Date().toISOString();
  const writes = [];

  for (const rOrd of restOrders) {
    const id = rOrd.orderId || rOrd._id;
    if (rOrd.orderStatus === 'READY_FOR_PICKUP') {
      const existing = jMap.get(id);
      if (!existing) {
        writes.push(makeUpdateWrite(env, `riderJobs/${id}`, buildRiderJobDoc(id, { rOrd, cOrd: cMap.get(id), aOrd: aMap.get(id), rest: rMap.get(rOrd.restaurantId) || null, nowIso })));
      } else if (existing.assignedRiderUid === undefined) {
        writes.push(makePatchWrite(env, `riderJobs/${id}`, { assignedRiderUid: null, updatedAt: nowIso }));
      }
    }
  }
  const syncedCount = writes.length;
  if (writes.length) {
    writes.push(makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'SYNC_RIDER_JOBS', targetId: 'riderJobs', details: `synced=${syncedCount}` }));
    await fsBatchWrite(env, writes);
  }
  return json({ ok: true, syncedCount }, 200, request, env);
}

async function handleAdminSaveCoupon(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const code = String(b.code || '').trim().toUpperCase();
  assertValidDocId(code, 'coupon code');
  const discountType = String(b.discountType || b.type || 'FLAT').toUpperCase() === 'PERCENT' ? 'PERCENT' : 'FLAT';
  const discountValue = Math.round(Number(b.discountValue ?? b.valuePaise));
  if (!Number.isFinite(discountValue) || discountValue <= 0 || (discountType === 'PERCENT' && discountValue > 90)) {
    return json({ error: discountType === 'PERCENT' ? 'Percent discount must be between 1 and 90.' : 'Flat discount must be greater than 0.' }, 400, request, env);
  }
  const rawMin = b.minimumOrderPaise ?? b.minOrderPaise;
  const minimumOrderPaise = (rawMin !== undefined && rawMin !== null && rawMin !== '') ? parseStrictFiniteNumber(rawMin, 'minimumOrderPaise', { min: 0 }) : 0;
  const maxDiscountPaise = (b.maxDiscountPaise !== undefined && b.maxDiscountPaise !== null && b.maxDiscountPaise !== '' && Number(b.maxDiscountPaise) !== 0)
    ? parseStrictFiniteNumber(b.maxDiscountPaise, 'maxDiscountPaise', { min: 1 })
    : null;
  const budgetPaise = (b.budgetPaise !== undefined && b.budgetPaise !== null && b.budgetPaise !== '' && Number(b.budgetPaise) !== 0)
    ? parseStrictFiniteNumber(b.budgetPaise, 'budgetPaise', { min: 1 })
    : null;
  const active = b.active !== false;
  const nowIso = new Date().toISOString();
  const existing = await fsGet(env, `coupons/${code}`);

  const couponDoc = {
    couponId: code, code, discountType, discountValue, minimumOrderPaise, maxDiscountPaise,
    budgetPaise, spentPaise: Number(existing?.spentPaise || 0),
    allowedRestaurantIds: Array.isArray(b.allowedRestaurantIds) ? b.allowedRestaurantIds : (existing?.allowedRestaurantIds || []),
    firstOrderOnly: Boolean(b.firstOrderOnly),
    expiresAt: b.expiresAt || null,
    active,
    usageLimit: (b.usageLimit !== undefined && b.usageLimit !== null && b.usageLimit !== '' && Number(b.usageLimit) !== 0) ? parseStrictFiniteNumber(b.usageLimit, 'usageLimit', { min: 1 }) : (existing?.usageLimit ?? null),
    usedCount: Number(existing?.usedCount || 0),
    updatedAt: nowIso
  };
  await fsBatchWrite(env, [
    makeUpdateWrite(env, `coupons/${code}`, couponDoc),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'COUPON_SAVED', targetId: code, details: `${discountType} ${discountValue} active=${active}` })
  ]);
  return json({ ok: true, coupon: couponDoc }, 200, request, env);
}

async function handleAdminToggleCoupon(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const code = assertValidDocId(String(b.code || '').trim().toUpperCase(), 'coupon code');
  const existing = await fsGet(env, `coupons/${code}`);
  if (!existing) return json({ error: 'Coupon not found.' }, 404, request, env);
  const active = typeof b.active === 'boolean' ? b.active : !existing.active;
  await fsBatchWrite(env, [
    makePatchWrite(env, `coupons/${code}`, { active, updatedAt: new Date().toISOString() }),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'COUPON_TOGGLED', targetId: code, details: `active=${active}` })
  ]);
  return json({ ok: true, code, active }, 200, request, env);
}

async function handleAdminUpdateSettings(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const existing = (await fsGet(env, 'platformSettings/public')) || {};
  const taxBps = b.taxBps !== undefined ? parseStrictFiniteNumber(b.taxBps, 'taxBps', { min: 0, max: 5000 }) : Number(existing.taxBps ?? 500);
  const platformFeePaise = b.platformFeePaise !== undefined ? parseStrictFiniteNumber(b.platformFeePaise, 'platformFeePaise', { min: 0, max: 100000 }) : Number(existing.platformFeePaise ?? 500);
  const reqMode = b.markupRoundingMode !== undefined ? String(b.markupRoundingMode).toUpperCase() : null;
  const markupRoundingMode = reqMode && MARKUP_ROUNDING_MODES.includes(reqMode)
    ? reqMode
    : (existing.markupRoundingMode || 'NEAREST_PRICE_POINT');
  const markupPriceStepPaise = b.markupPriceStepPaise !== undefined
    ? parseStrictFiniteNumber(b.markupPriceStepPaise, 'markupPriceStepPaise', { min: 0, max: 50000 })
    : Number(existing.markupPriceStepPaise ?? DEFAULT_PRICE_POINT_STEP_PAISE);
  const markupPricePointsPaise = Array.isArray(b.markupPricePointsPaise)
    ? b.markupPricePointsPaise.map((x) => Math.round(Number(x))).filter((x) => Number.isFinite(x) && x > 0).sort((a, c) => a - c).slice(0, 50)
    : (existing.markupPricePointsPaise || []);

  const next = {
    ...existing,
    brandName: String(b.brandName ?? existing.brandName ?? 'Swadzy – Food Delivery').trim().slice(0, 80),
    taxBps,
    platformFeePaise,
    defaultCommissionBps: b.defaultCommissionBps !== undefined ? parseStrictFiniteNumber(b.defaultCommissionBps, 'defaultCommissionBps', { min: 0, max: 5000 }) : Number(existing.defaultCommissionBps ?? 1500),
    baseDeliveryFeePaise: b.baseDeliveryFeePaise !== undefined ? parseStrictFiniteNumber(b.baseDeliveryFeePaise, 'baseDeliveryFeePaise', { min: 0, max: 1000000 }) : Number(existing.baseDeliveryFeePaise ?? 2500),
    deliveryBaseKm: b.deliveryBaseKm !== undefined ? parseStrictFiniteNumber(b.deliveryBaseKm, 'deliveryBaseKm', { min: 0, max: 100, round: false }) : Number(existing.deliveryBaseKm ?? 3),
    deliveryPerKmPaise: b.deliveryPerKmPaise !== undefined ? parseStrictFiniteNumber(b.deliveryPerKmPaise, 'deliveryPerKmPaise', { min: 0, max: 100000 }) : Number(existing.deliveryPerKmPaise ?? 0),
    peakHourEnabled: b.peakHourEnabled !== undefined ? Boolean(b.peakHourEnabled) : Boolean(existing.peakHourEnabled),
    peakHourChargePaise: b.peakHourChargePaise !== undefined ? parseStrictFiniteNumber(b.peakHourChargePaise, 'peakHourChargePaise', { min: 0, max: 100000 }) : Number(existing.peakHourChargePaise ?? 0),
    autoAssignRider: b.autoAssignRider !== undefined ? Boolean(b.autoAssignRider) : Boolean(existing.autoAssignRider),
    restaurantAcceptTimeoutMins: b.restaurantAcceptTimeoutMins !== undefined ? parseStrictFiniteNumber(b.restaurantAcceptTimeoutMins, 'restaurantAcceptTimeoutMins', { min: 1, max: 60 }) : Number(existing.restaurantAcceptTimeoutMins ?? 5),
    riderBasePayPaise: b.riderBasePayPaise !== undefined ? parseStrictFiniteNumber(b.riderBasePayPaise, 'riderBasePayPaise', { min: 0, max: 100000 }) : Number(existing.riderBasePayPaise ?? 2000),
    riderPerKmPayPaise: b.riderPerKmPayPaise !== undefined ? parseStrictFiniteNumber(b.riderPerKmPayPaise, 'riderPerKmPayPaise', { min: 0, max: 100000 }) : Number(existing.riderPerKmPayPaise ?? 500),
    markupRoundingMode,
    markupPriceStepPaise,
    markupPricePointsPaise,
    supportPhone: String(b.supportPhone ?? existing.supportPhone ?? '').trim().slice(0, 30),
    supportEmail: String(b.supportEmail ?? existing.supportEmail ?? '').trim().slice(0, 100),
    updatedAt: new Date().toISOString()
  };
  await fsBatchWrite(env, [
    makeUpdateWrite(env, 'platformSettings/public', next),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'SETTINGS_UPDATED', targetId: 'public', details: `taxBps=${taxBps} fee=${platformFeePaise} markup=${markupRoundingMode}/${markupPriceStepPaise}` })
  ]);

  let repricedItems = 0;
  if (b.markupRoundingMode !== undefined || b.markupPriceStepPaise !== undefined || b.markupPricePointsPaise !== undefined) {
    const rests = await fsList(env, 'restaurants');
    const restMap = new Map(rests.map((r) => [r.restaurantId || r._id, r]));
    repricedItems = await recalculateMenuItemsForRestaurants(env, restMap, next);
  }
  return json({ ok: true, settings: next, repricedItems }, 200, request, env);
}

async function handleAdminUpdateSupport(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const ticketId = assertValidDocId(b.ticketId, 'ticketId');
  const existing = await fsGet(env, `supportTickets/${ticketId}`);
  if (!existing) return json({ error: 'Support ticket not found.' }, 404, request, env);
  const status = ['open', 'in_progress', 'resolved'].includes(String(b.status || '')) ? String(b.status) : 'resolved';
  const patch = { status, updatedAt: new Date().toISOString() };
  if (b.resolutionNote !== undefined) patch.resolutionNote = String(b.resolutionNote || '').slice(0, 500);
  await fsBatchWrite(env, [
    makePatchWrite(env, `supportTickets/${ticketId}`, patch),
    ...(existing.userUid ? [makeNotificationWrite(env, { targetUid: existing.userUid, targetRole: 'customer', title: `Support Ticket ${status.toUpperCase()}`, body: `Ticket #${ticketId} (${existing.subject}) updated to ${status}.`, type: 'support' })] : []),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'SUPPORT_TICKET_UPDATED', targetId: ticketId, details: status })
  ].filter(Boolean));
  return json({ ok: true, ticketId, status }, 200, request, env);
}

// ==================== MENU SAVE & DELETE ====================
async function handleMenuSave(request, env) {
  const { uid, role, claims } = await requireAuth(request, env, ['restaurant', 'superadmin']);
  const b = await readJsonBody(request);
  const restaurantId = role === 'restaurant' ? claims.restaurantId : String(b.restaurantId || '');
  assertValidDocId(restaurantId, 'restaurantId');

  const isUpdate = Boolean(b.itemId);
  const itemId = isUpdate ? assertValidDocId(b.itemId, 'itemId') : generateSecureId('item');

  const [rest, platformSettings, existingPublic, existingPrivate] = await Promise.all([
    fsGet(env, `restaurants/${restaurantId}`),
    fsGet(env, 'platformSettings/public'),
    isUpdate ? fsGet(env, `menuItems/${itemId}`) : Promise.resolve(null),
    isUpdate ? fsGet(env, `restaurantMenuItems/${itemId}`) : Promise.resolve(null)
  ]);
  if (!rest) return json({ error: 'Restaurant not found.' }, 404, request, env);

  const ownerRestId = existingPrivate?.restaurantId || existingPublic?.restaurantId || null;
  if (ownerRestId && ownerRestId !== restaurantId) {
    return json({ error: 'Forbidden: menu item belongs to another restaurant.' }, 403, request, env);
  }

  const rawBasePrice = Math.round(Number(b.basePricePaise ?? b.pricePaise));
  if (!Number.isFinite(rawBasePrice) || rawBasePrice <= 0) return json({ error: 'Valid base price is required.' }, 400, request, env);
  const basePricePaise = rawBasePrice;

  const noMarkup = role === 'superadmin' ? Boolean(b.noMarkup) : Boolean(existingPublic?.noMarkup || false);
  const mrpPaise = role === 'superadmin'
    ? ((b.mrpPaise !== undefined && b.mrpPaise !== null && b.mrpPaise !== '' && Number(b.mrpPaise) !== 0) ? parseStrictFiniteNumber(b.mrpPaise, 'mrpPaise', { min: 1 }) : null)
    : (existingPublic?.mrpPaise || null);
  const markupOpts = getMarkupOptionsFromSettings(rest, platformSettings, { noMarkup, mrpPaise });
  const priceInfo = computeSellingPriceDetails(basePricePaise, markupOpts);

  const title = String(b.title || '').trim();
  if (!title || title.length > 120) return json({ error: 'Dish title is required (max 120 chars).' }, 400, request, env);

  const imageUrl = validateSafeImageUrl(b.imageUrl ?? existingPublic?.imageUrl ?? '', 'Dish image URL');

  // Task 2: Variants represent ABSOLUTE final unit prices (never add-ons on top of base price)
  const sanitizeBaseVariants = (arr) => Array.isArray(arr)
    ? arr.slice(0, 20).map((v) => {
        const name = String(v?.name || '').trim().slice(0, 60);
        if (!name) return null;
        const vBase = resolveVariantBasePricePaise(basePricePaise, v);
        return { name, basePricePaise: vBase, priceMode: 'ABSOLUTE' };
      }).filter(Boolean)
    : (existingPrivate?.variants || existingPublic?.variants || []).map((v) => ({
        name: v.name,
        basePricePaise: resolveVariantBasePricePaise(basePricePaise, v),
        priceMode: 'ABSOLUTE'
      }));

  const sanitizeAddOns = (arr) => Array.isArray(arr)
    ? arr.slice(0, 20).map((a) => ({ name: String(a?.name || '').trim().slice(0, 60), pricePaise: Number.isFinite(Number(a?.pricePaise)) ? Math.max(0, Math.round(Number(a.pricePaise))) : 0 })).filter((a) => a.name)
    : (existingPublic?.addOns || []);

  const privateVariants = b.variants !== undefined ? sanitizeBaseVariants(b.variants) : sanitizeBaseVariants(undefined);
  const publicVariants = privateVariants.map((v) => {
    const vInfo = computeSellingPriceDetails(v.basePricePaise, markupOpts);
    return {
      name: v.name,
      basePricePaise: v.basePricePaise,
      pricePaise: vInfo.sellingPricePaise,
      actualMarkupPaise: vInfo.actualMarkupPaise,
      markupBps: vInfo.markupBps,
      priceMode: 'ABSOLUTE'
    };
  });

  const addOns = b.addOns !== undefined ? sanitizeAddOns(b.addOns) : (existingPublic?.addOns || []);
  const discountPaise = b.discountPaise !== undefined && b.discountPaise !== null && b.discountPaise !== ''
    ? parseStrictFiniteNumber(b.discountPaise, 'discountPaise', { min: 0, max: basePricePaise })
    : Math.max(0, Math.min(basePricePaise, Math.round(Number(existingPublic?.discountPaise ?? 0))));
  const stock = b.stock !== undefined && b.stock !== null && b.stock !== ''
    ? parseStrictFiniteNumber(b.stock, 'stock', { min: 0, max: 10000 })
    : Math.max(0, Math.min(10000, Math.round(Number(existingPrivate?.stock ?? 50))));

  const common = {
    itemId, restaurantId, title,
    description: String(b.description || '').trim().slice(0, 400),
    category: String(b.category || 'Main Course').trim().slice(0, 60),
    imageUrl,
    veg: Boolean(b.veg),
    availability: b.availability !== false,
    stock, addOns, discountPaise,
    updatedAt: new Date().toISOString()
  };

  const writes = [
    makeUpdateWrite(env, `restaurantMenuItems/${itemId}`, {
      ...common,
      basePricePaise,
      variants: privateVariants
    }),
    makeUpdateWrite(env, `menuItems/${itemId}`, {
      ...common,
      basePricePaise,
      pricePaise: priceInfo.sellingPricePaise,
      actualMarkupPaise: priceInfo.actualMarkupPaise,
      markupBps: priceInfo.markupBps,
      variants: publicVariants,
      noMarkup,
      mrpPaise
    })
  ];
  if (role === 'superadmin') {
    writes.push(makeAuditWrite(env, { actorUid: uid, actorRole: role, action: 'MENU_ITEM_SAVED', targetId: itemId, details: restaurantId }));
  }

  await fsBatchWrite(env, writes);
  return json({
    ok: true,
    itemId,
    ...(role === 'superadmin'
      ? { basePricePaise, sellingPricePaise: priceInfo.sellingPricePaise, actualMarkupPaise: priceInfo.actualMarkupPaise }
      : { basePricePaise })
  }, 200, request, env);
}

async function handleMenuDelete(request, env) {
  const { uid, role, claims } = await requireAuth(request, env, ['restaurant', 'superadmin']);
  const b = await readJsonBody(request);
  const itemId = assertValidDocId(b.itemId, 'itemId');

  const [existingPublic, existingPrivate] = await Promise.all([
    fsGet(env, `menuItems/${itemId}`),
    fsGet(env, `restaurantMenuItems/${itemId}`)
  ]);
  if (!existingPublic && !existingPrivate) return json({ error: 'Menu item not found.' }, 404, request, env);
  const ownerRestId = existingPrivate?.restaurantId || existingPublic?.restaurantId;
  if (role === 'restaurant' && ownerRestId !== claims.restaurantId) {
    return json({ error: 'Forbidden: menu item belongs to another restaurant.' }, 403, request, env);
  }

  const writes = [
    makeDeleteWrite(env, `menuItems/${itemId}`),
    makeDeleteWrite(env, `restaurantMenuItems/${itemId}`)
  ];
  if (role === 'superadmin') {
    writes.push(makeAuditWrite(env, { actorUid: uid, actorRole: role, action: 'MENU_ITEM_DELETED', targetId: itemId, details: ownerRestId || '' }));
  }
  await fsBatchWrite(env, writes);
  return json({ ok: true, itemId, deleted: true }, 200, request, env);
}

// ==================== ORDER LIFECYCLE, KDS & RIDER WORKFLOWS ====================
async function handleCustomerOrdersMy(request, env) {
  const { uid, role } = await requireAuth(request, env, ['customer', 'superadmin']);
  const ordersQuery = role === 'superadmin'
    ? {
        from: [{ collectionId: 'customerOrders' }],
        orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }],
        limit: 100
      }
    : {
        from: [{ collectionId: 'customerOrders' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'customerUid' },
            op: 'EQUAL',
            value: { stringValue: uid }
          }
        },
        orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }],
        limit: 100
      };

  const locsQuery = role === 'superadmin'
    ? {
        from: [{ collectionId: 'riderLocations' }],
        limit: 100
      }
    : {
        from: [{ collectionId: 'riderLocations' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'customerUid' },
            op: 'EQUAL',
            value: { stringValue: uid }
          }
        },
        limit: 50
      };

  const [orders, locs] = await Promise.all([
    fsRunQuery(env, ordersQuery),
    fsRunQuery(env, locsQuery)
  ]);

  const riderLocations = {};
  for (const loc of locs) {
    riderLocations[loc.orderId || loc._id] = loc;
  }
  return json({ ok: true, orders, riderLocations }, 200, request, env);
}

async function handleOrderQuote(request, env) {
  const { uid } = await requireAuth(request, env, ['customer']);
  const b = await readJsonBody(request);
  const restaurantId = assertValidDocId(b.restaurantId, 'restaurantId');
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) return json({ error: 'Restaurant and items are required.' }, 400, request, env);

  const deliveryAddress = b.deliveryAddress && typeof b.deliveryAddress === 'object' ? b.deliveryAddress : {};
  const cleanAddress = {
    label: String(deliveryAddress.label || 'Home').slice(0, 40),
    line1: String(deliveryAddress.line1 || '').trim().slice(0, 200),
    landmark: String(deliveryAddress.landmark || '').trim().slice(0, 120),
    lat: parseOptionalCoord(deliveryAddress.lat, -90, 90),
    lng: parseOptionalCoord(deliveryAddress.lng, -180, 180)
  };

  const uniqueItemIds = [...new Set(items.map((line) => assertValidDocId(line?.itemId, 'itemId')))];
  const cleanCouponCode = b.couponCode ? assertValidDocId(String(b.couponCode).trim().toUpperCase(), 'couponCode') : null;

  const [rest, platformSettings, couponDoc, custProfile, fetchedItems] = await Promise.all([
    fsGet(env, `restaurants/${restaurantId}`),
    fsGet(env, 'platformSettings/public'),
    cleanCouponCode ? fsGet(env, `coupons/${cleanCouponCode}`) : Promise.resolve(null),
    fsGet(env, `customerProfiles/${uid}`),
    Promise.all(uniqueItemIds.map(async (itemId) => {
      const [pubItem, baseItem] = await Promise.all([
        fsGet(env, `menuItems/${itemId}`),
        fsGet(env, `restaurantMenuItems/${itemId}`)
      ]);
      return [itemId, { pubItem, baseItem }];
    }))
  ]);

  if (cleanCouponCode && !couponDoc) {
    return json({ error: 'Coupon not found or inactive.' }, 400, request, env);
  }

  const pricing = calculateOrderPricing({
    rest: rest ? { ...rest, restaurantId } : null,
    lines: items,
    itemMap: new Map(fetchedItems),
    platformSettings,
    coupon: couponDoc,
    customerAddress: cleanAddress,
    customerOrderCount: Number(custProfile?.orderCount || 0),
    walletBalancePaise: Number(custProfile?.walletBalancePaise || 0),
    useWallet: Boolean(b.useWallet),
    deliveryTipPaise: b.deliveryTipPaise !== undefined ? b.deliveryTipPaise : 0,
    deliveryType: b.deliveryType || 'STANDARD'
  });

  const shopLocationUnverified = isDefaultLegacyRewaCoords(rest?.lat, rest?.lng, rest?.locationVerified === true);
  return json({
    ok: true,
    quote: {
      restaurantId,
      shopLocationUnverified,
      shopLocationWarning: shopLocationUnverified
        ? `${rest?.name || 'Restaurant'} par purana default Rewa GPS (24.5385, 81.3070) save hai. Distance aur extra km charge galat aa sakta hai — Admin/Restaurant se shop GPS update karwayein.`
        : '',
      subtotalPaise: pricing.subtotalPaise,
      discountPaise: pricing.discountPaise,
      appliedCoupon: pricing.appliedCoupon,
      distanceKm: pricing.distanceKm,
      baseDeliveryFeePaise: pricing.baseDeliveryFeePaise,
      distanceSurchargePaise: pricing.distanceSurchargePaise,
      deliveryFeePaise: pricing.deliveryFeePaise,
      deliveryType: pricing.deliveryType,
      ecoDiscountPaise: pricing.ecoDiscountPaise,
      deliveryTipPaise: pricing.deliveryTipPaise,
      peakHourChargePaise: pricing.peakHourChargePaise,
      platformFeePaise: pricing.platformFeePaise,
      taxBps: pricing.taxBps,
      taxPaise: pricing.taxPaise,
      grossTotalPaise: pricing.grossTotalPaise,
      walletUsedPaise: pricing.walletUsedPaise,
      totalPaise: pricing.totalPaise
    }
  }, 200, request, env);
}

async function handleOrderCreate(request, env, ctx = null) {
  const { uid, claims } = await requireAuth(request, env, ['customer']);
  assertVerifiedCustomerForCommerce(claims, 'customer');
  const b = await readJsonBody(request);
  const restaurantId = assertValidDocId(b.restaurantId, 'restaurantId');
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) return json({ error: 'Restaurant and items are required.' }, 400, request, env);

  const paymentMethod = String(b.paymentMethod || 'COD').trim().toUpperCase();
  if (paymentMethod === 'RAZORPAY') {
    if (!isOnlinePaymentEnabled(env)) {
      return json({ error: ONLINE_PAYMENT_DISABLED_MESSAGE }, 400, request, env);
    }
  } else if (paymentMethod !== 'COD') {
    return json({ error: 'Unsupported payment method. Please select Cash on Delivery (COD).' }, 400, request, env);
  }

  const deliveryAddress = b.deliveryAddress && typeof b.deliveryAddress === 'object' ? b.deliveryAddress : {};
  const addressLine1 = String(deliveryAddress.line1 || '').trim();
  if (addressLine1.length < 3) return json({ error: 'Valid delivery address is required.' }, 400, request, env);
  const cleanAddress = {
    label: String(deliveryAddress.label || 'Home').slice(0, 40),
    line1: addressLine1.slice(0, 200),
    landmark: String(deliveryAddress.landmark || '').trim().slice(0, 120),
    phone: sanitizePhoneForCall(deliveryAddress.phone || ''),
    lat: parseOptionalCoord(deliveryAddress.lat, -90, 90),
    lng: parseOptionalCoord(deliveryAddress.lng, -180, 180),
    locationConsent: Boolean(deliveryAddress.locationConsent)
  };

  let idemPath = null;
  const rawIdemKey = String(b.idempotencyKey || '').trim();
  if (rawIdemKey) {
    if (rawIdemKey.length > 128) return json({ error: 'Invalid idempotencyKey.' }, 400, request, env);
    const idemHash = await sha256Hex(`${uid}:${rawIdemKey}`);
    idemPath = `order_idempotency/${idemHash}`;
    const existingIdem = await fsGet(env, idemPath);
    if (existingIdem && existingIdem.orderId) {
      return json({ ok: true, orderId: existingIdem.orderId, totalPaise: existingIdem.totalPaise, deduplicated: true }, 200, request, env);
    }
  }

  const uniqueItemIds = [...new Set(items.map((line) => assertValidDocId(line?.itemId, 'itemId')))];
  const cleanCouponCode = b.couponCode ? assertValidDocId(String(b.couponCode).trim().toUpperCase(), 'couponCode') : null;
  const instructions = String(b.customerInstructions || '').trim().slice(0, 300);
  const deliveryInstructions = String(b.deliveryInstructions || '').trim().slice(0, 200);
  const cutleryRequested = Boolean(b.cutleryRequested);
  const rawRec = b.receiverDetails && typeof b.receiverDetails === 'object' ? b.receiverDetails : null;
  const receiverName = rawRec ? String(rawRec.name || '').trim().slice(0, 80) : '';
  const receiverPhone = rawRec ? sanitizePhoneForCall(rawRec.phone || '') : '';
  const receiverDetails = (receiverName || receiverPhone) ? { name: receiverName, phone: receiverPhone } : null;

  const MAX_TX_ATTEMPTS = 3;
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const transaction = await fsBeginTransaction(env);
    try {
      const [existingIdemInTx, rest, platformSettings, couponRaw, custProfileRaw, fetchedItems] = await Promise.all([
        idemPath ? fsGet(env, idemPath, transaction) : Promise.resolve(null),
        fsGet(env, `restaurants/${restaurantId}`, transaction),
        fsGet(env, 'platformSettings/public', transaction),
        cleanCouponCode ? fsGetRaw(env, `coupons/${cleanCouponCode}`, transaction) : Promise.resolve(null),
        fsGetRaw(env, `customerProfiles/${uid}`, transaction),
        Promise.all(uniqueItemIds.map(async (itemId) => {
          const [pubRaw, baseRaw] = await Promise.all([
            fsGetRaw(env, `menuItems/${itemId}`, transaction),
            fsGetRaw(env, `restaurantMenuItems/${itemId}`, transaction)
          ]);
          return [itemId, { pubRaw, baseRaw, pubItem: docToObj(pubRaw), baseItem: docToObj(baseRaw) }];
        }))
      ]);

      if (existingIdemInTx && existingIdemInTx.orderId) {
        await fsRollback(env, transaction);
        return json({ ok: true, orderId: existingIdemInTx.orderId, totalPaise: existingIdemInTx.totalPaise, deduplicated: true }, 200, request, env);
      }

      const couponDoc = docToObj(couponRaw);
      const custProfile = docToObj(custProfileRaw);
      if (custProfile?.accountStatus === 'SUSPENDED') {
        await fsRollback(env, transaction);
        return json({ error: 'Your account is suspended. Please contact Swadzy Support.', code: 'ACCOUNT_SUSPENDED' }, 403, request, env);
      }
      if (cleanCouponCode && !couponDoc) {
        await fsRollback(env, transaction);
        return json({ error: 'Coupon not found or inactive.' }, 400, request, env);
      }

      const itemMap = new Map(fetchedItems);
      const pricing = calculateOrderPricing({
        rest: rest ? { ...rest, restaurantId } : null,
        lines: items,
        itemMap,
        platformSettings,
        coupon: couponDoc,
        customerAddress: cleanAddress,
        customerOrderCount: Number(custProfile?.orderCount || 0),
        walletBalancePaise: Number(custProfile?.walletBalancePaise || 0),
        useWallet: Boolean(b.useWallet),
        deliveryTipPaise: b.deliveryTipPaise !== undefined ? b.deliveryTipPaise : 0,
        deliveryType: b.deliveryType || 'STANDARD'
      });

      // Issue 2: If client supplied a quoted expectedTotalPaise, verify total still matches the quote
      if (b.expectedTotalPaise !== undefined && b.expectedTotalPaise !== null) {
        const expectedTotal = Math.round(Number(b.expectedTotalPaise));
        if (Number.isFinite(expectedTotal) && expectedTotal !== pricing.totalPaise) {
          await fsRollback(env, transaction);
          return json({
            error: `Order total badal gaya hai (₹${(expectedTotal / 100).toFixed(2)} se ₹${(pricing.totalPaise / 100).toFixed(2)}). Kripya naya bill confirm karein.`,
            code: 'QUOTE_CHANGED',
            expectedTotalPaise: expectedTotal,
            currentTotalPaise: pricing.totalPaise,
            quote: {
              restaurantId,
              subtotalPaise: pricing.subtotalPaise,
              discountPaise: pricing.discountPaise,
              appliedCoupon: pricing.appliedCoupon,
              distanceKm: pricing.distanceKm,
              baseDeliveryFeePaise: pricing.baseDeliveryFeePaise,
              distanceSurchargePaise: pricing.distanceSurchargePaise,
              deliveryFeePaise: pricing.deliveryFeePaise,
              deliveryType: pricing.deliveryType,
              ecoDiscountPaise: pricing.ecoDiscountPaise,
              deliveryTipPaise: pricing.deliveryTipPaise,
              peakHourChargePaise: pricing.peakHourChargePaise,
              platformFeePaise: pricing.platformFeePaise,
              taxBps: pricing.taxBps,
              taxPaise: pricing.taxPaise,
              grossTotalPaise: pricing.grossTotalPaise,
              walletUsedPaise: pricing.walletUsedPaise,
              totalPaise: pricing.totalPaise
            }
          }, 409, request, env);
        }
      }

      const orderId = generateSecureId('ORD').toUpperCase();
      const pickupOtp = generateSecureOtp(4);
      const deliveryOtp = generateSecureOtp(4);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const otpExpiresAtMs = nowMs + OTP_TTL_MS;

      const initialPayStatus = pricing.totalPaise === 0
        ? 'PAID'
        : (paymentMethod === 'RAZORPAY' ? 'PENDING_PAYMENT' : 'COD_PENDING');
      const initialOrderStatus = (paymentMethod === 'RAZORPAY' && pricing.totalPaise > 0) ? 'PAYMENT_PENDING' : 'PLACED';

      const effectiveCustomerPhone = sanitizePhoneForCall(cleanAddress.phone || custProfile?.phone || '');
      const finalAddressSnapshot = { ...cleanAddress, phone: effectiveCustomerPhone };
      const restLat = parseOptionalCoord(rest.lat, -90, 90);
      const restLng = parseOptionalCoord(rest.lng, -180, 180);
      const restPhone = sanitizePhoneForCall(rest.phone || '');

      const writes = [
        makeUpdateWrite(env, `customerOrders/${orderId}`, {
          orderId, customerUid: uid, restaurantId, restaurantName: rest.name,
          restaurantLat: restLat, restaurantLng: restLng, restaurantPhone: restPhone,
          customerPhone: effectiveCustomerPhone,
          itemSnapshots: pricing.custItems,
          subtotalPaise: pricing.subtotalPaise, discountPaise: pricing.discountPaise, couponCode: pricing.appliedCoupon,
          distanceKm: pricing.distanceKm, baseDeliveryFeePaise: pricing.baseDeliveryFeePaise, distanceSurchargePaise: pricing.distanceSurchargePaise, deliveryFeePaise: pricing.deliveryFeePaise,
          deliveryType: pricing.deliveryType, ecoDiscountPaise: pricing.ecoDiscountPaise, deliveryTipPaise: pricing.deliveryTipPaise,
          peakHourChargePaise: pricing.peakHourChargePaise, platformFeePaise: pricing.platformFeePaise,
          taxPaise: pricing.taxPaise, grossTotalPaise: pricing.grossTotalPaise,
          walletUsedPaise: pricing.walletUsedPaise, totalPaise: pricing.totalPaise,
          deliveryAddressSnapshot: finalAddressSnapshot, customerInstructions: instructions,
          deliveryInstructions, cutleryRequested, receiverDetails,
          paymentMethod: pricing.totalPaise === 0 ? 'WALLET' : paymentMethod,
          paymentStatus: initialPayStatus, orderStatus: initialOrderStatus,
          inventoryRestored: false, walletRefunded: false,
          deliveryOtp, deliveryOtpExpiresAtMs: otpExpiresAtMs, deliveryOtpAttempts: 0, deliveryOtpUsed: false,
          preparationEstimateMins: Number(rest.defaultPrepMins || 20),
          createdAt: nowIso, updatedAt: nowIso
        }, { exists: false }),
        makeUpdateWrite(env, `restaurantOrders/${orderId}`, {
          orderId, restaurantId, restaurantName: rest.name,
          restaurantLat: restLat, restaurantLng: restLng, restaurantPhone: restPhone,
          itemSnapshots: pricing.restItems, baseSubtotalPaise: pricing.baseSubtotalPaise,
          commissionPaise: pricing.commissionPaise, restaurantNetPayoutPaise: pricing.restaurantNetPayoutPaise,
          customerInstructions: instructions, cutleryRequested, orderStatus: initialOrderStatus, priority: 'NORMAL',
          inventoryRestored: false,
          preparationEstimateMins: Number(rest.defaultPrepMins || 20),
          pickupOtp, pickupOtpExpiresAtMs: otpExpiresAtMs, pickupOtpAttempts: 0, pickupOtpUsed: false,
          createdAt: nowIso, updatedAt: nowIso
        }, { exists: false }),
        makeUpdateWrite(env, `adminOrders/${orderId}`, {
          orderId, customerUid: uid, restaurantId, restaurantName: rest.name,
          items: pricing.adminItems, baseSubtotalPaise: pricing.baseSubtotalPaise,
          sellingSubtotalPaise: pricing.subtotalPaise, discountPaise: pricing.discountPaise,
          couponCode: pricing.appliedCoupon, distanceKm: pricing.distanceKm,
          baseDeliveryFeePaise: pricing.baseDeliveryFeePaise, distanceSurchargePaise: pricing.distanceSurchargePaise, deliveryFeePaise: pricing.deliveryFeePaise, deliveryType: pricing.deliveryType, ecoDiscountPaise: pricing.ecoDiscountPaise, deliveryTipPaise: pricing.deliveryTipPaise, peakHourChargePaise: pricing.peakHourChargePaise,
          platformFeePaise: pricing.platformFeePaise, taxPaise: pricing.taxPaise,
          grossTotalPaise: pricing.grossTotalPaise, walletUsedPaise: pricing.walletUsedPaise,
          totalPaise: pricing.totalPaise, marginPaise: pricing.marginPaise,
          commissionBps: pricing.commissionBps, commissionPaise: pricing.commissionPaise,
          restaurantNetPayoutPaise: pricing.restaurantNetPayoutPaise,
          platformRevenuePaise: pricing.platformRevenuePaise,
          estimatedRiderPayPaise: pricing.estimatedRiderPayPaise,
          paymentMethod: pricing.totalPaise === 0 ? 'WALLET' : paymentMethod,
          paymentStatus: initialPayStatus, orderStatus: initialOrderStatus,
          createdAt: nowIso, updatedAt: nowIso
        }, { exists: false }),
        makeNotificationWrite(env, { targetUid: uid, targetRole: 'customer', title: 'Order Placed!', body: `Order #${orderId} placed at ${rest.name}.`, orderId, type: 'order' }),
        ...(initialOrderStatus === 'PLACED' && rest.ownerUid ? [makeNotificationWrite(env, { targetUid: rest.ownerUid, targetRole: 'restaurant', title: 'New Incoming Order!', body: `Order #${orderId} (${pricing.custItems.length} item(s)) awaiting acceptance.`, orderId, type: 'order' })] : [])
      ].filter(Boolean);

      // Atomic stock decrement with updateTime preconditions
      const orderedQtyByItem = new Map();
      for (const ci of pricing.custItems) {
        orderedQtyByItem.set(ci.itemId, (orderedQtyByItem.get(ci.itemId) || 0) + Number(ci.quantity || 1));
      }
      for (const [itemId, usedQty] of orderedQtyByItem.entries()) {
        const pair = itemMap.get(itemId);
        const pubItem = pair?.pubItem;
        if (pubItem && pubItem.stock !== undefined && pubItem.stock !== null && Number.isFinite(Number(pubItem.stock))) {
          const nextStock = Math.max(0, Math.round(Number(pubItem.stock)) - usedQty);
          const nextAvail = nextStock > 0 ? pubItem.availability : false;
          writes.push(makePatchWrite(
            env,
            `menuItems/${itemId}`,
            { stock: nextStock, availability: nextAvail, updatedAt: nowIso },
            { updateTime: pair.pubRaw.updateTime }
          ));
          if (pair?.baseRaw) {
            writes.push(makePatchWrite(
              env,
              `restaurantMenuItems/${itemId}`,
              { stock: nextStock, availability: nextAvail, updatedAt: nowIso },
              { updateTime: pair.baseRaw.updateTime }
            ));
          }
        }
      }

      // Atomic coupon usage & spent budget increment with updateTime precondition
      if (pricing.appliedCoupon && couponRaw && couponDoc) {
        writes.push(makePatchWrite(
          env,
          `coupons/${pricing.appliedCoupon}`,
          {
            usedCount: Number(couponDoc.usedCount || 0) + 1,
            spentPaise: Number(couponDoc.spentPaise || 0) + pricing.discountPaise,
            updatedAt: nowIso
          },
          { updateTime: couponRaw.updateTime }
        ));
      }

      // Atomic customer profile orderCount & wallet deduction with updateTime / exists:false precondition
      const verifiedMetaOrd = evaluateCustomerAuthClaims(claims);
      const nextProfile = {
        ...(custProfile || {
          uid,
          fullName: verifiedMetaOrd.fullName || '',
          displayName: verifiedMetaOrd.fullName || '',
          email: verifiedMetaOrd.email,
          emailVerified: verifiedMetaOrd.emailVerified,
          phoneNumber: effectiveCustomerPhone,
          phone: effectiveCustomerPhone,
          phoneVerified: false,
          authProvider: verifiedMetaOrd.authProvider,
          role: 'customer',
          accountStatus: verifiedMetaOrd.accountStatus,
          savedAddresses: [],
          favorites: [],
          createdAt: nowIso
        }),
        uid,
        orderCount: Number(custProfile?.orderCount || 0) + 1,
        walletBalancePaise: Math.max(0, Number(custProfile?.walletBalancePaise || 0) - pricing.walletUsedPaise),
        updatedAt: nowIso
      };
      const profileCond = custProfileRaw ? { updateTime: custProfileRaw.updateTime } : { exists: false };
      writes.push(makeUpdateWrite(env, `customerProfiles/${uid}`, nextProfile, profileCond));

      if (pricing.walletUsedPaise > 0) {
        const wId = generateSecureId('wlt');
        writes.push(makeUpdateWrite(env, `walletLedger/${wId}`, {
          entryId: wId, customerUid: uid, type: 'ORDER_DEBIT',
          amountPaise: -pricing.walletUsedPaise, balanceAfterPaise: nextProfile.walletBalancePaise,
          reason: `Applied to Order #${orderId}`, orderId, createdAt: nowIso
        }));
      }

      if (idemPath) {
        writes.push(makeUpdateWrite(env, idemPath, { customerUid: uid, orderId, totalPaise: pricing.totalPaise, createdAt: nowIso }, { exists: false }));
      }

      await fsBatchWrite(env, writes, transaction);

      // Phase 2: Send free FCM push notifications to Customer & Restaurant (owner + active staff)
      const pushTasks = [
        dispatchFcmPushToUids(env, [uid], {
          title: 'Order Placed!',
          body: `Order #${orderId} placed at ${rest.name}.`,
          url: '/index.html',
          tag: `order-${orderId}`,
          data: { type: 'order', orderId, status: initialOrderStatus }
        })
      ];
      if (initialOrderStatus === 'PLACED') {
        const restUids = await getRestaurantPushUids(env, restaurantId, rest.ownerUid);
        if (restUids.length) {
          pushTasks.push(dispatchFcmPushToUids(env, restUids, {
            title: 'New Incoming Order!',
            body: `Order #${orderId} (${pricing.custItems.length} item(s)) awaiting acceptance.`,
            url: '/restaurant.html',
            tag: `rest-order-${orderId}`,
            data: { type: 'new_order', orderId, restaurantId }
          }));
        }
      }
      const awaitedPush = schedulePush(ctx, Promise.all(pushTasks));
      if (awaitedPush) await awaitedPush;

      return json({
        ok: true, orderId,
        subtotalPaise: pricing.subtotalPaise, discountPaise: pricing.discountPaise,
        distanceKm: pricing.distanceKm, baseDeliveryFeePaise: pricing.baseDeliveryFeePaise, distanceSurchargePaise: pricing.distanceSurchargePaise, deliveryFeePaise: pricing.deliveryFeePaise, deliveryType: pricing.deliveryType, ecoDiscountPaise: pricing.ecoDiscountPaise, deliveryTipPaise: pricing.deliveryTipPaise, peakHourChargePaise: pricing.peakHourChargePaise,
        platformFeePaise: pricing.platformFeePaise, taxPaise: pricing.taxPaise,
        walletUsedPaise: pricing.walletUsedPaise, totalPaise: pricing.totalPaise,
        paymentMethod: pricing.totalPaise === 0 ? 'WALLET' : paymentMethod,
        paymentStatus: initialPayStatus
      }, 201, request, env);
    } catch (err) {
      await fsRollback(env, transaction);
      if (err.status === 409) {
        if (idemPath) {
          const winner = await fsGet(env, idemPath);
          if (winner && winner.orderId) {
            return json({ ok: true, orderId: winner.orderId, totalPaise: winner.totalPaise, deduplicated: true }, 200, request, env);
          }
        }
        if (attempt < MAX_TX_ATTEMPTS - 1) continue;
        return json({ error: 'Concurrent order conflict. Please try placing your order again.' }, 409, request, env);
      }
      throw err;
    }
  }
  return json({ error: 'Concurrent order conflict. Please try again.' }, 409, request, env);
}

export const VALID_TRANSITIONS = {
  PLACED: ['ACCEPTED', 'REJECTED'],
  ACCEPTED: ['PREPARING'],
  PREPARING: ['READY_FOR_PICKUP']
};

export function isValidRestaurantTransition(currentStatus, nextStatus) {
  return Boolean(VALID_TRANSITIONS[currentStatus]?.includes(nextStatus));
}

/**
 * Builds atomic transactional writes to restore stock, coupon usage/budget,
 * customer orderCount, and wallet refund EXACTLY ONCE on Cancel or Reject.
 */
async function buildOrderRestorationWrites({ env, transaction, orderId, cOrd, rOrd, nowIso, refundReason }) {
  const writes = [];
  const shouldRestoreInventory = !cOrd?.inventoryRestored && !rOrd?.inventoryRestored;
  const shouldRefundWallet = Boolean(cOrd && Number(cOrd.walletUsedPaise || 0) > 0 && !cOrd.walletRefunded);
  const walletRefundPaise = shouldRefundWallet ? Math.round(Number(cOrd.walletUsedPaise)) : 0;

  if (!shouldRestoreInventory && !shouldRefundWallet) {
    return { writes, restoredInventory: false, walletRefundPaise: 0 };
  }

  const itemSnapshots = Array.isArray(cOrd?.itemSnapshots) && cOrd.itemSnapshots.length
    ? cOrd.itemSnapshots
    : (Array.isArray(rOrd?.itemSnapshots) ? rOrd.itemSnapshots : []);
  const qtyByItem = new Map();
  if (shouldRestoreInventory) {
    for (const snap of itemSnapshots) {
      if (!snap?.itemId) continue;
      const qty = Math.max(0, Math.round(Number(snap.quantity || 0)));
      if (qty > 0) qtyByItem.set(snap.itemId, (qtyByItem.get(snap.itemId) || 0) + qty);
    }
  }

  const itemIds = [...qtyByItem.keys()];
  const couponCode = shouldRestoreInventory && cOrd?.couponCode ? String(cOrd.couponCode).trim().toUpperCase() : null;
  const customerUid = cOrd?.customerUid || null;

  const [profileDoc, couponRaw, fetchedItems] = await Promise.all([
    customerUid ? fsGetRaw(env, `customerProfiles/${customerUid}`, transaction) : Promise.resolve(null),
    couponCode ? fsGetRaw(env, `coupons/${couponCode}`, transaction) : Promise.resolve(null),
    Promise.all(itemIds.map(async (itemId) => {
      const [pubRaw, baseRaw] = await Promise.all([
        fsGetRaw(env, `menuItems/${itemId}`, transaction),
        fsGetRaw(env, `restaurantMenuItems/${itemId}`, transaction)
      ]);
      return [itemId, { pubRaw, baseRaw, pubItem: docToObj(pubRaw), baseItem: docToObj(baseRaw) }];
    }))
  ]);

  // 1. Restore item stock & depleted availability
  for (const [itemId, pair] of fetchedItems) {
    const qty = qtyByItem.get(itemId) || 0;
    if (qty <= 0) continue;
    const pubItem = pair.pubItem;
    if (pair.pubRaw && pubItem && pubItem.stock !== undefined && pubItem.stock !== null && Number.isFinite(Number(pubItem.stock))) {
      const prevStock = Math.max(0, Math.round(Number(pubItem.stock)));
      const nextStock = Math.min(10000, prevStock + qty);
      const nextAvail = (prevStock === 0 && pubItem.availability === false) ? true : pubItem.availability;
      writes.push(makePatchWrite(
        env,
        `menuItems/${itemId}`,
        { stock: nextStock, availability: nextAvail, updatedAt: nowIso },
        { updateTime: pair.pubRaw.updateTime }
      ));
    }
    const baseItem = pair.baseItem;
    if (pair.baseRaw && baseItem && baseItem.stock !== undefined && baseItem.stock !== null && Number.isFinite(Number(baseItem.stock))) {
      const prevStock = Math.max(0, Math.round(Number(baseItem.stock)));
      const nextStock = Math.min(10000, prevStock + qty);
      const nextAvail = (prevStock === 0 && baseItem.availability === false) ? true : baseItem.availability;
      writes.push(makePatchWrite(
        env,
        `restaurantMenuItems/${itemId}`,
        { stock: nextStock, availability: nextAvail, updatedAt: nowIso },
        { updateTime: pair.baseRaw.updateTime }
      ));
    }
  }

  // 2. Restore coupon usedCount & spentPaise
  const couponDoc = docToObj(couponRaw);
  if (couponRaw && couponDoc) {
    const discPaise = Math.max(0, Math.round(Number(cOrd?.discountPaise || 0)));
    writes.push(makePatchWrite(
      env,
      `coupons/${couponCode}`,
      {
        usedCount: Math.max(0, Math.round(Number(couponDoc.usedCount || 0)) - 1),
        spentPaise: Math.max(0, Math.round(Number(couponDoc.spentPaise || 0)) - discPaise),
        updatedAt: nowIso
      },
      { updateTime: couponRaw.updateTime }
    ));
  }

  // 3. Single combined write to customerProfiles (orderCount decrement + wallet refund)
  if (customerUid && (profileDoc || shouldRefundWallet)) {
    const profile = profileDoc ? docToObj(profileDoc) : { uid: customerUid, walletBalancePaise: 0, orderCount: 0, savedAddresses: [], favorites: [] };
    const nextOrderCount = shouldRestoreInventory
      ? Math.max(0, Math.round(Number(profile.orderCount || 0)) - 1)
      : Math.max(0, Math.round(Number(profile.orderCount || 0)));
    const nextWalletBal = Math.max(0, Math.round(Number(profile.walletBalancePaise || 0))) + walletRefundPaise;
    const cond = profileDoc ? { updateTime: profileDoc.updateTime } : { exists: false };

    writes.push(makeUpdateWrite(
      env,
      `customerProfiles/${customerUid}`,
      { ...profile, uid: customerUid, orderCount: nextOrderCount, walletBalancePaise: nextWalletBal, updatedAt: nowIso },
      cond
    ));
    if (shouldRefundWallet) {
      const wId = generateSecureId('wlt');
      writes.push(makeUpdateWrite(env, `walletLedger/${wId}`, {
        entryId: wId,
        customerUid,
        type: 'REFUND_CREDIT',
        amountPaise: walletRefundPaise,
        balanceAfterPaise: nextWalletBal,
        reason: refundReason,
        orderId,
        createdAt: nowIso
      }));
    }
  }

  return { writes, restoredInventory: shouldRestoreInventory, walletRefundPaise };
}

async function handleOrderStatus(request, env, ctx = null) {
  const { role, claims } = await requireAuth(request, env, ['restaurant', 'kitchen', 'superadmin']);
  const body = await readJsonBody(request);
  const orderId = assertValidDocId(body.orderId, 'orderId');
  const nextStatus = String(body.nextStatus || '').trim();
  const parsedPrep = body.prepMins !== undefined && body.prepMins !== null ? Math.round(Number(body.prepMins)) : null;
  const prepMins = parsedPrep !== null && Number.isFinite(parsedPrep) ? Math.max(5, Math.min(120, parsedPrep)) : null;

  let autoRider = null;
  let platformSettings = null;
  if (nextStatus === 'READY_FOR_PICKUP') {
    platformSettings = await fsGet(env, 'platformSettings/public');
    if (platformSettings?.autoAssignRider === true) {
      const preROrd = await fsGet(env, `restaurantOrders/${orderId}`);
      const rest = preROrd?.restaurantId ? await fsGet(env, `restaurants/${preROrd.restaurantId}`) : null;
      autoRider = await findAutoAssignRider(env, rest);
    }
  }

  const transaction = await fsBeginTransaction(env);
  try {
    const [rDoc, cDoc, aOrd] = await Promise.all([
      fsGetRaw(env, `restaurantOrders/${orderId}`, transaction),
      fsGetRaw(env, `customerOrders/${orderId}`, transaction),
      fsGet(env, `adminOrders/${orderId}`, transaction)
    ]);
    if (!rDoc) {
      await fsRollback(env, transaction);
      return json({ error: 'Order not found.' }, 404, request, env);
    }
    const rOrd = docToObj(rDoc);
    const cOrd = docToObj(cDoc);
    if ((role === 'restaurant' || role === 'kitchen') && rOrd.restaurantId !== claims.restaurantId) {
      await fsRollback(env, transaction);
      return json({ error: 'Forbidden: order belongs to another restaurant.' }, 403, request, env);
    }
    if (role === 'kitchen' && !['PREPARING', 'READY_FOR_PICKUP'].includes(nextStatus)) {
      await fsRollback(env, transaction);
      return json({ error: 'Forbidden: Kitchen KDS staff can only mark PREPARING or READY_FOR_PICKUP.' }, 403, request, env);
    }
    if (!isValidRestaurantTransition(rOrd.orderStatus, nextStatus)) {
      await fsRollback(env, transaction);
      return json({ error: `Invalid transition ${rOrd.orderStatus} -> ${nextStatus}` }, 400, request, env);
    }

    const nowIso = new Date().toISOString();
    let verifiedAutoRider = null;
    let verifiedAutoRiderRaw = null;
    if (nextStatus === 'READY_FOR_PICKUP' && autoRider) {
      const candUid = autoRider.riderUid || autoRider._id;
      const candRaw = candUid ? await fsGetRaw(env, `riderProfiles/${candUid}`, transaction) : null;
      const candProf = docToObj(candRaw);
      const isBusyInTx = Boolean(candProf?.activeOrderId && candProf.activeOrderId !== orderId);
      if (candRaw && candProf && candProf.approvalStatus === 'approved' && candProf.suspended !== true && candProf.availability !== false && !isBusyInTx) {
        verifiedAutoRider = { ...candProf, riderUid: candUid };
        verifiedAutoRiderRaw = candRaw;
      }
    }
    const effectiveStatus = (nextStatus === 'READY_FOR_PICKUP' && verifiedAutoRider) ? 'RIDER_ASSIGNED' : nextStatus;
    const assignedRiderUid = verifiedAutoRider ? verifiedAutoRider.riderUid : null;
    const assignedRiderName = verifiedAutoRider ? String(verifiedAutoRider.name || 'Rider') : null;
    const assignedRiderPhone = verifiedAutoRider ? sanitizePhoneForCall(verifiedAutoRider.phone || '') : null;

    let restoreResult = { writes: [], restoredInventory: false, walletRefundPaise: 0 };
    let autoRefundId = null;
    let autoRefundAmountPaise = 0;
    let autoRefundMode = null;
    let autoRefundStatus = null;
    let gatewayRefundId = null;
    let extraGatewayWalletCreditPaise = 0;

    if (nextStatus === 'REJECTED') {
      restoreResult = await buildOrderRestorationWrites({
        env, transaction, orderId, cOrd, rOrd, nowIso,
        refundReason: `Auto wallet refund for rejected Order #${orderId}`
      });

      const isOnlinePaid = Boolean(
        cOrd &&
        cOrd.paymentStatus === 'PAID' &&
        cOrd.paymentMethod === 'RAZORPAY' &&
        Number(cOrd.totalPaise || 0) > 0 &&
        !cOrd.refundId
      );

      if (isOnlinePaid) {
        const paidAmt = Math.round(Number(cOrd.totalPaise || 0));
        if (cOrd.razorpayPaymentId && isOnlinePaymentEnabled(env)) {
          const rzpRef = await createRazorpayRefund(env, {
            paymentId: cOrd.razorpayPaymentId,
            amountPaise: paidAmt,
            notes: { orderId, reason: 'Restaurant rejected order' }
          });
          gatewayRefundId = rzpRef.id || null;
          autoRefundMode = 'RAZORPAY';
          autoRefundStatus = 'PROCESSED';
        } else {
          extraGatewayWalletCreditPaise = paidAmt;
          autoRefundMode = 'WALLET';
          autoRefundStatus = 'PROCESSED';
        }
        autoRefundAmountPaise = paidAmt + restoreResult.walletRefundPaise;
        autoRefundId = generateSecureId('ref');
      } else if (restoreResult.walletRefundPaise > 0 && cOrd && !cOrd.refundId) {
        autoRefundAmountPaise = restoreResult.walletRefundPaise;
        autoRefundMode = 'WALLET';
        autoRefundStatus = 'PROCESSED';
        autoRefundId = generateSecureId('ref');
      }
    }

    const rPatch = { orderStatus: effectiveStatus, updatedAt: nowIso };
    if (prepMins !== null) rPatch.preparationEstimateMins = prepMins;
    if (nextStatus === 'PREPARING') rPatch.prepStartedAt = nowIso;
    if (nextStatus === 'READY_FOR_PICKUP') rPatch.readyAt = nowIso;
    if (restoreResult.restoredInventory) rPatch.inventoryRestored = true;

    const writes = [makePatchWrite(env, `restaurantOrders/${orderId}`, rPatch, { updateTime: rDoc.updateTime })];

    if (cOrd) {
      const cPatch = { orderStatus: effectiveStatus, updatedAt: nowIso };
      if (prepMins !== null) cPatch.preparationEstimateMins = prepMins;
      if (assignedRiderUid) { cPatch.assignedRiderUid = assignedRiderUid; cPatch.assignedRiderName = assignedRiderName; cPatch.assignedRiderPhone = assignedRiderPhone; }
      if (restoreResult.walletRefundPaise > 0 || extraGatewayWalletCreditPaise > 0) cPatch.walletRefunded = true;
      if (restoreResult.restoredInventory) cPatch.inventoryRestored = true;
      if (autoRefundId) {
        cPatch.paymentStatus = 'REFUNDED';
        cPatch.refundId = autoRefundId;
        cPatch.refundAmountPaise = autoRefundAmountPaise;
        cPatch.refundMode = autoRefundMode;
        cPatch.refundStatus = autoRefundStatus;
      }
      writes.push(makePatchWrite(env, `customerOrders/${orderId}`, cPatch, { updateTime: cDoc.updateTime }));
    }
    if (aOrd) {
      const aPatch = { orderStatus: effectiveStatus, updatedAt: nowIso };
      if (assignedRiderUid) aPatch.assignedRiderUid = assignedRiderUid;
      if (nextStatus === 'REJECTED') {
        aPatch.riderPayPaise = 0;
        aPatch.estimatedRiderPayPaise = 0;
      }
      if (autoRefundId) {
        aPatch.paymentStatus = 'REFUNDED';
        aPatch.refundId = autoRefundId;
        aPatch.refundAmountPaise = autoRefundAmountPaise;
        aPatch.refundMode = autoRefundMode;
        aPatch.refundStatus = autoRefundStatus;
      }
      writes.push(makePatchWrite(env, `adminOrders/${orderId}`, aPatch));
    }
    writes.push(...restoreResult.writes);

    if (nextStatus === 'REJECTED') {
      writes.push(makeDeleteWrite(env, `riderJobs/${orderId}`));
      if (extraGatewayWalletCreditPaise > 0 && cOrd?.customerUid) {
        const profDocEx = await fsGetRaw(env, `customerProfiles/${cOrd.customerUid}`, transaction);
        const profEx = profDocEx ? docToObj(profDocEx) : { uid: cOrd.customerUid, walletBalancePaise: 0, savedAddresses: [], favorites: [] };
        const nextBalEx = Math.max(0, Math.round(Number(profEx.walletBalancePaise || 0))) + extraGatewayWalletCreditPaise;
        const wIdEx = generateSecureId('wlt');
        const existingProfWriteIdx = writes.findIndex((w) => w.update?.name === fsDocName(env, `customerProfiles/${cOrd.customerUid}`));
        if (existingProfWriteIdx >= 0) {
          const prevFields = fromFsValue({ mapValue: { fields: writes[existingProfWriteIdx].update.fields } }) || {};
          const mergedBal = Math.max(0, Math.round(Number(prevFields.walletBalancePaise || 0))) + extraGatewayWalletCreditPaise;
          writes[existingProfWriteIdx] = makeUpdateWrite(
            env,
            `customerProfiles/${cOrd.customerUid}`,
            { ...prevFields, walletBalancePaise: mergedBal, updatedAt: nowIso },
            writes[existingProfWriteIdx].currentDocument
          );
          writes.push(makeUpdateWrite(env, `walletLedger/${wIdEx}`, {
            entryId: wIdEx, customerUid: cOrd.customerUid, type: 'REFUND_CREDIT',
            amountPaise: extraGatewayWalletCreditPaise, balanceAfterPaise: mergedBal,
            reason: `Auto refund for rejected paid Order #${orderId}`, orderId, createdAt: nowIso
          }));
        } else {
          writes.push(makeUpdateWrite(
            env,
            `customerProfiles/${cOrd.customerUid}`,
            { ...profEx, uid: cOrd.customerUid, walletBalancePaise: nextBalEx, updatedAt: nowIso },
            profDocEx ? { updateTime: profDocEx.updateTime } : { exists: false }
          ));
          writes.push(makeUpdateWrite(env, `walletLedger/${wIdEx}`, {
            entryId: wIdEx, customerUid: cOrd.customerUid, type: 'REFUND_CREDIT',
            amountPaise: extraGatewayWalletCreditPaise, balanceAfterPaise: nextBalEx,
            reason: `Auto refund for rejected paid Order #${orderId}`, orderId, createdAt: nowIso
          }));
        }
      }
      if (autoRefundId && cOrd?.customerUid) {
        writes.push(makeUpdateWrite(env, `refunds/${autoRefundId}`, {
          refundId: autoRefundId,
          orderId,
          customerUid: cOrd.customerUid,
          mode: autoRefundMode,
          amountPaise: autoRefundAmountPaise,
          reason: 'Automatic refund: Restaurant rejected order',
          gatewayRefundId,
          status: autoRefundStatus,
          createdBy: 'system_auto_reject',
          createdAt: nowIso
        }, { exists: false }));
      }
    }

    if (nextStatus === 'READY_FOR_PICKUP') {
      const restDoc = rOrd.restaurantId ? await fsGet(env, `restaurants/${rOrd.restaurantId}`, transaction) : null;
      writes.push(makeUpdateWrite(env, `riderJobs/${orderId}`, buildRiderJobDoc(orderId, { rOrd, cOrd, aOrd, rest: restDoc, nowIso, assignedRiderUid, assignedRiderName, assignedRiderPhone })));
      if (assignedRiderUid && verifiedAutoRiderRaw) {
        writes.push(makePatchWrite(env, `riderProfiles/${assignedRiderUid}`, { activeOrderId: orderId, updatedAt: nowIso }, { updateTime: verifiedAutoRiderRaw.updateTime }));
      }
    }
    if (cOrd?.customerUid) {
      writes.push(makeNotificationWrite(env, {
        targetUid: cOrd.customerUid, targetRole: 'customer',
        title: `Order #${orderId} ${effectiveStatus.replace(/_/g, ' ')}`,
        body: restoreResult.walletRefundPaise > 0
          ? `Order rejected by restaurant. ₹${(restoreResult.walletRefundPaise / 100).toFixed(2)} returned to your Swadzy Wallet.`
          : (verifiedAutoRider ? `Your food is ready and ${verifiedAutoRider.name} has been assigned!` : `Status updated to ${effectiveStatus.replace(/_/g, ' ')}.`),
        orderId, type: 'order'
      }));
    }
    if (assignedRiderUid) {
      writes.push(makeNotificationWrite(env, {
        targetUid: assignedRiderUid, targetRole: 'rider',
        title: 'Auto-Assigned Pickup Job', body: `Pick up Order #${orderId} from ${rOrd.restaurantName}.`, orderId, type: 'assignment'
      }));
    }

    await fsBatchWrite(env, writes.filter(Boolean), transaction);

    const statusPushTasks = [];
    if (cOrd?.customerUid) {
      statusPushTasks.push(dispatchFcmPushToUids(env, [cOrd.customerUid], {
        title: `Order #${orderId} ${effectiveStatus.replace(/_/g, ' ')}`,
        body: verifiedAutoRider ? `Your food is ready and ${verifiedAutoRider.name} is on the way!` : `Status updated to ${effectiveStatus.replace(/_/g, ' ')}.`,
        url: '/index.html',
        tag: `order-${orderId}`,
        data: { type: 'order', orderId, status: effectiveStatus }
      }));
    }
    if (assignedRiderUid) {
      statusPushTasks.push(dispatchFcmPushToUids(env, [assignedRiderUid], {
        title: 'New Delivery Assigned!',
        body: `Pick up Order #${orderId} from ${rOrd.restaurantName}.`,
        url: '/rider.html',
        tag: `rider-job-${orderId}`,
        data: { type: 'assignment', orderId }
      }));
    } else if (nextStatus === 'READY_FOR_PICKUP') {
      const onlineRiderUids = await getOnlineRiderUids(env);
      if (onlineRiderUids.length) {
        statusPushTasks.push(dispatchFcmPushToUids(env, onlineRiderUids, {
          title: 'New Pickup Job Ready!',
          body: `Order #${orderId} at ${rOrd.restaurantName} is ready for pickup.`,
          url: '/rider.html',
          tag: `rider-open-${orderId}`,
          data: { type: 'open_job', orderId }
        }));
      }
    }
    if (statusPushTasks.length) {
      const awaitedPush = schedulePush(ctx, Promise.all(statusPushTasks));
      if (awaitedPush) await awaitedPush;
    }

    return json({
      ok: true, orderId, orderStatus: effectiveStatus,
      autoAssignedRiderUid: assignedRiderUid,
      walletRefundedPaise: restoreResult.walletRefundPaise + extraGatewayWalletCreditPaise,
      refundId: autoRefundId,
      refundAmountPaise: autoRefundAmountPaise,
      refundMode: autoRefundMode,
      refundStatus: autoRefundStatus,
      inventoryRestored: restoreResult.restoredInventory
    }, 200, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Order status was updated concurrently. Please refresh.' }, 409, request, env);
    throw err;
  }
}

async function handleKitchenPriority(request, env) {
  const { role, claims } = await requireAuth(request, env, ['restaurant', 'kitchen', 'superadmin']);
  const b = await readJsonBody(request);
  const orderId = assertValidDocId(b.orderId, 'orderId');
  const priority = String(b.priority || 'HIGH').toUpperCase() === 'HIGH' ? 'HIGH' : 'NORMAL';
  const rOrd = await fsGet(env, `restaurantOrders/${orderId}`);
  if (!rOrd) return json({ error: 'Order not found.' }, 404, request, env);
  if ((role === 'restaurant' || role === 'kitchen') && rOrd.restaurantId !== claims.restaurantId) {
    return json({ error: 'Forbidden.' }, 403, request, env);
  }
  if (TERMINAL_ORDER_STATES.includes(rOrd.orderStatus) || rOrd.orderStatus === 'OUT_FOR_DELIVERY') {
    return json({ error: `Cannot change kitchen priority once order is ${rOrd.orderStatus}.` }, 409, request, env);
  }
  await fsBatchWrite(env, [makePatchWrite(env, `restaurantOrders/${orderId}`, { priority, updatedAt: new Date().toISOString() })]);
  return json({ ok: true, orderId, priority }, 200, request, env);
}

async function handleKitchenDelay(request, env, ctx = null) {
  const { role, claims } = await requireAuth(request, env, ['restaurant', 'kitchen', 'superadmin']);
  const b = await readJsonBody(request);
  const orderId = assertValidDocId(b.orderId, 'orderId');
  const rawExtra = b.extraMins !== undefined && b.extraMins !== null ? Math.round(Number(b.extraMins)) : 10;
  const extraMins = Number.isFinite(rawExtra) ? Math.max(5, Math.min(60, rawExtra)) : 10;
  const note = String(b.note || `Kitchen running ~${extraMins} mins behind`).slice(0, 200);
  const [rOrd, cOrd] = await Promise.all([
    fsGet(env, `restaurantOrders/${orderId}`),
    fsGet(env, `customerOrders/${orderId}`)
  ]);
  if (!rOrd) return json({ error: 'Order not found.' }, 404, request, env);
  if ((role === 'restaurant' || role === 'kitchen') && rOrd.restaurantId !== claims.restaurantId) {
    return json({ error: 'Forbidden.' }, 403, request, env);
  }
  if (TERMINAL_ORDER_STATES.includes(rOrd.orderStatus) || rOrd.orderStatus === 'OUT_FOR_DELIVERY') {
    return json({ error: `Cannot send kitchen delay alert once order is ${rOrd.orderStatus}.` }, 409, request, env);
  }
  const nowIso = new Date().toISOString();
  const nextPrep = Math.min(240, Number(rOrd.preparationEstimateMins || 20) + extraMins);
  const writes = [
    makePatchWrite(env, `restaurantOrders/${orderId}`, { delayNotified: true, delayNote: note, preparationEstimateMins: nextPrep, updatedAt: nowIso }),
    ...(cOrd ? [makePatchWrite(env, `customerOrders/${orderId}`, { delayNote: note, preparationEstimateMins: nextPrep, updatedAt: nowIso })] : []),
    ...(cOrd?.customerUid ? [makeNotificationWrite(env, { targetUid: cOrd.customerUid, targetRole: 'customer', title: `Order #${orderId} Delay Update`, body: note, orderId, type: 'delay' })] : []),
    makeNotificationWrite(env, { targetUid: 'superadmin_primary', targetRole: 'superadmin', title: `Kitchen Delay #${orderId}`, body: `${rOrd.restaurantName}: ${note}`, orderId, type: 'delay' })
  ].filter(Boolean);
  await fsBatchWrite(env, writes);
  const dTasks = [
    dispatchFcmPushToUids(env, ['superadmin_primary'], {
      title: `Kitchen Delay #${orderId}`,
      body: `${rOrd.restaurantName}: ${note}`,
      url: '/admin.html',
      tag: `delay-${orderId}`,
      data: { type: 'delay', orderId }
    }),
    ...(cOrd?.customerUid ? [dispatchFcmPushToUids(env, [cOrd.customerUid], {
      title: `Order #${orderId} Delay Update`,
      body: note,
      url: '/index.html',
      tag: `order-${orderId}`,
      data: { type: 'delay', orderId }
    })] : [])
  ];
  const dp = schedulePush(ctx, Promise.all(dTasks));
  if (dp) await dp;
  return json({ ok: true, orderId, preparationEstimateMins: nextPrep }, 200, request, env);
}

async function handleOrderCancel(request, env, ctx = null) {
  const { uid, role } = await requireAuth(request, env, ['customer', 'superadmin']);
  const body = await readJsonBody(request);
  const orderId = assertValidDocId(body.orderId, 'orderId');
  const reason = String(body.reason || 'Cancelled').trim().slice(0, 200);

  const transaction = await fsBeginTransaction(env);
  try {
    const [cDoc, rDoc, aOrd, jobDoc] = await Promise.all([
      fsGetRaw(env, `customerOrders/${orderId}`, transaction),
      fsGetRaw(env, `restaurantOrders/${orderId}`, transaction),
      fsGet(env, `adminOrders/${orderId}`, transaction),
      fsGetRaw(env, `riderJobs/${orderId}`, transaction)
    ]);
    const cOrd = docToObj(cDoc);
    const rOrd = docToObj(rDoc);
    const job = docToObj(jobDoc);
    if (!cOrd && !aOrd && !rOrd) {
      await fsRollback(env, transaction);
      return json({ error: 'Order not found.' }, 404, request, env);
    }

    const currentStatus = cOrd?.orderStatus || aOrd?.orderStatus || rOrd?.orderStatus;
    if (TERMINAL_ORDER_STATES.includes(currentStatus)) {
      await fsRollback(env, transaction);
      return json({ error: `Order cannot be cancelled once ${currentStatus}.` }, 409, request, env);
    }

    if (role === 'customer') {
      if (!cOrd || cOrd.customerUid !== uid) {
        await fsRollback(env, transaction);
        return json({ error: 'Forbidden.' }, 403, request, env);
      }
      if (!['PLACED', 'ACCEPTED', 'PAYMENT_PENDING'].includes(cOrd.orderStatus)) {
        await fsRollback(env, transaction);
        return json({ error: 'Order can no longer be cancelled after preparation starts.' }, 400, request, env);
      }
    }

    const assignedRiderUid = job?.assignedRiderUid || cOrd?.assignedRiderUid || aOrd?.assignedRiderUid || null;
    const assignedRiderDoc = assignedRiderUid ? await fsGetRaw(env, `riderProfiles/${assignedRiderUid}`, transaction) : null;
    const assignedRider = docToObj(assignedRiderDoc);

    const nowIso = new Date().toISOString();
    const restoreResult = await buildOrderRestorationWrites({
      env, transaction, orderId, cOrd, rOrd, nowIso,
      refundReason: `Auto wallet refund for cancelled Order #${orderId}`
    });

    const patch = { orderStatus: 'CANCELLED', cancellationReason: reason, cancelledByRole: role, updatedAt: nowIso };
    const writes = [];
    if (cOrd) {
      writes.push(makePatchWrite(
        env,
        `customerOrders/${orderId}`,
        {
          ...patch,
          ...(restoreResult.walletRefundPaise > 0 ? { walletRefunded: true } : {}),
          ...(restoreResult.restoredInventory ? { inventoryRestored: true } : {})
        },
        { updateTime: cDoc.updateTime }
      ));
    }
    if (rOrd) {
      writes.push(makePatchWrite(
        env,
        `restaurantOrders/${orderId}`,
        { ...patch, ...(restoreResult.restoredInventory ? { inventoryRestored: true } : {}) },
        { updateTime: rDoc.updateTime }
      ));
    }
    if (aOrd) writes.push(makePatchWrite(env, `adminOrders/${orderId}`, patch));
    writes.push(makeDeleteWrite(env, `riderJobs/${orderId}`));
    writes.push(makeDeleteWrite(env, `riderLocations/${orderId}`));
    // BUG-01 FIX: Release assigned rider's activeOrderId so they are not permanently locked out of auto-assignment
    if (assignedRiderDoc && assignedRider?.activeOrderId === orderId) {
      writes.push(makePatchWrite(env, `riderProfiles/${assignedRiderUid}`, { activeOrderId: null, updatedAt: nowIso }, { updateTime: assignedRiderDoc.updateTime }));
    }
    if (assignedRiderUid) {
      writes.push(makeNotificationWrite(env, {
        targetUid: assignedRiderUid, targetRole: 'rider',
        title: `Order #${orderId} Cancelled`,
        body: `Delivery for Order #${orderId} was cancelled (${reason}). You are free for new jobs.`,
        orderId, type: 'cancel'
      }));
    }
    writes.push(...restoreResult.writes);

    if (cOrd?.customerUid) {
      writes.push(makeNotificationWrite(env, {
        targetUid: cOrd.customerUid, targetRole: 'customer',
        title: `Order #${orderId} Cancelled`,
        body: restoreResult.walletRefundPaise > 0 ? `${reason}. ₹${(restoreResult.walletRefundPaise / 100).toFixed(2)} returned to Swadzy Wallet.` : reason,
        orderId, type: 'cancel'
      }));
    }
    if (role === 'superadmin') {
      writes.push(makeAuditWrite(env, { actorUid: uid, actorRole: role, action: 'ORDER_CANCELLED', targetId: orderId, details: reason }));
    }

    await fsBatchWrite(env, writes.filter(Boolean), transaction);
    const cancelPushes = [];
    if (cOrd?.customerUid) {
      cancelPushes.push(dispatchFcmPushToUids(env, [cOrd.customerUid], {
        title: `Order #${orderId} Cancelled`,
        body: reason,
        url: '/index.html',
        tag: `order-${orderId}`,
        data: { type: 'cancel', orderId }
      }));
    }
    if (assignedRiderUid) {
      cancelPushes.push(dispatchFcmPushToUids(env, [assignedRiderUid], {
        title: `Order #${orderId} Cancelled`,
        body: `Assigned order #${orderId} cancelled (${reason}).`,
        url: '/rider.html',
        tag: `rider-cancel-${orderId}`,
        data: { type: 'cancel', orderId }
      }));
    }
    if (cancelPushes.length) {
      const p = schedulePush(ctx, Promise.all(cancelPushes));
      if (p) await p;
    }
    return json({
      ok: true, orderId, orderStatus: 'CANCELLED',
      walletRefundedPaise: restoreResult.walletRefundPaise,
      inventoryRestored: restoreResult.restoredInventory
    }, 200, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Order was modified concurrently. Please refresh.' }, 409, request, env);
    throw err;
  }
}

async function handleRiderAvailability(request, env) {
  const { uid } = await requireAuth(request, env, ['rider']);
  const b = await readJsonBody(request);
  const existing = await fsGet(env, `riderProfiles/${uid}`);
  if (!existing) return json({ error: 'Rider profile not found.' }, 404, request, env);
  if (existing.suspended === true || existing.approvalStatus !== 'approved') {
    return json({ error: 'Account is suspended or pending approval.' }, 403, request, env);
  }
  const availability = typeof b.availability === 'boolean' ? b.availability : !existing.availability;
  const patch = { availability, updatedAt: new Date().toISOString() };
  const rLat = parseOptionalCoord(b.lat, -90, 90);
  const rLng = parseOptionalCoord(b.lng, -180, 180);
  if (rLat !== null && rLng !== null) {
    patch.lastLat = rLat;
    patch.lastLng = rLng;
  }
  await fsBatchWrite(env, [makePatchWrite(env, `riderProfiles/${uid}`, patch)]);
  return json({ ok: true, availability }, 200, request, env);
}

async function handleRiderClaim(request, env, ctx = null) {
  const { uid } = await requireAuth(request, env, ['rider']);
  const body = await readJsonBody(request);
  const orderId = assertValidDocId(body.orderId, 'orderId');
  const transaction = await fsBeginTransaction(env);

  try {
    const [jobDoc, riderDoc, cDoc, rOrd, aOrd] = await Promise.all([
      fsGetRaw(env, `riderJobs/${orderId}`, transaction),
      fsGetRaw(env, `riderProfiles/${uid}`, transaction),
      fsGetRaw(env, `customerOrders/${orderId}`, transaction),
      fsGet(env, `restaurantOrders/${orderId}`, transaction),
      fsGet(env, `adminOrders/${orderId}`, transaction)
    ]);
    const riderProf = docToObj(riderDoc);
    const cOrd = docToObj(cDoc);

    // QA-HIGH-03 FIX: Verify rider account approval and active status server-side
    if (riderProf && (riderProf.suspended === true || riderProf.approvalStatus !== 'approved')) {
      await fsRollback(env, transaction);
      return json({ error: 'Your rider account is suspended or pending approval.' }, 403, request, env);
    }

    if (!jobDoc) {
      await fsRollback(env, transaction);
      return json({ error: 'Job not found.' }, 404, request, env);
    }
    const job = docToObj(jobDoc);

    if (job.assignedRiderUid || job.orderStatus !== 'READY_FOR_PICKUP') {
      await fsRollback(env, transaction);
      return json({ error: 'Job already claimed by another rider.' }, 409, request, env);
    }
    if (cOrd && TERMINAL_ORDER_STATES.includes(cOrd.orderStatus)) {
      await fsRollback(env, transaction);
      return json({ error: `Order is already ${cOrd.orderStatus}.` }, 409, request, env);
    }

    const nowIso = new Date().toISOString();
    const riderName = String(riderProf?.name || 'Rider');
    const riderPhone = sanitizePhoneForCall(riderProf?.phone || '');
    const updatedJob = { ...job, assignedRiderUid: uid, assignedRiderName: riderName, assignedRiderPhone: riderPhone, orderStatus: 'RIDER_ASSIGNED', updatedAt: nowIso };
    const writes = [{
      update: { name: jobDoc.name, fields: toFsFields(updatedJob) },
      currentDocument: { updateTime: jobDoc.updateTime }
    }];
    if (riderDoc) {
      writes.push(makePatchWrite(env, `riderProfiles/${uid}`, { activeOrderId: orderId, updatedAt: nowIso }, { updateTime: riderDoc.updateTime }));
    }
    if (cDoc) writes.push(makePatchWrite(env, `customerOrders/${orderId}`, { orderStatus: 'RIDER_ASSIGNED', assignedRiderUid: uid, assignedRiderName: riderName, assignedRiderPhone: riderPhone, updatedAt: nowIso }, { updateTime: cDoc.updateTime }));
    if (rOrd) writes.push(makePatchWrite(env, `restaurantOrders/${orderId}`, { orderStatus: 'RIDER_ASSIGNED', assignedRiderName: riderName, assignedRiderPhone: riderPhone, updatedAt: nowIso }));
    if (aOrd) writes.push(makePatchWrite(env, `adminOrders/${orderId}`, { orderStatus: 'RIDER_ASSIGNED', assignedRiderUid: uid, updatedAt: nowIso }));
    if (cOrd?.customerUid) {
      writes.push(makeNotificationWrite(env, { targetUid: cOrd.customerUid, targetRole: 'customer', title: 'Rider Assigned!', body: `A rider has accepted Order #${orderId} and is heading to the restaurant.`, orderId, type: 'order' }));
    }

    await fsBatchWrite(env, writes.filter(Boolean), transaction);
    if (cOrd?.customerUid) {
      const p = schedulePush(ctx, dispatchFcmPushToUids(env, [cOrd.customerUid], {
        title: 'Rider Assigned!',
        body: `${riderName} accepted Order #${orderId} and is heading to the restaurant.`,
        url: '/index.html',
        tag: `order-${orderId}`,
        data: { type: 'order', orderId, status: 'RIDER_ASSIGNED' }
      }));
      if (p) await p;
    }
    return json({ ok: true, orderId, assignedRiderUid: uid }, 200, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Another rider claimed this job first.' }, 409, request, env);
    throw err;
  }
}

async function handleRiderReject(request, env) {
  const { uid } = await requireAuth(request, env, ['rider']);
  const body = await readJsonBody(request);
  const orderId = assertValidDocId(body.orderId, 'orderId');
  const transaction = await fsBeginTransaction(env);

  try {
    const [jobDoc, cOrd, rOrd, aOrd, riderProf] = await Promise.all([
      fsGetRaw(env, `riderJobs/${orderId}`, transaction),
      fsGet(env, `customerOrders/${orderId}`, transaction),
      fsGet(env, `restaurantOrders/${orderId}`, transaction),
      fsGet(env, `adminOrders/${orderId}`, transaction),
      fsGet(env, `riderProfiles/${uid}`, transaction)
    ]);

    if (!jobDoc) {
      await fsRollback(env, transaction);
      return json({ error: 'Job not found.' }, 404, request, env);
    }
    const job = docToObj(jobDoc);

    if (job.assignedRiderUid && job.assignedRiderUid !== uid) {
      await fsRollback(env, transaction);
      return json({ error: 'Job already assigned to another rider.' }, 409, request, env);
    }
    if (!['READY_FOR_PICKUP', 'RIDER_ASSIGNED'].includes(job.orderStatus)) {
      await fsRollback(env, transaction);
      return json({ error: `Cannot reject or release job once ${job.orderStatus}.` }, 400, request, env);
    }

    const rejected = Array.isArray(job.rejectedByUids) ? [...new Set([...job.rejectedByUids, uid])] : [uid];
    const nowIso = new Date().toISOString();
    const isReleasing = job.assignedRiderUid === uid && job.orderStatus === 'RIDER_ASSIGNED';
    const patch = isReleasing
      ? { assignedRiderUid: null, assignedRiderName: null, assignedRiderPhone: null, orderStatus: 'READY_FOR_PICKUP', rejectedByUids: rejected, updatedAt: nowIso }
      : { rejectedByUids: rejected, updatedAt: nowIso };

    const writes = [makePatchWrite(env, `riderJobs/${orderId}`, patch, { updateTime: jobDoc.updateTime })];
    if (isReleasing) {
      if (cOrd) writes.push(makePatchWrite(env, `customerOrders/${orderId}`, { orderStatus: 'READY_FOR_PICKUP', assignedRiderUid: null, assignedRiderName: null, assignedRiderPhone: null, updatedAt: nowIso }));
      if (rOrd) writes.push(makePatchWrite(env, `restaurantOrders/${orderId}`, { orderStatus: 'READY_FOR_PICKUP', updatedAt: nowIso }));
      if (aOrd) writes.push(makePatchWrite(env, `adminOrders/${orderId}`, { orderStatus: 'READY_FOR_PICKUP', assignedRiderUid: null, updatedAt: nowIso }));
    }
    if (riderProf) {
      writes.push(makePatchWrite(env, `riderProfiles/${uid}`, { rejectedCount: Number(riderProf.rejectedCount || 0) + 1, ...(isReleasing ? { activeOrderId: null } : {}), updatedAt: nowIso }));
    }

    await fsBatchWrite(env, writes, transaction);
    return json({ ok: true, orderId, rejected: true }, 200, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Job state changed concurrently. Please refresh.' }, 409, request, env);
    throw err;
  }
}

async function handleRiderPickup(request, env, ctx = null) {
  const { uid } = await requireAuth(request, env, ['rider']);
  const body = await readJsonBody(request);
  const orderId = assertValidDocId(body.orderId, 'orderId');
  const providedOtp = String(body.pickupOtp || '').trim();
  if (!providedOtp) return json({ error: 'Pickup OTP is required.' }, 400, request, env);

  const transaction = await fsBeginTransaction(env);
  try {
    const [jobDoc, rDoc, cDoc, aOrd] = await Promise.all([
      fsGetRaw(env, `riderJobs/${orderId}`, transaction),
      fsGetRaw(env, `restaurantOrders/${orderId}`, transaction),
      fsGetRaw(env, `customerOrders/${orderId}`, transaction),
      fsGet(env, `adminOrders/${orderId}`, transaction)
    ]);
    const job = jobDoc ? docToObj(jobDoc) : null;
    const rOrd = rDoc ? docToObj(rDoc) : null;
    const cOrd = cDoc ? docToObj(cDoc) : null;
    if (!job || job.assignedRiderUid !== uid) {
      await fsRollback(env, transaction);
      return json({ error: 'Job not assigned to you.' }, 403, request, env);
    }
    if (job.orderStatus !== 'RIDER_ASSIGNED') {
      await fsRollback(env, transaction);
      return json({ error: 'Order is not ready for pickup confirmation.' }, 400, request, env);
    }
    if ((cOrd && TERMINAL_ORDER_STATES.includes(cOrd.orderStatus)) || (rOrd && TERMINAL_ORDER_STATES.includes(rOrd.orderStatus))) {
      await fsRollback(env, transaction);
      return json({ error: 'Order has already been cancelled or completed.' }, 409, request, env);
    }
    if (!rOrd || !rOrd.pickupOtp) {
      await fsRollback(env, transaction);
      return json({ error: 'Pickup OTP missing on order record. Contact support.' }, 409, request, env);
    }
    if (rOrd.pickupOtpUsed === true) {
      await fsRollback(env, transaction);
      return json({ error: 'Pickup OTP has already been used.' }, 409, request, env);
    }
    if (rOrd.pickupOtpExpiresAtMs && Date.now() > Number(rOrd.pickupOtpExpiresAtMs)) {
      await fsRollback(env, transaction);
      return json({ error: 'Pickup OTP has expired. Contact Super Admin.' }, 400, request, env);
    }
    const attempts = Number(rOrd.pickupOtpAttempts || 0);
    if (attempts >= MAX_OTP_ATTEMPTS) {
      await fsRollback(env, transaction);
      return json({ error: 'Too many invalid Pickup OTP attempts. Contact Super Admin.' }, 429, request, env);
    }

    if (!timingSafeEqualStr(providedOtp, String(rOrd.pickupOtp))) {
      const nextAttempts = attempts + 1;
      await fsBatchWrite(env, [
        makePatchWrite(env, `restaurantOrders/${orderId}`, { pickupOtpAttempts: nextAttempts, updatedAt: new Date().toISOString() }, { updateTime: rDoc.updateTime })
      ], transaction);
      const left = Math.max(0, MAX_OTP_ATTEMPTS - nextAttempts);
      return json({ error: left > 0 ? `Invalid Pickup OTP (${left} attempt(s) left).` : 'Too many invalid Pickup OTP attempts. Contact Super Admin.' }, left > 0 ? 400 : 429, request, env);
    }

    const nowIso = new Date().toISOString();
    const writes = [
      makePatchWrite(env, `riderJobs/${orderId}`, { orderStatus: 'OUT_FOR_DELIVERY', pickedUpAt: nowIso, updatedAt: nowIso }, { updateTime: jobDoc.updateTime }),
      makePatchWrite(env, `restaurantOrders/${orderId}`, { orderStatus: 'OUT_FOR_DELIVERY', pickupOtpUsed: true, updatedAt: nowIso }, { updateTime: rDoc.updateTime })
    ];
    if (cDoc) writes.push(makePatchWrite(env, `customerOrders/${orderId}`, { orderStatus: 'OUT_FOR_DELIVERY', updatedAt: nowIso }, { updateTime: cDoc.updateTime }));
    if (aOrd) writes.push(makePatchWrite(env, `adminOrders/${orderId}`, { orderStatus: 'OUT_FOR_DELIVERY', updatedAt: nowIso }));
    if (cOrd?.customerUid) {
      writes.push(makeNotificationWrite(env, { targetUid: cOrd.customerUid, targetRole: 'customer', title: 'Out for Delivery!', body: `Order #${orderId} has been picked up and is on its way.`, orderId, type: 'order' }));
    }

    await fsBatchWrite(env, writes.filter(Boolean), transaction);
    if (cOrd?.customerUid) {
      const p = schedulePush(ctx, dispatchFcmPushToUids(env, [cOrd.customerUid], {
        title: 'Out for Delivery!',
        body: `Order #${orderId} has been picked up and is on its way.`,
        url: '/index.html',
        tag: `order-${orderId}`,
        data: { type: 'order', orderId, status: 'OUT_FOR_DELIVERY' }
      }));
      if (p) await p;
    }
    return json({ ok: true, orderId, orderStatus: 'OUT_FOR_DELIVERY' }, 200, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Pickup already confirmed or order cancelled concurrently. Please refresh.' }, 409, request, env);
    throw err;
  }
}

async function handleRiderDeliver(request, env, ctx = null) {
  const { uid } = await requireAuth(request, env, ['rider']);
  const body = await readJsonBody(request);
  const orderId = assertValidDocId(body.orderId, 'orderId');
  const providedOtp = String(body.deliveryOtp || '').trim();
  const codCollected = Boolean(body.codCollected);
  if (!providedOtp) return json({ error: 'Customer Delivery OTP is required.' }, 400, request, env);

  const transaction = await fsBeginTransaction(env);
  try {
    const [jobDoc, cDoc, rOrd, aOrd, riderDoc] = await Promise.all([
      fsGetRaw(env, `riderJobs/${orderId}`, transaction),
      fsGetRaw(env, `customerOrders/${orderId}`, transaction),
      fsGet(env, `restaurantOrders/${orderId}`, transaction),
      fsGet(env, `adminOrders/${orderId}`, transaction),
      fsGetRaw(env, `riderProfiles/${uid}`, transaction)
    ]);
    const job = jobDoc ? docToObj(jobDoc) : null;
    const cOrd = cDoc ? docToObj(cDoc) : null;
    const riderProf = riderDoc ? docToObj(riderDoc) : null;

    if (!job || job.assignedRiderUid !== uid) {
      await fsRollback(env, transaction);
      return json({ error: 'Job not assigned to you.' }, 403, request, env);
    }
    if (job.orderStatus !== 'OUT_FOR_DELIVERY') {
      await fsRollback(env, transaction);
      return json({ error: 'Confirm pickup before marking delivered.' }, 400, request, env);
    }
    if (!cOrd || !cOrd.deliveryOtp) {
      await fsRollback(env, transaction);
      return json({ error: 'Customer Delivery OTP missing on order record. Contact support.' }, 409, request, env);
    }
    if (cOrd.deliveryOtpUsed === true) {
      await fsRollback(env, transaction);
      return json({ error: 'Delivery OTP has already been used.' }, 409, request, env);
    }
    if (cOrd.deliveryOtpExpiresAtMs && Date.now() > Number(cOrd.deliveryOtpExpiresAtMs)) {
      await fsRollback(env, transaction);
      return json({ error: 'Delivery OTP has expired. Contact Super Admin.' }, 400, request, env);
    }
    const attempts = Number(cOrd.deliveryOtpAttempts || 0);
    if (attempts >= MAX_OTP_ATTEMPTS) {
      await fsRollback(env, transaction);
      return json({ error: 'Too many invalid Delivery OTP attempts. Contact Super Admin.' }, 429, request, env);
    }

    if (!timingSafeEqualStr(providedOtp, String(cOrd.deliveryOtp))) {
      const nextAttempts = attempts + 1;
      await fsBatchWrite(env, [
        makePatchWrite(env, `customerOrders/${orderId}`, { deliveryOtpAttempts: nextAttempts, updatedAt: new Date().toISOString() }, { updateTime: cDoc.updateTime })
      ], transaction);
      const left = Math.max(0, MAX_OTP_ATTEMPTS - nextAttempts);
      return json({ error: left > 0 ? `Invalid Customer Delivery OTP (${left} attempt(s) left).` : 'Too many invalid Delivery OTP attempts. Contact Super Admin.' }, left > 0 ? 400 : 429, request, env);
    }

    if (job.amountToCollectPaise > 0 && !codCollected) {
      await fsRollback(env, transaction);
      return json({ error: 'Please confirm COD cash collected before completing delivery.' }, 400, request, env);
    }

    const nowIso = new Date().toISOString();
    const payStatus = job.amountToCollectPaise > 0 ? 'COD_COLLECTED' : (cOrd.paymentStatus || 'PAID');
    const riderPayPaise = Math.max(0, Math.round(Number(job.riderPayPaise ?? aOrd?.estimatedRiderPayPaise ?? 2500)));

    const writes = [
      makePatchWrite(env, `riderJobs/${orderId}`, { orderStatus: 'DELIVERED', codCollected, riderPayPaise, deliveredAt: nowIso, updatedAt: nowIso }, { updateTime: jobDoc.updateTime }),
      makePatchWrite(env, `customerOrders/${orderId}`, {
        orderStatus: 'DELIVERED', paymentStatus: payStatus, deliveryOtpUsed: true,
        deliveryProofStatus: 'OTP_VERIFIED', deliveredAt: nowIso, updatedAt: nowIso
      }, { updateTime: cDoc.updateTime }),
      makeDeleteWrite(env, `riderLocations/${orderId}`)
    ];
    if (rOrd) writes.push(makePatchWrite(env, `restaurantOrders/${orderId}`, { orderStatus: 'DELIVERED', updatedAt: nowIso }));
    if (aOrd) writes.push(makePatchWrite(env, `adminOrders/${orderId}`, { orderStatus: 'DELIVERED', paymentStatus: payStatus, riderPayPaise, updatedAt: nowIso }));
    if (riderProf) {
      const nextHolding = Math.max(0, Math.round(Number(riderProf.codHoldingPaise || 0))) + (job.amountToCollectPaise > 0 ? job.amountToCollectPaise : 0);
      writes.push(makePatchWrite(env, `riderProfiles/${uid}`, {
        completedDeliveries: Number(riderProf.completedDeliveries || 0) + 1,
        totalEarningsPaise: Math.max(0, Math.round(Number(riderProf.totalEarningsPaise || 0))) + riderPayPaise,
        codHoldingPaise: nextHolding,
        activeOrderId: null,
        updatedAt: nowIso
      }, { updateTime: riderDoc.updateTime }));
      if (job.amountToCollectPaise > 0) {
        const codId = generateSecureId('cod');
        writes.push(makeUpdateWrite(env, `codLedger/${codId}`, {
          entryId: codId, riderUid: uid, orderId, type: 'COD_COLLECTED',
          amountPaise: job.amountToCollectPaise, balanceAfterPaise: nextHolding,
          note: `Collected for Order #${orderId}`, createdAt: nowIso
        }));
      }
    }
    if (cOrd.customerUid) {
      writes.push(makeNotificationWrite(env, { targetUid: cOrd.customerUid, targetRole: 'customer', title: 'Order Delivered!', body: `Enjoy your meal from ${cOrd.restaurantName}! Rate your order anytime.`, orderId, type: 'order' }));
    }

    await fsBatchWrite(env, writes.filter(Boolean), transaction);
    if (cOrd.customerUid) {
      const p = schedulePush(ctx, dispatchFcmPushToUids(env, [cOrd.customerUid], {
        title: 'Order Delivered!',
        body: `Enjoy your meal from ${cOrd.restaurantName}!`,
        url: '/index.html',
        tag: `order-${orderId}`,
        data: { type: 'order', orderId, status: 'DELIVERED' }
      }));
      if (p) await p;
    }
    return json({ ok: true, orderId, orderStatus: 'DELIVERED', paymentStatus: payStatus, riderPayPaise }, 200, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Delivery already completed concurrently. Please refresh.' }, 409, request, env);
    throw err;
  }
}

async function handleRiderLocation(request, env) {
  const { uid } = await requireAuth(request, env, ['rider']);
  const b = await readJsonBody(request);
  const orderId = assertValidDocId(b.orderId, 'orderId');
  const lat = parseOptionalCoord(b.lat, -90, 90);
  const lng = parseOptionalCoord(b.lng, -180, 180);
  if (lat === null || lng === null) {
    return json({ error: 'Valid GPS coordinates are required.' }, 400, request, env);
  }

  const [job, cOrd] = await Promise.all([
    fsGet(env, `riderJobs/${orderId}`),
    fsGet(env, `customerOrders/${orderId}`)
  ]);
  if (!job || job.assignedRiderUid !== uid) return json({ error: 'Job not assigned to you.' }, 403, request, env);
  if (!['RIDER_ASSIGNED', 'OUT_FOR_DELIVERY'].includes(job.orderStatus)) {
    return json({ error: 'Location sharing is only active during assigned delivery.' }, 400, request, env);
  }

  const doc = {
    orderId, riderUid: uid, customerUid: cOrd?.customerUid || '',
    lat, lng, accuracyMeters: Math.max(0, Math.round(Number(b.accuracyMeters || 15))),
    active: b.active !== false, timestampMs: Date.now()
  };
  await fsBatchWrite(env, [
    makeUpdateWrite(env, `riderLocations/${orderId}`, doc),
    makePatchWrite(env, `riderProfiles/${uid}`, { lastLat: lat, lastLng: lng, updatedAt: new Date().toISOString() })
  ]);
  return json({ ok: true, location: doc }, 200, request, env);
}

async function handleCreateReview(request, env) {
  const { uid, claims } = await requireAuth(request, env, ['customer']);
  assertVerifiedCustomerForCommerce(claims, 'customer');
  const b = await readJsonBody(request);
  const orderId = assertValidDocId(b.orderId, 'orderId');
  const rating = Math.round(Number(b.rating));
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return json({ error: 'Rating must be an integer between 1 and 5.' }, 400, request, env);
  }
  const comment = String(b.comment || '').trim().slice(0, 500);

  const transaction = await fsBeginTransaction(env);
  try {
    const [cOrd, existingRev] = await Promise.all([
      fsGet(env, `customerOrders/${orderId}`, transaction),
      fsGet(env, `reviews/rev_${orderId}`, transaction)
    ]);
    if (!cOrd) {
      await fsRollback(env, transaction);
      return json({ error: 'Order not found.' }, 404, request, env);
    }
    if (cOrd.customerUid !== uid) {
      await fsRollback(env, transaction);
      return json({ error: 'Forbidden.' }, 403, request, env);
    }
    if (cOrd.orderStatus !== 'DELIVERED') {
      await fsRollback(env, transaction);
      return json({ error: 'You can rate an order only after delivery is completed.' }, 400, request, env);
    }
    if (existingRev) {
      await fsRollback(env, transaction);
      return json({ error: 'You have already rated this order.' }, 409, request, env);
    }

    const restRaw = cOrd.restaurantId ? await fsGetRaw(env, `restaurants/${cOrd.restaurantId}`, transaction) : null;
    const rest = docToObj(restRaw);
    const reviewId = `rev_${orderId}`;
    const nowIso = new Date().toISOString();
    const customerName = String(b.customerName || claims.name || (claims.email ? claims.email.split('@')[0] : 'Customer')).trim().slice(0, 60);
    const revDoc = {
      reviewId, orderId, customerUid: uid, customerName,
      restaurantId: cOrd.restaurantId, rating, comment, createdAt: nowIso
    };

    const writes = [makeUpdateWrite(env, `reviews/${reviewId}`, revDoc, { exists: false })];
    if (restRaw && rest) {
      const prevCount = Math.max(0, Number(rest.ratingCount || 0));
      const prevAvg = Number(rest.ratingAvg || 4.5);
      const nextCount = prevCount + 1;
      const nextAvg = Number((((prevAvg * prevCount) + rating) / nextCount).toFixed(2));
      writes.push(makePatchWrite(
        env,
        `restaurants/${cOrd.restaurantId}`,
        { ratingAvg: nextAvg, ratingCount: nextCount, updatedAt: nowIso },
        { updateTime: restRaw.updateTime }
      ));
    }

    await fsBatchWrite(env, writes, transaction);
    return json({ ok: true, reviewId }, 201, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Review conflict or already submitted. Please refresh.' }, 409, request, env);
    throw err;
  }
}


// ==================== PHASE 2: FREE FCM PUSH NOTIFICATIONS ====================
function getPortalUrlForRole(role) {
  if (role === 'restaurant') return '/restaurant.html';
  if (role === 'kitchen') return '/kitchen.html';
  if (role === 'rider') return '/rider.html';
  if (role === 'superadmin') return '/admin.html';
  return '/index.html';
}

async function dispatchFcmPushToUids(env, targetUids = [], { title, body, url = '/index.html', tag = 'swadzy-alert', data = {} } = {}) {
  try {
    const uniqueUids = [...new Set((targetUids || []).filter(Boolean))];
    if (!uniqueUids.length) return { sent: 0, failed: 0, pruned: 0 };

    const tokenDocs = await Promise.all(
      uniqueUids.map(async (uid) => ({ uid, doc: await fsGet(env, `push_tokens/${uid}`) }))
    );

    const tokenToUids = new Map();
    const allTokens = [];
    for (const { uid, doc } of tokenDocs) {
      if (!doc || !Array.isArray(doc.tokens) || !doc.tokens.length) continue;
      for (const tk of doc.tokens) {
        const clean = sanitizeFcmToken(tk);
        if (!clean) continue;
        allTokens.push(clean);
        if (!tokenToUids.has(clean)) tokenToUids.set(clean, new Set());
        tokenToUids.get(clean).add(uid);
      }
    }
    if (!allTokens.length) return { sent: 0, failed: 0, pruned: 0 };

    const sa = getServiceAccount(env);
    const accessToken = await getGoogleAccessToken(env);
    const res = await sendFcmToTokens({
      projectId: sa.project_id,
      accessToken,
      tokens: allTokens,
      title,
      body,
      url,
      tag,
      data
    });

    let pruned = 0;
    if (res.invalidTokens.length) {
      const deadSet = new Set(res.invalidTokens);
      const pruneWrites = [];
      const nowIso = new Date().toISOString();
      for (const { uid, doc } of tokenDocs) {
        if (!doc || !Array.isArray(doc.tokens)) continue;
        const remaining = doc.tokens.filter((t) => !deadSet.has(t));
        if (remaining.length !== doc.tokens.length) {
          pruned += (doc.tokens.length - remaining.length);
          pruneWrites.push(makePatchWrite(env, `push_tokens/${uid}`, { tokens: remaining, updatedAt: nowIso }));
        }
      }
      if (pruneWrites.length) await fsBatchWrite(env, pruneWrites).catch(() => {});
    }
    return { sent: res.sent, failed: res.failed, pruned };
  } catch (_) {
    return { sent: 0, failed: 0, pruned: 0 };
  }
}

async function getRestaurantPushUids(env, restaurantId, ownerUid = null) {
  const uids = new Set();
  if (ownerUid) uids.add(ownerUid);
  try {
    const staff = await fsList(env, 'restaurantStaff');
    for (const s of staff) {
      if (s.restaurantId === restaurantId && s.disabled !== true) {
        uids.add(s.staffUid || s._id);
      }
    }
  } catch (_) {}
  return [...uids];
}

async function getOnlineRiderUids(env) {
  try {
    const riders = await fsList(env, 'riderProfiles');
    return riders
      .filter((r) => r.approvalStatus === 'approved' && r.suspended !== true && r.availability !== false)
      .map((r) => r.riderUid || r._id)
      .filter(Boolean);
  } catch (_) {
    return [];
  }
}

function schedulePush(ctx, promise) {
  const safe = Promise.resolve(promise).catch(() => {});
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(safe);
    return null;
  }
  return safe;
}

async function handlePushConfig(request, env) {
  const enabled = isFcmVapidConfigured(env);
  return json({
    fcmEnabled: enabled,
    vapidKey: enabled ? String(env.FCM_VAPID_KEY).trim() : null
  }, 200, request, env);
}

async function handlePushRegister(request, env) {
  const { uid, role, claims } = await requireAuth(request, env, ['customer', 'restaurant', 'kitchen', 'rider', 'superadmin']);
  const b = await readJsonBody(request);
  const token = sanitizeFcmToken(b.token);
  if (!token) return json({ error: 'Valid FCM device token is required.' }, 400, request, env);

  const existing = await fsGet(env, `push_tokens/${uid}`);
  const prevTokens = Array.isArray(existing?.tokens) ? existing.tokens.map(sanitizeFcmToken).filter(Boolean) : [];
  const nextTokens = [token, ...prevTokens.filter((t) => t !== token)].slice(0, 5);
  const nowIso = new Date().toISOString();

  await fsBatchWrite(env, [
    makeUpdateWrite(env, `push_tokens/${uid}`, {
      uid,
      role,
      restaurantId: claims.restaurantId || null,
      tokens: nextTokens,
      updatedAt: nowIso
    })
  ]);
  return json({ ok: true, tokenCount: nextTokens.length }, 200, request, env);
}

async function handlePushUnregister(request, env) {
  const { uid } = await requireAuth(request, env, ['customer', 'restaurant', 'kitchen', 'rider', 'superadmin']);
  const b = await readJsonBody(request);
  const token = sanitizeFcmToken(b.token);
  if (!token) return json({ error: 'Valid token is required.' }, 400, request, env);

  const existing = await fsGet(env, `push_tokens/${uid}`);
  if (!existing || !Array.isArray(existing.tokens)) return json({ ok: true, tokenCount: 0 }, 200, request, env);
  const nextTokens = existing.tokens.filter((t) => t !== token);
  await fsBatchWrite(env, [
    makePatchWrite(env, `push_tokens/${uid}`, { tokens: nextTokens, updatedAt: new Date().toISOString() })
  ]);
  return json({ ok: true, tokenCount: nextTokens.length }, 200, request, env);
}

// ==================== PHASE 2: UNACCEPTED ORDER SLA ADMIN ALERT ====================
export async function checkUnacceptedOrdersAndAlert(env, nowMs = Date.now(), ctx = null) {
  const [platformSettings, restOrders] = await Promise.all([
    fsGet(env, 'platformSettings/public'),
    fsList(env, 'restaurantOrders')
  ]);

  const timeoutMins = Math.max(1, Math.min(60, Math.round(Number(platformSettings?.restaurantAcceptTimeoutMins ?? 5))));
  const timeoutMs = timeoutMins * 60 * 1000;
  const nowIso = new Date(nowMs).toISOString();

  const candidates = [];
  for (const rOrd of restOrders) {
    const orderId = rOrd.orderId || rOrd._id;
    if (rOrd.orderStatus !== 'PLACED') continue;
    if (rOrd.adminTimeoutAlerted === true) continue;
    const createdMs = Date.parse(rOrd.createdAt || '');
    if (!Number.isFinite(createdMs)) continue;
    if ((nowMs - createdMs) < timeoutMs) continue;
    candidates.push(orderId);
  }

  const alertedOrders = [];
  for (const orderId of candidates.slice(0, 50)) {
    const transaction = await fsBeginTransaction(env);
    try {
      const [rDoc, aDoc] = await Promise.all([
        fsGetRaw(env, `restaurantOrders/${orderId}`, transaction),
        fsGetRaw(env, `adminOrders/${orderId}`, transaction)
      ]);
      const rOrd = docToObj(rDoc);
      if (!rOrd || rOrd.orderStatus !== 'PLACED' || rOrd.adminTimeoutAlerted === true) {
        await fsRollback(env, transaction);
        continue;
      }
      const createdMs = Date.parse(rOrd.createdAt || '');
      if (!Number.isFinite(createdMs) || (nowMs - createdMs) < timeoutMs) {
        await fsRollback(env, transaction);
        continue;
      }
      const elapsedMins = Math.max(timeoutMins, Math.floor((nowMs - createdMs) / 60000));
      const restName = rOrd.restaurantName || 'Restaurant';
      const title = `Unaccepted Order Alert (#${orderId})`;
      const body = `${restName} has not accepted Order #${orderId} for ${elapsedMins} min(s) (limit: ${timeoutMins} min).`;

      const writes = [
        makePatchWrite(env, `restaurantOrders/${orderId}`, { adminTimeoutAlerted: true, adminTimeoutAlertedAt: nowIso, updatedAt: nowIso }, { updateTime: rDoc.updateTime }),
        ...(aDoc ? [makePatchWrite(env, `adminOrders/${orderId}`, { adminTimeoutAlerted: true, adminTimeoutAlertedAt: nowIso, updatedAt: nowIso }, { updateTime: aDoc.updateTime })] : []),
        makeNotificationWrite(env, { targetUid: 'superadmin_primary', targetRole: 'superadmin', title, body, orderId, type: 'sla_alert' }),
        makeAuditWrite(env, { actorUid: 'system_sla_watchdog', actorRole: 'system', action: 'RESTAURANT_ACCEPT_TIMEOUT_ALERT', targetId: orderId, details: `${restName} unaccepted for ${elapsedMins}m (limit ${timeoutMins}m)` })
      ].filter(Boolean);

      await fsBatchWrite(env, writes, transaction);
      alertedOrders.push({ orderId, restaurantId: rOrd.restaurantId, restaurantName: restName, elapsedMins, title, body });
    } catch (err) {
      await fsRollback(env, transaction);
      if (err.status !== 409) throw err;
    }
  }

  for (const a of alertedOrders) {
    const p = dispatchFcmPushToUids(env, ['superadmin_primary'], {
      title: a.title,
      body: a.body,
      url: '/admin.html',
      tag: `sla-${a.orderId}`,
      data: { type: 'sla_alert', orderId: a.orderId }
    });
    const awaited = schedulePush(ctx, p);
    if (awaited) await awaited;
  }

  return {
    checkedAt: nowIso,
    timeoutMins,
    alertedCount: alertedOrders.length,
    alertedOrders
  };
}

async function handleAdminCheckUnaccepted(request, env, ctx) {
  await requireAuth(request, env, ['superadmin']);
  const result = await checkUnacceptedOrdersAndAlert(env, Date.now(), ctx);
  return json({ ok: true, ...result }, 200, request, env);
}

// ==================== PHASE 2: ADMIN DAILY FINANCIAL REPORT ====================
async function handleAdminDailyReport(request, env) {
  await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request).catch(() => ({}));
  const dateIst = normalizeReportDateIst(b.date);

  const [adminOrders, restaurants, riders, codLedger, settlements, platformSettings] = await Promise.all([
    fsList(env, 'adminOrders'),
    fsList(env, 'restaurants'),
    fsList(env, 'riderProfiles'),
    fsList(env, 'codLedger'),
    fsList(env, 'settlements'),
    fsGet(env, 'platformSettings/public')
  ]);

  const report = buildDailyReport({
    dateIst,
    adminOrders,
    restaurants,
    riders,
    codLedger,
    settlements,
    defaultCommissionBps: Number(platformSettings?.defaultCommissionBps ?? 1500)
  });
  return json({ ok: true, report }, 200, request, env);
}


// ==================== SWADZY V5.0.0: SELF-SERVICE PARTNER ONBOARDING & KYC VERIFICATION ====================
async function checkPublicRegisterRateLimit(request, env) {
  const cfIp = String(request.headers.get('CF-Connecting-IP') || '').trim();
  const fwdIp = String(request.headers.get('X-Forwarded-For') || '').split(',')[0].trim();
  const clientIp = cfIp || fwdIp || 'local_unknown';
  const ipHash = await sha256Hex(`reg:${clientIp}`);
  const rlPath = `login_rate_limits/reg_${ipHash}`;
  const doc = await fsGet(env, rlPath);
  const nowMs = Date.now();
  const count = (doc && doc.resetAtMs && nowMs < Number(doc.resetAtMs)) ? Number(doc.count || 0) : 0;
  if (count >= 10) {
    throw Object.assign(new Error('Too many registration attempts from this network. Please try again later.'), { status: 429 });
  }
  await fsBatchWrite(env, [
    makeUpdateWrite(env, rlPath, {
      count: count + 1,
      resetAtMs: (doc && doc.resetAtMs && nowMs < Number(doc.resetAtMs)) ? Number(doc.resetAtMs) : (nowMs + 3600 * 1000)
    })
  ]);
}

async function handlePublicRestaurantRegister(request, env, ctx = null) {
  await checkPublicRegisterRateLimit(request, env);
  const b = await readJsonBody(request);
  const name = String(b.name || '').trim().slice(0, 100);
  const ownerName = String(b.ownerName || '').trim().slice(0, 80);
  const address = String(b.address || '').trim().slice(0, 220);
  const city = String(b.city || '').trim().slice(0, 60);
  const phone = sanitizePhoneForCall(b.phone || '');
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  const fssaiNumber = String(b.fssaiNumber || '').trim().slice(0, 32);
  const gstin = String(b.gstin || '').trim().toUpperCase().slice(0, 20);
  const bankOrUpi = String(b.bankOrUpi || '').trim().slice(0, 120);
  const cuisines = Array.isArray(b.cuisines)
    ? b.cuisines.map((x) => String(x).trim()).filter(Boolean)
    : String(b.cuisines || '').split(',').map((x) => x.trim()).filter(Boolean);

  if (name.length < 2 || address.length < 3 || !email.includes('@') || password.length < 8 || !cuisines.length) {
    return json({ error: 'Restaurant name, address, cuisines, valid email, and 8+ char password are required.' }, 400, request, env);
  }
  if (!phone) {
    return json({ error: 'Valid contact phone number is required.' }, 400, request, env);
  }
  if (fssaiNumber.length < 6) {
    return json({ error: 'Valid FSSAI license / registration number (min 6 chars) is required for verification.' }, 400, request, env);
  }

  const fssaiDocUrl = validateSafeImageUrl(b.fssaiDocUrl || '', 'FSSAI Document URL');
  const idProofUrl = validateSafeImageUrl(b.idProofUrl || '', 'Owner ID Proof URL');
  const logoUrl = validateSafeImageUrl(b.logoUrl || '', 'Logo URL');
  const bannerUrl = validateSafeImageUrl(b.bannerUrl || '', 'Banner URL');

  const emailKey = await sha256Hex(email);
  if (await fsGet(env, `staff_credentials/${emailKey}`)) {
    return json({ error: 'This email is already registered on SWADZY.' }, 409, request, env);
  }

  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 20) || 'rest';
  const restaurantId = generateSecureId(`rest_${slug}`);
  const uid = `staff_${restaurantId}`;
  const passwordHash = await hashPassword(password);
  const nowIso = new Date().toISOString();

  const restDoc = {
    restaurantId, ownerUid: uid, ownerName, name, phone,
    logoUrl, bannerUrl, imageUrl: bannerUrl,
    description: String(b.description || '').trim().slice(0, 400),
    address, city, zone: String(b.zone || '').trim().slice(0, 60),
    loginEmail: email,
    lat: null, lng: null, locationAccuracyMeters: null, locationVerified: false,
    deliveryRadiusKm: 0,
    cuisines: cuisines.slice(0, 12),
    openingHours: String(b.openingHours || '10:00 AM - 11:00 PM').slice(0, 100),
    isOpen: false,
    approvalStatus: 'pending',
    kycStatus: 'PENDING_VERIFICATION',
    kycDocs: { fssaiNumber, gstin, bankOrUpi, fssaiDocUrl, idProofUrl, submittedAt: nowIso },
    suspended: false,
    featured: false,
    markupEnabled: true,
    markupBps: 1000,
    commissionBps: 1500,
    deliveryFeePaise: 2500,
    minimumOrderPaise: 9900,
    defaultPrepMins: 20,
    ratingAvg: 4.5,
    ratingCount: 0,
    createdAt: nowIso,
    updatedAt: nowIso
  };

  await fsBatchWrite(env, [
    makeUpdateWrite(env, `staff_credentials/${emailKey}`, {
      uid, email, role: 'restaurant', restaurantId, passwordHash, sessionVersion: 1, disabled: false, createdAt: nowIso
    }, { exists: false }),
    makeUpdateWrite(env, `staff_sessions/${uid}`, { role: 'restaurant', restaurantId, sessionVersion: 1, disabled: false }),
    makeUpdateWrite(env, `restaurants/${restaurantId}`, restDoc, { exists: false }),
    makeNotificationWrite(env, {
      targetUid: 'superadmin_primary', targetRole: 'superadmin',
      title: 'New Restaurant Registration',
      body: `${name} (${city || 'New Partner'}) submitted FSSAI #${fssaiNumber} for KYC verification.`,
      type: 'kyc_restaurant'
    }),
    makeAuditWrite(env, { actorUid: uid, actorRole: 'restaurant', action: 'RESTAURANT_SELF_REGISTERED', targetId: restaurantId, details: `${name} FSSAI:${fssaiNumber}` })
  ].filter(Boolean));

  const p = schedulePush(ctx, dispatchFcmPushToUids(env, ['superadmin_primary'], {
    title: 'New Restaurant Registration',
    body: `${name} is awaiting KYC approval.`,
    url: '/admin.html',
    tag: `kyc-rest-${restaurantId}`,
    data: { type: 'kyc_restaurant', restaurantId }
  }));
  if (p) await p;

  return json({
    ok: true,
    restaurantId,
    uid,
    approvalStatus: 'pending',
    kycStatus: 'PENDING_VERIFICATION',
    message: 'Registration submitted! Sign in to set up your menu while Admin verifies your documents.'
  }, 201, request, env);
}

async function handlePublicRiderRegister(request, env, ctx = null) {
  await checkPublicRegisterRateLimit(request, env);
  const b = await readJsonBody(request);
  const name = String(b.name || '').trim().slice(0, 80);
  const phone = sanitizePhoneForCall(b.phone || '');
  const vehicle = String(b.vehicle || '').trim().slice(0, 80);
  const city = String(b.city || '').trim().slice(0, 60);
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  const licenseNumber = String(b.licenseNumber || '').trim().toUpperCase().slice(0, 40);
  const upiId = String(b.upiId || '').trim().slice(0, 80);

  if (name.length < 2 || !phone || !vehicle || !email.includes('@') || password.length < 8) {
    return json({ error: 'Full name, phone, vehicle details, valid email, and 8+ char password are required.' }, 400, request, env);
  }
  if (licenseNumber.length < 5) {
    return json({ error: 'Valid Driving License / Govt ID number (min 5 chars) is required.' }, 400, request, env);
  }

  const licenseDocUrl = validateSafeImageUrl(b.licenseDocUrl || '', 'License Document URL');
  const idProofUrl = validateSafeImageUrl(b.idProofUrl || '', 'ID Proof URL');

  const emailKey = await sha256Hex(email);
  if (await fsGet(env, `staff_credentials/${emailKey}`)) {
    return json({ error: 'This email is already registered on SWADZY.' }, 409, request, env);
  }

  const riderId = generateSecureId('rider');
  const uid = `staff_${riderId}`;
  const passwordHash = await hashPassword(password);
  const nowIso = new Date().toISOString();

  await fsBatchWrite(env, [
    makeUpdateWrite(env, `staff_credentials/${emailKey}`, {
      uid, email, role: 'rider', riderId, passwordHash, sessionVersion: 1, disabled: false, createdAt: nowIso
    }, { exists: false }),
    makeUpdateWrite(env, `staff_sessions/${uid}`, { role: 'rider', riderId, sessionVersion: 1, disabled: false }),
    makeUpdateWrite(env, `riderProfiles/${uid}`, {
      riderUid: uid, riderId, name, phone, vehicle, email, city, zone: String(b.zone || '').trim().slice(0, 60),
      upiId,
      approvalStatus: 'pending',
      kycStatus: 'PENDING_VERIFICATION',
      kycDocs: { licenseNumber, licenseDocUrl, idProofUrl, submittedAt: nowIso },
      suspended: false,
      availability: false,
      completedDeliveries: 0, rejectedCount: 0,
      totalEarningsPaise: 0, incentiveEarnedPaise: 0, paidOutPaise: 0, codHoldingPaise: 0,
      createdAt: nowIso, updatedAt: nowIso
    }, { exists: false }),
    makeNotificationWrite(env, {
      targetUid: 'superadmin_primary', targetRole: 'superadmin',
      title: 'New Delivery Partner Registration',
      body: `${name} (${vehicle}) submitted License #${licenseNumber} for verification.`,
      type: 'kyc_rider'
    }),
    makeAuditWrite(env, { actorUid: uid, actorRole: 'rider', action: 'RIDER_SELF_REGISTERED', targetId: uid, details: `${name} DL:${licenseNumber}` })
  ].filter(Boolean));

  const p = schedulePush(ctx, dispatchFcmPushToUids(env, ['superadmin_primary'], {
    title: 'New Delivery Partner Registration',
    body: `${name} is awaiting KYC approval.`,
    url: '/admin.html',
    tag: `kyc-rider-${uid}`,
    data: { type: 'kyc_rider', riderUid: uid }
  }));
  if (p) await p;

  return json({
    ok: true,
    riderId,
    uid,
    approvalStatus: 'pending',
    kycStatus: 'PENDING_VERIFICATION',
    message: 'Delivery partner application submitted! Admin will verify your documents shortly.'
  }, 201, request, env);
}

async function handleAdminVerifyRestaurant(request, env, ctx = null) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const restaurantId = assertValidDocId(b.restaurantId, 'restaurantId');
  const decision = String(b.decision || '').trim().toUpperCase();
  if (!['APPROVE', 'REJECT'].includes(decision)) {
    return json({ error: 'decision must be APPROVE or REJECT.' }, 400, request, env);
  }
  const rest = await fsGet(env, `restaurants/${restaurantId}`);
  if (!rest) return json({ error: 'Restaurant not found.' }, 404, request, env);

  const note = String(b.note || '').trim().slice(0, 300);
  const nowIso = new Date().toISOString();
  const isApproved = decision === 'APPROVE';
  const patch = {
    approvalStatus: isApproved ? 'approved' : 'rejected',
    kycStatus: isApproved ? 'VERIFIED' : 'REJECTED',
    kycNote: note,
    kycVerifiedAt: nowIso,
    kycVerifiedBy: adminUid,
    suspended: false,
    ...(isApproved ? {} : { isOpen: false }),
    updatedAt: nowIso
  };

  const writes = [
    makePatchWrite(env, `restaurants/${restaurantId}`, patch),
    ...(rest.ownerUid ? [makeNotificationWrite(env, {
      targetUid: rest.ownerUid, targetRole: 'restaurant',
      title: isApproved ? 'Restaurant KYC Approved!' : 'Restaurant Verification Rejected',
      body: isApproved
        ? `${rest.name} is now verified on SWADZY. You can open your store and accept live orders!`
        : `Verification note: ${note || 'Please update your KYC documents and contact Swadzy Support.'}`,
      type: 'kyc'
    })] : []),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: isApproved ? 'RESTAURANT_KYC_APPROVED' : 'RESTAURANT_KYC_REJECTED', targetId: restaurantId, details: note })
  ].filter(Boolean);

  await fsBatchWrite(env, writes);
  if (rest.ownerUid) {
    const p = schedulePush(ctx, dispatchFcmPushToUids(env, [rest.ownerUid], {
      title: isApproved ? 'Restaurant Approved!' : 'Restaurant KYC Update',
      body: isApproved ? `${rest.name} is now verified and ready to go live.` : (note || 'Please review your verification status.'),
      url: '/restaurant.html',
      tag: `kyc-rest-${restaurantId}`
    }));
    if (p) await p;
  }
  return json({ ok: true, restaurantId, ...patch }, 200, request, env);
}

async function handleAdminVerifyRider(request, env, ctx = null) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const riderUid = assertValidDocId(b.riderUid, 'riderUid');
  const decision = String(b.decision || '').trim().toUpperCase();
  if (!['APPROVE', 'REJECT'].includes(decision)) {
    return json({ error: 'decision must be APPROVE or REJECT.' }, 400, request, env);
  }
  const rider = await fsGet(env, `riderProfiles/${riderUid}`);
  if (!rider) return json({ error: 'Rider not found.' }, 404, request, env);

  const note = String(b.note || '').trim().slice(0, 300);
  const nowIso = new Date().toISOString();
  const isApproved = decision === 'APPROVE';
  const patch = {
    approvalStatus: isApproved ? 'approved' : 'rejected',
    kycStatus: isApproved ? 'VERIFIED' : 'REJECTED',
    kycNote: note,
    kycVerifiedAt: nowIso,
    kycVerifiedBy: adminUid,
    suspended: false,
    ...(isApproved ? {} : { availability: false }),
    updatedAt: nowIso
  };

  await fsBatchWrite(env, [
    makePatchWrite(env, `riderProfiles/${riderUid}`, patch),
    makeNotificationWrite(env, {
      targetUid: riderUid, targetRole: 'rider',
      title: isApproved ? 'Delivery Partner KYC Approved!' : 'Delivery Partner Verification Rejected',
      body: isApproved
        ? 'Your documents are verified! You can now go Online and accept Swadzy delivery jobs.'
        : `Verification note: ${note || 'Please update your license/ID documents and contact Swadzy Support.'}`,
      type: 'kyc'
    }),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: isApproved ? 'RIDER_KYC_APPROVED' : 'RIDER_KYC_REJECTED', targetId: riderUid, details: note })
  ].filter(Boolean));

  const p = schedulePush(ctx, dispatchFcmPushToUids(env, [riderUid], {
    title: isApproved ? 'KYC Approved!' : 'KYC Update',
    body: isApproved ? 'Go online now to start earning on Swadzy Delivery Partner.' : (note || 'Please review your verification status.'),
    url: '/rider.html',
    tag: `kyc-rider-${riderUid}`
  }));
  if (p) await p;

  return json({ ok: true, riderUid, ...patch }, 200, request, env);
}

// ==================== SWADZY V5.0.0: MEDIA IMAGE UPLOAD & SERVING ====================
const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_MEDIA_BYTES = 260 * 1024;

export function verifyImageMagicBytes(bytes, mimeType) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return false;
  if (mimeType === 'image/jpeg') {
    return bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF;
  }
  if (mimeType === 'image/png') {
    return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47;
  }
  if (mimeType === 'image/webp') {
    return bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  }
  return false;
}

async function handleMediaUpload(request, env) {
  const { uid, role } = await requireAuth(request, env, ['restaurant', 'rider', 'superadmin']);
  const b = await readJsonBody(request);
  const rawDataUrl = String(b.dataUrl || '').trim();
  const m = rawDataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) {
    return json({ error: 'Only JPEG, PNG, or WebP base64 image uploads are supported.' }, 400, request, env);
  }
  const mimeType = m[1].toLowerCase();
  const base64Data = m[2];
  if (!ALLOWED_IMAGE_MIME.has(mimeType)) {
    return json({ error: 'Unsupported image MIME type.' }, 400, request, env);
  }
  let bin;
  try {
    const rawStr = atob(base64Data);
    bin = new Uint8Array(rawStr.length);
    for (let i = 0; i < rawStr.length; i++) bin[i] = rawStr.charCodeAt(i);
  } catch (_) {
    return json({ error: 'Invalid base64 image encoding.' }, 400, request, env);
  }
  if (bin.length === 0 || bin.length > MAX_MEDIA_BYTES) {
    return json({ error: `Image must be between 1 byte and ${Math.round(MAX_MEDIA_BYTES / 1024)} KB after compression.` }, 400, request, env);
  }
  if (!verifyImageMagicBytes(bin, mimeType)) {
    return json({ error: 'File content does not match declared image format.' }, 400, request, env);
  }

  const mediaId = generateSecureId('img');
  const nowIso = new Date().toISOString();

  if (env.MEDIA_BUCKET && typeof env.MEDIA_BUCKET.put === 'function') {
    await env.MEDIA_BUCKET.put(mediaId, bin, {
      httpMetadata: { contentType: mimeType },
      customMetadata: { uploadedBy: uid, role, createdAt: nowIso }
    });
  } else {
    await fsBatchWrite(env, [
      makeUpdateWrite(env, `mediaAssets/${mediaId}`, {
        mediaId, mimeType, base64Data, sizeBytes: bin.length,
        uploadedBy: uid, role, purpose: String(b.purpose || 'general').slice(0, 40),
        createdAt: nowIso
      }, { exists: false })
    ]);
  }

  return json({
    ok: true,
    mediaId,
    url: `/api/media/${mediaId}`,
    mimeType,
    sizeBytes: bin.length,
    storage: (env.MEDIA_BUCKET && typeof env.MEDIA_BUCKET.put === 'function') ? 'R2' : 'FIRESTORE'
  }, 201, request, env);
}

async function handleMediaServe(request, env, mediaIdRaw) {
  const mediaId = assertValidDocId(mediaIdRaw, 'mediaId');
  if (env.MEDIA_BUCKET && typeof env.MEDIA_BUCKET.get === 'function') {
    const obj = await env.MEDIA_BUCKET.get(mediaId);
    if (obj) {
      return new Response(obj.body, {
        status: 200,
        headers: {
          'Content-Type': obj.httpMetadata?.contentType || 'image/webp',
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff'
        }
      });
    }
  }
  const doc = await fsGet(env, `mediaAssets/${mediaId}`);
  if (!doc || !doc.base64Data || !ALLOWED_IMAGE_MIME.has(doc.mimeType)) {
    return json({ error: 'Media asset not found.' }, 404, request, env);
  }
  const rawStr = atob(doc.base64Data);
  const bin = new Uint8Array(rawStr.length);
  for (let i = 0; i < rawStr.length; i++) bin[i] = rawStr.charCodeAt(i);
  return new Response(bin, {
    status: 200,
    headers: {
      'Content-Type': doc.mimeType,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

// ==================== SWADZY V5.0.0: RESTAURANT OFFERS, RIDER PROFILE/PAYOUT & ADMIN CRUD ====================
async function handleRestaurantOfferSave(request, env) {
  const { uid, role, claims } = await requireAuth(request, env, ['restaurant', 'superadmin']);
  const b = await readJsonBody(request);
  const restaurantId = role === 'restaurant' ? claims.restaurantId : String(b.restaurantId || '');
  assertValidDocId(restaurantId, 'restaurantId');
  const rest = await fsGet(env, `restaurants/${restaurantId}`);
  if (!rest) return json({ error: 'Restaurant not found.' }, 404, request, env);

  const code = assertValidDocId(String(b.code || '').trim().toUpperCase(), 'offer code');
  const discountType = String(b.discountType || 'PERCENT').toUpperCase() === 'FLAT' ? 'FLAT' : 'PERCENT';
  const discountValue = parseStrictFiniteNumber(b.discountValue, 'discountValue', { min: 1, max: discountType === 'PERCENT' ? 50 : 50000 });
  const minimumOrderPaise = b.minimumOrderPaise !== undefined && b.minimumOrderPaise !== '' ? parseStrictFiniteNumber(b.minimumOrderPaise, 'minimumOrderPaise', { min: 0 }) : 14900;
  const maxDiscountPaise = b.maxDiscountPaise !== undefined && b.maxDiscountPaise !== '' && Number(b.maxDiscountPaise) > 0
    ? parseStrictFiniteNumber(b.maxDiscountPaise, 'maxDiscountPaise', { min: 1 })
    : null;
  const title = String(b.title || `${discountType === 'PERCENT' ? `${discountValue}% OFF` : `₹${(discountValue / 100).toFixed(0)} OFF`} at ${rest.name}`).trim().slice(0, 120);

  const existingCoupon = await fsGet(env, `coupons/${code}`);
  if (existingCoupon && (!Array.isArray(existingCoupon.allowedRestaurantIds) || !existingCoupon.allowedRestaurantIds.includes(restaurantId)) && role !== 'superadmin') {
    return json({ error: 'This coupon code is already used by platform or another restaurant.' }, 409, request, env);
  }

  const nowIso = new Date().toISOString();
  const offerId = `off_${restaurantId}_${code}`.slice(0, 96);
  const couponDoc = {
    couponId: code, code, discountType, discountValue, minimumOrderPaise, maxDiscountPaise,
    budgetPaise: null, spentPaise: Number(existingCoupon?.spentPaise || 0),
    allowedRestaurantIds: [restaurantId],
    firstOrderOnly: Boolean(b.firstOrderOnly),
    expiresAt: b.expiresAt || null,
    active: b.active !== false,
    usageLimit: existingCoupon?.usageLimit ?? null,
    usedCount: Number(existingCoupon?.usedCount || 0),
    ownerRestaurantId: restaurantId,
    updatedAt: nowIso
  };
  const offerDoc = {
    offerId, restaurantId, restaurantName: rest.name, code, title,
    discountType, discountValue, minimumOrderPaise, maxDiscountPaise,
    active: b.active !== false, createdBy: uid, updatedAt: nowIso
  };

  await fsBatchWrite(env, [
    makeUpdateWrite(env, `coupons/${code}`, couponDoc),
    makeUpdateWrite(env, `restaurantOffers/${offerId}`, offerDoc),
    makeAuditWrite(env, { actorUid: uid, actorRole: role, action: 'RESTAURANT_OFFER_SAVED', targetId: code, details: `${restaurantId} ${title}` })
  ]);
  return json({ ok: true, offer: offerDoc, coupon: couponDoc }, 200, request, env);
}

async function handleRestaurantOfferDelete(request, env) {
  const { uid, role, claims } = await requireAuth(request, env, ['restaurant', 'superadmin']);
  const b = await readJsonBody(request);
  const offerId = assertValidDocId(b.offerId, 'offerId');
  const offer = await fsGet(env, `restaurantOffers/${offerId}`);
  if (!offer) return json({ error: 'Offer not found.' }, 404, request, env);
  if (role === 'restaurant' && offer.restaurantId !== claims.restaurantId) {
    return json({ error: 'Forbidden.' }, 403, request, env);
  }
  const writes = [
    makeDeleteWrite(env, `restaurantOffers/${offerId}`),
    ...(offer.code ? [makeDeleteWrite(env, `coupons/${offer.code}`)] : []),
    makeAuditWrite(env, { actorUid: uid, actorRole: role, action: 'RESTAURANT_OFFER_DELETED', targetId: offerId, details: offer.code || '' })
  ];
  await fsBatchWrite(env, writes);
  return json({ ok: true, offerId, deleted: true }, 200, request, env);
}

async function handleRiderProfileUpdate(request, env) {
  const { uid } = await requireAuth(request, env, ['rider']);
  const b = await readJsonBody(request);
  const existing = await fsGet(env, `riderProfiles/${uid}`);
  if (!existing) return json({ error: 'Rider profile not found.' }, 404, request, env);

  const patch = { updatedAt: new Date().toISOString() };
  if (b.phone !== undefined) {
    const p = sanitizePhoneForCall(b.phone);
    if (!p) return json({ error: 'Valid phone number required.' }, 400, request, env);
    patch.phone = p;
  }
  if (b.vehicle !== undefined) patch.vehicle = String(b.vehicle || '').trim().slice(0, 80);
  if (b.upiId !== undefined) patch.upiId = String(b.upiId || '').trim().slice(0, 80);
  if (b.city !== undefined) patch.city = String(b.city || '').trim().slice(0, 60);
  if (b.licenseDocUrl !== undefined || b.idProofUrl !== undefined) {
    const nextKyc = { ...(existing.kycDocs || {}) };
    if (b.licenseDocUrl !== undefined) nextKyc.licenseDocUrl = validateSafeImageUrl(b.licenseDocUrl, 'License Document URL');
    if (b.idProofUrl !== undefined) nextKyc.idProofUrl = validateSafeImageUrl(b.idProofUrl, 'ID Proof URL');
    nextKyc.updatedAt = patch.updatedAt;
    patch.kycDocs = nextKyc;
  }
  await fsBatchWrite(env, [makePatchWrite(env, `riderProfiles/${uid}`, patch)]);
  return json({ ok: true, riderUid: uid, patch }, 200, request, env);
}

async function handleAdminRiderPayout(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const riderUid = assertValidDocId(b.riderUid, 'riderUid');
  const amountPaise = parseStrictFiniteNumber(b.amountPaise, 'amountPaise', { min: 100 });
  const referenceNo = String(b.referenceNo || '').trim().slice(0, 80);
  const note = String(b.note || 'Rider earnings payout').trim().slice(0, 200);

  const transaction = await fsBeginTransaction(env);
  try {
    const riderDoc = await fsGetRaw(env, `riderProfiles/${riderUid}`, transaction);
    if (!riderDoc) {
      await fsRollback(env, transaction);
      return json({ error: 'Rider not found.' }, 404, request, env);
    }
    const rider = docToObj(riderDoc);
    const totalEarned = Math.max(0, Math.round(Number(rider.totalEarningsPaise || 0)));
    const prevPaidOut = Math.max(0, Math.round(Number(rider.paidOutPaise || 0)));
    const pendingPayable = Math.max(0, totalEarned - prevPaidOut);
    if (amountPaise > pendingPayable) {
      await fsRollback(env, transaction);
      return json({ error: `Cannot pay more than pending earnings (₹${(pendingPayable / 100).toFixed(2)}).` }, 400, request, env);
    }
    const nextPaidOut = prevPaidOut + amountPaise;
    const payoutId = generateSecureId('rpay');
    const nowIso = new Date().toISOString();

    await fsBatchWrite(env, [
      makePatchWrite(env, `riderProfiles/${riderUid}`, { paidOutPaise: nextPaidOut, updatedAt: nowIso }, { updateTime: riderDoc.updateTime }),
      makeUpdateWrite(env, `riderPayouts/${payoutId}`, {
        payoutId, riderUid, riderName: rider.name || riderUid,
        amountPaise, referenceNo, note, status: 'PAID',
        paidBy: adminUid, createdAt: nowIso
      }, { exists: false }),
      makeNotificationWrite(env, {
        targetUid: riderUid, targetRole: 'rider',
        title: 'Earnings Payout Sent!',
        body: `₹${(amountPaise / 100).toFixed(2)} settled (${referenceNo || 'Manual transfer'}).`,
        type: 'payout'
      }),
      makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'RIDER_PAYOUT_RECORDED', targetId: riderUid, details: `${amountPaise} paise ref=${referenceNo}` })
    ].filter(Boolean), transaction);

    return json({ ok: true, payoutId, riderUid, amountPaise, paidOutPaise: nextPaidOut, pendingPayablePaise: Math.max(0, totalEarned - nextPaidOut) }, 201, request, env);
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Rider earnings changed concurrently. Please retry.' }, 409, request, env);
    throw err;
  }
}

async function handleAdminDeleteCoupon(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const code = assertValidDocId(String(b.code || '').trim().toUpperCase(), 'coupon code');
  await fsBatchWrite(env, [
    makeDeleteWrite(env, `coupons/${code}`),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'COUPON_DELETED', targetId: code })
  ]);
  return json({ ok: true, code, deleted: true }, 200, request, env);
}

async function handleAdminZoneDelete(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const zoneId = assertValidDocId(b.zoneId, 'zoneId');
  await fsBatchWrite(env, [
    makeDeleteWrite(env, `serviceZones/${zoneId}`),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'ZONE_DELETED', targetId: zoneId })
  ]);
  return json({ ok: true, zoneId, deleted: true }, 200, request, env);
}

async function handleAdminDeleteReview(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const reviewId = assertValidDocId(b.reviewId, 'reviewId');
  const rev = await fsGet(env, `reviews/${reviewId}`);
  if (!rev) return json({ error: 'Review not found.' }, 404, request, env);

  const restId = rev.restaurantId;
  const allReviews = restId ? await fsList(env, 'reviews') : [];
  const remaining = allReviews.filter((r) => r.restaurantId === restId && (r.reviewId || r._id) !== reviewId);
  const nextCount = remaining.length;
  const nextAvg = nextCount > 0
    ? Number((remaining.reduce((s, r) => s + Number(r.rating || 5), 0) / nextCount).toFixed(2))
    : 4.5;
  const nowIso = new Date().toISOString();

  const writes = [
    makeDeleteWrite(env, `reviews/${reviewId}`),
    ...(restId ? [makePatchWrite(env, `restaurants/${restId}`, { ratingAvg: nextAvg, ratingCount: nextCount, updatedAt: nowIso })] : []),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'REVIEW_DELETED', targetId: reviewId, details: `rest=${restId || ''}` })
  ];
  await fsBatchWrite(env, writes);
  return json({ ok: true, reviewId, deleted: true, restaurantRatingAvg: nextAvg, restaurantRatingCount: nextCount }, 200, request, env);
}

async function handleAdminCustomerStatus(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const b = await readJsonBody(request);
  const customerUid = assertValidDocId(b.customerUid, 'customerUid');
  const nextStatus = String(b.accountStatus || '').trim().toUpperCase();
  if (!['ACTIVE', 'SUSPENDED'].includes(nextStatus)) {
    return json({ error: 'accountStatus must be ACTIVE or SUSPENDED.' }, 400, request, env);
  }
  const existing = await fsGet(env, `customerProfiles/${customerUid}`);
  if (!existing) return json({ error: 'Customer profile not found.' }, 404, request, env);
  const nowIso = new Date().toISOString();
  await fsBatchWrite(env, [
    makePatchWrite(env, `customerProfiles/${customerUid}`, { accountStatus: nextStatus, updatedAt: nowIso }),
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'CUSTOMER_STATUS_UPDATED', targetId: customerUid, details: nextStatus })
  ]);
  return json({ ok: true, customerUid, accountStatus: nextStatus }, 200, request, env);
}

async function handleAdminBackupExport(request, env) {
  const { uid: adminUid } = await requireAuth(request, env, ['superadmin']);
  const [
    platformSettings, restaurants, menuItems, coupons, banners, categories,
    serviceZones, customerProfiles, riderProfiles, adminOrders, settlements, refunds, reviews, supportTickets
  ] = await Promise.all([
    fsGet(env, 'platformSettings/public'),
    fsList(env, 'restaurants'),
    fsList(env, 'menuItems'),
    fsList(env, 'coupons'),
    fsList(env, 'banners'),
    fsList(env, 'categories'),
    fsList(env, 'serviceZones'),
    fsList(env, 'customerProfiles'),
    fsList(env, 'riderProfiles'),
    fsList(env, 'adminOrders'),
    fsList(env, 'settlements'),
    fsList(env, 'refunds'),
    fsList(env, 'reviews'),
    fsList(env, 'supportTickets')
  ]);

  const exportedAt = new Date().toISOString();
  await fsBatchWrite(env, [
    makeAuditWrite(env, { actorUid: adminUid, actorRole: 'superadmin', action: 'PLATFORM_BACKUP_EXPORTED', targetId: 'snapshot', details: `orders=${adminOrders.length}` })
  ]);

  return json({
    ok: true,
    backup: {
      schemaVersion: '5.0.0',
      exportedAt,
      note: 'Sensitive staff_credentials password hashes are intentionally excluded from backups.',
      collections: {
        platformSettings, restaurants, menuItems, coupons, banners, categories,
        serviceZones, customerProfiles, riderProfiles, adminOrders, settlements, refunds, reviews, supportTickets
      }
    }
  }, 200, request, env);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: getCorsHeaders(request, env) });
      }
      try {
        if (request.method === 'GET' && url.pathname === '/api/health') {
          return json({
            ok: true,
            version: '5.1.0',
            razorpayEnabled: isOnlinePaymentEnabled(env),
            fcmEnabled: isFcmVapidConfigured(env),
            mediaUploadEnabled: true
          }, 200, request, env);
        }
        if (request.method === 'GET' && url.pathname.startsWith('/api/media/')) {
          return await handleMediaServe(request, env, url.pathname.slice('/api/media/'.length));
        }
        if (request.method === 'POST' && url.pathname === '/api/media/upload') return await handleMediaUpload(request, env);
        if (request.method === 'POST' && url.pathname === '/api/public/restaurant/register') return await handlePublicRestaurantRegister(request, env, ctx);
        if (request.method === 'POST' && url.pathname === '/api/public/rider/register') return await handlePublicRiderRegister(request, env, ctx);
        if (request.method === 'GET' && url.pathname === '/api/payments/config') return await handlePaymentConfig(request, env);
        if (request.method === 'GET' && url.pathname === '/api/push/config') return await handlePushConfig(request, env);
        if (request.method === 'POST' && url.pathname === '/api/push/register') return await handlePushRegister(request, env);
        if (request.method === 'POST' && url.pathname === '/api/push/unregister') return await handlePushUnregister(request, env);
        if (request.method === 'POST' && url.pathname === '/api/login') return await handleLogin(request, env);

        // Customer endpoints
        if (request.method === 'POST' && url.pathname === '/api/customer/auth/sync') return await handleCustomerAuthSync(request, env);
        if (request.method === 'POST' && url.pathname === '/api/customer/profile') return await handleCustomerProfileSave(request, env);
        if (request.method === 'POST' && url.pathname === '/api/notifications/read') return await handleNotificationsRead(request, env);
        if (request.method === 'GET' && url.pathname === '/api/orders/my') return await handleCustomerOrdersMy(request, env);
        if (request.method === 'POST' && url.pathname === '/api/orders/quote') return await handleOrderQuote(request, env);
        if (request.method === 'POST' && url.pathname === '/api/orders/create') return await handleOrderCreate(request, env, ctx);
        if (request.method === 'POST' && url.pathname === '/api/orders/cancel') return await handleOrderCancel(request, env, ctx);
        if (request.method === 'POST' && url.pathname === '/api/reviews/create') return await handleCreateReview(request, env);

        // Payment gateway endpoints
        if (request.method === 'POST' && url.pathname === '/api/payments/razorpay/create-order') return await handleRazorpayCreateOrder(request, env);
        if (request.method === 'POST' && url.pathname === '/api/payments/razorpay/verify') return await handleRazorpayVerify(request, env);
        if (request.method === 'POST' && url.pathname === '/api/payments/razorpay/webhook') return await handleRazorpayWebhook(request, env);

        // Restaurant & Kitchen KDS endpoints
        if (request.method === 'POST' && url.pathname === '/api/restaurant/profile') return await handleRestaurantProfileUpdate(request, env);
        if (request.method === 'POST' && url.pathname === '/api/restaurant/offers/save') return await handleRestaurantOfferSave(request, env);
        if (request.method === 'POST' && url.pathname === '/api/restaurant/offers/delete') return await handleRestaurantOfferDelete(request, env);
        if (request.method === 'POST' && url.pathname === '/api/restaurant/staff/create') return await handleRestaurantStaffCreate(request, env);
        if (request.method === 'POST' && url.pathname === '/api/restaurant/staff/toggle') return await handleRestaurantStaffToggle(request, env);
        if (request.method === 'POST' && url.pathname === '/api/menu/save') return await handleMenuSave(request, env);
        if (request.method === 'POST' && url.pathname === '/api/menu/delete') return await handleMenuDelete(request, env);
        if (request.method === 'POST' && url.pathname === '/api/orders/status') return await handleOrderStatus(request, env, ctx);
        if (request.method === 'POST' && url.pathname === '/api/kitchen/priority') return await handleKitchenPriority(request, env);
        if (request.method === 'POST' && url.pathname === '/api/kitchen/delay') return await handleKitchenDelay(request, env, ctx);

        // Rider endpoints
        if (request.method === 'POST' && url.pathname === '/api/rider/availability') return await handleRiderAvailability(request, env);
        if (request.method === 'POST' && url.pathname === '/api/rider/profile') return await handleRiderProfileUpdate(request, env);
        if (request.method === 'POST' && url.pathname === '/api/rider/claim') return await handleRiderClaim(request, env, ctx);
        if (request.method === 'POST' && url.pathname === '/api/rider/reject') return await handleRiderReject(request, env);
        if (request.method === 'POST' && url.pathname === '/api/rider/pickup') return await handleRiderPickup(request, env, ctx);
        if (request.method === 'POST' && url.pathname === '/api/rider/deliver') return await handleRiderDeliver(request, env, ctx);
        if (request.method === 'POST' && url.pathname === '/api/rider/location') return await handleRiderLocation(request, env);

        // Super Admin endpoints
        if (request.method === 'POST' && url.pathname === '/api/admin/restaurants') return await handleAdminCreateRestaurant(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/restaurant/toggle') return await handleAdminToggleRestaurant(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/restaurant/update') return await handleAdminToggleRestaurant(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/staff/reset') return await handleAdminResetStaffPassword(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/riders') return await handleAdminCreateRider(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/rider/update') return await handleAdminUpdateRider(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/rider/assign') return await handleAdminAssignRider(request, env, ctx);
        if (request.method === 'POST' && url.pathname === '/api/admin/rider/cod-reconcile') return await handleAdminCodReconcile(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/rider/incentive') return await handleAdminRiderIncentive(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/sync-rider-jobs') return await handleAdminSyncRiderJobs(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/menu/delete') return await handleMenuDelete(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/coupons/save') return await handleAdminSaveCoupon(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/coupons/toggle') return await handleAdminToggleCoupon(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/settings') return await handleAdminUpdateSettings(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/support/update') return await handleAdminUpdateSupport(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/customer/wallet-credit') return await handleAdminWalletCredit(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/refunds/create') return await handleAdminCreateRefund(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/settlements/generate') return await handleAdminGenerateSettlement(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/settlements/mark-paid') return await handleAdminMarkSettlementPaid(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/banners/save') return await handleAdminBannerSave(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/banners/delete') return await handleAdminBannerDelete(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/categories/save') return await handleAdminCategorySave(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/categories/delete') return await handleAdminCategoryDelete(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/zones/save') return await handleAdminZoneSave(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/notifications/broadcast') return await handleAdminBroadcastNotification(request, env, ctx);
        if (request.method === 'POST' && url.pathname === '/api/admin/alerts/check-unaccepted') return await handleAdminCheckUnaccepted(request, env, ctx);
        if (request.method === 'POST' && url.pathname === '/api/admin/reports/daily') return await handleAdminDailyReport(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/restaurant/verify') return await handleAdminVerifyRestaurant(request, env, ctx);
        if (request.method === 'POST' && url.pathname === '/api/admin/rider/verify') return await handleAdminVerifyRider(request, env, ctx);
        if (request.method === 'POST' && url.pathname === '/api/admin/rider/payout') return await handleAdminRiderPayout(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/coupons/delete') return await handleAdminDeleteCoupon(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/zones/delete') return await handleAdminZoneDelete(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/reviews/delete') return await handleAdminDeleteReview(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/customer/status') return await handleAdminCustomerStatus(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/backup/export') return await handleAdminBackupExport(request, env);

        return json({ error: 'Not found' }, 404, request, env);
      } catch (err) {
        const status = err.status || 500;
        const message = status >= 500 ? 'Internal server error.' : (err.message || 'Request error');
        return json({ error: message, ...(status < 500 && err.code ? { code: err.code } : {}) }, status, request, env);
      }
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    const task = checkUnacceptedOrdersAndAlert(env, Date.now(), ctx).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
    else await task;
  }
};
