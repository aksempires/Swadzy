# SWADZY V5.0.0 — Installation, Configuration & Deployment Guide

## 1. Prerequisites
- **Node.js >= 18.17.0** (for running automated tests and Wrangler CLI)
- **Firebase Project** (Spark Free Plan works out-of-the-box for Google Auth, Email/Password Auth, Firestore, and FCM Web Push)
- **Cloudflare Account** (Free Workers tier: 100,000 requests/day + Cron trigger)

## 2. Local Installation & Automated Testing
```bash
# 1. Extract Swadzy_V5.0.0_Complete_Production.zip
# 2. Verify syntax across all 45 JS/MJS files
npm run test:syntax

# 3. Run all 14 automated test suites (121 test cases total)
npm test

# 4. Run local dev server (requires .dev.vars copied from .env.example)
npm run dev
```

## 3. Firebase Console Setup Checklist
1. **Authentication -> Sign-in method:**
   - Enable **Google** (set Project Support Email).
   - Enable **Email/Password** (leave passwordless link disabled).
   - *(Optional — requires Firebase Blaze Plan)* Enable **Phone** if you want SMS OTP login in the Mobile OTP tab. Without Blaze, Google & Email/Password work 100% free.
2. **Authentication -> Settings -> Authorized domains:**
   - Add your Cloudflare Worker domain (`swadzy.empiresaks.workers.dev`) and any custom domain.
3. **Authentication -> Settings -> User account linking:**
   - Keep **"Prevent creation of multiple accounts with the same email address"** enabled.
4. **Firestore Database -> Rules & Indexes:**
   - Publish `firestore.rules` and deploy composite indexes from `firestore.indexes.json`.

## 4. Cloudflare Worker Secrets & Deployment
Set secrets via Cloudflare Dashboard (**Workers & Pages -> swadzy -> Settings -> Variables and Secrets**) or CLI:
```bash
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON
npx wrangler secret put SUPERADMIN_EMAIL
npx wrangler secret put SUPERADMIN_PASSWORD_HASH
# Optional (Free FCM Web Push):
npx wrangler secret put FCM_VAPID_KEY
```
Deploy Worker + Static Assets:
```bash
npx wrangler deploy
```
Verify live health endpoint: `GET https://<your-domain>/api/health` -> should return `"version": "5.0.0"`.

## 5. External Credentials & Honest Limitations Disclosure
| Feature | Requirement | Default State |
| :--- | :--- | :--- |
| **Google Auth & Email/Password Verification** | Firebase Spark Plan (Free) | Ready & Active |
| **Cash on Delivery (COD)** | Built-in | Active by default |
| **Online Payment (Razorpay UPI/Cards)** | `ENABLE_ONLINE_PAYMENT="true"` + `RAZORPAY_KEY_ID` + `RAZORPAY_KEY_SECRET` + `RAZORPAY_WEBHOOK_SECRET` | Disabled by default until real keys are configured |
| **Mobile SMS OTP Login** | Firebase Blaze Plan + Phone Auth enabled in Firebase Console | Wired to real Firebase `signInWithPhoneNumber`; never uses fake OTP |
| **Automatic Bank Payouts** | Separate RazorpayX Payouts API + KYC approval | Not claimed operational; settlements & rider payouts are tracked & marked paid manually with UTR/UPI references |
| **High-Volume Media Storage** | Optional Cloudflare R2 bucket (`MEDIA_BUCKET` in `wrangler.toml`) | Uses free Firestore `mediaAssets` (< 260 KB compressed images) by default |
