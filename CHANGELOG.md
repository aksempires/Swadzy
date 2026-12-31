# Swadzy V4.0.3 — Changelog

## Summary of Implemented Updates
Built directly on the existing audited Swadzy V4.0 codebase while preserving all working workflows, Firebase config, security rules, and backward compatibility with stored records.

### Task 1 — Clear Item Quantity Visibility (`public/js/app-customer.js`, `public/css/portals.css`)
- Replaced `Add +` immediately upon first add with an accessible quantity stepper `[ − ] 1 [ + ]` on both restaurant menu cards and dish search cards.
- Added per-variant inline quantity steppers (e.g., `Half (₹100) [ − ] 1 [ + ]`, `Full (₹176) [ − ] 1 [ + ]`) plus `+ Variant` so different variants stay cleanly separated and individually editable.
- Pressing `+` increments by 1; pressing `−` decrements by 1; reaching `0` removes the item/variant from cart and restores `Add +`.
- Quantity, subtotals, charges, discounts, and totals remain synchronized across menu, dish search, sticky cart bar, cart, checkout, and order summary.

### Task 2 — Fixed Half / Full Final Variant Pricing (`src/pricing.js`, `src/worker.js`, `public/js/pricing-utils.js`, `public/js/app-customer.js`, `public/js/app-restaurant.js`, `public/js/demo-store.js`)
- Replaced additive variant delta math with **absolute/final variant unit pricing** (`basePricePaise` / `pricePaise`, `priceMode: 'ABSOLUTE'`).
- Fixed the Shahi Paneer bug: selecting Half (`₹100`) charges `₹100` (not `₹276`); selecting Full (`₹176`) charges `₹176` (not `₹336`); 2 Half = `₹200`; 2 Full = `₹352`.
- Removed misleading `+₹` prefixes from variants in the customization popup (`Half — ₹100`, `Full — ₹176`); kept `+₹` exclusively for genuine Optional Add-Ons; added quantity stepper inside the customization popup with live total updates.
- Preserved backward compatibility for legacy Firestore items where owners previously saved final prices in `priceDeltaPaise`.
- Updated Restaurant Partner Menu form labels and edit serialization so variant fields clearly represent final base prices per variant.

### Task 3 — 10% Markup Nearest-Price-Point Rounding (`src/pricing.js`, `src/worker.js`, `public/js/app-admin.js`)
- Implemented `computeSellingPriceDetails()` using pure integer paise arithmetic with deterministic half-up tie-breaking and a never-below-base guard.
- Implemented 3 configurable, mathematically invariant (`actualMarkupPaise === sellingPricePaise - basePricePaise`) rounding modes:
  1. `NEAREST_PRICE_POINT` (default ₹10 step: e.g., Base `₹1` → Final `₹10` / `₹9` markup; Base `₹50` → `₹60` / `₹10`; Base `₹100` → `₹110` / `₹10`; Base `₹160` → `₹180` / `₹20`).
  2. `CHARM_9_MARKUP` (snaps 10% markup to nearest ₹10 tier minus ₹1: `₹9, ₹19, ₹29, ₹39, ₹49` — e.g., Base `₹1` → `₹10` (+`₹9`), Base `₹100` → `₹109` (+`₹9`), Base `₹200` → `₹219` (+`₹19`), Base `₹300` → `₹329` (+`₹29`), Base `₹400` → `₹439` (+`₹39`), Base `₹500` → `₹549` (+`₹49`)).
  3. `EXACT` (exact percentage without rounding: e.g., Base `₹160` → `₹176` / `₹16` markup).
- Stored `basePricePaise`, `markupBps`, `actualMarkupPaise`, and `pricePaise` separately on `menuItems` and each variant without overwriting original restaurant base prices in `restaurantMenuItems`.
- Added Markup Price-Point Rule (`NEAREST_PRICE_POINT` vs `EXACT`) and Step (INR) controls in Super Admin Global Settings, with automatic repricing (`recalculateMenuItemsForRestaurants`) whenever Admin updates restaurant markup or global markup settings.

### Task 4 — Upgraded Dish Search Result Cards (`public/js/app-customer.js`, `public/css/portals.css`)
- Added rich visual **Dishes matching "<query>"** search cards (Zomato-inspired visual hierarchy with 100% Swadzy branding, colors & typography) whenever a customer searches for a dish.
- Each card shows: prominent `16:9` dish photo (with graceful Swadzy fallback when missing — never broken icons or unrelated restaurant photos), Veg/Non-Veg mark, Dish name & price pill, Favourite toggle, Restaurant name, Rating badge (when available), Delivery time & Haversine distance (when valid coordinates exist), real valid Offer/Coupon line (only when active), and live `Add +` / `[ − ] 1 [ + ]` quantity stepper.
- Multiple restaurants selling the same dish appear as separate cards; unavailable/out-of-stock/inactive dishes and restaurants are excluded; tapping a card opens that restaurant and scrolls to + highlights the dish.

### Tests & Tooling (`tests/v4.3.test.mjs`, `tests/stage1.test.mjs`, `package.json`, `public/sw.js`)
- Added `tests/v4.3.test.mjs` covering Tasks 1–5; updated `tests/stage1.test.mjs` Unit 3 to absolute variant schema; bumped Service Worker cache to `swadzy-static-v4.0.3-verified`.
