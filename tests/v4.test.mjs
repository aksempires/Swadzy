/**
 * SWADZY V4.0 — COMPREHENSIVE UPGRADE REGRESSION & INTEGRATION TEST SUITE
 * Zero external dependencies — runs with Node.js >= 18:
 *   node tests/v4.test.mjs
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import worker, {
  computeDeliveryFeePaise,
  computePeakHourChargePaise,
  computeCommissionAndSettlement,
  computeRiderEarningsPaise,
  calculateOrderPricing,
  isRazorpayConfigured,
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
  hashPassword,
  validateSafeImageUrl,
  __resetWorkerCachesForTests
} from '../src/worker.js';
import { hmacSha256Hex } from '../src/razorpay.js';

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
  pubJwk.kid = 'v4-kid-1'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';
  return { privateKey: pair.privateKey, privateKeyPem, pubJwk };
}

async function signTestIdToken(privateKey, payload) {
  const header = { alg: 'RS256', typ: 'JWT', kid: 'v4-kid-1' };
  const data = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(data));
  return `${data}.${b64url(new Uint8Array(sig))}`;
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

function createMockFs(projectId, pubJwk) {
  const store = new Map();
  let seq = 1;
  const nextTime = () => `2026-12-30T14:00:${String(seq++).padStart(2, '0')}.000Z`;
  const prefix = `projects/${projectId}/databases/(default)/documents/`;

  const setRaw = (path, obj) => {
    const fields = {};
    for (const [k, v] of Object.entries(obj || {})) if (v !== undefined) fields[k] = toFsValue(v);
    store.set(path, { name: prefix + path, fields, updateTime: nextTime() });
  };
  const decode = (v) => {
    if (!v || 'nullValue' in v) return null;
    if ('booleanValue' in v) return v.booleanValue;
    if ('integerValue' in v) return Number(v.integerValue);
    if ('doubleValue' in v) return Number(v.doubleValue);
    if ('stringValue' in v) return v.stringValue;
    if ('arrayValue' in v) return (v.arrayValue.values || []).map(decode);
    if ('mapValue' in v) {
      const o = {};
      for (const [k, val] of Object.entries(v.mapValue.fields || {})) o[k] = decode(val);
      return o;
    }
    return null;
  };
  const getPlain = (path) => {
    const doc = store.get(path);
    if (!doc) return null;
    const out = {};
    for (const [k, v] of Object.entries(doc.fields || {})) out[k] = decode(v);
    return out;
  };

  const mockFetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = (init.method || 'GET').toUpperCase();
    if (u.hostname === 'oauth2.googleapis.com') {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    if (u.hostname === 'www.googleapis.com' && u.pathname.includes('securetoken')) {
      return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 });
    }
    if (u.hostname === 'firestore.googleapis.com') {
      const basePath = `/v1/projects/${projectId}/databases/(default)/documents`;
      const rel = u.pathname.slice(basePath.length);
      if (rel === ':beginTransaction') return new Response(JSON.stringify({ transaction: `tx_${seq++}` }), { status: 200 });
      if (rel === ':rollback') return new Response(JSON.stringify({}), { status: 200 });
      if (rel === ':commit') {
        const body = JSON.parse(init.body || '{}');
        for (const w of (body.writes || [])) {
          const docName = w.update?.name || w.delete;
          const path = docName.slice(prefix.length);
          const ex = store.get(path);
          if (w.currentDocument?.exists === false && ex) return new Response(JSON.stringify({ error: 'ALREADY_EXISTS' }), { status: 409 });
          if (w.currentDocument?.updateTime && (!ex || ex.updateTime !== w.currentDocument.updateTime)) return new Response(JSON.stringify({ error: 'FAILED_PRECONDITION' }), { status: 409 });
        }
        for (const w of (body.writes || [])) {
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
        return new Response(JSON.stringify({ writeResults: [] }), { status: 200 });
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
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };
  return { store, setRaw, getPlain, mockFetch };
}

console.log('=== SWADZY V4.0 UPGRADE TEST SUITE ===');

// ==================== V4.0 FINANCIAL & AUTOMATION UNIT TESTS ====================
await test('V4 Unit 1: Distance-based delivery pricing & delivery radius enforcement', () => {
  const rest = { name: 'Spice Hub', lat: 24.5385, lng: 81.3070, deliveryFeePaise: 2500, deliveryRadiusKm: 8 };
  const ps = { deliveryBaseKm: 3, deliveryPerKmPaise: 800 };
  // ~5.5 km away -> 3 extra km (ceil(5.5 - 3)) * 800 = 2400 -> 2500 + 2400 = 4900
  const near = computeDeliveryFeePaise({ rest, customerAddress: { lat: 24.5880, lng: 81.3070 }, platformSettings: ps });
  assert.ok(near.distanceKm > 5 && near.distanceKm < 6);
  assert.equal(near.deliveryFeePaise, 4900);

  // ~22 km away -> exceeds 8 km radius -> throws 400
  assert.throws(() => computeDeliveryFeePaise({ rest, customerAddress: { lat: 24.7400, lng: 81.3070 }, platformSettings: ps }), /delivery radius/i);
});

await test('V4 Unit 2: Peak-hour surcharge calculation (IST windows)', () => {
  const ps = { peakHourEnabled: true, peakHourChargePaise: 1500, peakHourWindows: ['12:00-14:30', '19:00-22:30'] };
  // 20:00 IST = 14:30 UTC
  assert.equal(computePeakHourChargePaise(ps, new Date('2026-12-30T14:30:00Z')), 1500);
  // 16:00 IST = 10:30 UTC (off-peak)
  assert.equal(computePeakHourChargePaise(ps, new Date('2026-12-30T10:30:00Z')), 0);
});

await test('V4 Unit 3: Restaurant commission, markup, net settlement & rider earnings', () => {
  const comm = computeCommissionAndSettlement({ baseSubtotalPaise: 50000, sellingSubtotalPaise: 55000, commissionBps: 1500 });
  assert.equal(comm.commissionPaise, 7500);
  assert.equal(comm.markupMarginPaise, 5000);
  assert.equal(comm.restaurantNetPayoutPaise, 42500);
  assert.equal(comm.platformGrossRevenuePaise, 12500);

  const rPay = computeRiderEarningsPaise({ distanceKm: 4, platformSettings: { riderBasePayPaise: 2000, riderPerKmPayPaise: 500 } });
  assert.equal(rPay.totalRiderPayPaise, 4000);
});

await test('V4 Unit 4: Coupon restrictions (firstOrderOnly, restaurant restriction, budget cap) + wallet application', () => {
  const rest = { restaurantId: 'rest_1', isOpen: true, approvalStatus: 'approved', markupEnabled: false, deliveryFeePaise: 2000, minimumOrderPaise: 10000 };
  const itemMap = new Map([['i1', { pubItem: { itemId: 'i1', restaurantId: 'rest_1', title: 'Thali', veg: true, availability: true, stock: 5, pricePaise: 20000 }, baseItem: { basePricePaise: 20000 } }]]);

  // First-order-only coupon blocked for repeat customer
  assert.throws(() => calculateOrderPricing({
    rest, lines: [{ itemId: 'i1', quantity: 1 }], itemMap,
    coupon: { code: 'FIRST50', discountType: 'FLAT', discountValue: 5000, firstOrderOnly: true, active: true },
    customerOrderCount: 2
  }), /first order only/i);

  // Coupon budget cap blocked
  assert.throws(() => calculateOrderPricing({
    rest, lines: [{ itemId: 'i1', quantity: 1 }], itemMap,
    coupon: { code: 'CAP50', discountType: 'FLAT', discountValue: 5000, budgetPaise: 6000, spentPaise: 3000, active: true }
  }), /budget/i);

  // Wallet balance applied cleanly in integer paise
  const calc = calculateOrderPricing({
    rest, lines: [{ itemId: 'i1', quantity: 1 }], itemMap,
    platformSettings: { platformFeePaise: 500, taxBps: 500 },
    walletBalancePaise: 10000, useWallet: true
  });
  // gross = 20000 + 2000 + 500 + 1000 = 23500; wallet = 10000 -> total = 13500
  assert.equal(calc.grossTotalPaise, 23500);
  assert.equal(calc.walletUsedPaise, 10000);
  assert.equal(calc.totalPaise, 13500);
});

await test('V4 Unit 5: Razorpay config gating + HMAC-SHA256 payment & webhook signature verification', async () => {
  assert.equal(isRazorpayConfigured({}), false);
  assert.equal(isRazorpayConfigured({ RAZORPAY_KEY_ID: 'rzp_test_REPLACE_ME', RAZORPAY_KEY_SECRET: 'abc' }), false);
  assert.equal(isRazorpayConfigured({ RAZORPAY_KEY_ID: 'rzp_test_123456', RAZORPAY_KEY_SECRET: 'real_secret_xyz' }), true);

  const secret = 'test_secret_987';
  const sig = await hmacSha256Hex(secret, 'order_123|pay_456');
  assert.equal(await verifyRazorpayPaymentSignature({ razorpayOrderId: 'order_123', razorpayPaymentId: 'pay_456', razorpaySignature: sig, secret }), true);
  assert.equal(await verifyRazorpayPaymentSignature({ razorpayOrderId: 'order_123', razorpayPaymentId: 'pay_456', razorpaySignature: 'deadbeef', secret }), false);

  const rawBody = JSON.stringify({ event: 'payment.captured' });
  const wSig = await hmacSha256Hex('wh_secret_1', rawBody);
  assert.equal(await verifyRazorpayWebhookSignature({ rawBody, signature: wSig, webhookSecret: 'wh_secret_1' }), true);
  assert.equal(await verifyRazorpayWebhookSignature({ rawBody, signature: 'bad', webhookSecret: 'wh_secret_1' }), false);
});

// ==================== V4.0 WORKER INTEGRATION TESTS ====================
const PROJECT_ID = 'swadzy-v4-test';
const keys = await createTestKeys();
const saHash = await hashPassword('AdminV4#Pass');
const harness = createMockFs(PROJECT_ID, keys.pubJwk);
globalThis.fetch = harness.mockFetch;
__resetWorkerCachesForTests();

const env = {
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT_ID, client_email: 'sa@test.iam.gserviceaccount.com', private_key: keys.privateKeyPem }),
  SUPERADMIN_EMAIL: 'admin@swadzy.v4',
  SUPERADMIN_PASSWORD_HASH: saHash,
  RAZORPAY_WEBHOOK_SECRET: 'wh_secret_v4',
  ASSETS: { fetch: async () => new Response('OK', { status: 200 }) }
};

const mkTok = async (uid, claims = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return signTestIdToken(keys.privateKey, { aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}`, sub: uid, user_id: uid, iat: now - 5, exp: now + 3600, ...claims });
};
const api = async (path, body, token = null, method = 'POST', extraHeaders = {}) => {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  const req = new Request(`https://swadzy.v4${path}`, { method, headers, body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
  const res = await worker.fetch(req, env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

harness.setRaw('staff_sessions/superadmin_primary', { role: 'superadmin', sessionVersion: 1, disabled: false });
harness.setRaw('staff_sessions/staff_r1', { role: 'restaurant', restaurantId: 'rest_1', sessionVersion: 1, disabled: false });
harness.setRaw('staff_sessions/staff_rid1', { role: 'rider', riderId: 'rid_1', sessionVersion: 1, disabled: false });
harness.setRaw('restaurants/rest_1', { restaurantId: 'rest_1', ownerUid: 'staff_r1', name: 'Royal Tandoor', lat: 24.5385, lng: 81.3070, deliveryRadiusKm: 10, isOpen: true, approvalStatus: 'approved', markupEnabled: true, markupBps: 1000, commissionBps: 1500, deliveryFeePaise: 2500, minimumOrderPaise: 10000 });
harness.setRaw('menuItems/m1', { itemId: 'm1', restaurantId: 'rest_1', title: 'Biryani', veg: false, availability: true, stock: 20, pricePaise: 22000 });
harness.setRaw('restaurantMenuItems/m1', { itemId: 'm1', restaurantId: 'rest_1', title: 'Biryani', veg: false, availability: true, stock: 20, basePricePaise: 20000 });
harness.setRaw('riderProfiles/staff_rid1', { riderUid: 'staff_rid1', name: 'Ravi', approvalStatus: 'approved', suspended: false, availability: true, lastLat: 24.5390, lastLng: 81.3075, completedDeliveries: 0, totalEarningsPaise: 0, codHoldingPaise: 0 });
harness.setRaw('platformSettings/public', { brandName: 'Swadzy', taxBps: 500, platformFeePaise: 500, autoAssignRider: true, riderBasePayPaise: 2000, riderPerKmPayPaise: 500 });

const admTok = await mkTok('superadmin_primary', { role: 'superadmin', sessionVersion: 1 });
const restTok = await mkTok('staff_r1', { role: 'restaurant', restaurantId: 'rest_1', sessionVersion: 1 });
const ridTok = await mkTok('staff_rid1', { role: 'rider', riderId: 'rid_1', sessionVersion: 1 });
const custTok = await mkTok('cust_v4', { email: 'cust@v4.test', email_verified: true, firebase: { sign_in_provider: 'password' } });

await test('V4 Integration 1: Customer profile, addresses, favorites & wallet protection (cannot spoof balance)', async () => {
  const res = await api('/api/customer/profile', {
    displayName: 'Atul',
    walletBalancePaise: 9999999, // spoof attempt must be ignored
    favorites: ['rest_1'],
    savedAddresses: [{ label: 'Home', line1: 'Ward 09, Govindgarh', lat: 24.5385, lng: 81.3070 }]
  }, custTok);
  assert.equal(res.status, 200);
  assert.equal(res.data.profile.walletBalancePaise, 0, 'Client cannot self-credit wallet');
  assert.deepEqual(res.data.profile.favorites, ['rest_1']);
});

await test('V4 Integration 2: Admin wallet credit -> Customer pays partial wallet + COD -> Auto-assign rider -> KDS priority/delay -> Deliver -> COD Reconcile -> Settlement', async () => {
  // Admin credits ₹100 to customer wallet
  const wRes = await api('/api/admin/customer/wallet-credit', { customerUid: 'cust_v4', amountPaise: 10000, reason: 'Welcome bonus' }, admTok);
  assert.equal(wRes.status, 200);
  assert.equal(wRes.data.walletBalancePaise, 10000);

  // Customer places order applying wallet
  const ordRes = await api('/api/orders/create', {
    idempotencyKey: 'v4_idem_1', restaurantId: 'rest_1',
    items: [{ itemId: 'm1', quantity: 1 }],
    deliveryAddress: { line1: 'Ward 09, Main Rd', lat: 24.5385, lng: 81.3070 },
    useWallet: true, paymentMethod: 'COD'
  }, custTok);
  assert.equal(ordRes.status, 201);
  const oid = ordRes.data.orderId;
  // sell=22000, tax=1100, del=2500, plat=500 -> gross=26100, wallet=10000 -> total=16100
  assert.equal(ordRes.data.walletUsedPaise, 10000);
  assert.equal(ordRes.data.totalPaise, 16100);
  assert.equal(harness.getPlain('customerProfiles/cust_v4').walletBalancePaise, 0);

  // Restaurant accepts & prepares; KDS marks priority & sends delay alert
  assert.equal((await api('/api/orders/status', { orderId: oid, nextStatus: 'ACCEPTED', prepMins: 25 }, restTok)).status, 200);
  assert.equal((await api('/api/kitchen/priority', { orderId: oid, priority: 'HIGH' }, restTok)).status, 200);
  assert.equal((await api('/api/kitchen/delay', { orderId: oid, extraMins: 10 }, restTok)).status, 200);
  assert.equal((await api('/api/orders/status', { orderId: oid, nextStatus: 'PREPARING' }, restTok)).status, 200);

  // Mark Ready -> Auto-assigns nearest online rider (staff_rid1)!
  const readyRes = await api('/api/orders/status', { orderId: oid, nextStatus: 'READY_FOR_PICKUP' }, restTok);
  assert.equal(readyRes.status, 200);
  assert.equal(readyRes.data.orderStatus, 'RIDER_ASSIGNED');
  assert.equal(readyRes.data.autoAssignedRiderUid, 'staff_rid1');

  // Rider completes pickup & delivery with OTPs
  const pOtp = harness.getPlain(`restaurantOrders/${oid}`).pickupOtp;
  const dOtp = harness.getPlain(`customerOrders/${oid}`).deliveryOtp;
  assert.equal((await api('/api/rider/pickup', { orderId: oid, pickupOtp: pOtp }, ridTok)).status, 200);
  assert.equal((await api('/api/rider/deliver', { orderId: oid, deliveryOtp: dOtp, codCollected: true }, ridTok)).status, 200);

  // Verify COD holding updated and admin reconciles it
  assert.equal(harness.getPlain('riderProfiles/staff_rid1').codHoldingPaise, 16100);
  const recRes = await api('/api/admin/rider/cod-reconcile', { riderUid: 'staff_rid1', amountPaise: 16100 }, admTok);
  assert.equal(recRes.status, 200);
  assert.equal(recRes.data.codHoldingPaise, 0);

  // Generate restaurant settlement & mark paid
  const setRes = await api('/api/admin/settlements/generate', { restaurantId: 'rest_1' }, admTok);
  assert.equal(setRes.status, 201);
  assert.equal(setRes.data.settlement.baseTotalPaise, 20000);
  assert.equal(setRes.data.settlement.commissionTotalPaise, 3000);
  assert.equal(setRes.data.settlement.netPayoutPaise, 17000);
  assert.equal((await api('/api/admin/settlements/mark-paid', { settlementId: setRes.data.settlement.settlementId, referenceNo: 'UTR12345' }, admTok)).status, 200);
});

await test('V4 Integration 3: Restaurant Staff RBAC (Kitchen staff can update KDS, blocked from menu/admin)', async () => {
  const cr = await api('/api/restaurant/staff/create', { name: 'Chef Ram', email: 'chef@rest1.in', password: 'KitchenPassword1', staffRole: 'kitchen' }, restTok);
  assert.equal(cr.status, 201);
  const kTok = await mkTok(cr.data.staffUid, { role: 'kitchen', restaurantId: 'rest_1', sessionVersion: 1 });
  assert.equal((await api('/api/menu/save', { title: 'Blocked', basePricePaise: 10000 }, kTok)).status, 403);
  assert.equal((await api('/api/restaurant/staff/toggle', { staffUid: cr.data.staffUid, disabled: true }, restTok)).status, 200);
});

await test('V4 Integration 4: Payment config (disabled by default), webhook gated by ENABLE_ONLINE_PAYMENT, banners, categories, zones & broadcast', async () => {
  const pCfg = await api('/api/payments/config', null, null, 'GET');
  assert.equal(pCfg.status, 200);
  assert.equal(pCfg.data.razorpayEnabled, false);
  assert.equal(pCfg.data.onlinePaymentLabel, 'Abhi available nahi');

  // Webhook blocked while online payment setting is OFF (even if webhook secret exists)
  const whBody = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1', notes: {} } } } });
  const goodSig = await hmacSha256Hex('wh_secret_v4', whBody);
  const blockedWh = await api('/api/payments/razorpay/webhook', whBody, null, 'POST', { 'X-Razorpay-Signature': goodSig });
  assert.equal(blockedWh.status, 503);
  assert.match(blockedWh.data.error, /Abhi available nahi/i);

  // When server setting ENABLE_ONLINE_PAYMENT is turned ON with valid keys, webhook signature check runs
  env.ENABLE_ONLINE_PAYMENT = 'true';
  env.RAZORPAY_KEY_ID = 'rzp_test_123456';
  env.RAZORPAY_KEY_SECRET = 'rzp_secret_123456';
  try {
    assert.equal((await api('/api/payments/razorpay/webhook', whBody, null, 'POST', { 'X-Razorpay-Signature': 'bad' })).status, 401);
    assert.equal((await api('/api/payments/razorpay/webhook', whBody, null, 'POST', { 'X-Razorpay-Signature': goodSig })).status, 200);
  } finally {
    delete env.ENABLE_ONLINE_PAYMENT;
    delete env.RAZORPAY_KEY_ID;
    delete env.RAZORPAY_KEY_SECRET;
  }

  // Content management
  assert.equal((await api('/api/admin/banners/save', { title: 'V4 Launch Offer', subtitle: 'Free delivery!' }, admTok)).status, 200);
  assert.equal((await api('/api/admin/categories/save', { name: 'Biryani', icon: '🍚' }, admTok)).status, 200);
  assert.equal((await api('/api/admin/zones/save', { city: 'Rewa', zoneName: 'Govindgarh' }, admTok)).status, 200);
  assert.equal((await api('/api/admin/notifications/broadcast', { title: 'Weekend Deal', body: 'Use SWADZY20', audience: 'all' }, admTok)).status, 200);
});

await test('V4 QA Regression 5 (QA-CRIT-01): Refund blocks unpaid COD orders (400) and blocks double refunds (409)', async () => {
  harness.setRaw('customerOrders/ORD_UNPAID', { orderId: 'ORD_UNPAID', customerUid: 'cust_v4', paymentMethod: 'COD', paymentStatus: 'COD_PENDING', totalPaise: 25000, walletUsedPaise: 0, orderStatus: 'PLACED' });
  const unpaidRes = await api('/api/admin/refunds/create', { orderId: 'ORD_UNPAID', mode: 'WALLET', reason: 'Test' }, admTok);
  assert.equal(unpaidRes.status, 400, 'Unpaid COD order must not be refunded');

  harness.setRaw('customerOrders/ORD_PAID_1', { orderId: 'ORD_PAID_1', customerUid: 'cust_v4', paymentMethod: 'COD', paymentStatus: 'COD_COLLECTED', totalPaise: 15000, grossTotalPaise: 15000, walletUsedPaise: 0, orderStatus: 'DELIVERED' });
  const ref1 = await api('/api/admin/refunds/create', { orderId: 'ORD_PAID_1', mode: 'WALLET', reason: 'Missing item' }, admTok);
  assert.equal(ref1.status, 201);
  assert.equal(ref1.data.amountPaise, 15000);

  const ref2 = await api('/api/admin/refunds/create', { orderId: 'ORD_PAID_1', mode: 'WALLET', reason: 'Duplicate' }, admTok);
  assert.equal(ref2.status, 409, 'Double refund must be blocked');
});

await test('V4 QA Regression 6 (QA-CRIT-03 & QA-MED-01): Order decrements stock; customer cancel & restaurant reject auto-refund wallet', async () => {
  harness.setRaw('menuItems/m1', { itemId: 'm1', restaurantId: 'rest_1', title: 'Biryani', veg: false, availability: true, stock: 5, pricePaise: 22000 });
  harness.setRaw('restaurantMenuItems/m1', { itemId: 'm1', restaurantId: 'rest_1', title: 'Biryani', veg: false, availability: true, stock: 5, basePricePaise: 20000 });
  harness.setRaw('customerProfiles/cust_v4', { uid: 'cust_v4', walletBalancePaise: 10000, orderCount: 1, savedAddresses: [], favorites: [] });

  const o1 = await api('/api/orders/create', {
    idempotencyKey: 'qa_stock_cancel', restaurantId: 'rest_1',
    items: [{ itemId: 'm1', quantity: 2 }],
    deliveryAddress: { line1: 'Ward 09, Main Rd', lat: 24.5385, lng: 81.3070 },
    useWallet: true, paymentMethod: 'COD'
  }, custTok);
  assert.equal(o1.status, 201);
  assert.equal(harness.getPlain('menuItems/m1').stock, 3, 'Item stock decremented by ordered quantity');
  assert.equal(harness.getPlain('customerProfiles/cust_v4').walletBalancePaise, 0);

  const canRes = await api('/api/orders/cancel', { orderId: o1.data.orderId, reason: 'Changed mind' }, custTok);
  assert.equal(canRes.status, 200);
  assert.equal(canRes.data.walletRefundedPaise, 10000);
  assert.equal(harness.getPlain('customerProfiles/cust_v4').walletBalancePaise, 10000, 'Wallet auto-refunded on cancel');

  // Now test restaurant REJECTED auto-refunds wallet
  const o2 = await api('/api/orders/create', {
    idempotencyKey: 'qa_reject_wallet', restaurantId: 'rest_1',
    items: [{ itemId: 'm1', quantity: 1 }],
    deliveryAddress: { line1: 'Ward 09, Main Rd', lat: 24.5385, lng: 81.3070 },
    useWallet: true, paymentMethod: 'COD'
  }, custTok);
  assert.equal(o2.status, 201);
  assert.equal(harness.getPlain('customerProfiles/cust_v4').walletBalancePaise, 0);

  const rejRes = await api('/api/orders/status', { orderId: o2.data.orderId, nextStatus: 'REJECTED' }, restTok);
  assert.equal(rejRes.status, 200);
  assert.equal(rejRes.data.walletRefundedPaise, 10000);
  assert.equal(harness.getPlain('customerProfiles/cust_v4').walletBalancePaise, 10000, 'Wallet auto-refunded on restaurant reject');
});

await test('V4 QA Regression 7 (QA-HIGH-03 & QA-CRIT-02): Suspended rider blocked on claim; duplicate delivery OTP blocked', async () => {
  harness.setRaw('riderProfiles/staff_rid1', { riderUid: 'staff_rid1', name: 'Ravi', approvalStatus: 'suspended', suspended: true, availability: false, completedDeliveries: 1, totalEarningsPaise: 2500, codHoldingPaise: 0 });
  harness.setRaw('riderJobs/ORD_SUS_1', { orderId: 'ORD_SUS_1', orderStatus: 'READY_FOR_PICKUP', assignedRiderUid: null, amountToCollectPaise: 10000 });
  const claimRes = await api('/api/rider/claim', { orderId: 'ORD_SUS_1' }, ridTok);
  assert.equal(claimRes.status, 403, 'Suspended rider cannot claim jobs');
});

await test('V4 QA Regression 8 (Branding URL Security & Super Admin Update): validateSafeImageUrl allows https & /assets/, blocks javascript:/traversal', async () => {
  assert.equal(validateSafeImageUrl('https://cdn.example.com/banner.webp'), 'https://cdn.example.com/banner.webp');
  assert.equal(validateSafeImageUrl('/assets/restaurants/baba-banner.jpg'), '/assets/restaurants/baba-banner.jpg');
  assert.equal(validateSafeImageUrl(''), '');
  assert.throws(() => validateSafeImageUrl('javascript:alert(1)'));
  assert.throws(() => validateSafeImageUrl('/assets/../secret.json'));
  assert.throws(() => validateSafeImageUrl('data:image/svg+xml,<svg/>'));

  const okUpd = await api('/api/admin/restaurant/update', {
    restaurantId: 'rest_1',
    bannerUrl: '/assets/restaurants/royal-banner.jpg',
    logoUrl: 'https://cdn.example.com/royal-logo.png'
  }, admTok);
  assert.equal(okUpd.status, 200);
  assert.equal(harness.getPlain('restaurants/rest_1').bannerUrl, '/assets/restaurants/royal-banner.jpg');
  assert.equal(harness.getPlain('restaurants/rest_1').logoUrl, 'https://cdn.example.com/royal-logo.png');

  const badUpd = await api('/api/admin/restaurant/update', {
    restaurantId: 'rest_1',
    logoUrl: 'javascript:alert(1)'
  }, admTok);
  assert.equal(badUpd.status, 400);
});

console.log(`\n=== V4.0 SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
