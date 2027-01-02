/**
 * SWADZY V4.2.0 — DUAL CUSTOMER AUTHENTICATION UPGRADE TEST SUITE (10 BEHAVIOURAL TESTS)
 * Covers:
 *   1. Google Registration & Login (automatic verification, full customer schema, no duplicate profiles)
 *   2. Email/Password Registration (PENDING_VERIFICATION until email_verified === true)
 *   3. Unverified Email/Password customer BLOCKED (403 EMAIL_NOT_VERIFIED) from COD orders & reviews
 *   4. Verified Email/Password customer flips to ACTIVE and can place COD orders
 *   5. Duplicate email across different UIDs blocked with 409 DUPLICATE_EMAIL_CONFLICT
 *   6. Account linking safely updates authProvider to google+password without losing wallet/orderCount
 *   7. Role escalation & frontend flag spoofing blocked (403 ROLE_ESCALATION_BLOCKED; wallet/emailVerified untouched)
 *   8. Suspended customer account blocked from ordering (403 ACCOUNT_SUSPENDED)
 *   9. Frontend auth helpers (isCustomerVerifiedUser, deriveAuthProvider, mapAuthErrorMessage, guest state)
 *  10. Session persistence (browserLocalPersistence), Forgot Password, Logout FCM cleanup & Firestore rules
 *
 * Run with Node.js >= 18:
 *   node tests/v4.2.0-customer-auth.test.mjs
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import worker, {
  evaluateCustomerAuthClaims,
  assertVerifiedCustomerForCommerce,
  hashPassword,
  __resetWorkerCachesForTests
} from '../src/worker.js';
import {
  getGuestUser,
  deriveAuthProvider,
  isCustomerVerifiedUser,
  mapAuthErrorMessage
} from '../public/js/auth-ui.js';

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
  pubJwk.kid = 'v420-kid'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';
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

const PROJECT_ID = 'swadzy-v420-auth-test';
const keys = await createTestKeys();
const saHash = await hashPassword('Admin420#Pass');
const prefix = `projects/${PROJECT_ID}/databases/(default)/documents/`;
const store = new Map();
let seq = 1;
const nextTime = () => `2027-01-02T07:00:${String(seq++).padStart(2, '0')}Z`;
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
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT_ID, client_email: 'sa@v420.iam.gserviceaccount.com', private_key: keys.privateKeyPem }),
  SUPERADMIN_EMAIL: 'admin@v420.test',
  SUPERADMIN_PASSWORD_HASH: saHash,
  ASSETS: { fetch: async () => new Response('OK', { status: 200 }) }
};

const mkTok = async (uid, claims = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'v420-kid' }))}.${b64url(JSON.stringify({ aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}`, sub: uid, user_id: uid, iat: now - 5, exp: now + 3600, ...claims }))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(data));
  return `${data}.${b64url(new Uint8Array(sig))}`;
};

const api = async (path, body, token = null, method = 'POST') => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://swadzy.v420${path}`, {
    method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined
  }), env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

setRaw('platformSettings/public', { brandName: 'Swadzy', taxBps: 0, platformFeePaise: 500 });
setRaw('restaurants/rest_auth', { restaurantId: 'rest_auth', ownerUid: 'staff_r1', name: 'Govindgarh Spice', lat: 24.3742, lng: 81.3008, locationVerified: true, deliveryRadiusKm: 10, isOpen: true, approvalStatus: 'approved', suspended: false, markupEnabled: false, deliveryFeePaise: 2500, minimumOrderPaise: 10000 });
setRaw('menuItems/dish_auth', { itemId: 'dish_auth', restaurantId: 'rest_auth', title: 'Paneer Thali', veg: true, availability: true, stock: 20, pricePaise: 15000 });
setRaw('restaurantMenuItems/dish_auth', { itemId: 'dish_auth', restaurantId: 'rest_auth', title: 'Paneer Thali', veg: true, availability: true, stock: 20, basePricePaise: 15000 });

console.log('=== SWADZY V4.2.0 DUAL CUSTOMER AUTHENTICATION TEST SUITE ===');

await test('Test 1: Google Registration creates verified ACTIVE profile with all required fields & prevents duplicates on re-login', async () => {
  const googleTok = await mkTok('uid_google_1', {
    email: 'Atul.Google@Gmail.com',
    name: 'Atul Singh',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' }
  });

  const reg = await api('/api/customer/auth/sync', {}, googleTok);
  assert.equal(reg.status, 200);
  const p = reg.data.profile;
  assert.equal(p.fullName, 'Atul Singh');
  assert.equal(p.email, 'atul.google@gmail.com');
  assert.equal(p.emailVerified, true);
  assert.equal(p.phoneNumber, '');
  assert.equal(p.phoneVerified, false);
  assert.equal(p.authProvider, 'google');
  assert.equal(p.role, 'customer');
  assert.equal(p.accountStatus, 'ACTIVE');
  assert.ok(p.createdAt);
  assert.ok(p.updatedAt);

  // Returning Google login updates timestamp without creating duplicate profile or resetting wallet
  setRaw('customerProfiles/uid_google_1', { ...p, walletBalancePaise: 5000, orderCount: 3 });
  const relogin = await api('/api/customer/auth/sync', {}, googleTok);
  assert.equal(relogin.status, 200);
  assert.equal(relogin.data.profile.walletBalancePaise, 5000);
  assert.equal(relogin.data.profile.orderCount, 3);

  // Google user can place a COD order immediately without a separate verification link
  const ord = await api('/api/orders/create', {
    idempotencyKey: 'google_cod_1',
    restaurantId: 'rest_auth',
    items: [{ itemId: 'dish_auth', quantity: 1 }],
    deliveryAddress: { line1: 'Ward 09, Govindgarh', lat: 24.3742, lng: 81.3008 },
    paymentMethod: 'COD'
  }, googleTok);
  assert.equal(ord.status, 201);
});

await test('Test 2 & 3: Email/Password Registration starts PENDING_VERIFICATION and blocks COD order & reviews with 403 EMAIL_NOT_VERIFIED', async () => {
  const unverifiedTok = await mkTok('uid_email_1', {
    email: 'customer.email@example.com',
    email_verified: false,
    firebase: { sign_in_provider: 'password' }
  });

  const sync = await api('/api/customer/auth/sync', {
    fullName: 'Ravi Verma',
    emailVerified: true, // Spoofed frontend flag MUST be ignored
    accountStatus: 'ACTIVE' // Spoofed frontend flag MUST be ignored
  }, unverifiedTok);
  assert.equal(sync.status, 200);
  assert.equal(sync.data.profile.fullName, 'Ravi Verma');
  assert.equal(sync.data.profile.emailVerified, false, 'Must NEVER trust frontend emailVerified flag');
  assert.equal(sync.data.profile.accountStatus, 'PENDING_VERIFICATION');
  assert.equal(sync.data.profile.authProvider, 'password');
  assert.equal(sync.data.profile.role, 'customer');

  // Unverified customer CANNOT place COD order
  const blockedOrd = await api('/api/orders/create', {
    idempotencyKey: 'unverified_cod_1',
    restaurantId: 'rest_auth',
    items: [{ itemId: 'dish_auth', quantity: 1 }],
    deliveryAddress: { line1: 'Ward 09, Govindgarh', lat: 24.3742, lng: 81.3008 },
    paymentMethod: 'COD'
  }, unverifiedTok);
  assert.equal(blockedOrd.status, 403);
  assert.equal(blockedOrd.data.code, 'EMAIL_NOT_VERIFIED');

  // Unverified customer CANNOT post reviews
  const blockedRev = await api('/api/reviews/create', { orderId: 'ORD_FAKE', rating: 5, comment: 'Test' }, unverifiedTok);
  assert.equal(blockedRev.status, 403);
  assert.equal(blockedRev.data.code, 'EMAIL_NOT_VERIFIED');
});

await test('Test 4: After Email Verification, token email_verified=true flips accountStatus to ACTIVE and allows COD orders', async () => {
  const verifiedTok = await mkTok('uid_email_1', {
    email: 'customer.email@example.com',
    email_verified: true,
    firebase: { sign_in_provider: 'password' }
  });

  const sync = await api('/api/customer/auth/sync', {}, verifiedTok);
  assert.equal(sync.status, 200);
  assert.equal(sync.data.profile.emailVerified, true);
  assert.equal(sync.data.profile.accountStatus, 'ACTIVE');
  assert.equal(sync.data.profile.fullName, 'Ravi Verma');

  const okOrd = await api('/api/orders/create', {
    idempotencyKey: 'verified_cod_1',
    restaurantId: 'rest_auth',
    items: [{ itemId: 'dish_auth', quantity: 1 }],
    deliveryAddress: { line1: 'Ward 09, Govindgarh', lat: 24.3742, lng: 81.3008 },
    paymentMethod: 'COD'
  }, verifiedTok);
  assert.equal(okOrd.status, 201);
});

await test('Test 5: Duplicate account guard blocks different UID from claiming an existing customer email (409 DUPLICATE_EMAIL_CONFLICT)', async () => {
  const dupUidTok = await mkTok('uid_attacker_dup', {
    email: 'customer.email@example.com',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' }
  });
  const res = await api('/api/customer/auth/sync', {}, dupUidTok);
  assert.equal(res.status, 409);
  assert.equal(res.data.code, 'DUPLICATE_EMAIL_CONFLICT');
  assert.equal(getPlain('customerProfiles/uid_attacker_dup'), null, 'Duplicate profile must NOT be created');
});

await test('Test 6: Account linking for same UID upgrades authProvider to google+password while preserving orderCount', async () => {
  const linkedTok = await mkTok('uid_email_1', {
    email: 'customer.email@example.com',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' }
  });
  const res = await api('/api/customer/auth/sync', {}, linkedTok);
  assert.equal(res.status, 200);
  assert.equal(res.data.profile.authProvider, 'google+password');
  assert.equal(res.data.profile.orderCount, 1);
});

await test('Test 7: Customers CANNOT assign themselves Admin, Restaurant, Kitchen, or Rider roles (403 ROLE_ESCALATION_BLOCKED)', async () => {
  const verifiedTok = await mkTok('uid_email_1', {
    email: 'customer.email@example.com',
    email_verified: true,
    firebase: { sign_in_provider: 'password' }
  });

  for (const badRole of ['superadmin', 'admin', 'restaurant', 'kitchen', 'rider']) {
    const r1 = await api('/api/customer/auth/sync', { role: badRole }, verifiedTok);
    assert.equal(r1.status, 403, `auth/sync must block role=${badRole}`);
    assert.equal(r1.data.code, 'ROLE_ESCALATION_BLOCKED');

    const r2 = await api('/api/customer/profile', { role: badRole, displayName: 'Hacker' }, verifiedTok);
    assert.equal(r2.status, 403, `profile save must block role=${badRole}`);
    assert.equal(r2.data.code, 'ROLE_ESCALATION_BLOCKED');
  }
  assert.equal(getPlain('customerProfiles/uid_email_1').role, 'customer');
});

await test('Test 8: Suspended customer account is blocked from placing orders (403 ACCOUNT_SUSPENDED)', async () => {
  const prev = getPlain('customerProfiles/uid_email_1');
  setRaw('customerProfiles/uid_email_1', { ...prev, accountStatus: 'SUSPENDED' });

  const verifiedTok = await mkTok('uid_email_1', {
    email: 'customer.email@example.com',
    email_verified: true,
    firebase: { sign_in_provider: 'password' }
  });
  const res = await api('/api/orders/create', {
    idempotencyKey: 'suspended_ord_1',
    restaurantId: 'rest_auth',
    items: [{ itemId: 'dish_auth', quantity: 1 }],
    deliveryAddress: { line1: 'Ward 09, Govindgarh', lat: 24.3742, lng: 81.3008 },
    paymentMethod: 'COD'
  }, verifiedTok);
  assert.equal(res.status, 403);
  assert.equal(res.data.code, 'ACCOUNT_SUSPENDED');
});

await test('Test 9: Frontend auth-ui helpers classify providers, verification gating, and duplicate/linking errors accurately', () => {
  assert.equal(isCustomerVerifiedUser(getGuestUser()), false);
  assert.equal(isCustomerVerifiedUser({ uid: 'u1', role: 'customer', authProvider: 'password', emailVerified: false, isGuest: false }), false);
  assert.equal(isCustomerVerifiedUser({ uid: 'u2', role: 'customer', authProvider: 'password', emailVerified: true, isGuest: false }), true);
  assert.equal(isCustomerVerifiedUser({ uid: 'u3', role: 'customer', authProvider: 'google', emailVerified: false, isGuest: false }), true);

  assert.equal(deriveAuthProvider({ providerData: [{ providerId: 'google.com' }] }), 'google');
  assert.equal(deriveAuthProvider({ providerData: [{ providerId: 'password' }] }), 'password');
  assert.equal(deriveAuthProvider({ providerData: [{ providerId: 'google.com' }, { providerId: 'password' }] }), 'google+password');

  assert.match(mapAuthErrorMessage({ code: 'auth/email-already-in-use' }), /already exists/i);
  assert.match(mapAuthErrorMessage({ code: 'auth/account-exists-with-different-credential' }), /different sign-in method/i);
  assert.match(mapAuthErrorMessage({ code: 'auth/popup-blocked' }), /redirecting/i);

  const meta = evaluateCustomerAuthClaims({ email: 'Test@Example.com', firebase: { sign_in_provider: 'google.com' } });
  assert.equal(meta.emailVerified, true);
  assert.doesNotThrow(() => assertVerifiedCustomerForCommerce({ firebase: { sign_in_provider: 'google.com' } }, 'customer'));
});

await test('Test 10: Session persistence, Forgot Password, Logout FCM cleanup, and Firestore security rules configured', () => {
  const fbClient = fs.readFileSync(new URL('../public/js/firebase-client.js', import.meta.url), 'utf8');
  assert.match(fbClient, /browserLocalPersistence/);
  assert.match(fbClient, /setPersistence/);

  const authUi = fs.readFileSync(new URL('../public/js/auth-ui.js', import.meta.url), 'utf8');
  assert.match(authUi, /GoogleAuthProvider/);
  assert.match(authUi, /signInWithPopup/);
  assert.match(authUi, /signInWithRedirect/);
  assert.match(authUi, /sendEmailVerification/);
  assert.match(authUi, /sendPasswordResetEmail/);
  assert.match(authUi, /\/api\/push\/unregister/);

  const rules = fs.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
  assert.match(rules, /function isVerifiedCustomer\(\)/);
  assert.match(rules, /match \/customer_email_index\/\{emailHash\}\s*\{\s*allow read, write: if false;\s*\}/);
  assert.match(rules, /match \/customerProfiles\/\{uid\}[\s\S]*allow write: if false;/);
});


await test('Test 11: Unverified Email/Password customer is also blocked on /api/payments/razorpay/create-order & /api/payments/razorpay/verify (403 EMAIL_NOT_VERIFIED)', async () => {
  const unverifiedTok = await mkTok('uid_email_unv_pay', {
    email: 'unv.pay@example.com',
    email_verified: false,
    firebase: { sign_in_provider: 'password' }
  });
  const r1 = await api('/api/payments/razorpay/create-order', { orderId: 'ORD_FAKE_1' }, unverifiedTok);
  assert.equal(r1.status, 403);
  assert.equal(r1.data.code, 'EMAIL_NOT_VERIFIED');

  const r2 = await api('/api/payments/razorpay/verify', { orderId: 'ORD_FAKE_1' }, unverifiedTok);
  assert.equal(r2.status, 403);
  assert.equal(r2.data.code, 'EMAIL_NOT_VERIFIED');
});

await test('Test 12: Preserves V4.1.6_Node_Tested_Fixed regressions (Getting Mobile GPS wording + verifiedAutoRider notification guard)', () => {
  const custSrc = fs.readFileSync(new URL('../public/js/app-customer.js', import.meta.url), 'utf8');
  assert.ok(custSrc.includes('Getting Mobile GPS...'), 'Restored V4.1.6 GPS button wording required by v4.1.1 Audit 2');

  const workerSrc = fs.readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
  assert.ok(workerSrc.includes('verifiedAutoRider ? `Your food is ready and ${verifiedAutoRider.name} has been assigned!`'));
  assert.ok(workerSrc.includes('verifiedAutoRider ? `Your food is ready and ${verifiedAutoRider.name} is on the way!`'));
});

console.log(`\n=== V4.2.0 CUSTOMER AUTH SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
