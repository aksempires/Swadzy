# Swadzy V4.0 — Setup & Deployment Guide

## Prerequisites
- Node.js `>= 18.17.0`
- Cloudflare Wrangler (`npx wrangler`)
- Firebase CLI (`npx firebase-tools`)

## 1. Run Full Automated Test Suite Locally (Stage 1 + V4.0)
```bash
npm run test:syntax
npm test
```
Expected: 16 Stage 1 tests + 9 V4.0 tests = **25 tests PASS**.

## 2. Configure Secrets & Services
- Follow **`FIREBASE_SETUP.md`** to publish `firestore.rules`, `firestore.indexes.json`, and generate your Service Account JSON.
- Follow **`CLOUDFLARE_SETUP.md`** to configure Worker secrets (`FIREBASE_SERVICE_ACCOUNT_JSON`, `SUPERADMIN_EMAIL`, `SUPERADMIN_PASSWORD_HASH`, and optional `RAZORPAY_*` keys) and run locally via `npm run dev`.

## 3. Deploy to Staging / Production (Only After Testing)
1. Back up Firestore first (see `MIGRATION_AND_ROLLBACK.md`).
2. Publish `firestore.rules` and `firestore.indexes.json`.
3. Deploy Cloudflare Worker: `npm run deploy`.
4. Verify `GET /api/health` returns `{"ok":true,"version":"4.0.0","razorpayEnabled":false}` (or `true` if Razorpay keys are configured).
