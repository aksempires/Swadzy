# Swadzy V4.0 — Cloudflare Worker & Razorpay Setup Guide

## 1. Generate Super Admin Password Hash
```bash
node scripts/hash-password.mjs "YourStrongAdminPassword#2026"
```

## 2. Set Required Worker Secrets
```bash
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON
npx wrangler secret put SUPERADMIN_EMAIL
npx wrangler secret put SUPERADMIN_PASSWORD_HASH
```
For local development (`npm run dev`), copy `.env.example` to `.dev.vars` and fill in the same variables (never commit `.dev.vars`).

## 3. Optional: Enable Razorpay Online Payments (Currently NOT VERIFIED)
Online payment is cleanly disabled until you configure valid Razorpay credentials:
```bash
npx wrangler secret put RAZORPAY_KEY_ID
npx wrangler secret put RAZORPAY_KEY_SECRET
npx wrangler secret put RAZORPAY_WEBHOOK_SECRET
```
In Razorpay Dashboard -> **Settings -> Webhooks**, add:
- URL: `https://<your-worker-domain>/api/payments/razorpay/webhook`
- Events: `payment.captured`, `payment.failed`
- Secret: identical to `RAZORPAY_WEBHOOK_SECRET`

Verify `/api/payments/config` returns `"razorpayEnabled": true`, then run end-to-end test payments in Razorpay Test Mode before switching to Live keys.

## 4. Deploy Worker
```bash
npx wrangler deploy
```
