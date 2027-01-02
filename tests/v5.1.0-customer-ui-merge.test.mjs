/**
 * SWADZY V5.1.0 — INTEGRATED CUSTOMER UI MERGE & CHECKOUT EXTENSION TEST SUITE (8 TESTS)
 * Run with Node.js >= 18:
 *   node tests/v5.1.0-customer-ui-merge.test.mjs
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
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
  pubJwk.kid = 'v510-kid'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';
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

const PROJECT_ID = 'swadzy-v510-test';
const keys = await createTestKeys();
const saHash = await hashPassword('Admin510#Pass');
const prefix = `projects/${PROJECT_ID}/databases/(default)/documents/`;
const store = new Map();
let seq = 1;
const nextTime = () => `2027-01-02T15:00:${String(seq++).padStart(2, '0')}Z`;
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
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT_ID, client_email: 'sa@v510.iam.gserviceaccount.com', private_key: keys.privateKeyPem }),
  SUPERADMIN_EMAIL: 'admin@v510.test',
  SUPERADMIN_PASSWORD_HASH: saHash,
  ASSETS: { fetch: async () => new Response('OK', { status: 200 }) }
};
const mkTok = async (uid, claims = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'v510-kid' }))}.${b64url(JSON.stringify({ aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}`, sub: uid, user_id: uid, iat: now - 5, exp: now + 3600, ...claims }))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(data));
  return `${data}.${b64url(new Uint8Array(sig))}`;
};
const api = async (path, body, token = null, method = 'POST') => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://swadzy.v510${path}`, {
    method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined
  }), env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

setRaw('platformSettings/public', { brandName: 'Swadzy', taxBps: 500, platformFeePaise: 500, ecoDeliveryDiscountPaise: 500, riderBasePayPaise: 2000, riderPerKmPayPaise: 500 });
setRaw('restaurants/rest_m1', { restaurantId: 'rest_m1', ownerUid: 'staff_r1', name: 'Swad Kitchen', lat: 24.5362, lng: 81.3037, locationVerified: true, deliveryRadiusKm: 10, isOpen: true, approvalStatus: 'approved', suspended: false, markupEnabled: false, deliveryFeePaise: 2500, minimumOrderPaise: 10000 });
setRaw('menuItems/dish_m1', { itemId: 'dish_m1', restaurantId: 'rest_m1', title: 'Veg Biryani', veg: true, availability: true, stock: 15, pricePaise: 20000 });
setRaw('restaurantMenuItems/dish_m1', { itemId: 'dish_m1', restaurantId: 'rest_m1', title: 'Veg Biryani', veg: true, availability: true, stock: 15, basePricePaise: 20000 });

const custTok = await mkTok('cust_v510', { email: 'cust@v510.test', email_verified: true, firebase: { sign_in_provider: 'password' } });

console.log('=== SWADZY V5.1.0 CUSTOMER UI MERGE TEST SUITE ===');

await test('V5.1 Test 1: calculateOrderPricing adds deliveryTipPaise (untaxed, 100% to rider) & rejects negative or >₹500 tip', () => {
  const rest = { restaurantId: 'rest_m1', isOpen: true, approvalStatus: 'approved', markupEnabled: false, deliveryFeePaise: 2500, deliveryRadiusKm: 0 };
  const itemMap = new Map([['dish_m1', { pubItem: { itemId: 'dish_m1', restaurantId: 'rest_m1', title: 'Veg Biryani', veg: true, availability: true, stock: 10, pricePaise: 20000 }, baseItem: { basePricePaise: 20000 } }]]);
  const res = calculateOrderPricing({
    rest, lines: [{ itemId: 'dish_m1', quantity: 1 }], itemMap,
    platformSettings: { platformFeePaise: 500, taxBps: 500, ecoDeliveryDiscountPaise: 500, riderBasePayPaise: 2000, riderPerKmPayPaise: 500 },
    deliveryTipPaise: 2000, deliveryType: 'ECO'
  });
  // sub=20000, tax=1000, del=2500-500=2000, plat=500, tip=2000 => total=25500
  assert.equal(res.ecoDiscountPaise, 500);
  assert.equal(res.deliveryFeePaise, 2000);
  assert.equal(res.deliveryTipPaise, 2000);
  assert.equal(res.taxPaise, 1000, 'Tip must never be taxed');
  assert.equal(res.totalPaise, 25500);
  assert.equal(res.estimatedRiderPayPaise, 5000, 'Base 2000 + 2km*500 + 2000 tip = 5000');

  assert.throws(() => calculateOrderPricing({ rest, lines: [{ itemId: 'dish_m1', quantity: 1 }], itemMap, deliveryTipPaise: -100 }), /Delivery tip/);
  assert.throws(() => calculateOrderPricing({ rest, lines: [{ itemId: 'dish_m1', quantity: 1 }], itemMap, deliveryTipPaise: 99999 }), /Delivery tip/);
});

await test('V5.1 Test 2: ECO delivery defaults to ₹0 discount unless configured in platformSettings (never fabricated)', () => {
  const rest = { restaurantId: 'rest_m1', isOpen: true, approvalStatus: 'approved', markupEnabled: false, deliveryFeePaise: 2500, deliveryRadiusKm: 0 };
  const itemMap = new Map([['dish_m1', { pubItem: { itemId: 'dish_m1', restaurantId: 'rest_m1', title: 'Veg Biryani', veg: true, availability: true, stock: 10, pricePaise: 20000 }, baseItem: { basePricePaise: 20000 } }]]);
  const res = calculateOrderPricing({
    rest, lines: [{ itemId: 'dish_m1', quantity: 1 }], itemMap,
    platformSettings: { platformFeePaise: 500, taxBps: 0 },
    deliveryType: 'ECO'
  });
  assert.equal(res.ecoDiscountPaise, 0);
  assert.equal(res.deliveryFeePaise, 2500);
});

await test('V5.1 Test 3: /api/orders/quote & /api/orders/create persist deliveryTipPaise, deliveryType, cutleryRequested, deliveryInstructions & receiverDetails', async () => {
  const q = await api('/api/orders/quote', {
    restaurantId: 'rest_m1',
    items: [{ itemId: 'dish_m1', quantity: 1 }],
    deliveryAddress: { line1: 'Main Rd', lat: 24.5362, lng: 81.3037 },
    deliveryTipPaise: 3000,
    deliveryType: 'ECO'
  }, custTok);
  assert.equal(q.status, 200);
  assert.equal(q.data.quote.deliveryTipPaise, 3000);
  assert.equal(q.data.quote.ecoDiscountPaise, 500);

  const ord = await api('/api/orders/create', {
    idempotencyKey: 'v51_order_1',
    restaurantId: 'rest_m1',
    items: [{ itemId: 'dish_m1', quantity: 1 }],
    deliveryAddress: { line1: 'Civil Lines, Rewa', phone: '+919630115035', lat: 24.5362, lng: 81.3037 },
    customerInstructions: 'Less spicy',
    deliveryInstructions: 'Leave at door, Avoid ringing bell',
    cutleryRequested: true,
    deliveryTipPaise: 3000,
    deliveryType: 'ECO',
    receiverDetails: { name: 'Rohan', phone: '+919876543210' },
    expectedTotalPaise: q.data.quote.totalPaise,
    paymentMethod: 'COD'
  }, custTok);
  assert.equal(ord.status, 201);
  assert.equal(ord.data.totalPaise, q.data.quote.totalPaise);

  const cDoc = getPlain(`customerOrders/${ord.data.orderId}`);
  assert.equal(cDoc.deliveryTipPaise, 3000);
  assert.equal(cDoc.cutleryRequested, true);
  assert.equal(cDoc.deliveryInstructions, 'Leave at door, Avoid ringing bell');
  assert.equal(cDoc.receiverDetails.name, 'Rohan');
  assert.equal(getPlain(`restaurantOrders/${ord.data.orderId}`).cutleryRequested, true);
});

await test('V5.1 Test 4: /api/customer/profile persists allowRestaurantContact preference safely', async () => {
  const res = await api('/api/customer/profile', { allowRestaurantContact: false }, custTok);
  assert.equal(res.status, 200);
  assert.equal(getPlain('customerProfiles/cust_v510').allowRestaurantContact, false);
});

await test('V5.1 Test 5: /api/health reports version 5.1.0', async () => {
  const r = await api('/api/health', null, null, 'GET');
  assert.equal(r.status, 200);
  assert.equal(r.data.version, '5.1.0');
});

await test('V5.1 Test 6: public/index.html contains all merged Swadzy UI screens & zero duplicate IDs', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  for (const sid of ['screen-splash', 'screen-login', 'screen-location-permission', 'screen-out-of-area', 'screen-select-location', 'screen-map-pin', 'screen-home', 'screen-restaurant', 'screen-cart', 'screen-payment', 'screen-order-success', 'screen-orders', 'screen-account']) {
    assert.ok(html.includes(`id="${sid}"`), `Missing screen ${sid}`);
  }
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, new Set(ids).size, 'Duplicate DOM ID found in public/index.html');
});

await test('V5.1 Test 7: public/js/app-customer.js contains ZERO hardcoded demo restaurants or fake SWADZY50/₹50 free cash', () => {
  const cust = fs.readFileSync(new URL('../public/js/app-customer.js', import.meta.url), 'utf8');
  assert.equal(cust.includes('SWADZY_RESTAURANTS'), false);
  assert.equal(cust.includes('rest-dominos'), false);
  assert.equal(cust.includes('Swadzy Money Balance: ₹50 Free Cash'), false);
  assert.equal(cust.includes('google.user@swadzy.app'), false);
});

await test('V5.1 Test 8: public/css/customer-v5.css exists and is linked in public/index.html without affecting staff portals', () => {
  assert.ok(fs.existsSync(new URL('../public/css/customer-v5.css', import.meta.url)));
  assert.ok(fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').includes('/css/customer-v5.css'));
  for (const portal of ['public/admin.html', 'public/restaurant.html', 'public/kitchen.html', 'public/rider.html']) {
    const txt = fs.readFileSync(new URL(`../${portal}`, import.meta.url), 'utf8');
    assert.equal(txt.includes('customer-v5.css'), false, `${portal} must NOT load customer-v5.css`);
  }
});

console.log(`\n=== V5.1.0 CUSTOMER UI MERGE SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
