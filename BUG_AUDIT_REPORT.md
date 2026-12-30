# Swadzy V3.5.2 — Stage 1 Bug & Security Audit Report

**Audit Scope:** Full line-by-line review of all 36 files in `Swadzy_V3.5.2_Production_Fixed.zip`.  
**Fixes Applied:** 21 defects resolved directly in source code; 1 finding (Firebase public web config) intentionally preserved per release owner instruction while supplying safe templates (`.env.example`, `public/js/firebase-config.example.js`) and ensuring zero private secrets exist in the archive.

---

## Critical Severity

### CRIT-01 — Cross-Restaurant Menu Item Hijack (IDOR)
- **Affected Path:** `src/worker.js` (`handleMenuSave`)
- **Root Cause:** When a `restaurant`-role user submitted an existing `itemId`, the Worker never verified that the target document in `menuItems/{itemId}` or `restaurantMenuItems/{itemId}` belonged to `claims.restaurantId`, allowing any restaurant to overwrite another restaurant's menu item.
- **Fix Implemented:** Read both `menuItems/{itemId}` and `restaurantMenuItems/{itemId}` before writing; return `403 Forbidden` if an existing item belongs to a different `restaurantId`. Added ownership-checked `/api/menu/delete` and `/api/admin/menu/delete`.
- **Regression Test:** `tests/stage1.test.mjs` — *Integration 4 (CRIT-01)*.

### CRIT-02 — Pickup & Delivery OTP Bypass + Non-Cryptographic OTPs
- **Affected Path:** `src/worker.js` (`handleOrderCreate`, `handleRiderPickup`, `handleRiderDeliver`)
- **Root Cause:** `if (rOrd?.pickupOtp && ...)` and `if (cOrd?.deliveryOtp && ...)` skipped OTP verification whenever the OTP field or document was absent. OTPs were generated with `Math.random()` without expiry, attempt limits, or single-use flags.
- **Fix Implemented:** Added `generateSecureOtp()` using `crypto.getRandomValues` with rejection sampling; stored `pickupOtpExpiresAtMs` / `deliveryOtpExpiresAtMs` (6h TTL), `pickupOtpAttempts` / `deliveryOtpAttempts` (max 5 attempts -> `429`), and `pickupOtpUsed` / `deliveryOtpUsed` single-use flags. Both endpoints now fail closed (`400`/`409`/`429`) when OTP is missing, empty, mismatched, expired, locked, or reused, using constant-time comparison.
- **Regression Test:** `tests/stage1.test.mjs` — *Unit 5, Integration 8, Integration 9 (CRIT-02)*.

### CRIT-03 — Incomplete Server Pricing, Ignored Coupons/Variants/Add-Ons & Coupon Schema Mismatch
- **Affected Paths:** `src/worker.js` (`handleOrderCreate`), `public/js/app-admin.js`, `public/js/api-service.js`, `public/js/app-customer.js`
- **Root Cause:** `handleOrderCreate` ignored `couponCode`, `variantName`, `addOnNames`, item `discountPaise`, `stock`, `minimumOrderPaise`, and `platformSettings/public` (hardcoding `platformFeePaise = 500` and `taxBps = 500`). Meanwhile `app-admin.js` wrote coupons with `{ type, valuePaise, minOrderPaise }` while checkout read `{ discountType, discountValue, minimumOrderPaise, maxDiscountPaise }`.
- **Fix Implemented:** Added `calculateOrderPricing()` and `normalizeCouponDoc()` in `src/worker.js` using pure integer paise arithmetic across variants, add-ons, item discounts, hidden 10% markup, stock checks, `minimumOrderPaise`, unified coupon schema (backward-compatible with legacy keys), and live `platformSettings/public`. Synchronized frontend preview math in `api-service.js` and `app-customer.js`.
- **Regression Test:** `tests/stage1.test.mjs` — *Unit 1, Unit 2, Unit 3, Integration 7*.

### CRIT-04 — Unconfigured Online Payment (Razorpay) Presented as Working Option
- **Affected Paths:** `public/js/app-customer.js`, `src/worker.js` (`handleOrderCreate`)
- **Root Cause:** Checkout allowed selecting `RAZORPAY`, but no Razorpay order creation, signature check, or webhook handler existed; the Worker silently ignored `paymentMethod` and saved `COD`.
- **Fix Implemented:** Disabled the `RAZORPAY` option clearly in checkout UI (`Online Payment (Currently Unavailable)`) with explanatory note, and enforced `paymentMethod === 'COD'` server-side (returning `400` for unverified methods).
- **Regression Test:** `tests/stage1.test.mjs` — *Integration 6 (CRIT-04)*.

### CRIT-05 — Missing Idempotency & Order/Entity ID Collision Risk
- **Affected Paths:** `src/worker.js` (`handleOrderCreate`, `handleAdminCreateRestaurant`, `handleAdminCreateRider`, `handleMenuSave`), `public/js/app-customer.js`
- **Root Cause:** Client sent `idempotencyKey`, but Worker ignored it, and checkout submit button stayed enabled during requests. `Date.now().toString(36)` IDs had zero random entropy and risked collisions on same-millisecond requests.
- **Fix Implemented:** Added atomic `order_idempotency/{sha256(uid:key)}` deduplication with `currentDocument: { exists: false }` precondition; returns existing order on duplicate retries. Added `generateSecureId()` using `crypto.getRandomValues`. Disabled Place Order button during submission and stabilized `checkoutIdempotencyKey` per cart state.
- **Regression Test:** `tests/stage1.test.mjs` — *Unit 5, Integration 7*.

### CRIT-06 — Direct Client Firestore Writes Conflicting with Security Rules
- **Affected Paths:** `public/js/api-service.js`, `firestore.rules`
- **Root Cause:** Legacy V3.4 write methods in `api-service.js` attempted direct Firestore writes to `orders`, `customerOrders`, `menuItems`, `restaurants`, and `riderLocations`, all of which are denied by `firestore.rules` (`allow write: if false`).
- **Fix Implemented:** Routed all live-mode writes in `api-service.js` through authenticated Cloudflare Worker endpoints (`/api/orders/*`, `/api/rider/*`, `/api/menu/*`, `/api/reviews/create`, `/api/admin/*`). Added `riderLocations` live customer listener scoped by `customerUid`.
- **Regression Test:** Static route cross-check + `tests/stage1.test.mjs` — *Integration 8 & 10*.

---

## High Severity

### HIGH-01 — Non-Atomic Rider Claim Sync, Invalid Rider Reject After Pickup, Terminal-State Cancellations
- **Affected Path:** `src/worker.js` (`handleRiderClaim`, `handleRiderReject`, `handleOrderCancel`, `handleOrderStatus`)
- **Root Cause:** `handleRiderClaim` updated `customerOrders`/`restaurantOrders`/`adminOrders` outside the transaction with `.catch(() => {})`. `handleRiderReject` allowed releasing/resetting an order already `OUT_FOR_DELIVERY` or `DELIVERED`. `handleOrderCancel` allowed Super Admin to cancel `DELIVERED`/`CANCELLED`/`REJECTED` orders.
- **Fix Implemented:** Moved all 4 collection updates inside the same Firestore transaction in `handleRiderClaim`, `handleRiderReject`, `handleOrderStatus`, and `handleOrderCancel`. Restricted `handleRiderReject` to `READY_FOR_PICKUP` and `RIDER_ASSIGNED`. Blocked cancellation of terminal states (`DELIVERED`, `CANCELLED`, `REJECTED`) with `409`.
- **Regression Test:** `tests/stage1.test.mjs` — *Integration 8*.

### HIGH-02 — JWT Validation Gaps & Login Rate-Limit Flaws
- **Affected Path:** `src/worker.js` (`verifyFirebaseIdToken`, `handleLogin`)
- **Root Cause:** `verifyFirebaseIdToken` did not enforce `header.alg === 'RS256'`, `header.kid`, `sub`, or `iat`, and threw `500` on malformed token decoding. `handleLogin` lacked IP rate limiting and failed to reset `failures` after lock expiry.
- **Fix Implemented:** Hardened `verifyFirebaseIdToken` with strict `RS256`/claim checks and clean `401` errors; added IP rate limiting (`CF-Connecting-IP`/`X-Forwarded-For`) alongside email lockout and automatic counter reset once lockout expires.
- **Regression Test:** `tests/stage1.test.mjs` — *Integration 2 & 3*.

### HIGH-03 — Document Path Traversal, Unhandled JSON Parse Errors, Missing Security Headers & PBKDF2 Bounds
- **Affected Path:** `src/worker.js` (all API handlers, `verifyPassword`, `json`)
- **Root Cause:** Client-supplied IDs were interpolated into Firestore REST paths without validation. `await request.json()` threw `500` on malformed payloads. `verifyPassword` did not bound iteration counts. Responses lacked security headers and CORS preflight handling.
- **Fix Implemented:** Added `assertValidDocId()`, `readJsonBody()`, PBKDF2 iteration bounds (`10,000–100,000`), `OPTIONS` CORS handling, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, and sanitized 500 error responses.
- **Regression Test:** `tests/stage1.test.mjs` — *Unit 4, Unit 5, Integration 1 & 5*.

### HIGH-04 — Missing Admin Endpoints, Placeholder Admin Tabs, Firestore Pagination & 500-Write Batch Limit
- **Affected Paths:** `src/worker.js` (`fsList`, `fsBatchWrite`, admin handlers), `public/js/app-admin.js`
- **Root Cause:** `/api/admin/menu/delete` was undocumentedly missing; Admin **Global Settings** and **Audit Logs & Support** tabs displayed placeholder text; Coupons tab lacked list/toggle; `fsList` stopped at 200 docs; `fsBatchWrite` lacked chunking for >500 writes.
- **Fix Implemented:** Added pagination loop in `fsList()`, 450-op chunking in `fsBatchWrite()`, `/api/admin/menu/delete`, `/api/admin/coupons/save`, `/api/admin/coupons/toggle`, `/api/admin/settings`, `/api/admin/support/update`, automatic `auditLogs` recording, and fully wired Admin tabs.
- **Regression Test:** `tests/stage1.test.mjs` — *Integration 10*.

### HIGH-05 — Firestore Security Rules Gaps (`auditLogs`, `riderLocations`, `order_idempotency`, `reviews`, `supportTickets`)
- **Affected Path:** `firestore.rules`
- **Root Cause:** `auditLogs` and `riderLocations` had no rule matches (falling through to deny-all), breaking Admin audit logs and live rider tracking. `reviews` allowed direct unvalidated client creates; `supportTickets` had no length/status validation.
- **Fix Implemented:** Added explicit scoped rules for `order_idempotency` (deny all client access), `auditLogs` (read: `isSuperAdmin()`, write: `false`), `riderLocations` (read: customer on own order / assigned rider / superadmin, write: `false`), locked `reviews` writes to Worker `/api/reviews/create`, and added strict field/length validation on `supportTickets` creates.

### HIGH-06 — Configuration & Secret Hygiene Review
- **Affected Paths:** `public/js/firebase-config.js`, `.env.example`, `public/js/firebase-config.example.js`
- **Disposition:** Per explicit project owner instruction, valid public Firebase Web Client config (`swadzy-food-delivery`) is preserved in `public/js/firebase-config.js` so live connectivity continues unbroken. Verified zero private keys, service accounts, or real password hashes exist anywhere in the ZIP. Added safe templates `.env.example` and `public/js/firebase-config.example.js`.

---

## Medium & Low Severity

| ID | File | Issue | Fix Applied |
| :--- | :--- | :--- | :--- |
| **MED-01** | `public/js/app-customer.js` | Search input lost focus after 1 char due to full `root.innerHTML` replacement | Updated only `#home-rest-grid` and `#home-rest-count` on `input` |
| **MED-02** | `public/js/app-customer.js` | Background Firestore snapshots wiped active form inputs | Deferred re-render while focused inside `#customer-root` form fields; flush on `focusout` |
| **MED-03** | `public/js/app-customer.js` | Stale async `renderOrders()` overwrote newly selected tabs | Added monotonic `ordersRenderSeq` guard before DOM commit |
| **MED-04** | `public/js/app-customer.js` | Customize modal button showed static price when selecting variants/add-ons | Bound live `change` listener to recompute unit price on `#cust-add-btn` |
| **MED-05** | `public/js/app-customer.js` | `r.imageUrl` interpolated into inline CSS `url(...)` without scheme/char filtering | Added `safeImageUrl()` allowing only `https?://` and stripping CSS injection chars |
| **MED-06** | `public/js/auth-ui.js` | Double-escaping `displayName` inside `showToast` (`textContent`) | Passed raw `displayName` to `showToast` |
| **MED-07** | `public/js/app-rider.js` | Error fallback changed "Release Job" to "Reject"; CSS `#id` selector fragile; snapshot could wipe OTP typing | Preserved original button text, switched to `document.getElementById()`, required non-empty OTP, guarded render while typing OTP |
| **MED-08** | `public/js/app-restaurant.js` | Stock toggle button could stay stuck disabled if `#add-item-form` had focus | Forced `scheduleRender(true)` after toggle & added Delete item button with confirmation |
| **MED-09** | `public/js/app-customer.js` | Native `prompt()` review flow allowed invalid ratings | Replaced with validated in-app rating modal routed to `/api/reviews/create` |
| **MED-10** | `package.json`, `tests/` | Missing `package.json` and only 1/14 tests implemented in `v35.test.mjs` | Added `package.json` and complete 16-test unit + Worker HTTP integration suite in `tests/stage1.test.mjs` |
