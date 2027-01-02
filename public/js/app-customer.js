import { SwadzyAPI, calculateCouponDiscountPaise, shouldPollMyOrders } from './api-service.js';
import { workerApi } from './staff-auth.js';
import { renderEnvBanner, openAuthModal, getCurrentDemoUser, subscribeAuthState, signOutUser, isCustomerVerifiedUser, resendVerificationEmail, refreshVerificationStatus } from './auth-ui.js';
import { ORDER_STEPS, STATUS_LABELS, statusBadgeClass } from './state-machine.js';
import { computeDistanceAndEta, requestBrowserGps, isLocationStale, haversineKm, parseOptionalCoord, isDefaultLegacyRewaCoords, evaluateGpsAccuracy, GPS_ACCURACY_WARN_METERS, resolveLiveRiderTracking } from './geo-utils.js';
import { createPlaceOrderGuard, createCheckoutFormStore, PLACE_ORDER_PROGRESS_MS } from './checkout-state.js';
import { escapeHtml, formatINR, formatTimeAgo, showToast, confirmDialog, registerServiceWorker } from './ui-utils.js';
import { openNotificationsModal, triggerLocalBrowserNotification, enableFcmPushNotifications, unregisterFcmPushToken } from './notifications.js';
import { resolveVariantFinalPricePaise, computeCustomerUnitPricePaise, getDishPriceRangePaise } from './pricing-utils.js';
import { renderOrderTrackingMap, cleanupStaleMaps, sanitizeTelHref } from './map-view.js';

registerServiceWorker();
renderEnvBanner();

const CART_STORAGE_KEY = 'swadzy_v4_cart';
const ADDR_STORAGE_KEY = 'swadzy_v4_addresses';
const FAV_STORAGE_KEY = 'swadzy_v4_favorites';

let appState = null;
let currentUser = getCurrentDemoUser('customer');
let paymentConfig = { codEnabled: true, razorpayEnabled: false, onlinePaymentLabel: 'Abhi available nahi', disabledMessage: 'Online Payment abhi available nahi hai. Kripya Cash on Delivery (COD) chunein.', razorpayKeyId: null };

function loadJsonLS(key, fallback) {
  try { const r = localStorage.getItem(key); return r ? JSON.parse(r) : fallback; } catch (_) { return fallback; }
}
function saveJsonLS(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch (_) {}
}

let activeTab = 'home'; // home | restaurant | cart | orders | profile
let selectedRestaurantId = null;
let highlightedItemId = null;
let searchQuery = '';
let selectedCuisine = 'All';
let vegOnly = false;
let minRatingFilter = 0;
let maxPriceFilter = 0; // paise (0 = any)
let onlyFavorites = false;
let offersOnly = false;
let ordersViewMode = 'active'; // active | past
let menuSearchQuery = '';
let billExpanded = true;
let gstDetailsOpen = false;
let homePageLimit = 12;
let cart = loadJsonLS(CART_STORAGE_KEY, []);
let appliedCoupon = null;
let useWallet = false;
function sanitizeSavedAddress(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const line1 = String(raw.line1 || '').trim();
  if (!line1) return null;
  return {
    id: String(raw.id || 'addr_' + Date.now().toString(36)),
    label: String(raw.label || 'Home').trim(),
    line1,
    landmark: String(raw.landmark || '').trim(),
    city: String(raw.city || '').trim(),
    lat: parseOptionalCoord(raw.lat, -90, 90),
    lng: parseOptionalCoord(raw.lng, -180, 180)
  };
}

let localAddresses = (loadJsonLS(ADDR_STORAGE_KEY, []) || []).map(sanitizeSavedAddress).filter(Boolean);
let selectedAddressId = localAddresses[0]?.id || '';
let deliveryAddress = localAddresses[0]
  ? { ...localAddresses[0], accuracyMeters: null, locationConsent: false }
  : { id: '', label: 'Home', line1: '', landmark: '', city: '', lat: null, lng: null, accuracyMeters: null, locationConsent: false };
let localFavorites = loadJsonLS(FAV_STORAGE_KEY, []);
const placeOrderGuard = createPlaceOrderGuard();
const checkoutFormStore = createCheckoutFormStore({
  line1: deliveryAddress.line1 || '',
  landmark: deliveryAddress.landmark || '',
  phone: deliveryAddress.phone || '',
  instructions: '',
  couponInput: '',
  paymentMethod: 'COD'
});
let placeOrderSlowTimer = null;
let checkoutQuote = null;
let checkoutQuoteKey = '';
let checkoutQuoteLoading = false;
let checkoutQuoteError = '';
let checkoutQuoteSeq = 0;

let ordersRenderSeq = 0;
let pendingBackgroundRender = false;
let lastNotifIdSeen = null;
let syncedProfileAddressUid = null;
// Tracks which saved address line1 the current coords belong to (null = freshly captured mobile GPS for current draft)
let gpsAnchorLine1 = localAddresses[0]?.lat != null ? (localAddresses[0]?.line1 || '') : null;
let ordersSyncTimer = null;
let ordersRefreshing = false;

function persistActiveGpsDraft() {
  try {
    const fDraft = checkoutFormStore.getAll();
    sessionStorage.setItem('swadzy_gps_draft_v1', JSON.stringify({
      line1: deliveryAddress.line1 || fDraft.line1 || '',
      landmark: deliveryAddress.landmark || fDraft.landmark || '',
      phone: deliveryAddress.phone || fDraft.phone || '',
      instructions: fDraft.instructions || '',
      couponInput: fDraft.couponInput || '',
      lat: parseOptionalCoord(deliveryAddress.lat, -90, 90),
      lng: parseOptionalCoord(deliveryAddress.lng, -180, 180),
      accuracyMeters: Number.isFinite(Number(deliveryAddress.accuracyMeters)) ? Number(deliveryAddress.accuracyMeters) : null,
      locationConsent: Boolean(deliveryAddress.locationConsent),
      gpsAnchorLine1
    }));
  } catch (_) {}
}

// Restore captured GPS & typed checkout draft across reloads in same session
(function restoreGpsDraft() {
  try {
    const raw = sessionStorage.getItem('swadzy_gps_draft_v1');
    if (!raw) return;
    const d = JSON.parse(raw);
    if (d && typeof d === 'object') {
      if (!deliveryAddress.line1 && d.line1) deliveryAddress.line1 = d.line1;
      if (!deliveryAddress.landmark && d.landmark) deliveryAddress.landmark = d.landmark;
      if (!deliveryAddress.phone && d.phone) deliveryAddress.phone = d.phone;
      checkoutFormStore.patch({
        line1: deliveryAddress.line1 || d.line1 || '',
        landmark: deliveryAddress.landmark || d.landmark || '',
        phone: deliveryAddress.phone || d.phone || '',
        instructions: d.instructions || '',
        couponInput: d.couponInput || ''
      });
      const lat = parseOptionalCoord(d.lat, -90, 90);
      const lng = parseOptionalCoord(d.lng, -180, 180);
      if (lat !== null && lng !== null) {
        deliveryAddress.lat = lat;
        deliveryAddress.lng = lng;
        deliveryAddress.accuracyMeters = Number.isFinite(Number(d.accuracyMeters)) ? Number(d.accuracyMeters) : null;
        deliveryAddress.locationConsent = true;
        gpsAnchorLine1 = d.gpsAnchorLine1 ?? null;
      }
    }
  } catch (_) {}
})();

function buildCurrentQuoteKey() {
  if (!cart.length) return '';
  return JSON.stringify({
    r: cart[0].restaurantId,
    items: cart.map((c) => `${c.itemId}|${c.variantName || ''}|${(c.addOnNames || []).join(',')}|${c.quantity}`),
    cpn: appliedCoupon?.code || '',
    w: Boolean(useWallet),
    lat: parseOptionalCoord(deliveryAddress.lat, -90, 90),
    lng: parseOptionalCoord(deliveryAddress.lng, -180, 180),
    uid: currentUser?.uid || ''
  });
}

async function fetchCheckoutQuote(force = false) {
  if (!SwadzyAPI.isLive || !cart.length || !currentUser || currentUser.isGuest || !currentUser.uid) {
    checkoutQuote = null;
    checkoutQuoteKey = '';
    checkoutQuoteError = '';
    checkoutQuoteLoading = false;
    return null;
  }
  const key = buildCurrentQuoteKey();
  if (!force && key === checkoutQuoteKey && (checkoutQuote || checkoutQuoteLoading)) {
    return checkoutQuote;
  }
  const seq = ++checkoutQuoteSeq;
  checkoutQuoteKey = key;
  checkoutQuoteLoading = true;
  checkoutQuoteError = '';
  try {
    const res = await workerApi('/api/orders/quote', {
      restaurantId: cart[0].restaurantId,
      items: cart.map((c) => ({ itemId: c.itemId, quantity: c.quantity, variantName: c.variantName, addOnNames: c.addOnNames })),
      deliveryAddress: {
        line1: deliveryAddress.line1 || '',
        landmark: deliveryAddress.landmark || '',
        lat: parseOptionalCoord(deliveryAddress.lat, -90, 90),
        lng: parseOptionalCoord(deliveryAddress.lng, -180, 180)
      },
      couponCode: appliedCoupon?.code || null,
      useWallet
    });
    if (seq !== checkoutQuoteSeq) return checkoutQuote;
    checkoutQuote = res.quote || null;
    checkoutQuoteError = '';
    checkoutQuoteLoading = false;
    if (activeTab === 'cart') updateCheckoutBillSummaryDom();
    return checkoutQuote;
  } catch (err) {
    if (seq !== checkoutQuoteSeq) return null;
    checkoutQuote = null;
    checkoutQuoteError = err.message || 'Could not compute server quote.';
    checkoutQuoteLoading = false;
    if (activeTab === 'cart') updateCheckoutBillSummaryDom();
    return null;
  }
}

function scheduleSlowProgressRefresh() {
  if (placeOrderSlowTimer) { clearTimeout(placeOrderSlowTimer); placeOrderSlowTimer = null; }
  if (!placeOrderGuard.isLocked()) return;
  const remaining = Math.max(0, PLACE_ORDER_PROGRESS_MS - placeOrderGuard.getElapsedMs());
  if (remaining > 0) {
    placeOrderSlowTimer = setTimeout(() => {
      placeOrderSlowTimer = null;
      if (placeOrderGuard.isLocked() && activeTab === 'cart') {
        const fill = document.getElementById('place-order-progress-fill');
        if (fill) fill.classList.add('is-slow');
      }
    }, remaining + 50);
  }
}

async function syncOrdersLiveFromServer(silent = true) {
  if (!SwadzyAPI.isLive || !currentUser || currentUser.isGuest || !currentUser.uid || ordersRefreshing) return;
  if (currentUser.role && !['customer', 'superadmin'].includes(currentUser.role)) return;
  ordersRefreshing = true;
  try {
    const fresh = await SwadzyAPI.fetchMyOrders();
    if (!appState) return;
    let changed = false;
    if (Array.isArray(fresh.orders)) {
      const prevSig = JSON.stringify((appState.orders || []).map((o) => `${o.orderId}:${o.orderStatus}:${o.paymentStatus}:${o.assignedRiderUid || ''}:${o.updatedAt || ''}`));
      const nextSig = JSON.stringify(fresh.orders.map((o) => `${o.orderId}:${o.orderStatus}:${o.paymentStatus}:${o.assignedRiderUid || ''}:${o.updatedAt || ''}`));
      if (prevSig !== nextSig) {
        appState = { ...appState, orders: fresh.orders, ordersLastSyncMs: Date.now() };
        changed = true;
      }
    }
    if (fresh.riderLocations && typeof fresh.riderLocations === 'object') {
      const prevLoc = JSON.stringify(appState.riderLocations || {});
      const nextLoc = JSON.stringify(fresh.riderLocations);
      if (prevLoc !== nextLoc) {
        appState = { ...appState, riderLocations: fresh.riderLocations };
        changed = true;
      }
    }
    if (changed && activeTab === 'orders') render(true);
    if (!silent) showToast('Order status refreshed!', 'info');
  } catch (err) {
    if (!silent) showToast(err.message || 'Could not refresh orders', 'error');
  } finally {
    ordersRefreshing = false;
  }
}

function syncOrdersPollingLoop() {
  const shouldPoll = shouldPollMyOrders({
    isLive: SwadzyAPI.isLive,
    activeTab,
    currentUser,
    ordersError: appState?.ordersError || '',
    ordersListenerDead: Boolean(appState?.ordersListenerDead)
  });
  if (shouldPoll && !ordersSyncTimer) {
    ordersSyncTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      syncOrdersLiveFromServer(true);
    }, 10000);
  } else if (!shouldPoll && ordersSyncTimer) {
    clearInterval(ordersSyncTimer);
    ordersSyncTimer = null;
  }
}

function loadRazorpaySdk() {
  return new Promise((resolve, reject) => {
    if (window.Razorpay) return resolve(window.Razorpay);
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.async = true;
    s.onload = () => window.Razorpay ? resolve(window.Razorpay) : reject(new Error('Razorpay SDK unavailable.'));
    s.onerror = () => reject(new Error('Failed to load Razorpay Checkout SDK.'));
    document.head.appendChild(s);
  });
}

async function launchRazorpayCheckout(orderId, customer) {
  const rzpData = await workerApi('/api/payments/razorpay/create-order', { orderId });
  const RazorpayCtor = await loadRazorpaySdk();
  return new Promise((resolve, reject) => {
    const rzp = new RazorpayCtor({
      key: rzpData.keyId,
      amount: rzpData.amountPaise,
      currency: rzpData.currency || 'INR',
      name: 'Swadzy – Food Delivery',
      description: `Order #${orderId}`,
      order_id: rzpData.razorpayOrderId,
      prefill: { name: customer?.displayName || '', email: customer?.email || '' },
      theme: { color: '#F25222' },
      handler: async (resp) => {
        try {
          const verified = await workerApi('/api/payments/razorpay/verify', {
            orderId,
            razorpay_order_id: resp.razorpay_order_id,
            razorpay_payment_id: resp.razorpay_payment_id,
            razorpay_signature: resp.razorpay_signature
          });
          resolve(verified);
        } catch (err) {
          reject(err);
        }
      },
      modal: {
        ondismiss: () => reject(new Error('Payment cancelled before completion. Order remains pending.'))
      }
    });
    rzp.on('payment.failed', (resp) => {
      reject(new Error(resp?.error?.description || 'Online payment failed.'));
    });
    rzp.open();
  });
}

function persistCart() { saveJsonLS(CART_STORAGE_KEY, cart); }
function getActiveFavorites() {
  const remote = appState?.customerProfile?.favorites;
  return Array.isArray(remote) ? remote : localFavorites;
}
function getSavedAddresses() {
  const remote = appState?.customerProfile?.savedAddresses;
  return (Array.isArray(remote) && remote.length) ? remote : localAddresses;
}

function syncStaffPortalVisibility() {
  const isStaffParam = new URLSearchParams(window.location.search).get('staff') === '1';
  const isStaffRole = currentUser && !currentUser.isGuest && currentUser.role && currentUser.role !== 'customer' && currentUser.role !== 'guest';
  document.body.classList.toggle('staff-mode', Boolean(isStaffParam || isStaffRole));
}
syncStaffPortalVisibility();

function resetCheckoutIdempotencyKey() {
  placeOrderGuard.resetIdempotencyKey();
  checkoutQuoteKey = '';
}
function getCheckoutIdempotencyKey() {
  return placeOrderGuard.getIdempotencyKey();
}

function safeImageUrl(url) {
  const raw = String(url || '').trim();
  if (!raw || /[\s"'()<>\\]/.test(raw)) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^\/api\/media\/[A-Za-z0-9_-]{4,96}$/.test(raw)) return raw;
  if (/^\/assets\/[A-Za-z0-9_./-]+$/.test(raw) && !raw.includes('..') && !raw.startsWith('//')) return raw;
  return '';
}

function attachImageErrorGuards(container) {
  if (!container) return;
  container.querySelectorAll('img[data-hide-on-error]').forEach((img) => {
    img.addEventListener('error', () => {
      img.style.display = 'none';
      const fallback = img.parentElement?.querySelector('[data-img-fallback]');
      if (fallback) fallback.style.display = 'flex';
    }, { once: true });
  });
}

function formatDishPriceLabel(item) {
  const { minPaise, maxPaise, hasRange } = getDishPriceRangePaise(item);
  return hasRange ? `${formatINR(minPaise)} – ${formatINR(maxPaise)}` : formatINR(minPaise);
}

const splash = document.getElementById('splash-screen');
if (splash) {
  const hideSplash = () => splash.classList.add('fade-out');
  document.getElementById('splash-skip-btn')?.addEventListener('click', hideSplash);
  if (sessionStorage.getItem('sw_splashed')) hideSplash();
  else { sessionStorage.setItem('sw_splashed', '1'); setTimeout(hideSplash, 400); }
}

function syncHeaderLocation() {
  const lbl = document.getElementById('hdr-loc-label');
  const sub = document.getElementById('hdr-loc-sub');
  if (!lbl || !sub) return;
  const hasGps = parseOptionalCoord(deliveryAddress?.lat, -90, 90) !== null && parseOptionalCoord(deliveryAddress?.lng, -180, 180) !== null;
  if (deliveryAddress?.line1) {
    lbl.textContent = deliveryAddress.label || 'Delivery Address';
    sub.textContent = deliveryAddress.line1;
  } else if (hasGps) {
    lbl.textContent = 'Current GPS Location';
    sub.textContent = deliveryAddress.accuracyMeters ? `Mobile GPS active (±${deliveryAddress.accuracyMeters}m)` : 'Mobile GPS captured';
  } else {
    lbl.textContent = 'Set Location';
    sub.textContent = 'Tap to detect GPS or select address';
  }
}

function openLocationSelectorModal() {
  const savedAddrs = getSavedAddresses();
  const hasGps = parseOptionalCoord(deliveryAddress?.lat, -90, 90) !== null && parseOptionalCoord(deliveryAddress?.lng, -180, 180) !== null;
  const b = document.createElement('div');
  b.className = 'modal-backdrop';
  b.innerHTML = `
    <div class="modal-dialog" role="dialog" aria-modal="true" style="max-width:460px">
      <div class="modal-header">
        <h3>Select Delivery Location</h3>
        <button type="button" class="modal-close" data-c aria-label="Close">&times;</button>
      </div>
      <button type="button" class="btn btn-primary btn-block" id="btn-loc-modal-gps" style="margin-bottom:12px">
        &#128205; Use Current Mobile GPS
      </button>
      ${hasGps ? `<div class="badge badge-success" style="margin-bottom:12px;width:100%;justify-content:center;padding:8px">Active GPS: ${Number(deliveryAddress.lat).toFixed(4)}, ${Number(deliveryAddress.lng).toFixed(4)}${deliveryAddress.accuracyMeters ? ` (±${deliveryAddress.accuracyMeters}m)` : ''}</div>` : ''}
      <div style="font-size:0.8rem;font-weight:700;color:#6B7280;text-transform:uppercase;margin:6px 0 8px">Saved Addresses (${savedAddrs.length})</div>
      ${savedAddrs.length ? `
        <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:14px">
          ${savedAddrs.map((a) => `
            <button type="button" class="sw-pay-option-card ${a.id === selectedAddressId ? 'active' : ''}" data-pick-addr="${escapeHtml(a.id)}" style="width:100%;text-align:left;margin-bottom:0">
              <div>
                <strong>${escapeHtml(a.label || 'Home')}</strong>
                <div style="font-size:0.82rem;color:#4B5563">${escapeHtml(a.line1)}${a.landmark ? ` (${escapeHtml(a.landmark)})` : ''}</div>
              </div>
              <span style="font-size:0.82rem;font-weight:800;color:var(--brand-orange)">${a.id === selectedAddressId ? 'Selected' : 'Use'}</span>
            </button>`).join('')}
        </div>` : `<p style="font-size:0.84rem;color:#6B7280;margin:0 0 12px">No saved addresses yet.</p>`}
      <button type="button" class="btn btn-outline btn-block btn-sm" id="btn-loc-manage">Manage / Add New Address in Account</button>
    </div>`;
  b.addEventListener('click', (e) => { if (e.target === b || e.target.hasAttribute('data-c')) b.remove(); });
  b.querySelector('#btn-loc-modal-gps')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = 'Getting Mobile GPS...';
    try {
      const pos = await requestBrowserGps();
      const acc = evaluateGpsAccuracy(pos.accuracyMeters);
      deliveryAddress.lat = pos.lat;
      deliveryAddress.lng = pos.lng;
      deliveryAddress.accuracyMeters = acc.accuracyMeters;
      deliveryAddress.locationConsent = true;
      gpsAnchorLine1 = null;
      persistActiveGpsDraft();
      syncHeaderLocation();
      b.remove();
      showToast(acc.isLowAccuracy ? acc.warningMessage : `Mobile GPS captured (±${acc.accuracyMeters}m)`, acc.isLowAccuracy ? 'error' : 'success');
      render(true);
    } catch (err) {
      showToast(err.message, 'error');
      btn.disabled = false; btn.textContent = orig;
    }
  });
  b.querySelectorAll('[data-pick-addr]').forEach((btn) => btn.addEventListener('click', () => {
    const found = savedAddrs.find((a) => a.id === btn.dataset.pickAddr);
    if (!found) return;
    selectedAddressId = found.id;
    const cleanLat = parseOptionalCoord(found.lat, -90, 90);
    const cleanLng = parseOptionalCoord(found.lng, -180, 180);
    deliveryAddress = { ...found, lat: cleanLat, lng: cleanLng, accuracyMeters: null, locationConsent: cleanLat !== null && cleanLng !== null };
    gpsAnchorLine1 = (cleanLat !== null && cleanLng !== null) ? (found.line1 || '').trim() : null;
    checkoutFormStore.patch({ line1: found.line1 || '', landmark: found.landmark || '', phone: found.phone || deliveryAddress.phone || '' });
    persistActiveGpsDraft();
    resetCheckoutIdempotencyKey();
    syncHeaderLocation();
    b.remove();
    showToast(`Delivery location set to ${found.label || 'Saved Address'}`, 'success');
    render(true);
  }));
  b.querySelector('#btn-loc-manage')?.addEventListener('click', () => {
    b.remove();
    activeTab = 'profile';
    syncNav();
    render(true);
  });
  document.body.appendChild(b);
}

function syncNavBadges() {
  const cartBadge = document.getElementById('nav-cart-badge');
  const cartQty = cart.reduce((s, c) => s + Number(c.quantity || 0), 0);
  if (cartBadge) {
    cartBadge.textContent = String(cartQty);
    cartBadge.classList.toggle('hidden', cartQty <= 0);
  }
  const ordBadge = document.getElementById('nav-orders-badge');
  const activeOrdCnt = (appState?.orders || []).filter((o) =>
    (o.customerUid === currentUser?.uid || currentUser?.role === 'superadmin' || !SwadzyAPI.isLive) &&
    !['DELIVERED', 'CANCELLED', 'REJECTED', 'PAYMENT_FAILED'].includes(o.orderStatus)
  ).length;
  if (ordBadge) {
    ordBadge.textContent = String(activeOrdCnt);
    ordBadge.classList.toggle('hidden', activeOrdCnt <= 0);
  }
}

function renderHeaderActions() {
  syncHeaderLocation();
  syncNavBadges();
  const slot = document.getElementById('header-actions');
  if (!slot) return;
  const unread = (appState?.notifications || []).filter((n) => !n.read).length;
  const walletBal = Number(appState?.customerProfile?.walletBalancePaise || 0);
  const initials = (!currentUser.isGuest && currentUser.displayName)
    ? String(currentUser.displayName).trim().slice(0, 1).toUpperCase()
    : 'S';
  slot.innerHTML = `
    ${!currentUser.isGuest && walletBal > 0 ? `<button type="button" class="stat-pill" id="btn-hdr-wallet" title="Swadzy Wallet" style="border:none;cursor:pointer">&#128179; ${formatINR(walletBal)}</button>` : ''}
    ${!currentUser.isGuest ? `<button type="button" class="sw-icon-circle-btn notif-btn" id="btn-notifs" aria-label="Notifications">&#128276;${unread ? `<span class="notif-dot">${unread}</span>` : ''}</button>` : ''}
    <button type="button" class="sw-avatar-pill" id="btn-auth" aria-label="${currentUser.isGuest ? 'Sign In' : 'Account'}">
      <span class="sw-avatar-dot">${escapeHtml(initials)}</span>
      <span class="sw-avatar-name">${escapeHtml(currentUser.isGuest ? 'Sign In' : (currentUser.displayName || 'Account').split(' ')[0])}</span>
    </button>
  `;
  slot.querySelector('#btn-hdr-wallet')?.addEventListener('click', () => {
    activeTab = 'profile'; syncNav(); render(true);
  });
  slot.querySelector('#btn-auth').addEventListener('click', () => {
    if (currentUser.isGuest) {
      openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(true); });
    } else {
      activeTab = 'profile'; syncNav(); render(true);
    }
  });
  slot.querySelector('#btn-notifs')?.addEventListener('click', () => {
    openNotificationsModal(appState?.notifications || [], () => renderHeaderActions(), { swPath: '/sw.js' });
  });
}

async function toggleFavorite(restaurantId) {
  const cur = new Set(getActiveFavorites());
  if (cur.has(restaurantId)) cur.delete(restaurantId);
  else cur.add(restaurantId);
  const next = Array.from(cur);
  localFavorites = next;
  saveJsonLS(FAV_STORAGE_KEY, next);
  if (SwadzyAPI.isLive && currentUser && !currentUser.isGuest && currentUser.uid) {
    try { await SwadzyAPI.saveCustomerProfile({ favorites: next }); } catch (_) {}
  }
  showToast(cur.has(restaurantId) ? 'Added to Favourites' : 'Removed from Favourites', 'info');
  render(true);
}

// ==================== TASK 1 & TASK 2: CART QUANTITY & VARIANT PRICING ====================
function getCartLinesForItem(itemId) {
  return cart.filter((c) => c.itemId === itemId);
}

function changeCartLineQty(cartKey, delta) {
  const idx = cart.findIndex((c) => c.key === cartKey);
  if (idx === -1) return;
  const nextQty = Number(cart[idx].quantity || 0) + Number(delta || 0);
  if (nextQty <= 0) {
    cart.splice(idx, 1);
  } else {
    cart[idx].quantity = Math.min(50, nextQty);
  }
  if (!cart.length) appliedCoupon = null;
  persistCart();
  resetCheckoutIdempotencyKey();
  refreshCurrentViewAfterCartChange();
}

function addToCart(item, variantName = null, addOnNames = [], qtyToAdd = 1) {
  const rest = (appState?.restaurants || []).find((r) => r.restaurantId === item.restaurantId);
  if (rest && (!rest.isOpen || rest.suspended === true || rest.approvalStatus !== 'approved')) {
    showToast(`${rest.name || 'This restaurant'} is currently closed.`, 'error');
    return;
  }
  if (cart.length && cart[0].restaurantId !== item.restaurantId) {
    if (!confirm('Your cart has items from another restaurant. Clear cart and add this item?')) return;
    cart = [];
    appliedCoupon = null;
  }
  const cleanAddOns = Array.isArray(addOnNames) ? addOnNames.slice().sort() : [];
  const unitPricePaise = computeCustomerUnitPricePaise(item, variantName, cleanAddOns);
  const key = `${item.itemId}|${variantName || ''}|${cleanAddOns.join(',')}`;
  const existing = cart.find((c) => c.key === key);
  const addAmt = Math.max(1, Math.min(50, Math.round(Number(qtyToAdd || 1))));
  if (existing) {
    existing.quantity = Math.min(50, existing.quantity + addAmt);
    existing.unitPricePaise = unitPricePaise;
  } else {
    cart.push({
      key,
      itemId: item.itemId,
      restaurantId: item.restaurantId,
      title: item.title,
      veg: Boolean(item.veg),
      unitPricePaise,
      quantity: addAmt,
      variantName: variantName || null,
      addOnNames: cleanAddOns
    });
  }
  persistCart();
  resetCheckoutIdempotencyKey();
  showToast(`Added ${item.title}${variantName ? ` (${variantName})` : ''} to cart`, 'success');
  refreshCurrentViewAfterCartChange();
}

function refreshCurrentViewAfterCartChange() {
  if (activeTab === 'home' && searchQuery.trim()) {
    updateHomeSearchResults();
    renderStickyCart();
  } else {
    render(true);
  }
}

/**
 * Renders the Add + button OR live [ - ] qty [ + ] stepper for any dish card (Menu or Search).
 * For customizable items with variants/add-ons, renders clear per-variant steppers so Half & Full
 * never merge and are both visibly tracked.
 */
function renderDishActionControlHtml(item, restOpen = true) {
  if (!restOpen) return `<span class="badge badge-danger">Closed</span>`;
  if (!item.availability || (item.stock !== undefined && Number(item.stock) <= 0)) {
    return `<span class="badge badge-danger">Out of Stock</span>`;
  }
  const lines = getCartLinesForItem(item.itemId);
  const isCustomizable = Boolean((item.variants && item.variants.length > 0) || (item.addOns && item.addOns.length > 0));

  if (!lines.length) {
    return `<button type="button" class="btn btn-sm btn-primary" data-add="${escapeHtml(item.itemId)}" aria-label="Add ${escapeHtml(item.title)} to cart">Add +</button>`;
  }

  if (!isCustomizable && lines.length === 1) {
    const line = lines[0];
    return `
      <div class="qty-control" role="group" aria-label="Quantity for ${escapeHtml(item.title)}">
        <button type="button" data-cdec="${escapeHtml(line.key)}" aria-label="Decrease quantity of ${escapeHtml(item.title)}">&minus;</button>
        <span class="qty-count">${line.quantity}</span>
        <button type="button" data-cinc="${escapeHtml(line.key)}" aria-label="Increase quantity of ${escapeHtml(item.title)}">+</button>
      </div>`;
  }

  const totalQty = lines.reduce((s, l) => s + Number(l.quantity || 0), 0);
  return `
    <div style="display:flex;flex-direction:column;align-items:flex-end;gap:6px">
      <div style="display:flex;align-items:center;gap:6px">
        <span class="badge badge-orange" aria-label="${totalQty} in cart">${totalQty} in cart</span>
        <button type="button" class="btn btn-sm btn-outline" data-add="${escapeHtml(item.itemId)}" aria-label="Add another variant of ${escapeHtml(item.title)}">+ Variant</button>
      </div>
    </div>`;
}

function renderVariantCartBreakdownHtml(item) {
  const lines = getCartLinesForItem(item.itemId);
  const isCustomizable = Boolean((item.variants && item.variants.length > 0) || (item.addOns && item.addOns.length > 0));
  if (!lines.length || (!isCustomizable && lines.length === 1)) return '';
  return `
    <div class="variant-cart-list">
      ${lines.map((line) => `
        <div class="variant-cart-row">
          <div class="variant-cart-label">
            <strong>${escapeHtml(line.variantName || 'Standard')}</strong>
            ${line.addOnNames?.length ? `<span>+ ${escapeHtml(line.addOnNames.join(', '))}</span>` : ''}
            <span>• ${formatINR(line.unitPricePaise * line.quantity)}</span>
          </div>
          <div class="qty-control qty-control-sm" role="group" aria-label="Quantity for ${escapeHtml(item.title)} ${escapeHtml(line.variantName || '')}">
            <button type="button" data-cdec="${escapeHtml(line.key)}" aria-label="Decrease ${escapeHtml(line.variantName || item.title)} quantity">&minus;</button>
            <span class="qty-count">${line.quantity}</span>
            <button type="button" data-cinc="${escapeHtml(line.key)}" aria-label="Increase ${escapeHtml(line.variantName || item.title)} quantity">+</button>
          </div>
        </div>`).join('')}
    </div>`;
}

function bindDishCartControls(container, itemLookupList) {
  if (!container) return;
  container.querySelectorAll('[data-add]').forEach((btn) => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const it = itemLookupList.find((x) => x.itemId === btn.dataset.add);
    if (!it) return;
    if ((it.variants && it.variants.length > 0) || (it.addOns && it.addOns.length > 0)) openCustomizeModal(it);
    else addToCart(it);
  }));
  container.querySelectorAll('[data-cinc]').forEach((btn) => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    changeCartLineQty(btn.dataset.cinc, 1);
  }));
  container.querySelectorAll('[data-cdec]').forEach((btn) => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    changeCartLineQty(btn.dataset.cdec, -1);
  }));
}

function reorderPreviousOrder(order) {
  const rest = (appState.restaurants || []).find((r) => r.restaurantId === order.restaurantId);
  if (!rest || !rest.isOpen) return showToast('This restaurant is currently closed.', 'error');
  const menuById = new Map((appState.menuItems || []).map((m) => [m.itemId, m]));
  const nextCart = [];
  let skipped = 0;
  for (const snap of (order.itemSnapshots || [])) {
    const live = menuById.get(snap.itemId);
    if (!live || !live.availability) { skipped++; continue; }
    const vName = snap.variantName || null;
    const addOnNames = (snap.selectedAddOns || []).map((a) => a.name).filter(Boolean).sort();
    const unitPricePaise = computeCustomerUnitPricePaise(live, vName, addOnNames);
    nextCart.push({
      key: `${live.itemId}|${vName || ''}|${addOnNames.join(',')}`,
      itemId: live.itemId, restaurantId: live.restaurantId, title: live.title, veg: Boolean(live.veg),
      unitPricePaise, quantity: Math.max(1, Math.min(50, Number(snap.quantity || 1))),
      variantName: vName, addOnNames
    });
  }
  if (!nextCart.length) return showToast('Items from this order are currently unavailable.', 'error');
  cart = nextCart;
  appliedCoupon = null;
  persistCart();
  resetCheckoutIdempotencyKey();
  showToast(skipped ? `Cart filled (${skipped} unavailable item skipped).` : 'Previous order added to cart!', 'success');
  activeTab = 'cart';
  syncNav();
  render(true);
}

// ==================== TASK 2: CUSTOMIZE MODAL WITH FINAL VARIANT PRICES ====================
function openCustomizeModal(item) {
  const b = document.createElement('div');
  b.className = 'modal-backdrop';
  const itemDiscount = Math.max(0, Math.round(Number(item.discountPaise || 0)));
  let modalQty = 1;

  const variantsHtml = (item.variants || []).length ? `
    <div class="form-group"><label>Choose Variant (Final Price)</label>
      ${item.variants.map((v, idx) => {
        const finalVariantPaise = Math.max(0, resolveVariantFinalPricePaise(item, v) - itemDiscount);
        return `<label class="variant-opt-row">
          <span><input type="radio" name="variant" value="${escapeHtml(v.name)}" ${idx === 0 ? 'checked' : ''}/> ${escapeHtml(v.name)}</span>
          <strong>${formatINR(finalVariantPaise)}</strong>
        </label>`;
      }).join('')}
    </div>` : '';

  const addOnsHtml = (item.addOns || []).length ? `
    <div class="form-group"><label>Optional Add-Ons</label>
      ${item.addOns.map((a) => `<label class="variant-opt-row">
        <span><input type="checkbox" name="addon" value="${escapeHtml(a.name)}"/> ${escapeHtml(a.name)}</span>
        <strong>+${formatINR(a.pricePaise)}</strong></label>`).join('')}
    </div>` : '';

  const computeCurrentUnit = () => {
    const vName = b.querySelector('input[name="variant"]:checked')?.value || null;
    const selectedAddOnNames = Array.from(b.querySelectorAll('input[name="addon"]:checked')).map((x) => x.value);
    return computeCustomerUnitPricePaise(item, vName, selectedAddOnNames);
  };

  b.innerHTML = `<div class="modal-dialog" role="dialog" aria-modal="true"><div class="modal-header"><h3>Customize ${escapeHtml(item.title)}</h3><button class="modal-close" data-c aria-label="Close">&times;</button></div>
    <p style="margin:0 0 14px;color:var(--text-secondary);font-size:0.9rem">${escapeHtml(item.description || '')}</p>
    <form id="cust-form">${variantsHtml}${addOnsHtml}
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:14px">
        <div class="qty-control" role="group" aria-label="Select quantity">
          <button type="button" id="cust-q-dec" aria-label="Decrease quantity">&minus;</button>
          <span id="cust-q-val">1</span>
          <button type="button" id="cust-q-inc" aria-label="Increase quantity">+</button>
        </div>
        <button type="submit" id="cust-add-btn" class="btn btn-primary" style="flex:1">Add to Cart • ${formatINR(computeCustomerUnitPricePaise(item, item.variants?.[0]?.name || null, []))}</button>
      </div>
    </form></div>`;

  const updateBtnPrice = () => {
    const unit = computeCurrentUnit();
    const btn = b.querySelector('#cust-add-btn');
    const qSpan = b.querySelector('#cust-q-val');
    if (qSpan) qSpan.textContent = String(modalQty);
    if (btn) btn.textContent = `Add to Cart (${modalQty}) • ${formatINR(unit * modalQty)}`;
  };

  b.querySelector('#cust-q-dec').addEventListener('click', () => { if (modalQty > 1) { modalQty--; updateBtnPrice(); } });
  b.querySelector('#cust-q-inc').addEventListener('click', () => { if (modalQty < 50) { modalQty++; updateBtnPrice(); } });
  b.addEventListener('change', updateBtnPrice);
  updateBtnPrice();

  b.addEventListener('click', (e) => { if (e.target === b || e.target.hasAttribute('data-c')) b.remove(); });
  b.querySelector('#cust-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = b.querySelector('input[name="variant"]:checked')?.value || null;
    const adds = Array.from(b.querySelectorAll('input[name="addon"]:checked')).map((x) => x.value);
    addToCart(item, v, adds, modalQty);
    b.remove();
  });
  document.body.appendChild(b);
}

function openReviewModal(orderId) {
  const b = document.createElement('div');
  b.className = 'modal-backdrop';
  b.innerHTML = `
    <div class="modal-dialog" role="dialog" aria-modal="true">
      <div class="modal-header">
        <h3>Rate Order #${escapeHtml(orderId)}</h3>
        <button class="modal-close" data-c aria-label="Close">&times;</button>
      </div>
      <form id="sw-review-form">
        <div class="form-group">
          <label>Rating (1 to 5 Stars)</label>
          <select class="select" name="rating" required>
            <option value="5">5 ★ — Excellent</option>
            <option value="4">4 ★ — Good</option>
            <option value="3">3 ★ — Average</option>
            <option value="2">2 ★ — Poor</option>
            <option value="1">1 ★ — Very Poor</option>
          </select>
        </div>
        <div class="form-group">
          <label>Review Comment</label>
          <textarea class="textarea" name="comment" rows="3" maxlength="500" placeholder="Share your feedback on taste, packaging, and delivery..."></textarea>
        </div>
        <button type="submit" id="btn-submit-review" class="btn btn-primary btn-block">Submit Review</button>
      </form>
    </div>`;
  b.addEventListener('click', (e) => { if (e.target === b || e.target.hasAttribute('data-c')) b.remove(); });
  b.querySelector('#sw-review-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = b.querySelector('#btn-submit-review');
    btn.disabled = true; btn.textContent = 'Submitting...';
    try {
      const f = e.target;
      await SwadzyAPI.createReview(orderId, Number(f.rating.value), f.comment.value.trim());
      b.remove();
      showToast('Review submitted! Thank you.', 'success');
    } catch (err) {
      showToast(err.message || 'Failed to submit review', 'error');
      btn.disabled = false; btn.textContent = 'Submit Review';
    }
  });
  document.body.appendChild(b);
}

function renderStickyCart() {
  syncNavBadges();
  const slot = document.getElementById('sticky-cart-slot');
  if (!slot) return;
  if (!cart.length || activeTab === 'cart') {
    slot.innerHTML = '';
    document.body.classList.remove('has-sticky-cart');
    return;
  }
  document.body.classList.add('has-sticky-cart');
  const count = cart.reduce((s, c) => s + c.quantity, 0);
  const sub = cart.reduce((s, c) => s + c.unitPricePaise * c.quantity, 0);
  const restName = (appState?.restaurants || []).find((r) => r.restaurantId === cart[0]?.restaurantId)?.name || '';
  slot.innerHTML = `<div class="sticky-cart-bar" id="go-cart-bar" role="button" tabindex="0">
    <div>
      <strong>${count} item${count > 1 ? 's' : ''} | ${formatINR(sub)}</strong>
      ${restName ? `<div style="font-size:0.74rem;opacity:0.92">${escapeHtml(restName)}</div>` : ''}
    </div>
    <div style="font-weight:800">View Cart &rarr;</div>
  </div>`;
  slot.querySelector('#go-cart-bar').addEventListener('click', () => { activeTab = 'cart'; syncNav(); render(true); });
}

function syncNav() {
  document.querySelectorAll('.mobile-bottom-nav button').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === activeTab);
  });
}

// ==================== TASK 4: DISH SEARCH RESULTS (ZOMATO-STYLE REFERENCE, SWADZY THEME) ====================
function getBestOfferLabelForRestaurant(restaurantId, dishDiscountPaise = 0) {
  const now = Date.now();
  const validCoupons = (appState.coupons || []).filter((c) => {
    if (!c || !c.active) return false;
    if (c.expiresAt && Date.parse(c.expiresAt) < now) return false;
    if (c.usageLimit !== null && c.usedCount >= c.usageLimit) return false;
    if (c.allowedRestaurantIds?.length && !c.allowedRestaurantIds.includes(restaurantId)) return false;
    return true;
  });
  if (validCoupons.length) {
    const c = validCoupons[0];
    const minPart = c.minimumOrderPaise > 0 ? ` above ${formatINR(c.minimumOrderPaise)}` : '';
    if (c.discountType === 'PERCENT') {
      const capPart = c.maxDiscountPaise ? ` up to ${formatINR(c.maxDiscountPaise)}` : '';
      return `${c.discountValue}% OFF${capPart}${minPart} • Code ${c.code}`;
    }
    return `Flat ${formatINR(c.discountValue)} OFF${minPart} • Code ${c.code}`;
  }
  if (Number(dishDiscountPaise || 0) > 0) {
    return `Save ${formatINR(dishDiscountPaise)} on this dish`;
  }
  return '';
}

function getMatchingDishes() {
  const q = searchQuery.trim().toLowerCase();
  if (!q) return [];
  const approvedRests = new Map(
    (appState.restaurants || [])
      .filter((r) => r.approvalStatus === 'approved' && r.suspended !== true)
      .map((r) => [r.restaurantId, r])
  );
  const favs = new Set(getActiveFavorites());
  const seenIds = new Set();
  const results = [];

  for (const m of (appState.menuItems || [])) {
    if (!m || !m.itemId || seenIds.has(m.itemId)) continue;
    if (m.availability === false) continue;
    if (m.stock !== undefined && m.stock !== null && Number(m.stock) <= 0) continue;
    const rest = approvedRests.get(m.restaurantId);
    if (!rest) continue;

    if (onlyFavorites && !favs.has(rest.restaurantId)) continue;
    if (vegOnly && !m.veg) continue;
    if (minRatingFilter > 0 && Number(rest.ratingAvg || 4.5) < minRatingFilter) continue;
    const { minPaise } = getDishPriceRangePaise(m);
    if (maxPriceFilter > 0 && minPaise > maxPriceFilter) continue;
    if (selectedCuisine !== 'All') {
      const matchC = (rest.cuisines || []).includes(selectedCuisine)
        || String(m.category || '').toLowerCase() === selectedCuisine.toLowerCase();
      if (!matchC) continue;
    }

    const matchQuery = String(m.title || '').toLowerCase().includes(q)
      || String(m.category || '').toLowerCase().includes(q)
      || String(m.description || '').toLowerCase().includes(q)
      || String(rest.name || '').toLowerCase().includes(q);
    if (!matchQuery) continue;

    seenIds.add(m.itemId);
    const isLegacyRewa = isDefaultLegacyRewaCoords(rest.lat, rest.lng, rest.locationVerified === true);
    const rawDist = isLegacyRewa ? null : haversineKm(deliveryAddress?.lat, deliveryAddress?.lng, rest.lat, rest.lng);
    const distKm = rawDist !== null ? Number(rawDist.toFixed(1)) : null;

    results.push({ item: m, rest, distKm, minPaise });
  }

  return results.sort((a, b) =>
    Number(Boolean(b.rest.isOpen)) - Number(Boolean(a.rest.isOpen)) ||
    Number(b.rest.ratingAvg || 4.5) - Number(a.rest.ratingAvg || 4.5) ||
    a.minPaise - b.minPaise
  );
}

function renderDishSearchCardsHtml(matches) {
  if (!matches.length) {
    return `<div class="empty-state">
      <strong>No matching dishes found for "${escapeHtml(searchQuery.trim())}"</strong>
      <p style="margin:6px 0 12px;font-size:0.86rem">Try another dish name or clear your active filters.</p>
      <button type="button" class="btn btn-sm btn-outline" id="btn-clear-search-empty">Clear Search</button>
    </div>`;
  }
  const favs = new Set(getActiveFavorites());
  return matches.map(({ item, rest, distKm }) => {
    const dishPhoto = safeImageUrl(item.imageUrl);
    const priceLabel = formatDishPriceLabel(item);
    const isFav = favs.has(rest.restaurantId);
    const offerText = getBestOfferLabelForRestaurant(rest.restaurantId, item.discountPaise);
    const prepMin = Number(rest.defaultPrepMins || 20);
    const hasRating = rest.ratingAvg !== undefined && rest.ratingAvg !== null && Number(rest.ratingAvg) > 0;

    return `
      <article class="dish-search-card" data-open-dish="${escapeHtml(item.itemId)}" data-open-rest="${escapeHtml(rest.restaurantId)}">
        <div class="dish-photo-wrap">
          ${dishPhoto
            ? `<img class="dish-photo-img" src="${escapeHtml(dishPhoto)}" alt="${escapeHtml(item.title)}" loading="lazy" data-hide-on-error="1" />
               <div class="dish-photo-fallback" data-img-fallback style="display:none"><img src="/assets/logo/icon-192.png" alt="Swadzy" /><span>${escapeHtml(item.category || 'Freshly Prepared')}</span></div>`
            : `<div class="dish-photo-fallback"><img src="/assets/logo/icon-192.png" alt="Swadzy" /><span>${escapeHtml(item.category || 'Freshly Prepared')}</span></div>`
          }
          <div class="dish-overlay-pill">
            <span class="diet-mark ${item.veg ? 'veg' : 'nonveg'}"></span>
            <span class="dish-overlay-title">${escapeHtml(item.title)}</span>
            <span class="dish-overlay-price">&bull; ${priceLabel}</span>
          </div>
          <button type="button" class="fav-btn dish-fav-btn ${isFav ? 'active' : ''}" data-fav="${escapeHtml(rest.restaurantId)}" aria-label="Toggle Favourite">${isFav ? '&#9829;' : '&#9825;'}</button>
        </div>
        <div class="dish-search-body">
          <div class="dish-search-top">
            <div>
              <div class="dish-rest-name">${escapeHtml(rest.name)}</div>
              <div class="dish-meta-row">
                <span>&#9201; ${prepMin}-${prepMin + 12} mins</span>
                ${distKm !== null ? `<span>&bull; ${distKm} km</span>` : ''}
                <span class="badge ${rest.isOpen ? 'badge-success' : 'badge-danger'}">${rest.isOpen ? 'Open' : 'Closed'}</span>
              </div>
            </div>
            ${hasRating ? `<span class="dish-rating-pill">&#9733; ${escapeHtml(rest.ratingAvg)}</span>` : ''}
          </div>
          ${offerText ? `<div class="dish-offer-line">&#127991; ${escapeHtml(offerText)}</div>` : ''}
          <div class="dish-search-footer">
            <div class="dish-price-stack">
              <strong>${priceLabel}</strong>
              ${item.variants?.length ? `<span class="dish-customizable-note">${item.variants.length} size option${item.variants.length > 1 ? 's' : ''}</span>` : ''}
            </div>
            <div>${renderDishActionControlHtml(item, rest.isOpen)}</div>
          </div>
          ${renderVariantCartBreakdownHtml(item)}
        </div>
      </article>`;
  }).join('');
}

function bindDishSearchCards(container, matches) {
  if (!container) return;
  attachImageErrorGuards(container);
  container.querySelector('#btn-clear-search-empty')?.addEventListener('click', () => {
    searchQuery = '';
    render(true);
  });
  container.querySelectorAll('[data-fav]').forEach((btn) => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFavorite(btn.dataset.fav);
  }));
  bindDishCartControls(container, matches.map((m) => m.item));
  container.querySelectorAll('[data-open-dish]').forEach((card) => card.addEventListener('click', () => {
    selectedRestaurantId = card.dataset.openRest;
    highlightedItemId = card.dataset.openDish;
    activeTab = 'restaurant';
    render(true);
  }));
}

function getFilteredRestaurants() {
  const approved = (appState.restaurants || []).filter((r) => r.approvalStatus === 'approved' && r.suspended !== true);
  const favs = new Set(getActiveFavorites());
  const allMenu = appState.menuItems || [];
  const q = searchQuery.trim().toLowerCase();

  return approved.filter((r) => {
    if (onlyFavorites && !favs.has(r.restaurantId)) return false;
    if (minRatingFilter > 0 && Number(r.ratingAvg || 4.5) < minRatingFilter) return false;
    const restItems = allMenu.filter((m) => m.restaurantId === r.restaurantId && m.availability !== false);
    if (vegOnly && !restItems.some((m) => m.veg)) return false;
    if (maxPriceFilter > 0 && !restItems.some((m) => getDishPriceRangePaise(m).minPaise <= maxPriceFilter)) return false;
    if (offersOnly) {
      const hasOffer = Boolean(getBestOfferLabelForRestaurant(r.restaurantId, 0)) || restItems.some((m) => Number(m.discountPaise || 0) > 0);
      if (!hasOffer) return false;
    }

    const matchCuisine = selectedCuisine === 'All'
      || (r.cuisines || []).includes(selectedCuisine)
      || restItems.some((m) => String(m.category || '').toLowerCase() === selectedCuisine.toLowerCase());

    const matchText = !q
      || String(r.name || '').toLowerCase().includes(q)
      || (r.cuisines || []).some((c) => String(c).toLowerCase().includes(q))
      || restItems.some((m) => String(m.title || '').toLowerCase().includes(q) || String(m.category || '').toLowerCase().includes(q));

    return matchText && matchCuisine;
  }).sort((a, b) => Number(Boolean(b.featured)) - Number(Boolean(a.featured)) || Number(b.ratingAvg || 4.5) - Number(a.ratingAvg || 4.5));
}

function renderRestaurantCardsHtml(filtered) {
  if (!filtered.length) return '<div class="empty-state">No matching restaurants found. Try clearing your active filters.</div>';
  const favs = new Set(getActiveFavorites());
  const visible = filtered.slice(0, homePageLimit);
  return visible.map((r) => {
    const safeUrl = safeImageUrl(r.bannerUrl || r.imageUrl);
    const safeLogo = safeImageUrl(r.logoUrl);
    const isFav = favs.has(r.restaurantId);
    const offerText = getBestOfferLabelForRestaurant(r.restaurantId, 0);
    const isLegRewa = isDefaultLegacyRewaCoords(r.lat, r.lng, r.locationVerified === true);
    const rawDist = isLegRewa ? null : haversineKm(deliveryAddress?.lat, deliveryAddress?.lng, r.lat, r.lng);
    const distTxt = rawDist !== null ? `${Number(rawDist.toFixed(1))} km` : '';
    const hasRating = r.ratingAvg !== undefined && r.ratingAvg !== null && Number(r.ratingAvg) > 0;
    return `
      <article class="sw-rest-card" data-rest="${escapeHtml(r.restaurantId)}">
        <div class="sw-rest-cover" style="${safeUrl ? `background:linear-gradient(180deg,rgba(18,10,10,0.12) 0%,rgba(18,10,10,0.82) 100%),url('${escapeHtml(safeUrl)}') center/cover` : ''}">
          <button type="button" class="fav-btn ${isFav ? 'active' : ''}" data-fav="${escapeHtml(r.restaurantId)}" aria-label="Toggle Favourite">${isFav ? '&#9829;' : '&#9825;'}</button>
          ${r.featured ? '<span class="featured-ribbon" style="top:10px;right:10px;bottom:auto">Featured</span>' : ''}
          ${safeLogo ? `<img class="rest-logo-sm" src="${escapeHtml(safeLogo)}" alt="${escapeHtml(r.name)} logo" loading="lazy" data-hide-on-error="1" style="position:absolute;bottom:10px;right:10px" />` : ''}
          ${offerText ? `<div class="sw-rest-offer-strip">&#127991; ${escapeHtml(offerText)}</div>` : ''}
        </div>
        <div class="sw-rest-body">
          <div class="sw-rest-top-line">
            <div class="sw-rest-name">${escapeHtml(r.name)}</div>
            ${hasRating ? `<span class="sw-rating-pill">&#9733; ${escapeHtml(r.ratingAvg)}</span>` : ''}
          </div>
          <div class="sw-rest-cuisines">${escapeHtml((r.cuisines || []).join(', ') || r.description || '')}</div>
          <div class="sw-rest-foot">
            <span>&#9201; ${r.defaultPrepMins || 20}-${(r.defaultPrepMins || 20) + 10} mins${distTxt ? ` • ${distTxt}` : ''}</span>
            <span>Delivery ${formatINR(r.deliveryFeePaise)}</span>
            <span class="badge ${r.isOpen ? 'badge-success' : 'badge-danger'}">${r.isOpen ? 'Open' : 'Closed'}</span>
          </div>
        </div>
      </article>`;
  }).join('');
}

function bindRestaurantCardClicks(container) {
  attachImageErrorGuards(container);
  container.querySelectorAll('[data-fav]').forEach((btn) => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFavorite(btn.dataset.fav);
  }));
  container.querySelectorAll('[data-rest]').forEach((el) => el.addEventListener('click', () => {
    selectedRestaurantId = el.dataset.rest;
    highlightedItemId = null;
    activeTab = 'restaurant';
    render(true);
  }));
}

function updateHomeSearchResults() {
  const root = document.getElementById('customer-root');
  if (!root) return;
  const dishSec = root.querySelector('#home-dish-search-section');
  const dishMatches = getMatchingDishes();
  if (dishSec) {
    if (searchQuery.trim()) {
      dishSec.style.display = 'block';
      dishSec.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;margin:8px 0 12px;flex-wrap:wrap;gap:8px">
          <h2 style="margin:0;font-size:1.2rem">Dishes matching "${escapeHtml(searchQuery.trim())}" (${dishMatches.length})</h2>
          <button type="button" class="btn btn-sm btn-outline" id="btn-clear-search-top">Clear</button>
        </div>
        <div class="grid-2">${renderDishSearchCardsHtml(dishMatches)}</div>`;
      dishSec.querySelector('#btn-clear-search-top')?.addEventListener('click', () => { searchQuery = ''; render(true); });
      bindDishSearchCards(dishSec, dishMatches);
    } else {
      dishSec.style.display = 'none';
      dishSec.innerHTML = '';
    }
  }
  const nextFiltered = getFilteredRestaurants();
  const grid = root.querySelector('#home-rest-grid');
  const cnt = root.querySelector('#home-rest-count');
  if (cnt) cnt.textContent = String(nextFiltered.length);
  if (grid) {
    grid.innerHTML = renderRestaurantCardsHtml(nextFiltered);
    bindRestaurantCardClicks(grid);
  }
}

function getCategoryIconForName(name) {
  const n = String(name || '').toLowerCase();
  if (n === 'all') return '🍽️';
  if (n.includes('biryani') || n.includes('rice')) return '🍚';
  if (n.includes('pizza')) return '🍕';
  if (n.includes('burger')) return '🍔';
  if (n.includes('dosa') || n.includes('idli') || n.includes('south')) return '🥞';
  if (n.includes('sweet') || n.includes('halwa') || n.includes('dessert') || n.includes('cake')) return '🍮';
  if (n.includes('chinese') || n.includes('noodle') || n.includes('chowmein') || n.includes('momo')) return '🍜';
  if (n.includes('thali') || n.includes('north') || n.includes('indian') || n.includes('paneer')) return '🍛';
  if (n.includes('cafe') || n.includes('coffee') || n.includes('tea') || n.includes('shake') || n.includes('drink')) return '☕';
  if (n.includes('roll') || n.includes('wrap') || n.includes('fast') || n.includes('snack')) return '🌯';
  if (n.includes('tandoor') || n.includes('chicken') || n.includes('kebab')) return '🍗';
  return '🥘';
}

function renderHome(root) {
  const approved = (appState.restaurants || []).filter((r) => r.approvalStatus === 'approved' && r.suspended !== true);
  const catIconMap = new Map((appState.categories || []).map((c) => [String(c.name || '').toLowerCase(), c.icon || '']));
  const customCats = (appState.categories || []).filter((c) => c.active !== false).map((c) => c.name);
  const cuisines = ['All', ...new Set([...customCats, ...approved.flatMap((r) => r.cuisines || [])])];
  const filtered = getFilteredRestaurants();
  const dishMatches = getMatchingDishes();
  const activeBanners = (appState.banners || []).filter((b) => b.active);
  const activeCoupons = (appState.coupons || []).filter((c) => c.active);
  const walletBal = Number(appState?.customerProfile?.walletBalancePaise || 0);
  const spotlightRest = approved.find((r) => r.featured && r.isOpen) || approved.find((r) => r.featured) || null;
  const isAllMode = !offersOnly && !onlyFavorites && minRatingFilter === 0 && maxPriceFilter === 0;
  const hasGps = parseOptionalCoord(deliveryAddress.lat, -90, 90) !== null;
  const gpsAcc = hasGps ? evaluateGpsAccuracy(deliveryAddress.accuracyMeters) : { isLowAccuracy: false, warningMessage: '' };

  root.innerHTML = `
    <section class="sw-home-top-surface">
      <div class="sw-search-veg-row">
        <div class="search-box-shell" style="flex:1;min-width:0">
          <div class="sw-search-pill">
            <span class="sw-search-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            </span>
            <input id="home-search" type="search" autocomplete="off" placeholder="Search dishes (e.g. Paneer, Biryani) or restaurants..." value="${escapeHtml(searchQuery)}" />
            ${searchQuery ? `<button type="button" class="sw-search-clear" id="btn-clear-home-search" aria-label="Clear search">&times;</button>` : ''}
          </div>
          <div id="search-suggestions" class="search-suggestions hidden" role="listbox" aria-label="Search suggestions"></div>
        </div>

        <label class="sw-veg-toggle-card ${vegOnly ? 'active' : ''}" title="Pure Veg Only">
          <input type="checkbox" id="flt-veg" ${vegOnly ? 'checked' : ''} style="position:absolute;opacity:0;pointer-events:none" />
          <span class="sw-veg-label">VEG</span>
          <span class="sw-veg-switch" aria-hidden="true"></span>
        </label>
      </div>

      ${gpsAcc.isLowAccuracy
        ? `<div class="badge badge-warning" style="margin-top:10px;width:100%;justify-content:space-between;flex-wrap:wrap;gap:6px;padding:8px 10px;border-radius:12px">
             <span>${escapeHtml(gpsAcc.warningMessage)}</span>
             <button type="button" class="btn btn-sm btn-outline" id="btn-retry-gps-home" style="min-height:28px;padding:2px 10px;background:#FFF">Retry GPS</button>
           </div>`
        : ''}

      <div class="sw-mode-strip" role="tablist" aria-label="Quick discovery filters">
        <button type="button" class="sw-mode-tab ${isAllMode ? 'active' : ''}" data-qmode="all">
          <span class="sw-mode-ico">&#127869;</span><span>All</span>
        </button>
        <button type="button" class="sw-mode-tab ${offersOnly ? 'active' : ''}" data-qmode="offers">
          <span class="sw-mode-ico">&#127991;</span><span>Offers</span>
        </button>
        <button type="button" class="sw-mode-tab ${minRatingFilter === 4 ? 'active' : ''}" data-qmode="top">
          <span class="sw-mode-ico">&#11088;</span><span>4.0+ Rated</span>
        </button>
        <button type="button" class="sw-mode-tab ${maxPriceFilter === 15000 ? 'active' : ''}" data-qmode="budget">
          <span class="sw-mode-ico">&#8377;</span><span>Under &#8377;150</span>
        </button>
        <button type="button" class="sw-mode-tab ${onlyFavorites ? 'active' : ''}" data-qmode="fav">
          <span class="sw-mode-ico">&#9829;</span><span>Favourites</span>
        </button>
      </div>
    </section>

    ${(!currentUser.isGuest && walletBal > 0) ? `
      <div class="sw-wallet-strip" id="home-wallet-strip" role="button" tabindex="0">
        <div>
          <div style="font-size:0.96rem;font-weight:800">Use your Swadzy Wallet: ${formatINR(walletBal)}</div>
          <div style="font-size:0.78rem;opacity:0.88">Available automatically at Checkout on eligible orders</div>
        </div>
        <div class="sw-wallet-coin">&#8377;</div>
      </div>` : ''}

    ${activeBanners.length ? `
      <section class="sw-promo-carousel" aria-label="Promotions">
        ${activeBanners.map((b) => `
          <div class="sw-promo-slide">
            <h4>${escapeHtml(b.title)}</h4>
            <p>${escapeHtml(b.subtitle || '')}</p>
            ${b.couponCode ? `<div style="margin-top:6px"><span class="badge" style="background:rgba(255,255,255,0.22);color:#FFF">Code: ${escapeHtml(b.couponCode)}</span></div>` : ''}
          </div>`).join('')}
      </section>` : ''}

    ${activeCoupons.length ? `
      <div style="display:flex;gap:8px;overflow-x:auto;padding-bottom:8px;margin-bottom:4px;scrollbar-width:none">
        ${activeCoupons.slice(0, 8).map((c) => `<span class="badge badge-orange" style="flex-shrink:0">&#127991; <strong>${escapeHtml(c.code)}</strong> • ${c.discountType === 'PERCENT' ? `${c.discountValue}% OFF` : `${formatINR(c.discountValue)} OFF`}</span>`).join('')}
      </div>` : ''}

    <div class="sw-section-head">
      <h2>What's on your mind?</h2>
      <button type="button" class="btn btn-sm btn-outline" id="btn-gps-home" style="min-height:32px;padding:4px 10px;font-size:0.76rem">${hasGps ? '&#128205; Update GPS' : '&#128205; Use GPS'}</button>
    </div>
    <div class="sw-mind-row" aria-label="Food categories">
      ${cuisines.map((c) => {
        const ico = catIconMap.get(String(c).toLowerCase()) || getCategoryIconForName(c);
        return `
          <button type="button" class="sw-mind-item ${selectedCuisine === c ? 'active' : ''}" data-cuisine="${escapeHtml(c)}">
            <span class="sw-mind-circle">${escapeHtml(ico)}</span>
            <span class="sw-mind-label">${escapeHtml(c)}</span>
          </button>`;
      }).join('')}
    </div>

    ${(!searchQuery.trim() && spotlightRest) ? `
      <div class="sw-spotlight-card" data-spotlight-rest="${escapeHtml(spotlightRest.restaurantId)}">
        <div style="min-width:0">
          <span class="badge badge-orange" style="margin-bottom:6px">Featured on Swadzy</span>
          <div style="font-size:1.1rem;font-weight:800;color:#18181B;line-height:1.25">${escapeHtml(spotlightRest.name)}</div>
          <div style="font-size:0.82rem;color:#6B7280;margin:4px 0 10px">${escapeHtml(getBestOfferLabelForRestaurant(spotlightRest.restaurantId, 0) || (spotlightRest.cuisines || []).join(' • ') || spotlightRest.description || '')}</div>
          <span class="btn btn-sm btn-primary" style="min-height:34px;padding:5px 14px">Order Now &rarr;</span>
        </div>
        ${safeImageUrl(spotlightRest.bannerUrl || spotlightRest.imageUrl || spotlightRest.logoUrl)
          ? `<img class="sw-spotlight-thumb" src="${escapeHtml(safeImageUrl(spotlightRest.bannerUrl || spotlightRest.imageUrl || spotlightRest.logoUrl))}" alt="${escapeHtml(spotlightRest.name)}" loading="lazy" data-hide-on-error="1" />`
          : `<div class="sw-spotlight-thumb" style="display:flex;align-items:center;justify-content:center;padding:12px"><img src="/assets/logo/icon-192.png" alt="Swadzy" style="width:60px;height:60px;border-radius:12px;background:#FFF;padding:4px" /></div>`
        }
      </div>` : ''}

    <section id="home-dish-search-section" style="margin-bottom:18px;display:${searchQuery.trim() ? 'block' : 'none'}">
      ${searchQuery.trim() ? `
        <div class="sw-section-head">
          <h2>Dishes matching "${escapeHtml(searchQuery.trim())}" (${dishMatches.length})</h2>
          <button type="button" class="btn btn-sm btn-outline" id="btn-clear-search-top">Clear</button>
        </div>
        <div class="grid-2">${renderDishSearchCardsHtml(dishMatches)}</div>` : ''}
    </section>

    <div class="sw-section-head">
      <h2>Restaurants Near You (<span id="home-rest-count">${filtered.length}</span>)</h2>
      <div style="display:flex;gap:6px;align-items:center">
        <select class="select" id="flt-rating" aria-label="Minimum Rating" style="width:auto;min-height:34px;padding:4px 10px;font-size:0.78rem">
          <option value="0" ${minRatingFilter === 0 ? 'selected' : ''}>Any Rating</option>
          <option value="4" ${minRatingFilter === 4 ? 'selected' : ''}>4.0+ ★</option>
          <option value="4.5" ${minRatingFilter === 4.5 ? 'selected' : ''}>4.5+ ★</option>
        </select>
        <select class="select" id="flt-price" aria-label="Dish Price Filter" style="width:auto;min-height:34px;padding:4px 10px;font-size:0.78rem">
          <option value="0" ${maxPriceFilter === 0 ? 'selected' : ''}>Any Price</option>
          <option value="15000" ${maxPriceFilter === 15000 ? 'selected' : ''}>Under ₹150</option>
          <option value="25000" ${maxPriceFilter === 25000 ? 'selected' : ''}>Under ₹250</option>
          <option value="40000" ${maxPriceFilter === 40000 ? 'selected' : ''}>Under ₹400</option>
        </select>
      </div>
    </div>

    <div class="grid-3" id="home-rest-grid">
      ${renderRestaurantCardsHtml(filtered)}
    </div>
    ${filtered.length > homePageLimit ? `<div style="text-align:center;margin-top:16px"><button class="btn btn-outline" id="btn-load-more">Load More Restaurants</button></div>` : ''}
  `;

  const searchInputEl = root.querySelector('#home-search');
  const sugBox = root.querySelector('#search-suggestions');
  const renderSearchSuggestions = () => {
    if (!sugBox) return;
    const q = searchQuery.trim().toLowerCase();
    if (q.length < 1) { sugBox.classList.add('hidden'); sugBox.innerHTML = ''; return; }
    const dishHits = getMatchingDishes().slice(0, 4).map((m) => ({
      type: 'Dish', label: m.item.title, sub: `${m.rest.name} • ${formatDishPriceLabel(m.item)}`, query: m.item.title
    }));
    const restHits = getFilteredRestaurants().slice(0, 3).map((r) => ({
      type: 'Restaurant', label: r.name, sub: (r.cuisines || []).slice(0, 2).join(', '), restId: r.restaurantId
    }));
    const all = [...dishHits, ...restHits];
    if (!all.length) { sugBox.classList.add('hidden'); sugBox.innerHTML = ''; return; }
    sugBox.innerHTML = all.map((s, idx) => `
      <button type="button" class="search-sug-item" data-sug-idx="${idx}">
        <div><strong>${escapeHtml(s.label)}</strong><div style="font-size:0.75rem;color:var(--text-secondary)">${escapeHtml(s.sub)}</div></div>
        <span class="badge badge-orange">${escapeHtml(s.type)}</span>
      </button>`).join('');
    sugBox.classList.remove('hidden');
    sugBox.querySelectorAll('[data-sug-idx]').forEach((btn) => btn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      const chosen = all[Number(btn.dataset.sugIdx)];
      if (!chosen) return;
      sugBox.classList.add('hidden');
      if (chosen.restId) {
        selectedRestaurantId = chosen.restId;
        highlightedItemId = null;
        menuSearchQuery = '';
        activeTab = 'restaurant';
        render(true);
      } else {
        searchQuery = chosen.query;
        if (searchInputEl) searchInputEl.value = chosen.query;
        updateHomeSearchResults();
      }
    }));
  };
  searchInputEl.addEventListener('input', (e) => {
    searchQuery = e.target.value;
    updateHomeSearchResults();
    renderSearchSuggestions();
  });
  searchInputEl.addEventListener('focus', renderSearchSuggestions);
  searchInputEl.addEventListener('blur', () => setTimeout(() => sugBox?.classList.add('hidden'), 180));
  root.querySelector('#btn-clear-home-search')?.addEventListener('click', () => { searchQuery = ''; render(true); });
  root.querySelector('#btn-clear-search-top')?.addEventListener('click', () => { searchQuery = ''; render(true); });
  if (searchQuery.trim()) {
    bindDishSearchCards(root.querySelector('#home-dish-search-section'), dishMatches);
  }
  root.querySelector('#flt-veg').addEventListener('change', (e) => { vegOnly = e.target.checked; render(true); });
  root.querySelectorAll('[data-qmode]').forEach((btn) => btn.addEventListener('click', () => {
    const mode = btn.dataset.qmode;
    if (mode === 'all') {
      offersOnly = false; onlyFavorites = false; minRatingFilter = 0; maxPriceFilter = 0; selectedCuisine = 'All';
    } else if (mode === 'offers') {
      offersOnly = !offersOnly;
    } else if (mode === 'top') {
      minRatingFilter = minRatingFilter === 4 ? 0 : 4;
    } else if (mode === 'budget') {
      maxPriceFilter = maxPriceFilter === 15000 ? 0 : 15000;
    } else if (mode === 'fav') {
      onlyFavorites = !onlyFavorites;
    }
    render(true);
  }));
  root.querySelector('#home-wallet-strip')?.addEventListener('click', () => {
    activeTab = cart.length ? 'cart' : 'profile';
    syncNav();
    render(true);
  });
  root.querySelector('[data-spotlight-rest]')?.addEventListener('click', (e) => {
    selectedRestaurantId = e.currentTarget.dataset.spotlightRest;
    highlightedItemId = null;
    menuSearchQuery = '';
    activeTab = 'restaurant';
    render(true);
  });
  root.querySelector('#flt-rating').addEventListener('change', (e) => { minRatingFilter = Number(e.target.value); render(true); });
  root.querySelector('#flt-price').addEventListener('change', (e) => { maxPriceFilter = Number(e.target.value); render(true); });
  root.querySelector('#btn-load-more')?.addEventListener('click', () => { homePageLimit += 12; render(true); });
  const runHomeGpsCapture = async (btn) => {
    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = 'Getting Mobile GPS...';
    try {
      const pos = await requestBrowserGps();
      const acc = evaluateGpsAccuracy(pos.accuracyMeters);
      deliveryAddress.lat = pos.lat;
      deliveryAddress.lng = pos.lng;
      deliveryAddress.accuracyMeters = acc.accuracyMeters;
      deliveryAddress.locationConsent = true;
      gpsAnchorLine1 = null;
      persistActiveGpsDraft();
      syncHeaderLocation();
      if (acc.isLowAccuracy) {
        showToast(acc.warningMessage, 'error');
      } else {
        showToast(`Mobile GPS captured (±${acc.accuracyMeters}m)`, 'success');
      }
      render(true);
      if (searchQuery.trim()) updateHomeSearchResults();
    } catch (err) {
      showToast(err.message, 'error');
      btn.disabled = false; btn.textContent = orig;
    }
  };
  root.querySelector('#btn-gps-home').addEventListener('click', (e) => runHomeGpsCapture(e.currentTarget));
  root.querySelector('#btn-retry-gps-home')?.addEventListener('click', (e) => runHomeGpsCapture(e.currentTarget));
  root.querySelectorAll('[data-cuisine]').forEach((el) => el.addEventListener('click', () => { selectedCuisine = el.dataset.cuisine; render(true); }));
  bindRestaurantCardClicks(root);
}

function renderRestaurantMenu(root) {
  const rest = (appState.restaurants || []).find((r) => r.restaurantId === selectedRestaurantId);
  if (!rest) { activeTab = 'home'; return render(true); }
  const allRestItems = (appState.menuItems || []).filter((m) => m.restaurantId === rest.restaurantId);
  const mq = menuSearchQuery.trim().toLowerCase();
  const items = allRestItems.filter((m) =>
    (!vegOnly || m.veg) &&
    (!mq || String(m.title || '').toLowerCase().includes(mq) || String(m.category || '').toLowerCase().includes(mq) || String(m.description || '').toLowerCase().includes(mq))
  );
  const reviews = (appState.reviews || []).filter((rv) => rv.restaurantId === rest.restaurantId);
  const categories = [...new Set(items.map((i) => i.category || 'Menu'))];
  const isFav = getActiveFavorites().includes(rest.restaurantId);
  const offerLabel = getBestOfferLabelForRestaurant(rest.restaurantId, 0);

  root.innerHTML = `
    <div class="sw-subpage-bar">
      <div style="display:flex;align-items:center;gap:10px;min-width:0">
        <button type="button" class="sw-back-circle" id="btn-back-home" aria-label="Back to restaurants">&larr;</button>
        <div style="min-width:0">
          <div style="font-size:1rem;font-weight:800;color:#18181B;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(rest.name)}</div>
          <div style="font-size:0.75rem;color:#6B7280">${rest.defaultPrepMins || 20}-${(rest.defaultPrepMins || 20) + 10} mins • Delivery ${formatINR(rest.deliveryFeePaise)}</div>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:8px;flex-shrink:0">
        <button type="button" class="sw-icon-circle-btn" id="btn-menu-fav" aria-label="Toggle Favourite" style="${isFav ? 'color:#D32F2F;border-color:#FECACA;background:#FEF2F2' : ''}">${isFav ? '&#9829;' : '&#9825;'}</button>
      </div>
    </div>

    ${safeImageUrl(rest.bannerUrl || rest.imageUrl) ? `<div class="rest-detail-banner"><img src="${escapeHtml(safeImageUrl(rest.bannerUrl || rest.imageUrl))}" alt="${escapeHtml(rest.name)} banner" loading="lazy" data-hide-on-error="1" /></div>` : ''}

    <div class="sw-cart-surface">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap">
        <div style="display:flex;gap:12px;align-items:flex-start;min-width:0">
          ${safeImageUrl(rest.logoUrl) ? `<img class="rest-logo-lg" src="${escapeHtml(safeImageUrl(rest.logoUrl))}" alt="${escapeHtml(rest.name)} logo" loading="lazy" data-hide-on-error="1" />` : ''}
          <div style="min-width:0">
            <h2 style="margin:0 0 4px;font-size:1.2rem">${escapeHtml(rest.name)}</h2>
            <div style="color:#6B7280;font-size:0.84rem">${escapeHtml((rest.cuisines || []).join(', '))} • ${escapeHtml(rest.address || '')}${rest.phone ? ` • &#128222; ${escapeHtml(rest.phone)}` : ''}</div>
            <div style="font-size:0.8rem;color:#4B5563;margin-top:6px">Min Order: <strong>${formatINR(rest.minimumOrderPaise)}</strong> • Delivery: <strong>${formatINR(rest.deliveryFeePaise)}</strong> • ${Number(rest.deliveryRadiusKm) > 0 ? `Radius: ${escapeHtml(rest.deliveryRadiusKm)} km` : 'Radius: No limit'} • ${escapeHtml(rest.openingHours || '')}</div>
          </div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="badge ${rest.isOpen ? 'badge-success' : 'badge-danger'}">${rest.isOpen ? 'Open Now' : 'Currently Closed'}</span>
          <span class="sw-rating-pill">&#9733; ${escapeHtml(rest.ratingAvg || '4.5')} (${rest.ratingCount || 0})</span>
        </div>
      </div>
      ${offerLabel ? `<div class="sw-savings-banner" style="margin:12px 0 0">&#127991; ${escapeHtml(offerLabel)}</div>` : ''}
    </div>

    <div class="sw-search-veg-row" style="margin-bottom:10px">
      <div class="sw-search-pill">
        <span class="sw-search-icon" aria-hidden="true">&#128269;</span>
        <input id="menu-inline-search" type="search" placeholder="Search in ${escapeHtml(rest.name)}..." value="${escapeHtml(menuSearchQuery)}" />
        ${menuSearchQuery ? `<button type="button" class="sw-search-clear" id="btn-clear-menu-search" aria-label="Clear menu search">&times;</button>` : ''}
      </div>
      <label class="sw-veg-toggle-card ${vegOnly ? 'active' : ''}">
        <input type="checkbox" id="veg-toggle" ${vegOnly ? 'checked' : ''} style="position:absolute;opacity:0;pointer-events:none" />
        <span class="sw-veg-label">VEG</span>
        <span class="sw-veg-switch" aria-hidden="true"></span>
      </label>
    </div>

    ${categories.length > 1 ? `
      <div class="sw-menu-cat-pills" aria-label="Menu categories">
        ${categories.map((cat, idx) => `<button type="button" class="chip" data-jump-cat="menu-cat-${idx}">${escapeHtml(cat)}</button>`).join('')}
      </div>` : ''}

    ${categories.length ? categories.map((cat, idx) => `
      <h3 id="menu-cat-${idx}" style="margin:16px 0 10px;font-size:1.05rem">${escapeHtml(cat)} (${items.filter((i) => (i.category || 'Menu') === cat).length})</h3>
      <div class="grid-2">
        ${items.filter((i) => (i.category || 'Menu') === cat).map((it) => {
          const thumb = safeImageUrl(it.imageUrl);
          const priceLabel = formatDishPriceLabel(it);
          const isHl = highlightedItemId && highlightedItemId === it.itemId;
          return `
          <div class="menu-item-card menu-item-stack ${isHl ? 'menu-item-highlight' : ''}" id="dish-card-${escapeHtml(it.itemId)}" style="border-radius:18px;box-shadow:0 2px 10px rgba(0,0,0,0.03)">
            <div class="menu-item-top">
              <div style="display:flex;gap:12px;align-items:flex-start;min-width:0;flex:1">
                ${thumb ? `<img class="menu-thumb" src="${escapeHtml(thumb)}" alt="${escapeHtml(it.title)}" loading="lazy" data-hide-on-error="1" />` : ''}
                <div style="min-width:0">
                  <div style="display:flex;align-items:center;gap:7px;margin-bottom:4px">
                    <span class="diet-mark ${it.veg ? 'veg' : 'nonveg'}"></span>
                    <strong style="font-size:0.98rem">${escapeHtml(it.title)}</strong>
                  </div>
                  <div style="font-weight:800;color:#18181B;margin-bottom:4px">${priceLabel} ${it.discountPaise && !it.variants?.length ? `<span style="text-decoration:line-through;color:var(--text-muted);font-weight:500;font-size:0.82rem">${formatINR(it.pricePaise)}</span>` : ''}</div>
                  ${it.description ? `<div style="font-size:0.82rem;color:#6B7280;margin-bottom:4px">${escapeHtml(it.description)}</div>` : ''}
                  ${it.variants?.length ? `<div style="font-size:0.74rem;color:#6B7280">${it.variants.map((v) => `${escapeHtml(v.name)} ${formatINR(Math.max(0, resolveVariantFinalPricePaise(it, v) - Number(it.discountPaise || 0)))}`).join(' • ')}</div>` : ''}
                </div>
              </div>
              <div style="flex-shrink:0">
                ${renderDishActionControlHtml(it, rest.isOpen)}
              </div>
            </div>
            ${renderVariantCartBreakdownHtml(it)}
          </div>`;
        }).join('')}
      </div>`).join('') : '<div class="empty-state">No dishes match your filter in this restaurant.</div>'}

    <h3 style="margin-top:24px;font-size:1.05rem">Customer Reviews (${reviews.length})</h3>
    <div class="grid-2">
      ${reviews.length ? reviews.map((rv) => `<div class="card" style="border-radius:16px"><strong>${escapeHtml(rv.customerName)}</strong> • <span class="badge badge-orange">&#9733; ${rv.rating}</span><p style="margin:6px 0 0;font-size:0.86rem;color:#4B5563">${escapeHtml(rv.comment)}</p></div>`).join('') : '<div class="empty-state">No reviews yet for this restaurant.</div>'}
    </div>
  `;
  attachImageErrorGuards(root);
  root.querySelector('#btn-back-home').addEventListener('click', () => { activeTab = 'home'; highlightedItemId = null; menuSearchQuery = ''; render(true); });
  root.querySelector('#btn-menu-fav').addEventListener('click', () => toggleFavorite(rest.restaurantId));
  root.querySelector('#veg-toggle').addEventListener('change', (e) => { vegOnly = e.target.checked; render(true); });
  root.querySelector('#menu-inline-search')?.addEventListener('input', (e) => {
    menuSearchQuery = e.target.value;
    render(true);
    const el = document.getElementById('menu-inline-search');
    if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
  });
  root.querySelector('#btn-clear-menu-search')?.addEventListener('click', () => { menuSearchQuery = ''; render(true); });
  root.querySelectorAll('[data-jump-cat]').forEach((b) => b.addEventListener('click', () => {
    document.getElementById(b.dataset.jumpCat)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
  bindDishCartControls(root, items);

  if (highlightedItemId) {
    const targetCard = document.getElementById(`dish-card-${highlightedItemId}`);
    if (targetCard) {
      setTimeout(() => targetCard.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80);
    }
  }
}

function renderCheckoutBillInnerHtml({ totalItemCount, subtotal, discount, deliveryFee, platformFee, taxBps, tax, walletApplied, total }) {
  const q = checkoutQuote;
  const effSub = q ? q.subtotalPaise : subtotal;
  const effDisc = q ? q.discountPaise : discount;
  const effBaseDel = q ? (q.baseDeliveryFeePaise ?? (q.deliveryFeePaise - (q.distanceSurchargePaise || 0))) : deliveryFee;
  const effDistSur = q ? Number(q.distanceSurchargePaise || 0) : 0;
  const effDistKm = q && q.distanceKm !== null && q.distanceKm !== undefined ? q.distanceKm : null;
  const effPeak = q ? Number(q.peakHourChargePaise || 0) : 0;
  const effPlat = q ? q.platformFeePaise : platformFee;
  const effTaxBps = q ? q.taxBps : taxBps;
  const effTax = q ? q.taxPaise : tax;
  const effWallet = q ? q.walletUsedPaise : walletApplied;
  const effTotal = q ? q.totalPaise : total;
  const cpnLabel = q?.appliedCoupon || appliedCoupon?.code || '';
  const gstAndOther = effPlat + effTax + effPeak;
  const totalSaved = effDisc + effWallet;
  const preSavingsTotal = effTotal + totalSaved;

  return `
    ${checkoutQuoteError ? `<div class="badge badge-danger" style="padding:8px 10px;white-space:normal;margin-bottom:6px">${escapeHtml(checkoutQuoteError)}</div>` : ''}
    ${q?.shopLocationWarning ? `<div class="badge badge-warning" style="padding:8px 10px;white-space:normal;margin-bottom:6px">&#9888; ${escapeHtml(q.shopLocationWarning)}</div>` : ''}

    <div class="sw-bill-header" id="btn-toggle-bill-details" role="button" tabindex="0">
      <div style="display:flex;align-items:center;gap:10px">
        <span class="sw-bill-icon" aria-hidden="true">&#129534;</span>
        <div>
          <div style="font-size:0.96rem;font-weight:800;color:#18181B">
            To Pay ${totalSaved > 0 ? `<span style="text-decoration:line-through;color:#9CA3AF;font-weight:600;margin-right:4px">${formatINR(preSavingsTotal)}</span>` : ''}<span>${formatINR(effTotal)}</span>
          </div>
          ${totalSaved > 0 ? `<div style="font-size:0.78rem;color:#1F8A4C;font-weight:700">${formatINR(totalSaved)} saved on this order</div>` : `<div style="font-size:0.76rem;color:#6B7280">Incl. all applicable taxes &amp; charges</div>`}
        </div>
      </div>
      <span style="font-weight:800;color:#4B5563">${billExpanded ? '&#9650;' : '&#9660;'}</span>
    </div>

    ${billExpanded ? `
      <div style="display:flex;flex-direction:column;gap:8px;padding-top:10px;font-size:0.88rem">
        <div style="display:flex;justify-content:space-between"><span>Item Total (${totalItemCount} item${totalItemCount > 1 ? 's' : ''})</span><strong>${formatINR(effSub)}</strong></div>
        <div style="display:flex;justify-content:space-between"><span>Delivery Fee${effDistKm !== null ? ` | ${effDistKm} km` : ''}</span><span>${effBaseDel === 0 ? '<strong style="color:#1F8A4C">FREE</strong>' : formatINR(effBaseDel)}</span></div>
        ${effDistSur > 0 ? `<div style="display:flex;justify-content:space-between"><span>Distance Surcharge (${effDistKm !== null ? `${effDistKm} km` : 'extra km'})</span><span>+${formatINR(effDistSur)}</span></div>` : ''}
        ${effDisc > 0 ? `<div style="display:flex;justify-content:space-between;color:#1F8A4C;font-weight:600"><span>Coupon (${escapeHtml(cpnLabel)})</span><span>-${formatINR(effDisc)}</span></div>` : ''}
        ${effWallet > 0 ? `<div style="display:flex;justify-content:space-between;color:#1F8A4C;font-weight:600"><span>Swadzy Wallet</span><span>-${formatINR(effWallet)}</span></div>` : ''}
        <div style="display:flex;justify-content:space-between;align-items:center">
          <button type="button" class="sw-charges-toggle" id="btn-toggle-gst-detail">GST &amp; Other Charges ${gstDetailsOpen ? '&#9650;' : '&#9660;'}</button>
          <span>${formatINR(gstAndOther)}</span>
        </div>
        ${gstDetailsOpen ? `
          <div class="sw-charges-popover">
            <div style="display:flex;justify-content:space-between"><span>Platform Fee</span><strong>${formatINR(effPlat)}</strong></div>
            ${effPeak > 0 ? `<div style="display:flex;justify-content:space-between"><span>Peak-Hour Surcharge</span><strong>${formatINR(effPeak)}</strong></div>` : ''}
            <div style="display:flex;justify-content:space-between"><span>GST &amp; Restaurant Taxes (${(effTaxBps / 100).toFixed(1)}%)</span><strong>${formatINR(effTax)}</strong></div>
            <div style="font-size:0.74rem;color:#6B7280">Calculated transparently from live Swadzy platform &amp; restaurant settings.</div>
          </div>` : ''}
        <div style="display:flex;justify-content:space-between;font-size:1.05rem;font-weight:800;border-top:1px solid #ECEEF2;padding-top:9px;color:#18181B"><span>To Pay</span><span>${formatINR(effTotal)}</span></div>
      </div>` : ''}
    <div style="font-size:0.74rem;color:#6B7280;margin-top:8px">${checkoutQuoteLoading ? 'Server se exact bill quote calculate ho raha hai...' : (q ? 'Verified server quote (har charge shamil hai).' : 'Sign in aur GPS capture karne par exact server quote dikhega.')}</div>`;
}

function bindCheckoutBillToggleEvents() {
  document.getElementById('btn-toggle-bill-details')?.addEventListener('click', () => {
    billExpanded = !billExpanded;
    updateCheckoutBillSummaryDom();
  });
  document.getElementById('btn-toggle-gst-detail')?.addEventListener('click', () => {
    gstDetailsOpen = !gstDetailsOpen;
    updateCheckoutBillSummaryDom();
  });
}

function updateCheckoutBillSummaryDom() {
  const el = document.getElementById('checkout-bill-summary');
  if (!el || !cart.length) return;
  const rest = (appState?.restaurants || []).find((r) => r.restaurantId === cart[0].restaurantId) || {};
  const totalItemCount = cart.reduce((s, c) => s + Number(c.quantity || 0), 0);
  const subtotal = cart.reduce((s, c) => s + c.unitPricePaise * c.quantity, 0);
  const discount = appliedCoupon ? calculateCouponDiscountPaise(appliedCoupon, subtotal) : 0;
  const deliveryFee = Number(rest.deliveryFeePaise ?? appState?.platformSettings?.baseDeliveryFeePaise ?? 2500);
  const platformFee = Number(appState?.platformSettings?.platformFeePaise ?? 500);
  const taxBps = Number(appState?.platformSettings?.taxBps ?? 500);
  const tax = Math.round((Math.max(0, subtotal - discount) * taxBps) / 10000);
  const grossTotal = Math.max(0, subtotal - discount) + deliveryFee + platformFee + tax;
  const walletBal = Number(appState?.customerProfile?.walletBalancePaise || 0);
  const walletApplied = useWallet && walletBal > 0 ? Math.min(walletBal, grossTotal) : 0;
  const total = Math.max(0, grossTotal - walletApplied);
  el.innerHTML = renderCheckoutBillInnerHtml({ totalItemCount, subtotal, discount, deliveryFee, platformFee, taxBps, tax, walletApplied, total });
  bindCheckoutBillToggleEvents();

  const effTotal = checkoutQuote ? checkoutQuote.totalPaise : total;
  const stickyTotalEl = document.getElementById('chk-sticky-total');
  if (stickyTotalEl) stickyTotalEl.textContent = formatINR(effTotal);

  const btn = document.getElementById('btn-place-order');
  if (btn && !placeOrderGuard.isLocked()) {
    const restAvailable = Boolean(rest && rest.isOpen && rest.approvalStatus === 'approved' && rest.suspended !== true);
    const unverified = isUnverifiedEmailCustomer();
    btn.textContent = unverified
      ? 'Verify Email to Place Order'
      : (!restAvailable ? 'Restaurant Currently Closed' : `Place Order • ${formatINR(effTotal)}`);
  }
}

function isUnverifiedEmailCustomer() {
  return Boolean(
    SwadzyAPI.isLive &&
    currentUser &&
    !currentUser.isGuest &&
    currentUser.uid &&
    (!currentUser.role || currentUser.role === 'customer') &&
    !isCustomerVerifiedUser(currentUser)
  );
}

function renderVerificationBannerHtml() {
  if (!isUnverifiedEmailCustomer()) return '';
  return `
    <div class="verify-banner" id="email-verify-banner" role="status">
      <div style="font-size:0.86rem">
        <strong>Email Verification Pending</strong> (${escapeHtml(currentUser.email)}) — Verify your email link to activate your account and place COD/online orders.
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button type="button" class="btn btn-primary btn-sm" id="btn-banner-check-verify">Check Status</button>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-banner-resend-verify">Resend Link</button>
      </div>
    </div>
  `;
}

function bindVerificationBannerEvents(container) {
  container.querySelector('#btn-banner-check-verify')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Checking...';
    try {
      const res = await refreshVerificationStatus((u) => {
        currentUser = u;
        syncStaffPortalVisibility();
        renderHeaderActions();
        render(true);
      });
      if (res.verified) {
        showToast('Email verified! You can now place orders.', 'success');
      } else {
        showToast('Still unverified. Click the link in your email inbox first.', 'info');
      }
    } catch (err) {
      showToast(err.message || 'Could not check status.', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Check Status';
    }
  });

  container.querySelector('#btn-banner-resend-verify')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await resendVerificationEmail();
      if (res.alreadyVerified) {
        await refreshVerificationStatus((u) => {
          currentUser = u;
          syncStaffPortalVisibility();
          renderHeaderActions();
          render(true);
        });
        showToast('Email is already verified!', 'success');
      } else {
        showToast(`Verification link resent to ${currentUser.email}.`, 'success');
      }
    } catch (err) {
      showToast(err.message || 'Could not resend verification link.', 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

function renderCart(root) {
  if (!cart.length) {
    root.innerHTML = `<div class="empty-state" style="border-radius:20px;margin-top:16px">
      <div style="font-size:2.4rem;margin-bottom:8px">&#128722;</div>
      <h3 style="margin:0 0 6px">Your Swadzy cart is empty</h3>
      <p style="margin:0 0 16px">Explore top local restaurants and add fresh dishes.</p>
      <button class="btn btn-primary" id="btn-browse">Browse Restaurants</button>
    </div>`;
    root.querySelector('#btn-browse').addEventListener('click', () => { activeTab = 'home'; syncNav(); render(true); });
    return;
  }
  const rest = (appState.restaurants || []).find((r) => r.restaurantId === cart[0].restaurantId);
  const restAvailable = Boolean(rest && rest.isOpen && rest.approvalStatus === 'approved' && rest.suspended !== true);
  const liveMenuById = new Map((appState.menuItems || []).map((m) => [m.itemId, m]));
  let priceSynced = false;
  cart.forEach((c) => {
    const live = liveMenuById.get(c.itemId);
    if (!live) return;
    const freshUnit = computeCustomerUnitPricePaise(live, c.variantName || null, c.addOnNames || []);
    if (freshUnit !== c.unitPricePaise) { c.unitPricePaise = freshUnit; priceSynced = true; }
  });
  if (priceSynced) persistCart();
  const safeRest = rest || {};
  const subtotal = cart.reduce((s, c) => s + c.unitPricePaise * c.quantity, 0);
  if (appliedCoupon && subtotal < Number(appliedCoupon.minimumOrderPaise || 0)) {
    appliedCoupon = null;
    showToast('Coupon removed because cart subtotal is below minimum order amount.', 'info');
  }
  const discount = appliedCoupon ? calculateCouponDiscountPaise(appliedCoupon, subtotal) : 0;
  const deliveryFee = Number(safeRest.deliveryFeePaise ?? appState.platformSettings?.baseDeliveryFeePaise ?? 2500);
  const platformFee = Number(appState.platformSettings?.platformFeePaise ?? 500);
  const taxBps = Number(appState.platformSettings?.taxBps ?? 500);
  const tax = Math.round((Math.max(0, subtotal - discount) * taxBps) / 10000);
  const grossTotal = Math.max(0, subtotal - discount) + deliveryFee + platformFee + tax;
  const walletBal = Number(appState.customerProfile?.walletBalancePaise || 0);
  const walletApplied = useWallet && walletBal > 0 ? Math.min(walletBal, grossTotal) : 0;
  const total = Math.max(0, grossTotal - walletApplied);
  const minOrderPaise = Number(safeRest.minimumOrderPaise || 0);
  const belowMin = minOrderPaise > 0 && subtotal < minOrderPaise;
  const savedAddrs = getSavedAddresses();
  const totalItemCount = cart.reduce((s, c) => s + Number(c.quantity || 0), 0);
  const realSavingsPaise = (checkoutQuote ? (Number(checkoutQuote.discountPaise || 0) + Number(checkoutQuote.walletUsedPaise || 0)) : (discount + walletApplied));

  // Real same-restaurant items not yet in cart ("Complete Your Meal")
  const inCartIds = new Set(cart.map((c) => c.itemId));
  const crossSellItems = (appState.menuItems || [])
    .filter((m) => m.restaurantId === cart[0].restaurantId && m.availability !== false && (m.stock === undefined || Number(m.stock) > 0) && !inCartIds.has(m.itemId))
    .slice(0, 6);

  // Eligible real coupons for this restaurant
  const nowMs = Date.now();
  const eligibleCoupons = (appState.coupons || []).filter((c) =>
    c && c.active &&
    (!c.expiresAt || Date.parse(c.expiresAt) >= nowMs) &&
    (c.usageLimit === null || c.usedCount < c.usageLimit) &&
    (!c.allowedRestaurantIds?.length || c.allowedRestaurantIds.includes(cart[0].restaurantId))
  ).slice(0, 4);

  const selectedPay = String(checkoutFormStore.getAll().paymentMethod || 'COD').toUpperCase();
  const effPayMethod = (selectedPay === 'RAZORPAY' && paymentConfig.razorpayEnabled) ? 'RAZORPAY' : 'COD';

  root.innerHTML = `
    <div class="sw-subpage-bar">
      <div style="display:flex;align-items:center;gap:10px;min-width:0">
        <button type="button" class="sw-back-circle" id="btn-cart-back-rest" aria-label="Back to restaurant">&larr;</button>
        <div style="min-width:0">
          <div style="font-size:1rem;font-weight:800;color:#18181B;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(safeRest.name || 'Checkout')}</div>
          <div style="font-size:0.76rem;color:#6B7280;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
            ${deliveryAddress.line1 ? `&#128205; ${escapeHtml(deliveryAddress.line1)}` : `${totalItemCount} item${totalItemCount > 1 ? 's' : ''} in cart`}
          </div>
        </div>
      </div>
      <button type="button" class="btn btn-sm btn-outline" id="btn-clear-cart" style="min-height:32px;padding:4px 10px">Clear</button>
    </div>

    ${renderVerificationBannerHtml()}
    ${realSavingsPaise > 0 ? `<div class="sw-savings-banner">&#10024; ${formatINR(realSavingsPaise)} saved on this order</div>` : ''}
    ${!restAvailable ? `<div class="card" style="background:var(--danger-bg);color:var(--danger);border-color:var(--danger);margin-bottom:14px"><strong>Restaurant Unavailable:</strong> ${escapeHtml(safeRest.name || 'This restaurant')} is currently closed or unavailable. You can clear your cart or wait until it opens.</div>` : ''}

    <div class="grid-2" style="align-items:start">
      <div>
        <div class="sw-cart-surface">
          ${cart.map((c, idx) => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid #F1F2F6;gap:10px">
              <div style="min-width:0">
                <div style="display:flex;align-items:center;gap:7px">
                  <span class="diet-mark ${c.veg ? 'veg' : 'nonveg'}"></span>
                  <strong style="font-size:0.94rem">${escapeHtml(c.title)}</strong>
                </div>
                <div style="font-size:0.78rem;color:#6B7280;margin-top:2px">
                  ${c.variantName ? `${escapeHtml(c.variantName)} (${formatINR(c.unitPricePaise)} each)` : `${formatINR(c.unitPricePaise)} each`}
                  ${c.addOnNames?.length ? ' • + ' + escapeHtml(c.addOnNames.join(', ')) : ''}
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:10px;flex-shrink:0">
                <div class="qty-control qty-control-sm" role="group" aria-label="Quantity for ${escapeHtml(c.title)} ${escapeHtml(c.variantName || '')}">
                  <button type="button" data-dec="${idx}" aria-label="Decrease quantity">&minus;</button>
                  <span class="qty-count">${c.quantity}</span>
                  <button type="button" data-inc="${idx}" aria-label="Increase quantity">+</button>
                </div>
                <strong style="min-width:52px;text-align:right">${formatINR(c.unitPricePaise * c.quantity)}</strong>
              </div>
            </div>`).join('')}

          <div class="sw-cart-action-chips">
            <button type="button" class="sw-action-chip" id="btn-cart-add-more">+ Add Items</button>
            <button type="button" class="sw-action-chip" id="btn-focus-instructions">&#9998; Cooking requests</button>
          </div>
        </div>

        ${crossSellItems.length && restAvailable ? `
          <div class="sw-cart-surface">
            <div style="font-size:0.78rem;font-weight:800;letter-spacing:0.06em;color:#6B7280;text-transform:uppercase;margin-bottom:10px">Complete Your Meal</div>
            <div class="sw-cross-sell-row">
              ${crossSellItems.map((it) => {
                const ph = safeImageUrl(it.imageUrl);
                return `
                  <div class="sw-cross-card">
                    <div class="sw-cross-img-wrap">
                      ${ph ? `<img src="${escapeHtml(ph)}" alt="${escapeHtml(it.title)}" loading="lazy" data-hide-on-error="1" />` : `<img src="/assets/logo/icon-192.png" alt="Swadzy" style="width:42px;height:42px;object-fit:contain" />`}
                      <button type="button" class="sw-cross-add-btn" data-cross-add="${escapeHtml(it.itemId)}" aria-label="Add ${escapeHtml(it.title)}">+</button>
                    </div>
                    <div style="display:flex;align-items:center;gap:4px;font-size:0.78rem;font-weight:700;color:#18181B;overflow:hidden">
                      <span class="diet-mark ${it.veg ? 'veg' : 'nonveg'}" style="width:12px;height:12px"></span>
                      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(it.title)}</span>
                    </div>
                    <div style="font-size:0.8rem;font-weight:800;color:#374151">${formatDishPriceLabel(it)}</div>
                  </div>`;
              }).join('')}
            </div>
          </div>` : ''}

        <div class="sw-cart-surface">
          <div style="font-size:0.78rem;font-weight:800;letter-spacing:0.06em;color:#6B7280;text-transform:uppercase;margin-bottom:10px">Savings Corner</div>
          ${eligibleCoupons.length ? `
            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
              ${eligibleCoupons.map((c) => `<button type="button" class="sw-action-chip" data-quick-cpn="${escapeHtml(c.code)}">&#127991; ${escapeHtml(c.code)} (${c.discountType === 'PERCENT' ? `${c.discountValue}%` : formatINR(c.discountValue)})</button>`).join('')}
            </div>` : ''}
          <div style="display:flex;gap:8px">
            <input class="input" id="coupon-input" placeholder="Enter coupon code" value="${escapeHtml(checkoutFormStore.getAll().couponInput || appliedCoupon?.code || '')}" />
            <button type="button" class="btn btn-secondary" id="btn-apply-coupon">Apply</button>
            ${appliedCoupon ? `<button type="button" class="btn btn-outline btn-sm" id="btn-remove-coupon">Remove</button>` : ''}
          </div>
          ${walletBal > 0 ? `
            <label style="display:flex;align-items:center;gap:8px;margin-top:12px;font-size:0.88rem;font-weight:600;cursor:pointer;padding:10px 12px;background:#F0FDF4;border:1px solid #BBF7D0;border-radius:12px">
              <input type="checkbox" id="chk-use-wallet" ${useWallet ? 'checked' : ''} />
              Apply Swadzy Wallet Balance (<strong>${formatINR(walletBal)}</strong>)
            </label>` : ''}
          ${belowMin ? `<div class="badge badge-warning" style="margin-top:10px;width:100%;padding:8px 10px">Add ${formatINR(minOrderPaise - subtotal)} more to meet minimum order (${formatINR(minOrderPaise)}).</div>` : ''}
        </div>

        <div class="sw-cart-surface" id="checkout-bill-summary">
          ${renderCheckoutBillInnerHtml({ totalItemCount, subtotal, discount, deliveryFee, platformFee, taxBps, tax, walletApplied, total })}
        </div>
      </div>

      <form id="checkout-form">
        <div class="sw-cart-surface">
          <h3 style="margin:0 0 12px;font-size:1rem">Delivery Address &amp; Contact</h3>
          ${savedAddrs.length ? `
          <div class="form-group">
            <label>Saved Addresses</label>
            <select class="select" id="saved-addr-select">
              <option value="">-- Choose Saved Address or Type Below --</option>
              ${savedAddrs.map((a) => `<option value="${escapeHtml(a.id)}" ${a.id === selectedAddressId ? 'selected' : ''}>${escapeHtml(a.label)} — ${escapeHtml(a.line1)}</option>`).join('')}
            </select>
          </div>` : ''}
          <div class="form-group"><label>Delivery Address *</label><input class="input" name="line1" id="chk-line1" required minlength="3" placeholder="House no, Street, Mohalla, Area" value="${escapeHtml(deliveryAddress.line1 || '')}" /></div>
          <div class="grid-2" style="gap:10px">
            <div class="form-group"><label>Landmark</label><input class="input" name="landmark" id="chk-landmark" placeholder="Near landmark (optional)" value="${escapeHtml(deliveryAddress.landmark || '')}" /></div>
            <div class="form-group"><label>Contact Phone (for Rider Call)</label><input class="input" name="phone" id="chk-phone" type="tel" maxlength="16" placeholder="+91 9876543210" value="${escapeHtml(deliveryAddress.phone || appState.customerProfile?.phone || '')}" /></div>
          </div>
          <div class="form-group"><label>Cooking / Delivery Instructions</label><input class="input" name="instructions" id="chk-instructions" maxlength="300" placeholder="e.g. Ring bell once, less spicy" value="${escapeHtml(checkoutFormStore.getAll().instructions || '')}" /></div>
          <div class="form-group" style="margin-bottom:0">
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
              <input type="checkbox" id="gps-consent-chk" ${deliveryAddress.locationConsent ? 'checked' : ''} />
              Share my GPS location with assigned rider
            </label>
            ${(() => {
              const hasGps = parseOptionalCoord(deliveryAddress.lat, -90, 90) !== null && parseOptionalCoord(deliveryAddress.lng, -180, 180) !== null;
              const acc = hasGps && deliveryAddress.accuracyMeters !== null && deliveryAddress.accuracyMeters !== undefined
                ? evaluateGpsAccuracy(deliveryAddress.accuracyMeters)
                : { isLowAccuracy: false, accuracyMeters: 0, warningMessage: '' };
              const badgeCls = !hasGps ? 'badge-warning' : (acc.isLowAccuracy ? 'badge-warning' : 'badge-success');
              const badgeTxt = !hasGps
                ? 'GPS Not Captured'
                : (acc.isLowAccuracy ? `GPS Weak (±${acc.accuracyMeters}m)` : (acc.accuracyMeters ? `GPS Captured (±${acc.accuracyMeters}m)` : 'GPS Captured'));
              return `
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:6px">
                  <button type="button" class="btn btn-sm btn-outline" id="btn-cap-gps">Capture Current GPS</button>
                  <span id="gps-status-badge" class="badge ${badgeCls}">${badgeTxt}</span>
                  ${acc.isLowAccuracy ? '<button type="button" class="btn btn-sm btn-secondary" id="btn-retry-gps">Retry GPS</button>' : ''}
                </div>
                <div id="gps-low-acc-warn" style="display:${acc.isLowAccuracy ? 'block' : 'none'};margin-top:6px;padding:8px 10px;border-radius:8px;background:var(--warning-bg);color:var(--warning);font-size:0.8rem;font-weight:600">${escapeHtml(acc.warningMessage)}</div>
                ${(Number(safeRest.deliveryRadiusKm || 0) > 0 && parseOptionalCoord(safeRest.lat, -90, 90) !== null && !hasGps)
                  ? `<span id="gps-required-note" style="font-size:0.78rem;color:var(--danger);margin-top:4px">${escapeHtml(safeRest.name || 'Restaurant')} ka ${escapeHtml(safeRest.deliveryRadiusKm)} km delivery radius check karne ke liye GPS capture karna zaroori hai.</span>`
                  : `<span id="gps-required-note" style="font-size:0.78rem;color:var(--text-secondary);margin-top:4px">Address text badalne par purana GPS clear ho jata hai; naye address ke liye GPS dobara capture karein.</span>`}`;
            })()}
          </div>
        </div>

        <div class="sw-cart-surface">
          <h3 style="margin:0 0 10px;font-size:1rem">Payment Options</h3>
          <label class="sw-pay-option-card ${effPayMethod === 'COD' ? 'active' : ''}" data-pay-card="COD">
            <div>
              <strong>Cash on Delivery (COD)</strong>
              <div style="font-size:0.78rem;color:#4B5563">Pay cash at your doorstep on delivery</div>
            </div>
            <input type="radio" name="payCardRadio" value="COD" ${effPayMethod === 'COD' ? 'checked' : ''} />
          </label>
          <label class="sw-pay-option-card ${effPayMethod === 'RAZORPAY' ? 'active' : ''} ${paymentConfig.razorpayEnabled ? '' : 'disabled'}" data-pay-card="RAZORPAY">
            <div>
              <strong>${paymentConfig.razorpayEnabled ? 'Online Payment (Razorpay UPI / Cards)' : 'Online Payment — Abhi available nahi'}</strong>
              <div style="font-size:0.78rem;color:#6B7280">${paymentConfig.razorpayEnabled ? 'Pay via UPI, Debit/Credit Card or Netbanking' : 'Cash on Delivery (COD) default selected hai.'}</div>
            </div>
            <input type="radio" name="payCardRadio" value="RAZORPAY" ${effPayMethod === 'RAZORPAY' ? 'checked' : ''} ${paymentConfig.razorpayEnabled ? '' : 'disabled'} />
          </label>
          <select class="select hidden" name="paymentMethod" id="chk-payment-method" aria-hidden="true">
            <option value="COD" ${effPayMethod === 'COD' ? 'selected' : ''}>Cash on Delivery (COD)</option>
            <option value="RAZORPAY" ${effPayMethod === 'RAZORPAY' ? 'selected' : ''} ${paymentConfig.razorpayEnabled ? '' : 'disabled'}>${paymentConfig.razorpayEnabled ? 'Online Payment (Razorpay UPI / Cards)' : 'Online Payment — Abhi available nahi'}</option>
          </select>
        </div>

        <div class="sw-checkout-sticky-bar">
          ${(() => {
            const placing = placeOrderGuard.isLocked();
            const elapsed = placeOrderGuard.getElapsedMs();
            const isSlow = placeOrderGuard.isSlowOver5s();
            const effTotal = checkoutQuote ? checkoutQuote.totalPaise : total;
            const unverified = isUnverifiedEmailCustomer();
            return `
              <div class="sw-checkout-sticky-row">
                <div>
                  <div style="font-size:1.12rem;font-weight:800;color:#18181B" id="chk-sticky-total">${formatINR(effTotal)}</div>
                  <button type="button" id="btn-scroll-bill" style="background:none;border:none;padding:0;color:#1F8A4C;font-size:0.78rem;font-weight:700;cursor:pointer">View Detailed Bill</button>
                </div>
                <button type="submit" id="btn-place-order" class="btn btn-success" style="flex:1;max-width:260px;border-radius:12px" ${(belowMin || !restAvailable || placing || unverified) ? 'disabled' : ''}>${placing ? 'Order place ho raha hai...' : (unverified ? 'Verify Email to Place Order' : (!restAvailable ? 'Restaurant Currently Closed' : `Place Order • ${formatINR(effTotal)}`))}</button>
              </div>
              <div class="place-order-progress-wrap" id="place-order-progress-wrap" style="display:${placing ? 'block' : 'none'}" role="status" aria-live="polite">
                <div class="place-order-progress-label">Order place ho raha hai...</div>
                <div class="place-order-progress-track">
                  <div class="place-order-progress-fill ${isSlow ? 'is-slow' : ''}" id="place-order-progress-fill" style="animation-delay:-${elapsed}ms"></div>
                </div>
              </div>`;
          })()}
        </div>
      </form>
    </div>
  `;

  attachImageErrorGuards(root);
  bindVerificationBannerEvents(root);
  bindCheckoutBillToggleEvents();

  root.querySelector('#btn-cart-back-rest')?.addEventListener('click', () => {
    selectedRestaurantId = cart[0].restaurantId;
    activeTab = 'restaurant';
    render(true);
  });
  root.querySelector('#btn-cart-add-more')?.addEventListener('click', () => {
    selectedRestaurantId = cart[0].restaurantId;
    activeTab = 'restaurant';
    render(true);
  });
  root.querySelector('#btn-focus-instructions')?.addEventListener('click', () => {
    const inp = root.querySelector('#chk-instructions');
    if (inp) { inp.scrollIntoView({ behavior: 'smooth', block: 'center' }); inp.focus(); }
  });
  root.querySelector('#btn-scroll-bill')?.addEventListener('click', () => {
    billExpanded = true;
    updateCheckoutBillSummaryDom();
    document.getElementById('checkout-bill-summary')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  root.querySelectorAll('[data-cross-add]').forEach((btn) => btn.addEventListener('click', () => {
    const it = crossSellItems.find((x) => x.itemId === btn.dataset.crossAdd);
    if (!it) return;
    if ((it.variants && it.variants.length > 0) || (it.addOns && it.addOns.length > 0)) openCustomizeModal(it);
    else addToCart(it);
  }));
  root.querySelectorAll('[data-quick-cpn]').forEach((btn) => btn.addEventListener('click', () => {
    const code = btn.dataset.quickCpn;
    const inp = root.querySelector('#coupon-input');
    if (inp) inp.value = code;
    checkoutFormStore.setField('couponInput', code);
    root.querySelector('#btn-apply-coupon')?.click();
  }));
  root.querySelectorAll('input[name="payCardRadio"]').forEach((rad) => rad.addEventListener('change', (e) => {
    const sel = root.querySelector('#chk-payment-method');
    if (sel) sel.value = e.target.value;
    checkoutFormStore.setField('paymentMethod', e.target.value);
    root.querySelectorAll('[data-pay-card]').forEach((card) => {
      card.classList.toggle('active', card.dataset.payCard === e.target.value);
    });
  }));

  const clearCoordsOnManualAddressEdit = () => {
    const nextLine1Val = (root.querySelector('#chk-line1')?.value || '').trim();
    const hadCoords = parseOptionalCoord(deliveryAddress.lat, -90, 90) !== null || parseOptionalCoord(deliveryAddress.lng, -180, 180) !== null;
    deliveryAddress.line1 = nextLine1Val;
    checkoutFormStore.setField('line1', nextLine1Val);
    selectedAddressId = '';
    // BUG-02 FIX: Only clear coordinates if they came from a DIFFERENT saved address (gpsAnchorLine1).
    // Never wipe freshly captured mobile GPS when the user is typing their current house/mohalla address!
    if (hadCoords && gpsAnchorLine1 && nextLine1Val !== gpsAnchorLine1) {
      deliveryAddress.lat = null;
      deliveryAddress.lng = null;
      deliveryAddress.accuracyMeters = null;
      deliveryAddress.locationConsent = false;
      gpsAnchorLine1 = null;
      const chk = root.querySelector('#gps-consent-chk');
      if (chk) chk.checked = false;
      const badge = root.querySelector('#gps-status-badge');
      if (badge) { badge.className = 'badge badge-warning'; badge.textContent = 'Address badla — GPS dobara capture karein'; }
      const note = root.querySelector('#gps-required-note');
      if (note && Number(safeRest.deliveryRadiusKm || 0) > 0) {
        note.style.color = 'var(--danger)';
        note.textContent = `${safeRest.name || 'Restaurant'} ka ${safeRest.deliveryRadiusKm} km delivery radius check karne ke liye GPS dobara capture karein.`;
      }
      resetCheckoutIdempotencyKey();
    }
    persistActiveGpsDraft();
  };
  root.querySelector('#chk-line1')?.addEventListener('input', clearCoordsOnManualAddressEdit);
  root.querySelector('#chk-landmark')?.addEventListener('input', () => {
    deliveryAddress.landmark = (root.querySelector('#chk-landmark')?.value || '').trim();
    checkoutFormStore.setField('landmark', deliveryAddress.landmark);
    persistActiveGpsDraft();
  });
  root.querySelector('#chk-phone')?.addEventListener('input', (e) => {
    deliveryAddress.phone = e.target.value.trim();
    checkoutFormStore.setField('phone', deliveryAddress.phone);
    persistActiveGpsDraft();
  });
  root.querySelector('#chk-instructions')?.addEventListener('input', (e) => {
    checkoutFormStore.setField('instructions', e.target.value);
    persistActiveGpsDraft();
  });
  root.querySelector('#coupon-input')?.addEventListener('input', (e) => {
    checkoutFormStore.setField('couponInput', e.target.value);
    persistActiveGpsDraft();
  });
  root.querySelector('#chk-payment-method')?.addEventListener('change', (e) => {
    checkoutFormStore.setField('paymentMethod', e.target.value);
  });
  if (placeOrderGuard.isLocked()) scheduleSlowProgressRefresh();
  fetchCheckoutQuote(false);

  root.querySelector('#saved-addr-select')?.addEventListener('change', (e) => {
    const found = savedAddrs.find((a) => a.id === e.target.value);
    if (found) {
      selectedAddressId = found.id;
      const cleanLat = parseOptionalCoord(found.lat, -90, 90);
      const cleanLng = parseOptionalCoord(found.lng, -180, 180);
      deliveryAddress = {
        ...found,
        lat: cleanLat,
        lng: cleanLng,
        accuracyMeters: null,
        locationConsent: cleanLat !== null && cleanLng !== null
      };
      gpsAnchorLine1 = (cleanLat !== null && cleanLng !== null) ? (found.line1 || '').trim() : null;
      checkoutFormStore.patch({ line1: found.line1 || '', landmark: found.landmark || '', phone: found.phone || deliveryAddress.phone || '' });
      persistActiveGpsDraft();
      resetCheckoutIdempotencyKey();
      render(true);
    }
  });
  root.querySelector('#chk-use-wallet')?.addEventListener('change', (e) => {
    useWallet = e.target.checked;
    resetCheckoutIdempotencyKey();
    render(true);
  });
  root.querySelectorAll('[data-inc]').forEach((b) => b.addEventListener('click', () => {
    const idx = Number(b.dataset.inc);
    if (cart[idx]) {
      cart[idx].quantity = Math.min(50, cart[idx].quantity + 1);
      persistCart(); resetCheckoutIdempotencyKey(); render(true);
    }
  }));
  root.querySelectorAll('[data-dec]').forEach((b) => b.addEventListener('click', () => {
    const idx = Number(b.dataset.dec);
    if (!cart[idx]) return;
    if (cart[idx].quantity > 1) cart[idx].quantity--; else cart.splice(idx, 1);
    if (!cart.length) appliedCoupon = null;
    persistCart(); resetCheckoutIdempotencyKey(); render(true);
  }));
  root.querySelector('#btn-clear-cart')?.addEventListener('click', async () => {
    if (!(await confirmDialog('Clear Cart?', 'Remove all items from your cart?', 'Clear Cart'))) return;
    cart = []; appliedCoupon = null; useWallet = false; checkoutQuote = null; checkoutQuoteKey = ''; checkoutFormStore.clearTransient(); persistCart(); persistActiveGpsDraft(); resetCheckoutIdempotencyKey();
    showToast('Cart cleared.', 'info'); render(true);
  });
  root.querySelector('#btn-remove-coupon')?.addEventListener('click', () => {
    appliedCoupon = null;
    checkoutFormStore.setField('couponInput', '');
    persistActiveGpsDraft();
    resetCheckoutIdempotencyKey();
    showToast('Coupon removed.', 'info'); render(true);
  });
  root.querySelector('#btn-apply-coupon').addEventListener('click', async () => {
    try {
      const code = root.querySelector('#coupon-input').value.trim();
      appliedCoupon = await SwadzyAPI.validateCoupon(code, subtotal, {
        restaurantId: cart[0]?.restaurantId || null,
        customerOrderCount: Number(appState.customerProfile?.orderCount || 0)
      });
      resetCheckoutIdempotencyKey();
      showToast(`Coupon ${appliedCoupon.code} applied!`, 'success');
      render(true);
    } catch (err) { appliedCoupon = null; showToast(err.message, 'error'); render(true); }
  });
  const runCheckoutGpsCapture = async (btn) => {
    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = 'Getting Mobile GPS...';
    try {
      const p = await requestBrowserGps();
      const acc = evaluateGpsAccuracy(p.accuracyMeters);
      deliveryAddress.lat = p.lat;
      deliveryAddress.lng = p.lng;
      deliveryAddress.accuracyMeters = acc.accuracyMeters;
      deliveryAddress.locationConsent = true;
      gpsAnchorLine1 = null;
      persistActiveGpsDraft();
      if (acc.isLowAccuracy) {
        showToast(acc.warningMessage, 'error');
      } else {
        showToast(`Mobile GPS saved (±${acc.accuracyMeters}m)`, 'success');
      }
      render(true);
    } catch (err) {
      showToast(err.message, 'error');
      btn.disabled = false; btn.textContent = orig;
    }
  };
  root.querySelector('#btn-cap-gps').addEventListener('click', (e) => runCheckoutGpsCapture(e.currentTarget));
  root.querySelector('#btn-retry-gps')?.addEventListener('click', (e) => runCheckoutGpsCapture(e.currentTarget));
  root.querySelector('#checkout-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (placeOrderGuard.isLocked()) return; // Issue 3: block duplicate rapid taps immediately

    if (SwadzyAPI.isLive && (!currentUser || currentUser.isGuest || !currentUser.uid)) {
      showToast('Please Sign In or Create Account to place your order.', 'info');
      openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(true); });
      return;
    }

    if (isUnverifiedEmailCustomer()) {
      showToast('Please verify your email address before placing an order or using COD.', 'error');
      openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(true); }, { mode: 'verify', email: currentUser.email });
      return;
    }

    const f = e.target;
    const submitBtn = root.querySelector('#btn-place-order');
    if (submitBtn?.disabled) return;

    const selectedPayMethod = String(f.paymentMethod.value || 'COD').toUpperCase();
    if (selectedPayMethod === 'RAZORPAY' && !paymentConfig.razorpayEnabled) {
      showToast(paymentConfig.disabledMessage || 'Online Payment abhi available nahi hai. Kripya Cash on Delivery (COD) chunein.', 'error');
      return;
    }

    const nextLine1 = f.line1.value.trim();
    const nextLandmark = f.landmark.value.trim();
    const nextPhone = (f.phone?.value || '').trim();
    const nextInstructions = (f.instructions?.value || '').trim();
    if (gpsAnchorLine1 && nextLine1 !== gpsAnchorLine1) {
      deliveryAddress.lat = null;
      deliveryAddress.lng = null;
      deliveryAddress.accuracyMeters = null;
      deliveryAddress.locationConsent = false;
      gpsAnchorLine1 = null;
    }
    deliveryAddress.line1 = nextLine1;
    deliveryAddress.landmark = nextLandmark;
    deliveryAddress.phone = nextPhone;
    checkoutFormStore.patch({ line1: nextLine1, landmark: nextLandmark, phone: nextPhone, instructions: nextInstructions, paymentMethod: selectedPayMethod });
    persistActiveGpsDraft();

    deliveryAddress.lat = parseOptionalCoord(deliveryAddress.lat, -90, 90);
    deliveryAddress.lng = parseOptionalCoord(deliveryAddress.lng, -180, 180);

    // Issue 1: Check restaurant location when radius is configured
    const restHasCoords = parseOptionalCoord(safeRest.lat, -90, 90) !== null && parseOptionalCoord(safeRest.lng, -180, 180) !== null;
    const needsRadius = Number(safeRest.deliveryRadiusKm || 0) > 0;
    if (needsRadius && !restHasCoords) {
      showToast(`${safeRest.name || 'Restaurant'} ka shop GPS location abhi set nahi hai, isliye order place nahi ho sakta.`, 'error');
      return;
    }

    // Issue 3: Lock button, show 5s green progress line, send request immediately, survive re-renders/tab switches
    try {
      await placeOrderGuard.run(async (idempotencyKey) => {
        // Show green 5-second progress bar immediately in DOM + survive any re-renders
        const liveBtn = document.getElementById('btn-place-order');
        if (liveBtn) { liveBtn.disabled = true; liveBtn.textContent = 'Order place ho raha hai...'; }
        const wrap = document.getElementById('place-order-progress-wrap');
        if (wrap) wrap.style.display = 'block';
        const fill = document.getElementById('place-order-progress-fill');
        if (fill) { fill.classList.remove('is-slow'); fill.style.animationDelay = '0ms'; }
        scheduleSlowProgressRefresh();

        // AUDIT-02 FIX: Auto-capture real mobile GPS whenever restaurant has shop coordinates and customer GPS is missing.
        // If radius check is required (needsRadius), GPS failure blocks the order; if radius=0, fallback gracefully without fake coords.
        let autoGpsCaptured = false;
        if ((needsRadius || restHasCoords) && (deliveryAddress.lat === null || deliveryAddress.lng === null)) {
          try {
            const pos = await requestBrowserGps();
            const acc = evaluateGpsAccuracy(pos.accuracyMeters);
            deliveryAddress.lat = pos.lat;
            deliveryAddress.lng = pos.lng;
            deliveryAddress.accuracyMeters = acc.accuracyMeters;
            deliveryAddress.locationConsent = true;
            autoGpsCaptured = true;
            gpsAnchorLine1 = null;
            persistActiveGpsDraft();
            const chkEl = document.getElementById('gps-consent-chk');
            if (chkEl) chkEl.checked = true;
            if (acc.isLowAccuracy) {
              showToast(acc.warningMessage, 'error');
              return { keepKey: true, aborted: true };
            }
          } catch (gpsErr) {
            if (needsRadius) {
              throw new Error(gpsErr.message || `GPS location zaroori hai: ${safeRest.name || 'restaurant'} ka ${safeRest.deliveryRadiusKm} km radius verify karne ke liye "Capture Current GPS" dabayein.`);
            }
          }
        }

        // BUG-2 FIX: Keep locationConsent true when auto-GPS just captured user location
        const consentChecked = autoGpsCaptured || Boolean(document.getElementById('gps-consent-chk')?.checked);
        deliveryAddress.locationConsent = Boolean(consentChecked && deliveryAddress.lat !== null && deliveryAddress.lng !== null);

        // BUG-1 & BUG-7 FIX: Always compare fresh server quote against the ACTUALLY displayed total
        // (even if Checkout only showed the local base estimate before auto-GPS!). Pause progress bar while user confirms.
        let expectedTotalPaise = null;
        if (SwadzyAPI.isLive) {
          const displayedTotal = checkoutQuote ? checkoutQuote.totalPaise : total;
          const freshQuote = await fetchCheckoutQuote(true);
          if (!freshQuote) {
            throw new Error(checkoutQuoteError || 'Server bill quote load nahi ho saka.');
          }
          if (freshQuote.totalPaise !== displayedTotal) {
            const pWrap = document.getElementById('place-order-progress-wrap');
            if (pWrap) pWrap.style.display = 'none';
            const confirmed = await confirmDialog(
              'Order Total Badal Gaya',
              `Final server bill ${formatINR(freshQuote.totalPaise)} hai (pehle ${formatINR(displayedTotal)} dikh raha tha). Kya aap is total par order place karna chahte hain?`,
              `Confirm ${formatINR(freshQuote.totalPaise)}`
            );
            if (!confirmed) return { keepKey: true, aborted: true };
            if (pWrap) pWrap.style.display = 'block';
          }
          expectedTotalPaise = freshQuote.totalPaise;
        }

        const submitPayload = (expTotal) => ({
          idempotencyKey,
          restaurantId: cart[0].restaurantId,
          items: cart.map((c) => ({ itemId: c.itemId, quantity: c.quantity, variantName: c.variantName, addOnNames: c.addOnNames })),
          deliveryAddress,
          customerInstructions: checkoutFormStore.getAll().instructions.trim(),
          couponCode: appliedCoupon?.code || null,
          useWallet,
          paymentMethod: selectedPayMethod,
          ...(expTotal !== null ? { expectedTotalPaise: expTotal } : {})
        });

        let res;
        try {
          res = SwadzyAPI.isLive
            ? await workerApi('/api/orders/create', submitPayload(expectedTotalPaise))
            : await SwadzyAPI.createOrder({ ...submitPayload(null), customerUid: currentUser.uid, customerName: currentUser.displayName });
        } catch (orderErr) {
          if (SwadzyAPI.isLive && orderErr?.status === 409 && orderErr?.data?.code === 'QUOTE_CHANGED' && orderErr?.data?.quote) {
            checkoutQuote = orderErr.data.quote;
            updateCheckoutBillSummaryDom();
            const okNew = await confirmDialog(
              'Order Total Badal Gaya',
              `Charges update ho gaye hain. Naya total ${formatINR(orderErr.data.currentTotalPaise)} hai. Kya aap confirm karna chahte hain?`,
              `Confirm ${formatINR(orderErr.data.currentTotalPaise)}`
            );
            if (!okNew) return { keepKey: true, aborted: true };
            res = await workerApi('/api/orders/create', submitPayload(orderErr.data.currentTotalPaise));
          } else {
            throw orderErr;
          }
        }

        if (SwadzyAPI.isLive && res.paymentMethod === 'RAZORPAY' && Number(res.totalPaise || 0) > 0) {
          await launchRazorpayCheckout(res.orderId, currentUser);
        }

        cart = [];
        appliedCoupon = null;
        useWallet = false;
        checkoutQuote = null;
        checkoutQuoteKey = '';
        checkoutFormStore.clearTransient();
        persistCart();
        persistActiveGpsDraft();
        showToast(`Order #${res.orderId} confirmed! Total: ${formatINR(res.totalPaise)}`, 'success');
        activeTab = 'orders';
        syncNav();
        return { aborted: false };
      });
    } catch (err) {
      showToast(err.message || 'Failed to place order', 'error');
    } finally {
      if (placeOrderSlowTimer) { clearTimeout(placeOrderSlowTimer); placeOrderSlowTimer = null; }
      render(true);
    }
  });
}

async function renderOrders(root) {
  const seq = ++ordersRenderSeq;
  if (SwadzyAPI.isLive && (!currentUser || currentUser.isGuest || !currentUser.uid)) {
    root.innerHTML = `<div class="empty-state" style="border-radius:20px;margin-top:16px"><h3>Sign In to View Your Orders</h3><p>Sign in to track live deliveries and order history.</p><button class="btn btn-primary" id="btn-ord-signin">Sign In / Create Account</button></div>`;
    root.querySelector('#btn-ord-signin').addEventListener('click', () => openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(true); }));
    return;
  }
  const isStaffSessionOnCustomerPage = Boolean(SwadzyAPI.isLive && currentUser?.role && !['customer', 'superadmin', 'guest'].includes(currentUser.role));
  const staffNoticeHtml = isStaffSessionOnCustomerPage
    ? `<div class="card" style="background:var(--warning-bg);border-color:var(--warning);margin-bottom:14px">
         <strong>Staff Account Active (${escapeHtml(currentUser.role)}):</strong> Aap isi browser me ${escapeHtml(currentUser.role)} portal par signed in hain. Customer ke live order updates dekhne ke liye Customer account se Sign In karein (ya alag browser/incognito use karein).
       </div>`
    : '';
  const syncErrHtml = appState.ordersError
    ? `<div class="card" style="background:var(--danger-bg);color:var(--danger);margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
         <span><strong>Live Sync Warning:</strong> ${escapeHtml(appState.ordersError)}</span>
         <button type="button" class="btn btn-sm btn-outline" id="btn-retry-ord-sync">Refresh Now</button>
       </div>`
    : '';

  const allOrders = (appState.orders || []).filter((o) => o.customerUid === currentUser.uid || currentUser.role === 'superadmin' || !SwadzyAPI.isLive);
  syncOrdersPollingLoop();
  if (!allOrders.length) {
    root.innerHTML = `${staffNoticeHtml}${syncErrHtml}<div class="empty-state" style="border-radius:20px;margin-top:16px"><h3>No orders yet</h3><p>Place your first Swadzy order to track it live here.</p><div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap"><button class="btn btn-primary" id="btn-go-h">Explore Food</button>${SwadzyAPI.isLive ? '<button class="btn btn-outline" id="btn-refresh-empty-ord">Refresh Orders</button>' : ''}</div></div>`;
    root.querySelector('#btn-go-h').addEventListener('click', () => { activeTab = 'home'; syncNav(); render(true); });
    root.querySelector('#btn-refresh-empty-ord')?.addEventListener('click', () => syncOrdersLiveFromServer(false));
    root.querySelector('#btn-retry-ord-sync')?.addEventListener('click', () => syncOrdersLiveFromServer(false));
    return;
  }

  const activeList = allOrders.filter((o) => !['DELIVERED', 'CANCELLED', 'REJECTED', 'PAYMENT_FAILED'].includes(o.orderStatus));
  const pastList = allOrders.filter((o) => ['DELIVERED', 'CANCELLED', 'REJECTED', 'PAYMENT_FAILED'].includes(o.orderStatus));
  if (ordersViewMode === 'active' && !activeList.length && pastList.length) ordersViewMode = 'past';
  const orders = ordersViewMode === 'active' ? activeList : pastList;

  const restMap = new Map((appState.restaurants || []).map((r) => [r.restaurantId, r]));
  const mapRenderTasks = [];

  const cards = await Promise.all(orders.map(async (o) => {
    const loc = appState.riderLocations?.[o.orderId];
    const isActiveOrder = !['DELIVERED', 'CANCELLED', 'REJECTED', 'PAYMENT_FAILED'].includes(o.orderStatus);
    const isRiderActive = ['RIDER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY'].includes(o.orderStatus);
    const restObj = restMap.get(o.restaurantId);
    const rCoords = {
      name: o.restaurantName || restObj?.name || 'Restaurant',
      lat: o.restaurantLat ?? restObj?.lat ?? null,
      lng: o.restaurantLng ?? restObj?.lng ?? null
    };
    const cCoords = {
      label: o.deliveryAddressSnapshot?.line1 || 'Your Location',
      lat: o.deliveryAddressSnapshot?.lat ?? null,
      lng: o.deliveryAddressSnapshot?.lng ?? null
    };
    const liveTrack = await resolveLiveRiderTracking({ order: o, riderLocation: loc });
    const riderCoords = liveTrack.riderPin;

    let trackSubText = 'Waiting for restaurant update.';
    let etaBoxHtml = '';
    if (o.orderStatus === 'PLACED') {
      trackSubText = 'Order sent to restaurant. Waiting for confirmation.';
    } else if (o.orderStatus === 'ACCEPTED' || o.orderStatus === 'PREPARING') {
      trackSubText = 'Delivery partner will be assigned once food is ready.';
      if (o.preparationEstimateMins) {
        etaBoxHtml = `<div class="sw-eta-box"><strong>${escapeHtml(o.preparationEstimateMins)}</strong><span>mins prep</span></div>`;
      }
    } else if (o.orderStatus === 'READY_FOR_PICKUP') {
      trackSubText = 'Food is ready! Assigning a nearby Swadzy delivery partner.';
    } else if (o.orderStatus === 'RIDER_ASSIGNED') {
      trackSubText = `${o.assignedRiderName || 'Delivery partner'} is heading to ${o.restaurantName} for pickup.`;
    } else if (liveTrack.isPickedUp) {
      if (liveTrack.isLive && liveTrack.eta) {
        trackSubText = `${liveTrack.eta.label} • Updated ${formatTimeAgo(loc.timestampMs)}`;
        if (liveTrack.eta.etaMins) {
          etaBoxHtml = `<div class="sw-eta-box"><strong>${escapeHtml(liveTrack.eta.etaMins)}</strong><span>mins ETA</span></div>`;
        }
      } else {
        trackSubText = liveTrack.message || 'Out for delivery — waiting for live rider GPS signal.';
      }
    }

    let trackHeroHtml = '';
    if (isActiveOrder) {
      const mapId = `cust-map-${o.orderId}`;
      mapRenderTasks.push({ mapId, restaurant: rCoords, rider: riderCoords, customer: cCoords });
      trackHeroHtml = `
        <div class="sw-track-hero">
          <div class="tracking-map-box" id="${escapeHtml(mapId)}" aria-label="Live order tracking map" style="margin:0;border:none;border-radius:0"><div class="map-fallback-note">Loading live map...</div></div>
          <div class="sw-track-status-sheet">
            <div style="min-width:0">
              <div style="font-size:0.74rem;font-weight:800;color:#1F8A4C;text-transform:uppercase">${escapeHtml(STATUS_LABELS[o.orderStatus] || o.orderStatus)}</div>
              <div style="font-size:0.96rem;font-weight:800;color:#18181B;margin-top:2px">${escapeHtml(o.restaurantName)}</div>
              <div style="font-size:0.8rem;color:#4B5563;margin-top:2px">${escapeHtml(trackSubText)}</div>
            </div>
            ${etaBoxHtml}
          </div>
        </div>`;
    }

    const riderTelHref = isRiderActive ? sanitizeTelHref(o.assignedRiderPhone) : '';
    const restTelHref = isActiveOrder ? sanitizeTelHref(o.restaurantPhone || restObj?.phone) : '';
    const stepIdx = ORDER_STEPS.findIndex((s) => s.key === o.orderStatus);

    return `
      <div class="sw-cart-surface">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
          <div><strong>#${escapeHtml(o.orderId)}</strong> • ${escapeHtml(o.restaurantName)} <span style="font-size:0.76rem;color:#6B7280">(${formatTimeAgo(o.createdAt)})</span></div>
          <span class="badge ${statusBadgeClass(o.orderStatus)}">${escapeHtml(STATUS_LABELS[o.orderStatus] || o.orderStatus)}</span>
        </div>

        ${trackHeroHtml}

        <div style="font-size:0.86rem;color:#374151;margin:8px 0">
          ${(o.itemSnapshots || []).map((i) => `${i.quantity}x ${escapeHtml(i.title)}${i.variantName ? ` (${escapeHtml(i.variantName)})` : ''}`).join(', ')} • <strong>${formatINR(o.totalPaise)}</strong> (${escapeHtml(o.paymentMethod)} / ${escapeHtml(o.paymentStatus)})
        </div>

        ${(() => {
          const refRec = (appState.refunds || []).find((rf) => rf.orderId === o.orderId);
          const refAmt = Number(refRec?.amountPaise ?? o.refundAmountPaise ?? 0);
          const refStat = refRec?.status || o.refundStatus || (o.paymentStatus === 'REFUNDED' ? 'PROCESSED' : '');
          const refMode = refRec?.mode || o.refundMode || 'WALLET';
          const refId = refRec?.refundId || o.refundId || '';
          if (!refStat && o.paymentStatus !== 'REFUNDED') return '';
          return `<div class="refund-status-card">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap">
              <strong>Refund Status: ${escapeHtml(refStat)}</strong>
              <span class="badge badge-success">${formatINR(refAmt)} via ${escapeHtml(refMode)}</span>
            </div>
            <div style="font-size:0.76rem;color:var(--text-secondary);margin-top:3px">
              ${refId ? `Ref #${escapeHtml(refId)}` : ''}${refRec?.reason ? ` • ${escapeHtml(refRec.reason)}` : ''}
            </div>
          </div>`;
        })()}

        ${o.delayNote ? `<div class="badge badge-warning" style="margin:4px 0">Kitchen Update: ${escapeHtml(o.delayNote)}</div>` : ''}
        ${isRiderActive ? `<div class="badge badge-warning" style="margin:6px 0;padding:7px 12px">Customer Delivery OTP: <strong>${escapeHtml(o.deliveryOtp)}</strong> (Share only at doorstep)</div>` : ''}

        ${(riderTelHref || restTelHref) ? `
          <div class="call-action-row">
            ${riderTelHref ? `<a class="btn btn-sm btn-success" href="${escapeHtml(riderTelHref)}">&#128222; Call Rider${o.assignedRiderName ? ` (${escapeHtml(o.assignedRiderName)})` : ''}</a>` : ''}
            ${restTelHref ? `<a class="btn btn-sm btn-outline" href="${escapeHtml(restTelHref)}">&#128222; Call Restaurant</a>` : ''}
          </div>` : ''}

        ${isActiveOrder ? `
          <div class="timeline">
            ${ORDER_STEPS.map((st, i) => `<div class="timeline-step ${i < stepIdx ? 'done' : i === stepIdx ? 'current' : ''}">${i <= stepIdx ? '&#10003;' : '&#9675;'} ${st.label}</div>`).join('')}
          </div>` : ''}

        <details style="margin:8px 0">
          <summary style="cursor:pointer;font-size:0.82rem;font-weight:700;color:#4B5563">View Bill Breakup (${formatINR(o.totalPaise || 0)})</summary>
          ${(() => {
            const distSur = Math.max(0, Number(o.distanceSurchargePaise || 0));
            const delFee = Math.max(0, Number(o.deliveryFeePaise || 0));
            const baseDel = o.baseDeliveryFeePaise !== undefined && o.baseDeliveryFeePaise !== null
              ? Math.max(0, Number(o.baseDeliveryFeePaise))
              : Math.max(0, delFee - distSur);
            const peakFee = Math.max(0, Number(o.peakHourChargePaise || 0));
            const platFee = Math.max(0, Number(o.platformFeePaise || 0));
            const taxAmt = Math.max(0, Number(o.taxPaise || 0));
            const discAmt = Math.max(0, Number(o.discountPaise || 0));
            const wUsed = Math.max(0, Number(o.walletUsedPaise || 0));
            const distLabel = o.distanceKm !== null && o.distanceKm !== undefined ? ` (${o.distanceKm} km)` : '';
            return `
              <div class="order-bill-breakup">
                <div><span>Item Subtotal</span><span>${formatINR(o.subtotalPaise || 0)}</span></div>
                ${discAmt > 0 ? `<div style="color:var(--success)"><span>Coupon${o.couponCode ? ` (${escapeHtml(o.couponCode)})` : ''}</span><span>-${formatINR(discAmt)}</span></div>` : ''}
                <div><span>Base Delivery${distLabel}</span><span>${formatINR(baseDel)}</span></div>
                ${distSur > 0 ? `<div><span>Distance Charge${distLabel}</span><span>+${formatINR(distSur)}</span></div>` : ''}
                ${peakFee > 0 ? `<div><span>Peak-Hour Charge</span><span>+${formatINR(peakFee)}</span></div>` : ''}
                <div><span>Platform Fee</span><span>${formatINR(platFee)}</span></div>
                <div><span>GST &amp; Taxes</span><span>${formatINR(taxAmt)}</span></div>
                ${wUsed > 0 ? `<div style="color:var(--success)"><span>Swadzy Wallet</span><span>-${formatINR(wUsed)}</span></div>` : ''}
                <div class="order-bill-total"><span>Total (${escapeHtml(o.paymentMethod || 'COD')})</span><span>${formatINR(o.totalPaise || 0)}</span></div>
              </div>`;
          })()}
        </details>

        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
          ${['PLACED','ACCEPTED','PAYMENT_PENDING'].includes(o.orderStatus) ? `<button class="btn btn-sm btn-danger" data-cancel="${escapeHtml(o.orderId)}">Cancel Order</button>` : ''}
          ${o.orderStatus === 'DELIVERED' ? `<button class="btn btn-sm btn-secondary" data-review="${escapeHtml(o.orderId)}">&#9733; Rate Order</button>` : ''}
          <button class="btn btn-sm btn-outline" data-reorder="${escapeHtml(o.orderId)}">&#8635; Reorder</button>
        </div>
      </div>`;
  }));

  if (seq !== ordersRenderSeq || activeTab !== 'orders') return;
  root.innerHTML = `
    ${staffNoticeHtml}
    ${syncErrHtml}
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px">
      <h2 style="margin:0;font-size:1.2rem">Your Orders &amp; Live Tracking</h2>
      <div style="display:flex;align-items:center;gap:8px">
        <span class="badge ${appState?.ordersListenerDead ? 'badge-warning' : 'badge-success'}">&#9679; ${appState?.ordersListenerDead ? 'Auto-Sync' : 'Live'}</span>
        ${SwadzyAPI.isLive ? '<button type="button" class="btn btn-sm btn-outline" id="btn-refresh-orders">&#8635; Refresh</button>' : ''}
      </div>
    </div>

    <div class="sw-segmented" role="tablist">
      <button type="button" class="sw-seg-btn ${ordersViewMode === 'active' ? 'active' : ''}" data-omode="active">Active (${activeList.length})</button>
      <button type="button" class="sw-seg-btn ${ordersViewMode === 'past' ? 'active' : ''}" data-omode="past">Past Orders (${pastList.length})</button>
    </div>

    ${cards.length ? cards.join('') : `<div class="empty-state" style="border-radius:18px">No ${ordersViewMode === 'active' ? 'active' : 'past'} orders right now.</div>`}`;

  root.querySelectorAll('[data-omode]').forEach((b) => b.addEventListener('click', () => {
    ordersViewMode = b.dataset.omode;
    render(true);
  }));
  root.querySelector('#btn-refresh-orders')?.addEventListener('click', async (e) => {
    const b = e.currentTarget; b.disabled = true; b.textContent = 'Refreshing...';
    await syncOrdersLiveFromServer(false);
    b.disabled = false; b.textContent = '↻ Refresh';
  });
  root.querySelector('#btn-retry-ord-sync')?.addEventListener('click', () => syncOrdersLiveFromServer(false));
  cleanupStaleMaps();
  mapRenderTasks.forEach((t) => renderOrderTrackingMap(t.mapId, t));
  root.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', async () => {
    if (!(await confirmDialog('Cancel Order?', 'Are you sure you want to cancel this order?', 'Cancel Order'))) return;
    b.disabled = true;
    try {
      await SwadzyAPI.customerCancelOrder(b.dataset.cancel, 'Customer requested cancellation');
      showToast('Order cancelled', 'info');
    } catch (err) { showToast(err.message, 'error'); b.disabled = false; }
  }));
  root.querySelectorAll('[data-review]').forEach((b) => b.addEventListener('click', () => openReviewModal(b.dataset.review)));
  root.querySelectorAll('[data-reorder]').forEach((b) => b.addEventListener('click', () => {
    const o = allOrders.find((x) => x.orderId === b.dataset.reorder);
    if (o) reorderPreviousOrder(o);
  }));
}

function renderProfile(root) {
  const savedAddrs = getSavedAddresses();
  const favCount = getActiveFavorites().length;
  const myOrders = (appState.orders || []).filter((o) => o.customerUid === currentUser?.uid || currentUser?.role === 'superadmin' || !SwadzyAPI.isLive);
  const activeOrder = myOrders.find((o) => !['DELIVERED', 'CANCELLED', 'REJECTED', 'PAYMENT_FAILED'].includes(o.orderStatus)) || null;
  const walletBal = Number(appState.customerProfile?.walletBalancePaise || 0);
  const ledger = appState.walletLedger || [];
  const prof = appState.customerProfile || {};
  const verified = isCustomerVerifiedUser(currentUser);
  const rawProv = prof.authProvider || currentUser?.authProvider || 'password';
  const providerLabel = rawProv === 'google'
    ? 'Google Account'
    : (rawProv === 'google+password' ? 'Google + Email' : (rawProv === 'phone' ? 'Mobile OTP' : 'Email & Password'));
  const statusLabel = prof.accountStatus || (verified ? 'ACTIVE' : 'PENDING_VERIFICATION');
  const profPhone = prof.phoneNumber || prof.phone || currentUser?.phoneNumber || '';

  const accountHtml = (!currentUser || currentUser.isGuest) ? `
        <h3 style="margin-top:0">Sign In to Swadzy</h3>
        <p style="color:#6B7280;font-size:0.9rem">Sign in with Google, Email &amp; Password, or Mobile OTP to save addresses, earn wallet refunds, and track live orders.</p>
        <button class="btn btn-primary btn-block" id="btn-switch-acc">Sign In / Create Account</button>
  ` : `
        ${renderVerificationBannerHtml()}
        <div style="display:flex;align-items:center;gap:12px;margin-bottom:12px">
          <span class="sw-avatar-dot" style="width:46px;height:46px;font-size:1.15rem">${escapeHtml(String(prof.fullName || currentUser.displayName || 'U').slice(0, 1).toUpperCase())}</span>
          <div style="min-width:0">
            <div style="font-size:1.06rem;font-weight:800;color:#18181B">${escapeHtml(prof.fullName || currentUser.fullName || currentUser.displayName)}</div>
            <div style="font-size:0.82rem;color:#6B7280;overflow:hidden;text-overflow:ellipsis">${escapeHtml(prof.email || currentUser.email || profPhone)}</div>
          </div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">
          <span class="badge ${verified ? 'badge-success' : 'badge-warning'}">${verified ? 'Verified' : 'Unverified'}</span>
          <span class="badge badge-info">${escapeHtml(providerLabel)}</span>
          <span class="badge ${statusLabel === 'ACTIVE' ? 'badge-success' : 'badge-warning'}">${escapeHtml(statusLabel)}</span>
          <span class="badge badge-success">Wallet: ${formatINR(walletBal)}</span>
        </div>
        <form id="prof-phone-form" style="display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap">
          <input class="input" name="phoneNumber" type="tel" maxlength="16" placeholder="+91 9876543210" value="${escapeHtml(profPhone)}" style="flex:1;min-width:160px;min-height:40px" />
          <button type="submit" class="btn btn-sm btn-secondary">Save Phone</button>
        </form>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-secondary btn-sm" id="btn-switch-acc">Switch Account</button>
          <button class="btn btn-outline btn-sm" id="btn-signout-acc">Sign Out</button>
        </div>
        ${ledger.length ? `<div style="margin-top:12px;font-size:0.82rem"><strong>Recent Wallet Ledger:</strong>
          ${ledger.slice(0, 5).map((l) => `<div style="display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px solid #F1F2F6"><span>${escapeHtml(l.reason)}</span><strong style="color:${l.amountPaise >= 0 ? 'var(--success)' : 'var(--danger)'}">${l.amountPaise >= 0 ? '+' : ''}${formatINR(l.amountPaise)}</strong></div>`).join('')}
        </div>` : ''}
  `;

  root.innerHTML = `
    <div class="sw-subpage-bar">
      <div style="display:flex;align-items:center;gap:10px">
        <button type="button" class="sw-back-circle" id="btn-prof-back-home" aria-label="Back to Home">&larr;</button>
        <strong style="font-size:1rem;letter-spacing:0.03em">MY ACCOUNT</strong>
      </div>
      <button type="button" class="btn btn-sm btn-secondary" id="btn-prof-jump-help" style="min-height:32px;padding:4px 12px;border-radius:999px">Help</button>
    </div>

    <div class="sw-cart-surface">${accountHtml}</div>

    ${activeOrder ? `
      <div class="sw-cart-surface" style="border-left:4px solid var(--brand-orange)">
        <div style="font-size:0.74rem;font-weight:800;letter-spacing:0.06em;color:#6B7280;text-transform:uppercase;margin-bottom:6px">Active Order</div>
        <div style="font-size:1rem;font-weight:800;color:#18181B">${escapeHtml(activeOrder.restaurantName)}</div>
        <div style="font-size:0.82rem;color:#6B7280;margin:2px 0 10px">${(activeOrder.itemSnapshots || []).map((i) => `${i.quantity}x ${escapeHtml(i.title)}`).join(', ')} • ${formatINR(activeOrder.totalPaise)}</div>
        <div style="display:flex;gap:8px">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-acc-active-help" style="flex:1">Help</button>
          <button type="button" class="btn btn-primary btn-sm" id="btn-acc-track-order" style="flex:1">Track Order</button>
        </div>
      </div>` : ''}

    <div class="sw-account-menu">
      <button type="button" class="sw-account-row" id="btn-acc-favs">
        <span class="sw-account-row-left"><span>&#9829;</span><span>Favourites (${favCount})</span></span>
        <span>&rsaquo;</span>
      </button>
      <button type="button" class="sw-account-row" id="btn-acc-orders">
        <span class="sw-account-row-left"><span>&#128230;</span><span>My Orders (${myOrders.length})</span></span>
        <span>&rsaquo;</span>
      </button>
      <button type="button" class="sw-account-row" id="btn-acc-addrs">
        <span class="sw-account-row-left"><span>&#128205;</span><span>Saved Delivery Addresses (${savedAddrs.length})</span></span>
        <span>&rsaquo;</span>
      </button>
    </div>

    <div class="grid-2" style="margin-bottom:16px">
      <div class="sw-cart-surface" id="prof-addresses-section">
        <h3 style="margin-top:0;font-size:1rem">Saved Delivery Addresses (${savedAddrs.length})</h3>
        ${savedAddrs.map((a) => `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid #F1F2F6;gap:8px">
            <div style="font-size:0.86rem"><strong>${escapeHtml(a.label)}</strong>: ${escapeHtml(a.line1)}${a.landmark ? ` (${escapeHtml(a.landmark)})` : ''}</div>
            <button type="button" class="btn btn-sm btn-outline" data-del-addr="${escapeHtml(a.id)}">&times;</button>
          </div>`).join('')}
        <form id="add-addr-form" style="margin-top:12px">
          <div class="grid-2">
            <input class="input" name="label" required placeholder="Label (Home, Office)" />
            <input class="input" name="landmark" placeholder="Landmark" />
          </div>
          <div class="form-group" style="margin-top:8px"><input class="input" name="line1" required minlength="3" placeholder="House no, Street, Area" /></div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <button type="button" class="btn btn-outline btn-sm" id="btn-prof-cap-gps">Capture GPS (Optional)</button>
            <span id="prof-gps-status" style="font-size:0.78rem;color:var(--text-secondary)">No GPS attached</span>
            <button type="submit" class="btn btn-secondary btn-sm">+ Save Address</button>
          </div>
        </form>
      </div>

      <form class="sw-cart-surface" id="support-form">
        <h3 style="margin-top:0;font-size:1rem">Need Help? Raise a Support Ticket</h3>
        <div class="form-group"><label>Subject</label><input class="input" name="subject" required minlength="2" maxlength="150" placeholder="e.g. Missing item or refund query" /></div>
        <div class="form-group"><label>Message</label><textarea class="textarea" name="message" rows="3" required minlength="3" maxlength="1500" placeholder="Describe your issue..."></textarea></div>
        <button type="submit" class="btn btn-primary btn-block">Submit Ticket</button>
      </form>
    </div>
  `;

  bindVerificationBannerEvents(root);
  root.querySelector('#btn-prof-back-home')?.addEventListener('click', () => { activeTab = 'home'; syncNav(); render(true); });
  root.querySelector('#btn-prof-jump-help')?.addEventListener('click', () => document.getElementById('support-form')?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  root.querySelector('#btn-acc-active-help')?.addEventListener('click', () => document.getElementById('support-form')?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  root.querySelector('#btn-acc-track-order')?.addEventListener('click', () => { ordersViewMode = 'active'; activeTab = 'orders'; syncNav(); render(true); });
  root.querySelector('#btn-acc-favs')?.addEventListener('click', () => { onlyFavorites = true; activeTab = 'home'; syncNav(); render(true); });
  root.querySelector('#btn-acc-orders')?.addEventListener('click', () => { activeTab = 'orders'; syncNav(); render(true); });
  root.querySelector('#btn-acc-addrs')?.addEventListener('click', () => document.getElementById('prof-addresses-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  root.querySelector('#btn-switch-acc').addEventListener('click', () => openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(true); }));
  root.querySelector('#prof-phone-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = (e.target.phoneNumber?.value || '').trim();
    if (val.replace(/\D/g, '').length < 10) return showToast('Enter a valid 10-digit mobile number.', 'error');
    try {
      await SwadzyAPI.saveCustomerProfile({ phoneNumber: val, phone: val });
      deliveryAddress.phone = val;
      checkoutFormStore.setField('phone', val);
      showToast('Phone number updated!', 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });
  root.querySelector('#btn-signout-acc')?.addEventListener('click', async () => { await unregisterFcmPushToken(); signOutUser((g) => { currentUser = g; syncStaffPortalVisibility(); renderHeaderActions(); render(true); }); });
  let profNewAddrCoords = { lat: null, lng: null };
  const profForm = root.querySelector('#add-addr-form');
  const profGpsStatus = root.querySelector('#prof-gps-status');
  // AUDIT-02 FIX: Keep freshly captured mobile GPS intact while user types their house/mohalla address.
  root.querySelector('#btn-prof-cap-gps')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; btn.textContent = 'Locating...';
    try {
      const p = await requestBrowserGps();
      const acc = evaluateGpsAccuracy(p.accuracyMeters);
      profNewAddrCoords = { lat: p.lat, lng: p.lng };
      if (acc.isLowAccuracy) {
        if (profGpsStatus) {
          profGpsStatus.style.color = 'var(--warning)';
          profGpsStatus.textContent = acc.warningMessage;
        }
        btn.textContent = 'Retry GPS';
        showToast(acc.warningMessage, 'error');
      } else {
        if (profGpsStatus) {
          profGpsStatus.style.color = 'var(--success)';
          profGpsStatus.textContent = `GPS captured (±${acc.accuracyMeters}m)`;
        }
        btn.textContent = 'Capture GPS (Optional)';
        showToast(`GPS captured (±${acc.accuracyMeters}m)`, 'success');
      }
    } catch (err) {
      btn.textContent = 'Retry GPS';
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
  profForm.addEventListener('submit', async (e) => {
    e.preventDefault(); const f = e.target;
    const subBtn = f.querySelector('button[type="submit"]');
    if (subBtn?.disabled) return;
    if (subBtn) subBtn.disabled = true;
    const newAddr = {
      id: 'addr_' + Date.now().toString(36),
      label: f.label.value.trim(),
      line1: f.line1.value.trim(),
      landmark: f.landmark.value.trim(),
      lat: parseOptionalCoord(profNewAddrCoords.lat, -90, 90),
      lng: parseOptionalCoord(profNewAddrCoords.lng, -180, 180)
    };
    const next = [...savedAddrs, newAddr].slice(0, 10);
    localAddresses = next; saveJsonLS(ADDR_STORAGE_KEY, next);
    if (!deliveryAddress.line1) {
      selectedAddressId = newAddr.id;
      deliveryAddress = { ...newAddr, locationConsent: newAddr.lat !== null && newAddr.lng !== null };
    }
    if (SwadzyAPI.isLive && currentUser && !currentUser.isGuest && currentUser.uid) {
      try { await SwadzyAPI.saveCustomerProfile({ savedAddresses: next }); } catch (err) { showToast(err.message, 'error'); }
    }
    profNewAddrCoords = { lat: null, lng: null };
    f.reset(); showToast('Address saved!', 'success'); render(true);
  });
  root.querySelectorAll('[data-del-addr]').forEach((b) => b.addEventListener('click', async () => {
    const next = savedAddrs.filter((a) => a.id !== b.dataset.delAddr);
    localAddresses = next; saveJsonLS(ADDR_STORAGE_KEY, next);
    if (SwadzyAPI.isLive && currentUser && !currentUser.isGuest && currentUser.uid) {
      try { await SwadzyAPI.saveCustomerProfile({ savedAddresses: next }); } catch (_) {}
    }
    showToast('Address removed', 'info'); render(true);
  }));
  root.querySelector('#support-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (SwadzyAPI.isLive && (!currentUser || currentUser.isGuest || !currentUser.uid)) {
      showToast('Please Sign In first to submit a support ticket.', 'info');
      openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(true); });
      return;
    }
    if (isUnverifiedEmailCustomer()) {
      showToast('Please verify your email address before submitting a support ticket.', 'error');
      openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(true); }, { mode: 'verify', email: currentUser.email });
      return;
    }
    const subBtn = e.target.querySelector('button[type="submit"]');
    if (subBtn?.disabled) return;
    if (subBtn) { subBtn.disabled = true; subBtn.textContent = 'Submitting...'; }
    try {
      await SwadzyAPI.createSupportTicket({ userUid: currentUser.uid, subject: e.target.subject.value, message: e.target.message.value });
      e.target.reset(); showToast('Support ticket submitted!', 'success');
    } catch (err) { showToast(err.message || 'Failed to submit ticket', 'error'); }
    finally { if (subBtn) { subBtn.disabled = false; subBtn.textContent = 'Submit Ticket'; } }
  });
}

function isUserTypingInRoot() {
  const active = document.activeElement;
  const root = document.getElementById('customer-root');
  return Boolean(active && root && root.contains(active) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName));
}

function render(force = false) {
  const root = document.getElementById('customer-root');
  if (!appState) {
    if (root) root.innerHTML = `<div class="grid-3" style="margin-top:20px"><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div></div>`;
    return;
  }
  if (!force && isUserTypingInRoot()) { pendingBackgroundRender = true; return; }
  pendingBackgroundRender = false;
  if (activeTab === 'home') renderHome(root);
  else if (activeTab === 'restaurant') renderRestaurantMenu(root);
  else if (activeTab === 'cart') renderCart(root);
  else if (activeTab === 'orders') renderOrders(root);
  else if (activeTab === 'profile') renderProfile(root);
  renderStickyCart();
}

document.getElementById('customer-root')?.addEventListener('focusout', () => {
  setTimeout(() => { if (pendingBackgroundRender && !isUserTypingInRoot()) render(false); }, 150);
});
document.querySelectorAll('.mobile-bottom-nav button').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeTab = btn.dataset.tab;
    syncNav();
    syncOrdersPollingLoop();
    render(true);
    if (activeTab === 'orders' && (appState?.ordersError || appState?.ordersListenerDead)) {
      SwadzyAPI.reconnectOrdersListener();
      syncOrdersLiveFromServer(true);
    }
  });
});
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && activeTab === 'orders') {
      if (appState?.ordersListenerDead) SwadzyAPI.reconnectOrdersListener();
      if (appState?.ordersError || appState?.ordersListenerDead) syncOrdersLiveFromServer(true);
    }
  });
}
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    if (activeTab === 'orders' && (appState?.ordersError || appState?.ordersListenerDead)) {
      SwadzyAPI.reconnectOrdersListener();
      syncOrdersLiveFromServer(true);
    }
  });
}

SwadzyAPI.getPaymentConfig().then((cfg) => { paymentConfig = cfg; });
render(true);
document.getElementById('btn-header-location')?.addEventListener('click', openLocationSelectorModal);
renderHeaderActions();
subscribeAuthState((u) => {
  currentUser = u;
  syncStaffPortalVisibility();
  renderHeaderActions();
  render(true);
  if (u && !u.isGuest && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    enableFcmPushNotifications({ swPath: '/sw.js', silent: true }).catch(() => {});
  }
});
let _custRQ = false;
SwadzyAPI.subscribeAll((st) => {
  appState = st;
  if (st.customerProfile?.uid && syncedProfileAddressUid !== st.customerProfile.uid && Array.isArray(st.customerProfile.savedAddresses) && st.customerProfile.savedAddresses.length) {
    syncedProfileAddressUid = st.customerProfile.uid;
    const firstSaved = sanitizeSavedAddress(st.customerProfile.savedAddresses[0]);
    if (firstSaved && !deliveryAddress.line1 && parseOptionalCoord(deliveryAddress.lat, -90, 90) === null) {
      selectedAddressId = firstSaved.id;
      deliveryAddress = { ...firstSaved, locationConsent: firstSaved.lat !== null && firstSaved.lng !== null };
      gpsAnchorLine1 = (firstSaved.lat !== null && firstSaved.lng !== null) ? (firstSaved.line1 || '').trim() : null;
    }
  }
  const newest = (st.notifications || [])[0];
  if (newest && !newest.read && newest.notifId !== lastNotifIdSeen) {
    if (lastNotifIdSeen !== null) triggerLocalBrowserNotification(newest.title, newest.body);
    lastNotifIdSeen = newest.notifId;
  }
  syncOrdersPollingLoop();
  renderHeaderActions();
  if (!_custRQ) {
    _custRQ = true;
    requestAnimationFrame(() => { _custRQ = false; render(false); });
  }
});
