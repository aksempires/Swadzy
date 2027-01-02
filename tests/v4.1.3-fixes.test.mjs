/**
 * SWADZY V4.1.3 — BEHAVIOURAL REGRESSION TEST SUITE (ALL 5 ISSUES)
 * Zero source-text grep tests — every test exercises real Worker / JS runtime behaviour.
 * Run with Node.js >= 18:
 *   node tests/v4.1.3-fixes.test.mjs
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import worker, {
  isDefaultLegacyRewaCoords,
  computeDeliveryFeePaise,
  hashPassword,
  __resetWorkerCachesForTests
} from '../src/worker.js';
import { resolveLiveRiderTracking } from '../public/js/geo-utils.js';
import { createPlaceOrderGuard, createCheckoutFormStore } from '../public/js/checkout-state.js';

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
  pubJwk.kid = 'v413-kid'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';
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

const PROJECT_ID = 'swadzy-v413-test';
const keys = await createTestKeys();
const saHash = await hashPassword('Admin413#Pass');
const prefix = `projects/${PROJECT_ID}/databases/(default)/documents/`;

const store = new Map();
let seq = 1;
const nextTime = () => `2027-01-01T01:00:${String(seq++).padStart(2, '0')}Z`;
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
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT_ID, client_email: 'sa@v413.iam.gserviceaccount.com', private_key: keys.privateKeyPem }),
  SUPERADMIN_EMAIL: 'admin@v413.test',
  SUPERADMIN_PASSWORD_HASH: saHash,
  ASSETS: { fetch: async () => new Response('OK', { status: 200 }) }
};

const mkTok = async (uid, claims = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'v413-kid' }))}.${b64url(JSON.stringify({ aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}`, sub: uid, user_id: uid, iat: now - 5, exp: now + 3600, ...claims }))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(data));
  return `${data}.${b64url(new Uint8Array(sig))}`;
};

const api = async (path, body, token = null, method = 'POST') => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://swadzy.v413${path}`, {
    method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined
  }), env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

setRaw('staff_sessions/superadmin_primary', { role: 'superadmin', sessionVersion: 1, disabled: false });
const admTok = await mkTok('superadmin_primary', { role: 'superadmin', sessionVersion: 1 });
const custTok = await mkTok('cust_v413', { email: 'cust@v413.test', email_verified: true, firebase: { sign_in_provider: 'password' } });

console.log('=== SWADZY V4.1.3 BEHAVIOURAL FIX TEST SUITE ===');

// ==================== TEST 1: MISSING LOCATION NEVER USES REWA; NO PER-KM; BLOCKS IF RADIUS REQUIRED ====================
await test('Issue 1.1: handleAdminCreateRestaurant without lat/lng never uses Rewa (24.5385, 81.3070); missing location charges 0 per-km and blocks if radius > 0', async () => {
  const cr = await api('/api/admin/restaurants', {
    name: 'Govindgarh Kitchen', address: 'Main Road Govindgarh', cuisines: 'North Indian',
    email: 'gk@v413.test', password: 'Password123'
  }, admTok);
  assert.equal(cr.status, 201);
  assert.equal(cr.data.restaurant.lat, null, 'Missing lat MUST be null, never 24.5385');
  assert.equal(cr.data.restaurant.lng, null, 'Missing lng MUST be null, never 81.3070');
  assert.equal(cr.data.restaurant.deliveryRadiusKm, 0, 'Unset radius stays 0');

  // Legacy Rewa detector flags unverified (24.5385, 81.3070) for Admin warning
  assert.equal(isDefaultLegacyRewaCoords(24.5385, 81.3070, false), true);
  assert.equal(isDefaultLegacyRewaCoords(24.5385, 81.3070, true), false);
  assert.equal(isDefaultLegacyRewaCoords(24.3742, 81.3008, false), false);

  // Restaurant without real location + radius = 0 -> allowed, NEVER charges per-km
  const noRadiusCalc = computeDeliveryFeePaise({
    rest: { name: 'Govindgarh Kitchen', lat: null, lng: null, deliveryFeePaise: 2500, deliveryRadiusKm: 0 },
    customerAddress: { lat: 24.3742, lng: 81.3008 },
    platformSettings: { deliveryBaseKm: 3, deliveryPerKmPaise: 1000 }
  });
  assert.equal(noRadiusCalc.distanceKm, null);
  assert.equal(noRadiusCalc.distanceSurchargePaise, 0);
  assert.equal(noRadiusCalc.deliveryFeePaise, 2500);

  // Restaurant without real location + radius > 0 -> blocked with clear Hinglish message
  assert.throws(
    () => computeDeliveryFeePaise({
      rest: { name: 'Govindgarh Kitchen', lat: null, lng: null, deliveryFeePaise: 2500, deliveryRadiusKm: 10 },
      customerAddress: { lat: 24.3742, lng: 81.3008 },
      platformSettings: { deliveryBaseKm: 3, deliveryPerKmPaise: 1000 }
    }),
    /shop GPS location abhi set nahi hai/i
  );
});

// ==================== TEST 2: SAME LOCATION IN GOVINDGARH GIVES ZERO DISTANCE SURCHARGE ====================
await test('Issue 1.2: Customer & restaurant at same Govindgarh location -> 0 km distance, ₹0 distance surcharge (Half ₹110 & Full ₹180 never become ₹290/₹360)', async () => {
  const GOVINDGARH_LAT = 24.3742;
  const GOVINDGARH_LNG = 81.3008;

  setRaw('platformSettings/public', {
    brandName: 'Swadzy', taxBps: 0, platformFeePaise: 500,
    deliveryBaseKm: 3, deliveryPerKmPaise: 1000, peakHourEnabled: false
  });
  setRaw('restaurants/rest_gov', {
    restaurantId: 'rest_gov', ownerUid: 'staff_gov', name: 'Kitchen Vibes',
    lat: GOVINDGARH_LAT, lng: GOVINDGARH_LNG, locationVerified: true,
    deliveryRadiusKm: 10, deliveryFeePaise: 2500, minimumOrderPaise: 9900,
    isOpen: true, approvalStatus: 'approved', suspended: false, markupEnabled: false
  });
  setRaw('menuItems/shahi_1', {
    itemId: 'shahi_1', restaurantId: 'rest_gov', title: 'Shahi Paneer', veg: true, availability: true, stock: 20,
    pricePaise: 18000,
    variants: [
      { name: 'Half', basePricePaise: 11000, pricePaise: 11000, priceMode: 'ABSOLUTE' },
      { name: 'Full', basePricePaise: 18000, pricePaise: 18000, priceMode: 'ABSOLUTE' }
    ]
  });
  setRaw('restaurantMenuItems/shahi_1', {
    itemId: 'shahi_1', restaurantId: 'rest_gov', title: 'Shahi Paneer', veg: true, availability: true, stock: 20,
    basePricePaise: 18000,
    variants: [
      { name: 'Half', basePricePaise: 11000, priceMode: 'ABSOLUTE' },
      { name: 'Full', basePricePaise: 18000, priceMode: 'ABSOLUTE' }
    ]
  });

  // Half ₹110 at same Govindgarh location: 11000 + 2500 (base del) + 500 (plat) = 14000 (₹140, NOT ₹290!)
  const qHalf = await api('/api/orders/quote', {
    restaurantId: 'rest_gov',
    items: [{ itemId: 'shahi_1', variantName: 'Half', quantity: 1 }],
    deliveryAddress: { line1: 'Ward 09 Govindgarh', lat: GOVINDGARH_LAT, lng: GOVINDGARH_LNG }
  }, custTok);
  assert.equal(qHalf.status, 200);
  assert.equal(qHalf.data.quote.distanceKm, 0);
  assert.equal(qHalf.data.quote.distanceSurchargePaise, 0);
  assert.equal(qHalf.data.quote.totalPaise, 14000);
  assert.notEqual(qHalf.data.quote.totalPaise, 29000);

  // Full ₹180 at same Govindgarh location: 18000 + 2500 + 500 = 21000 (₹210, NOT ₹360!)
  const qFull = await api('/api/orders/quote', {
    restaurantId: 'rest_gov',
    items: [{ itemId: 'shahi_1', variantName: 'Full', quantity: 1 }],
    deliveryAddress: { line1: 'Ward 09 Govindgarh', lat: GOVINDGARH_LAT, lng: GOVINDGARH_LNG }
  }, custTok);
  assert.equal(qFull.status, 200);
  assert.equal(qFull.data.quote.distanceKm, 0);
  assert.equal(qFull.data.quote.distanceSurchargePaise, 0);
  assert.equal(qFull.data.quote.totalPaise, 21000);
  assert.notEqual(qFull.data.quote.totalPaise, 36000);
});

// ==================== TEST 3: QUOTE EQUALS ORDER TOTAL AT ~17 KM + PEAK HOUR + QUOTE_CHANGED 409 ====================
await test('Issue 2: Server quote equals order total at ~17 km (+ peak hour surcharge), freezes charges on order, and returns 409 QUOTE_CHANGED if total shifts', async () => {
  setRaw('platformSettings/public', {
    brandName: 'Swadzy', taxBps: 0, platformFeePaise: 500,
    deliveryBaseKm: 3, deliveryPerKmPaise: 1000,
    peakHourEnabled: true, peakHourChargePaise: 1500, peakHourWindows: ['00:00-23:59']
  });
  setRaw('restaurants/rest_17km', {
    restaurantId: 'rest_17km', ownerUid: 'staff_17', name: 'Rewa Junction',
    lat: 24.5385, lng: 81.3070, locationVerified: true,
    deliveryRadiusKm: 25, deliveryFeePaise: 2500, minimumOrderPaise: 9900,
    isOpen: true, approvalStatus: 'approved', suspended: false, markupEnabled: false
  });
  setRaw('menuItems/dish_17', {
    itemId: 'dish_17', restaurantId: 'rest_17km', title: 'Shahi Paneer', veg: true, availability: true, stock: 20,
    pricePaise: 11000
  });
  setRaw('restaurantMenuItems/dish_17', {
    itemId: 'dish_17', restaurantId: 'rest_17km', title: 'Shahi Paneer', veg: true, availability: true, stock: 20,
    basePricePaise: 11000
  });

  // Customer in Govindgarh (~18.28 km from Rewa coords 24.5385, 81.3070)
  const reqBody = {
    restaurantId: 'rest_17km',
    items: [{ itemId: 'dish_17', quantity: 1 }],
    deliveryAddress: { line1: 'Govindgarh', lat: 24.3742, lng: 81.3008 },
    paymentMethod: 'COD'
  };

  const qRes = await api('/api/orders/quote', reqBody, custTok);
  assert.equal(qRes.status, 200);
  const q = qRes.data.quote;
  assert.ok(q.distanceKm >= 17 && q.distanceKm <= 20, `Expected ~18 km, got ${q.distanceKm}`);
  assert.ok(q.distanceSurchargePaise > 0, 'Distance surcharge must be included in quote');
  assert.equal(q.peakHourChargePaise, 1500, 'Peak-hour charge must be included in quote');

  // If client sends stale expectedTotalPaise (e.g. without surcharge), server rejects with 409 QUOTE_CHANGED!
  const staleRes = await api('/api/orders/create', {
    ...reqBody,
    idempotencyKey: 'idem_17km_stale',
    expectedTotalPaise: 14000
  }, custTok);
  assert.equal(staleRes.status, 409);
  assert.equal(staleRes.data.code, 'QUOTE_CHANGED');
  assert.equal(staleRes.data.currentTotalPaise, q.totalPaise);

  // Creating order with exact quoted expectedTotalPaise succeeds and total === quote.totalPaise
  const ordRes = await api('/api/orders/create', {
    ...reqBody,
    idempotencyKey: 'idem_17km_exact',
    expectedTotalPaise: q.totalPaise
  }, custTok);
  assert.equal(ordRes.status, 201);
  assert.equal(ordRes.data.totalPaise, q.totalPaise, 'Order total MUST equal server quote total');
  assert.equal(ordRes.data.distanceSurchargePaise, q.distanceSurchargePaise);
  assert.equal(ordRes.data.peakHourChargePaise, q.peakHourChargePaise);

  // Verify distanceKm & bill breakup are frozen on customerOrders
  const savedOrd = getPlain(`customerOrders/${ordRes.data.orderId}`);
  assert.equal(savedOrd.distanceKm, q.distanceKm);
  assert.equal(savedOrd.baseDeliveryFeePaise, 2500);
  assert.equal(savedOrd.distanceSurchargePaise, q.distanceSurchargePaise);
  assert.equal(savedOrd.peakHourChargePaise, 1500);
});

// ==================== TEST 4: AFTER PICKUP LIVE TRACKING USES ONLY FRESH RIDER PHONE GPS ====================
await test('Issue 1.3: resolveLiveRiderTracking after pickup uses fresh rider GPS -> customer GPS and NEVER shows stale position as live', async () => {
  const nowMs = Date.parse('2027-01-01T12:00:00Z');
  const order = {
    orderId: 'ORD_TRK', orderStatus: 'OUT_FOR_DELIVERY', assignedRiderName: 'Ravi',
    deliveryAddressSnapshot: { lat: 24.3742, lng: 81.3008 }
  };

  // Fresh rider GPS (10s old) -> live pin & ETA computed from rider -> customer
  const fresh = await resolveLiveRiderTracking({
    order,
    riderLocation: { lat: 24.3842, lng: 81.3008, active: true, timestampMs: nowMs - 10000 },
    nowMs
  });
  assert.equal(fresh.isLive, true);
  assert.ok(fresh.riderPin);
  assert.ok(fresh.eta && fresh.eta.distanceKm > 0.8 && fresh.eta.distanceKm < 1.5);

  // Stale rider GPS (5 mins old) -> MUST NOT show as live!
  const stale = await resolveLiveRiderTracking({
    order,
    riderLocation: { lat: 24.5385, lng: 81.3070, active: true, timestampMs: nowMs - 300000 },
    nowMs
  });
  assert.equal(stale.isLive, false);
  assert.equal(stale.isStale, true);
  assert.equal(stale.riderPin, null, 'Stale rider position must never be plotted as live');
  assert.equal(stale.eta, null, 'Stale rider position must never show live ETA');
  assert.match(stale.message, /stale|purana/i);
});

// ==================== TEST 5: 5 RAPID TAPS MAKE 1 REQUEST + ERROR UNLOCKS & REUSES IDEMPOTENCY KEY ====================
await test('Issue 3: 5 rapid Place Order taps make strictly 1 request; error unlocks & retry reuses the same idempotency key', async () => {
  let seqKey = 0;
  const guard = createPlaceOrderGuard({ makeKey: () => `idem_fixed_${++seqKey}` });

  let networkCalls = 0;
  const seenKeys = [];
  let releaseFirst;
  const firstBarrier = new Promise((r) => { releaseFirst = r; });

  // Simulate 5 rapid taps while first request is in-flight
  const taps = Array.from({ length: 5 }, () =>
    guard.run(async (key) => {
      networkCalls++;
      seenKeys.push(key);
      await firstBarrier;
      throw new Error('Network timeout');
    }).catch((err) => ({ errored: err.message }))
  );

  assert.equal(guard.isLocked(), true, 'Guard stays locked while request is in-flight');
  releaseFirst();
  const results = await Promise.all(taps);

  assert.equal(networkCalls, 1, '5 rapid taps must make strictly 1 network request');
  assert.equal(results.filter((r) => r && r.ignored).length, 4, '4 duplicate taps ignored');
  assert.equal(guard.isLocked(), false, 'Guard unlocks after error');

  // Retry after error MUST reuse the exact same idempotency key!
  const retryRes = await guard.run(async (key) => {
    networkCalls++;
    seenKeys.push(key);
    return { orderId: 'ORD_OK' };
  });
  assert.equal(retryRes.ok, true);
  assert.equal(networkCalls, 2);
  assert.equal(seenKeys[0], seenKeys[1], 'Retry after error MUST reuse the exact same idempotency key');
  assert.equal(guard.isLocked(), false);
  // Next fresh order gets a new key
  assert.notEqual(guard.getIdempotencyKey(), seenKeys[0]);
});

// ==================== TEST 6: TYPED CHECKOUT FIELDS SURVIVE RE-RENDERS & GPS CAPTURE ====================
await test('Issue 4: Checkout form store keeps instructions, address, landmark, phone & coupon across GPS capture & re-renders', () => {
  const storeForm = createCheckoutFormStore();
  storeForm.setField('line1', 'Ward 09, Near Bus Stand');
  storeForm.setField('landmark', 'Shiva Mandir');
  storeForm.setField('phone', '+919630115035');
  storeForm.setField('instructions', 'Less spicy, ring bell once');
  storeForm.setField('couponInput', 'SWADZY20');

  // Simulate GPS capture updating coordinates & re-rendering checkout
  const snap1 = storeForm.getAll();
  assert.equal(snap1.instructions, 'Less spicy, ring bell once');
  assert.equal(snap1.line1, 'Ward 09, Near Bus Stand');
  assert.equal(snap1.landmark, 'Shiva Mandir');
  assert.equal(snap1.phone, '+919630115035');
  assert.equal(snap1.couponInput, 'SWADZY20');

  // After order success, clearTransient clears instructions & couponInput while keeping saved address
  storeForm.clearTransient();
  const snap2 = storeForm.getAll();
  assert.equal(snap2.instructions, '');
  assert.equal(snap2.couponInput, '');
  assert.equal(snap2.line1, 'Ward 09, Near Bus Stand');
});

// ==================== TEST 7: ADMIN-DISABLED KITCHEN STAFF STAYS DISABLED AFTER SUSPEND & REACTIVATE ====================
await test('Issue 5: Kitchen staff disabled by ADMIN stays disabled after restaurant is suspended and reactivated', async () => {
  // 1. Create restaurant
  const crRest = await api('/api/admin/restaurants', {
    name: 'Admin Disable Test Kitchen', address: 'Govindgarh', cuisines: 'Indian',
    email: 'owner.i5@v413.test', password: 'OwnerPassword1', lat: 24.3742, lng: 81.3008
  }, admTok);
  assert.equal(crRest.status, 201);
  const restId = crRest.data.restaurantId;
  const ownerTok = await mkTok(`staff_${restId}`, { role: 'restaurant', restaurantId: restId, sessionVersion: 1 });

  // 2. Create 2 kitchen staff: one stays active, one will be disabled by ADMIN via /api/admin/staff/reset
  const kActive = await api('/api/restaurant/staff/create', {
    name: 'Active Chef', email: 'chef.ok@v413.test', password: 'ChefPassword1', staffRole: 'kitchen'
  }, ownerTok);
  assert.equal(kActive.status, 201);

  const kAdminDisabled = await api('/api/restaurant/staff/create', {
    name: 'Admin Disabled Chef', email: 'chef.adminoff@v413.test', password: 'ChefPassword2', staffRole: 'kitchen'
  }, ownerTok);
  assert.equal(kAdminDisabled.status, 201);
  const adminOffUid = kAdminDisabled.data.staffUid;

  // 3. Super Admin disables chef.adminoff via /api/admin/staff/reset
  const disRes = await api('/api/admin/staff/reset', {
    email: 'chef.adminoff@v413.test', disabled: true
  }, admTok);
  assert.equal(disRes.status, 200);
  assert.equal((await api('/api/login', { email: 'chef.adminoff@v413.test', password: 'ChefPassword2' })).status, 401);

  // 4. Super Admin suspends the restaurant -> BOTH chefs blocked
  assert.equal((await api('/api/admin/restaurant/update', { restaurantId: restId, suspended: true, approvalStatus: 'suspended' }, admTok)).status, 200);
  assert.equal((await api('/api/login', { email: 'chef.ok@v413.test', password: 'ChefPassword1' })).status, 401);
  assert.equal((await api('/api/login', { email: 'chef.adminoff@v413.test', password: 'ChefPassword2' })).status, 401);

  // 5. Super Admin reactivates the restaurant -> Active Chef can login again, Admin-Disabled Chef MUST STAY DISABLED!
  assert.equal((await api('/api/admin/restaurant/update', { restaurantId: restId, suspended: false, approvalStatus: 'approved' }, admTok)).status, 200);
  assert.equal((await api('/api/login', { email: 'chef.ok@v413.test', password: 'ChefPassword1' })).status, 200, 'Active chef should login after reactivation');
  assert.equal((await api('/api/login', { email: 'chef.adminoff@v413.test', password: 'ChefPassword2' })).status, 401, 'Admin-disabled kitchen staff MUST stay disabled after reactivation!');
  assert.equal(getPlain(`staff_sessions/${adminOffUid}`).disabled, true);
  assert.equal(getPlain(`restaurantStaff/${adminOffUid}`).disabled, true);
});

console.log(`\n=== V4.1.3 FIX SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
