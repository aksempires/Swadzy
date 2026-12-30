# Changelog — Swadzy V3.5.2 Stage 1 Bug-Fix Release

## Modified Files
- **`src/worker.js`**:
  - Added strict document ID validation (`assertValidDocId`), safe JSON body parsing (`readJsonBody`), CORS preflight (`OPTIONS`), security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`), and `GET /api/health`.
  - Added `generateSecureOtp()` (`crypto.getRandomValues`), `generateSecureId()`, PBKDF2 iteration bounds, and constant-time OTP comparison (`timingSafeEqualStr`).
  - Hardened `verifyFirebaseIdToken()` (`RS256`, `kid`, `sub`, `iat`, `exp`, clean `401` on malformed tokens).
  - Hardened `handleLogin()` with IP + email rate limiting and automatic failure reset after lock expiry.
  - Fixed `handleMenuSave()` to verify restaurant ownership server-side (`403` on cross-restaurant hijack) and preserve variants/add-ons/discounts; added `handleMenuDelete()` for `/api/menu/delete` and `/api/admin/menu/delete`.
  - Rewrote `handleOrderCreate()` with `calculateOrderPricing()` & `normalizeCouponDoc()` (integer paise pricing with variants, add-ons, discounts, stock, min-order, coupons, live `platformSettings/public`), COD-only enforcement, and atomic `order_idempotency` deduplication.
  - Updated `handleOrderStatus()`, `handleOrderCancel()`, `handleRiderClaim()`, and `handleRiderReject()` to execute atomically inside Firestore transactions, blocking post-pickup rejects and terminal-state cancellations.
  - Hardened `handleRiderPickup()` and `handleRiderDeliver()` to fail closed on missing/expired/used/locked OTPs and track failed attempts.
  - Added `fsList()` pagination (`nextPageToken`) and `fsBatchWrite()` 450-operation chunking.
  - Added authenticated endpoints: `/api/rider/location`, `/api/reviews/create`, `/api/admin/coupons/save`, `/api/admin/coupons/toggle`, `/api/admin/settings`, `/api/admin/support/update`, plus automatic `auditLogs` writes.
- **`firestore.rules`**:
  - Added `order_idempotency` (deny all), `auditLogs` (read: Super Admin, write: Worker only), and `riderLocations` (read: order customer / assigned rider / Super Admin, write: Worker only).
  - Locked `reviews` direct writes (now verified server-side via `/api/reviews/create`).
  - Tightened `supportTickets` create validation (status `'open'`, bounded subject/message lengths).
- **`public/js/api-service.js`**:
  - Routed all live-mode mutations through `workerApi(...)` instead of rules-blocked direct Firestore writes.
  - Added `normalizeCoupon()` and `calculateCouponDiscountPaise()` helpers.
  - Added customer-scoped `riderLocations` real-time listener.
- **`public/js/app-customer.js`**:
  - Disabled unverified `RAZORPAY` checkout option with clear COD-only messaging.
  - Stabilized checkout `idempotencyKey` per cart state and disabled submit button while in flight.
  - Fixed search input focus loss, background snapshot form-wiping, stale async `renderOrders` race, customize modal dynamic price, CSS `imageUrl` sanitization, min-order validation, and replaced `prompt()` reviews with an in-app rating modal.
- **`public/js/app-restaurant.js`**:
  - Fixed stuck disabled stock-toggle button and added Delete Menu Item button with confirmation dialog.
- **`public/js/app-rider.js`**:
  - Fixed reject error fallback label, replaced `#id` selectors with `document.getElementById()`, enforced non-empty OTP input, and prevented snapshot re-renders from wiping typed OTPs.
- **`public/js/app-admin.js`**:
  - Fully implemented Coupons list & toggle, Global Platform Settings editor, and Audit Logs & Support Tickets management tabs using authenticated Worker endpoints; added cancel confirmation dialog.
- **`public/js/auth-ui.js`**:
  - Fixed double-escaped HTML entities in login toast message.
- **`public/sw.js`**:
  - Bumped `CACHE_NAME` to `swadzy-static-v3.5.2-bugfixed`.
- **`tests/v35.test.mjs`**:
  - Updated legacy test runner to execute `tests/stage1.test.mjs`.

## Added Files
- **`package.json`** — Standard Node scripts (`test`, `test:syntax`, `hash-password`, `dev`, `deploy`).
- **`tests/stage1.test.mjs`** — Complete 16-test unit + Worker HTTP integration regression suite.
- **`.env.example`** — Safe Cloudflare Worker secrets template.
- **`public/js/firebase-config.example.js`** — Safe Firebase Web client config template.
- **`BUG_AUDIT_REPORT.md`**, **`TEST_REPORT.md`**, **`USER_TEST_CHECKLIST.md`**, **`CHANGELOG.md`**, **`SETUP_AND_RUN.md`**, **`MIGRATION_NOTES.md`**, **`ORIGINAL_SOURCE_MANIFEST.md`**.

## Preserved Unchanged
- `public/js/firebase-config.js` (valid public Firebase Web project config preserved per owner instruction).
- All 4 logo/icon PNG assets, all 6 HTML portal layouts, all 3 CSS files, `wrangler.toml`, `firestore.indexes.json`, `public/manifest.webmanifest`, `scripts/hash-password.mjs`.
