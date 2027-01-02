# SWADZY V5.0.0 — Backend REST API Documentation

All API endpoints are served by the Cloudflare Worker (`src/worker.js`) under `/api/*`.
Protected routes require `Authorization: Bearer <Firebase_ID_Token>` verified cryptographically (RS256 against Google's JWK set).

## Public & Media Endpoints
| Method | Endpoint | Auth | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | Public | Health check (`version: "5.1.0"`, `razorpayEnabled`, `fcmEnabled`, `mediaUploadEnabled`) |
| `GET` | `/api/payments/config` | Public | Active payment methods (COD default; Razorpay gated by `ENABLE_ONLINE_PAYMENT`) |
| `GET` | `/api/push/config` | Public | Returns FCM public VAPID key when configured |
| `GET` | `/api/media/:mediaId` | Public | Serves uploaded JPEG/PNG/WebP assets with immutable cache headers |
| `POST` | `/api/login` | Public | Rate-limited PBKDF2 staff login (Super Admin, Restaurant, Kitchen, Rider) -> Firebase custom token |
| `POST` | `/api/public/restaurant/register` | Public (IP Rate-Limited) | Self-service Restaurant Partner registration with FSSAI/GSTIN/KYC documents (`approvalStatus: "pending"`) |
| `POST` | `/api/public/rider/register` | Public (IP Rate-Limited) | Self-service Delivery Partner registration with Driving License/ID KYC (`approvalStatus: "pending"`) |

## Customer Endpoints (`Swazy`)
| Method | Endpoint | Auth Role | Purpose |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/customer/auth/sync` | `customer` | Creates/syncs customer profile (`customerProfiles/{uid}`) & `customer_email_index`, prevents duplicate emails & role escalation |
| `POST` | `/api/customer/profile` | `customer`, `superadmin` | Transactional update of `fullName`, `phoneNumber`, `savedAddresses`, `favorites`, `city`, `zone` |
| `GET` | `/api/orders/my` | `customer`, `superadmin` | Scalable `:runQuery` fallback fetch of customer's orders & live rider locations |
| `POST` | `/api/orders/quote` | `customer` | Server-authoritative bill breakdown (base delivery, distance surcharge, eco discount if configured, delivery tip, peak hour, platform fee, tax, coupon, wallet) |
| `POST` | `/api/orders/create` | Verified `customer` | Atomic transactional order creation (supports `deliveryTipPaise`, `deliveryType`, `cutleryRequested`, `deliveryInstructions`, `receiverDetails`; blocks unverified Email/Password with `403 EMAIL_NOT_VERIFIED`) |
| `POST` | `/api/orders/cancel` | `customer`, `superadmin` | Cancels eligible orders, restores stock/coupon/orderCount/wallet once, frees assigned rider |
| `POST` | `/api/reviews/create` | Verified `customer` | Transactional rating & review for delivered orders |
| `POST` | `/api/payments/razorpay/create-order` | Verified `customer` | Creates Razorpay order (when `ENABLE_ONLINE_PAYMENT="true"`) |
| `POST` | `/api/payments/razorpay/verify` | Verified `customer` | Server-side HMAC-SHA256 payment verification |
| `POST` | `/api/payments/razorpay/webhook` | Razorpay Signature | Server-verified webhook handler for `payment.captured` / `payment.failed` |
| `POST` | `/api/notifications/read` | Any signed-in | Marks in-app notifications read |
| `POST` | `/api/push/register` & `/unregister` | Any signed-in | Registers/unregisters FCM Web Push device tokens |

## Restaurant Partner & Dinning Partner (KDS) Endpoints
| Method | Endpoint | Auth Role | Purpose |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/media/upload` | `restaurant`, `rider`, `superadmin` | Magic-byte validated JPEG/PNG/WebP image upload (<= 260 KB, R2 or Firestore) |
| `POST` | `/api/restaurant/profile` | `restaurant`, `superadmin` | Update hours, phone, logo/banner, shop GPS, delivery radius, store open/close (blocks pending KYC) |
| `POST` | `/api/menu/save` & `/delete` | `restaurant`, `superadmin` | Dish CRUD with absolute Half/Full variant pricing & server-side markup rounding |
| `POST` | `/api/restaurant/offers/save` & `/delete` | `restaurant`, `superadmin` | Restaurant-scoped promo offers & coupons |
| `POST` | `/api/restaurant/staff/create` & `/toggle` | `restaurant`, `superadmin` | Manage Kitchen (`kitchen`) & Manager (`restaurant`) sub-accounts |
| `POST` | `/api/orders/status` | `restaurant`, `kitchen`, `superadmin` | Order state machine (`ACCEPTED`, `REJECTED` with auto-refund + zero rider payout, `PREPARING`, `READY_FOR_PICKUP` with optional auto-rider dispatch) |
| `POST` | `/api/kitchen/priority` & `/delay` | `restaurant`, `kitchen`, `superadmin` | KDS ticket priority & delay notifications |

## Delivery Partner (`Swadzy Delivery Partner`) Endpoints
| Method | Endpoint | Auth Role | Purpose |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/rider/availability` | Approved `rider` | Online/offline toggle with optional GPS coordinates |
| `POST` | `/api/rider/profile` | `rider` | Update phone, vehicle, UPI ID, and KYC document links |
| `POST` | `/api/rider/claim` & `/reject` | Approved `rider` | Transactional pickup job claim/release |
| `POST` | `/api/rider/pickup` | `rider` | Strict 4-digit Pickup OTP verification (max 5 attempts, single-use) |
| `POST` | `/api/rider/location` | `rider` | Live GPS broadcast during active delivery |
| `POST` | `/api/rider/deliver` | `rider` | Strict 4-digit Delivery OTP + COD collection verification + earnings credit |

## Super Admin Console Endpoints (`superadmin` role only)
| Method | Endpoint | Purpose |
| :--- | :--- | :--- |
| `POST` | `/api/admin/restaurants`, `/restaurant/update`, `/restaurant/verify` | Onboard, update, suspend/reactivate, and approve/reject restaurant KYC |
| `POST` | `/api/admin/riders`, `/rider/update`, `/rider/verify`, `/rider/assign` | Onboard, suspend/reactivate, verify KYC, and manually assign riders |
| `POST` | `/api/admin/rider/cod-reconcile`, `/rider/incentive`, `/rider/payout` | Reconcile COD holdings, credit incentives, and record earnings payouts |
| `POST` | `/api/admin/customer/wallet-credit`, `/customer/status` | Adjust customer wallet & suspend/activate customer accounts |
| `POST` | `/api/admin/refunds/create` | Process wallet/Razorpay refunds on terminal orders |
| `POST` | `/api/admin/settlements/generate`, `/settlements/mark-paid` | Generate & settle restaurant payout statements |
| `POST` | `/api/admin/reports/daily`, `/alerts/check-unaccepted` | IST daily financial reports & unaccepted order SLA watchdog |
| `POST` | `/api/admin/coupons/save`, `/toggle`, `/delete` | Full Coupon CRUD |
| `POST` | `/api/admin/banners/save`, `/delete` | Full Banner CRUD |
| `POST` | `/api/admin/categories/save`, `/delete` | Full Category CRUD |
| `POST` | `/api/admin/zones/save`, `/delete` | Full City & Service Zone CRUD |
| `POST` | `/api/admin/reviews/delete`, `/support/update`, `/staff/reset` | Review moderation, support ticket updates, staff credential reset |
| `POST` | `/api/admin/settings`, `/notifications/broadcast`, `/sync-rider-jobs` | Global settings, broadcasts, rider job sync |
| `POST` | `/api/admin/backup/export` | Export clean JSON backup snapshot (excludes password hashes) |
