import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CUSTOMER_TRACKING_STAGES,
  mapOrderStatusToCustomerStage,
  canCustomerCancelOrder,
  getCancelDisabledReason
} from '../public/js/state-machine.js';
import {
  isValidCoords,
  computeDistanceAndEta,
  normalizePhoneForTel,
  buildExternalNavUrl,
  isLocationStale
} from '../public/js/geo-utils.js';
import { normalizeOrderPhone, isValidGpsCoord } from '../src/worker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

await test('A1. Four independent PWA manifests have exact names, IDs, start_urls and scopes', async () => {
  const expected = [
    { file: 'public/manifest.webmanifest', id: '/customer-app', name: 'Swadzy', short_name: 'Swadzy', start_url: '/', scope: '/' },
    { file: 'public/manifest-restaurant.webmanifest', id: '/restaurant-app', name: 'Swadzy Restaurant Partner', short_name: 'Swadzy Restaurant', start_url: '/Restaurant', scope: '/Restaurant' },
    { file: 'public/manifest-kitchen.webmanifest', id: '/kitchen-app', name: 'Swadzy Dining Partner', short_name: 'Swadzy Dining', start_url: '/Kitchen', scope: '/Kitchen' },
    { file: 'public/manifest-rider.webmanifest', id: '/rider-app', name: 'Swadzy Delivery Partner', short_name: 'Swadzy Delivery', start_url: '/Rider', scope: '/Rider' }
  ];
  const ids = new Set();
  for (const exp of expected) {
    const raw = fs.readFileSync(path.join(rootDir, exp.file), 'utf8');
    const json = JSON.parse(raw);
    assert.equal(json.id, exp.id);
    assert.equal(json.name, exp.name);
    assert.equal(json.short_name, exp.short_name);
    assert.equal(json.start_url, exp.start_url);
    assert.equal(json.scope, exp.scope);
    assert.ok(Array.isArray(json.icons) && json.icons.length >= 2);
    assert.ok(!ids.has(json.id), 'Duplicate manifest id');
    ids.add(json.id);
  }
});

await test('A2. Four isolated service workers use unique non-conflicting cache names', async () => {
  const swFiles = ['public/sw.js', 'public/Restaurant/sw.js', 'public/Kitchen/sw.js', 'public/Rider/sw.js'];
  const caches = new Set();
  for (const f of swFiles) {
    const src = fs.readFileSync(path.join(rootDir, f), 'utf8');
    const m = src.match(/CACHE_NAME\s*=\s*'([^']+)'/);
    assert.ok(m && m[1], `Missing CACHE_NAME in ${f}`);
    assert.ok(!caches.has(m[1]), `Duplicate CACHE_NAME ${m[1]}`);
    caches.add(m[1]);
  }
  const rootSw = fs.readFileSync(path.join(rootDir, 'public/sw.js'), 'utf8');
  assert.ok(rootSw.includes('PARTNER_PATH_RE'), 'Root SW must bypass partner routes');
});

await test('A3. Zero misspelled brand names (Swazy / Dinning) across public HTML and manifests', async () => {
  const files = [
    'public/index.html', 'public/restaurant.html', 'public/kitchen.html', 'public/rider.html', 'public/admin.html',
    'public/manifest.webmanifest', 'public/manifest-restaurant.webmanifest', 'public/manifest-kitchen.webmanifest', 'public/manifest-rider.webmanifest'
  ];
  for (const f of files) {
    const txt = fs.readFileSync(path.join(rootDir, f), 'utf8');
    assert.equal(/swazy|dinning/i.test(txt), false, `Misspelling found in ${f}`);
  }
});

await test('B1. Four-stage order progress mapping turns completed stages & lines green truthfully', async () => {
  assert.deepEqual(CUSTOMER_TRACKING_STAGES.map((s) => s.label), ['Order Placed', 'Preparing', 'On the Way', 'Delivered']);

  const placed = mapOrderStatusToCustomerStage('PLACED');
  assert.deepEqual(placed.completedIndices, [0]);
  assert.equal(placed.activeIndex, 0);
  assert.equal(placed.greenSegments, 0);

  const accepted = mapOrderStatusToCustomerStage('ACCEPTED');
  assert.deepEqual(accepted.completedIndices, [0]);
  assert.equal(accepted.activeIndex, 1);
  assert.equal(accepted.greenSegments, 1);

  const preparing = mapOrderStatusToCustomerStage('PREPARING');
  assert.deepEqual(preparing.completedIndices, [0]);
  assert.equal(preparing.activeIndex, 1);
  assert.equal(preparing.greenSegments, 1);

  const onWay = mapOrderStatusToCustomerStage('OUT_FOR_DELIVERY');
  assert.deepEqual(onWay.completedIndices, [0, 1]);
  assert.equal(onWay.activeIndex, 2);
  assert.equal(onWay.greenSegments, 2);

  const delivered = mapOrderStatusToCustomerStage('DELIVERED');
  assert.deepEqual(delivered.completedIndices, [0, 1, 2, 3]);
  assert.equal(delivered.greenSegments, 3);
  assert.equal(delivered.isDelivered, true);

  for (const errSt of ['CANCELLED', 'REJECTED', 'PAYMENT_FAILED']) {
    const m = mapOrderStatusToCustomerStage(errSt);
    assert.equal(m.isTerminalError, true);
    assert.equal(m.isDelivered, false);
    assert.deepEqual(m.completedIndices, []);
  }
});

await test('B2. Customer cancellation rules forbid cancelling after preparation starts or delivery', async () => {
  assert.equal(canCustomerCancelOrder('PLACED'), true);
  assert.equal(canCustomerCancelOrder('ACCEPTED'), true);
  assert.equal(canCustomerCancelOrder('PAYMENT_PENDING'), true);
  assert.equal(canCustomerCancelOrder('PREPARING'), false);
  assert.equal(canCustomerCancelOrder('OUT_FOR_DELIVERY'), false);
  assert.equal(canCustomerCancelOrder('DELIVERED'), false);
  assert.ok(getCancelDisabledReason('PREPARING').length > 5);
});

await test('C1. GPS coordinate validation rejects NaN, out-of-range, and null-island (0,0)', async () => {
  assert.equal(isValidGpsCoord(24.375, 81.305), true);
  assert.equal(isValidCoords({ lat: 24.375, lng: 81.305 }), true);
  assert.equal(isValidGpsCoord(0, 0), false);
  assert.equal(isValidGpsCoord(95, 81), false);
  assert.equal(isValidGpsCoord(24, 200), false);
  assert.equal(isValidGpsCoord('bad', 81), false);
  assert.equal(isLocationStale(Date.now() - 120000), true);
  assert.equal(isLocationStale(Date.now() - 5000), false);
});

await test('D1. Routing fallback never fabricates ETA and labels straight-line distance truthfully', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('Simulated OSRM network failure'); };
  try {
    const res = await computeDistanceAndEta({ lat: 24.375, lng: 81.305 }, { lat: 24.395, lng: 81.315 });
    assert.equal(res.isApproximate, true);
    assert.equal(res.etaMins, null);
    assert.equal(res.etaLabel, 'ETA unavailable');
    assert.ok(res.distanceLabel.startsWith('approx. '), `Expected approx. label, got ${res.distanceLabel}`);
    assert.equal(res.routeCoords, null);
  } finally {
    globalThis.fetch = origFetch;
  }
});

await test('D2. OSRM routing response maps road distance, ETA and GeoJSON polyline accurately', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      routes: [{
        distance: 3450,
        duration: 540,
        geometry: { coordinates: [[81.305, 24.375], [81.310, 24.385], [81.315, 24.395]] }
      }]
    })
  });
  try {
    const res = await computeDistanceAndEta({ lat: 24.371, lng: 81.301 }, { lat: 24.391, lng: 81.311 });
    assert.equal(res.isApproximate, false);
    assert.equal(res.distanceKm, 3.45);
    assert.equal(res.etaMins, 9);
    assert.equal(res.etaLabel, '~9 min');
    assert.equal(res.routeCoords.length, 3);
    assert.deepEqual(res.routeCoords[0], [24.375, 81.305]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

await test('E1. Phone normalization & external OpenStreetMap navigation URL work safely without broken links', async () => {
  const p1 = normalizeOrderPhone('9876543210');
  assert.equal(p1.valid, true);
  assert.equal(p1.telHref, 'tel:+919876543210');

  const p2 = normalizePhoneForTel('+91 98765-43210');
  assert.equal(p2.valid, true);
  assert.equal(p2.telHref, 'tel:+919876543210');

  const bad = normalizeOrderPhone('123');
  assert.equal(bad.valid, false);
  assert.equal(bad.telHref, '');

  const navUrl = buildExternalNavUrl({ lat: 24.39, lng: 81.31 }, { lat: 24.37, lng: 81.30 });
  assert.ok(navUrl.startsWith('https://www.openstreetmap.org/directions?'));
});

await test('E2. Security audit: customerPhone never placed on riderJobs and Firestore rules lock riderLocations to active', async () => {
  const workerSrc = fs.readFileSync(path.join(rootDir, 'src/worker.js'), 'utf8');
  const jobFnMatch = workerSrc.match(/function buildRiderJobDoc[\s\S]*?\n\}/);
  assert.ok(jobFnMatch, 'buildRiderJobDoc not found');
  assert.equal(/customerPhone/.test(jobFnMatch[0]), false, 'customerPhone must NOT be stored on riderJobs');

  assert.ok(workerSrc.includes("url.pathname === '/api/orders/contact'"), 'Missing /api/orders/contact route');
  assert.ok(workerSrc.includes('job.assignedRiderUid !== uid'), 'Missing assigned rider check on contact');

  const rules = fs.readFileSync(path.join(rootDir, 'firestore.rules'), 'utf8');
  assert.ok(rules.includes('resource.data.active == true'), 'riderLocations rule must enforce active == true for customers');
});

console.log(`\nAll ${passed} V4.0.3 update tests passed!`);
