# Migration & Rollback Notes — Swadzy V3.5.2 Stage 1 Bug-Fixed

## Schema Compatibility
All Stage 1 fixes are **backward-compatible** with existing V3.5.2 Firestore documents. No destructive migration is required.

### Additive Fields & Collections
1. **`order_idempotency/{hash}`** (new internal collection, Worker-only): Stores `{ customerUid, orderId, totalPaise, createdAt }` to prevent duplicate orders on retries.
2. **`customerOrders/{orderId}` & `restaurantOrders/{orderId}`** (additive OTP fields on newly created orders):
   - `deliveryOtpExpiresAtMs`, `deliveryOtpAttempts`, `deliveryOtpUsed`
   - `pickupOtpExpiresAtMs`, `pickupOtpAttempts`, `pickupOtpUsed`
   - **Legacy orders created before this release:** Still verify `pickupOtp` / `deliveryOtp` strictly (fail closed if missing) and treat absent `ExpiresAtMs` as non-expired while enforcing the 5-attempt lockout and single-use flag.
3. **`coupons/{code}`** (unified schema):
   - New saves write `{ couponId, code, discountType, discountValue, minimumOrderPaise, maxDiscountPaise, active, usageLimit, usedCount, updatedAt }`.
   - Legacy documents with `{ type, valuePaise, minOrderPaise }` are automatically normalized on read by both Worker and frontend.
4. **`auditLogs/{logId}`** (now actively populated by Admin Worker endpoints and readable by Super Admin via updated `firestore.rules`).

## Required Config Deployment Order
1. Take a Firestore export/backup from Firebase Console.
2. Publish updated `firestore.rules` (adds `order_idempotency`, `auditLogs`, `riderLocations` rules, locks `reviews` direct writes, tightens `supportTickets`).
3. Deploy updated Cloudflare Worker (`npx wrangler deploy`).
4. Hard-reload or wait for Service Worker cache update (`swadzy-static-v3.5.2-bugfixed`).

## Rollback Plan
1. **Cloudflare Worker:** Cloudflare Dashboard -> Workers & Pages -> `swadzy` -> Deployments -> Rollback to previous V3.5.2 deployment.
2. **Firestore Rules:** Firebase Console -> Firestore Database -> Rules -> History -> Restore previous rule revision and Publish.
