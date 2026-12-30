import { isFirebaseConfigured, USE_SPARK_DIRECT_FIRESTORE } from './firebase-config.js';
import { getFirebaseServices } from './firebase-client.js';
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

export const SwadzyAPI = {
  isLive: IS_LIVE_FIREBASE,

  subscribeAll(callback) {
    if (!IS_LIVE_FIREBASE) return subscribeDemoState(callback);

    let active = true;
    let dataUnsubs = [];
    let pubUnsubs = [];
    let authUnsub = null;
    const state = {
      platformSettings: { brandName: 'Swadzy – Food Delivery', taxBps: 500, platformFeePaise: 500 },
      banners: [], coupons: [], restaurants: [], menuItems: [],
      orders: [], riders: [], riderLocations: {}, reviews: [], supportTickets: [], auditLogs: []
    };
    const emit = () => active && callback({ ...state });

    const clearDataUnsubs = () => {
      dataUnsubs.forEach((u) => { try { u && u(); } catch (_) {} });
      dataUnsubs = [];
    };

    getFirebaseServices().then((fb) => {
      if (!fb || !active) return;
      const { auth, db, authMod, fsMod } = fb;

      // Public catalog listeners (always readable — kept alive across auth state changes)
      pubUnsubs = [
        fsMod.onSnapshot(fsMod.doc(db, 'platformSettings', 'public'), (s) => {
          if (s.exists()) { state.platformSettings = s.data(); emit(); }
        }, () => {}),
        fsMod.onSnapshot(fsMod.collection(db, 'restaurants'), (snap) => {
          state.restaurants = snap.docs.map((d) => ({ restaurantId: d.id, ...d.data() }));
          emit();
        }, (err) => { console.error('[Swadzy] restaurants live listener error:', err); }),
        fsMod.onSnapshot(fsMod.collection(db, 'menuItems'), (snap) => {
          state.menuItems = snap.docs.map((d) => ({ itemId: d.id, ...d.data() }));
          emit();
        }, () => {}),
        fsMod.onSnapshot(fsMod.collection(db, 'banners'), (snap) => {
          state.banners = snap.docs.map((d) => ({ bannerId: d.id, ...d.data() }));
          emit();
        }, () => {}),
        fsMod.onSnapshot(fsMod.collection(db, 'coupons'), (snap) => {
          state.coupons = snap.docs.map((d) => ({ couponId: d.id, ...d.data() }));
          emit();
        }, () => {}),
        fsMod.onSnapshot(fsMod.collection(db, 'reviews'), (snap) => {
          state.reviews = snap.docs.map((d) => ({ reviewId: d.id, ...d.data() }));
          emit();
        }, () => {})
      ];

      // Auth-scoped listeners (respects strict Firestore Security Rules)
      authUnsub = authMod.onAuthStateChanged(auth, async (user) => {
        clearDataUnsubs();
        if (!user) {
          state.orders = []; state.riders = []; state.supportTickets = []; state.auditLogs = [];
          emit();
          return;
        }

        // Check if current user is Super Admin (platform_admins doc OR verified super admin email)
        let isAdmin = false;
        if (!isAdmin) {
          try {
            const admSnap = await fsMod.getDoc(fsMod.doc(db, 'platform_admins', user.uid));
            isAdmin = admSnap.exists() && admSnap.data().active === true;
          } catch (_) {}
        }

        if (isAdmin) {
          dataUnsubs.push(fsMod.onSnapshot(fsMod.collection(db, 'customerOrders'), (snap) => {
            state.orders = snap.docs.map((d) => ({ orderId: d.id, ...d.data() }))
              .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
            emit();
          }, () => {}));
          dataUnsubs.push(fsMod.onSnapshot(fsMod.collection(db, 'riderProfiles'), (snap) => {
            state.riders = snap.docs.map((d) => ({ riderUid: d.id, ...d.data() }));
            emit();
          }, () => {}));
          dataUnsubs.push(fsMod.onSnapshot(fsMod.collection(db, 'supportTickets'), (snap) => {
            state.supportTickets = snap.docs.map((d) => ({ ticketId: d.id, ...d.data() }));
            emit();
          }, () => {}));
          dataUnsubs.push(fsMod.onSnapshot(fsMod.collection(db, 'auditLogs'), (snap) => {
            state.auditLogs = snap.docs.map((d) => ({ logId: d.id, ...d.data() }));
            emit();
          }, () => {}));
        } else {
          // Scoped customer orders query
          const qMyOrders = fsMod.query(fsMod.collection(db, 'customerOrders'), fsMod.where('customerUid', '==', user.uid));
          dataUnsubs.push(fsMod.onSnapshot(qMyOrders, (snap) => {
            state.orders = snap.docs.map((d) => ({ orderId: d.id, ...d.data() }))
              .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
            emit();
          }, () => {}));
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

  async validateCoupon(code, subtotalPaise) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), cl = String(code || '').trim().toUpperCase();
      const cp = st.coupons.find((c) => c.code === cl && c.active);
      if (!cp) throw new Error('Coupon not found.');
      if (subtotalPaise < cp.minimumOrderPaise) throw new Error(`Min order ₹${cp.minimumOrderPaise / 100} required.`);
      return { valid: true, ...cp };
    }
    const fb = await getFb();
    const cl = String(code || '').trim().toUpperCase();
    const snap = await fb.fsMod.getDoc(fb.fsMod.doc(fb.db, 'coupons', cl));
    if (!snap.exists() || !snap.data().active) throw new Error('Coupon not found or inactive.');
    const cp = snap.data();
    if (subtotalPaise < Number(cp.minimumOrderPaise || 0)) {
      throw new Error(`Min order ₹${(cp.minimumOrderPaise / 100).toFixed(0)} required.`);
    }
    return { valid: true, ...cp };
  },

  async createOrder(payload) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), calc = demoCalculateTotals(st, payload.restaurantId, payload.items, payload.couponCode);
      const orderId = 'ORD' + Date.now().toString(36).toUpperCase();
      const order = {
        orderId, customerUid: payload.customerUid || 'demo_customer_1', customerName: payload.customerName || 'Customer',
        restaurantId: payload.restaurantId, restaurantName: calc.rest.name,
        itemSnapshots: calc.itemSnapshots, subtotalPaise: calc.subtotalPaise, discountPaise: calc.discountPaise,
        deliveryFeePaise: calc.deliveryFeePaise, platformFeePaise: calc.platformFeePaise, taxPaise: calc.taxPaise, totalPaise: calc.totalPaise,
        couponCode: calc.appliedCoupon, deliveryAddressSnapshot: payload.deliveryAddress, customerInstructions: payload.customerInstructions || '',
        paymentMethod: payload.paymentMethod || 'COD', paymentStatus: 'COD_PENDING', orderStatus: 'PLACED',
        assignedRiderUid: null, preparationEstimateMins: calc.rest.defaultPrepMins || 20,
        pickupOtp: String(Math.floor(1000 + Math.random() * 9000)), deliveryOtp: String(Math.floor(1000 + Math.random() * 9000)),
        deliveryProofStatus: 'PENDING', statusHistory: [{ status: 'PLACED', at: new Date().toISOString(), byRole: 'customer', note: 'Order placed' }],
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      };
      st.orders.unshift(order); saveDemoState(st); return { orderId, totalPaise: order.totalPaise, order };
    }

    const fb = await getFb();
    const user = requireSignedInUser(fb);
    const { db, fsMod } = fb;

    const restSnap = await fsMod.getDoc(fsMod.doc(db, 'restaurants', payload.restaurantId));
    if (!restSnap.exists() || !restSnap.data().isOpen) throw new Error('Restaurant is currently closed.');
    const rest = restSnap.data();

    // Fetch authoritative prices from Firestore
    let subtotalPaise = 0;
    const itemSnapshots = [];
    for (const line of payload.items) {
      const iSnap = await fsMod.getDoc(fsMod.doc(db, 'menuItems', line.itemId));
      if (!iSnap.exists() || !iSnap.data().availability) throw new Error(`Item unavailable: ${line.itemId}`);
      const it = iSnap.data();
      const vObj = (it.variants || []).find((v) => v.name === line.variantName);
      const addOns = (line.addOnNames || []).map((n) => (it.addOns || []).find((a) => a.name === n)).filter(Boolean);
      const unit = Math.max(0, Number(it.pricePaise) - Number(it.discountPaise || 0) + Number(vObj?.priceDeltaPaise || 0) + addOns.reduce((s, a) => s + Number(a.pricePaise || 0), 0));
      const qty = Math.max(1, Math.min(50, Number(line.quantity || 1)));
      const lineTotal = unit * qty;
      subtotalPaise += lineTotal;
      itemSnapshots.push({ itemId: iSnap.id, title: it.title, veg: Boolean(it.veg), quantity: qty, variantName: vObj?.name || null, selectedAddOns: addOns, unitPricePaise: unit, lineTotalPaise: lineTotal });
    }

    const psSnap = await fsMod.getDoc(fsMod.doc(db, 'platformSettings', 'public'));
    const ps = psSnap.exists() ? psSnap.data() : { taxBps: 500, platformFeePaise: 500 };

    let discountPaise = 0;
    let appliedCoupon = null;
    if (payload.couponCode) {
      const cp = await this.validateCoupon(payload.couponCode, subtotalPaise);
      discountPaise = cp.discountType === 'PERCENT'
        ? Math.min(Math.round(subtotalPaise * cp.discountValue / 100), cp.maxDiscountPaise || subtotalPaise)
        : Math.min(cp.discountValue, subtotalPaise);
      appliedCoupon = cp.code;
    }

    const deliveryFeePaise = Number(rest.deliveryFeePaise || 2500);
    const platformFeePaise = Number(ps.platformFeePaise || 500);
    const taxable = Math.max(0, subtotalPaise - discountPaise);
    const taxPaise = Math.round((taxable * Number(ps.taxBps || 500)) / 10000);
    const totalPaise = taxable + deliveryFeePaise + platformFeePaise + taxPaise;

    const orderId = 'ORD' + Date.now().toString(36).toUpperCase();
    const order = {
      orderId, customerUid: user.uid, customerName: user.displayName || user.email,
      restaurantId: payload.restaurantId, restaurantName: rest.name,
      itemSnapshots, subtotalPaise, discountPaise, deliveryFeePaise, platformFeePaise, taxPaise, totalPaise,
      couponCode: appliedCoupon, deliveryAddressSnapshot: payload.deliveryAddress,
      customerInstructions: String(payload.customerInstructions || '').slice(0, 300),
      paymentMethod: 'COD', paymentStatus: 'COD_PENDING', orderStatus: 'PLACED',
      assignedRiderUid: null, preparationEstimateMins: rest.defaultPrepMins || 20,
      pickupOtp: String(Math.floor(1000 + Math.random() * 9000)),
      deliveryOtp: String(Math.floor(1000 + Math.random() * 9000)),
      deliveryProofStatus: 'PENDING',
      statusHistory: [{ status: 'PLACED', at: new Date().toISOString(), byRole: 'customer', note: 'Order placed' }],
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };

    await fsMod.setDoc(fsMod.doc(db, 'orders', orderId), order);
    return { orderId, totalPaise, order };
  },

  async restaurantAcceptOrder(orderId, prepMins = 20) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), o = st.orders.find((x) => x.orderId === orderId);
      assertDemoTransition(o.orderStatus, 'ACCEPTED'); o.orderStatus = 'ACCEPTED'; o.preparationEstimateMins = Number(prepMins) || 20;
      saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    await fb.fsMod.updateDoc(fb.fsMod.doc(fb.db, 'orders', orderId), { orderStatus: 'ACCEPTED', preparationEstimateMins: Number(prepMins) || 20, updatedAt: new Date().toISOString() });
    return { ok: true };
  },

  async restaurantRejectOrder(orderId, reason) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), o = st.orders.find((x) => x.orderId === orderId);
      assertDemoTransition(o.orderStatus, 'REJECTED'); o.orderStatus = 'REJECTED'; o.cancellationReason = reason;
      saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    await fb.fsMod.updateDoc(fb.fsMod.doc(fb.db, 'orders', orderId), { orderStatus: 'REJECTED', cancellationReason: reason, updatedAt: new Date().toISOString() });
    return { ok: true };
  },

  async updateKitchenStatus(orderId, nextStatus) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), o = st.orders.find((x) => x.orderId === orderId);
      assertDemoTransition(o.orderStatus, nextStatus); o.orderStatus = nextStatus;
      saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    await fb.fsMod.updateDoc(fb.fsMod.doc(fb.db, 'orders', orderId), { orderStatus: nextStatus, updatedAt: new Date().toISOString() });
    return { ok: true };
  },

  async acceptDelivery(orderId, riderUid = 'demo_rider_1') {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), o = st.orders.find((x) => x.orderId === orderId), r = st.riders.find((x) => x.riderUid === riderUid);
      if (o.assignedRiderUid) throw new Error('Atomic lock: already claimed by another rider.');
      assertDemoTransition(o.orderStatus, 'RIDER_ASSIGNED');
      o.orderStatus = 'RIDER_ASSIGNED'; o.assignedRiderUid = riderUid; r.currentAssignmentId = orderId;
      saveDemoState(st); return { ok: true };
    }
    // ATOMIC FIRESTORE TRANSACTION (works on 100% Free Spark Plan!)
    const fb = await getFb();
    const user = requireSignedInUser(fb);
    const ref = fb.fsMod.doc(fb.db, 'orders', orderId);
    await fb.fsMod.runTransaction(fb.db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) throw new Error('Order not found.');
      const o = snap.data();
      if (o.assignedRiderUid) throw new Error('Order already claimed by another rider.');
      if (o.orderStatus !== 'READY_FOR_PICKUP') throw new Error('Order not ready for pickup.');
      tx.update(ref, { orderStatus: 'RIDER_ASSIGNED', assignedRiderUid: user.uid, updatedAt: new Date().toISOString() });
    });
    return { ok: true };
  },

  async confirmPickup(orderId, pickupOtp) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), o = st.orders.find((x) => x.orderId === orderId);
      if (String(pickupOtp).trim() !== String(o.pickupOtp)) throw new Error('Invalid Pickup OTP.');
      o.orderStatus = 'OUT_FOR_DELIVERY'; saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    const ref = fb.fsMod.doc(fb.db, 'orders', orderId);
    const snap = await fb.fsMod.getDoc(ref);
    if (!snap.exists() || String(pickupOtp).trim() !== String(snap.data().pickupOtp)) throw new Error('Invalid Pickup OTP.');
    await fb.fsMod.updateDoc(ref, { orderStatus: 'OUT_FOR_DELIVERY', updatedAt: new Date().toISOString() });
    return { ok: true };
  },

  async updateRiderLocation(orderId, coords, sharingEnabled = true) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), o = st.orders.find((x) => x.orderId === orderId); if (!o) return;
      st.riderLocations[orderId] = { orderId, riderUid: o.assignedRiderUid, lat: coords.lat, lng: coords.lng, accuracyMeters: coords.accuracyMeters || 15, active: sharingEnabled, timestampMs: Date.now() };
      saveDemoState(st); return;
    }
    const fb = await getFb(); const user = requireSignedInUser(fb);
    const oSnap = await fb.fsMod.getDoc(fb.fsMod.doc(fb.db, 'orders', orderId));
    if (!oSnap.exists()) return;
    await fb.fsMod.setDoc(fb.fsMod.doc(fb.db, 'riderLocations', orderId), {
      orderId, riderUid: user.uid, customerUid: oSnap.data().customerUid,
      lat: coords.lat, lng: coords.lng, accuracyMeters: coords.accuracyMeters || 15,
      active: Boolean(sharingEnabled), timestampMs: Date.now()
    }, { merge: true });
  },

  async completeDelivery(orderId, deliveryOtp, codCollected) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), o = st.orders.find((x) => x.orderId === orderId);
      if (String(deliveryOtp).trim() !== String(o.deliveryOtp)) throw new Error('Invalid Delivery OTP.');
      if (o.paymentMethod === 'COD' && !codCollected) throw new Error('Confirm COD collected.');
      o.orderStatus = 'DELIVERED'; o.paymentStatus = 'COD_COLLECTED'; o.deliveryProofStatus = 'OTP_VERIFIED';
      saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    const ref = fb.fsMod.doc(fb.db, 'orders', orderId);
    const snap = await fb.fsMod.getDoc(ref);
    if (!snap.exists() || String(deliveryOtp).trim() !== String(snap.data().deliveryOtp)) throw new Error('Invalid Delivery OTP.');
    await fb.fsMod.updateDoc(ref, { orderStatus: 'DELIVERED', paymentStatus: 'COD_COLLECTED', deliveryProofStatus: 'OTP_VERIFIED', updatedAt: new Date().toISOString() });
    await fb.fsMod.setDoc(fb.fsMod.doc(fb.db, 'riderLocations', orderId), { active: false }, { merge: true });
    return { ok: true };
  },

  async customerCancelOrder(orderId, reason) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), o = st.orders.find((x) => x.orderId === orderId);
      o.orderStatus = 'CANCELLED'; o.cancellationReason = reason; saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    await fb.fsMod.updateDoc(fb.fsMod.doc(fb.db, 'orders', orderId), { orderStatus: 'CANCELLED', cancellationReason: reason, updatedAt: new Date().toISOString() });
    return { ok: true };
  },

  async adminCancelOrder(orderId, reason) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), o = st.orders.find((x) => x.orderId === orderId);
      o.orderStatus = 'CANCELLED'; o.cancellationReason = reason; saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    await fb.fsMod.updateDoc(fb.fsMod.doc(fb.db, 'orders', orderId), { orderStatus: 'CANCELLED', cancellationReason: reason, updatedAt: new Date().toISOString() });
    return { ok: true };
  },

  async createReview(orderId, rating, comment) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), o = st.orders.find((x) => x.orderId === orderId);
      st.reviews.unshift({ reviewId: 'rev_' + Date.now(), orderId, restaurantId: o.restaurantId, customerName: o.customerName, rating: Number(rating), comment, createdAt: new Date().toISOString() });
      saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); const user = requireSignedInUser(fb);
    const oSnap = await fb.fsMod.getDoc(fb.fsMod.doc(fb.db, 'orders', orderId));
    await fb.fsMod.setDoc(fb.fsMod.doc(fb.db, 'reviews', 'rev_' + orderId), {
      reviewId: 'rev_' + orderId, orderId, customerUid: user.uid, customerName: user.email,
      restaurantId: oSnap.data().restaurantId, rating: Number(rating), comment, createdAt: new Date().toISOString()
    });
    return { ok: true };
  },

  async saveMenuItem(item) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), idx = st.menuItems.findIndex((m) => m.itemId === item.itemId);
      if (idx >= 0) st.menuItems[idx] = { ...st.menuItems[idx], ...item }; else st.menuItems.push({ ...item, itemId: 'item_' + Date.now() });
      saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    const id = item.itemId || 'item_' + Date.now();
    await fb.fsMod.setDoc(fb.fsMod.doc(fb.db, 'menuItems', id), { ...item, itemId: id }, { merge: true });
    return { ok: true };
  },

  async deleteMenuItem(itemId) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(); st.menuItems = st.menuItems.filter((m) => m.itemId !== itemId); saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    await fb.fsMod.deleteDoc(fb.fsMod.doc(fb.db, 'menuItems', itemId));
    return { ok: true };
  },

  async updateRestaurantProfile(restaurantId, updates) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(); const r = st.restaurants.find((x) => x.restaurantId === restaurantId);
      if (r) Object.assign(r, updates); saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    await fb.fsMod.setDoc(fb.fsMod.doc(fb.db, 'restaurants', restaurantId), updates, { merge: true });
    return { ok: true };
  },

  async adminApproveEntity(entityType, entityId, approvalStatus) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState();
      const arr = entityType === 'restaurant' ? st.restaurants : st.riders;
      const key = entityType === 'restaurant' ? 'restaurantId' : 'riderUid';
      const e = arr.find((x) => x[key] === entityId); if (e) e.approvalStatus = approvalStatus;
      saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    const col = entityType === 'restaurant' ? 'restaurants' : 'riderProfiles';
    await fb.fsMod.updateDoc(fb.fsMod.doc(fb.db, col, entityId), { approvalStatus });
    return { ok: true };
  },

  async adminSaveCoupon(coupon) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(), idx = st.coupons.findIndex((c) => c.code === coupon.code);
      if (idx >= 0) st.coupons[idx] = { ...st.coupons[idx], ...coupon }; else st.coupons.push({ ...coupon, couponId: coupon.code, usedCount: 0 });
      saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    await fb.fsMod.setDoc(fb.fsMod.doc(fb.db, 'coupons', coupon.code), { ...coupon, couponId: coupon.code }, { merge: true });
    return { ok: true };
  },

  async adminUpdateSettings(publicSettings) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(); st.platformSettings = { ...st.platformSettings, ...publicSettings }; saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    await fb.fsMod.setDoc(fb.fsMod.doc(fb.db, 'platformSettings', 'public'), publicSettings, { merge: true });
    return { ok: true };
  },

  async createSupportTicket(ticket) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState(); st.supportTickets.unshift({ ticketId: 'TKT' + Date.now(), ...ticket, status: 'open', createdAt: new Date().toISOString() });
      saveDemoState(st); return { ok: true };
    }
    const fb = await getFb(); const user = requireSignedInUser(fb);
    const id = 'TKT' + Date.now().toString(36).toUpperCase();
    await fb.fsMod.setDoc(fb.fsMod.doc(fb.db, 'supportTickets', id), { ticketId: id, userUid: user.uid, ...ticket, status: 'open', createdAt: new Date().toISOString() });
    return { ok: true };
  },

  async adminCreateRestaurant(payload) {
    const name = String(payload.name || '').trim();
    const address = String(payload.address || '').trim();
    const phone = String(payload.phone || '').trim();
    const imageUrl = String(payload.imageUrl || '').trim();
    const description = String(payload.description || '').trim();
    const cuisines = Array.isArray(payload.cuisines)
      ? payload.cuisines.map((c) => String(c).trim()).filter(Boolean)
      : String(payload.cuisines || '').split(',').map((c) => c.trim()).filter(Boolean);
    const openingHours = String(payload.openingHours || '10:00 AM - 11:00 PM').trim();
    const deliveryFeePaise = Math.max(0, Math.round(Number(payload.deliveryFeeInr ?? 25) * 100));
    const minimumOrderPaise = Math.max(0, Math.round(Number(payload.minimumOrderInr ?? 99) * 100));
    const defaultPrepMins = Math.max(5, Math.min(120, Math.round(Number(payload.defaultPrepMins ?? 20))));
    const lat = Number(payload.lat ?? 24.5385);
    const lng = Number(payload.lng ?? 81.3070);

    if (name.length < 2) throw new Error('Restaurant name must be at least 2 characters.');
    if (address.length < 3) throw new Error('Valid restaurant address is required.');
    if (!cuisines.length) throw new Error('Please enter at least one cuisine (e.g. North Indian, Fast Food).');
    if (imageUrl && !/^https?:\/\//i.test(imageUrl)) throw new Error('Image URL must start with http:// or https://');

    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24) || 'rest';
    const restaurantId = `rest_${slug}_${Date.now().toString(36)}`;
    const normKey = `${name.toLowerCase()}|${address.toLowerCase()}`;

    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState();
      const dup = (st.restaurants || []).find((r) => `${String(r.name || '').trim().toLowerCase()}|${String(r.address || '').trim().toLowerCase()}` === normKey);
      if (dup) throw new Error(`Restaurant "${name}" at this address already exists.`);
      const docData = {
        restaurantId, ownerUid: 'demo_owner_admin', name, phone, imageUrl, description, address, lat, lng,
        cuisines, openingHours, isOpen: true, approvalStatus: 'approved',
        deliveryFeePaise, minimumOrderPaise, defaultPrepMins,
        ratingAvg: 4.5, ratingCount: 0,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      };
      st.restaurants.unshift(docData);
      saveDemoState(st);
      return { ok: true, verified: true, restaurantId, restaurant: docData };
    }

    const fb = await getFb();
    const user = requireSignedInUser(fb);
    const { db, fsMod } = fb;

    // Duplicate prevention check against live Firestore
    const existingSnap = await fsMod.getDocs(fsMod.collection(db, 'restaurants'));
    const duplicate = existingSnap.docs.find((d) => {
      const r = d.data();
      return `${String(r.name || '').trim().toLowerCase()}|${String(r.address || '').trim().toLowerCase()}` === normKey;
    });
    if (duplicate) {
      throw new Error(`Duplicate blocked: "${name}" already exists at this address.`);
    }

    const docData = {
      restaurantId,
      ownerUid: user.uid,
      name,
      phone,
      imageUrl,
      description: description || `${cuisines.join(', ')} freshly prepared.`,
      address,
      lat,
      lng,
      cuisines,
      openingHours,
      isOpen: true,
      approvalStatus: 'approved',
      deliveryFeePaise,
      minimumOrderPaise,
      defaultPrepMins,
      ratingAvg: 4.5,
      ratingCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const restRef = fsMod.doc(db, 'restaurants', restaurantId);
    try {
      await fsMod.setDoc(restRef, docData);
    } catch (err) {
      if (String(err.code || err.message).includes('permission')) {
        throw new Error('Firebase Permission Denied: Publish updated firestore.rules and sign in with your Super Admin email.');
      }
      throw err;
    }

    // Strict Read-Back Verification from Firestore before reporting success
    const verifySnap = await fsMod.getDoc(restRef);
    if (!verifySnap.exists()) {
      throw new Error('Write verification failed: Restaurant record not found in Firestore after save.');
    }
    const saved = verifySnap.data();
    if (saved.name !== name || saved.approvalStatus !== 'approved') {
      throw new Error('Write verification failed: Saved restaurant fields are incomplete.');
    }

    return { ok: true, verified: true, restaurantId, restaurant: saved };
  },

  async adminToggleRestaurantOpen(restaurantId, nextIsOpen) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState();
      const r = (st.restaurants || []).find((x) => x.restaurantId === restaurantId);
      if (r) r.isOpen = Boolean(nextIsOpen);
      saveDemoState(st);
      return { ok: true, verified: true, isOpen: Boolean(nextIsOpen) };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    const ref = fb.fsMod.doc(fb.db, 'restaurants', restaurantId);
    await fb.fsMod.updateDoc(ref, { isOpen: Boolean(nextIsOpen), updatedAt: new Date().toISOString() });
    const snap = await fb.fsMod.getDoc(ref);
    if (!snap.exists() || snap.data().isOpen !== Boolean(nextIsOpen)) {
      throw new Error('Status update could not be verified in Firestore.');
    }
    return { ok: true, verified: true, isOpen: snap.data().isOpen };
  },

  async adminDeleteRestaurant(restaurantId) {
    if (!IS_LIVE_FIREBASE) {
      const st = loadDemoState();
      st.restaurants = (st.restaurants || []).filter((x) => x.restaurantId !== restaurantId);
      st.menuItems = (st.menuItems || []).filter((m) => m.restaurantId !== restaurantId);
      saveDemoState(st);
      return { ok: true, verified: true };
    }
    const fb = await getFb(); requireSignedInUser(fb);
    const { db, fsMod } = fb;
    const restRef = fsMod.doc(db, 'restaurants', restaurantId);
    await fsMod.deleteDoc(restRef);
    // Clean up linked menu items for this restaurant
    try {
      const q = fsMod.query(fsMod.collection(db, 'menuItems'), fsMod.where('restaurantId', '==', restaurantId));
      const mSnap = await fsMod.getDocs(q);
      await Promise.all(mSnap.docs.map((d) => fsMod.deleteDoc(d.ref)));
    } catch (_) {}
    const checkSnap = await fsMod.getDoc(restRef);
    if (checkSnap.exists()) {
      throw new Error('Delete verification failed: Restaurant still exists in Firestore.');
    }
    return { ok: true, verified: true };
  },

  async seedLiveInitialData() {
    const fb = await getFb();
    const user = requireSignedInUser(fb);
    const { db, fsMod } = fb;

    const restRef = fsMod.doc(db, 'restaurants', 'rest_tandoor');
    const itemRef = fsMod.doc(db, 'menuItems', 'item_paneer');

    await fsMod.setDoc(fsMod.doc(db, 'platformSettings', 'public'), {
      brandName: 'Swadzy – Food Delivery', taxBps: 500, platformFeePaise: 500, supportEmail: user.email
    }, { merge: true });
    await fsMod.setDoc(fsMod.doc(db, 'banners', 'ban_1'), {
      bannerId: 'ban_1', title: 'Flat 20% OFF on First Order', subtitle: 'Use code SWADZY20 on orders above ₹199', active: true
    });
    await fsMod.setDoc(fsMod.doc(db, 'coupons', 'SWADZY20'), {
      couponId: 'SWADZY20', code: 'SWADZY20', active: true, minimumOrderPaise: 19900, discountType: 'PERCENT', discountValue: 20, maxDiscountPaise: 12000
    });
    await fsMod.setDoc(restRef, {
      restaurantId: 'rest_tandoor', ownerUid: user.uid, name: 'Royal Tandoor & Curry House',
      phone: '+91-7804872610', imageUrl: '',
      description: 'Authentic North Indian clay-oven breads, rich gravies, and royal thalis.',
      address: 'Main Market, Govindgarh', cuisines: ['North Indian', 'Tandoor', 'Biryani'],
      openingHours: '10:00 AM - 11:00 PM', isOpen: true, approvalStatus: 'approved',
      deliveryFeePaise: 2500, minimumOrderPaise: 14900, defaultPrepMins: 20, ratingAvg: 4.6, ratingCount: 12,
      updatedAt: new Date().toISOString()
    });
    await fsMod.setDoc(itemRef, {
      itemId: 'item_paneer', restaurantId: 'rest_tandoor', title: 'Paneer Tikka Masala',
      description: 'Char-grilled cottage cheese in spiced tomato-cashew gravy.',
      pricePaise: 24900, discountPaise: 0, veg: true, availability: true, stock: 50,
      variants: [{ name: 'Half', priceDeltaPaise: 0 }, { name: 'Full', priceDeltaPaise: 14000 }],
      addOns: [{ name: 'Butter Naan (2 pcs)', pricePaise: 6000 }]
    });

    // Strict Read-Back Verification of both Restaurant & Linked Menu Item
    const [rVerify, mVerify] = await Promise.all([fsMod.getDoc(restRef), fsMod.getDoc(itemRef)]);
    if (!rVerify.exists() || rVerify.data().approvalStatus !== 'approved') {
      throw new Error('Verification failed: Restaurant was not saved properly in Firestore.');
    }
    if (!mVerify.exists() || !mVerify.data().availability) {
      throw new Error('Verification failed: Linked menu item was not saved properly in Firestore.');
    }

    return { ok: true, verified: true, restaurantId: 'rest_tandoor', itemId: 'item_paneer' };
  }
};
