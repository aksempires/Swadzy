# Swadzy V4.0 — Security Audit Report

## Security Posture
All Stage 1 security fixes were retained verbatim and extended across every new V4.0 collection and API endpoint. No Firestore rule, JWT check, OTP check, or authorization guard was weakened.

## Controls Verified in Code
1. **Authentication & Session Revocation:**
   - Firebase RS256 ID token verification checks `alg === 'RS256'`, `kid`, `aud`, `iss`, `sub`, `iat`, `exp`, and RSA signature against Google JWKS.
   - Staff roles (`superadmin`, `restaurant`, `kitchen`, `rider`) are validated on every request against `staff_sessions/{uid}` (`disabled != true` and `sessionVersion` match).
   - Every login attempt (success or failure) is logged to `loginHistory` with email + IP rate limiting (`429` lockout).
2. **Role-Based Access Control (RBAC):**
   - Customers cannot self-credit `walletBalancePaise` or `orderCount` (`/api/customer/profile` preserves server-stored wallet & counts; Firestore denies direct client writes).
   - Kitchen staff (`role: 'kitchen'`) can update kitchen order statuses/priority/delays for their own `restaurantId`, but are blocked (`403`) from menu edits, restaurant profile edits, and admin endpoints.
   - Restaurant owners are scoped strictly to `claims.restaurantId` on menu save/delete, profile updates, order status updates, and staff management.
3. **Financial & Payment Integrity:**
   - 100% integer paise calculations server-side (`src/pricing.js`): client-supplied prices, totals, discounts, wallet balances, and payment statuses are ignored.
   - Razorpay payment and webhook verification use WebCrypto `HMAC-SHA256` with constant-time comparison; frontend payment success is never trusted without server verification.
   - Razorpay remains disabled until `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` are configured in Worker secrets.
4. **OTP, Idempotency & Concurrency:**
   - Pickup & Delivery OTPs generated via `crypto.getRandomValues` rejection sampling, fail closed on missing/expired/used/locked OTPs, max 5 attempts (`429`), 6-hour TTL, single-use flags.
   - Order creation enforces atomic `order_idempotency/{sha256(uid:key)}` deduplication.
   - Rider claim, reject, order status, and cancel execute inside Firestore read-write transactions with optimistic concurrency (`updateTime`).
5. **Secret Hygiene:**
   - Zero private keys, service accounts, Razorpay secrets, or real password hashes exist in the ZIP.
   - Valid public Firebase Web client configuration in `public/js/firebase-config.js` is preserved per owner instruction, alongside safe templates (`.env.example`, `public/js/firebase-config.example.js`).

## External Verification Required
- Live Firebase Emulator rules evaluation (`firebase emulators:start`) and live Razorpay sandbox credential/webhook testing could not be executed inside the sandbox and are marked **NOT VERIFIED** until tested with authorized credentials.
