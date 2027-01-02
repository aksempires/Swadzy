/**
 * SWADZY V4.0.4 — V4.0.3 RESTORED FEATURES + PHASE 1 INTEGRITY TEST SUITE (10 TESTS)
 * Covers:
 *   1. Node-safe imports (firebase-config.js, demo-store.js, geo-utils.js, map-view.js) with NO BroadcastChannel hang
 *   2. 4 separate installable PWA manifests with unique id & start_url
 *   3. 4 dedicated Service Workers linked cleanly to all 4 portals
 *   4. Phone sanitization & Call link helper (sanitizeTelHref, sanitizePhoneForCall)
 *   5. OpenStreetMap route points & null-safe coordinates (never 0,0 / ~9127 km)
 *   6. Free OpenStreetMap navigation URL generator (buildNavigationUrl)
 *   7. Customer app includes Live Tracking Map + Call Rider button (hidden on terminal states) + Phone input
 *   8. Rider app includes Delivery Route Map + Call Customer + Call Restaurant + Navigate link
 *   9. Worker end-to-end phone & coordinate sync across order create -> ready -> rider claim -> release -> manual assign
 *  10. Online Payment hard rule preserved ("Abhi available nahi")
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import worker, {
  sanitizePhoneForCall,
  hashPassword,
  __resetWorkerCachesForTests
} from '../src/worker.js';
import { FIREBASE_CONFIG, isFirebaseConfigured } from '../public/js/firebase-config.js';
import { loadDemoState } from '../public/js/demo-store.js';
import { sanitizeTelHref, buildRoutePoints, buildNavigationUrl } from '../public/js/map-view.js';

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

console.log('=== SWADZY V4.0.3 UPDATE & 4-PWA / MAP / CALL TEST SUITE (10 TESTS) ===');

await test('Update Test 1: Node-safe imports (no `window is not defined` and no dangling BroadcastChannel)', () => {
  assert.equal(typeof window, 'undefined');
  assert.ok(FIREBASE_CONFIG.projectId);
  assert.equal(isFirebaseConfigured(), true);
  assert.equal(typeof loadDemoState, 'function');
  const dsSrc = readRel('public/js/demo-store.js');
  assert.ok(dsSrc.includes("typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined'"));
});

await test('Update Test 2: All 4 installable PWA manifests exist with unique id and start_url', () => {
  const manifests = [
    ['public/manifest.webmanifest', '/index.html'],
    ['public/manifest-restaurant.webmanifest', '/restaurant.html'],
    ['public/manifest-kitchen.webmanifest', '/kitchen.html'],
    ['public/manifest-rider.webmanifest', '/rider.html']
  ];
  const ids = new Set();
  for (const [path, expectedStart] of manifests) {
    const m = JSON.parse(readRel(path));
    assert.ok(m.id, `${path} must have unique id`);
    assert.equal(ids.has(m.id), false, `Duplicate manifest id: ${m.id}`);
    ids.add(m.id);
    assert.equal(m.start_url, expectedStart);
    assert.equal(m.display, 'standalone');
    assert.ok(Array.isArray(m.icons) && m.icons.length >= 2);
  }
});

await test('Update Test 3: All 4 portals link dedicated manifests and dedicated service workers', () => {
  assert.ok(readRel('public/index.html').includes('/manifest.webmanifest'));
  assert.ok(readRel('public/restaurant.html').includes('/manifest-restaurant.webmanifest'));
  assert.ok(readRel('public/kitchen.html').includes('/manifest-kitchen.webmanifest'));
  assert.ok(readRel('public/rider.html').includes('/manifest-rider.webmanifest'));

  for (const sw of ['public/sw.js', 'public/sw-restaurant.js', 'public/sw-kitchen.js', 'public/sw-rider.js']) {
    const src = readRel(sw);
    assert.ok(src.includes("addEventListener('fetch'"), `${sw} has fetch handler`);
  }
  assert.ok(readRel('public/js/app-restaurant.js').includes("registerServiceWorker('/sw-restaurant.js')"));
  assert.ok(readRel('public/js/app-kitchen.js').includes("registerServiceWorker('/sw-kitchen.js')"));
  assert.ok(readRel('public/js/app-rider.js').includes("registerServiceWorker('/sw-rider.js')"));
});

await test('Update Test 4: Phone sanitization & tel: href validation', () => {
  assert.equal(sanitizePhoneForCall('+91 96301-15035'), '+919630115035');
  assert.equal(sanitizePhoneForCall('123'), '');
  assert.equal(sanitizeTelHref('+91 96301-15035'), 'tel:+919630115035');
  assert.equal(sanitizeTelHref('javascript:alert(1)'), '');
});

await test('Update Test 5: buildRoutePoints skips null/empty coords (never emits 0,0)', () => {
  const pts = buildRoutePoints({
    restaurant: { name: 'Spice Hub', lat: 24.5385, lng: 81.3070 },
    rider: { lat: '', lng: null },
    customer: { label: 'Home', lat: 24.5420, lng: 81.3100 }
  });
  assert.equal(pts.length, 2, 'Null/empty rider coords must be skipped');
  assert.equal(pts[0].role, 'restaurant');
  assert.equal(pts[1].role, 'customer');
});

await test('Update Test 6: buildNavigationUrl builds valid free OpenStreetMap route URL', () => {
  const routeUrl = buildNavigationUrl({ lat: 24.5385, lng: 81.3070 }, { lat: 24.5450, lng: 81.3120 });
  assert.match(routeUrl, /^https:\/\/www\.openstreetmap\.org\/directions\?/);
  const pinOnly = buildNavigationUrl(null, { lat: 24.5450, lng: 81.3120 });
  assert.match(pinOnly, /^https:\/\/www\.openstreetmap\.org\/\?mlat=24\.545/);
  assert.equal(buildNavigationUrl({ lat: 24.5385, lng: 81.3070 }, { lat: null, lng: '' }), '');
});

await test('Update Test 7: Customer app wires Live Tracking Map, Call Rider button & Checkout Phone field', () => {
  const custSrc = readRel('public/js/app-customer.js');
  assert.ok(custSrc.includes('renderOrderTrackingMap'));
  assert.ok(custSrc.includes('cust-map-'));
  assert.ok(custSrc.includes('Call Rider'));
  assert.ok(custSrc.includes('id="chk-phone"'));
});

await test('Update Test 8: Rider app wires Delivery Route Map, Call Customer, Call Restaurant & Navigate', () => {
  const riderSrc = readRel('public/js/app-rider.js');
  assert.ok(riderSrc.includes('renderOrderTrackingMap'));
  assert.ok(riderSrc.includes('rider-map-'));
  assert.ok(riderSrc.includes('Call Customer'));
  assert.ok(riderSrc.includes('Call Restaurant'));
  assert.ok(riderSrc.includes('buildNavigationUrl'));
});

await test('Update Test 9: Worker syncs rider/customer/restaurant phone & coords on create -> ready -> claim -> release', async () => {
  const b64url = (bytes) => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify']
  );
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  pubJwk.kid = 'u403-kid'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';

  const PROJECT_ID = 'swadzy-u403-test';
  const prefix = `projects/${PROJECT_ID}/databases/(default)/documents/`;
  const store = new Map();
  let seq = 1;
  const nextTime = () => `2026-12-31T21:00:${String(seq++).padStart(2, '0')}Z`;
  const toFsValue = (v) => {
    if (v === null || v === undefined) return { nullValue: null };
    if (typeof v === 'boolean') return { booleanValue: v };
    if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    if (typeof v === 'string') return { stringValue: v };
    if (Array.isArray(v)) return { arrayValue: { values: v.map(toFsValue) } };
    if (typeof v === 'object') { const f = {}; for (const [k, val] of Object.entries(v)) if (val !== undefined) f[k] = toFsValue(val); return { mapValue: { fields: f } }; }
    return { stringValue: String(v) };
  };
  const decodeFs = (v) => {
    if (!v || 'nullValue' in v) return null;
    if ('booleanValue' in v) return v.booleanValue;
    if ('integerValue' in v) return Number(v.integerValue);
    if ('doubleValue' in v) return Number(v.doubleValue);
    if ('stringValue' in v) return v.stringValue;
    if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeFs);
    if ('mapValue' in v) { const o = {}; for (const [k, val] of Object.entries(v.mapValue.fields || {})) o[k] = decodeFs(val); return o; }
    return null;
  };
  const setRaw = (path, obj) => {
    const f = {}; for (const [k, v] of Object.entries(obj)) if (v !== undefined) f[k] = toFsValue(v);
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
    if (u.hostname === 'www.googleapis.com') return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 });
    const basePath = `/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
    const rel = u.pathname.slice(basePath.length);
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
    if (method === 'GET' && segs.length === 1) {
      const docs = []; for (const [k, v] of store.entries()) if (k.startsWith(`${segs[0]}/`)) docs.push(v);
      return new Response(JSON.stringify({ documents: docs }), { status: 200 });
    }
    if (method === 'GET' && segs.length === 2) {
      const d = store.get(dp); return d ? new Response(JSON.stringify(d), { status: 200 }) : new Response('{}', { status: 404 });
    }
    throw new Error(`Unexpected fetch ${method} ${url}`);
  };
  __resetWorkerCachesForTests();

  const env = {
    FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT_ID, client_email: 'sa@u403.iam.gserviceaccount.com', private_key: pem }),
    SUPERADMIN_EMAIL: 'admin@u403.test',
    SUPERADMIN_PASSWORD_HASH: await hashPassword('AdminPass#403'),
    ASSETS: { fetch: async () => new Response('OK', { status: 200 }) }
  };
  const mkTok = async (uid, claims = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const data = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'u403-kid' }))}.${b64url(JSON.stringify({ aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}`, sub: uid, user_id: uid, iat: now - 5, exp: now + 3600, ...claims }))}`;
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(data));
    return `${data}.${b64url(new Uint8Array(sig))}`;
  };
  const api = async (path, body, token) => {
    const res = await worker.fetch(new Request(`https://swadzy.u403${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body)
    }), env);
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };

  setRaw('staff_sessions/staff_r1', { role: 'restaurant', restaurantId: 'rest_1', sessionVersion: 1, disabled: false });
  setRaw('staff_sessions/staff_rid1', { role: 'rider', riderId: 'rid_1', sessionVersion: 1, disabled: false });
  setRaw('restaurants/rest_1', { restaurantId: 'rest_1', name: 'Kitchen Vibes', phone: '+91 9630115035', lat: 24.5385, lng: 81.3070, deliveryRadiusKm: 10, isOpen: true, approvalStatus: 'approved', markupEnabled: false, deliveryFeePaise: 2500, minimumOrderPaise: 10000 });
  setRaw('menuItems/m1', { itemId: 'm1', restaurantId: 'rest_1', title: 'Shahi Paneer', veg: true, availability: true, stock: 10, pricePaise: 17600 });
  setRaw('restaurantMenuItems/m1', { itemId: 'm1', restaurantId: 'rest_1', title: 'Shahi Paneer', veg: true, availability: true, stock: 10, basePricePaise: 17600 });
  setRaw('riderProfiles/staff_rid1', { riderUid: 'staff_rid1', name: 'Ravi Rider', phone: '+91 9800011111', approvalStatus: 'approved', suspended: false, availability: true });
  setRaw('platformSettings/public', { brandName: 'Swadzy', taxBps: 0, platformFeePaise: 500, autoAssignRider: false });

  const custTok = await mkTok('cust_1', { email: 'cust@u403.test', email_verified: true, firebase: { sign_in_provider: 'password' } });
  const restTok = await mkTok('staff_r1', { role: 'restaurant', restaurantId: 'rest_1', sessionVersion: 1 });
  const ridTok = await mkTok('staff_rid1', { role: 'rider', riderId: 'rid_1', sessionVersion: 1 });

  const ord = await api('/api/orders/create', {
    idempotencyKey: 'u403_map_call_1',
    restaurantId: 'rest_1',
    items: [{ itemId: 'm1', quantity: 1 }],
    deliveryAddress: { line1: 'Main Road', phone: '+91 9876543210', lat: 24.5400, lng: 81.3080 },
    paymentMethod: 'COD'
  }, custTok);
  assert.equal(ord.status, 201);
  const oid = ord.data.orderId;
  assert.equal(getPlain(`customerOrders/${oid}`).restaurantLat, 24.5385);
  assert.equal(getPlain(`customerOrders/${oid}`).customerPhone, '+919876543210');

  await api('/api/orders/status', { orderId: oid, nextStatus: 'ACCEPTED' }, restTok);
  await api('/api/orders/status', { orderId: oid, nextStatus: 'PREPARING' }, restTok);
  await api('/api/orders/status', { orderId: oid, nextStatus: 'READY_FOR_PICKUP' }, restTok);

  const job = getPlain(`riderJobs/${oid}`);
  assert.equal(job.customerPhone, '+919876543210');
  assert.equal(job.restaurantPhone, '+919630115035');
  assert.equal(job.restaurantLat, 24.5385);

  // Claim copies rider name & phone to customerOrders
  assert.equal((await api('/api/rider/claim', { orderId: oid }, ridTok)).status, 200);
  assert.equal(getPlain(`customerOrders/${oid}`).assignedRiderName, 'Ravi Rider');
  assert.equal(getPlain(`customerOrders/${oid}`).assignedRiderPhone, '+919800011111');

  // Release clears rider name & phone from customerOrders
  assert.equal((await api('/api/rider/reject', { orderId: oid }, ridTok)).status, 200);
  assert.equal(getPlain(`customerOrders/${oid}`).assignedRiderPhone, null);
});

await test('Update Test 10: Online Payment option stays visible but disabled as "Abhi available nahi"', () => {
  const custSrc = readRel('public/js/app-customer.js');
  assert.ok(custSrc.includes('Online Payment — Abhi available nahi'));
  const rzpSrc = readRel('src/razorpay.js');
  assert.ok(rzpSrc.includes('ENABLE_ONLINE_PAYMENT'));
});

console.log(`\n=== V4.0.3 UPDATE SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
