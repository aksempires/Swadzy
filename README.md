# SWADZY — Food Delivery Platform (Customer App Swiggy-Inspired UI Modernization)

SWADZY is a serverless, mobile-first food delivery ecosystem built on **Cloudflare Workers + Static Assets** and **Firebase (Auth, Firestore, FCM)**.

## Portals
- **Customer App (`Swazy`):** `/index.html` (Modernized Swiggy-inspired UI — customer-scoped)
- **Restaurant Partner (`Swadzy Restaurant Partner`):** `/restaurant.html` (Protected — untouched)
- **Kitchen KDS (`Swadzy Dinning Partner`):** `/kitchen.html` (Protected — untouched)
- **Delivery Partner (`Swadzy Delivery Partner`):** `/rider.html` (Protected — untouched)
- **Super Admin Console:** `/admin.html` (Protected — untouched)

## Prerequisites
- **Node.js >= 18.17.0** (zero external npm runtime dependencies required for tests)
- **Cloudflare Wrangler** (`npx wrangler`) for local dev & deployment
- **Firebase Project** (Spark Free Plan supported for Google Auth, Email/Password Auth, Firestore & FCM)

## Local Setup & Environment Configuration
1. Extract the ZIP archive into a clean folder.
2. Copy `.env.example` to `.dev.vars` (for local Wrangler dev) and fill in your Firebase Service Account JSON and Super Admin credentials. Never commit `.dev.vars` or private keys.
3. Publish `firestore.rules` and `firestore.indexes.json` in Firebase Console.

## Commands (Run on Node.js >= 18.17.0)
```bash
# Check Node & npm versions
node -v
npm -v

# Syntax verification across all src/, public/js/, public/sw*.js, scripts/, tests/
npm run test:syntax

# Run all 14 automated test suites (121 test cases)
npm test

# Run local Cloudflare Worker dev server (port 8787)
npm run dev

# Production deploy to Cloudflare Workers (also serves ./public static assets)
npm run deploy
```

See `API_DOCUMENTATION.md`, `DATABASE_SCHEMA.md`, `DEPLOYMENT_AND_SETUP.md`, `CHANGELOG.md`, and `TEST_REPORT.md` for full technical details.
