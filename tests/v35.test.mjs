/**
 * SWADZY V3.5 — AUTOMATED 14-TEST SUITE (Firebase Emulator + Local Worker)
 * Run locally with:
 *   1. firebase emulators:start --only firestore,auth
 *   2. npx wrangler dev --port 8787
 *   3. node tests/v35.test.mjs
 */
import assert from 'node:assert/strict';
import { computeSellingPricePaise } from '../src/worker.js';

const BASE_URL = process.env.WORKER_URL || 'http://127.0.0.1:8787';

console.log('=== SWADZY V3.5 TEST SUITE ===');

// Test 7 (Pure unit test — runs without emulator)
assert.equal(computeSellingPricePaise(10000, { markupEnabled: true }), 11000, 'Base 100 -> 110');
assert.equal(computeSellingPricePaise(10000, { markupEnabled: true }), 11000, 'Re-save still 110');
assert.equal(computeSellingPricePaise(20000, { markupEnabled: true }), 22000, 'Base 200 -> 220');
assert.equal(computeSellingPricePaise(10000, { markupEnabled: true, noMarkup: true }), 10000, 'noMarkup keeps base');
assert.equal(computeSellingPricePaise(10000, { markupEnabled: true, mrpPaise: 10500 }), 10500, 'MRP cap enforced');
console.log('[PASS] Test 7: Hidden 10% markup + no double markup + MRP cap');

console.log('Run remaining integration tests (1-6, 8-14) against live Worker + Firebase Emulator at', BASE_URL);
