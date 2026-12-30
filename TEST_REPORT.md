# Swadzy V3.5.2 (Stage 1 Bug-Fixed) — Test & Verification Report

**Date:** 2026-12-30  
**Sandbox Environment:** Python 3.10.16, UnZip 6.00, `lxml`, `tinycss2`  
**Unavailable in Sandbox (Honestly Disclosed):** `node`, `npm`, `firebase` CLI/Emulator, `wrangler` CLI, headless browser (Playwright/Puppeteer)

---

## Summary Counts

| Category | Status | Count |
| :--- | :--- | ---: |
| Static, Lexical, Import/Export, Route, HTML, CSS, JSON, Rules & Secret Checks (Pre-ZIP + Fresh Extract) | **PASS** | 70 (re-verified on fresh extract) |
| Static/Structural Failures | **FAIL** | 0 |
| Node.js Automated Tests (`tests/stage1.test.mjs`, `node --check`) | **BLOCKED** | 16 tests written, 0 executed in sandbox (no `node` binary) |
| Firebase Emulator Rules & Auth Tests | **BLOCKED** | 0 executed in sandbox (no `firebase` CLI / Java / Node) |
| Wrangler Local Worker Tests (`wrangler dev`) | **BLOCKED** | 0 executed in sandbox (no `wrangler` CLI) |
| Browser Automation / Mobile Layout & Console Tests | **BLOCKED** | 0 executed in sandbox (no Playwright/Chromium) |

---

## 1. Tests Actually Executed in Sandbox — PASS

All **70** static, structural, lexical, and integrity verification checks passed on both the working tree and the fresh-extracted ZIP copy:
- **JSON Validation (3/3 PASS):** `firestore.indexes.json`, `public/manifest.webmanifest`, `package.json`.
- **HTML Parsing & Local Asset Resolution (6/6 PASS):** `public/index.html`, `public/admin.html`, `public/restaurant.html`, `public/kitchen.html`, `public/rider.html`, `public/offline.html` — all local CSS/JS/logo paths resolve.
- **CSS Parsing via `tinycss2` (3/3 PASS):** `public/css/tokens.css`, `public/css/base.css`, `public/css/portals.css` — 0 parse errors.
- **JS/MJS Lexical Delimiter, String, Regex & Template-Literal Balance (19/19 PASS):** Every `.js` and `.mjs` file (`src/worker.js`, `public/sw.js`, all 15 files in `public/js/`, `scripts/hash-password.mjs`, `tests/stage1.test.mjs`, `tests/v35.test.mjs`).
- **ES Module Import/Export Resolution (ALL PASS):** Every relative `import ... from './...'` resolves to an existing file and verified exported symbol.
- **Frontend-to-Worker API Route Alignment (PASS):** Every `/api/*` endpoint called across `public/js/` matches a registered POST/GET handler in `src/worker.js`.
- **Firestore Security Rules Coverage & Brace Balance (PASS):** All 19 collections explicitly matched with balanced braces.
- **Private Secret Scan (PASS):** Zero PEM private key headers, service account JSONs, or real PBKDF2 password hashes found in the package; valid public Firebase Web client config preserved in `public/js/firebase-config.js`.
- **Archive Integrity (`unzip -t Swadzy_V3.5.2_BugFixed.zip`):** Executed and verified on final ZIP (zero errors).
- **Fresh-Directory Re-Extraction Re-Check:** Extracted final ZIP to a brand-new directory and re-ran all 70 verification checks — 0 failures.

---

## 2. Tests Blocked / Not Run in Sandbox & Exact Local Commands

The following tests could **NOT** be executed here because `node`, `npm`, `firebase`, `wrangler`, and browser runtimes are not installed in this sandbox environment. They are **NOT** claimed as passed:

1. **Node Syntax Check (`BLOCKED` in sandbox):**
   ```bash
   npm run test:syntax
   ```
2. **Stage 1 Unit + Worker HTTP Integration Suite — 16 Tests (`BLOCKED` in sandbox):**
   ```bash
   npm test
   # or directly:
   node tests/stage1.test.mjs
   ```
   Tests implemented in `tests/stage1.test.mjs`:
   - Unit 1: `computeSellingPricePaise` (10% markup, idempotent re-save, `noMarkup`, MRP cap)
   - Unit 2: `normalizeCouponDoc` (unified + legacy Admin coupon schemas)
   - Unit 3: `calculateOrderPricing` (integer paise math with variants, add-ons, discounts, coupons, platformSettings)
   - Unit 4: `assertValidDocId` (path traversal rejection)
   - Unit 5: `generateSecureOtp`, `generateSecureId` uniqueness, PBKDF2 hash/verify + iteration bounds
   - Unit 6: `isValidRestaurantTransition`
   - Integration 1: `/api/health` & security headers
   - Integration 2: JWT validation (missing, malformed, `alg: none`, expired, revoked `sessionVersion`, role 403)
   - Integration 3: Login rate limiting (5-failure email lockout, lockout expiry reset)
   - Integration 4 (CRIT-01): Cross-restaurant menu save & delete blocked with `403`
   - Integration 5 (HIGH-03): Path traversal & malformed JSON rejected with `400`
   - Integration 6 (CRIT-04): Unverified `RAZORPAY` rejected with `400`; `COD` allowed
   - Integration 7 (CRIT-03 & CRIT-05): Server pricing, coupons, forged client price ignored, idempotency deduplication
   - Integration 8 (Lifecycle + HIGH-01 + CRIT-02): Full order lifecycle, atomic rider claim 409 race, strict OTP pickup & delivery, post-pickup reject blocked, terminal cancel blocked, verified review
   - Integration 9 (CRIT-02): Missing OTP fails closed (`409`), 5 wrong OTPs lock out (`429`)
   - Integration 10 (HIGH-04): Admin settings, coupon toggle, support update, menu delete & audit logs
3. **Firebase Auth/Firestore Rules Emulator (`BLOCKED` in sandbox):**
   ```bash
   firebase emulators:start --only auth,firestore
   ```
4. **Cloudflare Wrangler Dev (`BLOCKED` in sandbox):**
   ```bash
   npx wrangler dev --port 8787
   ```
5. **Browser / Mobile Responsive & Console Verification (`BLOCKED` in sandbox):**
   Use `USER_TEST_CHECKLIST.md` in Chrome/Android DevTools.

---

## Release Gate Status

**CONDITIONAL — READY FOR LOCAL TEST EXECUTION & USER TESTING**  
- Zero known unresolved Critical or High defects remain in the audited source code.
- Because `node`, `firebase`, `wrangler`, and browser automation are unavailable in this sandbox, you MUST run `npm run test:syntax`, `npm test`, and `USER_TEST_CHECKLIST.md` on your environment before issuing `"STAGE 1 APPROVED — START STAGE 2"`.
