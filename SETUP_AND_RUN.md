# Swadzy V3.5.2 (Stage 1 Bug-Fixed) — Setup, Test & Deployment Guide

## Prerequisites
- **Node.js** `>= 18.17.0` (includes WebCrypto & built-in `fetch`)
- **Cloudflare Wrangler CLI** (`npx wrangler`) for local Worker dev and deployment
- **Firebase CLI** (`npx firebase-tools`) for deploying `firestore.rules` / `firestore.indexes.json` or running Firebase Emulators

## 1. Local Automated Tests (Zero External Dependencies)
Extract `Swadzy_V3.5.2_BugFixed.zip`, open a terminal in the project root, and run:

```bash
# 1. Syntax-check every JS / MJS file with Node
npm run test:syntax

# 2. Run the full 16-test Stage 1 unit + Worker integration test suite
npm test
```

No `npm install` is required because the project uses zero external runtime npm dependencies.

## 2. Configure Secrets (Never Commit Real Secrets)
Copy `.env.example` to `.dev.vars` for local Wrangler testing (add `.dev.vars` to `.gitignore` if using Git):

1. Download your Firebase Service Account JSON from **Firebase Console -> Project Settings -> Service Accounts -> Generate new private key**.
2. Generate your Super Admin PBKDF2 password hash:
   ```bash
   node scripts/hash-password.mjs "YourStrongPassword123!"
   ```
3. For **local dev** (`.dev.vars`), set:
   - `FIREBASE_SERVICE_ACCOUNT_JSON`
   - `SUPERADMIN_EMAIL`
   - `SUPERADMIN_PASSWORD_HASH`
4. For **Cloudflare production**, set secrets securely via Wrangler:
   ```bash
   npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON
   npx wrangler secret put SUPERADMIN_EMAIL
   npx wrangler secret put SUPERADMIN_PASSWORD_HASH
   ```

## 3. Firebase Web Client Config
- `public/js/firebase-config.js` retains the existing public Firebase Web app settings (`swadzy-food-delivery`).
- If deploying to a different Firebase project, copy `public/js/firebase-config.example.js` over `public/js/firebase-config.js` and fill in your project's public Web SDK identifiers, or inject `window.__SWADZY_FIREBASE_CONFIG__`.

## 4. Deploy Firestore Rules & Indexes (Before Production Testing)
**Do not deploy directly to production without taking a Firestore backup first.**
1. Open **Firebase Console -> Firestore Database -> Rules**, paste the updated `firestore.rules`, and click **Publish** (or run `firebase deploy --only firestore:rules`).
2. Deploy indexes if not already present: `firebase deploy --only firestore:indexes`.

## 5. Run Locally
```bash
# Start local Cloudflare Worker + static portals on http://127.0.0.1:8787
npm run dev
```
Optional Firebase Emulator mode (append `?emulator=1` in browser URL):
```bash
firebase emulators:start --only auth,firestore
```

## 6. Deploy Worker to Cloudflare
```bash
npm run deploy
```
Verify `/api/health` returns `{"ok":true,"version":"3.5.2-bugfixed"}`.
