# Swadzy Customer App UI Modernization (V5.0.0 -> Customer UI Refresh)

## Customer-Only UI/UX Changes (Zero Protected Panel or Backend Modifications)
- **Scope Lock Verified:** Only `public/index.html`, new `public/css/customer-app.css` (strictly scoped under `body.customer-page`), `public/js/app-customer.js`, `README.md`, `CHANGELOG.md`, and `TEST_REPORT.md` were added or edited. Admin, Restaurant, Rider, Kitchen panels, `src/*` Worker/APIs, `firestore.rules`, shared CSS (`tokens.css`, `base.css`, `portals.css`), shared JS, and all 14 test suites remain byte-for-byte identical.
- **Modern Header & Location Selector (`public/index.html`, `public/js/app-customer.js`):**
  - Added compact Swadzy logo + tappable top Location Selector bar opening a real **Delivery Location Modal** (live Mobile GPS capture + saved address picker + quick jump to Account address manager).
  - Upgraded mobile Bottom Navigation with crisp SVG icons, safe-area padding, and live Cart / Active Order count badges.
- **Swiggy-Inspired Home Discovery (`renderHome`):**
  - Added clean Search Pill with clear (`×`) button, live autocomplete `#search-suggestions`, and right-aligned **VEG** toggle switch (no fake voice button).
  - Added horizontal Quick Discovery Mode strip backed strictly by real filters (`All`, `Offers`, `4.0+ Rated`, `Under ₹150`, `Favourites`).
  - Added real **Swadzy Wallet** strip (displayed only when actual wallet balance > ₹0), horizontal Promo Banner Carousel, **"What's on your mind?"** scrollable category cards, Featured Spotlight card (real featured restaurants only), and polished Restaurant Cards with real active offers & ratings.
- **Modern Restaurant Detail (`renderRestaurantMenu`):**
  - Added compact top sub-bar with Back & Favourite buttons, inline menu search filter, VEG switch, horizontal Menu Category jump pills, and clean dish cards with live quantity steppers.
- **Modern Cart & Checkout (`renderCart`, `renderCheckoutBillInnerHtml`):**
  - Added real Savings Strip (only when real coupon/wallet savings > 0), `+ Add Items` & `Cooking requests` action chips, real **"Complete Your Meal"** same-restaurant cross-sell carousel, **Savings Corner** with 1-tap eligible coupons + wallet toggle, collapsible **"To Pay"** Bill card with interactive **"GST & Other Charges"** breakdown popover (exact Platform Fee + Peak Hour + GST), visual Payment Option cards synced to `#chk-payment-method` (preserving real COD default & disabled Razorpay guard), and sticky Bottom Checkout Bar (`View Detailed Bill` + `Place Order` + 5s progress line).
- **Modern Orders, Live Tracking & My Account (`renderOrders`, `renderProfile`):**
  - Added `Active` / `Past Orders` segmented toggle, full-width live OpenStreetMap hero card with floating real status & prep/live-GPS ETA sheet (never fabricated), collapsible bill breakup, refund status card, and `MY ACCOUNT` hub with Active Order quick-track card and Favourites/Orders/Addresses shortcuts.

---

# Swadzy V5.0.0 — Complete Swiggy-Level Production Ecosystem Upgrade

## Implemented Modules (Built Cleanly Atop Verified V4.2.0 Baseline)
1. **Official SWADZY Multi-App Branding (Original Logos Preserved):**
   - Customer App: **Swazy** (`public/index.html`, `public/manifest.webmanifest`)
   - Restaurant App: **Swadzy Restaurant Partner** (`public/restaurant.html`, `public/manifest-restaurant.webmanifest`)
   - Kitchen App: **Swadzy Dinning Partner** (`public/kitchen.html`, `public/manifest-kitchen.webmanifest`)
   - Delivery App: **Swadzy Delivery Partner** (`public/rider.html`, `public/manifest-rider.webmanifest`)
2. **Customer App (`Swazy`) Upgrades:**
   - Added Swiggy-style **Live Search Suggestions** autocomplete dropdown (dishes & restaurants).
   - Added **Refund Status Tracker** on orders subscribing directly to Firestore `refunds` collection.
   - Added **Mobile Number & OTP** authentication tab using real Firebase `RecaptchaVerifier` + `signInWithPhoneNumber` (alongside Google OAuth & Email/Password with Email Verification; zero fake OTPs).
   - Added direct Profile phone editor & smooth UI animations.
3. **Self-Service Partner Onboarding & KYC Document Verification:**
   - Added `POST /api/public/restaurant/register` & Restaurant Partner self-registration UI (FSSAI, GSTIN, Bank/UPI, Document links; pending restaurants blocked from going live until Admin approves).
   - Added `POST /api/public/rider/register` & Delivery Partner self-registration UI (Vehicle, Driving License, UPI, Document links; pending riders blocked from going online until Admin approves).
   - Added Admin KYC Verification Queues & `POST /api/admin/restaurant/verify`, `POST /api/admin/rider/verify`.
4. **Automatic Refund & Zero Rider Payout on Restaurant Rejection:**
   - Enhanced `handleOrderStatus` (`REJECTED`) to automatically create a formal `refunds/{refundId}` record, execute Razorpay refund (if paid via Razorpay & enabled) or automatic Wallet refund credit, mark `customerOrders`/`adminOrders` as `REFUNDED`, set `riderPayPaise: 0`, delete stray `riderJobs`, and notify the customer.
5. **Real Media Image Upload & Serving (`POST /api/media/upload`, `GET /api/media/:id`):**
   - Added `public/js/media-upload.js` client-side Canvas compressor + strict server-side MIME & magic-byte validator (JPEG/PNG/WebP <= 260 KB) supporting Cloudflare R2 (`MEDIA_BUCKET`) or Free-tier Firestore `mediaAssets`.
   - Wired direct Upload buttons for Dish Photos, Restaurant Logos, Restaurant Banners, and Rider License Documents.
6. **Restaurant Offers, Rider Daily/Weekly Earnings & Admin Complete CRUD + Backup:**
   - Added Restaurant **Offers & Discounts** (`POST /api/restaurant/offers/save` & `/delete`) and **Ratings & Reviews** tabs.
   - Added Rider **Today / 7-Day Weekly Earnings**, **Payout History (`riderPayouts`)**, and **Profile & Support** tab (`POST /api/rider/profile`).
   - Added Admin **Payments Log**, **Rider Payout Settlement (`POST /api/admin/rider/payout`)**, **Coupon Delete**, **Zone Delete**, **Review Moderation (`POST /api/admin/reviews/delete`)**, **Customer Suspend/Activate (`POST /api/admin/customer/status`)**, and **Platform JSON Backup Export (`POST /api/admin/backup/export`)**.
7. **Complete Documentation & Tests:**
   - Added `API_DOCUMENTATION.md`, `DATABASE_SCHEMA.md`, `DEPLOYMENT_AND_SETUP.md`, and 10 new behavioural tests in `tests/v5.0.0-platform-suite.test.mjs`.

---

# Swadzy V4.2.0 — Dual Customer Authentication Upgrade (Google OAuth + Email/Password with Verification)

### V4.2.0 Final Regression & Security Audit Fixes (vs `Swadzy_V4.1.6_Node_Tested_Fixed.zip`)
- **Reverted unintended GPS wording regression (`public/js/app-customer.js`):** Restored `'Getting Mobile GPS...'` (exact `V4.1.6_Node_Tested_Fixed` text required by `tests/v4.1.1-audit-fixes.test.mjs` Audit 2).
- **Restored `verifiedAutoRider` notification guard (`src/worker.js`):** Carried forward the `V4.1.6_Node_Tested_Fixed` fix in `handleOrderStatus` so in-app and FCM notifications check `verifiedAutoRider` (locked inside the transaction) rather than pre-transaction `autoRider`.
- **Hardened `handleRazorpayVerify` (`src/worker.js`):** Added `assertVerifiedCustomerForCommerce(claims, 'customer')` for parity with `handleOrderCreate` and `handleRazorpayCreateOrder`.
- **Added 2-attempt transactional retry on `POST /api/customer/auth/sync` (`src/worker.js`):** Prevents transient Firestore `409` conflicts when `onAuthStateChanged` and registration/login modal sync fire back-to-back.
- **Hardened duplicate-email conflict UX (`public/js/auth-ui.js`):** On `409 DUPLICATE_EMAIL_CONFLICT`, signs out the conflicting session and keeps the auth modal open with the clear error message instead of dismissing the modal.
- **Restored strict exact version checks (`tests/v4.1.4-fixes.test.mjs`, `tests/v4.1.5-audit-fixes.test.mjs`):** Restored `assert.equal(data.version, '4.2.0')` instead of weakened regex checks, and expanded `tests/v4.2.0-customer-auth.test.mjs` to 12 tests.

## Implemented Upgrades (100% Firebase Spark Plan + Cloudflare Workers Free Tier)
1. **Method 1 — Google Authentication (`public/js/auth-ui.js`, `public/js/firebase-client.js`):**
   - Added **Continue with Google** using `GoogleAuthProvider` (`signInWithPopup` with automatic `signInWithRedirect` fallback + `getRedirectResult` processing for standalone mobile PWAs and popup-blocked browsers).
   - Automatically retrieves verified Google email and display name, creates/syncs `customerProfiles/{uid}` via `POST /api/customer/auth/sync` with `emailVerified: true`, `accountStatus: "ACTIVE"`, `authProvider: "google"`, `role: "customer"`.
   - Configured explicit `browserLocalPersistence` for persistent sessions across browser and mobile PWA restarts.
2. **Method 2 — Email & Password Authentication (`public/js/auth-ui.js`, `public/js/app-customer.js`):**
   - Registration requires **Full Name**, **Email Address**, **Password**, and **Confirm Password**, creates the Firebase Auth account, sends Firebase Email Verification (`sendEmailVerification`), and sets `accountStatus: "PENDING_VERIFICATION"`.
   - Added **Resend Verification Link** (60-second cooldown), **I've Verified — Check Status** (`user.reload()` + `getIdToken(true)`), **Forgot Password** (`sendPasswordResetEmail`), and clean **Sign Out** (preserving FCM token unregistration).
3. **Server-Side Security & Anti-Spoofing (`src/worker.js`, `firestore.rules`):**
   - Added `evaluateCustomerAuthClaims()`, `assertVerifiedCustomerForCommerce()`, and `POST /api/customer/auth/sync`.
   - Server reads `email_verified` and `firebase.sign_in_provider` strictly from the cryptographically verified Firebase RS256 ID token — never trusting frontend flags.
   - Blocked unverified Email/Password customers from placing COD or online orders (`403 EMAIL_NOT_VERIFIED`) and submitting reviews; hardened `supportTickets` create rules with `isVerifiedCustomer()`.
   - Added transactional `customer_email_index/{sha256(email)}` guard (`409 DUPLICATE_EMAIL_CONFLICT`) to prevent duplicate profiles across UIDs while tracking linked providers (`google+password`) for the same UID.
   - Blocked customer role escalation attempts (`403 ROLE_ESCALATION_BLOCKED`) across `/api/customer/auth/sync` and `/api/customer/profile`; kept `customerProfiles/{uid}` strictly `allow write: if false;` in `firestore.rules`.
   - Maintained complete customer profile schema: `fullName`, `email`, `emailVerified`, `phoneNumber`, `phoneVerified`, `authProvider`, `role`, `accountStatus`, `createdAt`, `updatedAt` (while preserving backward compatibility with `displayName`, `phone`, `walletBalancePaise`, `orderCount`, `savedAddresses`, and `favorites`).
4. **Tests & UI (`tests/v4.2.0-customer-auth.test.mjs`, `public/css/portals.css`, `public/sw.js`):**
   - Added 10 behavioural regression tests covering Google Auth, Email Registration, Email Verification, Unverified COD Blocking, Duplicate Accounts, Account Linking, Role Escalation Blocking, Suspended Accounts, Forgot Password, Logout, and Session Persistence.
   - Updated legacy test customer token fixtures to include `email_verified: true` for verified customer test flows.

---

# Swadzy V4.1.6 — Deep Security, Money & Order-Flow Audit Fixes (6 Confirmed Bugs)

## Fixed Confirmed Bugs
1. **BUG-01 (CRITICAL — Rider `activeOrderId` Deadlock & Missing Cancel Notification):**
   - `src/worker.js`: Synced `riderProfiles/{uid}.activeOrderId` across the complete dispatch lifecycle: `handleOrderCancel` clears `activeOrderId: null` and sends in-app + FCM cancel notification to the assigned rider; `handleAdminAssignRider` clears the previous rider's `activeOrderId` and stamps the new rider's `activeOrderId` (safely handling same-rider reassignment); `handleRiderClaim` locks & stamps `activeOrderId` and blocks claiming already-terminal orders; `findAutoAssignRider` excludes riders with `r.activeOrderId`.
2. **BUG-02 (CRITICAL — Active-Order Refund Exploit & Partial Refund Over-Reporting):**
   - `src/worker.js` (`handleAdminCreateRefund`): Blocked refunds (`400`) while an order is still active/in-progress (`!TERMINAL_ORDER_STATES.includes(cOrd.orderStatus)`), and stamped `refundAmountPaise` onto both `customerOrders` and `adminOrders`.
   - `src/reports.js` (`buildDailyReport`): Used `o.refundAmountPaise ?? o.grossTotalPaise ?? o.totalPaise ?? 0` so partial refunds report the exact refunded amount while keeping rider collected COD intact.
3. **BUG-03 (CRITICAL — `NaN` Corruption in Pricing/Config Endpoints & `toFsValue(NaN)`):**
   - `src/worker.js`: Added `parseStrictFiniteNumber()` across `handleAdminUpdateSettings`, `handleAdminSaveCoupon`, `handleMenuSave`, `handleAdminCreateRestaurant`, `handleAdminToggleRestaurant`, and `handleRestaurantProfileUpdate` so non-numeric strings return `400`; guarded `toFsValue()` against non-finite numbers (`NaN`/`Infinity` -> `nullValue`).
4. **BUG-04 (HIGH — Duplicate `addOnNames` Overcharging):**
   - `src/pricing.js`: Deduplicated `line.addOnNames` in `calculateOrderPricing` so repeated add-on names on one line are never billed multiple times.
5. **BUG-05 (HIGH — `handleRiderPickup` Concurrent Cancel Overwrite Race):**
   - `src/worker.js`: Read `customerOrders/{orderId}` via `fsGetRaw` inside `handleRiderPickup` transaction, rejected pickup (`409`) on terminal/cancelled orders, and patched `customerOrders` with `{ updateTime: cDoc.updateTime }`.
6. **BUG-06 (MEDIUM — Admin UI Refund Button on Active Orders & Missing Refund KPI):**
   - `public/js/app-admin.js`: Restricted **Refund Wallet** button to terminal orders (`DELIVERED`/`CANCELLED`/`REJECTED`) and displayed daily refunded count/amount inside the Daily Report Delivered Sales KPI card.

---

# Swadzy V4.1.5 — Full Security & Live-Testing Bug Audit (8 Confirmed Fixes)

## Fixed Confirmed Bugs
1. **AUDIT-01 (CRITICAL — Customer View Real-Time Order Status Broken After Listener Error):**
   - `public/js/api-service.js`: Stopped `fallbackPull()` from wiping `state.ordersError` when `onSnapshot` is dead; added `ordersListenerDead` flag and `SwadzyAPI.reconnectOrdersListener()` (for both customer and superadmin); `shouldPollMyOrders` stays active while `ordersListenerDead` is true and stops automatically once live `onSnapshot` recovers.
   - `public/js/app-customer.js`: Reconnects dead Firestore listener on tab focus/online/Orders tab switch and displays accurate `Live` vs `Auto-Sync (Fallback)` badge.
2. **AUDIT-02 (CRITICAL — Mobile GPS Unused on Radius=0 Shops & Wiped in Profile Form):**
   - `public/js/app-customer.js`: Auto-captures real mobile GPS at Checkout whenever the restaurant has shop coordinates and customer GPS is missing (blocks on GPS failure when `deliveryRadiusKm > 0`, gracefully falls back without fake coords when `deliveryRadiusKm === 0`); stopped Profile `#add-addr-form` from wiping freshly captured mobile GPS while typing address text.
3. **AUDIT-03 (CRITICAL — `handleCustomerProfileSave` Non-Transactional Wallet & `orderCount` Overwrite Race):**
   - `src/worker.js`: Wrapped `handleCustomerProfileSave` in a Firestore transaction using `makePatchWrite` with `{ updateTime }` on safe profile fields only — never overwriting `walletBalancePaise` or `orderCount`.
4. **AUDIT-04 (CRITICAL — `NaN` Validation Bypass on Money Endpoints):**
   - `src/worker.js`: Added strict `Number.isFinite(...)` checks across `handleAdminCreateRefund`, `handleAdminCodReconcile`, `handleAdminRiderIncentive`, `handleAdminWalletCredit`, `handleAdminSaveCoupon`, `handleMenuSave`, and `handleOrderStatus` (`prepMins`) so `"abc"`/`NaN` inputs are rejected with `400` instead of corrupting balances.
5. **AUDIT-05 (HIGH — `handleCreateReview` Non-Transactional Rating Race):**
   - `src/worker.js`: Wrapped `handleCreateReview` in a Firestore transaction with `{ updateTime }` on `restaurants/{id}` and `{ exists: false }` on `reviews/rev_{orderId}`.
6. **AUDIT-06 (HIGH — Kitchen Priority/Delay Mutating Terminal Orders):**
   - `src/worker.js`: Blocked `handleKitchenPriority` and `handleKitchenDelay` with `409` on `DELIVERED`, `CANCELLED`, `REJECTED`, and `OUT_FOR_DELIVERY` orders and guarded `extraMins` against `NaN`.
7. **AUDIT-07 (HIGH — FCM Token Left Registered on Role-Switch / Sign-Out):**
   - `public/js/staff-auth.js` & `public/js/auth-ui.js`: Always unregister stored FCM token via `/api/push/unregister` before Firebase `signOut`.
8. **AUDIT-08 (MEDIUM — Concurrent Auto-Assign Rider Double-Booking):**
   - `src/worker.js`: Verified rider free state and locked `riderProfiles/{uid}.activeOrderId` inside `handleOrderStatus` transaction with `{ updateTime }` (cleared on deliver/reject).

---

# Swadzy V4.1.4 — Follow-Up Deep Bug Audit Fixes (7 Bugs)

## Fixed Issues
1. **BUG-1 (CRITICAL — Checkout Quote Confirmation Bypass After Auto-GPS):** `public/js/app-customer.js` now always compares `freshQuote.totalPaise` against the actual total displayed on screen (`checkoutQuote ? checkoutQuote.totalPaise : total`), so even if auto-GPS ran during Place Order and added a distance/peak-hour charge, the customer is always asked to confirm before placing.
2. **BUG-2 (HIGH — Auto-GPS Overwriting `locationConsent` to `false`):** `public/js/app-customer.js` now checks `#gps-consent-chk` and preserves `deliveryAddress.locationConsent = true` when auto-GPS captures location during Place Order.
3. **BUG-3 (HIGH — `handleRiderLocation` Null/Empty Coercing to `(0, 0)`):** `src/worker.js` now uses `parseOptionalCoord` in `handleRiderLocation`, rejecting `null`/`""` with `400` instead of saving `(0, 0)`.
4. **BUG-4 (HIGH — Legacy Rewa `(24.5385, 81.307)` Warnings Everywhere + Manual Pin Option):**
   - `POST /api/orders/quote` returns `shopLocationUnverified: true` + Hinglish warning whenever a restaurant still carries legacy Rewa coordinates; shown in Checkout.
   - Added immediate warning banners on **Admin Overview** and **Restaurant Live Orders** with 1-tap jump to fix shop GPS.
   - Added optional Manual Lat/Lng + **Preview Pin** inside Admin's Shop Location modal (alongside `"Use this phone's GPS as shop location"`).
   - Dish Search hides misleading `~18 km` distance badges for restaurants with unverified legacy Rewa coords.
5. **BUG-5 (HIGH — Form Fields Wiped on Shop GPS Capture):** Fixed Admin **Onboard New Restaurant** and Restaurant **Profile** forms so tapping `"Use this phone's GPS as shop location"` updates GPS status/map preview without erasing typed form inputs.
6. **BUG-6 (MEDIUM — Removed Coupon Sticking in Input):** Clicking **Remove** on an applied coupon now clears `checkoutFormStore.couponInput`.
7. **BUG-7 (MEDIUM — Progress Bar Running Behind Confirm Dialog):** Pauses/hides the 5-second green Place Order progress line while the quote-change confirmation dialog is awaiting customer action.

---

# Swadzy V4.1.3 — Location, Quote/Charges, Place-Order Lock, Form Persistence & Admin-Disabled Staff Fixes

## Fixed Issues (5 Issues Only)
1. **LOCATION (`src/pricing.js`, `src/worker.js`, `public/js/geo-utils.js`, `public/js/map-view.js`, `public/js/app-restaurant.js`, `public/js/app-admin.js`, `public/js/app-customer.js`, `public/js/app-rider.js`):**
   - Removed fake Rewa default coordinates (`24.5385, 81.3070`) from `handleAdminCreateRestaurant` and removed hardcoded default city fallbacks; missing shop `lat`/`lng` now saves as `null`.
   - Added **"Use this phone's GPS as shop location"** with accuracy readout, Leaflet map preview (`renderShopLocationPreviewMap`), and explicit confirmation in both Restaurant Profile and Admin Panel (onboard form + per-restaurant Shop Location modal).
   - Added prominent Admin & Restaurant warnings (`isDefaultLegacyRewaCoords`) for existing restaurants still carrying legacy default Rewa coordinates (`24.5385, 81.3070`) or missing coordinates.
   - Updated `computeDeliveryFeePaise`: when a restaurant has no real location, never charges per-km (`distanceSurchargePaise = 0`) and blocks orders with a clear Hinglish message if `deliveryRadiusKm > 0`.
   - Froze order-time `distanceKm`, `baseDeliveryFeePaise`, and `distanceSurchargePaise` on `customerOrders` and `adminOrders`.
   - Added `resolveLiveRiderTracking` so after pickup (`PICKED_UP` / `OUT_FOR_DELIVERY`), live distance & ETA use strictly fresh rider phone GPS and customer GPS; stale or old positions (`> 90s` or `riderProfile.lastLat/lastLng`) are never shown as live.
2. **CHARGES (`src/pricing.js`, `src/worker.js`, `public/js/staff-auth.js`, `public/js/app-customer.js`, `public/css/portals.css`):**
   - Added `POST /api/orders/quote` reusing `calculateOrderPricing` verbatim (pricing formula untouched) to return exact `baseDeliveryFeePaise`, `distanceSurchargePaise`, `peakHourChargePaise`, `platformFeePaise`, `taxPaise`, `walletUsedPaise`, and `totalPaise`.
   - Checkout fetches and displays every server charge before Place Order and passes `expectedTotalPaise` to `POST /api/orders/create`. If the total changed (`409 QUOTE_CHANGED` or refreshed quote differs), asks the customer to confirm before placing.
   - Added full Bill Breakup on every customer order card.
   - Fixed restaurant menu radius display to show the true value (`Radius: X km` when `> 0`, `Radius: No limit` when `0`/unset).
3. **PLACE ORDER DOUBLE TAP (`public/js/checkout-state.js`, `public/js/app-customer.js`, `public/css/portals.css`):**
   - Added `createPlaceOrderGuard()` locking Place Order immediately on tap, firing the request immediately, showing a 5-second green progress line below the button (`"Order place ho raha hai..."`) that continues animating if slower than 5s until response, surviving re-renders and tab switches, unlocking on error, and reusing the exact same `idempotencyKey` on retry.
4. **CHECKOUT FORM PERSISTENCE (`public/js/checkout-state.js`, `public/js/app-customer.js`):**
   - Added `createCheckoutFormStore()` preserving `instructions`, `line1`, `landmark`, `phone`, `couponInput`, and `paymentMethod` across GPS capture and all re-renders.
5. **ADMIN-DISABLED STAFF STAY DISABLED (`src/worker.js`):**
   - Updated `handleAdminResetStaffPassword`, `handleRestaurantStaffToggle`, and `handleAdminToggleRestaurant` so kitchen/manager staff disabled by Super Admin record `disabledByAdmin: true` & `manuallyDisabled: true` on both `staff_credentials` and `restaurantStaff`, staying disabled even after the restaurant is suspended and reactivated.

---

# Swadzy V4.1.2 — Targeted Audit Bug Fixes (5 Fixes Only)

## Fixed Issues
1. **BUG 1 & BUG 2 (CRITICAL) — `GET /api/orders/my` Scalable `runQuery` + Error-Only Polling (`src/worker.js`, `public/js/api-service.js`, `public/js/app-customer.js`):**
   - Added `fsRunQuery()` in `src/worker.js` and rewrote `handleCustomerOrdersMy` to query `customerOrders` (`where customerUid == uid`, `orderBy createdAt DESC`, `limit: 100`) and `riderLocations` (`where customerUid == uid`, `limit: 50`) using Firestore `:runQuery` instead of full-collection `fsList`. Uses the existing `(customerUid ASC, createdAt DESC)` composite index in `firestore.indexes.json`.
   - Customer orders past the 4000-doc `fsList` limit are now returned accurately with reads proportional to the customer's own data.
   - Updated `shouldPollMyOrders()` and `syncOrdersPollingLoop()` so fallback polling runs **only while the live Firestore listener is failing** (`ordersError` is truthy) and stops automatically as soon as the live listener recovers. Manual Refresh button preserved.
2. **BUG 3 (CRITICAL) — Full Restaurant Staff Suspension & Reactivation (`src/worker.js`, `firestore.rules`):**
   - `handleAdminToggleRestaurant` now queries all `restaurantStaff` via `fsRunQuery` and disables/revokes `staff_credentials` + `staff_sessions` for the owner AND every kitchen/manager staff member on suspension.
   - On reactivation, any staff member disabled earlier by the owner (`restaurantStaff/{uid}.disabled === true`) stays disabled.
   - Added restaurant-suspension enforcement in `handleLogin`, `requireAuth`, `handleRestaurantStaffCreate` (blocks creating staff while suspended even by superadmin), `handleRestaurantStaffToggle`, and `firestore.rules` (`isRestaurantOwner` verifies `restaurants/{restId}.suspended != true`).
3. **BUG 4 (HIGH) — Delivered COD Cash Preserved After Wallet Refund (`src/reports.js`, `tests/v4.1.1-audit-fixes.test.mjs`):**
   - Fixed `isCodCollected` in `buildDailyReport` so delivered COD orders subsequently refunded to wallet keep their collected rider cash in `totalRiderCodCollectedPaise` and `codCollectedTodayPaise`, while reporting `refundedOrders` and `refundedAmountPaise` separately. Corrected the wrong Audit 4 test assertion from `0` to `13500`.
4. **BUG 5 (MEDIUM) — Low-Accuracy GPS (>200m) Hinglish Warning & Retry (`public/js/geo-utils.js`, `public/js/app-customer.js`):**
   - Added `GPS_ACCURACY_WARN_METERS = 200` and `evaluateGpsAccuracy()` in `public/js/geo-utils.js`.
   - When mobile GPS accuracy exceeds `200m` (e.g., `900m`), customer portals (Home, Checkout, Profile) show a clear Hinglish warning banner + toast and offer a **Retry GPS** button without faking coordinates or bypassing the delivery radius check.

---

# Swadzy V4.1.1 — Deep Security & Live-Testing Bug Audit Fixes

## Fixed Confirmed Bugs (12 Total)
1. **BUG-01 (CRITICAL — Live Customer Real-Time Order Status Fix):**
   - `firestore.rules`: Added `'role' in request.auth.token`, `'sessionVersion' in request.auth.token`, and `'restaurantId' in request.auth.token` guards so regular customers without custom claims never hit Firestore Rules evaluation errors (`Property role is undefined`), and moved customer `request.auth.uid` checks before `isSuperAdmin()`.
   - `public/js/firebase-client.js`: Switched to `initializeFirestore(app, { experimentalAutoDetectLongPolling: true })` so Android Chrome / mobile carrier networks never silently stall real-time `onSnapshot` updates.
   - `public/js/api-service.js` + `src/worker.js` + `public/js/app-customer.js`: Surfaced listener errors instead of silent `() => {}`, added authenticated `GET /api/orders/my` fallback endpoint, added visibility/online/10s active-order fallback sync + manual Refresh button + clear warning if signed in as a staff role in the same browser.
2. **BUG-02 (CRITICAL — Live Mobile GPS Fix):**
   - `public/js/geo-utils.js`: Upgraded `requestBrowserGps()` to 2-stage real mobile GPS capture (8s high-accuracy satellite -> automatic 12s network/cell fallback on indoor timeout/unavailable; never fakes coords).
   - `public/js/app-customer.js`: Fixed `clearCoordsOnManualAddressEdit` so typing address/landmark after tapping "Use GPS" / "Capture Current GPS" no longer wipes freshly captured mobile GPS (only clears stale coords when changing `line1` away from a *saved* address); added `Locating...` button states, session persistence, and automatic mobile GPS request on Checkout submit when required.
   - `public/js/app-rider.js`: Added automatic fallback from high-accuracy to standard `watchPosition` on indoor GPS timeout.
3. **BUG-03 (CRITICAL — Suspended Rider & Restaurant Re-Login Bypass):**
   - `src/worker.js`: `handleAdminUpdateRider` and `handleAdminToggleRestaurant` now disable/reactivate BOTH `staff_credentials/{emailKey}` (bumping `sessionVersion`) AND `staff_sessions/{uid}`, blocking suspended accounts from re-logging in.
4. **BUG-04 (CRITICAL — Double Settlement & Duplicate Mark-Paid Race):**
   - `src/worker.js`: Converted `handleAdminGenerateSettlement` and `handleAdminMarkSettlementPaid` to Firestore transactions, stamping `settlementId` atomically onto each settled `adminOrders/{id}` with `updateTime` preconditions and rejecting duplicate `PAID` marks (`409`).
5. **BUG-05 (HIGH — Kitchen Role Escalation):**
   - `src/worker.js`: Restricted `role === 'kitchen'` in `handleOrderStatus` to `PREPARING` and `READY_FOR_PICKUP` only (`403` on `ACCEPTED`/`REJECTED`).
6. **BUG-06 (HIGH — Non-Transactional Manual Rider Assignment & Legacy Job Coords):**
   - `src/worker.js`: Converted `handleAdminAssignRider` to a Firestore transaction blocking assignment on terminal/in-flight orders; passed restaurant coords/phone to `buildRiderJobDoc` on `READY_FOR_PICKUP` and `handleAdminSyncRiderJobs`.
7. **BUG-07 (HIGH — Map Popup XSS):**
   - `public/js/map-view.js`: Escaped `pt.label` with `escapeHtml()` before Leaflet `bindPopup()`.
8. **BUG-08 (HIGH — Concurrent Cron/Admin Duplicate SLA Alerts):**
   - `src/worker.js`: Locked each overdue order transactionally with `{ updateTime }` in `checkUnacceptedOrdersAndAlert`.
9. **BUG-09 (MEDIUM — Cross-Portal SW Cache Deletion):**
   - `public/sw*.js`: Scoped each Service Worker's cache cleanup strictly to its own portal prefix (`swadzy-customer-`, `swadzy-restaurant-`, `swadzy-kitchen-`, `swadzy-rider-`) and bumped cache version to `v4.1.1`.
10. **BUG-10 (MEDIUM — Kitchen KDS FCM Logout Leak):**
    - `public/js/app-kitchen.js`: Wired `enableFcmPushNotifications` and `unregisterFcmPushToken()` on logout.
11. **BUG-11 (MEDIUM — Daily Report Invalid Calendar Dates & Refunded Delivered Orders):**
    - `src/reports.js`: Validated real calendar dates in `normalizeReportDateIst()` (rejects `2026-02-31`), tracked `refundedOrders`/`refundedAmountPaise`, and excluded refunded orders from net COD cash collected.
12. **BUG-12 (MEDIUM — Double-Tap Protection):**
    - `public/js/app-admin.js` & `public/js/app-customer.js`: Added button disable locks on async admin actions and customer address/support forms.

---

# Swadzy V4.1.0 — Phase 2 Upgrades Changelog

## Phase 2 Implemented Upgrades (100% Free Tier — Zero Paid Services, Zero New Dependencies)
1. **Free FCM Push Notifications for Customer, Restaurant, Rider & Super Admin:**
   - Added `src/fcm.js` using FCM HTTP v1 API with the existing Firebase Service Account OAuth2 token (expanded OAuth scope to include `https://www.googleapis.com/auth/firebase.messaging` — 100% free on Spark Plan).
   - Added `GET /api/push/config`, `POST /api/push/register`, `POST /api/push/unregister` storing device tokens in Worker-only `push_tokens/{uid}` (locked in `firestore.rules`) with automatic pruning of unregistered/dead tokens.
   - Added `push` and `notificationclick` listeners to all 4 Service Workers (`sw.js`, `sw-restaurant.js`, `sw-kitchen.js`, `sw-rider.js`).
   - Upgraded `public/js/notifications.js`, `app-customer.js`, `app-restaurant.js`, `app-rider.js`, and `app-admin.js` with FCM opt-in registration, foreground message handling, and token cleanup on logout.
   - Wired server push triggers across order creation (customer + restaurant/staff), status updates (customer + online/assigned riders), manual rider assignment, pickup, delivery, cancellation, kitchen delay, and admin broadcasts.
2. **Unaccepted Order Admin Alert (SLA Watchdog):**
   - Added configurable `restaurantAcceptTimeoutMins` (default `5` min, range `1–60`) in Super Admin -> Automation & Settings.
   - Added `checkUnacceptedOrdersAndAlert()` in `src/worker.js` invoked automatically every 2 minutes via free Cloudflare Worker Cron Trigger (`wrangler.toml`: `crons = ["*/2 * * * *"]`) AND on-demand via `POST /api/admin/alerts/check-unaccepted`.
   - Alerts Super Admin **once per overdue order** (`adminTimeoutAlerted: true`) via Firestore notification, audit log, FCM push, and a live red SLA Alert Banner on the Admin Overview with 1-tap `Call Restaurant`.
3. **Admin Daily Financial Report (IST):**
   - Added `src/reports.js` (`buildDailyReport`) computing exact integer-paise IST daily totals: Delivered Sales (GMV), Commission, Hidden Markup Margin, Platform Revenue, Rider COD Collected / Deposited / Outstanding Cash Holding, Rider Earnings, and Per-Restaurant Net Payouts (Settled vs Unsettled).
   - Added `POST /api/admin/reports/daily` and full interactive Daily Report UI in Super Admin -> Finance & Settlements with Date Picker and CSV Export.
4. **All Phase 1 Fixes & Hard Rules Preserved:**
   - Online Payment remains visible but disabled (`Abhi available nahi`), COD default, Razorpay server-gated via `ENABLE_ONLINE_PAYMENT` (OFF by default).
   - Atomic `handleOrderCreate`, `null`-safe GPS + Option B mandatory radius check, cancel/reject single-restore, anti-lockout login rate limiting, 4 installable PWAs, Live Maps, and Call buttons all remain intact.

---

## V4.0.4 Complete Phase 1 Fixes (Addressed All Missing Items & `npm test` Hang)
- **Fixed `npm test` Hang (`public/js/demo-store.js`):** Guarded `new BroadcastChannel(...)` with `typeof window !== 'undefined'` so Node.js test processes exit immediately after passing without hanging.
- **Restored Live Rider Tracking Map & Rider App Delivery Map (`public/js/map-view.js`, `public/js/app-customer.js`, `public/js/app-rider.js`, `public/css/portals.css`):** Free open-source OpenStreetMap + Leaflet live maps showing Restaurant, Live Rider GPS, and Customer Drop pins + route polyline + 1-tap OSM Navigate link (zero paid API keys, zero npm packages).
- **Restored Customer ↔ Rider Call Buttons (`src/worker.js`, `public/js/app-customer.js`, `public/js/app-rider.js`):** Added Checkout Contact Phone field, Worker-side `assignedRiderName`/`assignedRiderPhone` and `customerPhone`/`restaurantPhone` sync (cleared on rider release), active-order `Call Rider` button for customers, and `Call Customer` + `Call Restaurant` buttons for riders.
- **Restored 4 Separate Installable PWAs (`public/manifest*.webmanifest`, `public/sw*.js`, `public/restaurant.html`, `public/kitchen.html`, `public/rider.html`, `public/js/ui-utils.js`):** Dedicated manifests (`id`, `start_url`) and service workers for Customer, Restaurant Partner, Kitchen KDS, and Rider apps.
- **Added `tests/v4.0.3-update.test.mjs` (10 tests):** Covers 4 PWAs, Node-safe no-hang imports, Call buttons, Map helpers, and Worker phone/coord sync (total **51 automated Node tests** across 5 test files).

# Swadzy V4.0.4 — Phase 1 Bug-Fix Changelog

## Phase 1 Changes (No Phase 2 Upgrades Started Yet)
1. **Online Payment Hard Rule (`src/razorpay.js`, `src/worker.js`, `public/js/app-customer.js`, `.env.example`):**
   - Added single server-side switch `ENABLE_ONLINE_PAYMENT` (OFF by default).
   - While OFF, `handleOrderCreate`, `handleRazorpayCreateOrder`, `handleRazorpayVerify`, `handleRazorpayWebhook`, and Razorpay refunds reject all online payment actions with `"Online Payment abhi available nahi hai. Kripya Cash on Delivery (COD) chunein."`, even if Razorpay keys exist in Worker secrets.
   - Checkout keeps **Online Payment — Abhi available nahi** visible but disabled; **Cash on Delivery (COD)** is default.
   - Existing Razorpay integration code preserved untouched for future activation.
2. **Bug 1 — Atomic Transactional `handleOrderCreate` (`src/worker.js`):**
   - Wrapped order creation, wallet deduction, stock decrement, coupon increment, `orderCount` increment, and `order_idempotency` write inside a single Firestore read-write transaction with `updateTime`/`exists:false` preconditions and up to 3 safe retries on `409` contention.
3. **Bug 2 — Missing `lat`/`lng` `(0,0)` Fix + Option B Mandatory GPS (`src/pricing.js`, `src/worker.js`, `public/js/geo-utils.js`):**
   - Added `parseOptionalCoord()` treating `null`, `undefined`, `""`, booleans, and invalid values as `null` ("no location") instead of `0` (~9127 km bug).
   - Implemented **Option B**: when a restaurant has `deliveryRadiusKm > 0` and valid restaurant coordinates, customer GPS capture is required before order placement.
4. **Bug 3 — Removed Hardcoded Default & Cleared Stale Coords (`public/js/app-customer.js`):**
   - Removed the hardcoded Govindgarh default address (`Ward 09, Main Road` / `24.5385, 81.3070`).
   - Editing delivery address text in Checkout or Profile automatically clears old `lat`/`lng` and prompts for GPS recapture.
   - Adding a new saved address in Profile no longer copies coordinates from the previous address.
5. **Bug 4 — Single-Restore on Cancel & Reject (`src/worker.js`):**
   - Added `buildOrderRestorationWrites()` inside `handleOrderCancel` and `handleOrderStatus` (`REJECTED`) transactions to restore item `stock` (and re-enable depleted availability), coupon `usedCount`/`spentPaise`, customer `orderCount`, and `walletUsedPaise` **strictly once** (`inventoryRestored: true`).
6. **Bug 5 — Anti-Lockout Login Rate Limiting (`src/worker.js`):**
   - Replaced global per-email lockout with **per-(IP + email)** lockout (5 failures -> 15 min) + **per-IP** rate limit (20 failures -> 15 min) using Cloudflare's `CF-Connecting-IP`, preserving brute-force protection while preventing external attackers from locking out the real Admin.
7. **Bug 6 — Node Test `window is not defined` Fix (`public/js/firebase-config.js`, `public/js/firebase-config.example.js`, `public/js/demo-store.js`):**
   - Guarded browser-only `window` references with `typeof window !== 'undefined'`.
8. **Regression Tests (`tests/phase1-fixes.test.mjs`, `tests/v4.test.mjs`, `package.json`):**
   - Added regression tests covering all 6 bugs and the Online Payment Hard Rule.

---

# Swadzy V4.0.3 — Changelog

## Summary of Implemented Updates
Built directly on the existing audited Swadzy V4.0 codebase while preserving all working workflows, Firebase config, security rules, and backward compatibility with stored records.

### Task 1 — Clear Item Quantity Visibility (`public/js/app-customer.js`, `public/css/portals.css`)
- Replaced `Add +` immediately upon first add with an accessible quantity stepper `[ − ] 1 [ + ]` on both restaurant menu cards and dish search cards.
- Added per-variant inline quantity steppers (e.g., `Half (₹100) [ − ] 1 [ + ]`, `Full (₹176) [ − ] 1 [ + ]`) plus `+ Variant` so different variants stay cleanly separated and individually editable.
- Pressing `+` increments by 1; pressing `−` decrements by 1; reaching `0` removes the item/variant from cart and restores `Add +`.
- Quantity, subtotals, charges, discounts, and totals remain synchronized across menu, dish search, sticky cart bar, cart, checkout, and order summary.

### Task 2 — Fixed Half / Full Final Variant Pricing (`src/pricing.js`, `src/worker.js`, `public/js/pricing-utils.js`, `public/js/app-customer.js`, `public/js/app-restaurant.js`, `public/js/demo-store.js`)
- Replaced additive variant delta math with **absolute/final variant unit pricing** (`basePricePaise` / `pricePaise`, `priceMode: 'ABSOLUTE'`).
- Fixed the Shahi Paneer bug: selecting Half (`₹100`) charges `₹100` (not `₹276`); selecting Full (`₹176`) charges `₹176` (not `₹336`); 2 Half = `₹200`; 2 Full = `₹352`.
- Removed misleading `+₹` prefixes from variants in the customization popup (`Half — ₹100`, `Full — ₹176`); kept `+₹` exclusively for genuine Optional Add-Ons; added quantity stepper inside the customization popup with live total updates.
- Preserved backward compatibility for legacy Firestore items where owners previously saved final prices in `priceDeltaPaise`.
- Updated Restaurant Partner Menu form labels and edit serialization so variant fields clearly represent final base prices per variant.

### Task 3 — 10% Markup Nearest-Price-Point Rounding (`src/pricing.js`, `src/worker.js`, `public/js/app-admin.js`)
- Implemented `computeSellingPriceDetails()` using pure integer paise arithmetic with deterministic half-up tie-breaking and a never-below-base guard.
- Implemented 3 configurable, mathematically invariant (`actualMarkupPaise === sellingPricePaise - basePricePaise`) rounding modes:
  1. `NEAREST_PRICE_POINT` (default ₹10 step: e.g., Base `₹1` → Final `₹10` / `₹9` markup; Base `₹50` → `₹60` / `₹10`; Base `₹100` → `₹110` / `₹10`; Base `₹160` → `₹180` / `₹20`).
  2. `CHARM_9_MARKUP` (snaps 10% markup to nearest ₹10 tier minus ₹1: `₹9, ₹19, ₹29, ₹39, ₹49` — e.g., Base `₹1` → `₹10` (+`₹9`), Base `₹100` → `₹109` (+`₹9`), Base `₹200` → `₹219` (+`₹19`), Base `₹300` → `₹329` (+`₹29`), Base `₹400` → `₹439` (+`₹39`), Base `₹500` → `₹549` (+`₹49`)).
  3. `EXACT` (exact percentage without rounding: e.g., Base `₹160` → `₹176` / `₹16` markup).
- Stored `basePricePaise`, `markupBps`, `actualMarkupPaise`, and `pricePaise` separately on `menuItems` and each variant without overwriting original restaurant base prices in `restaurantMenuItems`.
- Added Markup Price-Point Rule (`NEAREST_PRICE_POINT` vs `EXACT`) and Step (INR) controls in Super Admin Global Settings, with automatic repricing (`recalculateMenuItemsForRestaurants`) whenever Admin updates restaurant markup or global markup settings.

### Task 4 — Upgraded Dish Search Result Cards (`public/js/app-customer.js`, `public/css/portals.css`)
- Added rich visual **Dishes matching "<query>"** search cards (Zomato-inspired visual hierarchy with 100% Swadzy branding, colors & typography) whenever a customer searches for a dish.
- Each card shows: prominent `16:9` dish photo (with graceful Swadzy fallback when missing — never broken icons or unrelated restaurant photos), Veg/Non-Veg mark, Dish name & price pill, Favourite toggle, Restaurant name, Rating badge (when available), Delivery time & Haversine distance (when valid coordinates exist), real valid Offer/Coupon line (only when active), and live `Add +` / `[ − ] 1 [ + ]` quantity stepper.
- Multiple restaurants selling the same dish appear as separate cards; unavailable/out-of-stock/inactive dishes and restaurants are excluded; tapping a card opens that restaurant and scrolls to + highlights the dish.

### Tests & Tooling (`tests/v4.3.test.mjs`, `tests/stage1.test.mjs`, `package.json`, `public/sw.js`)
- Added `tests/v4.3.test.mjs` covering Tasks 1–5; updated `tests/stage1.test.mjs` Unit 3 to absolute variant schema; bumped Service Worker cache to `swadzy-static-v4.0.3-verified`.
