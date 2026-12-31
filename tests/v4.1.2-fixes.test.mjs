/**
 * SWADZY V4.1.2 — BEHAVIOURAL REGRESSION TEST SUITE (BUGS 1, 2, 3, 4 & 5)
 * Zero source-text-grep tests — every test exercises real Worker/JS behaviour.
 * Run with Node.js >= 18:
 *   node tests/v4.1.2-fixes.test.mjs
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import worker, {
  hashPassword,
  __resetWorkerCachesForTests
} from '../src/worker.js';
import { shouldPollMyOrders } from '../public/js/api-service.js';
import { evaluateGpsAccuracy, GPS_ACCURACY_WARN_METERS } from '../public/js/geo-utils.js';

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
  pubJwk.kid = 'v412-kid'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';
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

const PROJECT_ID = 'swadzy-v412-test';
const keys = await createTestKeys();
const saHash = await hashPassword('Admin412#Pass');
const prefix = `projects/${PROJECT_ID}/databases/(default)/documents/`;

const store = new Map();
const metrics = { listCalls: 0, runQueryCalls: 0, docsReturnedByList: 0, docsReturnedByQuery: 0 };
const resetMetrics = () => {
  metrics.listCalls = 0;
  metrics.runQueryCalls = 0;
  metrics.docsReturnedByList = 0;
  metrics.docsReturnedByQuery = 0;
};

let seq = 1;
const nextTime = () => `2027-01-01T00:00:${String(seq++).padStart(2, '0')}Z`;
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
      metrics.runQueryCalls++;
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
      metrics.docsReturnedByQuery += docs.length;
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
      metrics.listCalls++;
      const pageSize = Math.min(200, Number(u.searchParams.get('pageSize') || 200));
      const startIdx = Number(u.searchParams.get('pageToken') || 0);
      const all = [];
      for (const [k, v] of store.entries()) if (k.startsWith(`${segs[0]}/`)) all.push(v);
      const slice = all.slice(startIdx, startIdx + pageSize);
      metrics.docsReturnedByList += slice.length;
      const nextPageToken = (startIdx + pageSize) < all.length ? String(startIdx + pageSize) : undefined;
      return new Response(JSON.stringify({ documents: slice, ...(nextPageToken ? { nextPageToken } : {}) }), { status: 200 });
    }
    if (method === 'GET' && segs.length === 2) {
      const d = store.get(dp); return d ? new Response(JSON.stringify(d), { status: 200 }) : new Response('{}', { status: 404 });
    }
  }
  throw new Error(`Unexpected fetch ${method} ${url}`);
};
__resetWorkerCachesForTests();

const env = {
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT_ID, client_email: 'sa@v412.iam.gserviceaccount.com', private_key: keys.privateKeyPem }),
  SUPERADMIN_EMAIL: 'admin@v412.test',
  SUPERADMIN_PASSWORD_HASH: saHash,
  ASSETS: { fetch: async () => new Response('OK', { status: 200 }) }
};

const mkTok = async (uid, claims = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'v412-kid' }))}.${b64url(JSON.stringify({ aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}`, sub: uid, user_id: uid, iat: now - 5, exp: now + 3600, ...claims }))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(data));
  return `${data}.${b64url(new Uint8Array(sig))}`;
};

const api = async (path, body, token = null, method = 'POST') => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://swadzy.v412${path}`, {
    method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined
  }), env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

setRaw('staff_sessions/superadmin_primary', { role: 'superadmin', sessionVersion: 1, disabled: false });
const admTok = await mkTok('superadmin_primary', { role: 'superadmin', sessionVersion: 1 });

console.log('=== SWADZY V4.1.2 BEHAVIOURAL FIX TEST SUITE ===');

// ==================== BUG 1 & BUG 2: 5000 OTHER ORDERS + PROPORTIONAL READS ====================
await test('BUG 1 & BUG 2: With 5000 other orders, GET /api/orders/my returns customer orders via runQuery with proportional reads', async () => {
  for (let i = 0; i < 5000; i++) {
    setRaw(`customerOrders/ORD_OTHER_${String(i).padStart(5, '0')}`, {
      orderId: `ORD_OTHER_${String(i).padStart(5, '0')}`,
      customerUid: `other_cust_${i % 250}`,
      orderStatus: 'DELIVERED',
      createdAt: `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}Z`
    });
  }
  for (let i = 0; i < 100; i++) {
    setRaw(`riderLocations/ORD_OTHER_${i}`, {
      orderId: `ORD_OTHER_${i}`,
      customerUid: `other_cust_${i}`,
      lat: 24.53, lng: 81.30, active: true
    });
  }
  // Customer's 2 orders inserted AFTER 5000 other orders (past fsList's 4000-doc cutoff!)
  setRaw('customerOrders/ORD_MINE_1', {
    orderId: 'ORD_MINE_1', customerUid: 'cust_5001', orderStatus: 'PREPARING', createdAt: '2026-12-31T10:00:00Z'
  });
  setRaw('customerOrders/ORD_MINE_2', {
    orderId: 'ORD_MINE_2', customerUid: 'cust_5001', orderStatus: 'OUT_FOR_DELIVERY', createdAt: '2026-12-31T11:00:00Z'
  });
  setRaw('riderLocations/ORD_MINE_2', {
    orderId: 'ORD_MINE_2', customerUid: 'cust_5001', lat: 24.54, lng: 81.31, active: true
  });

  const custTok = await mkTok('cust_5001', { email: 'cust5001@test.in' });
  resetMetrics();
  const res = await api('/api/orders/my', null, custTok, 'GET');

  assert.equal(res.status, 200);
  assert.equal(res.data.orders.length, 2, 'Customer must get both of their orders even past 5000 other orders');
  assert.equal(res.data.orders[0].orderId, 'ORD_MINE_2', 'Ordered newest first (createdAt DESC)');
  assert.equal(res.data.orders[1].orderId, 'ORD_MINE_1');
  assert.ok(res.data.riderLocations.ORD_MINE_2);
  assert.equal(Object.keys(res.data.riderLocations).length, 1);

  assert.equal(metrics.listCalls, 0, 'Must NOT call fsList on customerOrders or riderLocations');
  assert.equal(metrics.runQueryCalls, 2, 'Uses 2 filtered runQuery calls');
  assert.equal(metrics.docsReturnedByList, 0);
  assert.equal(metrics.docsReturnedByQuery, 3, 'Documents read strictly proportional to customer data (2 orders + 1 location)');

  // Clean up bulk test docs so subsequent tests stay fast
  for (let i = 0; i < 5000; i++) store.delete(`customerOrders/ORD_OTHER_${String(i).padStart(5, '0')}`);
  for (let i = 0; i < 100; i++) store.delete(`riderLocations/ORD_OTHER_${i}`);
});

// ==================== BUG 1: POLL ONLY WHILE LIVE LISTENER IS FAILING ====================
await test('BUG 1 (Polling): Polls ONLY while live listener has an error; stops immediately on recovery', () => {
  const user = { uid: 'cust_1', role: 'customer', isGuest: false };

  // Healthy live listener -> NEVER poll, even on orders tab!
  assert.equal(shouldPollMyOrders({ isLive: true, activeTab: 'orders', currentUser: user, ordersError: '' }), false);
  // Live listener fails -> polling starts
  assert.equal(shouldPollMyOrders({ isLive: true, activeTab: 'orders', currentUser: user, ordersError: 'permission-denied' }), true);
  // Live listener recovers -> polling stops
  assert.equal(shouldPollMyOrders({ isLive: true, activeTab: 'orders', currentUser: user, ordersError: '' }), false);
  // User leaves orders tab -> polling stops even if error exists
  assert.equal(shouldPollMyOrders({ isLive: true, activeTab: 'home', currentUser: user, ordersError: 'unavailable' }), false);
  // Guest user -> never poll
  assert.equal(shouldPollMyOrders({ isLive: true, activeTab: 'orders', currentUser: { uid: null, isGuest: true }, ordersError: 'err' }), false);
});

// ==================== BUG 3: SUSPENDING RESTAURANT BLOCKS ALL STAFF + PRESERVES OWNER-DISABLED STAFF ====================
await test('BUG 3: Suspending restaurant blocks kitchen & manager login, existing sessions, APIs, Firestore sessions, new staff creation; reactivation keeps owner-disabled staff disabled', async () => {
  // 1. Create restaurant
  const crRest = await api('/api/admin/restaurants', {
    name: 'Suspend Test Bistro', address: 'Main Market', cuisines: 'North Indian',
    email: 'owner.sus@v412.test', password: 'OwnerPassword1'
  }, admTok);
  assert.equal(crRest.status, 201);
  const restId = crRest.data.restaurantId;
  const ownerUid = `staff_${restId}`;
  const ownerTok = await mkTok(ownerUid, { role: 'restaurant', restaurantId: restId, sessionVersion: 1 });

  // 2. Create 3 staff: active kitchen, active manager, and owner-disabled kitchen
  const stActiveKitchen = await api('/api/restaurant/staff/create', {
    name: 'Chef Active', email: 'chef.active@v412.test', password: 'ChefPassword1', staffRole: 'kitchen'
  }, ownerTok);
  assert.equal(stActiveKitchen.status, 201);
  const chefActiveUid = stActiveKitchen.data.staffUid;

  const stActiveMgr = await api('/api/restaurant/staff/create', {
    name: 'Mgr Active', email: 'mgr.active@v412.test', password: 'MgrPassword1', staffRole: 'restaurant'
  }, ownerTok);
  assert.equal(stActiveMgr.status, 201);
  const mgrActiveUid = stActiveMgr.data.staffUid;

  const stOwnerDisabled = await api('/api/restaurant/staff/create', {
    name: 'Chef Fired Earlier', email: 'chef.fired@v412.test', password: 'ChefPassword2', staffRole: 'kitchen'
  }, ownerTok);
  assert.equal(stOwnerDisabled.status, 201);
  const chefDisabledUid = stOwnerDisabled.data.staffUid;

  // Owner disables chef.fired BEFORE restaurant suspension
  const togOff = await api('/api/restaurant/staff/toggle', { staffUid: chefDisabledUid, disabled: true }, ownerTok);
  assert.equal(togOff.status, 200);
  assert.equal(getPlain(`restaurantStaff/${chefDisabledUid}`).disabled, true);

  // Confirm chef.active can log in & mark an order PREPARING before suspension
  const chefLoginPre = await api('/api/login', { email: 'chef.active@v412.test', password: 'ChefPassword1' });
  assert.equal(chefLoginPre.status, 200);
  const chefActiveOldTok = await mkTok(chefActiveUid, { role: 'kitchen', restaurantId: restId, sessionVersion: 1 });
  const mgrActiveOldTok = await mkTok(mgrActiveUid, { role: 'restaurant', restaurantId: restId, sessionVersion: 1 });

  setRaw('restaurantOrders/ORD_B3_1', { orderId: 'ORD_B3_1', restaurantId: restId, orderStatus: 'ACCEPTED' });
  assert.equal((await api('/api/orders/status', { orderId: 'ORD_B3_1', nextStatus: 'PREPARING' }, chefActiveOldTok)).status, 200);

  // 3. Super Admin SUSPENDS the restaurant
  const susRes = await api('/api/admin/restaurant/update', {
    restaurantId: restId, suspended: true, approvalStatus: 'suspended'
  }, admTok);
  assert.equal(susRes.status, 200);

  // 3a. ALL staff logins blocked (owner, active kitchen, active manager)
  assert.equal((await api('/api/login', { email: 'owner.sus@v412.test', password: 'OwnerPassword1' })).status, 401);
  assert.equal((await api('/api/login', { email: 'chef.active@v412.test', password: 'ChefPassword1' })).status, 401);
  assert.equal((await api('/api/login', { email: 'mgr.active@v412.test', password: 'MgrPassword1' })).status, 401);

  // 3b. Existing sessions & API calls blocked (kitchen cannot mark PREPARING / READY_FOR_PICKUP; manager cannot save menu)
  setRaw('restaurantOrders/ORD_B3_2', { orderId: 'ORD_B3_2', restaurantId: restId, orderStatus: 'ACCEPTED' });
  const chefOldCall = await api('/api/orders/status', { orderId: 'ORD_B3_2', nextStatus: 'PREPARING' }, chefActiveOldTok);
  assert.ok([401, 403].includes(chefOldCall.status), `Suspended kitchen existing session must be blocked (got ${chefOldCall.status})`);
  const mgrOldCall = await api('/api/menu/save', { title: 'Blocked Dish', basePricePaise: 10000 }, mgrActiveOldTok);
  assert.ok([401, 403].includes(mgrOldCall.status), `Suspended manager existing session must be blocked (got ${mgrOldCall.status})`);

  // 3c. Firestore reads blocked: staff_sessions disabled for ALL staff + restaurant.suspended === true
  assert.equal(getPlain(`staff_sessions/${ownerUid}`).disabled, true);
  assert.equal(getPlain(`staff_sessions/${chefActiveUid}`).disabled, true);
  assert.equal(getPlain(`staff_sessions/${mgrActiveUid}`).disabled, true);
  assert.equal(getPlain(`staff_sessions/${chefDisabledUid}`).disabled, true);
  assert.equal(getPlain(`restaurants/${restId}`).suspended, true);

  // 3d. Creating new staff while suspended is blocked (both by restaurant owner AND by superadmin)
  const newStaffByAdmin = await api('/api/restaurant/staff/create', {
    restaurantId: restId, name: 'Sneaky Chef', email: 'sneaky@v412.test', password: 'SneakyPassword1', staffRole: 'kitchen'
  }, admTok);
  assert.equal(newStaffByAdmin.status, 403, 'Cannot create staff for suspended restaurant even as superadmin');
  const newStaffByOwner = await api('/api/restaurant/staff/create', {
    name: 'Sneaky Chef 2', email: 'sneaky2@v412.test', password: 'SneakyPassword1', staffRole: 'kitchen'
  }, ownerTok);
  assert.ok([401, 403].includes(newStaffByOwner.status));

  // 4. Super Admin REACTIVATES the restaurant
  const reactRes = await api('/api/admin/restaurant/update', {
    restaurantId: restId, suspended: false, approvalStatus: 'approved'
  }, admTok);
  assert.equal(reactRes.status, 200);

  // 4a. Owner, active kitchen, and active manager can log in again
  assert.equal((await api('/api/login', { email: 'owner.sus@v412.test', password: 'OwnerPassword1' })).status, 200);
  assert.equal((await api('/api/login', { email: 'chef.active@v412.test', password: 'ChefPassword1' })).status, 200);
  assert.equal((await api('/api/login', { email: 'mgr.active@v412.test', password: 'MgrPassword1' })).status, 200);
  assert.equal(getPlain(`staff_sessions/${chefActiveUid}`).disabled, false);

  // 4b. Staff disabled earlier by the owner MUST STAY DISABLED!
  assert.equal(getPlain(`restaurantStaff/${chefDisabledUid}`).disabled, true);
  assert.equal(getPlain(`staff_sessions/${chefDisabledUid}`).disabled, true, 'Owner-disabled staff session must stay disabled on reactivation');
  assert.equal((await api('/api/login', { email: 'chef.fired@v412.test', password: 'ChefPassword2' })).status, 401, 'Owner-disabled staff must NOT be able to login after reactivation');
});

// ==================== BUG 4: DELIVERED COD ORDER REFUNDED TO WALLET STILL COUNTS RIDER CASH COLLECTED ====================
await test('BUG 4: Refunding a delivered COD order to wallet keeps rider cash collected (13500) intact while reporting refund separately', async () => {
  setRaw('restaurants/rest_b4', { restaurantId: 'rest_b4', name: 'Cash Dhaba', commissionBps: 1500 });
  setRaw('riderProfiles/rid_b4', { riderUid: 'rid_b4', name: 'Cash Rider', phone: '+919800099999', codHoldingPaise: 13500 });
  setRaw('customerOrders/ORD_B4_COD', {
    orderId: 'ORD_B4_COD', customerUid: 'cust_b4', restaurantId: 'rest_b4', restaurantName: 'Cash Dhaba',
    orderStatus: 'DELIVERED', paymentMethod: 'COD', paymentStatus: 'COD_COLLECTED',
    totalPaise: 13500, grossTotalPaise: 13500, walletUsedPaise: 0
  });
  setRaw('adminOrders/ORD_B4_COD', {
    orderId: 'ORD_B4_COD', customerUid: 'cust_b4', restaurantId: 'rest_b4', restaurantName: 'Cash Dhaba',
    assignedRiderUid: 'rid_b4', orderStatus: 'DELIVERED', paymentMethod: 'COD', paymentStatus: 'COD_COLLECTED',
    baseSubtotalPaise: 10000, sellingSubtotalPaise: 11000, marginPaise: 1000,
    commissionBps: 1500, commissionPaise: 1500, restaurantNetPayoutPaise: 8500,
    deliveryFeePaise: 2000, platformFeePaise: 500, taxPaise: 0,
    totalPaise: 13500, grossTotalPaise: 13500, riderPayPaise: 2500,
    createdAt: '2026-12-25T09:00:00Z'
  });

  // Refund delivered COD order to customer wallet
  const refRes = await api('/api/admin/refunds/create', {
    orderId: 'ORD_B4_COD', mode: 'WALLET', reason: 'Spilled gravy'
  }, admTok);
  assert.equal(refRes.status, 201);
  assert.equal(getPlain('adminOrders/ORD_B4_COD').paymentStatus, 'REFUNDED');

  // Call real Admin Daily Report API for 2026-12-25
  const repRes = await api('/api/admin/reports/daily', { date: '2026-12-25' }, admTok);
  assert.equal(repRes.status, 200);
  const s = repRes.data.report.summary;
  assert.equal(s.totalRiderCodCollectedPaise, 13500, 'Rider cash collected MUST stay 13500 even after wallet refund');
  assert.equal(s.refundedOrders, 1, 'Refund count reported separately');
  assert.equal(s.refundedAmountPaise, 13500, 'Refund amount reported separately');
  const riderRow = repRes.data.report.riderCash.find((r) => r.riderUid === 'rid_b4');
  assert.equal(riderRow.codCollectedTodayPaise, 13500);
});

// ==================== BUG 5: GPS ACCURACY > 200M WARNING IN HINGLISH + RETRY ====================
await test('BUG 5: evaluateGpsAccuracy stays quiet <= 200m and returns Hinglish warning + Retry GPS prompt above 200m (e.g. 900m)', () => {
  assert.equal(GPS_ACCURACY_WARN_METERS, 200);

  const good = evaluateGpsAccuracy(45);
  assert.equal(good.isLowAccuracy, false);
  assert.equal(good.warningMessage, '');

  const exact = evaluateGpsAccuracy(200);
  assert.equal(exact.isLowAccuracy, false);
  assert.equal(exact.warningMessage, '');

  const slightlyWeak = evaluateGpsAccuracy(201);
  assert.equal(slightlyWeak.isLowAccuracy, true);
  assert.match(slightlyWeak.warningMessage, /201m/);

  const weak900 = evaluateGpsAccuracy(900);
  assert.equal(weak900.isLowAccuracy, true);
  assert.equal(weak900.accuracyMeters, 900);
  assert.match(weak900.warningMessage, /900m/);
  assert.match(weak900.warningMessage, /Retry GPS/i);
});

console.log(`\n=== V4.1.2 FIX SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
