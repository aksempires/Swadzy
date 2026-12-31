# Swadzy V4.0.3 — Test & Verification Report

**Package:** `Swadzy_V4.0.3_Updated_Complete.zip`  
**Sandbox Environment:** Python 3.10.16, UnZip 6.00, `lxml`, `tinycss2`  
**Unavailable in Sandbox (Honestly Disclosed):** `node`, `npm`, `firebase` CLI/Emulator, `wrangler` CLI, headless browser (Playwright/Chromium)

## 1. Executed Checks in Sandbox — PASS (94 PASS, 0 FAIL)
Verified both pre-ZIP and after extracting the final ZIP into a fresh directory:
- JSON validation (`package.json`, `firestore.indexes.json`, `public/manifest.webmanifest`): **3/3 PASS**
- HTML parsing & local asset resolution across all 6 portals: **6/6 PASS**
- CSS validation via `tinycss2` (`tokens.css`, `base.css`, `portals.css`): **3/3 PASS (0 errors)**
- JS/MJS lexical balance & duplicate function check across all 25 JS/MJS files: **25/25 PASS**
- ES Module local `import`/`export` resolution across all modules: **ALL PASS**
- Frontend `/api/*` calls aligned with all 50 Worker routes: **PASS (0 unmatched)**
- Code assertions for Tasks 1–4 (quantity steppers, final Half/Full variant pricing, nearest-price-point & charm-9 markup + admin auto-repricing, visual dish search cards): **4/4 PASS**
- Independent Python integer-paise math cross-check (12/12 cases across `NEAREST_PRICE_POINT`, `CHARM_9_MARKUP`, and `EXACT` modes, verifying `selling - base === actualMarkup`): **PASS**
- Private secret scan & public Firebase Web config preservation: **PASS (0 secrets)**
- ZIP archive integrity (`unzip -t`): **PASS (0 errors)**

## 2. Blocked / Not Run in Sandbox (Run Locally on Node 18+)
These runtime tests could NOT run in this sandbox and are **NOT** claimed as passed:
1. **Node Syntax Check (`BLOCKED` — no `node` binary):** `npm run test:syntax`
2. **Full Automated Test Suite — 35 Tests (`BLOCKED` — no `node` binary):** `npm test` (`tests/stage1.test.mjs` [16] + `tests/v4.test.mjs` [13] + `tests/v4.3.test.mjs` [6])
3. **Cloudflare Wrangler Dev & Browser Mobile/Desktop UI Check (`BLOCKED` — no `wrangler` / Chromium):** Run `npm run dev` with `.dev.vars` configured and verify quantity steppers, Shahi Paneer Half/Full pricing, markup recalculation, and dish search cards in browser DevTools.
