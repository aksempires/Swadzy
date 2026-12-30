# Swadzy V3.5.2 (Stage 1 Bug-Fixed) — Manual User Testing Checklist

Because browser automation, Firebase Emulator, and live Cloudflare deployment were unavailable inside the audit sandbox, please verify each workflow below on your local/staging setup before approving Stage 1.

---

## Pre-Flight Checks
- [ ] Run `npm run test:syntax` -> all JS/MJS files pass with 0 syntax errors.
- [ ] Run `npm test` -> all 16 unit + Worker HTTP integration tests report `[PASS]`.
- [ ] Open `/api/health` -> returns `{"ok":true,"version":"3.5.2-bugfixed"}`.
- [ ] Publish updated `firestore.rules` to your test/staging Firebase project.

## 1. Super Admin Portal (`/admin.html`)
- [ ] Log in with Super Admin email/password (verify wrong password 5 times triggers `429 Too many failed attempts` lockout).
- [ ] **Restaurants tab:** Create a test restaurant with unique email/password, toggle Open/Close, toggle 10% Markup ON/OFF.
- [ ] **Riders tab:** Create a test rider account (and optionally a second rider to test concurrent claim lock).
- [ ] **Coupons tab:** Create a `FLAT` coupon and a `PERCENT` coupon with max cap; verify both appear in the Coupons table and toggle Active/Inactive works.
- [ ] **Global Settings tab:** Update GST % or Platform Fee (INR) and click Save; reload page and confirm values persist.
- [ ] **Audit Logs & Support tab:** Confirm admin actions appear in Audit Logs table.

## 2. Restaurant Partner Portal (`/restaurant.html`) & Kitchen KDS (`/kitchen.html`)
- [ ] Log in with Restaurant email/password on `/restaurant.html`.
- [ ] **Menu & Stock tab:** Add a dish (e.g., Base Price ₹200). Confirm customer view shows ₹220 when 10% markup is ON.
- [ ] Toggle dish **In Stock / Out** while cursor is inside the Add Item form; confirm button updates cleanly and does not stay stuck disabled.
- [ ] Delete a test dish using the **Delete** button (confirm dialog appears and dish disappears from both restaurant and customer views).
- [ ] Verify `/kitchen.html` opens with the same restaurant login and displays `ACCEPTED` / `PREPARING` / `READY_FOR_PICKUP` orders.

## 3. Customer Portal (`/index.html`) — Test on Mobile & Desktop
- [ ] Type multiple characters in the Home search bar — confirm focus stays in the input without dropping after 1 character.
- [ ] Filter by cuisine chips and open a restaurant menu.
- [ ] If an item has variants/add-ons, open Customize modal and confirm the "Add to Cart • ₹..." button total updates live as options change.
- [ ] Add items to cart, open Cart tab, apply an active coupon, and verify subtotal, discount, delivery fee, platform fee, GST, and total match expected math.
- [ ] Verify **Online Payment (Currently Unavailable)** is disabled in the Payment Method dropdown and **Cash on Delivery (COD)** is selected.
- [ ] Place an order (double-click submit quickly to verify button disables and only 1 order is created).
- [ ] Check browser DevTools Console & Network tab: confirm zero uncaught errors and zero `403 permission-denied` Firestore errors.
- [ ] Raise a Support Ticket from Profile tab -> verify it appears in Super Admin **Audit Logs & Support** tab and can be Resolved.

## 4. Full Order Lifecycle + Strict OTP + Rider Portal (`/rider.html`)
- [ ] On `/restaurant.html`, accept the new order (`PLACED` -> `ACCEPTED`).
- [ ] On `/kitchen.html` (or Restaurant panel), move `ACCEPTED` -> `PREPARING` -> `READY_FOR_PICKUP`.
- [ ] Confirm customer can no longer cancel the order once `PREPARING` starts.
- [ ] On `/rider.html`, log in as Rider 1. Confirm the order appears under **Available Pickup Jobs**.
- [ ] Click **Accept Job** (if testing with Rider 2 simultaneously, confirm only 1 rider succeeds and the other gets a `409` error).
- [ ] Confirm Customer, Restaurant, and Admin portals all immediately show `RIDER_ASSIGNED`.
- [ ] Try **Confirm Pickup** with empty OTP and with a wrong OTP (`0000`) -> confirm both are rejected with error message.
- [ ] Enter the valid **Rider Pickup OTP** shown on `/restaurant.html` -> order moves to `OUT_FOR_DELIVERY`.
- [ ] Confirm **Release Job** is no longer available once `OUT_FOR_DELIVERY`.
- [ ] Try **Complete Delivery** with wrong OTP or without checking **COD Received** -> confirm both are rejected.
- [ ] Enter valid **Customer Delivery OTP** (shown on customer's `/index.html` Orders tab) + check **COD Received** -> order moves to `DELIVERED` and `COD_COLLECTED`.
- [ ] On `/index.html` Orders tab, click **Rate Order**, submit a 1–5 star review in the modal -> verify review appears on the restaurant page and a second review on the same order is blocked (`409`).
- [ ] Confirm Super Admin cannot cancel the already `DELIVERED` order.

## 5. Mobile Layout & PWA Check
- [ ] Verify mobile bottom nav on `/index.html` and horizontal scrollable tab bar on `/admin.html` and `/restaurant.html` at 360px–430px width.
- [ ] Confirm no horizontal overflow (`scrollWidth <= innerWidth`).
