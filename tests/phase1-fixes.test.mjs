/**
 * SWADZY V4.0.4 — PHASE 1 REGRESSION TEST SUITE (ALL 6 BUGS + ONLINE PAYMENT HARD RULE)
 * Zero external dependencies — runs with Node.js >= 18:
 *   node tests/phase1-fixes.test.mjs
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import worker, {
  parseOptionalCoord,
  haversineKm,
  computeDeliveryFeePaise,
  isRazorpayConfigured,
  isOnlinePaymentEnabled,
  ONLINE_PAYMENT_DISABLED_MESSAGE,
  hashPassword,
  __resetWorkerCachesForTests
} from '../src/worker.js';
// Bug 6 regression: importing browser config & demo-store in Node (no `window`) must NEVER crash!
import { FIREBASE_CONFIG, MAPS_CONFIG, isFirebaseConfigured } from '../public/js/firebase-config.js';
import { FIREBASE_CONFIG as EXAMPLE_FB_CONFIG } from '../public/js/firebase-config.example.js';
import { loadDemoState } from '../public/js/demo-store.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`[FAIL] ${name}`);
    console.error(err);
  }
}

function b64url(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function createTestKeys() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify']
  );
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const pemBody = Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n');
  const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----`;
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  pubJwk.kid = 'p1-kid'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';
  return { privateKey: pair.privateKey, privateKeyPem, pubJwk };
}

function toFsValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFsValue) } };
  if (typeof v === 'object') {
    const fields = {};
    for (const [k, val] of Object.entries(v)) if (val !== undefined) fields[k] = toFsValue(val);
    return { mapValue: { fields } };
  }
  return { stringValue: String(v) };
}

function decodeFs(v) {
  if (!v || 'nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return v.stringValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeFs);
  if ('mapValue' in v) {
    const o = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) o[k] = decodeFs(val);
    return o;
  }
  return null;
}

function createMockFs(projectId, pubJwk) {
  const store = new Map();
  let seq = 1;
  let commitConflictsToInject = 0;
  const nextTime = () => `2026-12-31T20:00:${String(seq++).padStart(2, '0')}.000Z`;
  const prefix = `projects/${projectId}/databases/(default)/documents/`;

  const setRaw = (path, obj) => {
    const fields = {};
    for (const [k, v] of Object.entries(obj || {})) if (v !== undefined) fields[k] = toFsValue(v);
    store.set(path, { name: prefix + path, fields, updateTime: nextTime() });
  };
  const getPlain = (path) => {
    const doc = store.get(path);
    if (!doc) return null;
    const out = {};
    for (const [k, v] of Object.entries(doc.fields || {})) out[k] = decodeFs(v);
    return out;
  };
  const injectNextCommitConflicts = (n) => { commitConflictsToInject = n; };

  const mockFetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = (init.method || 'GET').toUpperCase();
    if (u.hostname === 'oauth2.googleapis.com') return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    if (u.hostname === 'www.googleapis.com') return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 });

    const basePath = `/v1/projects/${projectId}/databases/(default)/documents`;
    const rel = u.pathname.slice(basePath.length);
    if (rel === ':beginTransaction') return new Response(JSON.stringify({ transaction: `tx_${seq++}` }), { status: 200 });
    if (rel === ':rollback') return new Response(JSON.stringify({}), { status: 200 });
    if (rel === ':commit') {
      if (commitConflictsToInject > 0) {
        commitConflictsToInject--;
        return new Response(JSON.stringify({ error: { status: 'ABORTED' } }), { status: 409 });
      }
      const body = JSON.parse(init.body || '{}');
      const writes = body.writes || [];
      // Enforce Firestore rule: no duplicate doc paths in one commit!
      const seenPaths = new Set();
      for (const w of writes) {
        const docName = w.update?.name || w.delete;
        if (seenPaths.has(docName)) {
          return new Response(JSON.stringify({ error: `Duplicate write to ${docName}` }), { status: 400 });
        }
        seenPaths.add(docName);
        const path = docName.slice(prefix.length);
        const ex = store.get(path);
        if (w.currentDocument?.exists === false && ex) {
          return new Response(JSON.stringify({ error: { status: 'ALREADY_EXISTS' } }), { status: 409 });
        }
        if (w.currentDocument?.updateTime && (!ex || ex.updateTime !== w.currentDocument.updateTime)) {
          return new Response(JSON.stringify({ error: { status: 'FAILED_PRECONDITION' } }), { status: 409 });
        }
      }
      for (const w of writes) {
        if (w.delete) store.delete(w.delete.slice(prefix.length));
        else if (w.update) {
          const path = w.update.name.slice(prefix.length);
          const ex = store.get(path);
          if (w.updateMask?.fieldPaths?.length) {
            const merged = { ...(ex?.fields || {}) };
            for (const fp of w.updateMask.fieldPaths) if (fp in (w.update.fields || {})) merged[fp] = w.update.fields[fp];
            store.set(path, { name: w.update.name, fields: merged, updateTime: nextTime() });
          } else {
            store.set(path, { name: w.update.name, fields: { ...(w.update.fields || {}) }, updateTime: nextTime() });
          }
        }
      }
      return new Response(JSON.stringify({ writeResults: writes.map(() => ({ updateTime: nextTime() })) }), { status: 200 });
    }
    const docPath = rel.replace(/^\//, '');
    const segs = docPath.split('/').filter(Boolean);
    if (method === 'GET' && segs.length === 1) {
      const docs = [];
      for (const [k, v] of store.entries()) if (k.startsWith(`${segs[0]}/`)) docs.push(v);
      return new Response(JSON.stringify({ documents: docs }), { status: 200 });
    }
    if (method === 'GET' && segs.length === 2) {
      const doc = store.get(docPath);
      return doc ? new Response(JSON.stringify(doc), { status: 200 }) : new Response('{}', { status: 404 });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };
  return { store, setRaw, getPlain, injectNextCommitConflicts, mockFetch };
}

console.log('=== SWADZY PHASE 1 BUG-FIX REGRESSION SUITE ===');

// ==================== BUG 6: NO `window is not defined` IN NODE ====================
await test('Bug 6 Regression: firebase-config.js, firebase-config.example.js, and demo-store.js load cleanly in Node without `window`', () => {
  assert.equal(typeof window, 'undefined', 'Confirm running in Node without window');
  assert.ok(FIREBASE_CONFIG.projectId, 'FIREBASE_CONFIG loaded');
  assert.equal(isFirebaseConfigured(), true);
  assert.equal(MAPS_CONFIG.routingProvider, 'NONE');
  assert.ok(EXAMPLE_FB_CONFIG.projectId);
  assert.equal(typeof loadDemoState, 'function');
});

// ==================== BUG 2: MISSING LAT/LNG -> NULL (NEVER 0,0 / ~9127 KM) + OPTION B ====================
await test('Bug 2 Regression: null/empty lat/lng never become (0,0) ~9127 km; Option B enforces GPS when deliveryRadiusKm > 0', () => {
  assert.equal(parseOptionalCoord(null, -90, 90), null);
  assert.equal(parseOptionalCoord(undefined, -90, 90), null);
  assert.equal(parseOptionalCoord('', -90, 90), null);
  assert.equal(parseOptionalCoord('   ', -180, 180), null);
  assert.equal(parseOptionalCoord(false, -90, 90), null);
  assert.equal(parseOptionalCoord(24.5385, -90, 90), 24.5385);
  assert.equal(parseOptionalCoord(95, -90, 90), null);

  assert.equal(haversineKm(24.5385, 81.307, null, null), null, 'Null customer coords must return null, NOT 9127 km');
  assert.equal(haversineKm(24.5385, 81.307, '', ''), null, 'Empty string coords must return null, NOT 9127 km');

  const restWithRadius = { name: 'Spice Hub', lat: 24.5385, lng: 81.3070, deliveryFeePaise: 2500, deliveryRadiusKm: 10 };
  // Option B: Missing GPS must throw clean GPS-required error (NOT 9127 km!)
  assert.throws(
    () => computeDeliveryFeePaise({ rest: restWithRadius, customerAddress: { line1: 'Main Road', lat: null, lng: null } }),
    /GPS location zaroori hai/i
  );
  assert.throws(
    () => computeDeliveryFeePaise({ rest: restWithRadius, customerAddress: { line1: 'Main Road', lat: '', lng: '' } }),
    /GPS location zaroori hai/i
  );

  // Without deliveryRadiusKm (0), missing GPS is allowed with base fee and distanceKm = null
  const restNoRadius = { name: 'Open Kitchen', lat: 24.5385, lng: 81.3070, deliveryFeePaise: 2500, deliveryRadiusKm: 0 };
  const noGpsOk = computeDeliveryFeePaise({ rest: restNoRadius, customerAddress: { line1: 'Main Road', lat: null, lng: '' } });
  assert.equal(noGpsOk.distanceKm, null);
  assert.equal(noGpsOk.deliveryFeePaise, 2500);
});

// ==================== BUG 3: STATIC CHECK ON app-customer.js ====================
await test('Bug 3 Regression: app-customer.js removes hardcoded Govindgarh default & clears coords on address change', () => {
  const src = fs.readFileSync(new URL('../public/js/app-customer.js', import.meta.url), 'utf8');
  assert.equal(src.includes('Near Temple Square'), false, 'Fake hardcoded default landmark removed');
  assert.equal(src.includes("city: 'Govindgarh'"), false, 'Fake hardcoded default Govindgarh city removed');
  assert.ok(src.includes('clearCoordsOnManualAddressEdit'), 'Address edit clears stale lat/lng');
  assert.ok(src.includes('Online Payment — Abhi available nahi'), 'Disabled Online Payment label present');
});

// ==================== SETUP WORKER INTEGRATION HARNESS ====================
const PROJECT_ID = 'swadzy-p1-test';
const keys = await createTestKeys();
const saHash = await hashPassword('StrongAdmin#2026');
const harness = createMockFs(PROJECT_ID, keys.pubJwk);
globalThis.fetch = harness.mockFetch;
__resetWorkerCachesForTests();

const env = {
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT_ID, client_email: 'sa@p1.iam.gserviceaccount.com', private_key: keys.privateKeyPem }),
  SUPERADMIN_EMAIL: 'admin@swadzy.p1',
  SUPERADMIN_PASSWORD_HASH: saHash,
  // Intentionally set valid Razorpay keys while ENABLE_ONLINE_PAYMENT is OFF!
  RAZORPAY_KEY_ID: 'rzp_test_123456789',
  RAZORPAY_KEY_SECRET: 'rzp_secret_987654321',
  RAZORPAY_WEBHOOK_SECRET: 'wh_secret_p1',
  ASSETS: { fetch: async () => new Response('OK', { status: 200 }) }
};

const mkTok = async (uid, claims = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: 'p1-kid' };
  const payload = { aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}`, sub: uid, user_id: uid, iat: now - 5, exp: now + 3600, ...claims };
  const data = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(data));
  return `${data}.${b64url(new Uint8Array(sig))}`;
};

const api = async (path, body, token = null, extraHeaders = {}, method = 'POST') => {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  const req = new Request(`https://swadzy.p1${path}`, {
    method, headers,
    body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
  });
  const res = await worker.fetch(req, env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

harness.setRaw('staff_sessions/superadmin_primary', { role: 'superadmin', sessionVersion: 1, disabled: false });
harness.setRaw('staff_sessions/staff_r1', { role: 'restaurant', restaurantId: 'rest_1', sessionVersion: 1, disabled: false });
harness.setRaw('restaurants/rest_1', { restaurantId: 'rest_1', ownerUid: 'staff_r1', name: 'Spice Hub', lat: 24.5385, lng: 81.3070, deliveryRadiusKm: 10, isOpen: true, approvalStatus: 'approved', markupEnabled: false, deliveryFeePaise: 2500, minimumOrderPaise: 10000 });
harness.setRaw('platformSettings/public', { brandName: 'Swadzy', taxBps: 0, platformFeePaise: 500 });

const admTok = await mkTok('superadmin_primary', { role: 'superadmin', sessionVersion: 1 });
const restTok = await mkTok('staff_r1', { role: 'restaurant', restaurantId: 'rest_1', sessionVersion: 1 });
const custTok = await mkTok('cust_p1', { email: 'cust@p1.test', email_verified: true, firebase: { sign_in_provider: 'password' } });

// ==================== HARD RULE: ONLINE PAYMENT DISABLED EVEN WHEN KEYS ARE SET ====================
await test('Hard Rule Regression: Online Payment rejected with same message even when Razorpay keys are set (ENABLE_ONLINE_PAYMENT off)', async () => {
  assert.equal(isRazorpayConfigured(env), true, 'Keys are configured');
  assert.equal(isOnlinePaymentEnabled(env), false, 'Master switch is OFF by default');

  const cfg = await api('/api/payments/config', null, null, {}, 'GET');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.data.razorpayEnabled, false);
  assert.equal(cfg.data.onlinePaymentLabel, 'Abhi available nahi');

  const ord = await api('/api/orders/create', {
    restaurantId: 'rest_1',
    items: [{ itemId: 'item_p1', quantity: 1 }],
    deliveryAddress: { line1: 'Main Road', lat: 24.5385, lng: 81.3070 },
    paymentMethod: 'RAZORPAY'
  }, custTok);
  assert.equal(ord.status, 400);
  assert.equal(ord.data.error, ONLINE_PAYMENT_DISABLED_MESSAGE);

  const cOrd = await api('/api/payments/razorpay/create-order', { orderId: 'ORD_ANY' }, custTok);
  assert.equal(cOrd.status, 503);
  assert.equal(cOrd.data.error, ONLINE_PAYMENT_DISABLED_MESSAGE);

  const vOrd = await api('/api/payments/razorpay/verify', { orderId: 'ORD_ANY' }, custTok);
  assert.equal(vOrd.status, 503);
  assert.equal(vOrd.data.error, ONLINE_PAYMENT_DISABLED_MESSAGE);

  const wh = await api('/api/payments/razorpay/webhook', '{}', null, { 'X-Razorpay-Signature': 'abc' });
  assert.equal(wh.status, 503);
  assert.equal(wh.data.error, ONLINE_PAYMENT_DISABLED_MESSAGE);
});

// ==================== BUG 1: TRANSACTIONAL handleOrderCreate (WALLET / STOCK / COUPON / SAFE RETRY) ====================
await test('Bug 1 Regression: Concurrent orders cannot double-spend wallet or overrun stock/coupon; safe retry recovers from transient 409', async () => {
  harness.setRaw('menuItems/item_p1', { itemId: 'item_p1', restaurantId: 'rest_1', title: 'Paneer', veg: true, availability: true, stock: 1, pricePaise: 20000 });
  harness.setRaw('restaurantMenuItems/item_p1', { itemId: 'item_p1', restaurantId: 'rest_1', title: 'Paneer', veg: true, availability: true, stock: 1, basePricePaise: 20000 });
  harness.setRaw('coupons/ONCE50', { couponId: 'ONCE50', code: 'ONCE50', active: true, discountType: 'FLAT', discountValue: 5000, minimumOrderPaise: 10000, usageLimit: 1, usedCount: 0, spentPaise: 0 });
  harness.setRaw('customerProfiles/cust_p1', { uid: 'cust_p1', walletBalancePaise: 10000, orderCount: 0, savedAddresses: [], favorites: [] });

  // Inject 1 transient Firestore 409 conflict -> safe retry must succeed automatically!
  harness.injectNextCommitConflicts(1);
  const res1 = await api('/api/orders/create', {
    idempotencyKey: 'p1_tx_retry_1',
    restaurantId: 'rest_1',
    items: [{ itemId: 'item_p1', quantity: 1 }],
    deliveryAddress: { line1: 'Main Road', lat: 24.5385, lng: 81.3070 },
    couponCode: 'ONCE50',
    useWallet: true,
    paymentMethod: 'COD'
  }, custTok);
  assert.equal(res1.status, 201, 'Safe retry succeeded after transient 409');
  assert.equal(harness.getPlain('menuItems/item_p1').stock, 0);
  assert.equal(harness.getPlain('menuItems/item_p1').availability, false);
  assert.equal(harness.getPlain('coupons/ONCE50').usedCount, 1);
  assert.equal(harness.getPlain('customerProfiles/cust_p1').walletBalancePaise, 0);
  assert.equal(harness.getPlain('customerProfiles/cust_p1').orderCount, 1);

  // Concurrent second order (different idempotencyKey) fails cleanly — no stock overrun, no wallet double-spend!
  const res2 = await api('/api/orders/create', {
    idempotencyKey: 'p1_tx_second',
    restaurantId: 'rest_1',
    items: [{ itemId: 'item_p1', quantity: 1 }],
    deliveryAddress: { line1: 'Main Road', lat: 24.5385, lng: 81.3070 },
    couponCode: 'ONCE50',
    useWallet: true,
    paymentMethod: 'COD'
  }, custTok);
  assert.equal(res2.status, 400);

  // Same idempotencyKey returns deduplicated order
  const resDup = await api('/api/orders/create', {
    idempotencyKey: 'p1_tx_retry_1',
    restaurantId: 'rest_1',
    items: [{ itemId: 'item_p1', quantity: 1 }],
    deliveryAddress: { line1: 'Main Road', lat: 24.5385, lng: 81.3070 },
    couponCode: 'ONCE50',
    useWallet: true,
    paymentMethod: 'COD'
  }, custTok);
  assert.equal(resDup.status, 200);
  assert.equal(resDup.data.deduplicated, true);
  assert.equal(resDup.data.orderId, res1.data.orderId);

  // ==================== BUG 4: CANCEL & REJECT RESTORE STOCK, COUPON, ORDERCOUNT & WALLET EXACTLY ONCE ====================
  const can1 = await api('/api/orders/cancel', { orderId: res1.data.orderId, reason: 'Testing cancel restore' }, custTok);
  assert.equal(can1.status, 200);
  assert.equal(can1.data.inventoryRestored, true);
  assert.equal(can1.data.walletRefundedPaise, 10000);
  assert.equal(harness.getPlain('menuItems/item_p1').stock, 1, 'Stock restored on cancel');
  assert.equal(harness.getPlain('menuItems/item_p1').availability, true, 'Depleted availability restored on cancel');
  assert.equal(harness.getPlain('restaurantMenuItems/item_p1').stock, 1);
  assert.equal(harness.getPlain('coupons/ONCE50').usedCount, 0, 'Coupon usedCount restored on cancel');
  assert.equal(harness.getPlain('coupons/ONCE50').spentPaise, 0, 'Coupon spentPaise restored on cancel');
  assert.equal(harness.getPlain('customerProfiles/cust_p1').orderCount, 0, 'Customer orderCount restored on cancel');
  assert.equal(harness.getPlain('customerProfiles/cust_p1').walletBalancePaise, 10000, 'Customer wallet restored on cancel');

  // Second cancel attempt blocked with 409 — NEVER double-restores!
  const can2 = await api('/api/orders/cancel', { orderId: res1.data.orderId, reason: 'Duplicate cancel' }, custTok);
  assert.equal(can2.status, 409);
  assert.equal(harness.getPlain('menuItems/item_p1').stock, 1);
  assert.equal(harness.getPlain('customerProfiles/cust_p1').walletBalancePaise, 10000);

  // Now verify Restaurant REJECT also restores stock, coupon, orderCount & wallet exactly once
  const resRejOrd = await api('/api/orders/create', {
    idempotencyKey: 'p1_for_reject',
    restaurantId: 'rest_1',
    items: [{ itemId: 'item_p1', quantity: 1 }],
    deliveryAddress: { line1: 'Main Road', lat: 24.5385, lng: 81.3070 },
    couponCode: 'ONCE50',
    useWallet: true,
    paymentMethod: 'COD'
  }, custTok);
  assert.equal(resRejOrd.status, 201);
  assert.equal(harness.getPlain('menuItems/item_p1').stock, 0);
  assert.equal(harness.getPlain('coupons/ONCE50').usedCount, 1);
  assert.equal(harness.getPlain('customerProfiles/cust_p1').orderCount, 1);
  assert.equal(harness.getPlain('customerProfiles/cust_p1').walletBalancePaise, 0);

  const rej1 = await api('/api/orders/status', { orderId: resRejOrd.data.orderId, nextStatus: 'REJECTED' }, restTok);
  assert.equal(rej1.status, 200);
  assert.equal(rej1.data.inventoryRestored, true);
  assert.equal(harness.getPlain('menuItems/item_p1').stock, 1, 'Stock restored on restaurant reject');
  assert.equal(harness.getPlain('menuItems/item_p1').availability, true);
  assert.equal(harness.getPlain('coupons/ONCE50').usedCount, 0, 'Coupon restored on reject');
  assert.equal(harness.getPlain('coupons/ONCE50').spentPaise, 0);
  assert.equal(harness.getPlain('customerProfiles/cust_p1').orderCount, 0, 'orderCount restored on reject');
  assert.equal(harness.getPlain('customerProfiles/cust_p1').walletBalancePaise, 10000, 'Wallet restored on reject');
});

// ==================== BUG 5: ATTACKER CANNOT LOCK OUT REAL ADMIN FROM ANOTHER IP ====================
await test('Bug 5 Regression: 5 wrong logins lock attacker IP (429), while real admin from clean IP logs in cleanly (200)', async () => {
  for (let i = 0; i < 5; i++) {
    const r = await api('/api/login', { email: 'admin@swadzy.p1', password: 'wrong-password' }, null, { 'CF-Connecting-IP': '198.51.100.10' });
    assert.equal(r.status, 401);
  }
  // Attacker IP is now locked out (brute-force protection intact!)
  const attackerLocked = await api('/api/login', { email: 'admin@swadzy.p1', password: 'StrongAdmin#2026' }, null, { 'CF-Connecting-IP': '198.51.100.10' });
  assert.equal(attackerLocked.status, 429);

  // Genuine Admin from their own IP is NOT locked out!
  const realAdminOk = await api('/api/login', { email: 'admin@swadzy.p1', password: 'StrongAdmin#2026' }, null, { 'CF-Connecting-IP': '203.0.113.55' });
  assert.equal(realAdminOk.status, 200);
  assert.equal(realAdminOk.data.role, 'superadmin');

  // Attacker IP remains locked!
  const stillLocked = await api('/api/login', { email: 'admin@swadzy.p1', password: 'StrongAdmin#2026' }, null, { 'CF-Connecting-IP': '198.51.100.10' });
  assert.equal(stillLocked.status, 429);
});

console.log(`\n=== PHASE 1 SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
