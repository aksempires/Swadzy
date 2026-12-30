/**
 * SWADZY V3.5 — PRODUCTION CLOUDFLARE WORKER BACKEND
 * Enforces:
 * - PBKDF2-SHA256 (100,000 iterations) staff authentication + rate limiting (5 fails = 15m lock)
 * - Firebase Custom Token minting (RS256) with { role, restaurantId / riderId, sessionVersion }
 * - Server-side ID token verification + sessionVersion revocation check
 * - Hidden 10% markup calculated strictly from basePrice on server (with MRP cap & noMarkup flag)
 * - Separate role-scoped records: customerOrders, restaurantOrders, riderJobs, adminOrders
 * - Atomic Firestore transaction for rider job claim
 */

const ITERATIONS = 100000;
const MAX_LOGIN_FAILURES = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000;

let cachedAccessToken = null;
let cachedAccessTokenExp = 0;
let cachedCerts = null;
let cachedCertsExp = 0;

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

// ==================== FIREBASE SERVICE ACCOUNT & JWT ====================
function getServiceAccount(env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    throw new Error('Worker secret FIREBASE_SERVICE_ACCOUNT_JSON is not configured.');
  }
  return JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
}

async function signRs256Jwt(payload, privateKeyPem) {
  const header = { alg: 'RS256', typ: 'JWT' };
  const enc = new TextEncoder();
  const data = `${b64urlEncode(enc.encode(JSON.stringify(header)))}.${b64urlEncode(enc.encode(JSON.stringify(payload)))}`;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(privateKeyPem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(data));
  return `${data}.${b64urlEncode(new Uint8Array(sig))}`;
}

async function createFirebaseCustomToken(env, uid, claims) {
  const sa = getServiceAccount(env);
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: sa.client_email,
    sub: sa.client_email,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: now,
    exp: now + 3600,
    uid,
    claims
  };
  return signRs256Jwt(payload, sa.private_key);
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
  }, sa.private_key);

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

async function fsGet(env, path) {
  const token = await getGoogleAccessToken(env);
  const res = await fetch(`${fsBaseUrl(env)}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore GET ${path} failed: ${res.status}`);
  return docToObj(await res.json());
}

async function fsSet(env, path, obj) {
  const token = await getGoogleAccessToken(env);
  const fields = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) fields[k] = toFsValue(v);
  const res = await fetch(`${fsBaseUrl(env)}/${path}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields })
  });
  if (!res.ok) throw new Error(`Firestore SET ${path} failed: ${await res.text()}`);
  return true;
}

async function fsDelete(env, path) {
  const token = await getGoogleAccessToken(env);
  await fetch(`${fsBaseUrl(env)}/${path}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
}

// ==================== FIREBASE ID TOKEN VERIFICATION ====================
async function verifyFirebaseIdToken(env, idToken) {
  if (!idToken) throw new Error('Missing Authorization Bearer token.');
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Malformed token.');
  const header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
  const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  const sa = getServiceAccount(env);
  const now = Math.floor(Date.now() / 1000);

  if (payload.aud !== sa.project_id) throw new Error('Invalid token audience.');
  if (payload.iss !== `https://securetoken.google.com/${sa.project_id}`) throw new Error('Invalid token issuer.');
  if (!payload.exp || payload.exp < now) throw new Error('Token expired.');

  if (!cachedCerts || now > cachedCertsExp) {
    const r = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
    const jwks = await r.json();
    cachedCerts = jwks.keys || [];
    cachedCertsExp = now + 3600;
  }
  const jwk = cachedCerts.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('Unknown signing key.');

  const pubKey = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    pubKey,
    b64urlDecode(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  if (!valid) throw new Error('Invalid token signature.');
  return payload;
}

async function requireAuth(request, env, allowedRoles = []) {
  const authHeader = request.headers.get('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const claims = await verifyFirebaseIdToken(env, token);
  const uid = claims.user_id || claims.sub;
  const role = claims.role || 'customer';

  if (allowedRoles.length && !allowedRoles.includes(role)) {
    throw Object.assign(new Error('Forbidden: insufficient role.'), { status: 403 });
  }

  // Enforce sessionVersion check for all staff roles
  if (['superadmin', 'restaurant', 'rider'].includes(role)) {
    const sess = await fsGet(env, `staff_sessions/${uid}`);
    if (!sess || sess.disabled === true || Number(sess.sessionVersion) !== Number(claims.sessionVersion)) {
      throw Object.assign(new Error('Session revoked or expired. Please login again.'), { status: 401 });
    }
  }
  return { uid, role, claims };
}

// ==================== API ROUTE HANDLERS ====================
async function handleLogin(request, env) {
  const body = await request.json().catch(() => ({}));
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!email || !password) return json({ error: 'Email and password are required.' }, 400);

  const emailKey = await sha256Hex(email);
  const rlPath = `login_rate_limits/${emailKey}`;
  const rl = (await fsGet(env, rlPath)) || { failures: 0, lockedUntilMs: 0 };
  if (rl.lockedUntilMs && Date.now() < rl.lockedUntilMs) {
    const minsLeft = Math.ceil((rl.lockedUntilMs - Date.now()) / 60000);
    return json({ error: `Too many failed attempts. Try again in ${minsLeft} min(s).` }, 429);
  }

  // 1. Check Superadmin from Worker Secrets
  const saEmail = String(env.SUPERADMIN_EMAIL || '').trim().toLowerCase();
  const saHash = String(env.SUPERADMIN_PASSWORD_HASH || '').trim();
  if (saEmail && email === saEmail) {
    const ok = await verifyPassword(password, saHash);
    if (!ok) {
      const failures = Number(rl.failures || 0) + 1;
      await fsSet(env, rlPath, { failures, lockedUntilMs: failures >= MAX_LOGIN_FAILURES ? Date.now() + LOCK_DURATION_MS : 0 });
      return json({ error: 'Invalid credentials.' }, 401);
    }
    await fsSet(env, rlPath, { failures: 0, lockedUntilMs: 0 });
    const uid = 'superadmin_primary';
    const sess = (await fsGet(env, `staff_sessions/${uid}`)) || { sessionVersion: 1, disabled: false, role: 'superadmin' };
    await fsSet(env, `staff_sessions/${uid}`, { sessionVersion: sess.sessionVersion, disabled: false, role: 'superadmin' });
    const customToken = await createFirebaseCustomToken(env, uid, { role: 'superadmin', sessionVersion: sess.sessionVersion });
    return json({ customToken, role: 'superadmin', uid });
  }

  // 2. Check Restaurant / Rider in staff_credentials (server-only collection)
  const cred = await fsGet(env, `staff_credentials/${emailKey}`);
  if (!cred || cred.disabled === true || !(await verifyPassword(password, cred.passwordHash))) {
    const failures = Number(rl.failures || 0) + 1;
    await fsSet(env, rlPath, { failures, lockedUntilMs: failures >= MAX_LOGIN_FAILURES ? Date.now() + LOCK_DURATION_MS : 0 });
    return json({ error: 'Invalid email or password.' }, 401);
  }

  await fsSet(env, rlPath, { failures: 0, lockedUntilMs: 0 });
  const claims = { role: cred.role, sessionVersion: Number(cred.sessionVersion || 1) };
  if (cred.restaurantId) claims.restaurantId = cred.restaurantId;
  if (cred.riderId) claims.riderId = cred.riderId;

  await fsSet(env, `staff_sessions/${cred.uid}`, {
    role: cred.role,
    restaurantId: cred.restaurantId || null,
    riderId: cred.riderId || null,
    sessionVersion: claims.sessionVersion,
    disabled: false
  });

  const customToken = await createFirebaseCustomToken(env, cred.uid, claims);
  return json({ customToken, role: cred.role, uid: cred.uid, restaurantId: cred.restaurantId || null, riderId: cred.riderId || null });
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

  await fsSet(env, `staff_credentials/${emailKey}`, {
    uid, email, role: 'restaurant', restaurantId, passwordHash, sessionVersion: 1, disabled: false, createdAt: new Date().toISOString()
  });
  await fsSet(env, `staff_sessions/${uid}`, { role: 'restaurant', restaurantId, sessionVersion: 1, disabled: false });

  const restDoc = {
    restaurantId, ownerUid: uid, name, phone: String(b.phone || '').trim(), imageUrl: String(b.imageUrl || '').trim(),
    description: String(b.description || '').trim(), address,
    lat: Number(b.lat ?? 24.5385), lng: Number(b.lng ?? 81.3070),
    cuisines, openingHours: String(b.openingHours || '10:00 AM - 11:00 PM'),
    isOpen: true, approvalStatus: 'approved', markupEnabled: true,
    deliveryFeePaise: Math.max(0, Math.round(Number(b.deliveryFeeInr ?? 25) * 100)),
    minimumOrderPaise: Math.max(0, Math.round(Number(b.minimumOrderInr ?? 99) * 100)),
    defaultPrepMins: Math.max(5, Math.round(Number(b.defaultPrepMins ?? 20))),
    ratingAvg: 4.5, ratingCount: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  };
  await fsSet(env, `restaurants/${restaurantId}`, restDoc);
  return json({ ok: true, restaurantId, restaurant: restDoc }, 201);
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

  await fsSet(env, `staff_credentials/${emailKey}`, updated);
  await fsSet(env, `staff_sessions/${cred.uid}`, {
    role: cred.role, restaurantId: cred.restaurantId || null, riderId: cred.riderId || null,
    sessionVersion: nextVersion, disabled: Boolean(updated.disabled)
  });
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

  await fsSet(env, `staff_credentials/${emailKey}`, {
    uid, email, role: 'rider', riderId, passwordHash, sessionVersion: 1, disabled: false, createdAt: new Date().toISOString()
  });
  await fsSet(env, `staff_sessions/${uid}`, { role: 'rider', riderId, sessionVersion: 1, disabled: false });
  await fsSet(env, `riderProfiles/${uid}`, {
    riderUid: uid, riderId, name, phone, vehicle, email, approvalStatus: 'approved', availability: true, createdAt: new Date().toISOString()
  });
  return json({ ok: true, riderId, uid }, 201);
}

async function handleMenuSave(request, env) {
  const { role, claims } = await requireAuth(request, env, ['restaurant', 'superadmin']);
  const b = await request.json();
  const restaurantId = role === 'restaurant' ? claims.restaurantId : String(b.restaurantId || '');
  if (!restaurantId) return json({ error: 'restaurantId required.' }, 400);

  const rest = await fsGet(env, `restaurants/${restaurantId}`);
  if (!rest) return json({ error: 'Restaurant not found.' }, 404);

  const itemId = b.itemId || `item_${Date.now().toString(36)}`;
  const basePricePaise = Math.max(0, Math.round(Number(b.basePricePaise ?? b.pricePaise ?? 0)));
  // Only superadmin can set noMarkup or mrpPaise
  const existingPublic = b.itemId ? await fsGet(env, `menuItems/${itemId}`) : null;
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

  // Restaurant-only record: ONLY basePricePaise (NO sellingPrice, NO markup, NO margin)
  await fsSet(env, `restaurantMenuItems/${itemId}`, { ...common, basePricePaise });
  // Customer-public record: ONLY sellingPricePaise (NO markup label)
  await fsSet(env, `menuItems/${itemId}`, { ...common, pricePaise: sellingPricePaise, noMarkup, mrpPaise });

  return json({ ok: true, itemId, ...(role === 'superadmin' ? { basePricePaise, sellingPricePaise } : { basePricePaise }) });
}

async function handleOrderCreate(request, env) {
  const { uid, claims } = await requireAuth(request, env, ['customer']);
  const b = await request.json();
  const restaurantId = String(b.restaurantId || '');
  const items = Array.isArray(b.items) ? b.items : [];
  if (!restaurantId || !items.length) return json({ error: 'Restaurant and items are required.' }, 400);

  const rest = await fsGet(env, `restaurants/${restaurantId}`);
  if (!rest || !rest.isOpen || rest.approvalStatus !== 'approved') return json({ error: 'Restaurant is closed or unavailable.' }, 400);

  let custSub = 0, restSub = 0;
  const custItems = [], restItems = [], adminItems = [];

  for (const line of items) {
    const qty = Math.max(1, Math.min(50, Math.round(Number(line.quantity || 1))));
    const pubItem = await fsGet(env, `menuItems/${line.itemId}`);
    const baseItem = await fsGet(env, `restaurantMenuItems/${line.itemId}`);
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

  // Separate role-scoped records
  await fsSet(env, `customerOrders/${orderId}`, {
    orderId, customerUid: uid, restaurantId, restaurantName: rest.name,
    itemSnapshots: custItems, subtotalPaise: custSub, deliveryFeePaise, platformFeePaise, taxPaise, totalPaise: customerTotalPaise,
    deliveryAddressSnapshot: b.deliveryAddress || {}, customerInstructions: String(b.customerInstructions || '').slice(0, 300),
    paymentMethod: 'COD', paymentStatus: 'COD_PENDING', orderStatus: 'PLACED', deliveryOtp, createdAt: nowIso, updatedAt: nowIso
  });

  await fsSet(env, `restaurantOrders/${orderId}`, {
    orderId, restaurantId, restaurantName: rest.name,
    itemSnapshots: restItems, baseSubtotalPaise: restSub,
    customerInstructions: String(b.customerInstructions || '').slice(0, 300),
    orderStatus: 'PLACED', pickupOtp, createdAt: nowIso, updatedAt: nowIso
  });

  await fsSet(env, `adminOrders/${orderId}`, {
    orderId, customerUid: uid, restaurantId, restaurantName: rest.name,
    items: adminItems, baseSubtotalPaise: restSub, sellingSubtotalPaise: custSub, marginPaise,
    totalPaise: customerTotalPaise, orderStatus: 'PLACED', createdAt: nowIso, updatedAt: nowIso
  });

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
  const rOrd = await fsGet(env, `restaurantOrders/${orderId}`);
  if (!rOrd) return json({ error: 'Order not found.' }, 404);
  if (role === 'restaurant' && rOrd.restaurantId !== claims.restaurantId) {
    return json({ error: 'Forbidden: order belongs to another restaurant.' }, 403);
  }
  if (!VALID_TRANSITIONS[rOrd.orderStatus]?.includes(nextStatus)) {
    return json({ error: `Invalid transition ${rOrd.orderStatus} -> ${nextStatus}` }, 400);
  }

  const nowIso = new Date().toISOString();
  await fsSet(env, `restaurantOrders/${orderId}`, { ...rOrd, orderStatus: nextStatus, updatedAt: nowIso });
  const cOrd = await fsGet(env, `customerOrders/${orderId}`);
  if (cOrd) await fsSet(env, `customerOrders/${orderId}`, { ...cOrd, orderStatus: nextStatus, updatedAt: nowIso });
  const aOrd = await fsGet(env, `adminOrders/${orderId}`);
  if (aOrd) await fsSet(env, `adminOrders/${orderId}`, { ...aOrd, orderStatus: nextStatus, updatedAt: nowIso });

  if (nextStatus === 'READY_FOR_PICKUP' && cOrd) {
    await fsSet(env, `riderJobs/${orderId}`, {
      orderId, restaurantId: rOrd.restaurantId, restaurantName: rOrd.restaurantName,
      deliveryAddressSnapshot: cOrd.deliveryAddressSnapshot,
      amountToCollectPaise: cOrd.paymentMethod === 'COD' ? cOrd.totalPaise : 0,
      paymentMethod: cOrd.paymentMethod, orderStatus: 'READY_FOR_PICKUP',
      assignedRiderUid: null, createdAt: nowIso, updatedAt: nowIso
    });
  }
  return json({ ok: true, orderId, orderStatus: nextStatus });
}

async function handleRiderClaim(request, env) {
  const { uid } = await requireAuth(request, env, ['rider']);
  const { orderId } = await request.json();
  const token = await getGoogleAccessToken(env);
  const sa = getServiceAccount(env);
  const base = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;

  // Atomic Firestore REST Transaction
  const beginRes = await fetch(`${base}:beginTransaction`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ options: { readWrite: {} } })
  });
  const { transaction } = await beginRes.json();

  const docRes = await fetch(`${base}/riderJobs/${orderId}?transaction=${encodeURIComponent(transaction)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!docRes.ok) return json({ error: 'Job not found.' }, 404);
  const jobDoc = await docRes.json();
  const job = docToObj(jobDoc);

  if (job.assignedRiderUid || job.orderStatus !== 'READY_FOR_PICKUP') {
    return json({ error: 'Job already claimed by another rider.' }, 409);
  }

  const nowIso = new Date().toISOString();
  const updatedJob = { ...job, assignedRiderUid: uid, orderStatus: 'RIDER_ASSIGNED', updatedAt: nowIso };
  const fields = {};
  for (const [k, v] of Object.entries(updatedJob)) fields[k] = toFsValue(v);

  const commitRes = await fetch(`${base}:commit`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      transaction,
      writes: [{
        update: { name: jobDoc.name, fields },
        currentDocument: { updateTime: jobDoc.updateTime }
      }]
    })
  });
  if (!commitRes.ok) return json({ error: 'Atomic lock conflict: another rider claimed this job.' }, 409);

  // Sync status to customer/restaurant/admin orders
  for (const col of ['customerOrders', 'restaurantOrders', 'adminOrders']) {
    const o = await fsGet(env, `${col}/${orderId}`);
    if (o) await fsSet(env, `${col}/${orderId}`, { ...o, orderStatus: 'RIDER_ASSIGNED', updatedAt: nowIso });
  }
  return json({ ok: true, orderId, assignedRiderUid: uid });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        if (request.method === 'POST' && url.pathname === '/api/login') return await handleLogin(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/restaurants') return await handleAdminCreateRestaurant(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/staff/reset') return await handleAdminResetStaffPassword(request, env);
        if (request.method === 'POST' && url.pathname === '/api/admin/riders') return await handleAdminCreateRider(request, env);
        if (request.method === 'POST' && url.pathname === '/api/menu/save') return await handleMenuSave(request, env);
        if (request.method === 'POST' && url.pathname === '/api/orders/create') return await handleOrderCreate(request, env);
        if (request.method === 'POST' && url.pathname === '/api/orders/status') return await handleOrderStatus(request, env);
        if (request.method === 'POST' && url.pathname === '/api/rider/claim') return await handleRiderClaim(request, env);
        return json({ error: 'Not found' }, 404);
      } catch (err) {
        return json({ error: err.message || 'Server error' }, err.status || 500);
      }
    }
    // Serve static frontend assets
    return env.ASSETS.fetch(request);
  }
};
