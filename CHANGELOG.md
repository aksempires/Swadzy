# Swadzy V4.0.3 — Complete Update Changelog

Built directly on top of the audited Swadzy V4.0.3 production codebase while strictly preserving existing Firebase configuration (`swadzy-food-delivery`), database schemas, authentication, menu/variant pricing, markup rules, dish search cards, COD/Razorpay flows, notifications, and Cloudflare Worker deployment (`https://swadzy.empiresaks.workers.dev/`).

---

## 1. Brand Spelling & Exact PWA App Names
- Verified and preserved exact `SWADZY` brand spelling across all customer-facing pages, manifests, headers, and metadata (zero occurrences of `Swazy` or `Dinning`).
- Standardized exact app titles, manifest `name`, `short_name`, and Apple/PWA metadata for all four panels:
  1. **Customer App** (`public/index.html`, `public/manifest.webmanifest`): `name: "Swadzy"`, `short_name: "Swadzy"`
  2. **Restaurant App** (`public/restaurant.html`, `public/manifest-restaurant.webmanifest`): `name: "Swadzy Restaurant Partner"`, `short_name: "Swadzy Restaurant"`
  3. **Kitchen App** (`public/kitchen.html`, `public/manifest-kitchen.webmanifest`): `name: "Swadzy Dining Partner"`, `short_name: "Swadzy Dining"`
  4. **Rider App** (`public/rider.html`, `public/manifest-rider.webmanifest`): `name: "Swadzy Delivery Partner"`, `short_name: "Swadzy Delivery"`

## 2. Four Independent Installable PWAs (Zero Paid Domain)
- Created four separate manifests with unique, stable `id`, `start_url`, `scope`, icons, and distinct theme colors:
  - `/manifest.webmanifest` (`id: "/customer-app"`, `start_url: "/"`, `scope: "/"`)
  - `/manifest-restaurant.webmanifest` (`id: "/restaurant-app"`, `start_url: "/Restaurant"`, `scope: "/Restaurant"`)
  - `/manifest-kitchen.webmanifest` (`id: "/kitchen-app"`, `start_url: "/Kitchen"`, `scope: "/Kitchen"`)
  - `/manifest-rider.webmanifest` (`id: "/rider-app"`, `start_url: "/Rider"`, `scope: "/Rider"`)
- Added four isolated Service Workers with non-conflicting cache namespaces:
  - `public/sw.js` (`swadzy-customer-v4.0.3-pwa`) — explicitly bypasses `/Restaurant`, `/Kitchen`, `/Rider`, `/Admin` so it cannot hijack partner panels.
  - `public/Restaurant/sw.js` (`swadzy-restaurant-v4.0.3-pwa`)
  - `public/Kitchen/sw.js` (`swadzy-kitchen-v4.0.3-pwa`)
  - `public/Rider/sw.js` (`swadzy-rider-v4.0.3-pwa`)
- Added clean route rewrites (`/Restaurant`, `/Kitchen`, `/Rider`, `/Admin`) and explicit `Service-Worker-Allowed` + `Cache-Control: no-cache` headers in `src/worker.js` while retaining legacy `.html` routes for backward compatibility.
- **Technical Limitation & Free Alternatives**: All four panels share `swadzy.empiresaks.workers.dev`. Modern Android Chrome supports distinct PWA identities via unique manifest `id`s, but some Android Chrome / WebAPK versions still restrict multiple same-origin standalone installs. If an Android device reports "Already installed", the customer PWA stays intact and you can either (a) deploy thin free Worker proxies on separate free `*.empiresaks.workers.dev` subdomains (e.g., `swadzy-restaurant.empiresaks.workers.dev`) pointing to the same Firebase backend, or (b) open partner panels via the role-aware launcher links.

## 3. Simplified Mobile-First Customer Order Tracking UI
- Redesigned `renderOrders()` in `public/js/app-customer.js` and added dedicated styles in `public/css/portals.css`:
  - Clean mobile-first card showing Order ID, total amount & payment method (`COD` / `RAZORPAY` / `WALLET`), clear status badge, placed clock time, and restaurant name (no kitchen/admin operational clutter).
  - **4-Stage Horizontal Order Progress Timeline** (`Order Placed` -> `Preparing` -> `On the Way` -> `Delivered`) driven purely by real Firestore `orderStatus`:
    - Completed stages turn **GREEN** (`#1F8A4C`) with checkmarks.
    - Connecting bar between completed stages turns **GREEN**.
    - Active stage is highlighted with a focus ring; pending stages remain neutral grey.
    - `CANCELLED`, `REJECTED`, and `PAYMENT_FAILED` orders render a clear terminal error banner and never falsely mark `Delivered`.
  - **4-Digit Delivery Verification PIN Card**: Displayed in four clean digit boxes only to the authenticated customer who owns the active order; automatically hidden once delivered/cancelled/rejected; verified server-side at delivery via `/api/rider/deliver`.
  - **Cancellation Rules**: `Cancel Order` is enabled only in `PLACED`, `ACCEPTED`, or `PAYMENT_PENDING`; disabled with a clear explanation once preparation starts, and hidden after delivery/cancellation.

## 4. Free Open-Source Live Rider Tracking Map (Customer App)
- Added `public/js/map-tracker.js` using **Leaflet 1.9.4 + OpenStreetMap tiles** and upgraded `public/js/geo-utils.js` using **OSRM** routing (`https://router.project-osrm.org`, fully configurable via `MAPS_CONFIG` in `public/js/firebase-config.js` with zero paid Google Maps billing).
- When a rider is assigned / out for delivery (`RIDER_ASSIGNED`, `PICKED_UP`, `OUT_FOR_DELIVERY`):
  - Renders live rider marker, delivery destination marker, OSRM road route polyline, road distance, ETA, and last-updated freshness indicator (`Updated Xs ago • Live` or stale GPS warning).
  - **Truthful Fallback**: If OSRM fails or times out, displays Haversine straight-line distance explicitly labelled `approx. X km` and `ETA unavailable` — never fabricates road distance or ETA.
  - If Leaflet fails to load offline, order status timeline and PIN continue working without blocking.
  - Includes optional opt-in **Share My Pin** button (`POST /api/orders/customer-location`) with explicit consent confirmation when an order lacks saved GPS coordinates.
  - Automatically stops live tracking when the order is delivered or cancelled.

## 5. Rider App — Customer Destination Map, Route, Distance & Smart GPS
- Upgraded `public/js/app-rider.js` (`Swadzy Delivery Partner`):
  - Interactive Leaflet + OpenStreetMap map on every active assigned delivery showing rider GPS marker, customer destination marker (from saved order coordinates, with rate-limited/cached Nominatim geocoding fallback only if coordinates are absent), restaurant pickup marker, and OSRM road route + distance + ETA.
  - Added free **Navigate** button launching OpenStreetMap directions in an external app/browser (zero paid SDK).
  - Smart GPS throttling: transmits location updates only when moved >= 15 meters OR >= 10 seconds elapsed, rejects poor accuracy (> 1500m client / > 5000m server), handles permission-denied / GPS-disabled / timeout states, recovers queued updates on network `online` event, and automatically stops GPS sharing on delivery, release, offline toggle, or logout.

## 6. Secure Role- & Active-Order-Verified Phone Contact
- Added `POST /api/orders/contact` in `src/worker.js` and integrated **Call Customer** (Rider app) and **Call Rider** (Customer app):
  - Customer mobile number is captured optionally at checkout or in Customer Profile (`customerOrders` / `customerProfiles` / `adminOrders`) and is **NEVER** stored on `riderJobs`, `restaurantOrders`, `menuItems`, or public endpoints.
  - **Rider -> Customer**: Verified server-side (`job.assignedRiderUid === uid` and order in `['RIDER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY']`). Unassigned riders receive `403 Forbidden`.
  - **Customer -> Rider**: Verified server-side (`cOrd.customerUid === uid` and assigned rider active).
  - Validates and normalizes numbers into safe `tel:` links; missing/invalid numbers display `"Customer contact unavailable"` / `"Rider contact unavailable"` with no broken link.
  - **Privacy Disclosure**: No paid masked call relay is configured in this free deployment; direct `tel:` dialing reveals the phone number between the assigned rider and customer during active delivery only, and a confirmation dialog discloses this before launching the dialer.

## 7. Backend Validation & Firestore Security Rules (`src/worker.js`, `firestore.rules`)
- Hardened `POST /api/rider/location`: rejects malformed coordinates, `(0,0)` null-island coordinates, invalid accuracy (> 5000m), invalid client timestamps, suspended/unapproved riders, and enforces a 4-second server-side write throttle; overwrites a single `riderLocations/{orderId}` document (no unbounded location history stored); deletes `riderLocations/{orderId}` immediately on delivery, cancellation, job release, or explicit stop.
- Updated `firestore.rules` for `riderLocations/{orderId}` so customers can read only their own active delivery location (`resource.data.customerUid == request.auth.uid && resource.data.active == true`), aligned with `public/js/api-service.js` query filters.

## 8. Previous V4.0.3 Features Strictly Preserved
- Clear inline quantity steppers `[ - ] 1 [ + ]` and per-variant steppers.
- Absolute/final Half & Full variant pricing (`priceMode: 'ABSOLUTE'`).
- Integer-paise 10% markup rounding (`NEAREST_PRICE_POINT`, `CHARM_9_MARKUP`, `EXACT`) and Admin auto-repricing.
- Upgraded visual Dish Search cards, Restaurant/Kitchen/Admin workflows, COD ledger, Razorpay hooks, and Support tickets.
