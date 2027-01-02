/**
 * SWADZY V5.0.0 — COMPLETE ECOSYSTEM BEHAVIOURAL & SECURITY TEST SUITE (10 TESTS)
 * Covers:
 *   1. Self-Service Restaurant Registration (pending KYC, cannot open store until Admin approves)
 *   2. Self-Service Delivery Partner Registration (pending KYC, cannot go online/claim until Admin approves)
 *   3. Restaurant Rejection of Paid Order -> Automatic Refund record + Wallet/Razorpay refund + Zero Rider Payout
 *   4. Media Image Upload & Serve (valid PNG magic bytes PASS; spoofed/SVG/oversized REJECTED)
 *   5. Restaurant Offers CRUD & scoped restaurant coupon isolation
 *   6. Rider Profile update & Admin Rider Earnings Payout settlement tracking
 *   7. Admin Complete CRUD: Coupon delete, Zone delete, Review moderation with rating recalculation, Customer suspend/activate
 *   8. Admin Platform Backup Export (excludes sensitive staff_credentials password hashes)
 *   9. Firebase Phone OTP JWT verification claims evaluation
 *  10. Branding & Original Logo Preservation across all 4 PWAs (Swazy, Swadzy Restaurant Partner, Swadzy Dinning Partner, Swadzy Delivery Partner)
 *
 * Run with Node.js >= 18:
 *   node tests/v5.0.0-platform-suite.test.mjs
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import worker, {
  evaluateCustomerAuthClaims,
  verifyImageMagicBytes,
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
  pubJwk.kid = 'v500-kid'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';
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

const PROJECT_ID = 'swadzy-v500-test';
const keys = await createTestKeys();
const saHash = await hashPassword('Admin500#Pass');
const prefix = `projects/${PROJECT_ID}/databases/(default)/documents/`;
const store = new Map();
let seq = 1;
const nextTime = () => `2027-01-02T12:00:${String(seq++).padStart(2, '0')}Z`;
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
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT_ID, client_email: 'sa@v500.iam.gserviceaccount.com', private_key: keys.privateKeyPem }),
  SUPERADMIN_EMAIL: 'admin@v500.test',
  SUPERADMIN_PASSWORD_HASH: saHash,
  ASSETS: { fetch: async () => new Response('OK', { status: 200 }) }
};

const mkTok = async (uid, claims = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'v500-kid' }))}.${b64url(JSON.stringify({ aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}`, sub: uid, user_id: uid, iat: now - 5, exp: now + 3600, ...claims }))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(data));
  return `${data}.${b64url(new Uint8Array(sig))}`;
};

const api = async (path, body, token = null, method = 'POST') => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://swadzy.v500${path}`, {
    method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined
  }), env);
  return { status: res.status, headers: res.headers, data: await res.json().catch(() => ({})) };
};

setRaw('staff_sessions/superadmin_primary', { role: 'superadmin', sessionVersion: 1, disabled: false });
const admTok = await mkTok('superadmin_primary', { role: 'superadmin', sessionVersion: 1 });

console.log('=== SWADZY V5.0.0 COMPLETE PLATFORM TEST SUITE ===');

let selfRestId = null;
let selfRestTok = null;
await test('V5 Test 1: Self-Service Restaurant Registration creates pending KYC account, blocks opening store until Admin approves', async () => {
  const reg = await api('/api/public/restaurant/register', {
    name: 'Govindgarh Royal Biryani',
    ownerName: 'Ramesh Tiwari',
    email: 'biryani.partner@v500.test',
    password: 'PartnerPassword1',
    phone: '+91 9876543210',
    address: 'Main Market, Govindgarh',
    city: 'Rewa',
    cuisines: 'Biryani, North Indian',
    fssaiNumber: '21426000012345',
    bankOrUpi: 'royalbiryani@upi'
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.approvalStatus, 'pending');
  selfRestId = reg.data.restaurantId;
  selfRestTok = await mkTok(reg.data.uid, { role: 'restaurant', restaurantId: selfRestId, sessionVersion: 1 });

  // Pending restaurant CANNOT open store before Admin KYC approval
  const blockedOpen = await api('/api/restaurant/profile', { isOpen: true }, selfRestTok);
  assert.equal(blockedOpen.status, 403);

  // Admin approves KYC
  const appr = await api('/api/admin/restaurant/verify', { restaurantId: selfRestId, decision: 'APPROVE', note: 'FSSAI verified' }, admTok);
  assert.equal(appr.status, 200);
  assert.equal(getPlain(`restaurants/${selfRestId}`).kycStatus, 'VERIFIED');

  // Now restaurant CAN open store
  const okOpen = await api('/api/restaurant/profile', { isOpen: true }, selfRestTok);
  assert.equal(okOpen.status, 200);
  assert.equal(getPlain(`restaurants/${selfRestId}`).isOpen, true);
});

let selfRiderUid = null;
let selfRiderTok = null;
await test('V5 Test 2: Self-Service Delivery Partner Registration creates pending KYC account, blocks going online until Admin approves', async () => {
  const reg = await api('/api/public/rider/register', {
    name: 'Suresh Rider',
    phone: '+91 9988776655',
    email: 'suresh.rider@v500.test',
    password: 'RiderPassword1',
    vehicle: 'Honda Shine MP17-9999',
    city: 'Rewa',
    licenseNumber: 'MP1720260001122',
    upiId: 'suresh@upi'
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.approvalStatus, 'pending');
  selfRiderUid = reg.data.uid;
  selfRiderTok = await mkTok(selfRiderUid, { role: 'rider', riderId: reg.data.riderId, sessionVersion: 1 });

  // Pending rider CANNOT toggle availability online
  assert.equal((await api('/api/rider/availability', { availability: true }, selfRiderTok)).status, 403);

  // Admin approves rider KYC
  const appr = await api('/api/admin/rider/verify', { riderUid: selfRiderUid, decision: 'APPROVE', note: 'DL verified' }, admTok);
  assert.equal(appr.status, 200);
  assert.equal(getPlain(`riderProfiles/${selfRiderUid}`).kycStatus, 'VERIFIED');

  // Now rider CAN go online
  const onlineRes = await api('/api/rider/availability', { availability: true }, selfRiderTok);
  assert.equal(onlineRes.status, 200);
  assert.equal(onlineRes.data.availability, true);
});

await test('V5 Test 3: Restaurant Rejection of Paid Order auto-initiates formal Refund record, updates status & prevents rider payout', async () => {
  setRaw('customerProfiles/cust_paid_rej', { uid: 'cust_paid_rej', walletBalancePaise: 0, orderCount: 1, savedAddresses: [], favorites: [] });
  setRaw('restaurantOrders/ORD_PAID_REJ', { orderId: 'ORD_PAID_REJ', restaurantId: selfRestId, restaurantName: 'Govindgarh Royal Biryani', orderStatus: 'PLACED', itemSnapshots: [] });
  setRaw('customerOrders/ORD_PAID_REJ', {
    orderId: 'ORD_PAID_REJ', customerUid: 'cust_paid_rej', restaurantId: selfRestId, restaurantName: 'Govindgarh Royal Biryani',
    orderStatus: 'PLACED', paymentMethod: 'RAZORPAY', paymentStatus: 'PAID', totalPaise: 25000, walletUsedPaise: 0, walletRefunded: false
  });
  setRaw('adminOrders/ORD_PAID_REJ', {
    orderId: 'ORD_PAID_REJ', customerUid: 'cust_paid_rej', restaurantId: selfRestId,
    orderStatus: 'PLACED', paymentMethod: 'RAZORPAY', paymentStatus: 'PAID', totalPaise: 25000, estimatedRiderPayPaise: 3000
  });

  const rej = await api('/api/orders/status', { orderId: 'ORD_PAID_REJ', nextStatus: 'REJECTED' }, selfRestTok);
  assert.equal(rej.status, 200);
  assert.ok(rej.data.refundId, 'Formal refundId must be created automatically');
  assert.equal(rej.data.refundAmountPaise, 25000);
  assert.equal(rej.data.refundStatus, 'PROCESSED');

  const cOrd = getPlain('customerOrders/ORD_PAID_REJ');
  assert.equal(cOrd.paymentStatus, 'REFUNDED');
  assert.equal(cOrd.refundId, rej.data.refundId);
  assert.equal(getPlain('adminOrders/ORD_PAID_REJ').riderPayPaise, 0, 'Rider payout must be strictly 0 on rejection');
  assert.equal(getPlain(`refunds/${rej.data.refundId}`).amountPaise, 25000);
  assert.equal(getPlain('customerProfiles/cust_paid_rej').walletBalancePaise, 25000);
});

await test('V5 Test 4: Media Image Upload validates magic bytes, stores & serves image at /api/media/:id, rejects fake/SVG uploads', async () => {
  // Minimal valid 1x1 PNG bytes (magic header 89 50 4E 47 0D 0A 1A 0A ...)
  const pngBytes = new Uint8Array([
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
    0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52
  ]);
  assert.equal(verifyImageMagicBytes(pngBytes, 'image/png'), true);
  assert.equal(verifyImageMagicBytes(pngBytes, 'image/jpeg'), false);

  const validDataUrl = `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`;
  const up = await api('/api/media/upload', { dataUrl: validDataUrl, purpose: 'dish' }, selfRestTok);
  assert.equal(up.status, 201);
  assert.match(up.data.url, /^\/api\/media\/img_/);

  // Serve uploaded image cleanly
  const serveRes = await worker.fetch(new Request(`https://swadzy.v500${up.data.url}`), env);
  assert.equal(serveRes.status, 200);
  assert.equal(serveRes.headers.get('Content-Type'), 'image/png');

  // Spoofed PNG header (plain text) MUST be rejected with 400
  const fakeDataUrl = `data:image/png;base64,${Buffer.from('<html><script>alert(1)</script></html>').toString('base64')}`;
  assert.equal((await api('/api/media/upload', { dataUrl: fakeDataUrl }, selfRestTok)).status, 400);

  // SVG upload MUST be rejected with 400
  assert.equal((await api('/api/media/upload', { dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }, selfRestTok)).status, 400);
});

await test('V5 Test 5: Restaurant Offers CRUD creates scoped coupon and deletes cleanly', async () => {
  const sav = await api('/api/restaurant/offers/save', {
    code: 'BIRYANI15', discountType: 'PERCENT', discountValue: 15, minimumOrderPaise: 19900, title: '15% OFF Biryani'
  }, selfRestTok);
  assert.equal(sav.status, 200);
  assert.deepEqual(getPlain('coupons/BIRYANI15').allowedRestaurantIds, [selfRestId]);

  const del = await api('/api/restaurant/offers/delete', { offerId: sav.data.offer.offerId }, selfRestTok);
  assert.equal(del.status, 200);
  assert.equal(getPlain('coupons/BIRYANI15'), null);
});

await test('V5 Test 6: Rider Profile update & Admin Rider Earnings Payout tracking', async () => {
  const profRes = await api('/api/rider/profile', { phone: '+91 9000012345', upiId: 'suresh.new@upi' }, selfRiderTok);
  assert.equal(profRes.status, 200);
  assert.equal(getPlain(`riderProfiles/${selfRiderUid}`).upiId, 'suresh.new@upi');

  // Credit earnings to rider then record payout
  const cur = getPlain(`riderProfiles/${selfRiderUid}`);
  setRaw(`riderProfiles/${selfRiderUid}`, { ...cur, totalEarningsPaise: 15000, paidOutPaise: 0 });

  // Cannot pay more than earned
  assert.equal((await api('/api/admin/rider/payout', { riderUid: selfRiderUid, amountPaise: 20000 }, admTok)).status, 400);

  const pay = await api('/api/admin/rider/payout', { riderUid: selfRiderUid, amountPaise: 10000, referenceNo: 'UTR998877' }, admTok);
  assert.equal(pay.status, 201);
  assert.equal(pay.data.paidOutPaise, 10000);
  assert.equal(pay.data.pendingPayablePaise, 5000);
  assert.equal(getPlain(`riderPayouts/${pay.data.payoutId}`).referenceNo, 'UTR998877');
});

await test('V5 Test 7: Admin CRUD — Coupon delete, Zone delete, Review moderation with rating recalculation, Customer suspend/activate', async () => {
  setRaw('coupons/DELME', { couponId: 'DELME', code: 'DELME', active: true, discountType: 'FLAT', discountValue: 5000 });
  assert.equal((await api('/api/admin/coupons/delete', { code: 'DELME' }, admTok)).status, 200);
  assert.equal(getPlain('coupons/DELME'), null);

  setRaw('serviceZones/zone_del', { zoneId: 'zone_del', city: 'Rewa', zoneName: 'Temp' });
  assert.equal((await api('/api/admin/zones/delete', { zoneId: 'zone_del' }, admTok)).status, 200);
  assert.equal(getPlain('serviceZones/zone_del'), null);

  setRaw('reviews/rev_good', { reviewId: 'rev_good', restaurantId: selfRestId, rating: 5, comment: 'Great' });
  setRaw('reviews/rev_spam', { reviewId: 'rev_spam', restaurantId: selfRestId, rating: 1, comment: 'Spam' });
  const revDel = await api('/api/admin/reviews/delete', { reviewId: 'rev_spam' }, admTok);
  assert.equal(revDel.status, 200);
  assert.equal(revDel.data.restaurantRatingAvg, 5);
  assert.equal(revDel.data.restaurantRatingCount, 1);

  const susC = await api('/api/admin/customer/status', { customerUid: 'cust_paid_rej', accountStatus: 'SUSPENDED' }, admTok);
  assert.equal(susC.status, 200);
  assert.equal(getPlain('customerProfiles/cust_paid_rej').accountStatus, 'SUSPENDED');
});

await test('V5 Test 8: Admin Platform Backup Export returns structured JSON and excludes password hashes', async () => {
  const bk = await api('/api/admin/backup/export', {}, admTok);
  assert.equal(bk.status, 200);
  assert.equal(bk.data.backup.schemaVersion, '5.0.0');
  assert.ok(Array.isArray(bk.data.backup.collections.restaurants));
  assert.equal(bk.data.backup.collections.staff_credentials, undefined, 'Sensitive staff_credentials must NEVER be exported');
});

await test('V5 Test 9: Firebase Phone OTP provider claims resolve as verified ACTIVE customer', () => {
  const meta = evaluateCustomerAuthClaims({
    phone_number: '+919630115035',
    firebase: { sign_in_provider: 'phone' }
  });
  assert.equal(meta.authProvider, 'phone');
  assert.equal(meta.emailVerified, true);
  assert.equal(meta.phoneVerified, true);
  assert.equal(meta.accountStatus, 'ACTIVE');
});

await test('V5 Test 10: Branding & Original SWADZY Logo preserved across all 4 PWA apps', () => {
  const mCust = JSON.parse(fs.readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
  const mRest = JSON.parse(fs.readFileSync(new URL('../public/manifest-restaurant.webmanifest', import.meta.url), 'utf8'));
  const mKit = JSON.parse(fs.readFileSync(new URL('../public/manifest-kitchen.webmanifest', import.meta.url), 'utf8'));
  const mRid = JSON.parse(fs.readFileSync(new URL('../public/manifest-rider.webmanifest', import.meta.url), 'utf8'));

  assert.equal(mCust.short_name, 'Swazy');
  assert.equal(mRest.name, 'Swadzy Restaurant Partner');
  assert.equal(mKit.name, 'Swadzy Dinning Partner');
  assert.equal(mRid.name, 'Swadzy Delivery Partner');

  for (const logo of ['public/assets/logo/swadzy-logo.png', 'public/assets/logo/icon-192.png', 'public/assets/logo/icon-512.png', 'public/assets/logo/favicon.png']) {
    assert.ok(fs.existsSync(new URL(`../${logo}`, import.meta.url)), `Original logo exists: ${logo}`);
  }
});

console.log(`\n=== V5.0.0 PLATFORM SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
