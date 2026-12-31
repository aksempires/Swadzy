/**
 * SWADZY V4.1.6 — SECURITY & ORDER-FLOW AUDIT REGRESSION SUITE (7 BEHAVIOURAL TESTS)
 * Exercises real Worker endpoints & pricing/report engines (no source-text grep checks).
 * Run with Node.js >= 18:
 *   node tests/v4.1.6-audit-fixes.test.mjs
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import worker, {
  calculateOrderPricing,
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

const b64url = (bytes) => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function createTestKeys() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify']
  );
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  pubJwk.kid = 'v416-kid'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';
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

const PROJECT_ID = 'swadzy-v416-test';
const keys = await createTestKeys();
const saHash = await hashPassword('Admin416#Pass');
const prefix = `projects/${PROJECT_ID}/databases/(default)/documents/`;
const store = new Map();
let seq = 1;
const nextTime = () => `2027-01-01T04:00:${String(seq++).padStart(2, '0')}Z`;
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
      const seenPaths = new Set();
      for (const w of (body.writes || [])) {
        const docName = w.update?.name || w.delete;
        if (seenPaths.has(docName)) return new Response(JSON.stringify({ error: `Duplicate write to ${docName}` }), { status: 400 });
        seenPaths.add(docName);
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
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT_ID, client_email: 'sa@v416.iam.gserviceaccount.com', private_key: keys.privateKeyPem }),
  SUPERADMIN_EMAIL: 'admin@v416.test',
  SUPERADMIN_PASSWORD_HASH: saHash,
  ASSETS: { fetch: async () => new Response('OK', { status: 200 }) }
};
const mkTok = async (uid, claims = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'v416-kid' }))}.${b64url(JSON.stringify({ aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}`, sub: uid, user_id: uid, iat: now - 5, exp: now + 3600, ...claims }))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(data));
  return `${data}.${b64url(new Uint8Array(sig))}`;
};
const api = async (path, body, token = null, method = 'POST') => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://swadzy.v416${path}`, {
    method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined
  }), env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

setRaw('staff_sessions/superadmin_primary', { role: 'superadmin', sessionVersion: 1, disabled: false });
setRaw('staff_sessions/staff_r1', { role: 'restaurant', restaurantId: 'rest_1', sessionVersion: 1, disabled: false });
setRaw('staff_sessions/rid_a', { role: 'rider', riderId: 'r_a', sessionVersion: 1, disabled: false });
setRaw('staff_sessions/rid_b', { role: 'rider', riderId: 'r_b', sessionVersion: 1, disabled: false });
setRaw('restaurants/rest_1', { restaurantId: 'rest_1', ownerUid: 'staff_r1', name: 'Govindgarh Spice', lat: 24.3742, lng: 81.3008, locationVerified: true, isOpen: true, approvalStatus: 'approved', suspended: false, markupEnabled: false, deliveryFeePaise: 2500, minimumOrderPaise: 10000 });
setRaw('platformSettings/public', { brandName: 'Swadzy', autoAssignRider: true, taxBps: 0, platformFeePaise: 500 });

const admTok = await mkTok('superadmin_primary', { role: 'superadmin', sessionVersion: 1 });
const restTok = await mkTok('staff_r1', { role: 'restaurant', restaurantId: 'rest_1', sessionVersion: 1 });
const ridATok = await mkTok('rid_a', { role: 'rider', riderId: 'r_a', sessionVersion: 1 });
const custTok = await mkTok('cust_v416', { email: 'cust@v416.test' });

console.log('=== SWADZY V4.1.6 AUDIT REGRESSION SUITE ===');

await test('BUG-01a: Cancelling an auto-assigned order clears rider activeOrderId so rider can be auto-assigned again', async () => {
  setRaw('riderProfiles/rid_a', { riderUid: 'rid_a', name: 'Rider A', phone: '+919800011111', approvalStatus: 'approved', suspended: false, availability: true, activeOrderId: null });
  setRaw('restaurantOrders/ORD_C1', { orderId: 'ORD_C1', restaurantId: 'rest_1', restaurantName: 'Govindgarh Spice', orderStatus: 'PREPARING', itemSnapshots: [] });
  setRaw('customerOrders/ORD_C1', { orderId: 'ORD_C1', customerUid: 'cust_v416', restaurantId: 'rest_1', orderStatus: 'PREPARING', paymentMethod: 'COD', totalPaise: 14000 });

  const rdy1 = await api('/api/orders/status', { orderId: 'ORD_C1', nextStatus: 'READY_FOR_PICKUP' }, restTok);
  assert.equal(rdy1.status, 200);
  assert.equal(rdy1.data.autoAssignedRiderUid, 'rid_a');
  assert.equal(getPlain('riderProfiles/rid_a').activeOrderId, 'ORD_C1');

  // Admin cancels ORD_C1 -> rid_a activeOrderId MUST be cleared to null!
  const can = await api('/api/orders/cancel', { orderId: 'ORD_C1', reason: 'Customer unreachable' }, admTok);
  assert.equal(can.status, 200);
  assert.equal(getPlain('riderProfiles/rid_a').activeOrderId, null, 'Rider activeOrderId must clear on cancel');

  // Next ready order MUST successfully auto-assign rid_a again!
  setRaw('restaurantOrders/ORD_C2', { orderId: 'ORD_C2', restaurantId: 'rest_1', restaurantName: 'Govindgarh Spice', orderStatus: 'PREPARING', itemSnapshots: [] });
  setRaw('customerOrders/ORD_C2', { orderId: 'ORD_C2', customerUid: 'cust_v416', restaurantId: 'rest_1', orderStatus: 'PREPARING', paymentMethod: 'COD', totalPaise: 14000 });
  const rdy2 = await api('/api/orders/status', { orderId: 'ORD_C2', nextStatus: 'READY_FOR_PICKUP' }, restTok);
  assert.equal(rdy2.status, 200);
  assert.equal(rdy2.data.autoAssignedRiderUid, 'rid_a');
});

await test('BUG-01b: Admin reassignment clears old rider activeOrderId & stamps new rider; manual rider claim stamps activeOrderId', async () => {
  setRaw('riderProfiles/rid_a', { riderUid: 'rid_a', name: 'Rider A', phone: '+919800011111', approvalStatus: 'approved', suspended: false, availability: true, activeOrderId: 'ORD_R1' });
  setRaw('riderProfiles/rid_b', { riderUid: 'rid_b', name: 'Rider B', phone: '+919800022222', approvalStatus: 'approved', suspended: false, availability: true, activeOrderId: null });
  setRaw('riderJobs/ORD_R1', { orderId: 'ORD_R1', restaurantId: 'rest_1', assignedRiderUid: 'rid_a', orderStatus: 'RIDER_ASSIGNED' });
  setRaw('customerOrders/ORD_R1', { orderId: 'ORD_R1', customerUid: 'cust_v416', restaurantId: 'rest_1', assignedRiderUid: 'rid_a', orderStatus: 'RIDER_ASSIGNED' });
  setRaw('restaurantOrders/ORD_R1', { orderId: 'ORD_R1', restaurantId: 'rest_1', orderStatus: 'RIDER_ASSIGNED' });

  // Reassign ORD_R1 from rid_a to rid_b
  const reass = await api('/api/admin/rider/assign', { orderId: 'ORD_R1', riderUid: 'rid_b' }, admTok);
  assert.equal(reass.status, 200);
  assert.equal(getPlain('riderProfiles/rid_a').activeOrderId, null, 'Old rider activeOrderId cleared on reassignment');
  assert.equal(getPlain('riderProfiles/rid_b').activeOrderId, 'ORD_R1', 'New rider activeOrderId stamped on reassignment');

  // Reassigning same rider again does not crash with duplicate Firestore write
  const sameReass = await api('/api/admin/rider/assign', { orderId: 'ORD_R1', riderUid: 'rid_b' }, admTok);
  assert.equal(sameReass.status, 200);

  // Manual claim by rid_a on ORD_M1 stamps activeOrderId so auto-assign cannot double-book rid_a
  setRaw('riderJobs/ORD_M1', { orderId: 'ORD_M1', restaurantId: 'rest_1', assignedRiderUid: null, orderStatus: 'READY_FOR_PICKUP' });
  setRaw('customerOrders/ORD_M1', { orderId: 'ORD_M1', customerUid: 'cust_v416', restaurantId: 'rest_1', orderStatus: 'READY_FOR_PICKUP' });
  const claimRes = await api('/api/rider/claim', { orderId: 'ORD_M1' }, ridATok);
  assert.equal(claimRes.status, 200);
  assert.equal(getPlain('riderProfiles/rid_a').activeOrderId, 'ORD_M1');
});

await test('BUG-02a: Refunding an active PLACED/PREPARING order (even with wallet balance used) is rejected with 400', async () => {
  setRaw('customerOrders/ORD_ACT_W', {
    orderId: 'ORD_ACT_W', customerUid: 'cust_v416', restaurantId: 'rest_1',
    orderStatus: 'PLACED', paymentMethod: 'COD', paymentStatus: 'COD_PENDING',
    walletUsedPaise: 10000, totalPaise: 15000, walletRefunded: false
  });
  const res = await api('/api/admin/refunds/create', { orderId: 'ORD_ACT_W', mode: 'WALLET', reason: 'Premature refund' }, admTok);
  assert.equal(res.status, 400, 'Must reject refund on active non-terminal order');
  assert.equal(getPlain('customerOrders/ORD_ACT_W').paymentStatus, 'COD_PENDING');
});

await test('BUG-02b: Partial refund stamps exact refundAmountPaise on adminOrders & Daily Report reports partial amount (5000, not 20000)', async () => {
  setRaw('customerOrders/ORD_PART', {
    orderId: 'ORD_PART', customerUid: 'cust_v416', restaurantId: 'rest_1',
    orderStatus: 'DELIVERED', paymentMethod: 'COD', paymentStatus: 'COD_COLLECTED',
    totalPaise: 20000, grossTotalPaise: 20000, walletUsedPaise: 0
  });
  setRaw('adminOrders/ORD_PART', {
    orderId: 'ORD_PART', customerUid: 'cust_v416', restaurantId: 'rest_1', restaurantName: 'Govindgarh Spice',
    assignedRiderUid: 'rid_a', orderStatus: 'DELIVERED', paymentMethod: 'COD', paymentStatus: 'COD_COLLECTED',
    baseSubtotalPaise: 17000, sellingSubtotalPaise: 17000, deliveryFeePaise: 2500, platformFeePaise: 500,
    totalPaise: 20000, grossTotalPaise: 20000, createdAt: '2026-12-20T08:00:00Z'
  });

  const ref = await api('/api/admin/refunds/create', { orderId: 'ORD_PART', mode: 'WALLET', amountPaise: 5000, reason: 'Missing naan' }, admTok);
  assert.equal(ref.status, 201);
  assert.equal(ref.data.amountPaise, 5000);
  assert.equal(getPlain('adminOrders/ORD_PART').refundAmountPaise, 5000);

  const rep = await api('/api/admin/reports/daily', { date: '2026-12-20' }, admTok);
  assert.equal(rep.status, 200);
  assert.equal(rep.data.report.summary.refundedOrders, 1);
  assert.equal(rep.data.report.summary.refundedAmountPaise, 5000, 'Partial refund must report 5000, NOT full 20000');
  assert.equal(rep.data.report.summary.totalRiderCodCollectedPaise, 20000, 'Rider collected COD remains 20000');
});

await test('BUG-03: Non-numeric NaN strings rejected with 400 on settings, coupon, menu, and restaurant update endpoints', async () => {
  assert.equal((await api('/api/admin/settings', { taxBps: 'abc' }, admTok)).status, 400);
  assert.equal((await api('/api/admin/settings', { platformFeePaise: 'bad' }, admTok)).status, 400);
  assert.equal((await api('/api/admin/coupons/save', { code: 'BADMIN', discountType: 'FLAT', discountValue: 5000, minimumOrderPaise: 'abc' }, admTok)).status, 400);
  assert.equal((await api('/api/menu/save', { title: 'Paneer', basePricePaise: 15000, stock: 'abc' }, restTok)).status, 400);
  assert.equal((await api('/api/menu/save', { title: 'Paneer', basePricePaise: 15000, discountPaise: 'abc' }, restTok)).status, 400);
  assert.equal((await api('/api/admin/restaurant/update', { restaurantId: 'rest_1', deliveryFeePaise: 'abc' }, admTok)).status, 400);
  assert.equal((await api('/api/restaurant/profile', { deliveryRadiusKm: 'abc' }, restTok)).status, 400);
  assert.equal((await api('/api/admin/restaurants', { name: 'Bad Num Rest', address: 'Main Rd', cuisines: 'Indian', email: 'badnum@v416.test', password: 'Password123', commissionBps: 'abc' }, admTok)).status, 400);
});

await test('BUG-04: Duplicate addOnNames in order line are deduplicated and charged only once', () => {
  const rest = { restaurantId: 'rest_1', isOpen: true, approvalStatus: 'approved', markupEnabled: false, deliveryFeePaise: 2500, deliveryRadiusKm: 0 };
  const itemMap = new Map([['it_1', {
    pubItem: { itemId: 'it_1', restaurantId: 'rest_1', title: 'Paneer', veg: true, availability: true, stock: 10, pricePaise: 15000, addOns: [{ name: 'Butter Naan', pricePaise: 4000 }] },
    baseItem: { itemId: 'it_1', restaurantId: 'rest_1', basePricePaise: 15000 }
  }]]);
  const res = calculateOrderPricing({
    rest,
    lines: [{ itemId: 'it_1', quantity: 1, addOnNames: ['Butter Naan', 'Butter Naan', 'Butter Naan'] }],
    itemMap,
    platformSettings: { taxBps: 0, platformFeePaise: 500 }
  });
  assert.equal(res.custItems[0].selectedAddOns.length, 1, 'Duplicate add-ons must be deduplicated');
  assert.equal(res.subtotalPaise, 19000, '15000 + 4000 = 19000 (NOT 27000)');
});

await test('BUG-05: handleRiderPickup rejects pickup (409) if customerOrders was already cancelled', async () => {
  setRaw('riderJobs/ORD_PKC', { orderId: 'ORD_PKC', assignedRiderUid: 'rid_a', orderStatus: 'RIDER_ASSIGNED' });
  setRaw('restaurantOrders/ORD_PKC', { orderId: 'ORD_PKC', restaurantId: 'rest_1', orderStatus: 'RIDER_ASSIGNED', pickupOtp: '1234', pickupOtpUsed: false, pickupOtpAttempts: 0 });
  setRaw('customerOrders/ORD_PKC', { orderId: 'ORD_PKC', customerUid: 'cust_v416', orderStatus: 'CANCELLED' });

  const pk = await api('/api/rider/pickup', { orderId: 'ORD_PKC', pickupOtp: '1234' }, ridATok);
  assert.equal(pk.status, 409, 'Must reject pickup on already-cancelled order');
  assert.equal(getPlain('customerOrders/ORD_PKC').orderStatus, 'CANCELLED');
});

console.log(`\n=== V4.1.6 AUDIT SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
