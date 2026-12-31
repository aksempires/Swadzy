/**
 * SWADZY V4.0.3 — QUANTITY, HALF/FULL VARIANT PRICING, 10% MARKUP PRICE-POINT & DISH SEARCH TEST SUITE
 * Zero external dependencies — run with Node.js >= 18:
 *   node tests/v4.3.test.mjs
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import worker, {
  computeSellingPriceDetails,
  computeSellingPricePaise,
  resolveVariantBasePricePaise,
  resolvePublicVariantPricePaise,
  calculateOrderPricing,
  hashPassword,
  __resetWorkerCachesForTests
} from '../src/worker.js';
import {
  resolveVariantFinalPricePaise,
  computeCustomerUnitPricePaise,
  getDishPriceRangePaise
} from '../public/js/pricing-utils.js';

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

console.log('=== SWADZY V4.0.3 FEATURE & PRICING TEST SUITE ===');

// ==================== TASK 3: 10% MARKUP NEAREST PRICE-POINT TESTS ====================
await test('Task 3.1: Charm-9 Markup tiers (₹9, ₹19, ₹29, ₹39, ₹49) & Nearest ₹10 Price Point invariant (actualMarkup = final - base)', () => {
  // CHARM_9_MARKUP: 10% markup tiers ₹10, ₹20, ₹30, ₹40, ₹50 -> exact markup ₹9, ₹19, ₹29, ₹39, ₹49
  const charmCases = [
    [100, 1000, 900],     // Base ₹1   -> tier ₹10 -> markup ₹9  -> final ₹10
    [10000, 10900, 900],  // Base ₹100 -> 10%=₹10   -> markup ₹9  -> final ₹109
    [20000, 21900, 1900], // Base ₹200 -> 10%=₹20   -> markup ₹19 -> final ₹219
    [30000, 32900, 2900], // Base ₹300 -> 10%=₹30   -> markup ₹29 -> final ₹329
    [40000, 43900, 3900], // Base ₹400 -> 10%=₹40   -> markup ₹39 -> final ₹439
    [50000, 54900, 4900], // Base ₹500 -> 10%=₹50   -> markup ₹49 -> final ₹549
    [16000, 17900, 1900]  // Base ₹160 -> 10%=₹16   -> tier ₹20 -> markup ₹19 -> final ₹179
  ];
  for (const [base, expectedFinal, expectedMarkup] of charmCases) {
    const d = computeSellingPriceDetails(base, { markupEnabled: true, markupBps: 1000, roundingMode: 'CHARM_9_MARKUP' });
    assert.equal(d.basePricePaise, base);
    assert.equal(d.sellingPricePaise, expectedFinal);
    assert.equal(d.actualMarkupPaise, expectedMarkup);
    assert.equal(d.sellingPricePaise - d.basePricePaise, d.actualMarkupPaise, 'Exact invariant final - base === markup');
  }

  // NEAREST_PRICE_POINT (₹10 step): Base ₹1 -> Final ₹10 (₹9 markup)
  const n1 = computeSellingPriceDetails(100, { markupEnabled: true, markupBps: 1000, roundingMode: 'NEAREST_PRICE_POINT' });
  assert.equal(n1.sellingPricePaise, 1000);
  assert.equal(n1.actualMarkupPaise, 900);
});

await test('Task 3.2: Values below, on, and above ₹10 price points + equidistant half-up tie-break + never below base', () => {
  // Exact on price point: ₹100 -> 10% target ₹110 -> ₹110 (markup ₹10)
  const r100 = computeSellingPriceDetails(10000, { markupEnabled: true });
  assert.equal(r100.sellingPricePaise, 11000);
  assert.equal(r100.actualMarkupPaise, 1000);

  // Equidistant boundary: ₹50 -> 10% target ₹55 (halfway between ₹50 and ₹60) -> deterministic half-up = ₹60 (markup ₹10)
  const r50 = computeSellingPriceDetails(5000, { markupEnabled: true });
  assert.equal(r50.sellingPricePaise, 6000);
  assert.equal(r50.actualMarkupPaise, 1000);

  // Above midpoint: ₹160 -> 10% target ₹176 -> nearest ₹10 = ₹180 (markup ₹20)
  const r160 = computeSellingPriceDetails(16000, { markupEnabled: true });
  assert.equal(r160.sellingPricePaise, 18000);
  assert.equal(r160.actualMarkupPaise, 2000);

  // Below midpoint: ₹120 -> 10% target ₹132 -> nearest ₹10 = ₹130 (markup ₹10)
  const r120 = computeSellingPriceDetails(12000, { markupEnabled: true });
  assert.equal(r120.sellingPricePaise, 13000);
  assert.equal(r120.actualMarkupPaise, 1000);

  // Never sell below base: ₹13 -> target ₹14.30 -> ₹10 < ₹13, so ceil to ₹20 (markup ₹7)
  const r13 = computeSellingPriceDetails(1300, { markupEnabled: true });
  assert.equal(r13.sellingPricePaise, 2000);
  assert.equal(r13.actualMarkupPaise, 700);

  // Decimal base value (₹1.50 = 150 paise -> min ₹10 = 1000 paise, markup ₹8.50 = 850 paise; zero float drift)
  const r150 = computeSellingPriceDetails(150, { markupEnabled: true });
  assert.equal(r150.sellingPricePaise, 1000);
  assert.equal(r150.actualMarkupPaise, 850);

  // Exact mode option & disabled markup & MRP cap
  assert.equal(computeSellingPricePaise(16000, { markupEnabled: true, roundingMode: 'EXACT' }), 17600);
  assert.equal(computeSellingPricePaise(16000, { markupEnabled: false }), 16000);
  assert.equal(computeSellingPricePaise(16000, { markupEnabled: true, noMarkup: true }), 16000);
  assert.equal(computeSellingPricePaise(16000, { markupEnabled: true, mrpPaise: 17000 }), 17000);
});

// ==================== TASK 2: HALF / FULL FINAL VARIANT PRICING TESTS ====================
await test('Task 2.1: Shahi Paneer Half = ₹100, Full = ₹176 (NEVER ₹276 or ₹336), 2 Half = ₹200, 2 Full = ₹352', () => {
  const shahiPaneer = {
    itemId: 'item_shahi',
    restaurantId: 'rest_kv',
    title: 'Shahi Paneer',
    veg: true,
    availability: true,
    stock: 20,
    pricePaise: 17600,
    variants: [
      { name: 'Half', pricePaise: 10000, basePricePaise: 10000, priceMode: 'ABSOLUTE' },
      { name: 'Full', pricePaise: 17600, basePricePaise: 17600, priceMode: 'ABSOLUTE' }
    ],
    addOns: [{ name: 'Butter Naan', pricePaise: 4000 }]
  };

  // Frontend helper checks
  assert.equal(resolveVariantFinalPricePaise(shahiPaneer, shahiPaneer.variants[0]), 10000, 'Half must be ₹100');
  assert.equal(resolveVariantFinalPricePaise(shahiPaneer, shahiPaneer.variants[1]), 17600, 'Full must be ₹176');
  assert.equal(computeCustomerUnitPricePaise(shahiPaneer, 'Half', []), 10000);
  assert.equal(computeCustomerUnitPricePaise(shahiPaneer, 'Full', []), 17600);
  assert.equal(computeCustomerUnitPricePaise(shahiPaneer, 'Half', ['Butter Naan']), 14000, 'Add-on genuinely adds on top of Half ₹100');
  assert.deepEqual(getDishPriceRangePaise(shahiPaneer), { minPaise: 10000, maxPaise: 17600, hasRange: true });

  // Server calculateOrderPricing checks (markupEnabled: false so final prices stay exact ₹100 & ₹176)
  const rest = { restaurantId: 'rest_kv', isOpen: true, approvalStatus: 'approved', markupEnabled: false, deliveryFeePaise: 2500, minimumOrderPaise: 9900 };
  const itemMap = new Map([['item_shahi', { pubItem: shahiPaneer, baseItem: { ...shahiPaneer, basePricePaise: 17600 } }]]);

  // 1 Half = ₹100 (NOT ₹276)
  const oneHalf = calculateOrderPricing({ rest, lines: [{ itemId: 'item_shahi', variantName: 'Half', quantity: 1 }], itemMap, platformSettings: { taxBps: 0, platformFeePaise: 500 } });
  assert.equal(oneHalf.subtotalPaise, 10000);
  assert.notEqual(oneHalf.subtotalPaise, 27600);

  // 1 Full = ₹176 (NOT ₹336)
  const oneFull = calculateOrderPricing({ rest, lines: [{ itemId: 'item_shahi', variantName: 'Full', quantity: 1 }], itemMap, platformSettings: { taxBps: 0, platformFeePaise: 500 } });
  assert.equal(oneFull.subtotalPaise, 17600);
  assert.notEqual(oneFull.subtotalPaise, 33600);

  // 2 Half = ₹200
  const twoHalf = calculateOrderPricing({ rest, lines: [{ itemId: 'item_shahi', variantName: 'Half', quantity: 2 }], itemMap, platformSettings: { taxBps: 0, platformFeePaise: 500 } });
  assert.equal(twoHalf.subtotalPaise, 20000);

  // 2 Full = ₹352
  const twoFull = calculateOrderPricing({ rest, lines: [{ itemId: 'item_shahi', variantName: 'Full', quantity: 2 }], itemMap, platformSettings: { taxBps: 0, platformFeePaise: 500 } });
  assert.equal(twoFull.subtotalPaise, 35200);

  // Half + Full together remain 2 separate lines totaling ₹276
  const both = calculateOrderPricing({
    rest,
    lines: [
      { itemId: 'item_shahi', variantName: 'Half', quantity: 1 },
      { itemId: 'item_shahi', variantName: 'Full', quantity: 1 }
    ],
    itemMap,
    platformSettings: { taxBps: 0, platformFeePaise: 500 }
  });
  assert.equal(both.custItems.length, 2);
  assert.equal(both.subtotalPaise, 27600);
});

await test('Task 2.2: Backward compatibility with legacy Firestore records storing Half: 10000 / Full: 16000 in priceDeltaPaise', () => {
  const legacyItem = {
    itemId: 'item_legacy',
    pricePaise: 17600,
    variants: [
      { name: 'Half', priceDeltaPaise: 10000 },
      { name: 'Full', priceDeltaPaise: 16000 }
    ]
  };
  assert.equal(resolveVariantFinalPricePaise(legacyItem, legacyItem.variants[0]), 10000, 'Legacy Half must resolve to ₹100, NOT ₹276');
  assert.equal(resolveVariantFinalPricePaise(legacyItem, legacyItem.variants[1]), 16000, 'Legacy Full must resolve to ₹160, NOT ₹336');
  assert.equal(resolveVariantBasePricePaise(16000, legacyItem.variants[0]), 10000);
  assert.equal(resolvePublicVariantPricePaise(legacyItem, legacyItem.variants[0]), 10000);
});

// ==================== TASK 1: QUANTITY STEPPER & SEPARATE VARIANT CART LINES ====================
await test('Task 1: Quantity stepper logic (Add -> 1 -> + -> 2 -> - -> 1 -> - -> removed; Half & Full stay separate)', () => {
  const cart = [];
  const addLine = (itemId, variantName, unitPricePaise) => {
    const key = `${itemId}|${variantName || ''}|`;
    const ex = cart.find((c) => c.key === key);
    if (ex) ex.quantity++;
    else cart.push({ key, itemId, variantName, unitPricePaise, quantity: 1 });
    return key;
  };
  const changeQty = (key, delta) => {
    const idx = cart.findIndex((c) => c.key === key);
    if (idx === -1) return;
    cart[idx].quantity += delta;
    if (cart[idx].quantity <= 0) cart.splice(idx, 1);
  };
  const subtotal = () => cart.reduce((s, c) => s + c.unitPricePaise * c.quantity, 0);

  const halfKey = addLine('item_shahi', 'Half', 10000);
  assert.equal(cart.find((c) => c.key === halfKey).quantity, 1);
  assert.equal(subtotal(), 10000);

  changeQty(halfKey, 1);
  assert.equal(cart.find((c) => c.key === halfKey).quantity, 2);
  assert.equal(subtotal(), 20000);

  const fullKey = addLine('item_shahi', 'Full', 17600);
  assert.equal(cart.length, 2, 'Half and Full must stay separate cart lines');
  assert.equal(subtotal(), 37600);

  changeQty(halfKey, -1);
  assert.equal(cart.find((c) => c.key === halfKey).quantity, 1);
  changeQty(halfKey, -1);
  assert.equal(cart.find((c) => c.key === halfKey), undefined, 'Quantity 0 removes item from cart');
  assert.equal(cart.length, 1);
  assert.equal(subtotal(), 17600);
});

// ==================== TASK 3 & 5: WORKER INTEGRATION (MARKUP SYNC & NO DOUBLE MARKUP) ====================
await test('Task 3 & 5 Integration: Menu save stores base & rounded selling price once; Admin markup change reprices menuItems without overwriting base', async () => {
  const b64url = (bytes) => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify']
  );
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const pemBody = Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n');
  const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----`;
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  pubJwk.kid = 'v43-kid'; pubJwk.use = 'sig'; pubJwk.alg = 'RS256';

  const PROJECT_ID = 'swadzy-v43-test';
  const prefix = `projects/${PROJECT_ID}/databases/(default)/documents/`;
  const store = new Map();
  let seq = 1;
  const toFsValue = (v) => {
    if (v === null || v === undefined) return { nullValue: null };
    if (typeof v === 'boolean') return { booleanValue: v };
    if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    if (typeof v === 'string') return { stringValue: v };
    if (Array.isArray(v)) return { arrayValue: { values: v.map(toFsValue) } };
    if (typeof v === 'object') {
      const fields = {};
      for (const [k, val] of Object.entries(v)) if (val !== undefined) fields[k] = toFsValue(val);
      return { mapValue: { fields } };
    }
    return { stringValue: String(v) };
  };
  const decode = (v) => {
    if (!v || 'nullValue' in v) return null;
    if ('booleanValue' in v) return v.booleanValue;
    if ('integerValue' in v) return Number(v.integerValue);
    if ('doubleValue' in v) return Number(v.doubleValue);
    if ('stringValue' in v) return v.stringValue;
    if ('arrayValue' in v) return (v.arrayValue.values || []).map(decode);
    if ('mapValue' in v) { const o = {}; for (const [k, val] of Object.entries(v.mapValue.fields || {})) o[k] = decode(val); return o; }
    return null;
  };
  const setRaw = (path, obj) => {
    const fields = {};
    for (const [k, v] of Object.entries(obj)) if (v !== undefined) fields[k] = toFsValue(v);
    store.set(path, { name: prefix + path, fields, updateTime: `2026-12-31T10:00:${String(seq++).padStart(2, '0')}Z` });
  };
  const getPlain = (path) => {
    const d = store.get(path);
    if (!d) return null;
    const o = {};
    for (const [k, v] of Object.entries(d.fields || {})) o[k] = decode(v);
    return o;
  };

  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = (init.method || 'GET').toUpperCase();
    if (u.hostname === 'oauth2.googleapis.com') return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    if (u.hostname === 'www.googleapis.com') return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 });
    const basePath = `/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
    const rel = u.pathname.slice(basePath.length);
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
            store.set(p, { name: w.update.name, fields: merged, updateTime: `2026-12-31T10:00:${String(seq++).padStart(2, '0')}Z` });
          } else {
            store.set(p, { name: w.update.name, fields: { ...(w.update.fields || {}) }, updateTime: `2026-12-31T10:00:${String(seq++).padStart(2, '0')}Z` });
          }
        }
      }
      return new Response(JSON.stringify({ writeResults: [] }), { status: 200 });
    }
    const dp = rel.replace(/^\//, '');
    const segs = dp.split('/').filter(Boolean);
    if (method === 'GET' && segs.length === 1) {
      const docs = [];
      for (const [k, v] of store.entries()) if (k.startsWith(`${segs[0]}/`)) docs.push(v);
      return new Response(JSON.stringify({ documents: docs }), { status: 200 });
    }
    if (method === 'GET' && segs.length === 2) {
      const d = store.get(dp);
      return d ? new Response(JSON.stringify(d), { status: 200 }) : new Response('{}', { status: 404 });
    }
    throw new Error(`Unexpected fetch ${method} ${url}`);
  };
  __resetWorkerCachesForTests();

  const env = {
    FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: PROJECT_ID, client_email: 'sa@test.iam.gserviceaccount.com', private_key: privateKeyPem }),
    SUPERADMIN_EMAIL: 'admin@v43.test',
    SUPERADMIN_PASSWORD_HASH: await hashPassword('AdminPass#43'),
    ASSETS: { fetch: async () => new Response('OK', { status: 200 }) }
  };
  const mkTok = async (uid, claims) => {
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT', kid: 'v43-kid' };
    const payload = { aud: PROJECT_ID, iss: `https://securetoken.google.com/${PROJECT_ID}`, sub: uid, user_id: uid, iat: now - 5, exp: now + 3600, ...claims };
    const data = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(data));
    return `${data}.${b64url(new Uint8Array(sig))}`;
  };
  const callApi = async (path, body, token) => {
    const res = await worker.fetch(new Request(`https://swadzy.v43${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body)
    }), env);
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };

  setRaw('staff_sessions/superadmin_primary', { role: 'superadmin', sessionVersion: 1, disabled: false });
  setRaw('staff_sessions/staff_r1', { role: 'restaurant', restaurantId: 'rest_1', sessionVersion: 1, disabled: false });
  setRaw('restaurants/rest_1', { restaurantId: 'rest_1', name: 'Kitchen Vibes', isOpen: true, approvalStatus: 'approved', markupEnabled: true, markupBps: 1000, deliveryFeePaise: 2500, minimumOrderPaise: 9900 });
  setRaw('platformSettings/public', { brandName: 'Swadzy', taxBps: 0, platformFeePaise: 500, markupRoundingMode: 'NEAREST_PRICE_POINT', markupPriceStepPaise: 1000 });

  const admTok = await mkTok('superadmin_primary', { role: 'superadmin', sessionVersion: 1 });
  const restTok = await mkTok('staff_r1', { role: 'restaurant', restaurantId: 'rest_1', sessionVersion: 1 });

  // Restaurant saves Shahi Paneer: base 16000, Half base 10000, Full base 16000
  const saved = await callApi('/api/menu/save', {
    title: 'Shahi Paneer',
    category: 'Main Course',
    basePricePaise: 16000,
    veg: true,
    variants: [
      { name: 'Half', basePricePaise: 10000, priceMode: 'ABSOLUTE' },
      { name: 'Full', basePricePaise: 16000, priceMode: 'ABSOLUTE' }
    ]
  }, restTok);
  assert.equal(saved.status, 200);
  const itemId = saved.data.itemId;

  // With NEAREST_PRICE_POINT (₹10 step): Half base ₹100 -> ₹110; Full base ₹160 -> target ₹176 -> ₹180
  let pub = getPlain(`menuItems/${itemId}`);
  let priv = getPlain(`restaurantMenuItems/${itemId}`);
  assert.equal(priv.basePricePaise, 16000, 'Original base price untouched');
  assert.equal(pub.pricePaise, 18000);
  assert.equal(pub.actualMarkupPaise, 2000);
  assert.equal(pub.variants[0].pricePaise, 11000);
  assert.equal(pub.variants[1].pricePaise, 18000);

  // Admin toggles restaurant markup OFF -> menuItems immediately reprices to exact base (₹100 / ₹160), base still intact!
  const offRes = await callApi('/api/admin/restaurant/update', { restaurantId: 'rest_1', markupEnabled: false }, admTok);
  assert.equal(offRes.status, 200);
  assert.equal(offRes.data.repricedItems, 1);
  pub = getPlain(`menuItems/${itemId}`);
  assert.equal(pub.pricePaise, 16000);
  assert.equal(pub.actualMarkupPaise, 0);
  assert.equal(pub.variants[0].pricePaise, 10000);
  assert.equal(pub.variants[1].pricePaise, 16000);

  // Admin turns markup back ON and switches global rounding to EXACT -> Full becomes ₹176 (160 * 1.10), Half becomes ₹110!
  await callApi('/api/admin/restaurant/update', { restaurantId: 'rest_1', markupEnabled: true }, admTok);
  const exactRes = await callApi('/api/admin/settings', { markupRoundingMode: 'EXACT' }, admTok);
  assert.equal(exactRes.status, 200);
  pub = getPlain(`menuItems/${itemId}`);
  assert.equal(pub.pricePaise, 17600);
  assert.equal(pub.variants[0].pricePaise, 11000);
  assert.equal(pub.variants[1].pricePaise, 17600);
});

console.log(`\n=== V4.0.3 SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
