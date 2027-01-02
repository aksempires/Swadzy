# Swadzy Version Comparison Report: V4.1.6 (`Node_Tested_Fixed`) vs V4.2.0 (`Final_Verified`)

## 1. File-Level Summary
- **Baseline:** `Swadzy_V4.1.6_Node_Tested_Fixed.zip` (67 files)
- **Target:** `Swadzy_V4.2.0_Final_Verified.zip` (69 files)
- **Added Files (2):** `VERSION_COMPARISON_REPORT.md`, `tests/v4.2.0-customer-auth.test.mjs`
- **Removed Files (0):** None
- **Modified Files (18):** `CHANGELOG.md`, `TEST_REPORT.md`, `firestore.rules`, `package.json`, `public/css/portals.css`, `public/js/app-customer.js`, `public/js/auth-ui.js`, `public/js/firebase-client.js`, `public/sw.js`, `src/worker.js`, `tests/phase1-fixes.test.mjs`, `tests/phase2-upgrades.test.mjs`, `tests/stage1.test.mjs`, `tests/v4.0.3-update.test.mjs`, `tests/v4.1.3-fixes.test.mjs`, `tests/v4.1.4-fixes.test.mjs`, `tests/v4.1.5-audit-fixes.test.mjs`, `tests/v4.test.mjs`
- **Unmodified Files (49):** All other portals (`admin.html`, `restaurant.html`, `kitchen.html`, `rider.html`, `index.html`, `offline.html`), staff JS (`app-admin.js`, `app-restaurant.js`, `app-kitchen.js`, `app-rider.js`, `staff-auth.js`), pricing/maps/push/report modules (`src/pricing.js`, `src/razorpay.js`, `src/fcm.js`, `src/reports.js`, `public/js/api-service.js`, `public/js/geo-utils.js`, `public/js/map-view.js`, `public/js/notifications.js`, `public/js/pricing-utils.js`, `public/js/checkout-state.js`, `public/js/demo-store.js`, `public/js/state-machine.js`, `public/js/ui-utils.js`), Firebase config, PWA manifests, logos, `wrangler.toml`, `firestore.indexes.json`, `.env.example`, and 5 legacy test suites remain byte-for-byte identical.

---

## 2. Unintended Regressions Found in `Swadzy_V4.2.0_Customer_Auth_Upgraded.zip` & Reverted
`Swadzy_V4.2.0_Customer_Auth_Upgraded.zip` had been branched from `V4.1.6_Audited_Fixed.zip` rather than `V4.1.6_Node_Tested_Fixed.zip`, causing 3 unintended regressions — **all reverted/fixed in V4.2.0 Final**:

1. **`public/js/app-customer.js`:** Checkout GPS button text had `'Locating Mobile GPS...'` instead of `V4.1.6_Node_Tested_Fixed`'s `'Getting Mobile GPS...'` (breaking `tests/v4.1.1-audit-fixes.test.mjs` Audit 2). **Reverted to `'Getting Mobile GPS...'`.**
2. **`src/worker.js` (`handleOrderStatus`):** Customer notification & FCM push messages had reverted `verifiedAutoRider` back to `autoRider`. **Restored `verifiedAutoRider`.**
3. **`tests/v4.1.4-fixes.test.mjs` & `tests/v4.1.5-audit-fixes.test.mjs`:** Exact version assertions had been weakened to regex matches with stale titles. **Restored strict `assert.equal(data.version, '4.2.0')`.**

---

## 3. Structural Change Inventory

### Changed / Added Functions
- **`src/worker.js`:** Added `evaluateCustomerAuthClaims`, `assertVerifiedCustomerForCommerce`, `handleCustomerAuthSync`. Updated `handleCustomerProfileSave`, `handleOrderCreate`, `handleRazorpayCreateOrder`, `handleRazorpayVerify`, `handleCreateReview`, and Worker error response formatting (passes `err.code` for 4xx responses).
- **`public/js/auth-ui.js`:** Added `deriveAuthProvider`, `isCustomerVerifiedUser`, `mapAuthErrorMessage`, `buildNormalizedUser`, `syncCustomerProfileWithBackend`, `processPendingGoogleRedirect`, `resendVerificationEmail`, `refreshVerificationStatus`, `shouldPreferRedirectForGoogle`. Upgraded `getGuestUser`, `getCurrentDemoUser`, `subscribeAuthState`, and `openAuthModal`.
- **`public/js/app-customer.js`:** Added `isUnverifiedEmailCustomer`, `renderVerificationBannerHtml`, `bindVerificationBannerEvents`. Updated `updateCheckoutBillSummaryDom`, `renderCart`, and `renderProfile`.
- **`public/js/firebase-client.js`:** Added `setPersistence(auth, browserLocalPersistence)` inside `getFirebaseServices`.

### Changed API Routes
- **Added:** `POST /api/customer/auth/sync` (authenticated customer profile sync, duplicate email check, provider linking).
- **Updated:** `GET /api/health` (`version: '4.2.0'`); `POST /api/orders/create`, `POST /api/payments/razorpay/create-order`, `POST /api/payments/razorpay/verify`, `POST /api/reviews/create` (now enforce server-side `EMAIL_NOT_VERIFIED` check via verified Firebase ID token); `POST /api/customer/profile` (blocks customer role escalation and mirrors `fullName`/`phoneNumber`).
- **Removed:** None (all 57 existing V4.1.6 routes preserved; total 58 routes).

### Changed Database Structures
- **`customerProfiles/{uid}`:** Extended with `fullName`, `email`, `emailVerified`, `phoneNumber`, `phoneVerified`, `authProvider`, `role`, `accountStatus`, `createdAt`, `updatedAt` while preserving `displayName`, `phone`, `walletBalancePaise`, `orderCount`, `savedAddresses`, `favorites`, `city`, `zone`.
- **`customer_email_index/{sha256(email)}` (New Worker-only collection):** Stores `{ uid, email, authProvider, createdAt, updatedAt }` to enforce one-email-per-customer-UID atomically.

### Changed Firestore Security Rules (`firestore.rules`)
- Added `isVerifiedCustomer()` helper (allows `email_verified == true` or `sign_in_provider == 'google.com'`).
- Locked `customer_email_index/{emailHash}` to `allow read, write: if false;` (Worker Service Account only).
- Hardened `supportTickets/{docId}` `allow create` to require `isVerifiedCustomer() || isSuperAdmin()`.
- Kept `customerProfiles/{uid}` strictly `allow write: if false;`.

### Changed UI, CSS & App Configuration
- **`public/css/portals.css`:** Appended `.auth-modal-dialog`, `.auth-tabs`, `.auth-tab`, `.btn-google`, `.auth-divider`, `.auth-feedback*`, `.auth-footer-links`, `.auth-link-btn`, `.auth-verify-card`, `.auth-verify-icon`, `.verify-banner` using existing Swadzy tokens.
- **`public/sw.js`:** Bumped customer SW cache version from `swadzy-customer-v4.1.6` to `swadzy-customer-v4.2.0`.
- **`package.json`:** Bumped version to `4.2.0`; wired `tests/v4.2.0-customer-auth.test.mjs` into `test`, `test:syntax`, and `test:v420`.

---

## 4. Per-File Modification Audit (All 18 Modified Files)

| File | 1. What Changed | 2. Why Changed | 3. Required for V4.2? | 4. Impact on Existing Functionality | 5. Safe to Retain? |
| :--- | :--- | :--- | :---: | :--- | :---: |
| `src/worker.js` | Added customer JWT verification helpers, `POST /api/customer/auth/sync` (with retry), role-escalation blocking, suspended check, email verification gates on orders/payments/reviews, and version bump to `4.2.0`. Restored `verifiedAutoRider` fix. | Enforce zero-trust server-side verification, duplicate email prevention, full customer profile schema, and role protection. | Yes | Verified customers, COD, markup/pricing, riders, KDS, admin, and FCM push remain intact; unverified Email/Password users are blocked from ordering/COD as required. | **Yes** |
| `public/js/auth-ui.js` | Upgraded to Dual Auth modal (Google Popup/Redirect + Email/Password Register/Login/Verify/Resend/Forgot Password/Logout) + backend sync & duplicate conflict sign-out. | Deliver both V4.2.0 customer authentication methods with Swadzy UI and clear errors. | Yes | Staff portals use `staff-auth.js` (untouched); customer login/logout/FCM cleanup preserved. | **Yes** |
| `public/js/firebase-client.js` | Added `setPersistence(auth, browserLocalPersistence)` inside `getFirebaseServices`. | Guarantee persistent login sessions across browser & mobile PWA restarts. | Yes | Keeps `experimentalAutoDetectLongPolling` and emulator support untouched; wrapped in `try/catch` for restricted browsers. | **Yes** |
| `public/js/app-customer.js` | Added unverified-email banners & checkout/support verification guards, full profile metadata display, and restored `'Getting Mobile GPS...'`. | Surface verification status & Resend/Check Status UX and prevent unverified COD checkout in UI. | Yes | Cart, variant pricing, GPS, quotes, live tracking, reviews, and wallet remain untouched. | **Yes** |
| `public/css/portals.css` | Appended V4.2.0 auth modal & verification banner classes at EOF. | Style Google button, tabs, feedback alerts, and mobile-responsive modal with Swadzy tokens. | Yes | Append-only new `.auth-*` and `.verify-banner` classes; zero existing selectors modified. | **Yes** |
| `firestore.rules` | Added `isVerifiedCustomer()`, locked `customer_email_index`, hardened `supportTickets` create. | Protect email index from client access and prevent unverified spam tickets. | Yes | All existing customer/staff/admin collection rules preserved unchanged. | **Yes** |
| `public/sw.js` | Bumped `CACHE_NAME` to `swadzy-customer-v4.2.0`. | Ensure existing mobile PWAs refresh updated `auth-ui.js`, `app-customer.js`, `firebase-client.js`, and `portals.css`. | Yes | Scoped strictly to `swadzy-customer-*` caches; staff SWs untouched. | **Yes** |
| `package.json` | Bumped version to `4.2.0` and added `tests/v4.2.0-customer-auth.test.mjs` to `test`, `test:syntax`, `test:v420`. | Track release version and include V4.2.0 suite in `npm test`. | Yes | Existing scripts preserved. | **Yes** |
| `tests/stage1.test.mjs` | Added `email_verified: true, firebase: { sign_in_provider: 'password' }` to `custToken`. | Existing test fixtures represent verified customers placing valid orders. | Yes | Zero test assertions weakened; tests full order lifecycle under stricter V4.2.0 verification. | **Yes** |
| `tests/v4.test.mjs` | Added `email_verified: true, firebase: { sign_in_provider: 'password' }` to `custTok`. | Verified customer fixture. | Yes | Zero assertions weakened. | **Yes** |
| `tests/phase1-fixes.test.mjs` | Added `email_verified: true, firebase: { sign_in_provider: 'password' }` to `custTok`. | Verified customer fixture. | Yes | Zero assertions weakened. | **Yes** |
| `tests/phase2-upgrades.test.mjs` | Added `email_verified: true, firebase: { sign_in_provider: 'password' }` to `custTok`. | Verified customer fixture. | Yes | Zero assertions weakened. | **Yes** |
| `tests/v4.0.3-update.test.mjs` | Added `email_verified: true, firebase: { sign_in_provider: 'password' }` to `custTok`. | Verified customer fixture. | Yes | Zero assertions weakened. | **Yes** |
| `tests/v4.1.3-fixes.test.mjs` | Added `email_verified: true, firebase: { sign_in_provider: 'password' }` to `custTok`. | Verified customer fixture. | Yes | Zero assertions weakened. | **Yes** |
| `tests/v4.1.4-fixes.test.mjs` | Updated health check expected version from `'4.1.6'` to `'4.2.0'`. | Keep strict equality assertion aligned with `package.json` version `4.2.0`. | Yes | Restored strict `assert.equal` (no weakened regex). | **Yes** |
| `tests/v4.1.5-audit-fixes.test.mjs` | Added `email_verified: true` to `custTok` + updated health check expected version from `'4.1.6'` to `'4.2.0'`. | Verified customer fixture for review test + strict package version parity. | Yes | Zero assertions weakened. | **Yes** |
| `CHANGELOG.md` | Prepended V4.2.0 upgrade & final audit fix entries. | Release documentation. | Yes | Documentation only. | **Yes** |
| `TEST_REPORT.md` | Updated with V4.2.0 audit findings, honest sandbox Node disclosure, and 13-suite inventory. | Transparent QA reporting. | Yes | Documentation only. | **Yes** |

---

## 5. Added Files
- **`tests/v4.2.0-customer-auth.test.mjs`:** 12 automated behavioural & security tests covering Google registration/login, Email/Password registration, unverified COD/payment/review blocking, post-verification activation, duplicate email conflict, provider linking, role escalation blocking, suspended customer blocking, frontend helpers, persistence/rules, and V4.1.6 baseline regression guards.
- **`VERSION_COMPARISON_REPORT.md`:** This comparison and audit report.
