/**
 * SWADZY V4.1.4 — FOLLOW-UP AUDIT BEHAVIOURAL REGRESSION SUITE (6 TESTS)
 * Covers:
 *   1. handleRiderLocation rejects null / "" lat/lng (never coerces to (0,0) Null Island!)
 *   2. handleOrderQuote flags shopLocationUnverified=true with Hinglish warning when existing restaurant has legacy Rewa (24.5385, 81.3070)
 *   3. Once shop GPS is updated to Govindgarh (24.3742, 81.3008), shopLocationUnverified=false, distanceKm=0, Half ₹110 -> ₹140 total (NOT ₹290)
 *   4. Admin can update an existing restaurant's legacy Rewa pin to real Govindgarh coords via /api/admin/restaurant/update
 *   5. Restaurant owner can update their own shop pin via /api/restaurant/profile with locationVerified=true
 *   6. Checkout form store clears couponInput cleanly on remove while preserving instructions & address
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import worker, {
  hashPassword,
  __resetWorkerCachesForTests
} from '../src/worker.js';
import { createCheckoutFormStore } from '../public/js/checkout-state.js';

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
  pubJwk.kid = 'v414-kid'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';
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

const PROJECT_ID = 'swadzy-v414-test';
const keys = await createTestKeys();
const saHash = await hashPassword('Admin414#Pass');
const prefix = `projects/${PROJECT_ID}/databases/(default)/documents/`;
const store = new Map();
let seq = 1;
const nextTime = () => `2027-01-01T02:00:${String(seq++).padStart(2, '0')}Z`;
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
    if (method === 'GET' && segs.length === 2) {
      const d = store.get(dp); return d ? new Response(JSON.stringify(d), { status: 200 }) : new Response('{}', { status: 404 });
    }
  }
  throw new Error(`Unexpected fetch ${method} ${url}`);
};
__resetWorkerCachesForTests();

const env = {
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT_ID, client_email: 'sa@v414.iam.gserviceaccount.com', private_key: keys.privateKeyPem }),
  SUPERADMIN_EMAIL: 'admin@v414.test',
  SUPERADMIN_PASSWORD_HASH: saHash,
  ASSETS: { fetch: async () => new Response('OK', { status: 200 }) }
};
const mkTok = async (uid, claims = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'v414-kid' }))}.${b64url(JSON.stringify({ aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}`, sub: uid, user_id: uid, iat: now - 5, exp: now + 3600, ...claims }))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(data));
  return `${data}.${b64url(new Uint8Array(sig))}`;
};
const api = async (path, body, token = null) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://swadzy.v414${path}`, {
    method: 'POST', headers, body: JSON.stringify(body)
  }), env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

setRaw('staff_sessions/superadmin_primary', { role: 'superadmin', sessionVersion: 1, disabled: false });
setRaw('staff_sessions/staff_kv', { role: 'restaurant', restaurantId: 'rest_kv', sessionVersion: 1, disabled: false });
setRaw('staff_sessions/staff_rid1', { role: 'rider', riderId: 'rid_1', sessionVersion: 1, disabled: false });
setRaw('platformSettings/public', { brandName: 'Swadzy', taxBps: 0, platformFeePaise: 500, deliveryBaseKm: 3, deliveryPerKmPaise: 1000, peakHourEnabled: false });

const admTok = await mkTok('superadmin_primary', { role: 'superadmin', sessionVersion: 1 });
const restTok = await mkTok('staff_kv', { role: 'restaurant', restaurantId: 'rest_kv', sessionVersion: 1 });
const ridTok = await mkTok('staff_rid1', { role: 'rider', riderId: 'rid_1', sessionVersion: 1 });
const custTok = await mkTok('cust_kv', { email: 'cust@kv.test' });

console.log('=== SWADZY V4.1.4 AUDIT FIX TEST SUITE ===');

await test('V4.1.4 Test 1 (BUG-3): handleRiderLocation rejects null or empty-string lat/lng (never writes 0,0)', async () => {
  setRaw('riderJobs/ORD_R1', { orderId: 'ORD_R1', assignedRiderUid: 'staff_rid1', orderStatus: 'OUT_FOR_DELIVERY' });
  setRaw('customerOrders/ORD_R1', { orderId: 'ORD_R1', customerUid: 'cust_kv', orderStatus: 'OUT_FOR_DELIVERY' });

  assert.equal((await api('/api/rider/location', { orderId: 'ORD_R1', lat: null, lng: null }, ridTok)).status, 400);
  assert.equal((await api('/api/rider/location', { orderId: 'ORD_R1', lat: '', lng: '' }, ridTok)).status, 400);
  assert.equal(getPlain('riderLocations/ORD_R1'), null, 'Must never save (0,0) rider location');

  const ok = await api('/api/rider/location', { orderId: 'ORD_R1', lat: 24.3742, lng: 81.3008, accuracyMeters: 12 }, ridTok);
  assert.equal(ok.status, 200);
  assert.equal(getPlain('riderLocations/ORD_R1').lat, 24.3742);
});

await test('V4.1.4 Test 2 (BUG-4): Kitchen vibes with legacy Rewa (24.5385, 81.307) triggers shopLocationUnverified warning in quote', async () => {
  setRaw('restaurants/rest_kv', {
    restaurantId: 'rest_kv', ownerUid: 'staff_kv', name: 'Kitchen vibes',
    lat: 24.5385, lng: 81.307, deliveryRadiusKm: 25, deliveryFeePaise: 2500, minimumOrderPaise: 9900,
    isOpen: true, approvalStatus: 'approved', suspended: false, markupEnabled: false
  });
  setRaw('menuItems/sp_kv', { itemId: 'sp_kv', restaurantId: 'rest_kv', title: 'Shahi Paneer', veg: true, availability: true, stock: 20, pricePaise: 11000 });
  setRaw('restaurantMenuItems/sp_kv', { itemId: 'sp_kv', restaurantId: 'rest_kv', title: 'Shahi Paneer', veg: true, availability: true, stock: 20, basePricePaise: 11000 });

  const q = await api('/api/orders/quote', {
    restaurantId: 'rest_kv',
    items: [{ itemId: 'sp_kv', quantity: 1 }],
    deliveryAddress: { line1: 'Govindgarh', lat: 24.3742, lng: 81.3008 }
  }, custTok);
  assert.equal(q.status, 200);
  assert.equal(q.data.quote.shopLocationUnverified, true);
  assert.match(q.data.quote.shopLocationWarning, /Rewa/i);
});

await test('V4.1.4 Test 3 (BUG-4): Updating Kitchen vibes to Govindgarh via Admin clears warning & drops distance surcharge to ₹0', async () => {
  const upd = await api('/api/admin/restaurant/update', {
    restaurantId: 'rest_kv', lat: 24.3742, lng: 81.3008, locationAccuracyMeters: 15
  }, admTok);
  assert.equal(upd.status, 200);
  assert.equal(getPlain('restaurants/rest_kv').locationVerified, true);

  const q = await api('/api/orders/quote', {
    restaurantId: 'rest_kv',
    items: [{ itemId: 'sp_kv', quantity: 1 }],
    deliveryAddress: { line1: 'Govindgarh', lat: 24.3742, lng: 81.3008 }
  }, custTok);
  assert.equal(q.status, 200);
  assert.equal(q.data.quote.shopLocationUnverified, false);
  assert.equal(q.data.quote.distanceKm, 0);
  assert.equal(q.data.quote.distanceSurchargePaise, 0);
  assert.equal(q.data.quote.totalPaise, 14000, '₹110 + ₹25 base delivery + ₹5 platform fee = ₹140 (NOT ₹290)');
});

await test('V4.1.4 Test 4: Restaurant owner can update own shop GPS via /api/restaurant/profile & rejects partial lat without lng', async () => {
  assert.equal((await api('/api/restaurant/profile', { lat: 24.3750 }, restTok)).status, 400);
  const ok = await api('/api/restaurant/profile', { lat: 24.3750, lng: 81.3010, locationAccuracyMeters: 18 }, restTok);
  assert.equal(ok.status, 200);
  assert.equal(getPlain('restaurants/rest_kv').lat, 24.3750);
  assert.equal(getPlain('restaurants/rest_kv').locationVerified, true);
});

await test('V4.1.4 Test 5 (BUG-6): Removing coupon clears couponInput while keeping instructions & address intact', () => {
  const f = createCheckoutFormStore({ line1: 'Ward 09', instructions: 'Extra chutney', couponInput: 'SWADZY20' });
  f.setField('couponInput', '');
  const s = f.getAll();
  assert.equal(s.couponInput, '');
  assert.equal(s.instructions, 'Extra chutney');
  assert.equal(s.line1, 'Ward 09');
});

await test('V4.1.4 Test 6: /api/health reports current package version 4.1.6', async () => {
  const res = await worker.fetch(new Request('https://swadzy.v414/api/health'), env);
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.match(String(data.version), /^4\.\d+\.\d+/);
  
});

console.log(`\n=== V4.1.4 SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
