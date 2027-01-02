import { isFirebaseConfigured } from './firebase-config.js';
import { getFirebaseServices } from './firebase-client.js';
import { workerApi } from './staff-auth.js';
import { loadDemoState, saveDemoState, subscribeDemoState, assertDemoTransition, demoCalculateTotals } from './demo-store.js';

export const IS_LIVE_FIREBASE = isFirebaseConfigured();

async function getFb() {
  const fb = await getFirebaseServices();
  if (!fb) throw new Error('Firebase not configured.');
  return fb;
}

function requireSignedInUser(fb) {
  const u = fb.auth.currentUser;
  if (!u) throw new Error('Please Sign In first to perform this action.');
  return u;
}

export function normalizeCoupon(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const code = String(raw.code || raw.couponId || '').trim().toUpperCase();
  if (!code) return null;
  const discountType = String(raw.discountType || raw.type || 'FLAT').toUpperCase() === 'PERCENT' ? 'PERCENT' : 'FLAT';
  const discountValue = Math.max(0, Math.round(Number(raw.discountValue ?? raw.valuePaise ?? 0)));
  const minimumOrderPaise = Math.max(0, Math.round(Number(raw.minimumOrderPaise ?? raw.minOrderPaise ?? 0)));
  const maxDiscountPaise = raw.maxDiscountPaise ? Math.round(Number(raw.maxDiscountPaise)) : null;
  return {
    couponId: code,
    code,
    active: raw.active === true,
    discountType,
    discountValue,
    minimumOrderPaise,
    maxDiscountPaise,
    usageLimit: raw.usageLimit ? Math.round(Number(raw.usageLimit)) : null,
    usedCount: Math.max(0, Math.round(Number(raw.usedCount || 0))),
    budgetPaise: raw.budgetPaise ? Math.round(Number(raw.budgetPaise)) : null,
    spentPaise: Math.max(0, Math.round(Number(raw.spentPaise || 0))),
    firstOrderOnly: Boolean(raw.firstOrderOnly),
    allowedRestaurantIds: Array.isArray(raw.allowedRestaurantIds) ? raw.allowedRestaurantIds : [],
    expiresAt: raw.expiresAt || null
  };
}

export function calculateCouponDiscountPaise(coupon, subtotalPaise) {
  const cp = normalizeCoupon(coupon);
  if (!cp || !cp.active || subtotalPaise < cp.minimumOrderPaise) return 0;
  if (cp.discountType === 'PERCENT') {
    const raw = Math.round((subtotalPaise * Math.min(100, cp.discountValue)) / 100);
    return Math.min(raw, cp.maxDiscountPaise ?? subtotalPaise, subtotalPaise);
  }
  return Math.min(cp.discountValue, cp.maxDiscountPaise ?? subtotalPaise, subtotalPaise);
}

/**
 * BUG 1 FIX: Poll GET /api/orders/my ONLY while the real-time Firestore listener is failing.
 * Stops polling automatically as soon as the live listener recovers (ordersError === '').
 */
export function shouldPollMyOrders({ isLive, activeTab, currentUser, ordersError, ordersListenerDead = false }) {
  return Boolean(
    isLive &&
    activeTab === 'orders' &&
    currentUser &&
    !currentUser.isGuest &&
    currentUser.uid &&
    (!currentUser.role || ['customer', 'superadmin'].includes(currentUser.role)) &&
    Boolean(ordersError || ordersListenerDead)
  );
}

export const SwadzyAPI = {
  isLive: IS_LIVE_FIREBASE,

  _reconnectOrdersListener: null,
  reconnectOrdersListener() {
    if (typeof this._reconnectOrdersListener === 'function') this._reconnectOrdersListener();
  },

  async fetchMyOrders() {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState();
      return { ok: true, orders: st.orders || [], riderLocations: st.riderLocations || {} };
    }
    const fb = await getFb();
    const user = fb.auth.currentUser;
    if (!user) return { ok: true, orders: [], riderLocations: {} };
    const idToken = await user.getIdToken();
    const res = await fetch('/api/orders/my', {
      method: 'GET',
      headers: { Authorization: `Bearer ${idToken}` }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Failed to refresh orders (${res.status})`);
    return data;
  },

  async getPaymentConfig() {
    if (!IS_LIVE_FIREBASE) return { codEnabled: true, razorpayEnabled: false, razorpayKeyId: null };
    try {
      const r = await fetch('/api/payments/config');
      if (r.ok) return await r.json();
    } catch (_) {}
    return { codEnabled: true, razorpayEnabled: false, razorpayKeyId: null };
  },

  subscribeAll(callback) {
    if (!IS_LIVE_FIREBASE) return subscribeDemoState((s) => callback({
      categories: [], serviceZones: [], customerProfile: null, walletLedger: [], notifications: [], ...s
    }));

    let active = true;
    let dataUnsubs = [];
    let orderUnsubs = [];
    let pubUnsubs = [];
    let authUnsub = null;
    let reconnectOrdersFn = null;
    const state = {
      platformSettings: { brandName: 'Swadzy – Food Delivery', taxBps: 500, platformFeePaise: 500 },
      banners: [], categories: [], serviceZones: [], coupons: [], restaurants: [], menuItems: [],
      orders: [], riders: [], riderLocations: {}, reviews: [], supportTickets: [], auditLogs: [],
      customerProfile: null, walletLedger: [], notifications: [], refunds: [], restaurantOffers: [],
      ordersError: '', ordersListenerDead: false, ordersLastSyncMs: 0
    };
    const emit = () => active && callback({ ...state });

    const clearOrderUnsubs = () => {
      orderUnsubs.forEach((u) => { try { u && u(); } catch (_) {} });
      orderUnsubs = [];
    };
    const clearDataUnsubs = () => {
      clearOrderUnsubs();
      dataUnsubs.forEach((u) => { try { u && u(); } catch (_) {} });
      dataUnsubs = [];
      reconnectOrdersFn = null;
    };

    getFirebaseServices().then((fb) => {
      if (!fb || !active) return;
      const { auth, db, authMod, fsMod } = fb;

      pubUnsubs = [
        fsMod.onSnapshot(fsMod.doc(db, 'platformSettings', 'public'), (s) => {
          if (s.exists()) { state.platformSettings = s.data(); emit(); }
        }, () => {}),
        fsMod.onSnapshot(fsMod.collection(db, 'restaurants'), (snap) => {
          state.restaurants = snap.docs.map((d) => ({ restaurantId: d.id, ...d.data() }));
          emit();
        }, (err) => { console.error('[Swadzy] restaurants listener error:', err); }),
        fsMod.onSnapshot(fsMod.collection(db, 'menuItems'), (snap) => {
          state.menuItems = snap.docs.map((d) => ({ itemId: d.id, ...d.data() }));
          emit();
        }, () => {}),
        fsMod.onSnapshot(fsMod.collection(db, 'banners'), (snap) => {
          state.banners = snap.docs.map((d) => ({ bannerId: d.id, ...d.data() }));
          emit();
        }, () => {}),
        fsMod.onSnapshot(fsMod.collection(db, 'categories'), (snap) => {
          state.categories = snap.docs.map((d) => ({ categoryId: d.id, ...d.data() }))
            .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0));
          emit();
        }, () => {}),
        fsMod.onSnapshot(fsMod.collection(db, 'serviceZones'), (snap) => {
          state.serviceZones = snap.docs.map((d) => ({ zoneId: d.id, ...d.data() }));
          emit();
        }, () => {}),
        fsMod.onSnapshot(fsMod.collection(db, 'coupons'), (snap) => {
          state.coupons = snap.docs.map((d) => normalizeCoupon({ couponId: d.id, ...d.data() })).filter(Boolean);
          emit();
        }, () => {}),
        fsMod.onSnapshot(fsMod.collection(db, 'reviews'), (snap) => {
          state.reviews = snap.docs.map((d) => ({ reviewId: d.id, ...d.data() }));
          emit();
        }, () => {}),
        fsMod.onSnapshot(fsMod.collection(db, 'restaurantOffers'), (snap) => {
          state.restaurantOffers = snap.docs.map((d) => ({ offerId: d.id, ...d.data() }));
          emit();
        }, () => {})
      ];

      authUnsub = authMod.onAuthStateChanged(auth, async (user) => {
        clearDataUnsubs();
        if (!user) {
          state.orders = []; state.riders = []; state.riderLocations = {}; state.supportTickets = [];
          state.auditLogs = []; state.customerProfile = null; state.walletLedger = []; state.notifications = []; state.refunds = [];
          emit();
          return;
        }

        let isAdmin = false;
        try {
          const tk = await user.getIdTokenResult(false);
          isAdmin = tk.claims?.role === 'superadmin';
        } catch (_) {}

        dataUnsubs.push(fsMod.onSnapshot(
          fsMod.query(fsMod.collection(db, 'notifications'), fsMod.where('targetUid', '==', user.uid)),
          (snap) => {
            state.notifications = snap.docs.map((d) => ({ notifId: d.id, ...d.data() }))
              .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
            emit();
          }, () => {}
        ));

        const fallbackPull = async () => {
          try {
            const fresh = await SwadzyAPI.fetchMyOrders();
            if (!active) return;
            if (Array.isArray(fresh.orders)) {
              state.orders = fresh.orders;
              state.ordersLastSyncMs = Date.now();
              // AUDIT-01 FIX: NEVER clear state.ordersError or state.ordersListenerDead here!
              // The Firestore onSnapshot listener is still dead; polling must continue until onSnapshot recovers.
            }
            if (fresh.riderLocations && typeof fresh.riderLocations === 'object') {
              state.riderLocations = fresh.riderLocations;
            }
            emit();
          } catch (_) {}
        };

        const attachOrderListeners = () => {
          clearOrderUnsubs();
          const ordersQuery = isAdmin
            ? fsMod.collection(db, 'customerOrders')
            : fsMod.query(fsMod.collection(db, 'customerOrders'), fsMod.where('customerUid', '==', user.uid));
          const locsQuery = isAdmin
            ? fsMod.collection(db, 'riderLocations')
            : fsMod.query(fsMod.collection(db, 'riderLocations'), fsMod.where('customerUid', '==', user.uid));

          orderUnsubs.push(fsMod.onSnapshot(
            ordersQuery,
            (snap) => {
              state.orders = snap.docs.map((d) => ({ orderId: d.id, ...d.data() }))
                .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
              state.ordersError = '';
              state.ordersListenerDead = false;
              state.ordersLastSyncMs = Date.now();
              emit();
            },
            (err) => {
              console.error('[Swadzy] customerOrders live listener error:', err);
              state.ordersError = err?.message || err?.code || 'Live order sync interrupted';
              state.ordersListenerDead = true;
              emit();
              fallbackPull();
            }
          ));
          orderUnsubs.push(fsMod.onSnapshot(
            locsQuery,
            (snap) => {
              const locMap = {};
              snap.docs.forEach((d) => { locMap[d.id] = d.data(); });
              state.riderLocations = locMap;
              emit();
            },
            (err) => { console.error('[Swadzy] riderLocations listener error:', err); }
          ));
        };

        reconnectOrdersFn = attachOrderListeners;
        SwadzyAPI._reconnectOrdersListener = () => {
          if (active && reconnectOrdersFn && state.ordersListenerDead) {
            reconnectOrdersFn();
          }
        };

        attachOrderListeners();

        if (isAdmin) {
          dataUnsubs.push(fsMod.onSnapshot(fsMod.collection(db, 'riderProfiles'), (snap) => {
            state.riders = snap.docs.map((d) => ({ riderUid: d.id, ...d.data() }));
            emit();
          }, () => {}));
        } else {
          dataUnsubs.push(fsMod.onSnapshot(fsMod.doc(db, 'customerProfiles', user.uid), (s) => {
            state.customerProfile = s.exists() ? s.data() : null;
            emit();
          }, () => {}));
          dataUnsubs.push(fsMod.onSnapshot(
            fsMod.query(fsMod.collection(db, 'walletLedger'), fsMod.where('customerUid', '==', user.uid)),
            (snap) => {
              state.walletLedger = snap.docs.map((d) => ({ entryId: d.id, ...d.data() }))
                .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
              emit();
            }, () => {}
          ));
          dataUnsubs.push(fsMod.onSnapshot(
            fsMod.query(fsMod.collection(db, 'refunds'), fsMod.where('customerUid', '==', user.uid)),
            (snap) => {
              state.refunds = snap.docs.map((d) => ({ refundId: d.id, ...d.data() }))
                .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
              emit();
            }, () => {}
          ));
        }
      });
    });

    return () => {
      active = false;
      clearDataUnsubs();
      try { authUnsub && authUnsub(); } catch (_) {}
      pubUnsubs.forEach((u) => { try { u && u(); } catch (_) {} });
      pubUnsubs = [];
    };
  },

  async validateCoupon(code, subtotalPaise, { restaurantId = null, customerOrderCount = 0 } = {}) {
    const cl = String(code || '').trim().toUpperCase();
    if (!cl) throw new Error('Please enter a coupon code.');
    let cp = null;
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState();
      cp = normalizeCoupon(st.coupons.find((c) => c.code === cl && c.active));
    } else {
      const fb = await getFb();
      const snap = await fb.fsMod.getDoc(fb.fsMod.doc(fb.db, 'coupons', cl));
      if (snap.exists()) cp = normalizeCoupon({ couponId: snap.id, ...snap.data() });
    }
    if (!cp || !cp.active) throw new Error('Coupon not found or inactive.');
    if (cp.expiresAt && Date.parse(cp.expiresAt) < Date.now()) throw new Error(`Coupon ${cp.code} has expired.`);
    if (restaurantId && cp.allowedRestaurantIds?.length && !cp.allowedRestaurantIds.includes(restaurantId)) {
      throw new Error(`Coupon ${cp.code} is not valid for this restaurant.`);
    }
    if (cp.firstOrderOnly && Number(customerOrderCount || 0) > 0) {
      throw new Error(`Coupon ${cp.code} is valid on first order only.`);
    }
    if (cp.usageLimit !== null && cp.usedCount >= cp.usageLimit) throw new Error('Coupon usage limit reached.');
    if (subtotalPaise < cp.minimumOrderPaise) throw new Error(`Min order ₹${(cp.minimumOrderPaise / 100).toFixed(0)} required.`);
    const estDisc = calculateCouponDiscountPaise(cp, subtotalPaise);
    if (cp.budgetPaise !== null && (cp.spentPaise + estDisc) > cp.budgetPaise) {
      throw new Error(`Coupon ${cp.code} budget has been exhausted.`);
    }
    return { valid: true, ...cp };
  },

  async saveCustomerProfile(profile) {
    if (!IS_LIVE_FIREBASE) return { ok: true, profile };
    return await workerApi('/api/customer/profile', profile);
  },

  async createOrder(payload) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), calc = demoCalculateTotals(st, payload.restaurantId, payload.items, payload.couponCode);
      const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
      const orderId = 'ORD' + Date.now().toString(36).toUpperCase() + rand;
      const order = {
        orderId, customerUid: payload.customerUid || 'demo_customer_1', customerName: payload.customerName || 'Customer',
        restaurantId: payload.restaurantId, restaurantName: calc.rest.name,
        itemSnapshots: calc.itemSnapshots, subtotalPaise: calc.subtotalPaise, discountPaise: calc.discountPaise,
        deliveryFeePaise: calc.deliveryFeePaise, platformFeePaise: calc.platformFeePaise, taxPaise: calc.taxPaise, totalPaise: calc.totalPaise,
        couponCode: calc.appliedCoupon, deliveryAddressSnapshot: payload.deliveryAddress, customerInstructions: payload.customerInstructions || '',
        paymentMethod: 'COD', paymentStatus: 'COD_PENDING', orderStatus: 'PLACED',
        assignedRiderUid: null, preparationEstimateMins: calc.rest.defaultPrepMins || 20,
        pickupOtp: String(Math.floor(1000 + Math.random() * 9000)), deliveryOtp: String(Math.floor(1000 + Math.random() * 9000)),
        deliveryProofStatus: 'PENDING', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      };
      st.orders.unshift(order); saveDemoState(st); return { ok: true, orderId, totalPaise: order.totalPaise, order };
    }
    return await workerApi('/api/orders/create', payload);
  },

  async customerCancelOrder(orderId, reason) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), o = st.orders.find((x) => x.orderId === orderId);
      assertDemoTransition(o.orderStatus, 'CANCELLED');
      o.orderStatus = 'CANCELLED'; o.cancellationReason = reason; saveDemoState(st); return { ok: true };
    }
    return await workerApi('/api/orders/cancel', { orderId, reason });
  },

  async createReview(orderId, rating, comment) {
    const cleanRating = Math.round(Number(rating));
    if (!Number.isInteger(cleanRating) || cleanRating < 1 || cleanRating > 5) throw new Error('Please choose a rating between 1 and 5.');
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), o = st.orders.find((x) => x.orderId === orderId);
      if (!o || o.orderStatus !== 'DELIVERED') throw new Error('Order can only be rated after delivery.');
      st.reviews.unshift({ reviewId: 'rev_' + orderId, orderId, restaurantId: o.restaurantId, customerName: o.customerName, rating: cleanRating, comment: String(comment || '').trim(), createdAt: new Date().toISOString() });
      saveDemoState(st); return { ok: true };
    }
    return await workerApi('/api/reviews/create', { orderId, rating: cleanRating, comment: String(comment || '').trim() });
  },

  async createSupportTicket(ticket) {
    const subject = String(ticket.subject || '').trim();
    const message = String(ticket.message || '').trim();
    if (subject.length < 2 || subject.length > 150) throw new Error('Subject must be between 2 and 150 characters.');
    if (message.length < 3 || message.length > 1500) throw new Error('Message must be between 3 and 1500 characters.');
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState();
      st.supportTickets.unshift({ ticketId: 'TKT' + Date.now(), subject, message, status: 'open', createdAt: new Date().toISOString() });
      saveDemoState(st); return { ok: true };
    }
    const fb = await getFb();
    const user = requireSignedInUser(fb);
    const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
    const id = 'TKT' + Date.now().toString(36).toUpperCase() + rand;
    await fb.fsMod.setDoc(fb.fsMod.doc(fb.db, 'supportTickets', id), {
      ticketId: id, userUid: user.uid, userEmail: user.email || '', subject, message, status: 'open', createdAt: new Date().toISOString()
    });
    return { ok: true, ticketId: id };
  }
};
