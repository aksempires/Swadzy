/**
 * SWADZY V4.1.0 — PHASE 2 UPGRADE TEST SUITE (FCM PUSH, UNACCEPTED SLA ALERT, ADMIN DAILY REPORT)
 * Zero external dependencies — runs with Node.js >= 18:
 *   node tests/phase2-upgrades.test.mjs
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import worker, {
  isFcmVapidConfigured,
  sanitizeFcmToken,
  buildFcmV1Payload,
  sendFcmToTokens,
  formatIstDateString,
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

const b64url = (bytes) => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function createTestKeys() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify']
  );
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  pubJwk.kid = 'p2-kid'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';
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

console.log('=== SWADZY V4.1.0 PHASE 2 UPGRADE TEST SUITE ===');

// ==================== UPGRADE 1 UNIT TESTS: FREE FCM PUSH ====================
await test('Phase 2.1 Unit: FCM VAPID config gating, token sanitizer & FCM HTTP v1 payload builder', () => {
  assert.equal(isFcmVapidConfigured({}), false);
  assert.equal(isFcmVapidConfigured({ FCM_VAPID_KEY: 'REPLACE_WITH_KEY' }), false);
  assert.equal(isFcmVapidConfigured({ FCM_VAPID_KEY: 'BNxY1234567890abcdefghijklmnop' }), true);

  assert.equal(sanitizeFcmToken('short'), '');
  assert.equal(sanitizeFcmToken('token with spaces 123456789012345'), '');
  assert.equal(sanitizeFcmToken('fcm_valid_device_token_1234567890'), 'fcm_valid_device_token_1234567890');

  const payload = buildFcmV1Payload({
    token: 'fcm_valid_device_token_1234567890',
    title: 'New Order!',
    body: 'Order #ORD1 awaiting acceptance',
    url: '/restaurant.html',
    tag: 'rest-order-ORD1',
    data: { orderId: 'ORD1' }
  });
  assert.equal(payload.message.token, 'fcm_valid_device_token_1234567890');
  assert.equal(payload.message.webpush.fcm_options.link, '/restaurant.html');
  assert.equal(payload.message.data.orderId, 'ORD1');
});

await test('Phase 2.2 Unit: All 4 Service Workers handle `push` and `notificationclick` events cleanly', () => {
  for (const sw of ['public/sw.js', 'public/sw-restaurant.js', 'public/sw-kitchen.js', 'public/sw-rider.js']) {
    const src = fs.readFileSync(new URL(`../${sw}`, import.meta.url), 'utf8');
    assert.ok(src.includes("addEventListener('push'"), `${sw} handles push`);
    assert.ok(src.includes("addEventListener('notificationclick'"), `${sw} handles notificationclick`);
  }
});

// ==================== UPGRADE 3 UNIT TESTS: DAILY FINANCIAL REPORT ====================
await test('Phase 2.3 Unit: buildDailyReport computes exact IST sales, commission, markup, rider cash & restaurant payouts in integer paise', () => {
  // 2026-12-31T18:00:00Z = 2026-12-31 23:30 IST (belongs to 2026-12-31 IST)
  // 2026-12-31T19:00:00Z = 2027-01-01 00:30 IST (belongs to 2027-01-01 IST — must be excluded from 2026-12-31!)
  assert.equal(formatIstDateString('2026-12-31T18:00:00Z'), '2026-12-31');
  assert.equal(formatIstDateString('2026-12-31T19:00:00Z'), '2027-01-01');

  const report = buildDailyReport({
    dateIst: '2026-12-31',
    restaurants: [
      { restaurantId: 'r1', name: 'Royal Tandoor', commissionBps: 1500 },
      { restaurantId: 'r2', name: 'Baba Dhaba', commissionBps: 1000 }
    ],
    riders: [
      { riderUid: 'rid1', name: 'Ravi', phone: '+919800011111', codHoldingPaise: 30000 },
      { riderUid: 'rid2', name: 'Vikram', phone: '+919800022222', codHoldingPaise: 5000 }
    ],
    adminOrders: [
      {
        orderId: 'ORD_1', restaurantId: 'r1', restaurantName: 'Royal Tandoor', assignedRiderUid: 'rid1',
        orderStatus: 'DELIVERED', paymentMethod: 'COD', paymentStatus: 'COD_COLLECTED',
        baseSubtotalPaise: 40000, sellingSubtotalPaise: 44000, marginPaise: 4000,
        commissionBps: 1500, commissionPaise: 6000, restaurantNetPayoutPaise: 34000,
        platformFeePaise: 500, peakHourChargePaise: 0, deliveryFeePaise: 2500, taxPaise: 2200,
        grossTotalPaise: 49200, totalPaise: 49200, riderPayPaise: 3000,
        createdAt: '2026-12-31T08:00:00Z'
      },
      {
        orderId: 'ORD_2', restaurantId: 'r2', restaurantName: 'Baba Dhaba', assignedRiderUid: 'rid1',
        orderStatus: 'DELIVERED', paymentMethod: 'COD', paymentStatus: 'COD_COLLECTED',
        baseSubtotalPaise: 20000, sellingSubtotalPaise: 22000, marginPaise: 2000,
        commissionBps: 1000, commissionPaise: 2000, restaurantNetPayoutPaise: 18000,
        platformFeePaise: 500, peakHourChargePaise: 1000, deliveryFeePaise: 2500, taxPaise: 1100,
        grossTotalPaise: 27100, totalPaise: 27100, riderPayPaise: 2500,
        createdAt: '2026-12-31T18:00:00Z'
      },
      {
        // Next IST day — must NOT be counted in 2026-12-31!
        orderId: 'ORD_NEXT_DAY', restaurantId: 'r1', restaurantName: 'Royal Tandoor',
        orderStatus: 'DELIVERED', baseSubtotalPaise: 99900, grossTotalPaise: 99900, totalPaise: 99900,
        createdAt: '2026-12-31T19:00:00Z'
      },
      {
        orderId: 'ORD_CANCELLED', restaurantId: 'r1', restaurantName: 'Royal Tandoor',
        orderStatus: 'CANCELLED', baseSubtotalPaise: 15000, grossTotalPaise: 18000, totalPaise: 18000,
        createdAt: '2026-12-31T10:00:00Z'
      }
    ],
    codLedger: [
      { entryId: 'c1', riderUid: 'rid1', type: 'SETTLEMENT_DEPOSIT', amountPaise: -46300, createdAt: '2026-12-31T15:00:00Z' }
    ],
    settlements: [
      { settlementId: 'set1', restaurantId: 'r1', orderIds: ['ORD_1'] }
    ]
  });

  assert.equal(report.summary.totalOrders, 3);
  assert.equal(report.summary.deliveredOrders, 2);
  assert.equal(report.summary.cancelledOrders, 1);
  assert.equal(report.summary.grossSalesPaise, 76300);
  assert.equal(report.summary.totalCommissionPaise, 8000);
  assert.equal(report.summary.totalMarkupMarginPaise, 6000);
  assert.equal(report.summary.totalPlatformRevenuePaise, 8000 + 6000 + 1000 + 1000); // 16000
  assert.equal(report.summary.totalRestaurantNetPayoutPaise, 52000); // 34000 + 18000
  assert.equal(report.summary.settledRestaurantPayoutPaise, 34000);
  assert.equal(report.summary.unsettledRestaurantPayoutPaise, 18000);
  assert.equal(report.summary.totalRiderCodCollectedPaise, 76300);
  assert.equal(report.summary.totalRiderCodDepositedPaise, 46300);
  assert.equal(report.summary.totalRiderCodOutstandingPaise, 35000); // 30000 + 5000
  assert.equal(report.summary.totalRiderEarningsPaise, 5500);
  assert.equal(report.restaurantPayouts.length, 2);
  assert.equal(report.riderCash.length, 2);
});

// ==================== WORKER INTEGRATION TESTS: FCM PUSH, SLA WATCHDOG & DAILY REPORT API ====================
const PROJECT_ID = 'swadzy-p2-test';
const keys = await createTestKeys();
const saHash = await hashPassword('AdminP2#2026');
const prefix = `projects/${PROJECT_ID}/databases/(default)/documents/`;
const store = new Map();
const fcmSentLog = [];
let seq = 1;
const nextTime = () => `2026-12-31T22:00:${String(seq++).padStart(2, '0')}Z`;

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
  if (u.hostname === 'oauth2.googleapis.com') {
    return new Response(JSON.stringify({ access_token: 'mock-fcm-fs-token', expires_in: 3600 }), { status: 200 });
  }
  if (u.hostname === 'www.googleapis.com') {
    return new Response(JSON.stringify({ keys: [keys.pubJwk] }), { status: 200 });
  }
  if (u.hostname === 'fcm.googleapis.com') {
    const body = JSON.parse(init.body || '{}');
    const tok = body?.message?.token;
    if (tok === 'dead_unregistered_token_1234567890') {
      return new Response(JSON.stringify({ error: { status: 'NOT_FOUND', message: 'UNREGISTERED' } }), { status: 404 });
    }
    fcmSentLog.push({ token: tok, title: body?.message?.notification?.title, url: body?.message?.webpush?.fcm_options?.link });
    return new Response(JSON.stringify({ name: `projects/${PROJECT_ID}/messages/msg_${seq++}` }), { status: 200 });
  }
  if (u.hostname === 'firestore.googleapis.com') {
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
  }
  throw new Error(`Unexpected fetch ${method} ${url}`);
};
__resetWorkerCachesForTests();

const env = {
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT_ID, client_email: 'sa@p2.iam.gserviceaccount.com', private_key: keys.privateKeyPem }),
  SUPERADMIN_EMAIL: 'admin@p2.test',
  SUPERADMIN_PASSWORD_HASH: saHash,
  FCM_VAPID_KEY: 'BNxY_REAL_LOOKING_VAPID_KEY_1234567890',
  ASSETS: { fetch: async () => new Response('OK', { status: 200 }) }
};

const mkTok = async (uid, claims = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'p2-kid' }))}.${b64url(JSON.stringify({ aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}`, sub: uid, user_id: uid, iat: now - 5, exp: now + 3600, ...claims }))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(data));
  return `${data}.${b64url(new Uint8Array(sig))}`;
};
const api = async (path, body, token = null, method = 'POST') => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://swadzy.p2${path}`, {
    method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined
  }), env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

setRaw('staff_sessions/superadmin_primary', { role: 'superadmin', sessionVersion: 1, disabled: false });
setRaw('staff_sessions/staff_r1', { role: 'restaurant', restaurantId: 'rest_1', sessionVersion: 1, disabled: false });
setRaw('staff_sessions/staff_rid1', { role: 'rider', riderId: 'rid_1', sessionVersion: 1, disabled: false });
setRaw('restaurants/rest_1', { restaurantId: 'rest_1', ownerUid: 'staff_r1', name: 'Royal Tandoor', lat: 24.5385, lng: 81.3070, deliveryRadiusKm: 10, isOpen: true, approvalStatus: 'approved', markupEnabled: true, markupBps: 1000, commissionBps: 1500, deliveryFeePaise: 2500, minimumOrderPaise: 10000 });
setRaw('menuItems/m1', { itemId: 'm1', restaurantId: 'rest_1', title: 'Shahi Paneer', veg: true, availability: true, stock: 10, pricePaise: 22000 });
setRaw('restaurantMenuItems/m1', { itemId: 'm1', restaurantId: 'rest_1', title: 'Shahi Paneer', veg: true, availability: true, stock: 10, basePricePaise: 20000 });
setRaw('riderProfiles/staff_rid1', { riderUid: 'staff_rid1', name: 'Ravi', phone: '+919800011111', approvalStatus: 'approved', suspended: false, availability: true, codHoldingPaise: 10000 });
setRaw('platformSettings/public', { brandName: 'Swadzy', taxBps: 0, platformFeePaise: 500, restaurantAcceptTimeoutMins: 5, autoAssignRider: false });

const admTok = await mkTok('superadmin_primary', { role: 'superadmin', sessionVersion: 1 });
const restTok = await mkTok('staff_r1', { role: 'restaurant', restaurantId: 'rest_1', sessionVersion: 1 });
const ridTok = await mkTok('staff_rid1', { role: 'rider', riderId: 'rid_1', sessionVersion: 1 });
const custTok = await mkTok('cust_p2', { email: 'cust@p2.test', email_verified: true, firebase: { sign_in_provider: 'password' } });

await test('Phase 2.4 Integration: FCM token register, push dispatch to customer/restaurant/rider + automatic pruning of dead tokens', async () => {
  const cfg = await api('/api/push/config', null, null, 'GET');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.data.fcmEnabled, true);

  // Register valid tokens for customer, restaurant, rider, admin + 1 dead token on customer
  assert.equal((await api('/api/push/register', { token: 'dead_unregistered_token_1234567890' }, custTok)).status, 200);
  assert.equal((await api('/api/push/register', { token: 'cust_live_fcm_token_1234567890' }, custTok)).status, 200);
  assert.equal((await api('/api/push/register', { token: 'rest_live_fcm_token_1234567890' }, restTok)).status, 200);
  assert.equal((await api('/api/push/register', { token: 'rider_live_fcm_token_1234567890' }, ridTok)).status, 200);
  assert.equal((await api('/api/push/register', { token: 'admin_live_fcm_token_1234567890' }, admTok)).status, 200);

  fcmSentLog.length = 0;
  const ord = await api('/api/orders/create', {
    idempotencyKey: 'p2_fcm_ord_1',
    restaurantId: 'rest_1',
    items: [{ itemId: 'm1', quantity: 1 }],
    deliveryAddress: { line1: 'Main Road', lat: 24.5385, lng: 81.3070 },
    paymentMethod: 'COD'
  }, custTok);
  assert.equal(ord.status, 201);

  // Both customer and restaurant received FCM push, and customer's dead token was pruned!
  assert.ok(fcmSentLog.some((x) => x.token === 'cust_live_fcm_token_1234567890' && x.url === '/index.html'));
  assert.ok(fcmSentLog.some((x) => x.token === 'rest_live_fcm_token_1234567890' && x.url === '/restaurant.html'));
  assert.deepEqual(getPlain('push_tokens/cust_p2').tokens, ['cust_live_fcm_token_1234567890'], 'Dead FCM token automatically pruned');

  // When restaurant marks order READY_FOR_PICKUP, online rider receives FCM push!
  const oid = ord.data.orderId;
  await api('/api/orders/status', { orderId: oid, nextStatus: 'ACCEPTED' }, restTok);
  await api('/api/orders/status', { orderId: oid, nextStatus: 'PREPARING' }, restTok);
  fcmSentLog.length = 0;
  await api('/api/orders/status', { orderId: oid, nextStatus: 'READY_FOR_PICKUP' }, restTok);
  assert.ok(fcmSentLog.some((x) => x.token === 'rider_live_fcm_token_1234567890' && x.url === '/rider.html'), 'Online rider received push on READY_FOR_PICKUP');
});

await test('Phase 2.5 Integration: Unaccepted Order SLA Watchdog alerts Admin ONCE (both API & scheduled cron) and skips fresh orders', async () => {
  const nowMs = Date.parse('2026-12-31T12:00:00Z');
  // Order 1: PLACED 8 mins ago (> 5 min limit) -> MUST alert!
  setRaw('restaurantOrders/ORD_STALE_1', {
    orderId: 'ORD_STALE_1', restaurantId: 'rest_1', restaurantName: 'Royal Tandoor',
    orderStatus: 'PLACED', createdAt: '2026-12-31T11:52:00Z'
  });
  setRaw('adminOrders/ORD_STALE_1', {
    orderId: 'ORD_STALE_1', restaurantId: 'rest_1', restaurantName: 'Royal Tandoor',
    orderStatus: 'PLACED', createdAt: '2026-12-31T11:52:00Z'
  });
  // Order 2: PLACED 2 mins ago (< 5 min limit) -> must NOT alert yet!
  setRaw('restaurantOrders/ORD_FRESH_1', {
    orderId: 'ORD_FRESH_1', restaurantId: 'rest_1', restaurantName: 'Royal Tandoor',
    orderStatus: 'PLACED', createdAt: '2026-12-31T11:58:00Z'
  });

  fcmSentLog.length = 0;
  const run1 = await checkUnacceptedOrdersAndAlert(env, nowMs);
  assert.equal(run1.alertedCount, 1);
  assert.equal(run1.alertedOrders[0].orderId, 'ORD_STALE_1');
  assert.equal(getPlain('restaurantOrders/ORD_STALE_1').adminTimeoutAlerted, true);
  assert.equal(getPlain('restaurantOrders/ORD_FRESH_1').adminTimeoutAlerted, undefined);
  assert.ok(fcmSentLog.some((x) => x.token === 'admin_live_fcm_token_1234567890' && x.url === '/admin.html'), 'Super Admin received FCM SLA push');

  // Re-running watchdog must NOT send duplicate alert for ORD_STALE_1!
  const run2 = await checkUnacceptedOrdersAndAlert(env, nowMs + 60000);
  assert.equal(run2.alertedCount, 0, 'Duplicate SLA alert suppressed');

  // Non-admin blocked from manual SLA check endpoint (403)
  assert.equal((await api('/api/admin/alerts/check-unaccepted', {}, custTok)).status, 403);
  assert.equal((await api('/api/admin/alerts/check-unaccepted', {}, admTok)).status, 200);
});

await test('Phase 2.6 Integration: Admin Daily Report API enforces superadmin auth and returns accurate daily totals', async () => {
  assert.equal((await api('/api/admin/reports/daily', { date: '2026-12-31' }, custTok)).status, 403);

  setRaw('adminOrders/ORD_REP_1', {
    orderId: 'ORD_REP_1', restaurantId: 'rest_1', restaurantName: 'Royal Tandoor', assignedRiderUid: 'staff_rid1',
    orderStatus: 'DELIVERED', paymentMethod: 'COD', paymentStatus: 'COD_COLLECTED',
    baseSubtotalPaise: 30000, sellingSubtotalPaise: 33000, marginPaise: 3000,
    commissionBps: 1500, commissionPaise: 4500, restaurantNetPayoutPaise: 25500,
    platformFeePaise: 500, deliveryFeePaise: 2500, taxPaise: 0,
    grossTotalPaise: 36000, totalPaise: 36000, riderPayPaise: 2500,
    createdAt: '2026-12-31T06:00:00Z'
  });

  const rep = await api('/api/admin/reports/daily', { date: '2026-12-31' }, admTok);
  assert.equal(rep.status, 200);
  assert.equal(rep.data.report.dateIst, '2026-12-31');
  assert.equal(rep.data.report.summary.grossSalesPaise, 36000);
  assert.equal(rep.data.report.summary.totalCommissionPaise, 4500);
  assert.equal(rep.data.report.summary.totalRestaurantNetPayoutPaise, 25500);
  assert.equal(rep.data.report.summary.totalRiderCodCollectedPaise, 36000);
  assert.equal(rep.data.report.summary.totalRiderCodOutstandingPaise, 10000);
});

console.log(`\n=== PHASE 2 SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
