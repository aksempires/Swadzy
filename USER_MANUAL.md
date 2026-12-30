# Swadzy V4.0 — User Manual (All 5 Portals)

## 1. Customer App (`/index.html`)
- **Browse & Search:** Search by restaurant name, dish title, or category; filter by Pure Veg, Favourites, Star Rating (4.0+/4.5+), and Dish Price caps.
- **Customize & Cart:** Choose variants/add-ons with live price updates; your cart persists automatically across refreshes.
- **Checkout:** Select from saved addresses, capture real GPS (opt-in), apply promo codes, optionally apply Swadzy Wallet balance, and place orders (COD active; online payment activates only when Razorpay is configured).
- **Orders & Tracking:** Track real-time timeline, view Customer Delivery OTP, monitor live rider ETA when rider shares GPS, reorder past orders in 1 tap, or submit 1–5 star reviews after delivery.
- **Notifications & Support:** Click the bell icon in the header to enable browser alerts and view order updates; raise complaints from Profile.

## 2. Restaurant Partner Portal (`/restaurant.html`)
- **Live Orders & History:** Toggle Store Open/Closed, select prep time when accepting orders, move orders through Preparing -> Ready for Pickup, or browse Order History.
- **Menu & Stock:** Add/edit/delete dishes with categories, dish photo URLs, stock quantity, variants (`Name: +INR`), and add-ons (`Name: INR`).
- **Sales & Settlements:** View Today's Sales, Monthly Sales, Commission %, Net Payout, Settlement Statements, and Export CSV.
- **Staff & Profile:** Create Kitchen KDS-only staff logins or managers; update logo, banner, schedule, prep time, and delivery radius.

## 3. Kitchen Display System (`/kitchen.html`)
- Accessible by Restaurant Owners or dedicated Kitchen Staff.
- Displays Active Queue with live ticking prep timers, overdue badges, **Mark Priority**, **+10m Delay Alert** (notifies customer & admin), **Start Preparing**, **Mark Ready for Pickup**, and a **Completed** history view.

## 4. Rider App (`/rider.html`)
- Toggle **Online / Offline** in header for auto-assignment eligibility.
- Accept/reject open jobs or process auto/admin-assigned jobs.
- Opt-in **Share Live GPS** uses real device geolocation with an explicit **Stop Live GPS Sharing** privacy control.
- Confirm Pickup with Restaurant Pickup OTP and Complete Delivery with Customer Delivery OTP + COD confirmation.
- Track Total Earnings, Incentives, Acceptance Performance %, Delivery History, and COD Cash Holding Ledger.

## 5. Super Admin Console (`/admin.html`)
- **Business Overview:** Live KPIs (orders, GMV, platform revenue, pending/completed/cancelled, restaurants/customers/riders) + Sync Missing Rider Jobs.
- **Restaurants & Riders:** Onboard, set custom commission/markup/radius, feature, suspend/reactivate, reset passwords, reconcile rider COD cash deposits, and credit rider incentives.
- **Customers & Orders:** Adjust customer wallets, manually dispatch riders, cancel active orders, issue wallet refunds, and export orders CSV.
- **Finance, Content, Automation & Security:** Generate/pay restaurant settlements, manage banners/categories/coupons/multi-city zones, configure distance-based delivery, peak-hour charges, auto-assign rider toggle, send broadcasts, resolve support tickets, and audit all admin actions & staff login history.
