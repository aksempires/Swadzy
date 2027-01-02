# SWADZY V5.1.0 — Firestore Database Architecture & Security Model

## 1. Security-First Partitioning
- **Zero Client Writes to Business Collections:** `firestore.rules` enforces `allow write: if false;` on all financial, order, catalog, profile, KYC, and settlement collections. All mutations pass through the Cloudflare Worker (`src/worker.js`) using the Firebase Admin Service Account.
- **Role-Partitioned Orders:** Each order is written atomically into 4 role-scoped views (`customerOrders`, `restaurantOrders`, `adminOrders`, and on pickup-readiness `riderJobs`) so hidden platform markups, commissions, and customer OTPs never leak across roles.

## 2. Collections Overview
| Collection | Access (Client Read) | Key Fields |
| :--- | :--- | :--- |
| `platformSettings/public` | Public | `brandName`, `taxBps`, `platformFeePaise`, `defaultCommissionBps`, `baseDeliveryFeePaise`, `deliveryBaseKm`, `deliveryPerKmPaise`, `peakHourEnabled`, `autoAssignRider`, `restaurantAcceptTimeoutMins`, `markupRoundingMode`, `markupPriceStepPaise` |
| `restaurants/{restaurantId}` | Public | `name`, `ownerUid`, `ownerName`, `phone`, `address`, `city`, `zone`, `lat`, `lng`, `locationVerified`, `cuisines`, `logoUrl`, `bannerUrl`, `isOpen`, `approvalStatus`, `kycStatus`, `kycDocs`, `suspended`, `markupEnabled`, `markupBps`, `commissionBps`, `ratingAvg`, `ratingCount` |
| `menuItems/{itemId}` | Public | Customer-facing catalog (`pricePaise`, `actualMarkupPaise`, `variants`, `addOns`, `veg`, `availability`, `stock`, `imageUrl`) |
| `restaurantMenuItems/{itemId}` | Owner / Admin | Base restaurant pricing (`basePricePaise`, `variants`, `stock`) hidden from customers |
| `restaurantOffers/{offerId}` | Public | Restaurant-created promotional offers linked to scoped coupons |
| `customerProfiles/{uid}` | Owner / Admin | `fullName`, `displayName`, `email`, `emailVerified`, `phoneNumber`, `phone`, `phoneVerified`, `authProvider`, `role`, `accountStatus`, `walletBalancePaise`, `orderCount`, `savedAddresses`, `favorites`, `allowRestaurantContact`, `createdAt`, `updatedAt` |
| `customer_email_index/{sha256}` | Worker Only | `uid`, `email`, `authProvider` — atomic duplicate-email protection |
| `customerOrders/{orderId}` | Customer / Admin | Full bill breakup, delivery OTP, payment/refund status (`refundId`, `refundAmountPaise`, `refundStatus`), assigned rider contact |
| `restaurantOrders/{orderId}` | Restaurant/KDS/Admin | Base subtotal, commission, pickup OTP, KDS priority & prep estimate |
| `riderJobs/{orderId}` | Approved Rider / Admin | Open/assigned delivery job, pickup/drop coords, COD collection amount, rider pay |
| `riderLocations/{orderId}` | Customer/Rider/Admin | Ephemeral live GPS (`lat`, `lng`, `accuracyMeters`, `timestampMs`), deleted on delivery/cancel |
| `adminOrders/{orderId}` | Super Admin Only | Full financial margin, commission, platform revenue, settlement reference |
| `riderProfiles/{riderUid}` | Rider / Admin | Profile, `approvalStatus`, `kycStatus`, `kycDocs`, `availability`, `activeOrderId`, `completedDeliveries`, `totalEarningsPaise`, `paidOutPaise`, `codHoldingPaise` |
| `riderPayouts/{payoutId}` | Rider / Admin | Rider earnings settlement records (`amountPaise`, `referenceNo`, `status`) |
| `codLedger/{entryId}` | Rider / Admin | COD cash collected & deposited ledger |
| `walletLedger/{entryId}` | Customer / Admin | Customer wallet credits, debits, and automatic refunds |
| `payments/{paymentId}` | Customer / Admin | Razorpay payment gateway logs |
| `refunds/{refundId}` | Customer / Admin | Automatic & admin refund records (`mode`, `amountPaise`, `status`, `gatewayRefundId`) |
| `settlements/{settlementId}` | Restaurant / Admin | Periodic restaurant payout statements (`orderIds`, `baseTotalPaise`, `commissionTotalPaise`, `netPayoutPaise`, `status`) |
| `mediaAssets/{mediaId}` | Worker Only (`/api/media/:id`) | Magic-byte validated compressed JPEG/PNG/WebP images (when R2 is not bound) |
| `banners`, `categories`, `serviceZones`, `coupons`, `reviews` | Public Read | Platform content & moderation collections |
| `notifications/{notifId}` | Target User / Admin | In-app notification inbox |
| `supportTickets/{ticketId}` | Owner / Admin | Customer & partner support tickets |
| `staff_credentials`, `staff_sessions`, `login_rate_limits`, `order_idempotency`, `push_tokens` | Worker Only (`staff_sessions` self-read) | Internal auth, PBKDF2 hashes, rate limits, idempotency locks, FCM tokens |
| `auditLogs`, `loginHistory` | Super Admin Only | Security & operational audit trails |

## 3. Backup & Recovery Strategy
1. **On-Demand JSON Snapshot:** Super Admin -> Security tab -> **Download Platform Backup (JSON)** calls `POST /api/admin/backup/export` to export all 14 operational collections (excluding password hashes).
2. **Recommended Production Cadence:** Download weekly snapshots (or enable automated Firestore Scheduled Backups if upgraded to Blaze plan).
