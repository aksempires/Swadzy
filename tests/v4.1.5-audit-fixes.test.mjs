/**
 * SWADZY V4.1.5 — DEEP SECURITY & LIVE-TESTING AUDIT REGRESSION SUITE (8 TESTS)
 * Exercises real Worker endpoints & JS behavioural helpers (no source-text grep assertions).
 * Run with Node.js >= 18:
 *   node tests/v4.1.5-audit-fixes.test.mjs
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import worker, {
  hashPassword,
  __resetWorkerCachesForTests
} from '../src/worker.js';
import { shouldPollMyOrders } from '../public/js/api-service.js';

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

const b64url = (bytes) => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function createTestKeys() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify']
  );
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  pubJwk.kid = 'v415-kid'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';
  return { privateKey: pair.privateKey, privateKeyPem, pubJwk };
}

function toFsValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFsValue) } };
  if (typeof v === 'object') {
    const f = {}; for (const [k, val] of Object.entries(v)) if (val !== undefined) f[k] = toFsValue(val);
    return { mapValue: { fields: f } };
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
  if ('mapValue' in v) { const o = {}; for (const [k, val] of Object.entries(v.mapValue.fields || {})) o[k] = decodeFs(val); return o; }
  return null;
}

const PROJECT_ID = 'swadzy-v415-test';
const keys = await createTestKeys();
const saHash = await hashPassword('Admin415#Pass');
const prefix = `projects/${PROJECT_ID}/databases/(default)/documents/`;
const store = new Map();
let seq = 1;
const nextTime = () => `2027-01-01T03:00:${String(seq++).padStart(2, '0')}Z`;
const setRaw = (path, obj) => {
  const f = {}; for (const [k, v] of Object.entries(obj || {})) if (v !== undefined) f[k] = toFsValue(v);
  store.set(path, { name: prefix + path, fields: f, updateTime: nextTime() });
};
const getPlain = (path) => {
  const d = store.get(path); if (!d) return null;
  const o = {}; for (const [k, v] of Object.entries(d.fields || {})) o[k] = decodeFs(v); return o;
};

globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  const method = (init.method || 'GET').toUpperCase();
  if (u.hostname === 'oauth2.googleapis.com') return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
  if (u.hostname === 'www.googleapis.com') return new Response(JSON.stringify({ keys: [keys.pubJwk] }), { status: 200 });
  if (u.hostname === 'fcm.googleapis.com') return new Response(JSON.stringify({ name: 'ok' }), { status: 200 });
  if (u.hostname === 'firestore.googleapis.com') {
    const basePath = `/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
    const rel = u.pathname.slice(basePath.length);
    if (rel === ':runQuery' && method === 'POST') return new Response(JSON.stringify([]), { status: 200 });
    if (rel === ':beginTransaction') return new Response(JSON.stringify({ transaction: `tx_${seq++}` }), { status: 200 });
    if (rel === ':rollback') return new Response('{}', { status: 200 });
    if (rel === ':commit') {
      const body = JSON.parse(init.body || '{}');
      for (const w of (body.writes || [])) {
        const docName = w.update?.name || w.delete;
        const p = docName.slice(prefix.length);
        const ex = store.get(p);
        if (w.currentDocument?.exists === false && ex) return new Response(JSON.stringify({ error: { status: 'ALREADY_EXISTS' } }), { status: 409 });
        if (w.currentDocument?.updateTime && (!ex || ex.updateTime !== w.currentDocument.updateTime)) return new Response(JSON.stringify({ error: { status: 'FAILED_PRECONDITION' } }), { status: 409 });
      }
      for (const w of (body.writes || [])) {
        if (w.delete) store.delete(w.delete.slice(prefix.length));
        else if (w.update) {
          const p = w.update.name.slice(prefix.length);
          const ex = store.get(p);
          if (w.updateMask?.fieldPaths?.length) {
            const merged = { ...(ex?.fields || {}) };
            for (const fp of w.updateMask.fieldPaths) if (fp in (w.update.fields || {})) merged[fp] = w.update.fields[fp];
            store.set(p, { name: w.update.name, fields: merged, updateTime: nextTime() });
          } else {
            store.set(p, { name: w.update.name, fields: { ...(w.update.fields || {}) }, updateTime: nextTime() });
          }
        }
      }
      return new Response(JSON.stringify({ writeResults: [] }), { status: 200 });
    }
    const dp = rel.replace(/^\//, '');
    const segs = dp.split('/').filter(Boolean);
    if (method === 'GET' && segs.length === 1) {
      const docs = []; for (const [k, v] of store.entries()) if (k.startsWith(`${segs[0]}/`)) docs.push(v);
      return new Response(JSON.stringify({ documents: docs }), { status: 200 });
    }
    if (method === 'GET' && segs.length === 2) {
      const d = store.get(dp); return d ? new Response(JSON.stringify(d), { status: 200 }) : new Response('{}', { status: 404 });
    }
  }
  throw new Error(`Unexpected fetch ${method} ${url}`);
};
__resetWorkerCachesForTests();

const env = {
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT_ID, client_email: 'sa@v415.iam.gserviceaccount.com', private_key: keys.privateKeyPem }),
  SUPERADMIN_EMAIL: 'admin@v415.test',
  SUPERADMIN_PASSWORD_HASH: saHash,
  ASSETS: { fetch: async () => new Response('OK', { status: 200 }) }
};
const mkTok = async (uid, claims = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'v415-kid' }))}.${b64url(JSON.stringify({ aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}`, sub: uid, user_id: uid, iat: now - 5, exp: now + 3600, ...claims }))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(data));
  return `${data}.${b64url(new Uint8Array(sig))}`;
};
const api = async (path, body, token = null, method = 'POST') => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://swadzy.v415${path}`, {
    method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined
  }), env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

setRaw('staff_sessions/superadmin_primary', { role: 'superadmin', sessionVersion: 1, disabled: false });
setRaw('staff_sessions/staff_r1', { role: 'restaurant', restaurantId: 'rest_1', sessionVersion: 1, disabled: false });
setRaw('staff_sessions/staff_k1', { role: 'kitchen', restaurantId: 'rest_1', sessionVersion: 1, disabled: false });
setRaw('staff_sessions/staff_rid1', { role: 'rider', riderId: 'rid_1', sessionVersion: 1, disabled: false });
setRaw('restaurants/rest_1', { restaurantId: 'rest_1', ownerUid: 'staff_r1', name: 'Govindgarh Bistro', lat: 24.3742, lng: 81.3008, locationVerified: true, isOpen: true, approvalStatus: 'approved', suspended: false, ratingAvg: 4.5, ratingCount: 2 });
setRaw('platformSettings/public', { brandName: 'Swadzy', autoAssignRider: true, taxBps: 0, platformFeePaise: 500 });

const admTok = await mkTok('superadmin_primary', { role: 'superadmin', sessionVersion: 1 });
const restTok = await mkTok('staff_r1', { role: 'restaurant', restaurantId: 'rest_1', sessionVersion: 1 });
const kdsTok = await mkTok('staff_k1', { role: 'kitchen', restaurantId: 'rest_1', sessionVersion: 1 });
const custTok = await mkTok('cust_v415', { email: 'cust@v415.test', email_verified: true, firebase: { sign_in_provider: 'password' } });

console.log('=== SWADZY V4.1.5 AUDIT REGRESSION SUITE ===');

await test('AUDIT-01: shouldPollMyOrders stays true while ordersListenerDead is true even if ordersError text is empty; stops on recovery', () => {
  const user = { uid: 'cust_v415', role: 'customer', isGuest: false };
  assert.equal(shouldPollMyOrders({ isLive: true, activeTab: 'orders', currentUser: user, ordersError: '', ordersListenerDead: false }), false);
  assert.equal(shouldPollMyOrders({ isLive: true, activeTab: 'orders', currentUser: user, ordersError: '', ordersListenerDead: true }), true);
  assert.equal(shouldPollMyOrders({ isLive: true, activeTab: 'orders', currentUser: user, ordersError: 'permission-denied', ordersListenerDead: true }), true);
  assert.equal(shouldPollMyOrders({ isLive: true, activeTab: 'home', currentUser: user, ordersError: '', ordersListenerDead: true }), false);
});

await test('AUDIT-03: handleCustomerProfileSave patches ONLY safe fields inside transaction and NEVER overwrites walletBalancePaise or orderCount', async () => {
  setRaw('customerProfiles/cust_v415', { uid: 'cust_v415', displayName: 'Old', walletBalancePaise: 25000, orderCount: 7, favorites: [] });
  const res = await api('/api/customer/profile', {
    displayName: 'Atul',
    walletBalancePaise: 0,
    orderCount: 0,
    favorites: ['rest_1']
  }, custTok);
  assert.equal(res.status, 200);
  const saved = getPlain('customerProfiles/cust_v415');
  assert.equal(saved.displayName, 'Atul');
  assert.deepEqual(saved.favorites, ['rest_1']);
  assert.equal(saved.walletBalancePaise, 25000, 'Wallet balance untouched by profile patch');
  assert.equal(saved.orderCount, 7, 'Order count untouched by profile patch');
});

await test('AUDIT-04: NaN strings ("abc") rejected with 400 across ALL monetary endpoints (refund, wallet, COD, incentive, coupon, menu)', async () => {
  setRaw('riderProfiles/staff_rid1', { riderUid: 'staff_rid1', name: 'Ravi', approvalStatus: 'approved', suspended: false, availability: true, codHoldingPaise: 10000, totalEarningsPaise: 0, incentiveEarnedPaise: 0 });
  setRaw('customerOrders/ORD_NAN', { orderId: 'ORD_NAN', customerUid: 'cust_v415', paymentMethod: 'COD', paymentStatus: 'COD_COLLECTED', totalPaise: 10000, walletUsedPaise: 0, orderStatus: 'DELIVERED' });

  assert.equal((await api('/api/admin/refunds/create', { orderId: 'ORD_NAN', mode: 'WALLET', amountPaise: 'abc' }, admTok)).status, 400);
  assert.equal((await api('/api/admin/rider/cod-reconcile', { riderUid: 'staff_rid1', amountPaise: 'abc' }, admTok)).status, 400);
  assert.equal((await api('/api/admin/rider/incentive', { riderUid: 'staff_rid1', amountPaise: 'abc' }, admTok)).status, 400);
  assert.equal((await api('/api/admin/customer/wallet-credit', { customerUid: 'cust_v415', amountPaise: 'abc' }, admTok)).status, 400);
  assert.equal((await api('/api/admin/coupons/save', { code: 'NANBAD', discountType: 'FLAT', discountValue: 'abc' }, admTok)).status, 400);
  assert.equal((await api('/api/menu/save', { title: 'NaN Dish', basePricePaise: 'abc' }, restTok)).status, 400);

  // Verify balances were NOT corrupted to NaN
  assert.equal(getPlain('customerProfiles/cust_v415').walletBalancePaise, 25000);
  assert.equal(getPlain('riderProfiles/staff_rid1').codHoldingPaise, 10000);
});

await test('AUDIT-05: handleCreateReview runs transactionally, updates restaurant rating once, and blocks duplicate review (409)', async () => {
  setRaw('customerOrders/ORD_REV_1', { orderId: 'ORD_REV_1', customerUid: 'cust_v415', restaurantId: 'rest_1', orderStatus: 'DELIVERED' });
  const r1 = await api('/api/reviews/create', { orderId: 'ORD_REV_1', rating: 5, comment: 'Great!' }, custTok);
  assert.equal(r1.status, 201);
  assert.equal(getPlain('restaurants/rest_1').ratingCount, 3);
  const r2 = await api('/api/reviews/create', { orderId: 'ORD_REV_1', rating: 1, comment: 'Dup' }, custTok);
  assert.equal(r2.status, 409);
  assert.equal(getPlain('restaurants/rest_1').ratingCount, 3);
});

await test('AUDIT-06: handleKitchenPriority & handleKitchenDelay reject DELIVERED, CANCELLED, and OUT_FOR_DELIVERY orders (409)', async () => {
  for (const st of ['DELIVERED', 'CANCELLED', 'REJECTED', 'OUT_FOR_DELIVERY']) {
    setRaw(`restaurantOrders/ORD_TERM_${st}`, { orderId: `ORD_TERM_${st}`, restaurantId: 'rest_1', orderStatus: st, preparationEstimateMins: 20 });
    assert.equal((await api('/api/kitchen/priority', { orderId: `ORD_TERM_${st}`, priority: 'HIGH' }, kdsTok)).status, 409);
    assert.equal((await api('/api/kitchen/delay', { orderId: `ORD_TERM_${st}`, extraMins: 10 }, kdsTok)).status, 409);
  }
  // Active PREPARING order still succeeds & handles NaN extraMins safely (defaults to 10)
  setRaw('restaurantOrders/ORD_PREP_OK', { orderId: 'ORD_PREP_OK', restaurantId: 'rest_1', orderStatus: 'PREPARING', preparationEstimateMins: 20 });
  const okDelay = await api('/api/kitchen/delay', { orderId: 'ORD_PREP_OK', extraMins: 'abc' }, kdsTok);
  assert.equal(okDelay.status, 200);
  assert.equal(okDelay.data.preparationEstimateMins, 30);
});

await test('AUDIT-08: Auto-assign locks riderProfiles.activeOrderId inside transaction so a busy rider is NOT double-assigned to two orders', async () => {
  setRaw('riderProfiles/staff_rid1', { riderUid: 'staff_rid1', name: 'Ravi', phone: '+919800011111', approvalStatus: 'approved', suspended: false, availability: true, activeOrderId: null });
  setRaw('restaurantOrders/ORD_AA_1', { orderId: 'ORD_AA_1', restaurantId: 'rest_1', restaurantName: 'Govindgarh Bistro', orderStatus: 'PREPARING', itemSnapshots: [{ itemId: 'm1', quantity: 1 }] });
  setRaw('customerOrders/ORD_AA_1', { orderId: 'ORD_AA_1', customerUid: 'cust_v415', restaurantId: 'rest_1', orderStatus: 'PREPARING', paymentMethod: 'COD', totalPaise: 14000 });
  setRaw('restaurantOrders/ORD_AA_2', { orderId: 'ORD_AA_2', restaurantId: 'rest_1', restaurantName: 'Govindgarh Bistro', orderStatus: 'PREPARING', itemSnapshots: [{ itemId: 'm1', quantity: 1 }] });
  setRaw('customerOrders/ORD_AA_2', { orderId: 'ORD_AA_2', customerUid: 'cust_v415', restaurantId: 'rest_1', orderStatus: 'PREPARING', paymentMethod: 'COD', totalPaise: 14000 });

  const r1 = await api('/api/orders/status', { orderId: 'ORD_AA_1', nextStatus: 'READY_FOR_PICKUP' }, restTok);
  assert.equal(r1.status, 200);
  assert.equal(r1.data.autoAssignedRiderUid, 'staff_rid1');
  assert.equal(getPlain('riderProfiles/staff_rid1').activeOrderId, 'ORD_AA_1');

  // Second order marked READY_FOR_PICKUP must NOT double-assign staff_rid1!
  const r2 = await api('/api/orders/status', { orderId: 'ORD_AA_2', nextStatus: 'READY_FOR_PICKUP' }, restTok);
  assert.equal(r2.status, 200);
  assert.equal(r2.data.autoAssignedRiderUid, null, 'Busy rider must not be double-assigned');
  assert.equal(r2.data.orderStatus, 'READY_FOR_PICKUP');
});

await test('AUDIT-07: /api/push/unregister removes device token cleanly on logout', async () => {
  assert.equal((await api('/api/push/register', { token: 'device_logout_token_1234567890' }, custTok)).status, 200);
  assert.deepEqual(getPlain('push_tokens/cust_v415').tokens, ['device_logout_token_1234567890']);
  assert.equal((await api('/api/push/unregister', { token: 'device_logout_token_1234567890' }, custTok)).status, 200);
  assert.deepEqual(getPlain('push_tokens/cust_v415').tokens, []);
});

await test('V4.1.5 Health Check: /api/health reports current package version 5.1.0 and keeps razorpayEnabled false by default', async () => {
  const res = await worker.fetch(new Request('https://swadzy.v415/api/health'), env);
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.version, '5.1.0');
  assert.equal(data.razorpayEnabled, false);
});

console.log(`\n=== V4.1.5 AUDIT SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
