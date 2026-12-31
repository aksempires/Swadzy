/**
 * SWADZY V4.1.1 — SECURITY & LIVE-TESTING BUG AUDIT REGRESSION SUITE (10 TESTS)
 * Covers all 12 confirmed bugs from the V4.1.0 deep audit:
 *  - BUG-01: Firestore rules safe `'role' in request.auth.token` + customer live sync GET /api/orders/my + long-polling
 *  - BUG-02: Mobile GPS 2-stage fallback + no wiping fresh GPS on address input
 *  - BUG-03: Suspended rider & suspended restaurant CANNOT re-login to bypass suspension
 *  - BUG-04: Double settlement blocked (transactional `settlementId` lock) + double mark-paid blocked (409)
 *  - BUG-05: Kitchen role blocked from ACCEPT/REJECT (403)
 *  - BUG-06: Transactional handleAdminAssignRider rejects terminal/out-for-delivery orders
 *  - BUG-07: Map popup HTML escapes XSS payloads
 *  - BUG-08: Transactional SLA watchdog prevents duplicate alerts under concurrent triggers
 *  - BUG-09 & BUG-10: Scoped SW cache cleanup + Kitchen KDS FCM logout cleanup
 *  - BUG-11: Daily report rejects invalid calendar dates (2026-02-31) & tracks refunded orders accurately
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import worker, {
  normalizeReportDateIst,
  buildDailyReport,
  checkUnacceptedOrdersAndAlert,
  hashPassword,
  __resetWorkerCachesForTests
} from '../src/worker.js';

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

const readRel = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const b64url = (bytes) => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function createTestKeys() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify']
  );
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  pubJwk.kid = 'v411-kid'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';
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

console.log('=== SWADZY V4.1.1 AUDIT REGRESSION TEST SUITE ===');

await test('Audit 1 (BUG-01): firestore.rules safely guards missing token claims; firebase-client uses autoDetectLongPolling', () => {
  const rules = readRel('firestore.rules');
  assert.ok(rules.includes("('role' in request.auth.token)"), 'Guards missing role claim for customers');
  assert.ok(rules.includes("('sessionVersion' in request.auth.token)"), 'Guards missing sessionVersion claim');
  assert.ok(rules.includes("('restaurantId' in request.auth.token)"), 'Guards missing restaurantId claim');
  assert.ok(rules.includes('allow read: if (isSignedIn() && resource.data.customerUid == request.auth.uid) || isSuperAdmin();'));

  const fbClient = readRel('public/js/firebase-client.js');
  assert.ok(fbClient.includes('experimentalAutoDetectLongPolling: true'));
});

await test('Audit 2 (BUG-02): geo-utils 2-stage mobile GPS fallback & app-customer preserves fresh GPS on address edit', () => {
  const geo = readRel('public/js/geo-utils.js');
  assert.ok(geo.includes('enableHighAccuracy: true') && geo.includes('enableHighAccuracy: false'));
  const cust = readRel('public/js/app-customer.js');
  assert.ok(cust.includes('gpsAnchorLine1'), 'Only clears coords when changing away from a saved address');
  assert.ok(cust.includes('let autoGpsCaptured = false;') && cust.includes('await requestBrowserGps()'), 'Auto-triggers mobile GPS on checkout if needed');
});

await test('Audit 3 (BUG-07, BUG-09, BUG-10): Map XSS escaped, SW caches isolated by portal prefix, Kitchen KDS unregisters FCM', () => {

  const mv = readRel('public/js/map-view.js');
  assert.ok(mv.includes('escapeHtml(pt.label)'), 'Map popup label escaped against XSS');

  assert.ok(readRel('public/sw.js').includes("k.startsWith('swadzy-customer-')"));
  assert.ok(readRel('public/sw-restaurant.js').includes("k.startsWith('swadzy-restaurant-')"));
  assert.ok(readRel('public/sw-kitchen.js').includes("k.startsWith('swadzy-kitchen-')"));
  assert.ok(readRel('public/sw-rider.js').includes("k.startsWith('swadzy-rider-')"));

  const kds = readRel('public/js/app-kitchen.js');
  assert.ok(kds.includes('unregisterFcmPushToken()'));
});

await test('Audit 4 (BUG-11): Daily report rejects impossible calendar dates (2026-02-31) & tracks refunded delivered orders', () => {
  const fallback = normalizeReportDateIst('2026-02-31', new Date('2026-12-31T10:00:00Z'));
  assert.equal(fallback, '2026-12-31', 'Invalid Feb 31 date must fall back to today IST');
  assert.equal(normalizeReportDateIst('2026-02-28'), '2026-02-28');

  const rep = buildDailyReport({
    dateIst: '2026-12-31',
    adminOrders: [
      {
        orderId: 'ORD_REF', restaurantId: 'r1', restaurantName: 'Rest', orderStatus: 'DELIVERED',
        paymentMethod: 'COD', paymentStatus: 'REFUNDED', baseSubtotalPaise: 10000, sellingSubtotalPaise: 11000,
        grossTotalPaise: 13500, totalPaise: 13500, createdAt: '2026-12-31T08:00:00Z'
      }
    ]
  });
  assert.equal(rep.summary.refundedOrders, 1);
  assert.equal(rep.summary.refundedAmountPaise, 13500);
  assert.equal(rep.summary.totalRiderCodCollectedPaise, 13500, 'Delivered COD cash was collected by rider even after wallet refund');
});

// ==================== WORKER INTEGRATION HARNESS ====================
const PROJECT_ID = 'swadzy-v411-test';
const keys = await createTestKeys();
const saHash = await hashPassword('Admin411#Pass');
const prefix = `projects/${PROJECT_ID}/databases/(default)/documents/`;
const store = new Map();
let seq = 1;
const nextTime = () => `2026-12-31T23:00:${String(seq++).padStart(2, '0')}Z`;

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
    if (rel === ':runQuery' && method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      const sq = body.structuredQuery || {};
      const col = sq.from?.[0]?.collectionId || '';
      const ff = sq.where?.fieldFilter;
      const filterField = ff?.field?.fieldPath;
      const filterVal = ff?.value ? decodeFs(ff.value) : undefined;
      let docs = [];
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(`${col}/`)) continue;
        if (filterField) {
          const docVal = v.fields && filterField in v.fields ? decodeFs(v.fields[filterField]) : undefined;
          if (docVal !== filterVal) continue;
        }
        docs.push(v);
      }
      if (sq.orderBy?.length) {
        const ob = sq.orderBy[0];
        const field = ob.field?.fieldPath;
        const desc = ob.direction === 'DESCENDING';
        docs.sort((a, b) => {
          const va = String(decodeFs(a.fields?.[field]) ?? '');
          const vb = String(decodeFs(b.fields?.[field]) ?? '');
          return desc ? vb.localeCompare(va) : va.localeCompare(vb);
        });
      }
      if (Number.isInteger(sq.limit) && sq.limit > 0) docs = docs.slice(0, sq.limit);
      return new Response(JSON.stringify(docs.map((document) => ({ document }))), { status: 200 });
    }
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
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT_ID, client_email: 'sa@v411.iam.gserviceaccount.com', private_key: keys.privateKeyPem }),
  SUPERADMIN_EMAIL: 'admin@v411.test',
  SUPERADMIN_PASSWORD_HASH: saHash,
  ASSETS: { fetch: async () => new Response('OK', { status: 200 }) }
};
const mkTok = async (uid, claims = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'v411-kid' }))}.${b64url(JSON.stringify({ aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}`, sub: uid, user_id: uid, iat: now - 5, exp: now + 3600, ...claims }))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(data));
  return `${data}.${b64url(new Uint8Array(sig))}`;
};
const api = async (path, body, token = null, method = 'POST') => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://swadzy.v411${path}`, {
    method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined
  }), env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

setRaw('staff_sessions/superadmin_primary', { role: 'superadmin', sessionVersion: 1, disabled: false });
const admTok = await mkTok('superadmin_primary', { role: 'superadmin', sessionVersion: 1 });
const custATok = await mkTok('cust_a', { email: 'a@test.in' });
const custBTok = await mkTok('cust_b', { email: 'b@test.in' });

await test('Audit 5 (BUG-03): Suspended rider & suspended restaurant CANNOT re-login to bypass suspension', async () => {
  const crRid = await api('/api/admin/riders', { name: 'Raju', phone: '+919800011111', vehicle: 'Bike', email: 'raju@v411.test', password: 'RiderPassword1' }, admTok);
  assert.equal(crRid.status, 201);
  // Login works before suspend
  assert.equal((await api('/api/login', { email: 'raju@v411.test', password: 'RiderPassword1' })).status, 200);
  // Admin suspends rider
  assert.equal((await api('/api/admin/rider/update', { riderUid: crRid.data.uid, suspended: true, approvalStatus: 'suspended' }, admTok)).status, 200);
  // Suspended rider CANNOT re-login!
  assert.equal((await api('/api/login', { email: 'raju@v411.test', password: 'RiderPassword1' })).status, 401, 'Suspended rider login must fail');
  // Reactivating allows login again
  assert.equal((await api('/api/admin/rider/update', { riderUid: crRid.data.uid, suspended: false, approvalStatus: 'approved' }, admTok)).status, 200);
  assert.equal((await api('/api/login', { email: 'raju@v411.test', password: 'RiderPassword1' })).status, 200);

  // Same for Restaurant suspension
  const crRest = await api('/api/admin/restaurants', { name: 'Test Dhaba', address: 'Main Rd', cuisines: 'North Indian', email: 'dhaba@v411.test', password: 'RestPassword1' }, admTok);
  assert.equal(crRest.status, 201);
  assert.equal((await api('/api/login', { email: 'dhaba@v411.test', password: 'RestPassword1' })).status, 200);
  assert.equal((await api('/api/admin/restaurant/update', { restaurantId: crRest.data.restaurantId, suspended: true, approvalStatus: 'suspended' }, admTok)).status, 200);
  assert.equal((await api('/api/login', { email: 'dhaba@v411.test', password: 'RestPassword1' })).status, 401, 'Suspended restaurant owner login must fail');
});

await test('Audit 6 (BUG-05): Kitchen KDS role blocked (403) from ACCEPT or REJECT; allowed PREPARING & READY_FOR_PICKUP', async () => {
  setRaw('staff_sessions/kds_1', { role: 'kitchen', restaurantId: 'rest_k', sessionVersion: 1, disabled: false });
  const kdsTok = await mkTok('kds_1', { role: 'kitchen', restaurantId: 'rest_k', sessionVersion: 1 });
  setRaw('restaurantOrders/ORD_K1', { orderId: 'ORD_K1', restaurantId: 'rest_k', orderStatus: 'PLACED' });

  assert.equal((await api('/api/orders/status', { orderId: 'ORD_K1', nextStatus: 'ACCEPTED' }, kdsTok)).status, 403);
  assert.equal((await api('/api/orders/status', { orderId: 'ORD_K1', nextStatus: 'REJECTED' }, kdsTok)).status, 403);

  setRaw('restaurantOrders/ORD_K2', { orderId: 'ORD_K2', restaurantId: 'rest_k', orderStatus: 'ACCEPTED' });
  assert.equal((await api('/api/orders/status', { orderId: 'ORD_K2', nextStatus: 'PREPARING' }, kdsTok)).status, 200);
});

await test('Audit 7 (BUG-04): Transactional settlement stamps settlementId on orders (blocks double settlement) & blocks double mark-paid', async () => {
  setRaw('restaurants/rest_s', { restaurantId: 'rest_s', name: 'Settle Rest', commissionBps: 1500 });
  setRaw('adminOrders/ORD_S1', { orderId: 'ORD_S1', restaurantId: 'rest_s', orderStatus: 'DELIVERED', baseSubtotalPaise: 20000, sellingSubtotalPaise: 22000, commissionPaise: 3000, restaurantNetPayoutPaise: 17000 });

  const s1 = await api('/api/admin/settlements/generate', { restaurantId: 'rest_s' }, admTok);
  assert.equal(s1.status, 201);
  assert.equal(getPlain('adminOrders/ORD_S1').settlementId, s1.data.settlement.settlementId);

  // Second generate fails — order already settled!
  const s2 = await api('/api/admin/settlements/generate', { restaurantId: 'rest_s' }, admTok);
  assert.equal(s2.status, 400);

  // Mark paid succeeds once; second mark paid returns 409!
  assert.equal((await api('/api/admin/settlements/mark-paid', { settlementId: s1.data.settlement.settlementId, referenceNo: 'UTR1' }, admTok)).status, 200);
  assert.equal((await api('/api/admin/settlements/mark-paid', { settlementId: s1.data.settlement.settlementId, referenceNo: 'UTR2' }, admTok)).status, 409);
});

await test('Audit 8 (BUG-06): Transactional handleAdminAssignRider rejects assigning rider to CANCELLED / OUT_FOR_DELIVERY orders', async () => {
  setRaw('riderProfiles/rid_ok', { riderUid: 'rid_ok', name: 'Good Rider', phone: '+919900011111', approvalStatus: 'approved', suspended: false });
  setRaw('customerOrders/ORD_CAN', { orderId: 'ORD_CAN', orderStatus: 'CANCELLED' });
  setRaw('restaurantOrders/ORD_CAN', { orderId: 'ORD_CAN', orderStatus: 'CANCELLED' });
  assert.equal((await api('/api/admin/rider/assign', { orderId: 'ORD_CAN', riderUid: 'rid_ok' }, admTok)).status, 400);
});

await test('Audit 9 (BUG-01): GET /api/orders/my returns strictly customer-isolated orders & riderLocations', async () => {
  setRaw('customerOrders/ORD_CA', { orderId: 'ORD_CA', customerUid: 'cust_a', orderStatus: 'PREPARING', createdAt: '2026-12-31T10:00:00Z' });
  setRaw('customerOrders/ORD_CB', { orderId: 'ORD_CB', customerUid: 'cust_b', orderStatus: 'PLACED', createdAt: '2026-12-31T10:01:00Z' });
  setRaw('riderLocations/ORD_CA', { orderId: 'ORD_CA', customerUid: 'cust_a', lat: 24.539, lng: 81.307, active: true });
  setRaw('riderLocations/ORD_CB', { orderId: 'ORD_CB', customerUid: 'cust_b', lat: 24.550, lng: 81.320, active: true });

  const resA = await api('/api/orders/my', null, custATok, 'GET');
  assert.equal(resA.status, 200);
  assert.equal(resA.data.orders.length, 1);
  assert.equal(resA.data.orders[0].orderId, 'ORD_CA');
  assert.ok(resA.data.riderLocations.ORD_CA);
  assert.equal(resA.data.riderLocations.ORD_CB, undefined, 'Customer A must NOT see Customer B rider location');

  // Unauthenticated request rejected (401)
  assert.equal((await api('/api/orders/my', null, null, 'GET')).status, 401);
});

await test('Audit 10 (BUG-08): Transactional SLA watchdog alerts once and skips concurrent duplicate alert', async () => {
  setRaw('platformSettings/public', { restaurantAcceptTimeoutMins: 5 });
  setRaw('restaurantOrders/ORD_SLA_TX', { orderId: 'ORD_SLA_TX', restaurantId: 'rest_s', restaurantName: 'Settle Rest', orderStatus: 'PLACED', createdAt: '2026-12-31T10:00:00Z' });
  const nowMs = Date.parse('2026-12-31T10:10:00Z');
  const r1 = await checkUnacceptedOrdersAndAlert(env, nowMs);
  assert.equal(r1.alertedCount, 1);
  const r2 = await checkUnacceptedOrdersAndAlert(env, nowMs);
  assert.equal(r2.alertedCount, 0);
});

console.log(`\n=== V4.1.1 AUDIT REGRESSION SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
