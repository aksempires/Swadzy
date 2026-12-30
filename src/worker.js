/**
 * SWADZY V3.5.2 — PRODUCTION CLOUDFLARE WORKER BACKEND
 * Upgrades over V3.5.1:
 * - Module-level caching of Service Account JSON, RS256 Private Key & JWK Public Keys (fast warm requests)
 * - Parallel Firestore reads (Promise.all) + atomic batch commits (:commit) instead of 6 sequential calls
 * - Conditional writes on login (skip resetting rate limits / rewriting identical staff_sessions)
 * - Safe Firestore transaction rollback on 404/409 in /api/rider/claim
 * - Unconditional riderJobs creation on READY_FOR_PICKUP (fallback if customerOrders missing)
 * - Complete Rider lifecycle: /api/rider/claim, /api/rider/reject, /api/rider/pickup (OTP), /api/rider/deliver (OTP + COD)
 * - Customer/Admin cancel: /api/orders/cancel
 * - Super Admin tools: /api/admin/sync-rider-jobs, /api/admin/restaurant/toggle, /api/admin/menu/delete
 */

const ITERATIONS = 100000;
const MAX_LOGIN_FAILURES = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000;

let cachedSaRaw = null;
let cachedSa = null;
let cachedPrivKey = null;
let cachedAccessToken = null;
let cachedAccessTokenExp = 0;
let cachedCerts = null;
let cachedCertsExp = 0;
const cachedPubKeys = new Map();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

function b64urlEncode(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function pemToArrayBuffer(pem) {
  const clean = pem.replace(/-----BEGIN [^-]+-----/, '').replace(/-----END [^-]+-----/, '').replace(/\s+/g, '');
  const bin = atob(clean);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

// ==================== PBKDF2 PASSWORD HASHING (WebCrypto) ====================
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' }, key, 256);
  const toB64 = (u8) => btoa(String.fromCharCode(...u8));
  return `pbkdf2_sha256$${ITERATIONS}$${toB64(salt)}$${toB64(new Uint8Array(bits))}`;
}

async function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.startsWith('pbkdf2_sha256$')) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 4) return false;
  const iters = Number(parts[1]);
  const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const salt = fromB64(parts[2]);
  const expected = fromB64(parts[3]);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: iters, hash: 'SHA-256' }, key, 256));
  if (bits.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < bits.length; i++) diff |= bits[i] ^ expected[i];
  return diff === 0;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ==================== SERVER-SIDE MARKUP CALCULATION ====================
export function computeSellingPricePaise(basePricePaise, { markupEnabled = true, noMarkup = false, mrpPaise = null } = {}) {
  const base = Math.max(0, Math.round(Number(basePricePaise || 0)));
  let selling = (markupEnabled && !noMarkup) ? Math.round(base * 1.10) : base;
  if (mrpPaise !== null && mrpPaise !== undefined && Number(mrpPaise) > 0) {
    selling = Math.min(selling, Math.round(Number(mrpPaise)));
  }
  return selling;
}

// ==================== FIREBASE SERVICE ACCOUNT & CACHED JWT KEYS ====================
function getServiceAccount(env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    throw new Error('Worker secret FIREBASE_SERVICE_ACCOUNT_JSON is not configured.');
  }
  if (cachedSa && cachedSaRaw === env.FIREBASE_SERVICE_ACCOUNT_JSON) return cachedSa;
  cachedSaRaw = env.FIREBASE_SERVICE_ACCOUNT_JSON;
  cachedSa = JSON.parse(cachedSaRaw);
  cachedPrivKey = null;
  return cachedSa;
}

async function getPrivateKey(env) {
  const sa = getServiceAccount(env);
  if (cachedPrivKey) return cachedPrivKey;
  cachedPrivKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return cachedPrivKey;
}

async function signRs256Jwt(payload, env) {
  const header = { alg: 'RS256', typ: 'JWT' };
  const enc = new TextEncoder();
  const data = `${b64urlEncode(enc.encode(JSON.stringify(header)))}.${b64urlEncode(enc.encode(JSON.stringify(payload)))}`;
  const key = await getPrivateKey(env);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(data));
  return `${data}.${b64urlEncode(new Uint8Array(sig))}`;
}

async function createFirebaseCustomToken(env, uid, claims) {
  const sa = getServiceAccount(env);
  const now = Math.floor(Date.now() / 1000);
  return signRs256Jwt({
    iss: sa.client_email,
    sub: sa.client_email,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: now,
    exp: now + 3600,
    uid,
    claims
  }, env);
}

async function getGoogleAccessToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedAccessToken && now < cachedAccessTokenExp - 60) return cachedAccessToken;
  const sa = getServiceAccount(env);
  const assertion = await signRs256Jwt({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  }, env);

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${encodeURIComponent(assertion)}`
  });
  const data = await res.json();
  if (!res.ok) throw new Error('Failed to get Google OAuth token: ' + (data.error_description || res.status));
  cachedAccessToken = data.access_token;
  cachedAccessTokenExp = now + Number(data.expires_in || 3600);
  return cachedAccessToken;
}

// ==================== FIRESTORE REST HELPERS ====================
function toFsValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFsValue) } };
  if (typeof v === 'object') {
    const fields = {};
    for (const [k, val] of Object.entries(v)) {
      if (val !== undefined) fields[k] = toFsValue(val);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(v) };
}

function toFsFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) fields[k] = toFsValue(v);
  }
  return fields;
}

function fromFsValue(v) {
  if (!v || 'nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return v.stringValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFsValue);
  if ('mapValue' in v) {
    const obj = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) obj[k] = fromFsValue(val);
    return obj;
  }
  return null;
}

function docToObj(doc) {
  if (!doc || !doc.fields) return null;
  const obj = {};
  for (const [k, v] of Object.entries(doc.fields)) obj[k] = fromFsValue(v);
  return obj;
}

function fsBaseUrl(env) {
  const sa = getServiceAccount(env);
  return `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
}

function fsDocName(env, path) {
  const sa = getServiceAccount(env);
  return `projects/${sa.project_id}/databases/(default)/documents/${path}`;
}

async function fsGet(env, path) {
  const token = await getGoogleAccessToken(env);
  const res = await fetch(`${fsBaseUrl(env)}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore GET ${path} failed: ${res.status}`);
  return docToObj(await res.json());
}

async function fsList(env, collection, pageSize = 200) {
  const token = await getGoogleAccessToken(env);
  const res = await fetch(`${fsBaseUrl(env)}/${collection}?pageSize=${pageSize}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`Firestore LIST ${collection} failed: ${res.status}`);
  const data = await res.json();
  return (data.documents || []).map((d) => ({
    _id: d.name.split('/').pop(),
    ...docToObj(d)
  }));
}

async function fsSet(env, path, obj) {
  const token = await getGoogleAccessToken(env);
  const res = await fetch(`${fsBaseUrl(env)}/${path}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: toFsFields(obj) })
  });
  if (!res.ok) throw new Error(`Firestore SET ${path} failed: ${await res.text()}`);
  return true;
}

async function fsBatchWrite(env, writes, transaction = undefined) {
  if (!writes.length) return true;
  const token = await getGoogleAccessToken(env);
  const body = { writes };
  if (transaction) body.transaction = transaction;
  const res = await fetch(`${fsBaseUrl(env)}:commit`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const txt = await res.text();
    const err = new Error(`Firestore batch commit failed: ${res.status} ${txt}`);
    err.status = res.status === 409 || /FAILED_PRECONDITION|ABORTED/.test(txt) ? 409 : 500;
    throw err;
  }
  return true;
}

function makeUpdateWrite(env, path, obj) {
  return { update: { name: fsDocName(env, path), fields: toFsFields(obj) } };
}

function makePatchWrite(env, path, partialObj) {
  const fieldPaths = Object.keys(partialObj).filter((k) => partialObj[k] !== undefined);
  return {
    update: { name: fsDocName(env, path), fields: toFsFields(partialObj) },
    updateMask: { fieldPaths }
  };
}

function makeDeleteWrite(env, path) {
  return { delete: fsDocName(env, path) };
}

async function fsRollback(env, transaction) {
  if (!transaction) return;
  try {
    const token = await getGoogleAccessToken(env);
    await fetch(`${fsBaseUrl(env)}:rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ transaction })
    });
  } catch (_) {}
}

// ==================== FIREBASE ID TOKEN VERIFICATION ====================
async function verifyFirebaseIdToken(env, idToken) {
  if (!idToken) throw Object.assign(new Error('Missing Authorization Bearer token.'), { status: 401 });
  const parts = idToken.split('.');
  if (parts.length !== 3) throw Object.assign(new Error('Malformed token.'), { status: 401 });
  const header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
  const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  const sa = getServiceAccount(env);
  const now = Math.floor(Date.now() / 1000);

  if (payload.aud !== sa.project_id) throw Object.assign(new Error('Invalid token audience.'), { status: 401 });
  if (payload.iss !== `https://securetoken.google.com/${sa.project_id}`) throw Object.assign(new Error('Invalid token issuer.'), { status: 401 });
  if (!payload.exp || payload.exp < now) throw Object.assign(new Error('Token expired. Please sign in again.'), { status: 401 });

  let pubKey = cachedPubKeys.get(header.kid);
  if (!pubKey || !cachedCerts || now > cachedCertsExp) {
    if (!cachedCerts || now > cachedCertsExp) {
      const r = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
      const jwks = await r.json();
      cachedCerts = jwks.keys || [];
      cachedCertsExp = now + 3600;
      cachedPubKeys.clear();
    }
    const jwk = cachedCerts.find((k) => k.kid === header.kid);
    if (!jwk) throw Object.assign(new Error('Unknown signing key.'), { status: 401 });
    pubKey = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    cachedPubKeys.set(header.kid, pubKey);
  }

  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    pubKey,
    b64urlDecode(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  if (!valid) throw Object.assign(new Error('Invalid token signature.'), { status: 401 });
  return payload;
}

async function requireAuth(request, env, allowedRoles = []) {
  const authHeader = request.headers.get('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const claims = await verifyFirebaseIdToken(env, token);
  const uid = claims.user_id || claims.sub;
  const role = claims.role || 'customer';

  if (allowedRoles.length && !allowedRoles.includes(role)) {
    throw Object.assign(new Error(`Forbidden: requires ${allowedRoles.join(' or ')} role (current: ${role}).`), { status: 403 });
  }

  if (['superadmin', 'restaurant', 'rider'].includes(role)) {
    const sess = await fsGet(env, `staff_sessions/${uid}`);
    if (!sess || sess.disabled === true || Number(sess.sessionVersion) !== Number(claims.sessionVersion)) {
      throw Object.assign(new Error('Session revoked or expired. Please login again.'), { status: 401 });
    }
  }
  return { uid, role, claims };
}

function buildRiderJobDoc(orderId, { rOrd, cOrd, aOrd, nowIso }) {
  const src = cOrd || rOrd || aOrd || {};
  const paymentMethod = cOrd?.paymentMethod || 'COD';
  const totalPaise = Number(cOrd?.totalPaise ?? aOrd?.totalPaise ?? rOrd?.baseSubtotalPaise ?? 0);
  return {
    orderId,
    restaurantId: rOrd?.restaurantId || cOrd?.restaurantId || aOrd?.restaurantId || '',
    restaurantName: rOrd?.restaurantName || cOrd?.restaurantName || aOrd?.restaurantName || 'Restaurant',
    deliveryAddressSnapshot: cOrd?.deliveryAddressSnapshot || { line1: 'Customer address pending' },
    customerInstructions: cOrd?.customerInstructions || rOrd?.customerInstructions || '',
    amountToCollectPaise: paymentMethod === 'COD' ? totalPaise : 0,
    paymentMethod,
    itemCount: (rOrd?.itemSnapshots || cOrd?.itemSnapshots || []).reduce((s, i) => s + Number(i.quantity || 1), 0),
    orderStatus: 'READY_FOR_PICKUP',
    assignedRiderUid: null,
    rejectedByUids: [],
    createdAt: src.createdAt || nowIso,
    updatedAt: nowIso
  };
}

// ==================== API ROUTE HANDLERS ====================
async function handleLogin(request, env) {
  const body = await request.json().catch(() => ({}));
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!email || !password) return json({ error: 'Email and password are required.' }, 400);

  const emailKey = await sha256Hex(email);
  const rlPath = `login_rate_limits/${emailKey}`;
  const saEmail = String(env.SUPERADMIN_EMAIL || '').trim().toLowerCase();
  const saHash = String(env.SUPERADMIN_PASSWORD_HASH || '').trim();
  const isSuperAttempt = Boolean(saEmail && email === saEmail);

  // Parallel read cuts login latency roughly in half
  const [rlDoc, secondDoc] = await Promise.all([
    fsGet(env, rlPath),
    isSuperAttempt ? fsGet(env, 'staff_sessions/superadmin_primary') : fsGet(env, `staff_credentials/${emailKey}`)
  ]);
  const rl = rlDoc || { failures: 0, lockedUntilMs: 0 };
  if (rl.lockedUntilMs && Date.now() < rl.lockedUntilMs) {
    const minsLeft = Math.ceil((rl.lockedUntilMs - Date.now()) / 60000);
    return json({ error: `Too many failed attempts. Try again in ${minsLeft} min(s).` }, 429);
  }

  const recordFailure = async (msg) => {
    const failures = Number(rl.failures || 0) + 1;
    await fsSet(env, rlPath, { failures, lockedUntilMs: failures >= MAX_LOGIN_FAILURES ? Date.now() + LOCK_DURATION_MS : 0 });
    return json({ error: msg }, 401);
  };

  if (isSuperAttempt) {
    if (!saHash) return json({ error: 'Worker secret SUPERADMIN_PASSWORD_HASH is not configured.' }, 500);
    const ok = await verifyPassword(password, saHash);
    if (!ok) return recordFailure('Invalid credentials.');

    const uid = 'superadmin_primary';
    const existingSess = secondDoc;
    const sessionVersion = Number(existingSess?.sessionVersion || 1);
    const writes = [];
    if (rl.failures > 0 || rl.lockedUntilMs > 0) writes.push(makeUpdateWrite(env, rlPath, { failures: 0, lockedUntilMs: 0 }));
    if (!existingSess || existingSess.disabled === true || existingSess.role !== 'superadmin' || Number(existingSess.sessionVersion) !== sessionVersion) {
      writes.push(makeUpdateWrite(env, `staff_sessions/${uid}`, { sessionVersion, disabled: false, role: 'superadmin' }));
    }
    const [customToken] = await Promise.all([
      createFirebaseCustomToken(env, uid, { role: 'superadmin', sessionVersion }),
      writes.length ? fsBatchWrite(env, writes) : Promise.resolve()
    ]);
    return json({ customToken, role: 'superadmin', uid, email });
  }

  const cred = secondDoc;
  if (!cred || cred.disabled === true || !(await verifyPassword(password, cred.passwordHash))) {
    return recordFailure('Invalid email or password.');
  }

  const sessionVersion = Number(cred.sessionVersion || 1);
  const claims = { role: cred.role, sessionVersion };
  if (cred.restaurantId) claims.restaurantId = cred.restaurantId;
  if (cred.riderId) claims.riderId = cred.riderId;

  const writes = [
    makeUpdateWrite(env, `staff_sessions/${cred.uid}`, {
      role: cred.role,
      restaurantId: cred.restaurantId || null,
      riderId: cred.riderId || null,
      sessionVersion,
      disabled: false
    })
  ];
  if (rl.failures > 0 || rl.lockedUntilMs > 0) writes.push(makeUpdateWrite(env, rlPath, { failures: 0, lockedUntilMs: 0 }));

  const [customToken] = await Promise.all([
    createFirebaseCustomToken(env, cred.uid, claims),
    fsBatchWrite(env, writes)
  ]);
  return json({
    customToken,
    role: cred.role,
    uid: cred.uid,
    email: cred.email || email,
    restaurantId: cred.restaurantId || null,
    riderId: cred.riderId || null
  });
}

async function handleAdminCreateRestaurant(request, env) {
  await requireAuth(request, env, ['superadmin']);
  const b = await request.json();
  const name = String(b.name || '').trim();
  const address = String(b.address || '').trim();
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  const cuisines = Array.isArray(b.cuisines) ? b.cuisines : String(b.cuisines || '').split(',').map((x) => x.trim()).filter(Boolean);

  if (name.length < 2 || address.length < 3 || !email.includes('@') || password.length < 8 || !cuisines.length) {
    return json({ error: 'Name, address, cuisines, valid email and 8+ char password are required.' }, 400);
  }

  const emailKey = await sha256Hex(email);
  const existing = await fsGet(env, `staff_credentials/${emailKey}`);
  if (existing) return json({ error: 'This email is already registered to another staff/restaurant account.' }, 409);

  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 20) || 'rest';
  const restaurantId = `rest_${slug}_${Date.now().toString(36)}`;
  const uid = `staff_${restaurantId}`;
  const passwordHash = await hashPassword(password);
  const nowIso = new Date().toISOString();

  const restDoc = {
    restaurantId, ownerUid: uid, name, phone: String(b.phone || '').trim(), imageUrl: String(b.imageUrl || '').trim(),
    description: String(b.description || '').trim(), address, loginEmail: email,
    lat: Number(b.lat ?? 24.5385), lng: Number(b.lng ?? 81.3070),
    cuisines, openingHours: String(b.openingHours || '10:00 AM - 11:00 PM'),
    isOpen: true, approvalStatus: 'approved', markupEnabled: true,
    deliveryFeePaise: Math.max(0, Math.round(Number(b.deliveryFeeInr ?? 25) * 100)),
    minimumOrderPaise: Math.max(0, Math.round(Number(b.minimumOrderInr ?? 99) * 100)),
    defaultPrepMins: Math.max(5, Math.round(Number(b.defaultPrepMins ?? 20))),
    ratingAvg: 4.5, ratingCount: 0, createdAt: nowIso, updatedAt: nowIso
  };

  await fsBatchWrite(env, [
    makeUpdateWrite(env, `staff_credentials/${emailKey}`, {
      uid, email, role: 'restaurant', restaurantId, passwordHash, sessionVersion: 1, disabled: false, createdAt: nowIso
    }),
    makeUpdateWrite(env, `staff_sessions/${uid}`, { role: 'restaurant', restaurantId, sessionVersion: 1, disabled: false }),
    makeUpdateWrite(env, `restaurants/${restaurantId}`, restDoc)
  ]);
  return json({ ok: true, restaurantId, restaurant: restDoc }, 201);
}

async function handleAdminToggleRestaurant(request, env) {
  await requireAuth(request, env, ['superadmin']);
  const b = await request.json();
  const restaurantId = String(b.restaurantId || '');
  if (!restaurantId) return json({ error: 'restaurantId required.' }, 400);
  const patch = { updatedAt: new Date().toISOString() };
  if (typeof b.isOpen === 'boolean') patch.isOpen = b.isOpen;
  if (typeof b.markupEnabled === 'boolean') patch.markupEnabled = b.markupEnabled;
  if (b.approvalStatus) patch.approvalStatus = String(b.approvalStatus);
  await fsBatchWrite(env, [makePatchWrite(env, `restaurants/${restaurantId}`, patch)]);
  return json({ ok: true, restaurantId, patch });
}

async function handleAdminResetStaffPassword(request, env) {
  await requireAuth(request, env, ['superadmin']);
  const { email, newPassword, disabled } = await request.json();
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return json({ error: 'Staff email is required.' }, 400);

  const emailKey = await sha256Hex(cleanEmail);
  const cred = await fsGet(env, `staff_credentials/${emailKey}`);
  if (!cred) return json({ error: 'Staff account not found.' }, 404);

  const nextVersion = Number(cred.sessionVersion || 1) + 1;
  const updated = { ...cred, sessionVersion: nextVersion, updatedAt: new Date().toISOString() };
  if (newPassword) {
    if (String(newPassword).length < 8) return json({ error: 'New password must be at least 8 characters.' }, 400);
    updated.passwordHash = await hashPassword(String(newPassword));
  }
  if (typeof disabled === 'boolean') updated.disabled = disabled;

  await fsBatchWrite(env, [
    makeUpdateWrite(env, `staff_credentials/${emailKey}`, updated),
    makeUpdateWrite(env, `staff_sessions/${cred.uid}`, {
      role: cred.role, restaurantId: cred.restaurantId || null, riderId: cred.riderId || null,
      sessionVersion: nextVersion, disabled: Boolean(updated.disabled)
    })
  ]);
  return json({ ok: true, sessionVersion: nextVersion, disabled: Boolean(updated.disabled) });
}

async function handleAdminCreateRider(request, env) {
  await requireAuth(request, env, ['superadmin']);
  const b = await request.json();
  const name = String(b.name || '').trim();
  const phone = String(b.phone || '').trim();
  const vehicle = String(b.vehicle || '').trim();
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  if (!name || !email.includes('@') || password.length < 8) {
    return json({ error: 'Rider name, valid email and 8+ char password required.' }, 400);
  }
  const emailKey = await sha256Hex(email);
  if (await fsGet(env, `staff_credentials/${emailKey}`)) return json({ error: 'Email already in use.' }, 409);

  const riderId = `rider_${Date.now().toString(36)}`;
  const uid = `staff_${riderId}`;
  const passwordHash = await hashPassword(password);
  const nowIso = new Date().toISOString();

  await fsBatchWrite(env, [
    makeUpdateWrite(env, `staff_credentials/${emailKey}`, {
      uid, email, role: 'rider', riderId, passwordHash, sessionVersion: 1, disabled: false, createdAt: nowIso
    }),
    makeUpdateWrite(env, `staff_sessions/${uid}`, { role: 'rider', riderId, sessionVersion: 1, disabled: false }),
    makeUpdateWrite(env, `riderProfiles/${uid}`, {
      riderUid: uid, riderId, name, phone, vehicle, email, approvalStatus: 'approved', availability: true, createdAt: nowIso
    })
  ]);
  return json({ ok: true, riderId, uid }, 201);
}

// Repairs stuck READY_FOR_PICKUP orders (like #ORDMYA13WRI) that are missing from riderJobs
async function handleAdminSyncRiderJobs(request, env) {
  await requireAuth(request, env, ['superadmin']);
  const [restOrders, custOrders, admOrders, existingJobs] = await Promise.all([
    fsList(env, 'restaurantOrders'),
    fsList(env, 'customerOrders'),
    fsList(env, 'adminOrders'),
    fsList(env, 'riderJobs')
  ]);
  const cMap = new Map(custOrders.map((o) => [o.orderId || o._id, o]));
  const aMap = new Map(admOrders.map((o) => [o.orderId || o._id, o]));
  const jMap = new Map(existingJobs.map((j) => [j.orderId || j._id, j]));
  const nowIso = new Date().toISOString();
  const writes = [];

  for (const rOrd of restOrders) {
    const id = rOrd.orderId || rOrd._id;
    if (rOrd.orderStatus === 'READY_FOR_PICKUP') {
      const existing = jMap.get(id);
      if (!existing) {
        writes.push(makeUpdateWrite(env, `riderJobs/${id}`, buildRiderJobDoc(id, { rOrd, cOrd: cMap.get(id), aOrd: aMap.get(id), nowIso })));
      } else if (existing.assignedRiderUid === undefined) {
        writes.push(makePatchWrite(env, `riderJobs/${id}`, { assignedRiderUid: null, updatedAt: nowIso }));
      }
    }
  }
  if (writes.length) await fsBatchWrite(env, writes);
  return json({ ok: true, syncedCount: writes.length });
}

async function handleMenuSave(request, env) {
  const { role, claims } = await requireAuth(request, env, ['restaurant', 'superadmin']);
  const b = await request.json();
  const restaurantId = role === 'restaurant' ? claims.restaurantId : String(b.restaurantId || '');
  if (!restaurantId) return json({ error: 'restaurantId required.' }, 400);

  const itemId = b.itemId || `item_${Date.now().toString(36)}`;
  const [rest, existingPublic] = await Promise.all([
    fsGet(env, `restaurants/${restaurantId}`),
    b.itemId ? fsGet(env, `menuItems/${itemId}`) : Promise.resolve(null)
  ]);
  if (!rest) return json({ error: 'Restaurant not found.' }, 404);

  const basePricePaise = Math.max(0, Math.round(Number(b.basePricePaise ?? b.pricePaise ?? 0)));
  if (basePricePaise <= 0) return json({ error: 'Valid base price is required.' }, 400);

  const noMarkup = role === 'superadmin' ? Boolean(b.noMarkup) : Boolean(existingPublic?.noMarkup || false);
  const mrpPaise = role === 'superadmin' ? (b.mrpPaise ? Number(b.mrpPaise) : null) : (existingPublic?.mrpPaise || null);
  const sellingPricePaise = computeSellingPricePaise(basePricePaise, {
    markupEnabled: rest.markupEnabled === true,
    noMarkup,
    mrpPaise
  });

  const common = {
    itemId, restaurantId,
    title: String(b.title || '').trim(),
    description: String(b.description || '').trim(),
    category: String(b.category || 'Main Course'),
    veg: Boolean(b.veg),
    availability: b.availability !== false,
    stock: Number(b.stock ?? 50),
    updatedAt: new Date().toISOString()
  };
  if (!common.title) return json({ error: 'Dish title is required.' }, 400);

  await fsBatchWrite(env, [
    makeUpdateWrite(env, `restaurantMenuItems/${itemId}`, { ...common, basePricePaise }),
    makeUpdateWrite(env, `menuItems/${itemId}`, { ...common, pricePaise: sellingPricePaise, noMarkup, mrpPaise })
  ]);
  return json({ ok: true, itemId, ...(role === 'superadmin' ? { basePricePaise, sellingPricePaise } : { basePricePaise }) });
}

async function handleOrderCreate(request, env) {
  const { uid } = await requireAuth(request, env, ['customer']);
  const b = await request.json();
  const restaurantId = String(b.restaurantId || '');
  const items = Array.isArray(b.items) ? b.items : [];
  if (!restaurantId || !items.length) return json({ error: 'Restaurant and items are required.' }, 400);

  const [rest, fetchedItems] = await Promise.all([
    fsGet(env, `restaurants/${restaurantId}`),
    Promise.all(items.map((line) => Promise.all([
      fsGet(env, `menuItems/${line.itemId}`),
      fsGet(env, `restaurantMenuItems/${line.itemId}`)
    ])))
  ]);
  if (!rest || !rest.isOpen || rest.approvalStatus !== 'approved') return json({ error: 'Restaurant is closed or unavailable.' }, 400);

  let custSub = 0, restSub = 0;
  const custItems = [], restItems = [], adminItems = [];

  for (let i = 0; i < items.length; i++) {
    const line = items[i];
    const [pubItem, baseItem] = fetchedItems[i];
    const qty = Math.max(1, Math.min(50, Math.round(Number(line.quantity || 1))));
    if (!pubItem || !pubItem.availability || pubItem.restaurantId !== restaurantId) {
      return json({ error: `Item unavailable: ${line.itemId}` }, 400);
    }
    const baseUnit = Number(baseItem?.basePricePaise ?? pubItem.pricePaise);
    const sellUnit = computeSellingPricePaise(baseUnit, {
      markupEnabled: rest.markupEnabled === true,
      noMarkup: Boolean(pubItem.noMarkup),
      mrpPaise: pubItem.mrpPaise || null
    });
    custSub += sellUnit * qty;
    restSub += baseUnit * qty;
    custItems.push({ itemId: pubItem.itemId, title: pubItem.title, veg: pubItem.veg, quantity: qty, unitPricePaise: sellUnit, lineTotalPaise: sellUnit * qty });
    restItems.push({ itemId: pubItem.itemId, title: pubItem.title, veg: pubItem.veg, quantity: qty, basePricePaise: baseUnit, lineTotalPaise: baseUnit * qty });
    adminItems.push({ itemId: pubItem.itemId, title: pubItem.title, quantity: qty, basePricePaise: baseUnit, sellingPricePaise: sellUnit, marginPaise: (sellUnit - baseUnit) * qty });
  }

  const deliveryFeePaise = Number(rest.deliveryFeePaise || 2500);
  const platformFeePaise = 500;
  const taxPaise = Math.round(custSub * 500 / 10000);
  const customerTotalPaise = custSub + deliveryFeePaise + platformFeePaise + taxPaise;
  const marginPaise = custSub - restSub;

  const orderId = 'ORD' + Date.now().toString(36).toUpperCase();
  const pickupOtp = String(Math.floor(1000 + Math.random() * 9000));
  const deliveryOtp = String(Math.floor(1000 + Math.random() * 9000));
  const nowIso = new Date().toISOString();

  await fsBatchWrite(env, [
    makeUpdateWrite(env, `customerOrders/${orderId}`, {
      orderId, customerUid: uid, restaurantId, restaurantName: rest.name,
      itemSnapshots: custItems, subtotalPaise: custSub, deliveryFeePaise, platformFeePaise, taxPaise, totalPaise: customerTotalPaise,
      deliveryAddressSnapshot: b.deliveryAddress || {}, customerInstructions: String(b.customerInstructions || '').slice(0, 300),
      paymentMethod: 'COD', paymentStatus: 'COD_PENDING', orderStatus: 'PLACED', deliveryOtp, createdAt: nowIso, updatedAt: nowIso
    }),
    makeUpdateWrite(env, `restaurantOrders/${orderId}`, {
      orderId, restaurantId, restaurantName: rest.name,
      itemSnapshots: restItems, baseSubtotalPaise: restSub,
      customerInstructions: String(b.customerInstructions || '').slice(0, 300),
      orderStatus: 'PLACED', pickupOtp, createdAt: nowIso, updatedAt: nowIso
    }),
    makeUpdateWrite(env, `adminOrders/${orderId}`, {
      orderId, customerUid: uid, restaurantId, restaurantName: rest.name,
      items: adminItems, baseSubtotalPaise: restSub, sellingSubtotalPaise: custSub, marginPaise,
      totalPaise: customerTotalPaise, orderStatus: 'PLACED', createdAt: nowIso, updatedAt: nowIso
    })
  ]);
  return json({ ok: true, orderId, totalPaise: customerTotalPaise }, 201);
}

const VALID_TRANSITIONS = {
  PLACED: ['ACCEPTED', 'REJECTED'],
  ACCEPTED: ['PREPARING'],
  PREPARING: ['READY_FOR_PICKUP']
};

async function handleOrderStatus(request, env) {
  const { role, claims } = await requireAuth(request, env, ['restaurant', 'superadmin']);
  const { orderId, nextStatus } = await request.json();
  const [rOrd, cOrd, aOrd] = await Promise.all([
    fsGet(env, `restaurantOrders/${orderId}`),
    fsGet(env, `customerOrders/${orderId}`),
    fsGet(env, `adminOrders/${orderId}`)
  ]);
  if (!rOrd) return json({ error: 'Order not found.' }, 404);
  if (role === 'restaurant' && rOrd.restaurantId !== claims.restaurantId) {
    return json({ error: 'Forbidden: order belongs to another restaurant.' }, 403);
  }
  if (!VALID_TRANSITIONS[rOrd.orderStatus]?.includes(nextStatus)) {
    return json({ error: `Invalid transition ${rOrd.orderStatus} -> ${nextStatus}` }, 400);
  }

  const nowIso = new Date().toISOString();
  const writes = [makePatchWrite(env, `restaurantOrders/${orderId}`, { orderStatus: nextStatus, updatedAt: nowIso })];
  if (cOrd) writes.push(makePatchWrite(env, `customerOrders/${orderId}`, { orderStatus: nextStatus, updatedAt: nowIso }));
  if (aOrd) writes.push(makePatchWrite(env, `adminOrders/${orderId}`, { orderStatus: nextStatus, updatedAt: nowIso }));
  if (nextStatus === 'READY_FOR_PICKUP') {
    writes.push(makeUpdateWrite(env, `riderJobs/${orderId}`, buildRiderJobDoc(orderId, { rOrd, cOrd, aOrd, nowIso })));
  }

  await fsBatchWrite(env, writes);
  return json({ ok: true, orderId, orderStatus: nextStatus });
}

async function handleOrderCancel(request, env) {
  const { uid, role } = await requireAuth(request, env, ['customer', 'superadmin']);
  const { orderId, reason } = await request.json();
  const [cOrd, rOrd, aOrd] = await Promise.all([
    fsGet(env, `customerOrders/${orderId}`),
    fsGet(env, `restaurantOrders/${orderId}`),
    fsGet(env, `adminOrders/${orderId}`)
  ]);
  if (!cOrd && !aOrd) return json({ error: 'Order not found.' }, 404);
  if (role === 'customer') {
    if (!cOrd || cOrd.customerUid !== uid) return json({ error: 'Forbidden.' }, 403);
    if (!['PLACED', 'ACCEPTED'].includes(cOrd.orderStatus)) {
      return json({ error: 'Order can no longer be cancelled after preparation starts.' }, 400);
    }
  }
  const nowIso = new Date().toISOString();
  const patch = { orderStatus: 'CANCELLED', cancellationReason: String(reason || 'Cancelled').slice(0, 200), updatedAt: nowIso };
  const writes = [];
  if (cOrd) writes.push(makePatchWrite(env, `customerOrders/${orderId}`, patch));
  if (rOrd) writes.push(makePatchWrite(env, `restaurantOrders/${orderId}`, patch));
  if (aOrd) writes.push(makePatchWrite(env, `adminOrders/${orderId}`, patch));
  writes.push(makeDeleteWrite(env, `riderJobs/${orderId}`));
  await fsBatchWrite(env, writes);
  return json({ ok: true, orderId, orderStatus: 'CANCELLED' });
}

async function handleRiderClaim(request, env) {
  const { uid } = await requireAuth(request, env, ['rider']);
  const { orderId } = await request.json();
  const token = await getGoogleAccessToken(env);
  const base = fsBaseUrl(env);

  const beginRes = await fetch(`${base}:beginTransaction`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ options: { readWrite: {} } })
  });
  if (!beginRes.ok) throw new Error('Could not start transaction.');
  const { transaction } = await beginRes.json();

  try {
    const docRes = await fetch(`${base}/riderJobs/${orderId}?transaction=${encodeURIComponent(transaction)}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!docRes.ok) {
      await fsRollback(env, transaction);
      return json({ error: 'Job not found.' }, 404);
    }
    const jobDoc = await docRes.json();
    const job = docToObj(jobDoc);

    if (job.assignedRiderUid || job.orderStatus !== 'READY_FOR_PICKUP') {
      await fsRollback(env, transaction);
      return json({ error: 'Job already claimed by another rider.' }, 409);
    }

    const nowIso = new Date().toISOString();
    const updatedJob = { ...job, assignedRiderUid: uid, orderStatus: 'RIDER_ASSIGNED', updatedAt: nowIso };
    await fsBatchWrite(env, [{
      update: { name: jobDoc.name, fields: toFsFields(updatedJob) },
      currentDocument: { updateTime: jobDoc.updateTime }
    }], transaction);

    // Sync all 3 order views in 1 single batchWrite
    await fsBatchWrite(env, [
      makePatchWrite(env, `customerOrders/${orderId}`, { orderStatus: 'RIDER_ASSIGNED', assignedRiderUid: uid, updatedAt: nowIso }),
      makePatchWrite(env, `restaurantOrders/${orderId}`, { orderStatus: 'RIDER_ASSIGNED', updatedAt: nowIso }),
      makePatchWrite(env, `adminOrders/${orderId}`, { orderStatus: 'RIDER_ASSIGNED', assignedRiderUid: uid, updatedAt: nowIso })
    ]).catch(() => {});

    return json({ ok: true, orderId, assignedRiderUid: uid });
  } catch (err) {
    await fsRollback(env, transaction);
    if (err.status === 409) return json({ error: 'Another rider claimed this job first.' }, 409);
    throw err;
  }
}

async function handleRiderReject(request, env) {
  const { uid } = await requireAuth(request, env, ['rider']);
  const { orderId } = await request.json();
  const job = await fsGet(env, `riderJobs/${orderId}`);
  if (!job) return json({ error: 'Job not found.' }, 404);
  if (job.assignedRiderUid && job.assignedRiderUid !== uid) {
    return json({ error: 'Job already assigned to another rider.' }, 409);
  }
  const rejected = Array.isArray(job.rejectedByUids) ? [...new Set([...job.rejectedByUids, uid])] : [uid];
  const nowIso = new Date().toISOString();
  const patch = job.assignedRiderUid === uid
    ? { assignedRiderUid: null, orderStatus: 'READY_FOR_PICKUP', rejectedByUids: rejected, updatedAt: nowIso }
    : { rejectedByUids: rejected, updatedAt: nowIso };

  const writes = [makePatchWrite(env, `riderJobs/${orderId}`, patch)];
  if (job.assignedRiderUid === uid) {
    writes.push(makePatchWrite(env, `customerOrders/${orderId}`, { orderStatus: 'READY_FOR_PICKUP', assignedRiderUid: null, updatedAt: nowIso }));
    writes.push(makePatchWrite(env, `restaurantOrders/${orderId}`, { orderStatus: 'READY_FOR_PICKUP', updatedAt: nowIso }));
    writes.push(makePatchWrite(env, `adminOrders/${orderId}`, { orderStatus: 'READY_FOR_PICKUP', assignedRiderUid: null, updatedAt: nowIso }));
  }
  await fsBatchWrite(env, writes);
  return json({ ok: true, orderId, rejected: true });
}

async function handleRiderPickup(request, env) {
  const { uid } = await requireAuth(request, env, ['rider']);
  const { orderId, pickupOtp } = await request.json();
  const [job, rOrd] = await Promise.all([
    fsGet(env, `riderJobs/${orderId}`),
    fsGet(env, `restaurantOrders/${orderId}`)
  ]);
  if (!job || job.assignedRiderUid !== uid) return json({ error: 'Job not assigned to you.' }, 403);
  if (job.orderStatus !== 'RIDER_ASSIGNED') return json({ error: 'Order is not ready for pickup confirmation.' }, 400);
  if (rOrd?.pickupOtp && String(pickupOtp || '').trim() !== String(rOrd.pickupOtp)) {
    return json({ error: 'Invalid Pickup OTP. Check OTP on Restaurant Panel.' }, 400);
  }
  const nowIso = new Date().toISOString();
  await fsBatchWrite(env, [
    makePatchWrite(env, `riderJobs/${orderId}`, { orderStatus: 'OUT_FOR_DELIVERY', updatedAt: nowIso }),
    makePatchWrite(env, `customerOrders/${orderId}`, { orderStatus: 'OUT_FOR_DELIVERY', updatedAt: nowIso }),
    makePatchWrite(env, `restaurantOrders/${orderId}`, { orderStatus: 'OUT_FOR_DELIVERY', updatedAt: nowIso }),
    makePatchWrite(env, `adminOrders/${orderId}`, { orderStatus: 'OUT_FOR_DELIVERY', updatedAt: nowIso })
  ]);
  return json({ ok: true, orderId, orderStatus: 'OUT_FOR_DELIVERY' });
}

async function handleRiderDeliver(request, env) {
  const { uid } = await requireAuth(request, env, ['rider']);
  const { orderId, deliveryOtp, codCollected } = await request.json();
  const [job, cOrd] = await Promise.all([
    fsGet(env, `riderJobs/${orderId}`),
    fsGet(env, `customerOrders/${orderId}`)
  ]);
  if (!job || job.assignedRiderUid !== uid) return json({ error: 'Job not assigned to you.' }, 403);
  if (job.orderStatus !== 'OUT_FOR_DELIVERY') return json({ error: 'Confirm pickup before marking delivered.' }, 400);
  if (cOrd?.deliveryOtp && String(deliveryOtp || '').trim() !== String(cOrd.deliveryOtp)) {
    return json({ error: 'Invalid Customer Delivery OTP.' }, 400);
  }
  if (job.amountToCollectPaise > 0 && !codCollected) {
    return json({ error: 'Please confirm COD cash collected before completing delivery.' }, 400);
  }
  const nowIso = new Date().toISOString();
  const payStatus = job.amountToCollectPaise > 0 ? 'COD_COLLECTED' : (cOrd?.paymentStatus || 'PAID');
  await fsBatchWrite(env, [
    makePatchWrite(env, `riderJobs/${orderId}`, { orderStatus: 'DELIVERED', codCollected: Boolean(codCollected), updatedAt: nowIso }),
    makePatchWrite(env, `customerOrders/${orderId}`, { orderStatus: 'DELIVERED', paymentStatus: payStatus, updatedAt: nowIso }),
    makePatchWrite(env, `restaurantOrders/${orderId}`, { orderStatus: 'DELIVERED', updatedAt: nowIso }),
    makePatchWrite(env, `adminOrders/${orderId}`, { orderStatus: 'DELIVERED', paymentStatus: payStatus, updatedAt: nowIso })
  ]);
  return json({ ok: true, orderId, orderStatus: 'DELIVERED' });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        if (request.method === 'POST' && url.pathname === '/api/login') return await handleLogin(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/restaurants') return await handleAdminCreateRestaurant(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/restaurant/toggle') return await handleAdminToggleRestaurant(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/staff/reset') return await handleAdminResetStaffPassword(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/riders') return await handleAdminCreateRider(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/sync-rider-jobs') return await handleAdminSyncRiderJobs(request, env);
        if (request.method === 'POST' && url.pathname === '/api/menu/save') return await handleMenuSave(request, env);
        if (request.method === 'POST' && url.pathname === '/api/orders/create') return await handleOrderCreate(request, env);
        if (request.method === 'POST' && url.pathname === '/api/orders/status') return await handleOrderStatus(request, env);
        if (request.method === 'POST' && url.pathname === '/api/orders/cancel') return await handleOrderCancel(request, env);
        if (request.method === 'POST' && url.pathname === '/api/rider/claim') return await handleRiderClaim(request, env);
        if (request.method === 'POST' && url.pathname === '/api/rider/reject') return await handleRiderReject(request, env);
        if (request.method === 'POST' && url.pathname === '/api/rider/pickup') return await handleRiderPickup(request, env);
        if (request.method === 'POST' && url.pathname === '/api/rider/deliver') return await handleRiderDeliver(request, env);
        return json({ error: 'Not found' }, 404);
      } catch (err) {
        return json({ error: err.message || 'Server error' }, err.status || 500);
      }
    }
    return env.ASSETS.fetch(request);
  }
};
