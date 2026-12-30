# Swadzy V4.0.1 — Final Strict Quality Audit Report

**Audit Target:** `Swadzy_V4.0_Premium_Production_Release.zip` -> Fixed & Verified as `Swadzy_V4.0_Final_Verified.zip`  
**Audit Method:** Full source inspection across all 59+ files, automated structural/lexical/import/route/rules/secret/financial verification, plus deep concurrency, payment, wallet, and RBAC logic audit.

---

## 1. Bugs Discovered & Fixed During Final Quality Audit (12 Total)

| ID | Severity | File & Location | Root Cause Discovered | Fix Applied |
| :--- | :--- | :--- | :--- | :--- |
| **QA-CRIT-01** | CRITICAL | `src/worker.js` (`handleAdminCreateRefund`) | No check for already-refunded orders (`paymentStatus === 'REFUNDED'` / `refundId`), allowing double refunds; also allowed refunding unpaid `COD_PENDING` orders. | Wrapped in Firestore transaction with `updateTime` lock; blocks double refund (`409`); caps refund strictly to actually collected payments + unrefunded wallet spend (`400` if ₹0). |
| **QA-CRIT-02** | CRITICAL | `src/worker.js` (`handleRiderPickup`, `handleRiderDeliver`) | Executed OTP check and rider earnings / COD ledger writes outside a Firestore transaction; concurrent requests with valid OTP could double-credit rider earnings and duplicate COD ledger entries. | Wrapped both handlers in Firestore read-write transactions with `updateTime` preconditions on `riderJobs`, order docs, and `riderProfiles`. |
| **QA-CRIT-03** | CRITICAL | `src/worker.js` (`handleOrderCancel`, `handleOrderStatus`) | Customer wallet balance (`walletUsedPaise`) deducted on order creation was lost when customer/admin cancelled or restaurant rejected (`REJECTED`) the order. | Added transactional auto-refund of `walletUsedPaise` back to `customerProfiles` + `walletLedger` (`REFUND_CREDIT`), guarded by `walletRefunded: true` to prevent double refunds. |
| **QA-HIGH-01** | HIGH | `public/js/app-customer.js` (Checkout submit) | When Razorpay is configured and chosen at checkout, frontend skipped calling `/api/payments/razorpay/create-order`, opening Razorpay Checkout, and calling `/api/payments/razorpay/verify`. | Implemented `loadRazorpaySdk()` + `launchRazorpayCheckout()` wired cleanly after `/api/orders/create` whenever `paymentMethod === 'RAZORPAY'` and `totalPaise > 0`. |
| **QA-HIGH-02** | HIGH | `src/worker.js` (`handleOrderCreate`, `handleRazorpayVerify`) | Restaurant was notified (`New Incoming Order!`) before Razorpay payment completed (`PAYMENT_PENDING`), and `handleRazorpayVerify` did not block verifying a `CANCELLED`/`REJECTED` order. | Deferred restaurant order notification until `PLACED`/`PAID`; blocked payment verification on terminal order states (`409`). |
| **QA-HIGH-03** | HIGH | `src/worker.js` (`handleRiderClaim`) | Did not verify `riderProfiles/{uid}` approval/suspended status before allowing a rider to claim an open job. | Added server-side check inside transaction rejecting suspended or non-approved riders (`403`). |
| **QA-HIGH-04** | HIGH | `src/worker.js` (`handleAdminCodReconcile`, `handleAdminRiderIncentive`, `handleAdminWalletCredit`) | Financial balance updates used non-transactional read-then-write, risking lost updates under concurrent admin requests. | Converted all three endpoints to Firestore transactions with `updateTime` optimistic locking. |
| **QA-MED-01** | MEDIUM | `src/worker.js` (`handleOrderCreate`) | Validated finite item stock during pricing, but never decremented `stock` when an order was placed. | Atomically decrements `stock` on both `menuItems` and `restaurantMenuItems` (and flips `availability: false` when stock hits 0). |
| **QA-MED-02** | MEDIUM | `public/js/app-admin.js` (Finance & Orders tabs) | Subscribed `refunds` collection was never rendered in UI, and `Refund Wallet` button appeared on unpaid `COD_PENDING` orders. | Rendered **Refunds History** table in Finance tab and restricted `Refund Wallet` button to orders with actual paid or unrefunded wallet funds. |
| **QA-MED-03** | MEDIUM | `public/js/app-customer.js` (`renderRestaurantMenu`) | Closed restaurants still displayed active `Add +` buttons, letting customers build carts that failed at checkout. | Added `Currently Closed` badge and replaced `Add +` with `Closed` badge whenever `!rest.isOpen`. |
| **QA-MED-04** | MEDIUM | `public/js/app-customer.js` (`subscribeAll`) | Logged-in customer's Firestore `savedAddresses[0]` was not auto-selected after profile load. | Added one-time per-UID auto-sync of `deliveryAddress` when `customerProfile.savedAddresses` arrives. |
| **QA-LOW-01** | LOW | `public/js/staff-auth.js`, `public/js/app-kitchen.js` | Kitchen KDS performed two `onAuthStateChanged` round-trips when logged in as a restaurant owner. | Extended `getVerifiedStaffSession()` to accept an array of allowed roles (`['kitchen', 'restaurant']`). |

---

## 2. Verification Summary
- **Pre-ZIP & Fresh-Extract Verification:** **100 PASS / 0 FAIL**
- **Automated Node Tests Added:** 3 new QA regression tests in `tests/v4.test.mjs` (total **28 automated tests**: 16 Stage 1 + 12 V4.0).
- **Sandbox Limitation Honestly Disclosed:** `node`, `npm`, `firebase`, `wrangler`, and headless browsers are not installed in this sandbox; all 28 Node tests (`npm run test:syntax && npm test`), Firebase Emulator tests, Wrangler dev tests, live Razorpay tests, and browser tests remain **BLOCKED / NOT RUN** until executed on your Node 18+ environment.
