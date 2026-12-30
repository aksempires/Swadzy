# Swadzy V4.0 — Database Migration & Rollback Plan

## Backward Compatibility
Swadzy V4.0 is **100% additive and backward-compatible** with Stage 1 V3.5.2 Firestore data. Existing restaurants, menu items, orders, coupons, riders, and staff sessions continue working without destructive migrations.

## New Collections Created Automatically on Use
- `customerProfiles/{uid}` — saved addresses, favorites, wallet balance, order count
- `walletLedger/{entryId}` — immutable credit/debit ledger for customer wallet
- `notifications/{notifId}` — persistent in-app alerts for customers, restaurants, riders, admins
- `settlements/{settlementId}` — restaurant payout statements & PAID tracking
- `codLedger/{entryId}` — rider COD cash collection & deposit reconciliation ledger
- `restaurantStaff/{staffUid}` — restaurant kitchen/manager staff records
- `payments/{paymentId}` & `refunds/{refundId}` — payment gateway & refund audit trail
- `loginHistory/{entryId}` — staff login audit trail
- `categories/{categoryId}`, `serviceZones/{zoneId}` — content & multi-city zone catalogs

## Recommended Upgrade Sequence
1. **Backup Firestore:** Export all collections via Firebase Console / `gcloud firestore export`.
2. **Deploy Rules & Indexes:** Publish `firestore.rules` and `firestore.indexes.json` first so new V4 collections are protected before traffic arrives.
3. **Deploy Worker:** Run `npx wrangler deploy`.
4. **Verify Health:** Check `GET /api/health` (`version: "4.0.0"`) and test Customer, Restaurant, KDS, Rider, and Admin logins.

## Rollback Plan (Zero Data Loss)
1. **Cloudflare Worker:** Cloudflare Dashboard -> Workers & Pages -> `swadzy` -> Deployments -> Rollback to Stage 1 deployment.
2. **Firestore Rules:** Firebase Console -> Firestore -> Rules -> History -> Restore Stage 1 rule revision and Publish.
3. Additive V4 collections remain harmlessly untouched if rolled back.
