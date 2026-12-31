# Swadzy V4.0.3 — Verification & Test Report

**Deliverable Package:** `Swadzy_V4.0.3_Updated_Complete.zip`  
**Production Target:** `https://swadzy.empiresaks.workers.dev/`  
**Sandbox Environment:** Python 3 (JSON, HTMLParser, `tinycss2`, lexical JS/MJS validator, ES module resolver, security/brand static scanner, ZIP verifier).  
**Unavailable in Sandbox (Honestly Disclosed):** `node`, `npm`, `wrangler`, Firebase CLI/Emulator, headless Chromium/Playwright, physical Android Chrome device.

---

## 1. Automated Verification Run in Sandbox — PASS (115 PASS, 0 FAIL)

All checks below were executed directly against the updated project files and re-verified on the final packaged ZIP:

| Category | Checks Run | Result | Key Verifications |
|---|---:|---|---|
| **JSON & Manifests** | 6 / 6 | **PASS** | `package.json`, `firestore.indexes.json`, and all 4 PWA manifests (`manifest.webmanifest`, `manifest-restaurant.webmanifest`, `manifest-kitchen.webmanifest`, `manifest-rider.webmanifest`) parse cleanly. |
| **Multi-PWA Setup** | 9 / 9 | **PASS** | Exact app `name`/`short_name` (`Swadzy`, `Swadzy Restaurant Partner`/`Swadzy Restaurant`, `Swadzy Dining Partner`/`Swadzy Dining`, `Swadzy Delivery Partner`/`Swadzy Delivery`); 4 unique manifest `id`s, `start_url`s, `scope`s; 4 isolated Service Workers (`sw.js`, `Restaurant/sw.js`, `Kitchen/sw.js`, `Rider/sw.js`) with unique non-conflicting cache names; root SW bypasses partner routes. |
| **HTML & Assets** | 6 / 6 | **PASS** | All 6 HTML portals parse cleanly; all local asset references and clean panel routes resolve. |
| **CSS Validation** | 3 / 3 | **PASS** | `tokens.css`, `base.css`, `portals.css` verified via brace balance and `tinycss2` (0 errors). |
| **JS / MJS Lexical Balance** | 31 / 31 | **PASS** | All 31 `.js`/`.mjs` files (including `src/worker.js`, `public/js/map-tracker.js`, `app-customer.js`, `app-rider.js`, 4 Service Workers, and 4 test suites) have balanced brackets, strings, template literals, and comments. |
| **ES Module Imports/Exports** | 52 / 52 | **PASS** | Every local `import { ... } from './...'` symbol resolves to a verified `export` in its target module. |
| **API Route Alignment** | 1 / 1 | **PASS** | Every frontend `/api/*` endpoint call (including new `/api/orders/contact` and `/api/orders/customer-location`) matches a live handler in `src/worker.js` (0 unmatched routes). |
| **Brand Spelling Scan** | 1 / 1 | **PASS** | Zero occurrences of `Swazy` or `Dinning` across all production source files, HTML, manifests, and docs. |
| **Security & Truthfulness** | 6 / 6 | **PASS** | Live public Firebase Web config preserved; 0 private keys/secrets in `public/`; `customerPhone` absent from `buildRiderJobDoc` (`riderJobs`); `/api/orders/contact` enforces `job.assignedRiderUid !== uid` (403 for unassigned riders); `firestore.rules` enforces `resource.data.active == true` on customer `riderLocations` reads; `geo-utils.js` sets `etaMins: null` / `"ETA unavailable"` on OSRM fallback (zero fabricated ETAs). |
| **ZIP Archive Integrity** | 1 / 1 | **PASS** | Final `Swadzy_V4.0.3_Updated_Complete.zip` tested via `zipfile.ZipFile.testzip()` and fresh extraction (0 corrupt entries). |

---

## 2. Tests Failed in Sandbox
- **0 failures** among all runnable sandbox checks.

---

## 3. Tests NOT Run in Sandbox (Blocked by Environment — Run Locally / On Device)

The following tests could **not** execute inside this sandbox and are **not** claimed as passed:

1. **Node Syntax & Automated Unit/Integration Tests (`NOT RUN` — `node`/`npm` unavailable in sandbox):**
   - Run locally with Node 18+:
     ```bash
     npm run test:syntax
     npm test
     ```
   - Includes `tests/stage1.test.mjs`, `tests/v4.test.mjs`, `tests/v4.3.test.mjs`, and the newly added `tests/v4.0.3-update.test.mjs` (10 tests covering manifests, SWs, 4-stage timeline mapping, cancellation guards, GPS validation, OSRM routing vs truthful fallback, phone normalization, and security rules).
2. **Live Firebase / Firestore Security Rules Emulator & Wrangler Dev (`NOT RUN` — `wrangler` & Firebase Emulator unavailable):**
   - Deploy updated Firestore rules (`firebase deploy --only firestore:rules`) and Worker (`npm run deploy` via Cloudflare Wrangler) and verify end-to-end customer, restaurant, kitchen, rider, and admin logins + live order creation/status progression + `/api/orders/contact` RBAC (assigned rider allowed vs unassigned rider `403`).
3. **Physical Android Chrome Multi-PWA Installation & Live Mobile GPS (`NOT RUN` — no Android device/browser in sandbox):**
   - **Independent same-origin installation is NOT claimed as verified on Android Chrome** until manually tested on a real device (see Manual Test Steps below).

---

## 4. Manual Android Chrome PWA Installation & Verification Steps

1. Deploy the updated project to Cloudflare Workers (`npx wrangler deploy`) and Firestore rules (`firebase deploy --only firestore:rules`).
2. On an Android phone in **Google Chrome**:
   - Open `https://swadzy.empiresaks.workers.dev/` -> Menu (`⋮`) -> **Add to Home screen / Install app** -> confirm name displays **Swadzy**.
   - Open `https://swadzy.empiresaks.workers.dev/Restaurant` -> Menu (`⋮`) -> **Install app** -> confirm name displays **Swadzy Restaurant Partner** (home screen label **Swadzy Restaurant**) and launches directly into `/Restaurant`.
   - Open `https://swadzy.empiresaks.workers.dev/Kitchen` -> Menu (`⋮`) -> **Install app** -> confirm name displays **Swadzy Dining Partner** (**Swadzy Dining**) and launches directly into `/Kitchen`.
   - Open `https://swadzy.empiresaks.workers.dev/Rider` -> Menu (`⋮`) -> **Install app** -> confirm name displays **Swadzy Delivery Partner** (**Swadzy Delivery**) and launches directly into `/Rider`.
3. **If your Android Chrome version reports "Already installed" across same-origin panels:**
   - This is a known Chromium/Android WebAPK same-origin limitation (even with distinct manifest `id`s and scopes).
   - **Zero-cost workaround (no paid domain):** Create 3 additional free Cloudflare Workers on your existing `empiresaks.workers.dev` account (e.g., `swadzy-restaurant.empiresaks.workers.dev`, `swadzy-dining.empiresaks.workers.dev`, `swadzy-delivery.empiresaks.workers.dev`) serving the same app with default route `/Restaurant`, `/Kitchen`, `/Rider` — each gets a distinct origin so Android Chrome always installs 4 separate WebAPKs for free while sharing the same Firebase backend.

---

## 5. Free Mapping & Routing Provider Usage Limits & Configuration

All mapping endpoints are configurable via `public/js/firebase-config.js` (`MAPS_CONFIG`) or runtime globals (`window.__SWADZY_TILE_URL__`, `window.__SWADZY_OSRM_URL__`, `window.__SWADZY_NOMINATIM_URL__`):

| Service | Default Free Endpoint | Fair-Use Limits & Policy | Scaling / Self-Hosted Option |
|---|---|---|---|
| **Leaflet** | `unpkg.com/leaflet@1.9.4` (BSD-2 open-source) | Public CDN; optional local bundling inside `public/vendor/` if desired. | Self-host `leaflet.js`/`leaflet.css` in `public/`. |
| **OpenStreetMap Tiles** | `https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png` | Must retain `© OpenStreetMap contributors` attribution (included). Not for heavy commercial bulk tile scraping. | Switch `MAPS_CONFIG.tileUrl` to self-hosted OpenMapTiles / Protomaps or a free-tier tile host as traffic grows. |
| **OSRM Routing** | `https://router.project-osrm.org` | Public demo server — best-effort availability, strict rate limits, no SLA. Client caches routes for 25s and throttles GPS movement (>=15m / >=10s). On failure, app falls back truthfully to `approx. X km` + `ETA unavailable`. | Self-host OSRM (`osrm-backend` Docker for India/MP extract) or OpenRouteService and set `MAPS_CONFIG.osrmUrl`. |
| **Nominatim Geocoding** | `https://nominatim.openstreetmap.org` | Max 1 request/second; used **only** once per order (cached) when an order has a text address without saved GPS coordinates. | Encourage customers to tap "Capture Current GPS" or self-host Pelias/Photon/Nominatim. |
