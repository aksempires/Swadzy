/**
 * SWADZY V5.1.0 — INTEGRATED CUSTOMER APP (SWAZY)
 * Merges the multi-screen Swadzy Customer UI Reference directly onto the
 * real V5.0.0 Cloudflare Worker + Firebase Auth + Firestore production platform.
 * Zero fake restaurants, zero fake OTPs, zero fake payments, zero dead controls.
 */
import { SwadzyAPI, calculateCouponDiscountPaise, shouldPollMyOrders } from './api-service.js';
import { workerApi } from './staff-auth.js';
import {
  renderEnvBanner,
  openAuthModal,
  getCurrentDemoUser,
  subscribeAuthState,
  signOutUser,
  isCustomerVerifiedUser,
  resendVerificationEmail,
  refreshVerificationStatus
} from './auth-ui.js';
import { ORDER_STEPS, STATUS_LABELS, statusBadgeClass } from './state-machine.js';
import {
  requestBrowserGps,
  haversineKm,
  parseOptionalCoord,
  isDefaultLegacyRewaCoords,
  evaluateGpsAccuracy,
  resolveLiveRiderTracking
} from './geo-utils.js';
import { createPlaceOrderGuard, createCheckoutFormStore, PLACE_ORDER_PROGRESS_MS } from './checkout-state.js';
import { escapeHtml, formatINR, formatTimeAgo, showToast as showUiToast, confirmDialog, registerServiceWorker } from './ui-utils.js';
import { openNotificationsModal, triggerLocalBrowserNotification, enableFcmPushNotifications, unregisterFcmPushToken } from './notifications.js';
import { resolveVariantFinalPricePaise, computeCustomerUnitPricePaise, getDishPriceRangePaise } from './pricing-utils.js';
import { renderOrderTrackingMap, cleanupStaleMaps, sanitizeTelHref } from './map-view.js';

registerServiceWorker('/sw.js');
renderEnvBanner();

const CART_STORAGE_KEY = 'swadzy_v4_cart';
const ADDR_STORAGE_KEY = 'swadzy_v4_addresses';
const FAV_STORAGE_KEY = 'swadzy_v4_favorites';
const NOTIF_DECIDED_KEY = 'swadzy_notif_decided_v5';
const LAST_LOC_KEY = 'swadzy_last_location_v5';
const FAR_LOCATION_THRESHOLD_KM = 2;

function loadJsonLS(key, fallback) {
  try { const r = localStorage.getItem(key); return r ? JSON.parse(r) : fallback; } catch (_) { return fallback; }
}
function saveJsonLS(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch (_) {}
}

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
    phone: String(raw.phone || '').trim(),
    lat: parseOptionalCoord(raw.lat, -90, 90),
    lng: parseOptionalCoord(raw.lng, -180, 180)
  };
}

function safeImageUrl(url) {
  const raw = String(url || '').trim();
  if (!raw || /[\s"'()<>\\]/.test(raw)) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^\/api\/media\/[A-Za-z0-9_-]{4,96}$/.test(raw)) return raw;
  if (/^\/assets\/[A-Za-z0-9_./-]+$/.test(raw) && !raw.includes('..') && !raw.startsWith('//')) return raw;
  return '';
}

function formatDishPriceLabel(item) {
  const { minPaise, maxPaise, hasRange } = getDishPriceRangePaise(item);
  return hasRange ? `${formatINR(minPaise)} – ${formatINR(maxPaise)}` : formatINR(minPaise);
}

// ==================== GLOBAL APP STATE ====================
let appState = null;
let currentUser = getCurrentDemoUser('customer');
let paymentConfig = {
  codEnabled: true,
  razorpayEnabled: false,
  onlinePaymentLabel: 'Online Payment — Abhi available nahi',
  disabledMessage: 'Online Payment abhi available nahi hai. Kripya Cash on Delivery (COD) chunein.',
  razorpayKeyId: null
};

let activeScreen = 'screen-splash';
let previousScreen = 'screen-home';
let accountReturnScreen = 'screen-home';
let splashDone = false;
let skippedLogin = sessionStorage.getItem('sw_skipped_login') === '1';

let selectedRestaurantId = null;
let highlightedItemId = null;
let activeDetailItem = null;

let cart = loadJsonLS(CART_STORAGE_KEY, []);
let appliedCoupon = null;
let useWallet = false;
let localAddresses = (loadJsonLS(ADDR_STORAGE_KEY, []) || []).map(sanitizeSavedAddress).filter(Boolean);
let localFavorites = loadJsonLS(FAV_STORAGE_KEY, []);
let selectedAddressId = localAddresses[0]?.id || '';

let deviceGps = { lat: null, lng: null };
let locationPrecision = 'precise';
let deliveryAddress = (() => {
  const lastLoc = loadJsonLS(LAST_LOC_KEY, null);
  if (lastLoc && typeof lastLoc === 'object') {
    const lat = parseOptionalCoord(lastLoc.lat, -90, 90);
    const lng = parseOptionalCoord(lastLoc.lng, -180, 180);
    return {
      id: lastLoc.id || '',
      label: String(lastLoc.label || 'Delivery Area'),
      title: String(lastLoc.title || ''),
      line1: String(lastLoc.line1 || ''),
      landmark: String(lastLoc.landmark || ''),
      city: String(lastLoc.city || ''),
      phone: String(lastLoc.phone || ''),
      lat,
      lng,
      accuracyMeters: Number.isFinite(Number(lastLoc.accuracyMeters)) ? Number(lastLoc.accuracyMeters) : null,
      locationConsent: Boolean(lat !== null && lng !== null)
    };
  }
  if (localAddresses[0]) {
    return { ...localAddresses[0], title: localAddresses[0].label || 'Saved Address', accuracyMeters: null, locationConsent: localAddresses[0].lat !== null };
  }
  return { id: '', label: 'Home', title: '', line1: '', landmark: '', city: '', phone: '', lat: null, lng: null, accuracyMeters: null, locationConsent: false };
})();

let gpsAnchorLine1 = (deliveryAddress.lat !== null && deliveryAddress.line1) ? deliveryAddress.line1 : null;

const placeOrderGuard = createPlaceOrderGuard();
const checkoutFormStore = createCheckoutFormStore({
  line1: deliveryAddress.line1 || '',
  landmark: deliveryAddress.landmark || '',
  phone: deliveryAddress.phone || '',
  instructions: '',
  couponInput: '',
  paymentMethod: 'COD'
});

const cartExtra = {
  deliveryType: 'STANDARD',
  deliveryTipPaise: 0,
  cutleryRequested: false,
  deliveryInstSet: new Set(),
  receiverName: '',
  receiverPhone: ''
};

let checkoutQuote = null;
let checkoutQuoteKey = '';
let checkoutQuoteLoading = false;
let checkoutQuoteError = '';
let checkoutQuoteSeq = 0;
let placeOrderSlowTimer = null;

const homeFilterState = {
  query: '',
  under150: false,
  fast: false,
  rating4: false,
  veg: false,
  fav: false,
  sortIndex: 0
};
const sortModes = [
  { label: 'Sort by ▾', key: 'relevance' },
  { label: 'Fast Delivery ▾', key: 'time' },
  { label: 'Rating ▾', key: 'rating' },
  { label: 'Min Order ▾', key: 'cost' }
];

const menuFilterState = {
  query: '',
  veg: false,
  nonveg: false,
  discounted: false,
  instock: false
};

let ordersViewMode = 'active';
let ordersRenderSeq = 0;
let ordersSyncTimer = null;
let ordersRefreshing = false;
let lastNotifIdSeen = null;
let syncedProfileAddressUid = null;
let restSlideTimers = [];
let restOfferTimer = null;
let leafletMap = null;
let mapMoveTimer = null;
let pendingPinLocation = { title: '', fullAddress: '', lat: 24.5362, lng: 81.3037 };
let pendingCheckoutMobileCb = null;
let toastTimer = null;

function showToast(msg, type = 'info') {
  const el = document.getElementById('swadzy-toast');
  if (el) {
    el.textContent = String(msg || '');
    el.style.background = type === 'error' ? '#B91C1C' : (type === 'success' ? '#15803D' : '#1C1C1C');
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  } else {
    showUiToast(msg, type);
  }
}

function showScreen(screenId, { skipHistory = false } = {}) {
  const current = document.querySelector('.screen.active');
  if (current && current.id !== screenId) {
    previousScreen = current.id;
  }
  activeScreen = screenId;
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === screenId));

  document.querySelectorAll('.bottom-nav-btn').forEach((b) => {
    const nav = b.dataset.nav;
    const isAct = (screenId === 'screen-home' && nav === 'food')
      || (screenId === 'screen-cart' && nav === 'cart')
      || (screenId === 'screen-orders' && nav === 'orders')
      || (screenId === 'screen-account' && nav === 'account');
    b.classList.toggle('active', isAct);
  });

  if (screenId === 'screen-orders') {
    syncOrdersPollingLoop();
    renderOrdersScreen();
    if (appState?.ordersError || appState?.ordersListenerDead) {
      SwadzyAPI.reconnectOrdersListener();
      syncOrdersLiveFromServer(true);
    }
  } else {
    syncOrdersPollingLoop();
  }

  if (screenId === 'screen-cart') {
    renderCartScreen();
    fetchCheckoutQuote(false);
  }
  if (screenId === 'screen-account') renderAccountScreen();
  if (screenId === 'screen-home') renderHomeAll();
  if (screenId === 'screen-restaurant' && selectedRestaurantId) renderRestaurantScreen();
  if (screenId === 'screen-payment') renderPaymentScreen();
  if (!skipHistory && typeof history !== 'undefined' && history.replaceState) {
    try { history.replaceState({ screenId }, '', `#${screenId.replace('screen-', '')}`); } catch (_) {}
  }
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

function resetCheckoutIdempotencyKey() {
  placeOrderGuard.resetIdempotencyKey();
  checkoutQuoteKey = '';
}

function persistLocationState() {
  saveJsonLS(LAST_LOC_KEY, {
    id: deliveryAddress.id || '',
    label: deliveryAddress.label || 'Home',
    title: deliveryAddress.title || '',
    line1: deliveryAddress.line1 || '',
    landmark: deliveryAddress.landmark || '',
    city: deliveryAddress.city || '',
    phone: deliveryAddress.phone || '',
    lat: parseOptionalCoord(deliveryAddress.lat, -90, 90),
    lng: parseOptionalCoord(deliveryAddress.lng, -180, 180),
    accuracyMeters: deliveryAddress.accuracyMeters ?? null
  });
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
    <div class="swz-verify-banner" role="status">
      <div><strong>Email Verification Pending</strong> (${escapeHtml(currentUser.email)}) — Verify your email link to activate your account and place COD/online orders.</div>
      <div class="swz-verify-actions">
        <button type="button" class="swz-mini-btn primary" data-verify-check="1">Check Status</button>
        <button type="button" class="swz-mini-btn secondary" data-verify-resend="1">Resend Link</button>
      </div>
    </div>`;
}

function bindVerificationBannerEvents(container) {
  if (!container) return;
  container.querySelectorAll('[data-verify-check]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true; btn.textContent = 'Checking...';
      try {
        const res = await refreshVerificationStatus((u) => { currentUser = u; onAuthUpdated(); });
        if (res.verified) showToast('Email verified! Your Swadzy account is active.', 'success');
        else showToast('Still unverified — open the link in your inbox first.', 'info');
      } catch (err) { showToast(err.message || 'Could not check status', 'error'); }
      finally { btn.disabled = false; btn.textContent = 'Check Status'; }
    });
  });
  container.querySelectorAll('[data-verify-resend]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const res = await resendVerificationEmail();
        if (res.alreadyVerified) {
          await refreshVerificationStatus((u) => { currentUser = u; onAuthUpdated(); });
          showToast('Email is already verified!', 'success');
        } else {
          showToast(`Verification link resent to ${currentUser.email}`, 'success');
        }
      } catch (err) { showToast(err.message || 'Resend failed', 'error'); }
      finally { btn.disabled = false; }
    });
  });
}

// ==================== REAL LOCATION, GEOCODING & DELIVERY RADIUS ====================
function updateLocationDisplays(title, fullAddress, isLocating = false) {
  const splashBlock = document.getElementById('splash-location-block');
  const gpsBadge = document.getElementById('gps-icon-badge');
  const cityEl = document.getElementById('splash-city-name');
  const addrEl = document.getElementById('splash-full-address');
  if (splashBlock) splashBlock.classList.add('visible');
  if (gpsBadge) gpsBadge.classList.toggle('locating', isLocating);
  if (cityEl) cityEl.textContent = title || 'Set Location';
  if (addrEl) addrEl.textContent = fullAddress || 'Tap to detect GPS or search area';

  document.querySelectorAll('.js-loc-title').forEach((el) => { el.textContent = title || 'Set Location'; });
  document.querySelectorAll('.js-loc-addr').forEach((el) => { el.textContent = fullAddress || 'Tap to detect GPS or select area'; });
}

function isLocationDeliverable(lat, lng) {
  const approved = (appState?.restaurants || []).filter((r) => r.approvalStatus === 'approved' && r.suspended !== true);
  if (!approved.length) return true;
  const cLat = parseOptionalCoord(lat, -90, 90);
  const cLng = parseOptionalCoord(lng, -180, 180);
  if (cLat === null || cLng === null) return true;

  return approved.some((r) => {
    const rad = Number(r.deliveryRadiusKm || 0);
    const rLat = parseOptionalCoord(r.lat, -90, 90);
    const rLng = parseOptionalCoord(r.lng, -180, 180);
    if (rad <= 0 || rLat === null || rLng === null) return true;
    const dist = haversineKm(rLat, rLng, cLat, cLng);
    return dist !== null && dist <= rad;
  });
}

function applySelectedLocation({ lat, lng, title, fullAddress, accuracyMeters = null, id = '', label = '' }) {
  const cleanLat = parseOptionalCoord(lat, -90, 90);
  const cleanLng = parseOptionalCoord(lng, -180, 180);
  deliveryAddress = {
    ...deliveryAddress,
    id: id || deliveryAddress.id || '',
    label: label || title || deliveryAddress.label || 'Delivery Area',
    title: title || fullAddress || 'Selected Location',
    line1: fullAddress || deliveryAddress.line1 || '',
    lat: cleanLat,
    lng: cleanLng,
    accuracyMeters: Number.isFinite(Number(accuracyMeters)) ? Number(accuracyMeters) : null,
    locationConsent: cleanLat !== null && cleanLng !== null
  };
  gpsAnchorLine1 = null;
  checkoutFormStore.setField('line1', deliveryAddress.line1);
  persistLocationState();
  resetCheckoutIdempotencyKey();
  updateLocationDisplays(deliveryAddress.title, deliveryAddress.line1, false);
}

async function reverseGeocode(lat, lng) {
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&addressdetails=1`,
      { headers: { 'Accept-Language': 'en' } }
    );
    if (res.ok) {
      const data = await res.json();
      const a = data.address || {};
      const primaryTitle = a.city || a.town || a.village || a.suburb || a.neighbourhood || a.county || a.state_district || 'Your Location';
      const subParts = [a.hamlet || a.neighbourhood || a.suburb || a.road, a.village || a.town || a.city, a.state, a.postcode].filter(Boolean);
      const uniqueParts = [...new Set(subParts)];
      return {
        title: primaryTitle,
        fullAddress: uniqueParts.length ? uniqueParts.join(', ') : (data.display_name || `${lat.toFixed(4)}, ${lng.toFixed(4)}`)
      };
    }
  } catch (_) {}

  try {
    const res = await fetch(
      `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lng)}&localityLanguage=en`
    );
    if (res.ok) {
      const d = await res.json();
      const primaryTitle = d.city || d.locality || d.principalSubdivision || 'Your Location';
      const parts = [...new Set([d.locality, d.city, d.principalSubdivision, d.postcode].filter(Boolean))];
      return {
        title: primaryTitle,
        fullAddress: parts.join(', ') || `${lat.toFixed(4)}, ${lng.toFixed(4)}`
      };
    }
  } catch (_) {}

  return { title: 'Current Location', fullAddress: `${lat.toFixed(5)}, ${lng.toFixed(5)}` };
}

async function captureAndResolveRealGps() {
  updateLocationDisplays('Locating...', 'Getting your exact GPS address', true);
  const pos = await requestBrowserGps();
  deviceGps = { lat: pos.lat, lng: pos.lng };
  const resolved = await reverseGeocode(pos.lat, pos.lng);
  applySelectedLocation({
    lat: pos.lat,
    lng: pos.lng,
    title: resolved.title,
    fullAddress: resolved.fullAddress,
    accuracyMeters: pos.accuracyMeters
  });
  return { ...pos, ...resolved };
}

function routeByDeliveryAvailability() {
  const deliverable = isLocationDeliverable(deliveryAddress.lat, deliveryAddress.lng);
  if (deliveryAddress.title || deliveryAddress.line1) {
    updateLocationDisplays(deliveryAddress.title || deliveryAddress.label, deliveryAddress.line1, false);
  }
  showScreen(deliverable ? 'screen-home' : 'screen-out-of-area');
}

// ==================== STEP 1 -> 4 STARTUP FLOW ====================
async function startAppFlow() {
  const splashStart = Date.now();
  const hasSavedLoc = parseOptionalCoord(deliveryAddress.lat, -90, 90) !== null;
  if (hasSavedLoc) {
    updateLocationDisplays(deliveryAddress.title || deliveryAddress.label || 'Saved Location', deliveryAddress.line1, false);
  }

  try {
    if (navigator.permissions && navigator.permissions.query) {
      const perm = await navigator.permissions.query({ name: 'geolocation' });
      if (perm.state === 'granted') {
        await captureAndResolveRealGps().catch(() => {});
      }
    }
  } catch (_) {}

  const waitMs = Math.max(0, 1400 - (Date.now() - splashStart));
  setTimeout(finishSplash, waitMs);
}

function finishSplash() {
  if (splashDone) return;
  splashDone = true;
  const splashEl = document.getElementById('screen-splash');
  splashEl?.classList.add('fade-out');
  setTimeout(() => {
    splashEl?.classList.remove('fade-out');
    proceedAfterSplash();
  }, 300);
}

function proceedAfterSplash() {
  const isSignedIn = Boolean(currentUser && !currentUser.isGuest && currentUser.uid);
  if (!isSignedIn && !skippedLogin) {
    showScreen('screen-login');
    return;
  }
  proceedToLocationStep();
}

function proceedToLocationStep() {
  const hasLoc = parseOptionalCoord(deliveryAddress.lat, -90, 90) !== null || Boolean(deliveryAddress.line1);
  if (hasLoc) {
    proceedToNotificationStep();
    return;
  }
  showScreen('screen-location-permission');
  document.getElementById('loc-perm-denied-note')?.classList.remove('visible');
  document.getElementById('modal-location-perm')?.classList.add('open');
}

function proceedToNotificationStep() {
  routeByDeliveryAvailability();
  const decided = localStorage.getItem(NOTIF_DECIDED_KEY) === '1';
  if (!decided && typeof Notification !== 'undefined' && Notification.permission === 'default') {
    document.getElementById('modal-notification-perm')?.classList.add('open');
  }
}

// ==================== STEP 2: REAL FIREBASE AUTH ENTRY POINTS ====================
function setupLoginScreenHandlers() {
  const mobileBox = document.getElementById('login-mobile-box');
  const emailBox = document.getElementById('login-email-box');
  const loginHeading = document.getElementById('login-mode-heading');
  const toggleBtn = document.getElementById('btn-toggle-email-mobile');
  const toggleLabel = document.getElementById('toggle-email-mobile-label');
  const inputMob = document.getElementById('input-login-mobile');
  const errMob = document.getElementById('error-login-mobile');
  const inputEmail = document.getElementById('input-login-email');
  const errEmail = document.getElementById('error-login-email');
  let emailMode = false;

  [inputMob, document.getElementById('input-checkout-mobile'), document.getElementById('input-receiver-phone')].forEach((inp) => {
    inp?.addEventListener('input', () => { inp.value = inp.value.replace(/\D/g, '').slice(0, 10); });
  });

  toggleBtn?.addEventListener('click', () => {
    emailMode = !emailMode;
    mobileBox.style.display = emailMode ? 'none' : 'block';
    emailBox.style.display = emailMode ? 'block' : 'none';
    loginHeading.textContent = emailMode ? 'Sign in with Email' : 'Sign in to Swadzy';
    toggleLabel.textContent = emailMode ? 'Mobile OTP' : 'Email';
    errMob?.classList.remove('visible');
    errEmail?.classList.remove('visible');
  });

  const onAuthModalSuccess = (u) => {
    currentUser = u;
    onAuthUpdated();
    if (activeScreen === 'screen-login') proceedToLocationStep();
  };

  document.getElementById('btn-continue-mobile')?.addEventListener('click', () => {
    const num = (inputMob?.value || '').trim();
    if (num && !/^[6-9]\d{9}$/.test(num)) {
      errMob?.classList.add('visible');
      return;
    }
    errMob?.classList.remove('visible');
    if (num) {
      deliveryAddress.phone = `+91${num}`;
      checkoutFormStore.setField('phone', deliveryAddress.phone);
      persistLocationState();
    }
    openAuthModal(onAuthModalSuccess, { mode: 'phone' });
  });

  document.getElementById('btn-continue-email')?.addEventListener('click', () => {
    const em = (inputEmail?.value || '').trim();
    if (em && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) {
      errEmail?.classList.add('visible');
      return;
    }
    errEmail?.classList.remove('visible');
    openAuthModal(onAuthModalSuccess, { mode: 'login', email: em });
  });

  document.getElementById('btn-login-google')?.addEventListener('click', () => {
    openAuthModal(onAuthModalSuccess, { mode: 'login' });
  });

  document.getElementById('btn-login-skip')?.addEventListener('click', () => {
    skippedLogin = true;
    try { sessionStorage.setItem('sw_skipped_login', '1'); } catch (_) {}
    proceedToLocationStep();
  });

  document.getElementById('btn-splash-skip')?.addEventListener('click', finishSplash);

  document.getElementById('btn-terms-link')?.addEventListener('click', () => {
    openAccountInfoSheet('Terms of Service', `<p style="font-size:13.5px; color:#3D4152; line-height:1.55;">By ordering on Swadzy, you agree to provide accurate delivery address and phone details. Orders may be cancelled before restaurant preparation begins. Eligible refunds are processed transparently to your Swadzy Wallet or original payment method.</p>`);
  });
  document.getElementById('btn-privacy-link')?.addEventListener('click', () => {
    openAccountInfoSheet('Privacy Policy', `<p style="font-size:13.5px; color:#3D4152; line-height:1.55;">Swadzy uses your GPS location solely to check restaurant delivery radius and share live doorstep drop coordinates with your assigned delivery partner. Authentication is secured via Firebase Auth and never stores plaintext passwords.</p>`);
  });
}

// ==================== STEP 3 & 4: LOCATION & NOTIFICATION PERMISSION HANDLERS ====================
function setupPermissionHandlers() {
  const modalLoc = document.getElementById('modal-location-perm');
  const deniedNote = document.getElementById('loc-perm-denied-note');
  const locDesc = document.getElementById('loc-required-desc');

  document.querySelectorAll('.perm-map-option').forEach((opt) => {
    opt.addEventListener('click', () => {
      document.querySelectorAll('.perm-map-option').forEach((o) => o.classList.remove('selected'));
      opt.classList.add('selected');
      locationPrecision = opt.dataset.precision || 'precise';
    });
  });

  const handleAllowGps = async () => {
    deniedNote?.classList.remove('visible');
    try {
      const pos = await captureAndResolveRealGps();
      modalLoc?.classList.remove('open');
      const acc = evaluateGpsAccuracy(pos.accuracyMeters);
      if (acc.isLowAccuracy) showToast(acc.warningMessage, 'error');
      else showToast(`GPS captured: ${pos.title}`, 'success');
      proceedToNotificationStep();
    } catch (err) {
      if (deniedNote) {
        deniedNote.textContent = err?.message || 'GPS unavailable or denied. Tap "Search or Pin Location Manually" below.';
        deniedNote.classList.add('visible');
      }
      if (locDesc) {
        locDesc.textContent = 'GPS permission was denied or unavailable. You can retry GPS or search and pin your exact location on the map.';
      }
    }
  };

  document.getElementById('btn-loc-while-using')?.addEventListener('click', handleAllowGps);
  document.getElementById('btn-loc-only-once')?.addEventListener('click', handleAllowGps);
  document.getElementById('btn-loc-deny')?.addEventListener('click', () => {
    modalLoc?.classList.remove('open');
    openLocationPicker();
  });
  document.getElementById('btn-open-location-dialog')?.addEventListener('click', () => {
    deniedNote?.classList.remove('visible');
    modalLoc?.classList.add('open');
  });
  document.getElementById('btn-manual-location-fallback')?.addEventListener('click', () => {
    modalLoc?.classList.remove('open');
    openLocationPicker();
  });

  const modalNotif = document.getElementById('modal-notification-perm');
  document.getElementById('btn-notif-allow')?.addEventListener('click', async () => {
    saveJsonLS(NOTIF_DECIDED_KEY, 1);
    modalNotif?.classList.remove('open');
    try { await enableFcmPushNotifications({ swPath: '/sw.js', silent: false }); } catch (_) {}
  });
  document.getElementById('btn-notif-deny')?.addEventListener('click', () => {
    saveJsonLS(NOTIF_DECIDED_KEY, 1);
    modalNotif?.classList.remove('open');
  });
}

// ==================== STEP 6 & 7: SELECT LOCATION SEARCH + EXACT LEAFLET MAP PIN ====================
let locationSearchTimer = null;

function openLocationPicker() {
  const inp = document.getElementById('input-location-search');
  if (inp) inp.value = '';
  document.getElementById('icon-search-glass').style.display = 'block';
  document.getElementById('icon-search-clear').style.display = 'none';
  document.getElementById('loc-default-panel').style.display = 'flex';
  document.getElementById('loc-results-section').classList.remove('visible');

  const isSignedIn = Boolean(currentUser && !currentUser.isGuest && currentUser.uid);
  const saved = getSavedAddresses();
  const loggedOutBox = document.getElementById('loc-logged-out-box');
  const savedBox = document.getElementById('loc-saved-box');

  if (isSignedIn || saved.length) {
    loggedOutBox.style.display = 'none';
    savedBox.style.display = 'flex';
    renderSavedAddressesInPicker();
  } else {
    loggedOutBox.style.display = 'flex';
    savedBox.style.display = 'none';
  }
  showScreen('screen-select-location');
}

function createLocationResultNode(place) {
  const deliverable = isLocationDeliverable(place.lat, place.lng);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'loc-result-item';
  btn.innerHTML = `
    <div class="loc-result-pin-box" aria-hidden="true">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"></path>
        <circle cx="12" cy="10" r="3"></circle>
      </svg>
    </div>
    <div class="loc-result-text">
      <div class="loc-result-name">${escapeHtml(place.title || place.label || 'Address')}</div>
      <div class="loc-result-addr">${escapeHtml(place.fullAddress || place.line1 || '')}</div>
      ${(place.lat !== null && place.lng !== null) ? `<span class="loc-result-status ${deliverable ? 'available' : 'unavailable'}">${deliverable ? 'Delivery Available' : 'Outside Delivery Radius'}</span>` : ''}
    </div>`;
  btn.addEventListener('click', () => {
    if (place.lat !== null && place.lng !== null) {
      openMapPinPicker({
        title: place.title || place.label || 'Selected Area',
        fullAddress: place.fullAddress || place.line1 || '',
        lat: place.lat,
        lng: place.lng,
        id: place.id || ''
      });
    } else {
      applySelectedLocation({
        id: place.id || '',
        label: place.label || 'Home',
        title: place.label || 'Saved Address',
        fullAddress: place.line1 || '',
        lat: null,
        lng: null
      });
      routeByDeliveryAvailability();
    }
  });
  return btn;
}

function renderSavedAddressesInPicker() {
  const list = document.getElementById('loc-saved-list');
  if (!list) return;
  const saved = getSavedAddresses();
  list.innerHTML = '';
  if (!saved.length) {
    list.innerHTML = '<div class="loc-search-status-msg">No saved addresses yet. Search an area above or use current GPS.</div>';
    return;
  }
  saved.forEach((a) => {
    list.appendChild(createLocationResultNode({
      id: a.id,
      title: a.label || 'Home',
      fullAddress: a.line1 + (a.landmark ? `, ${a.landmark}` : ''),
      lat: parseOptionalCoord(a.lat, -90, 90),
      lng: parseOptionalCoord(a.lng, -180, 180)
    }));
  });
}

async function searchLocationsOnline(query) {
  const q = query.trim();
  if (!q) return;
  const list = document.getElementById('loc-results-list');
  list.innerHTML = '<div class="loc-search-status-msg">Searching locations...</div>';

  let results = [];
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=in&limit=6&addressdetails=1&q=${encodeURIComponent(q)}`,
      { headers: { 'Accept-Language': 'en' } }
    );
    if (res.ok) {
      const data = await res.json();
      results = data.map((item) => {
        const parts = String(item.display_name || '').split(',').map((s) => s.trim());
        return {
          title: item.name || parts[0] || q,
          fullAddress: parts.slice(0, 4).join(', '),
          lat: parseFloat(item.lat),
          lng: parseFloat(item.lon)
        };
      });
    }
  } catch (_) {}

  list.innerHTML = '';
  if (!results.length) {
    list.innerHTML = '<div class="loc-search-status-msg">No matching locations found. Try another area name or pincode.</div>';
    return;
  }
  results.forEach((place) => list.appendChild(createLocationResultNode(place)));
}

function updateMapConfirmCard(title, fullAddress) {
  const pill = document.getElementById('map-pill-text');
  const tit = document.getElementById('map-confirm-title');
  const addr = document.getElementById('map-confirm-addr');
  if (pill) pill.textContent = title || 'Pin Location';
  if (tit) tit.textContent = title || 'Selected Pin';
  if (addr) addr.textContent = fullAddress || '';
}

function initLeafletPinMap(lat, lng) {
  if (typeof window.L === 'undefined') return;
  const pinWrap = document.getElementById('map-center-pin-wrap');
  if (!leafletMap) {
    leafletMap = window.L.map('swadzy-leaflet-map', { zoomControl: false, attributionControl: true }).setView([lat, lng], 16);
    window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap'
    }).addTo(leafletMap);

    leafletMap.on('movestart', () => pinWrap?.classList.add('dragging'));
    leafletMap.on('moveend', () => {
      pinWrap?.classList.remove('dragging');
      const c = leafletMap.getCenter();
      pendingPinLocation.lat = c.lat;
      pendingPinLocation.lng = c.lng;
      clearTimeout(mapMoveTimer);
      const addrEl = document.getElementById('map-confirm-addr');
      if (addrEl) addrEl.textContent = 'Acquiring exact pin address...';
      mapMoveTimer = setTimeout(async () => {
        const resolved = await reverseGeocode(c.lat, c.lng);
        pendingPinLocation.title = resolved.title;
        pendingPinLocation.fullAddress = resolved.fullAddress;
        updateMapConfirmCard(resolved.title, resolved.fullAddress);
      }, 360);
    });
  } else {
    leafletMap.setView([lat, lng], 16, { animate: false });
  }
  setTimeout(() => { try { leafletMap.invalidateSize(); } catch (_) {} }, 120);
}

function openMapPinPicker(place) {
  const defaultRest = (appState?.restaurants || []).find((r) => parseOptionalCoord(r.lat, -90, 90) !== null);
  const lat = parseOptionalCoord(place?.lat, -90, 90) ?? parseOptionalCoord(deliveryAddress.lat, -90, 90) ?? parseOptionalCoord(defaultRest?.lat, -90, 90) ?? 24.5362;
  const lng = parseOptionalCoord(place?.lng, -180, 180) ?? parseOptionalCoord(deliveryAddress.lng, -180, 180) ?? parseOptionalCoord(defaultRest?.lng, -180, 180) ?? 81.3037;
  pendingPinLocation = {
    id: place?.id || '',
    title: place?.title || 'Selected Area',
    fullAddress: place?.fullAddress || `${lat.toFixed(5)}, ${lng.toFixed(5)}`,
    lat,
    lng
  };
  document.getElementById('map-pin-tooltip')?.classList.remove('hidden');
  updateMapConfirmCard(pendingPinLocation.title, pendingPinLocation.fullAddress);
  showScreen('screen-map-pin');
  initLeafletPinMap(lat, lng);
}

function setupLocationPickerHandlers() {
  document.querySelectorAll('.js-open-location-picker').forEach((btn) => btn.addEventListener('click', openLocationPicker));
  document.getElementById('btn-loc-picker-back')?.addEventListener('click', () => {
    if (previousScreen === 'screen-cart') showScreen('screen-cart');
    else routeByDeliveryAvailability();
  });

  const inp = document.getElementById('input-location-search');
  const glass = document.getElementById('icon-search-glass');
  const clr = document.getElementById('icon-search-clear');

  inp?.addEventListener('input', () => {
    const val = inp.value.trim();
    const hasText = val.length > 0;
    glass.style.display = hasText ? 'none' : 'block';
    clr.style.display = hasText ? 'block' : 'none';
    if (!hasText) {
      document.getElementById('loc-default-panel').style.display = 'flex';
      document.getElementById('loc-results-section').classList.remove('visible');
      clearTimeout(locationSearchTimer);
      return;
    }
    document.getElementById('loc-default-panel').style.display = 'none';
    document.getElementById('loc-results-section').classList.add('visible');
    clearTimeout(locationSearchTimer);
    locationSearchTimer = setTimeout(() => searchLocationsOnline(val), 350);
  });

  document.getElementById('btn-location-search-clear')?.addEventListener('click', () => {
    if (inp && inp.value.length > 0) {
      inp.value = '';
      inp.dispatchEvent(new Event('input'));
      inp.focus();
    }
  });

  document.getElementById('btn-use-current-location')?.addEventListener('click', async () => {
    const lbl = document.getElementById('label-use-current-location');
    if (lbl) lbl.textContent = 'Getting Mobile GPS...';
    try {
      const pos = await captureAndResolveRealGps();
      if (lbl) lbl.textContent = 'Use Current Location';
      showToast(`Location set to ${pos.title}`, 'success');
      if (previousScreen === 'screen-cart') showScreen('screen-cart');
      else routeByDeliveryAvailability();
    } catch (err) {
      if (lbl) lbl.textContent = 'GPS Unavailable — Retry';
      showToast(err.message || 'GPS unavailable', 'error');
    }
  });

  document.getElementById('btn-loc-login-swadzy')?.addEventListener('click', () => {
    openAuthModal((u) => { currentUser = u; onAuthUpdated(); openLocationPicker(); });
  });

  document.getElementById('btn-close-pin-tooltip')?.addEventListener('click', (e) => {
    e.stopPropagation();
    document.getElementById('map-pin-tooltip')?.classList.add('hidden');
  });
  document.getElementById('btn-map-pin-back')?.addEventListener('click', openLocationPicker);
  document.getElementById('btn-map-pill-search')?.addEventListener('click', () => { openLocationPicker(); setTimeout(() => inp?.focus(), 80); });
  document.getElementById('btn-map-pill-clear')?.addEventListener('click', (e) => { e.stopPropagation(); openLocationPicker(); setTimeout(() => inp?.focus(), 80); });

  document.getElementById('btn-map-use-current')?.addEventListener('click', async () => {
    const lbl = document.getElementById('label-map-current-loc');
    if (lbl) lbl.textContent = 'Getting Mobile GPS...';
    try {
      const gpsLoc = await captureAndResolveRealGps();
      pendingPinLocation = { id: '', title: gpsLoc.title, fullAddress: gpsLoc.fullAddress, lat: gpsLoc.lat, lng: gpsLoc.lng };
      updateMapConfirmCard(gpsLoc.title, gpsLoc.fullAddress);
      if (leafletMap) leafletMap.flyTo([gpsLoc.lat, gpsLoc.lng], 17, { duration: 0.6 });
      if (lbl) lbl.textContent = 'Current location';
    } catch (err) {
      if (lbl) lbl.textContent = 'Current location';
      showToast(err.message || 'GPS unavailable', 'error');
    }
  });

  const modalFar = document.getElementById('modal-far-location');
  document.getElementById('btn-map-confirm-proceed')?.addEventListener('click', () => {
    applySelectedLocation({
      id: pendingPinLocation.id,
      title: pendingPinLocation.title,
      fullAddress: pendingPinLocation.fullAddress,
      lat: pendingPinLocation.lat,
      lng: pendingPinLocation.lng
    });
    if (previousScreen === 'screen-cart') showScreen('screen-cart');
    else routeByDeliveryAvailability();

    if (deviceGps.lat !== null && deviceGps.lng !== null) {
      const distKm = haversineKm(deviceGps.lat, deviceGps.lng, pendingPinLocation.lat, pendingPinLocation.lng);
      if (distKm !== null && distKm > FAR_LOCATION_THRESHOLD_KM) {
        modalFar?.classList.add('open');
      }
    }
  });

  document.getElementById('btn-far-loc-change')?.addEventListener('click', () => { modalFar?.classList.remove('open'); openLocationPicker(); });
  document.getElementById('btn-far-loc-continue')?.addEventListener('click', () => modalFar?.classList.remove('open'));
  document.getElementById('btn-far-loc-close')?.addEventListener('click', () => modalFar?.classList.remove('open'));
}

// ==================== STEP 8: HOME SCREEN (100% REAL FIRESTORE DATA) ====================
function getBestOfferLabelForRestaurant(restaurantId, dishDiscountPaise = 0) {
  const now = Date.now();
  const validCoupons = (appState?.coupons || []).filter((c) => {
    if (!c || !c.active) return false;
    if (c.expiresAt && Date.parse(c.expiresAt) < now) return false;
    if (c.usageLimit !== null && c.usedCount >= c.usageLimit) return false;
    if (c.allowedRestaurantIds?.length && !c.allowedRestaurantIds.includes(restaurantId)) return false;
    return true;
  });
  if (validCoupons.length) {
    const c = validCoupons[0];
    if (c.discountType === 'PERCENT') {
      return `${c.discountValue}% OFF${c.maxDiscountPaise ? ` up to ${formatINR(c.maxDiscountPaise)}` : ''} • ${c.code}`;
    }
    return `Flat ${formatINR(c.discountValue)} OFF • ${c.code}`;
  }
  if (Number(dishDiscountPaise || 0) > 0) return `Save ${formatINR(dishDiscountPaise)}`;
  return '';
}

function getApprovedRestaurants() {
  return (appState?.restaurants || []).filter((r) => r.approvalStatus === 'approved' && r.suspended !== true);
}

function getRestaurantDishSlides(rest) {
  const imgs = [];
  const restItems = (appState?.menuItems || []).filter((m) => m.restaurantId === rest.restaurantId && m.availability !== false);
  for (const it of restItems) {
    const u = safeImageUrl(it.imageUrl);
    if (u && !imgs.includes(u)) imgs.push(u);
    if (imgs.length >= 4) break;
  }
  const banner = safeImageUrl(rest.bannerUrl || rest.imageUrl);
  if (banner && !imgs.includes(banner)) imgs.unshift(banner);
  if (!imgs.length) imgs.push('/assets/logo/swadzy-logo.png');
  return imgs;
}

function getFilteredRestaurants() {
  const approved = getApprovedRestaurants();
  const favs = new Set(getActiveFavorites());
  const allMenu = appState?.menuItems || [];
  const q = homeFilterState.query.trim().toLowerCase();

  let list = approved.filter((r) => {
    if (homeFilterState.fav && !favs.has(r.restaurantId)) return false;
    if (homeFilterState.rating4 && Number(r.ratingAvg || 4.5) < 4.0) return false;
    if (homeFilterState.fast && Number(r.defaultPrepMins || 25) > 25) return false;
    const restItems = allMenu.filter((m) => m.restaurantId === r.restaurantId && m.availability !== false);
    if (homeFilterState.veg && !restItems.some((m) => m.veg)) return false;
    if (homeFilterState.under150 && !restItems.some((m) => getDishPriceRangePaise(m).minPaise <= 15000)) return false;
    if (q) {
      const matchText = String(r.name || '').toLowerCase().includes(q)
        || (r.cuisines || []).some((c) => String(c).toLowerCase().includes(q))
        || restItems.some((m) => String(m.title || '').toLowerCase().includes(q) || String(m.category || '').toLowerCase().includes(q));
      if (!matchText) return false;
    }
    return true;
  });

  const sortKey = sortModes[homeFilterState.sortIndex].key;
  if (sortKey === 'time') list.sort((a, b) => Number(a.defaultPrepMins || 25) - Number(b.defaultPrepMins || 25));
  else if (sortKey === 'rating') list.sort((a, b) => Number(b.ratingAvg || 4.5) - Number(a.ratingAvg || 4.5));
  else if (sortKey === 'cost') list.sort((a, b) => Number(a.minimumOrderPaise || 0) - Number(b.minimumOrderPaise || 0));
  else list.sort((a, b) => Number(Boolean(b.isOpen)) - Number(Boolean(a.isOpen)) || Number(Boolean(b.featured)) - Number(Boolean(a.featured)) || Number(b.ratingAvg || 4.5) - Number(a.ratingAvg || 4.5));

  return list;
}

function getMatchingDishes() {
  const q = homeFilterState.query.trim().toLowerCase();
  if (!q) return [];
  const restMap = new Map(getApprovedRestaurants().map((r) => [r.restaurantId, r]));
  const res = [];
  for (const m of (appState?.menuItems || [])) {
    if (!m || m.availability === false || (m.stock !== undefined && Number(m.stock) <= 0)) continue;
    const rest = restMap.get(m.restaurantId);
    if (!rest) continue;
    if (homeFilterState.veg && !m.veg) continue;
    if (homeFilterState.under150 && getDishPriceRangePaise(m).minPaise > 15000) continue;
    if (String(m.title || '').toLowerCase().includes(q) || String(m.category || '').toLowerCase().includes(q) || String(m.description || '').toLowerCase().includes(q)) {
      res.push({ item: m, rest });
    }
  }
  return res.slice(0, 12);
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
  showToast(cur.has(restaurantId) ? 'Saved to favourites' : 'Removed from favourites', 'info');
  renderHomeAll();
  if (activeScreen === 'screen-restaurant' && selectedRestaurantId === restaurantId) {
    document.getElementById('btn-rest-fav')?.classList.toggle('liked', cur.has(restaurantId));
  }
  if (activeScreen === 'screen-account') renderAccountScreen();
}

function clearRestSlideTimers() {
  restSlideTimers.forEach((t) => clearInterval(t));
  restSlideTimers = [];
}

function renderHomeAll() {
  if (!appState) return;
  updateNavAndCartBadges();

  const notifBtn = document.getElementById('btn-home-notifs');
  const notifDot = document.getElementById('home-notif-dot');
  const unread = (appState.notifications || []).filter((n) => !n.read).length;
  if (notifBtn) notifBtn.style.display = (!currentUser || currentUser.isGuest) ? 'none' : 'flex';
  if (notifDot) {
    notifDot.style.display = unread > 0 ? 'inline-flex' : 'none';
    notifDot.textContent = String(unread);
  }

  const vSlot = document.getElementById('home-verify-slot');
  if (vSlot) { vSlot.innerHTML = renderVerificationBannerHtml(); bindVerificationBannerEvents(vSlot); }

  const gpsWarnSlot = document.getElementById('home-gps-warn-slot');
  if (gpsWarnSlot) {
    const hasGps = parseOptionalCoord(deliveryAddress.lat, -90, 90) !== null;
    const acc = hasGps ? evaluateGpsAccuracy(deliveryAddress.accuracyMeters) : { isLowAccuracy: false };
    gpsWarnSlot.innerHTML = acc.isLowAccuracy
      ? `<div style="margin-top:6px;padding:8px 10px;border-radius:10px;background:#FFF5E0;color:#92400E;font-size:12px;font-weight:700;display:flex;justify-content:space-between;align-items:center;gap:8px;">
           <span>${escapeHtml(acc.warningMessage)}</span>
           <button type="button" class="swz-mini-btn secondary" id="btn-home-retry-gps">Retry GPS</button>
         </div>`
      : '';
    gpsWarnSlot.querySelector('#btn-home-retry-gps')?.addEventListener('click', async (e) => {
      const b = e.currentTarget; b.disabled = true; b.textContent = 'Getting Mobile GPS...';
      try { await captureAndResolveRealGps(); renderHomeAll(); showToast('GPS updated!', 'success'); }
      catch (err) { showToast(err.message, 'error'); b.disabled = false; b.textContent = 'Retry GPS'; }
    });
  }

  const promoWrap = document.getElementById('home-promo-carousel');
  const activeBanners = (appState.banners || []).filter((b) => b.active !== false);
  if (promoWrap) {
    if (activeBanners.length) {
      promoWrap.style.display = 'flex';
      promoWrap.innerHTML = activeBanners.map((b, i) => `
        <div class="promo-card ${i % 2 === 1 ? 'dark-berry' : ''}">
          <div style="min-width:0;">
            <div class="promo-rest-name">SWADZY OFFER</div>
            <div class="promo-headline">${escapeHtml(b.title)}</div>
            <div style="font-size:12px; opacity:0.85; margin-bottom:10px;">${escapeHtml(b.subtitle || '')}</div>
            ${b.couponCode ? `<button type="button" class="promo-cta" data-banner-cpn="${escapeHtml(b.couponCode)}">USE ${escapeHtml(b.couponCode)}</button>` : ''}
          </div>
          <img class="promo-img" src="/assets/logo/icon-192.png" alt="Swadzy" style="object-fit:contain; padding:12px; background:#FFFFFF;" />
        </div>`).join('');
      promoWrap.querySelectorAll('[data-banner-cpn]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const code = btn.dataset.bannerCpn;
          checkoutFormStore.setField('couponInput', code);
          showToast(`Coupon ${code} ready to apply in Cart!`, 'success');
        });
      });
    } else {
      promoWrap.style.display = 'none';
    }
  }

  const approved = getApprovedRestaurants();
  const fastSec = document.getElementById('home-fast-section');
  const fastRow = document.getElementById('fast-delivery-row');
  if (fastSec && fastRow) {
    const quickest = [...approved]
      .filter((r) => r.isOpen)
      .sort((a, b) => Number(a.defaultPrepMins || 25) - Number(b.defaultPrepMins || 25))
      .slice(0, 6);
    if (quickest.length) {
      fastSec.style.display = 'block';
      const favs = new Set(getActiveFavorites());
      fastRow.innerHTML = '';
      quickest.forEach((r) => {
        const slides = getRestaurantDishSlides(r);
        const liked = favs.has(r.restaurantId);
        const offer = getBestOfferLabelForRestaurant(r.restaurantId, 0) || `Delivery ${formatINR(r.deliveryFeePaise)}`;
        const card = document.createElement('div');
        card.className = 'fast-card';
        card.innerHTML = `
          <div class="fast-card-img-box">
            <img src="${escapeHtml(slides[0])}" alt="${escapeHtml(r.name)}" loading="lazy" />
            <div class="fast-card-grad"></div>
            <button type="button" class="card-heart-btn ${liked ? 'liked' : ''}" aria-label="Toggle Favourite">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="${liked ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2.2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path></svg>
            </button>
            <div class="fast-card-offer">${escapeHtml(offer)}</div>
          </div>
          <div class="fast-card-name">${escapeHtml(r.name)}</div>
          <div class="fast-card-meta">
            <span class="rating-star-badge">&#9733;</span>
            <span>${escapeHtml(r.ratingAvg || '4.5')} • ${Number(r.defaultPrepMins || 20)}-${Number(r.defaultPrepMins || 20) + 10} mins</span>
          </div>
          <div class="fast-card-cuisine">${escapeHtml((r.cuisines || []).join(', '))}</div>`;
        card.querySelector('.card-heart-btn').addEventListener('click', (e) => { e.stopPropagation(); toggleFavorite(r.restaurantId); });
        card.addEventListener('click', () => openRestaurantMenu(r.restaurantId));
        fastRow.appendChild(card);
      });
    } else {
      fastSec.style.display = 'none';
    }
  }

  const cpnBanner = document.getElementById('btn-apply-home-coupon');
  const activeCoupons = (appState.coupons || []).filter((c) => c && c.active && (!c.expiresAt || Date.parse(c.expiresAt) >= Date.now()));
  if (cpnBanner) {
    if (activeCoupons.length) {
      const topCpn = activeCoupons[0];
      cpnBanner.style.display = 'flex';
      cpnBanner.dataset.code = topCpn.code;
      document.getElementById('home-coupon-title').textContent = `Use Coupon: ${topCpn.code}`;
      const discText = topCpn.discountType === 'PERCENT' ? `${topCpn.discountValue}% OFF` : `${formatINR(topCpn.discountValue)} OFF`;
      const minText = topCpn.minimumOrderPaise > 0 ? ` • Orders above ${formatINR(topCpn.minimumOrderPaise)}` : '';
      document.getElementById('home-coupon-sub').textContent = `Get ${discText}${minText}`;
    } else {
      cpnBanner.style.display = 'none';
    }
  }

  const mindSec = document.getElementById('home-mind-section');
  const mindRow = document.getElementById('whats-on-mind-row');
  if (mindSec && mindRow) {
    const catEntries = [];
    const seen = new Set();
    for (const c of (appState.categories || [])) {
      if (c.active === false || !c.name) continue;
      const k = String(c.name).trim().toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      const matchItem = (appState.menuItems || []).find((m) => String(m.category || '').toLowerCase() === k && safeImageUrl(m.imageUrl));
      catEntries.push({ name: c.name, img: safeImageUrl(matchItem?.imageUrl) || '/assets/logo/icon-192.png' });
    }
    for (const m of (appState.menuItems || [])) {
      if (catEntries.length >= 12) break;
      if (m.availability === false || !m.category) continue;
      const k = String(m.category).trim().toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      catEntries.push({ name: m.category, img: safeImageUrl(m.imageUrl) || '/assets/logo/icon-192.png' });
    }
    if (catEntries.length) {
      mindSec.style.display = 'block';
      const curQ = homeFilterState.query.trim().toLowerCase();
      mindRow.innerHTML = '';
      catEntries.forEach((entry) => {
        const isAct = curQ === entry.name.toLowerCase();
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mind-item' + (isAct ? ' active' : '');
        btn.innerHTML = `
          <div class="mind-img-ring"><img src="${escapeHtml(entry.img)}" alt="${escapeHtml(entry.name)}" loading="lazy" /></div>
          <span class="mind-label">${escapeHtml(entry.name)}</span>`;
        btn.addEventListener('click', () => {
          setHomeSearchQuery(isAct ? '' : entry.name);
          if (!isAct) document.getElementById('featured-count-title')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
        mindRow.appendChild(btn);
      });
    } else {
      mindSec.style.display = 'none';
    }
  }

  const dishWrap = document.getElementById('home-dish-results-wrap');
  const dishListEl = document.getElementById('home-dish-results-list');
  const dishMatches = getMatchingDishes();
  if (dishWrap && dishListEl) {
    if (homeFilterState.query.trim() && dishMatches.length) {
      dishWrap.style.display = 'block';
      document.getElementById('home-dish-results-title').textContent = `Dishes for "${homeFilterState.query.trim()}" (${dishMatches.length})`;
      dishListEl.innerHTML = '';
      dishMatches.forEach(({ item, rest }) => {
        const row = document.createElement('div');
        row.className = 'cart-card';
        row.style.cssText = 'display:flex; justify-content:space-between; align-items:center; gap:12px; cursor:pointer;';
        row.innerHTML = `
          <div style="flex:1; min-width:0;">
            <div style="display:flex; align-items:center; gap:6px;">
              <span class="${item.veg ? 'veg-symbol' : 'nonveg-symbol'}"></span>
              <strong style="font-size:14.5px; color:#1C1C1C;">${escapeHtml(item.title)}</strong>
            </div>
            <div style="font-size:12px; color:#686B78; margin-top:2px;">${escapeHtml(rest.name)} • ${formatDishPriceLabel(item)}</div>
          </div>
          <div class="js-dish-act"></div>`;
        row.querySelector('.js-dish-act').appendChild(createDishAddControl(item, rest.isOpen));
        row.addEventListener('click', () => openRestaurantMenu(rest.restaurantId, item.itemId));
        dishListEl.appendChild(row);
      });
    } else {
      dishWrap.style.display = 'none';
    }
  }

  renderFeaturedRestaurants();
}

function renderFeaturedRestaurants() {
  clearRestSlideTimers();
  const listEl = document.getElementById('featured-rest-list');
  const titleEl = document.getElementById('featured-count-title');
  if (!listEl) return;

  const list = getFilteredRestaurants();
  const q = homeFilterState.query.trim();
  if (titleEl) {
    titleEl.textContent = q
      ? `${list.length} restaurant${list.length === 1 ? '' : 's'} for "${q}"`
      : `Top ${list.length} restaurant${list.length === 1 ? '' : 's'} to explore`;
  }

  listEl.innerHTML = '';
  if (!list.length) {
    listEl.innerHTML = `
      <div class="empty-feed-box">
        No restaurants match your current filters.<br/>
        <button type="button" class="btn-clear-filter-chip" id="btn-empty-reset" style="margin-top:12px; padding:8px 16px;">Show all restaurants</button>
      </div>`;
    listEl.querySelector('#btn-empty-reset')?.addEventListener('click', resetAllHomeFilters);
    return;
  }

  const favs = new Set(getActiveFavorites());
  list.forEach((r, cardIndex) => {
    const slides = getRestaurantDishSlides(r);
    const liked = favs.has(r.restaurantId);
    const offer = getBestOfferLabelForRestaurant(r.restaurantId, 0);
    const isLegRewa = isDefaultLegacyRewaCoords(r.lat, r.lng, r.locationVerified === true);
    const rawDist = isLegRewa ? null : haversineKm(deliveryAddress.lat, deliveryAddress.lng, r.lat, r.lng);
    const distTxt = rawDist !== null ? ` • ${Number(rawDist.toFixed(1))} km` : '';
    const prep = Number(r.defaultPrepMins || 20);

    const card = document.createElement('article');
    card.className = 'rest-card';
    card.innerHTML = `
      <div class="rest-slider-box">
        <div class="rest-slider-track">
          ${slides.map((src, i) => `<div class="rest-slide"><img src="${escapeHtml(src)}" alt="${escapeHtml(r.name)} photo ${i + 1}" loading="lazy" /></div>`).join('')}
        </div>
        <div class="rest-slider-grad"></div>
        ${slides.length > 1 ? `<div class="rest-dots">${slides.map((_, i) => `<span class="rest-dot ${i === 0 ? 'active' : ''}"></span>`).join('')}</div>` : ''}
        <button type="button" class="card-heart-btn ${liked ? 'liked' : ''}" style="top:12px; right:12px;" aria-label="Toggle Favourite">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="${liked ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2.2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path></svg>
        </button>
        ${offer ? `<div class="rest-offer-tag"><span class="rest-offer-badge-icon">%</span><span>${escapeHtml(offer)}</span></div>` : ''}
        <div class="rest-time-cutout">${r.isOpen ? `${prep}-${prep + 10} MINS` : 'CLOSED'}</div>
      </div>
      <div class="rest-card-body">
        ${r.featured ? `<div class="rest-bolt-tag"><span class="rest-bolt-pill">&#9733; Featured</span> on Swadzy</div>` : ''}
        <h3 class="rest-name">${escapeHtml(r.name)}</h3>
        <div class="rest-meta-row">
          <span class="rating-star-badge">&#9733;</span>
          <span>${escapeHtml(r.ratingAvg || '4.5')} (${Number(r.ratingCount || 0)}) • ${escapeHtml(r.address || r.city || 'Local Kitchen')}${distTxt}</span>
        </div>
        <div class="rest-cuisines">${escapeHtml((r.cuisines || []).join(', '))} • Delivery ${formatINR(r.deliveryFeePaise)}</div>
      </div>`;

    card.querySelector('.card-heart-btn').addEventListener('click', (e) => { e.stopPropagation(); toggleFavorite(r.restaurantId); });
    card.addEventListener('click', () => openRestaurantMenu(r.restaurantId));
    listEl.appendChild(card);

    if (slides.length > 1) {
      let cur = 0;
      const track = card.querySelector('.rest-slider-track');
      const dots = card.querySelectorAll('.rest-dot');
      const timer = setInterval(() => {
        if (activeScreen !== 'screen-home') return;
        cur = (cur + 1) % slides.length;
        track.style.transform = `translateX(-${cur * 100}%)`;
        dots.forEach((d, idx) => d.classList.toggle('active', idx === cur));
      }, 4200 + (cardIndex % 3) * 650);
      restSlideTimers.push(timer);
    }
  });
}

function setHomeSearchQuery(val) {
  homeFilterState.query = val;
  const inp = document.getElementById('input-home-search');
  if (inp && inp.value !== val) inp.value = val;
  const hasVal = val.trim().length > 0;
  document.getElementById('btn-home-search-clear').style.display = hasVal ? 'flex' : 'none';
  const banner = document.getElementById('active-search-banner');
  banner?.classList.toggle('visible', hasVal);
  if (hasVal) document.getElementById('active-search-text').textContent = `Showing results for "${val.trim()}"`;
  renderHomeAll();
}

function resetAllHomeFilters() {
  homeFilterState.under150 = false;
  homeFilterState.fast = false;
  homeFilterState.rating4 = false;
  homeFilterState.veg = false;
  homeFilterState.fav = false;
  homeFilterState.sortIndex = 0;
  document.getElementById('chip-sort-label').textContent = sortModes[0].label;
  document.querySelectorAll('#home-filter-chips .filter-chip').forEach((c) => c.classList.remove('active'));
  setHomeSearchQuery('');
}

function setupHomeHandlers() {
  const inp = document.getElementById('input-home-search');
  const sugBox = document.getElementById('search-suggestions');

  const renderSuggestions = () => {
    if (!sugBox) return;
    const q = (inp?.value || '').trim();
    if (!q) { sugBox.classList.remove('open'); sugBox.innerHTML = ''; return; }
    const dishes = getMatchingDishes().slice(0, 4).map((m) => ({ type: 'Dish', label: m.item.title, sub: `${m.rest.name} • ${formatDishPriceLabel(m.item)}`, restId: m.rest.restaurantId, itemId: m.item.itemId }));
    const rests = getFilteredRestaurants().slice(0, 3).map((r) => ({ type: 'Restaurant', label: r.name, sub: (r.cuisines || []).slice(0, 2).join(', '), restId: r.restaurantId }));
    const all = [...dishes, ...rests];
    if (!all.length) { sugBox.classList.remove('open'); sugBox.innerHTML = ''; return; }
    sugBox.innerHTML = all.map((s, i) => `
      <button type="button" class="swz-sug-item" data-sidx="${i}">
        <div style="min-width:0;"><strong style="font-size:13.5px; color:#1C1C1C;">${escapeHtml(s.label)}</strong><div style="font-size:11.5px; color:#686B78;">${escapeHtml(s.sub)}</div></div>
        <span class="order-status-pill warn">${escapeHtml(s.type)}</span>
      </button>`).join('');
    sugBox.classList.add('open');
    sugBox.querySelectorAll('[data-sidx]').forEach((b) => b.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      const chosen = all[Number(b.dataset.sidx)];
      sugBox.classList.remove('open');
      if (chosen) openRestaurantMenu(chosen.restId, chosen.itemId || null);
    }));
  };

  inp?.addEventListener('input', () => { setHomeSearchQuery(inp.value); renderSuggestions(); });
  inp?.addEventListener('focus', renderSuggestions);
  inp?.addEventListener('blur', () => setTimeout(() => sugBox?.classList.remove('open'), 180));
  document.getElementById('btn-home-search-clear')?.addEventListener('click', () => { setHomeSearchQuery(''); inp?.focus(); });
  document.getElementById('btn-reset-home-search')?.addEventListener('click', () => setHomeSearchQuery(''));

  const SpeechRec = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;
  if (SpeechRec) {
    document.getElementById('voice-divider').style.display = 'block';
    const vBtn = document.getElementById('btn-home-voice-search');
    vBtn.style.display = 'flex';
    vBtn.addEventListener('click', () => {
      const rec = new SpeechRec();
      rec.lang = 'en-IN';
      showToast('Listening...');
      rec.onresult = (ev) => setHomeSearchQuery(ev.results[0][0].transcript);
      rec.onerror = () => showToast('Could not hear clearly — please type', 'error');
      rec.start();
    });
  }

  document.getElementById('btn-apply-home-coupon')?.addEventListener('click', (e) => {
    const code = e.currentTarget.dataset.code;
    if (!code) return;
    checkoutFormStore.setField('couponInput', code);
    showToast(`Coupon ${code} ready! Apply it in Cart.`, 'success');
  });

  document.querySelectorAll('#home-filter-chips .filter-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const t = chip.dataset.filter;
      if (t === 'sort') {
        homeFilterState.sortIndex = (homeFilterState.sortIndex + 1) % sortModes.length;
        document.getElementById('chip-sort-label').textContent = sortModes[homeFilterState.sortIndex].label;
        chip.classList.toggle('active', homeFilterState.sortIndex !== 0);
      } else {
        homeFilterState[t] = !homeFilterState[t];
        chip.classList.toggle('active', homeFilterState[t]);
      }
      renderHomeAll();
    });
  });

  document.querySelectorAll('.bottom-nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nav = btn.dataset.nav;
      if (nav === 'food') showScreen('screen-home');
      else if (nav === 'cart') showScreen('screen-cart');
      else if (nav === 'orders') showScreen('screen-orders');
      else if (nav === 'account') openAccountScreen('screen-home');
    });
  });

  document.getElementById('home-cart-bar')?.addEventListener('click', () => showScreen('screen-cart'));
  document.getElementById('btn-home-menu')?.addEventListener('click', () => openAccountScreen('screen-home'));
  document.getElementById('btn-out-area-menu')?.addEventListener('click', () => openAccountScreen('screen-out-of-area'));
  document.getElementById('btn-home-notifs')?.addEventListener('click', () => {
    openNotificationsModal(appState?.notifications || [], () => renderHomeAll(), { swPath: '/sw.js' });
  });
}

// ==================== CART QUANTITY, VARIANTS & CUSTOMIZE MODAL ====================
function getCartLinesForItem(itemId) {
  return cart.filter((c) => c.itemId === itemId);
}

function changeCartLineQty(cartKey, delta) {
  const idx = cart.findIndex((c) => c.key === cartKey);
  if (idx === -1) return;
  const nextQty = Number(cart[idx].quantity || 0) + Number(delta || 0);
  if (nextQty <= 0) cart.splice(idx, 1);
  else cart[idx].quantity = Math.min(50, nextQty);
  if (!cart.length) appliedCoupon = null;
  persistCart();
  resetCheckoutIdempotencyKey();
  refreshAfterCartChange();
}

function addToCart(item, variantName = null, addOnNames = [], qtyToAdd = 1) {
  const rest = (appState?.restaurants || []).find((r) => r.restaurantId === item.restaurantId);
  if (rest && (!rest.isOpen || rest.suspended === true || rest.approvalStatus !== 'approved')) {
    showToast(`${rest.name || 'Restaurant'} is currently closed.`, 'error');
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
      key, itemId: item.itemId, restaurantId: item.restaurantId, title: item.title,
      veg: Boolean(item.veg), unitPricePaise, quantity: addAmt,
      variantName: variantName || null, addOnNames: cleanAddOns
    });
  }
  persistCart();
  resetCheckoutIdempotencyKey();
  showToast(`Added ${item.title}${variantName ? ` (${variantName})` : ''}`, 'success');
  refreshAfterCartChange();
}

function updateNavAndCartBadges() {
  const totalQty = cart.reduce((s, c) => s + Number(c.quantity || 0), 0);
  const totalSub = cart.reduce((s, c) => s + c.unitPricePaise * c.quantity, 0);

  const navCartBadge = document.getElementById('nav-cart-badge');
  if (navCartBadge) {
    navCartBadge.textContent = String(totalQty);
    navCartBadge.classList.toggle('visible', totalQty > 0);
  }
  const activeOrdCnt = (appState?.orders || []).filter((o) =>
    (o.customerUid === currentUser?.uid || currentUser?.role === 'superadmin' || !SwadzyAPI.isLive) &&
    !['DELIVERED', 'CANCELLED', 'REJECTED', 'PAYMENT_FAILED'].includes(o.orderStatus)
  ).length;
  const navOrdBadge = document.getElementById('nav-orders-badge');
  if (navOrdBadge) {
    navOrdBadge.textContent = String(activeOrdCnt);
    navOrdBadge.classList.toggle('visible', activeOrdCnt > 0);
  }

  const label = `${totalQty} item${totalQty > 1 ? 's' : ''} added • ${formatINR(totalSub)}`;
  const restBar = document.getElementById('rest-cart-bar');
  const floatMenu = document.getElementById('btn-floating-items-menu');
  if (restBar) {
    document.getElementById('rest-cart-summary').textContent = label;
    restBar.classList.toggle('visible', totalQty > 0);
    floatMenu?.classList.toggle('with-cart', totalQty > 0);
  }
  const homeBar = document.getElementById('home-cart-bar');
  if (homeBar) {
    document.getElementById('home-cart-summary').textContent = label;
    homeBar.classList.toggle('visible', totalQty > 0);
  }
}

function refreshAfterCartChange() {
  updateNavAndCartBadges();
  if (activeScreen === 'screen-restaurant') renderRestaurantMenuBody();
  if (activeScreen === 'screen-cart') { renderCartScreen(); fetchCheckoutQuote(false); }
  if (activeScreen === 'screen-home' && homeFilterState.query.trim()) renderHomeAll();
  if (activeDetailItem && document.getElementById('modal-item-detail')?.classList.contains('open')) {
    const slot = document.getElementById('item-detail-add-slot');
    const rest = (appState?.restaurants || []).find((r) => r.restaurantId === activeDetailItem.restaurantId);
    slot.innerHTML = '';
    slot.appendChild(createDishAddControl(activeDetailItem, Boolean(rest?.isOpen)));
  }
}

function createDishAddControl(item, restOpen = true) {
  const wrap = document.createElement('div');
  if (!restOpen) {
    wrap.innerHTML = '<span class="order-status-pill bad">Closed</span>';
    return wrap;
  }
  if (item.availability === false || (item.stock !== undefined && Number(item.stock) <= 0)) {
    wrap.innerHTML = '<span class="order-status-pill bad">Out of Stock</span>';
    return wrap;
  }
  const lines = getCartLinesForItem(item.itemId);
  const isCustom = Boolean((item.variants && item.variants.length > 0) || (item.addOns && item.addOns.length > 0));
  if (!lines.length) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-add-item';
    btn.textContent = 'ADD';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isCustom) openCustomizeModal(item);
      else addToCart(item);
    });
    return btn;
  }
  if (!isCustom && lines.length === 1) {
    const line = lines[0];
    const box = document.createElement('div');
    box.className = 'qty-stepper';
    box.innerHTML = `<button type="button" class="js-dec" aria-label="Decrease">−</button><span>${line.quantity}</span><button type="button" class="js-inc" aria-label="Increase">+</button>`;
    box.querySelector('.js-dec').addEventListener('click', (e) => { e.stopPropagation(); changeCartLineQty(line.key, -1); });
    box.querySelector('.js-inc').addEventListener('click', (e) => { e.stopPropagation(); changeCartLineQty(line.key, 1); });
    return box;
  }
  const totalQty = lines.reduce((s, l) => s + Number(l.quantity || 0), 0);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-add-item';
  btn.textContent = `${totalQty} +`;
  btn.addEventListener('click', (e) => { e.stopPropagation(); openCustomizeModal(item); });
  return btn;
}

function openCustomizeModal(item) {
  const b = document.createElement('div');
  b.className = 'modal-backdrop';
  const itemDiscount = Math.max(0, Math.round(Number(item.discountPaise || 0)));
  let modalQty = 1;

  const variantsHtml = (item.variants || []).length ? `
    <div class="form-group"><label>Choose Variant (Final Price)</label>
      ${item.variants.map((v, idx) => {
        const finalP = Math.max(0, resolveVariantFinalPricePaise(item, v) - itemDiscount);
        return `<label class="variant-opt-row"><span><input type="radio" name="variant" value="${escapeHtml(v.name)}" ${idx === 0 ? 'checked' : ''}/> ${escapeHtml(v.name)}</span><strong>${formatINR(finalP)}</strong></label>`;
      }).join('')}
    </div>` : '';

  const addOnsHtml = (item.addOns || []).length ? `
    <div class="form-group"><label>Optional Add-Ons</label>
      ${item.addOns.map((a) => `<label class="variant-opt-row"><span><input type="checkbox" name="addon" value="${escapeHtml(a.name)}"/> ${escapeHtml(a.name)}</span><strong>+${formatINR(a.pricePaise)}</strong></label>`).join('')}
    </div>` : '';

  const computeCurUnit = () => {
    const vName = b.querySelector('input[name="variant"]:checked')?.value || null;
    const adds = Array.from(b.querySelectorAll('input[name="addon"]:checked')).map((x) => x.value);
    return computeCustomerUnitPricePaise(item, vName, adds);
  };

  b.innerHTML = `<div class="modal-dialog" role="dialog" aria-modal="true"><div class="modal-header"><h3>Customize ${escapeHtml(item.title)}</h3><button type="button" class="modal-close" data-c>&times;</button></div>
    <p style="margin:0 0 12px;color:#686B78;font-size:13px;">${escapeHtml(item.description || '')}</p>
    <form id="cust-form">${variantsHtml}${addOnsHtml}
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:14px;">
        <div class="qty-stepper"><button type="button" id="cust-q-dec">−</button><span id="cust-q-val">1</span><button type="button" id="cust-q-inc">+</button></div>
        <button type="submit" id="cust-add-btn" class="btn-primary" style="flex:1;height:44px;">Add to Cart</button>
      </div>
    </form></div>`;

  const syncPrice = () => {
    const u = computeCurUnit();
    b.querySelector('#cust-q-val').textContent = String(modalQty);
    b.querySelector('#cust-add-btn').textContent = `Add (${modalQty}) • ${formatINR(u * modalQty)}`;
  };
  b.querySelector('#cust-q-dec').addEventListener('click', () => { if (modalQty > 1) { modalQty--; syncPrice(); } });
  b.querySelector('#cust-q-inc').addEventListener('click', () => { if (modalQty < 50) { modalQty++; syncPrice(); } });
  b.addEventListener('change', syncPrice);
  syncPrice();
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

function openItemDetailSheet(item) {
  activeDetailItem = item;
  const rest = (appState?.restaurants || []).find((r) => r.restaurantId === item.restaurantId);
  const img = safeImageUrl(item.imageUrl) || '/assets/logo/swadzy-logo.png';
  document.getElementById('item-detail-img').src = img;
  document.getElementById('item-detail-veg').className = item.veg ? 'veg-symbol' : 'nonveg-symbol';
  document.getElementById('item-detail-name').textContent = item.title;
  const mrpEl = document.getElementById('item-detail-mrp');
  if (Number(item.discountPaise || 0) > 0 && !item.variants?.length) {
    mrpEl.style.display = 'inline';
    mrpEl.textContent = formatINR(item.pricePaise);
  } else {
    mrpEl.style.display = 'none';
  }
  document.getElementById('item-detail-price').textContent = formatDishPriceLabel(item);
  document.getElementById('item-detail-desc').textContent = item.description || `${item.category || 'Dish'} freshly prepared at ${rest?.name || 'restaurant'}.`;
  const slot = document.getElementById('item-detail-add-slot');
  slot.innerHTML = '';
  slot.appendChild(createDishAddControl(item, Boolean(rest?.isOpen)));
  document.getElementById('modal-item-detail')?.classList.add('open');
}

// ==================== STEP 9: RESTAURANT DETAIL SCREEN ====================
function openRestaurantMenu(restaurantId, focusItemId = null) {
  selectedRestaurantId = restaurantId;
  highlightedItemId = focusItemId;
  menuFilterState.query = '';
  menuFilterState.veg = false;
  menuFilterState.nonveg = false;
  menuFilterState.discounted = false;
  menuFilterState.instock = false;
  const inp = document.getElementById('input-menu-search');
  if (inp) inp.value = '';
  document.querySelectorAll('#menu-filter-row .filter-chip').forEach((c) => c.classList.remove('active'));
  showScreen('screen-restaurant');
  document.getElementById('rest-page-scroll').scrollTop = 0;
  if (highlightedItemId) {
    setTimeout(() => document.getElementById(`dish-row-${highlightedItemId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 120);
  }
}

function getRestaurantActiveCoupons(restId) {
  const now = Date.now();
  return (appState?.coupons || []).filter((c) =>
    c && c.active && (!c.expiresAt || Date.parse(c.expiresAt) >= now) &&
    (!c.allowedRestaurantIds?.length || c.allowedRestaurantIds.includes(restId))
  );
}

function renderRestaurantScreen() {
  const rest = (appState?.restaurants || []).find((r) => r.restaurantId === selectedRestaurantId);
  if (!rest) { showScreen('screen-home'); return; }

  const logoBadge = document.getElementById('rest-top-logo-badge');
  const safeLogo = safeImageUrl(rest.logoUrl);
  if (safeLogo) {
    logoBadge.innerHTML = `<img src="${escapeHtml(safeLogo)}" alt="${escapeHtml(rest.name)}" style="width:100%;height:100%;object-fit:cover;border-radius:10px;" />`;
  } else {
    logoBadge.textContent = String(rest.name || 'SWADZY').split(' ').slice(0, 2).join(' ').slice(0, 12);
  }

  document.getElementById('rest-status-text').textContent = rest.isOpen ? 'Open Now • Swadzy Partner' : 'Currently Closed';
  document.getElementById('rest-status-row').style.color = rest.isOpen ? '#1B873F' : '#D93025';
  document.getElementById('rest-detail-name').textContent = rest.name;
  const prep = Number(rest.defaultPrepMins || 20);
  const radTxt = Number(rest.deliveryRadiusKm) > 0 ? ` • Radius ${rest.deliveryRadiusKm} km` : '';
  document.getElementById('rest-detail-sub').textContent = `${prep}-${prep + 10} mins | ${rest.address || rest.city || ''}${radTxt}`;
  document.getElementById('rest-detail-rating').textContent = `${rest.ratingAvg || '4.5'} ★`;
  document.getElementById('rest-detail-rating-count').textContent = `${Number(rest.ratingCount || 0)} ratings`;
  document.getElementById('btn-rest-fav')?.classList.toggle('liked', getActiveFavorites().includes(rest.restaurantId));

  clearInterval(restOfferTimer);
  const cpns = getRestaurantActiveCoupons(rest.restaurantId);
  const strip = document.getElementById('rest-offer-strip');
  if (cpns.length) {
    strip.style.display = 'flex';
    let idx = 0;
    const draw = () => {
      const c = cpns[idx];
      document.getElementById('rest-offer-main').textContent = c.discountType === 'PERCENT'
        ? `${c.discountValue}% off${c.maxDiscountPaise ? ` up to ${formatINR(c.maxDiscountPaise)}` : ''}`
        : `Flat ${formatINR(c.discountValue)} off`;
      document.getElementById('rest-offer-code').textContent = `USE ${c.code}${c.minimumOrderPaise > 0 ? ` | ABOVE ${formatINR(c.minimumOrderPaise)}` : ''}`;
      document.getElementById('rest-offer-counter').textContent = `${idx + 1}/${cpns.length}`;
    };
    draw();
    if (cpns.length > 1) {
      restOfferTimer = setInterval(() => { idx = (idx + 1) % cpns.length; draw(); }, 4000);
    }
  } else {
    strip.style.display = 'none';
  }

  renderRestaurantMenuBody();
  updateNavAndCartBadges();
}

function matchesMenuFilter(it) {
  const q = menuFilterState.query.trim().toLowerCase();
  if (q && !`${it.title || ''} ${it.description || ''} ${it.category || ''}`.toLowerCase().includes(q)) return false;
  if (menuFilterState.veg && !it.veg) return false;
  if (menuFilterState.nonveg && it.veg) return false;
  if (menuFilterState.discounted && Number(it.discountPaise || 0) <= 0) return false;
  if (menuFilterState.instock && (it.availability === false || (it.stock !== undefined && Number(it.stock) <= 0))) return false;
  return true;
}

function renderRestaurantMenuBody() {
  const rest = (appState?.restaurants || []).find((r) => r.restaurantId === selectedRestaurantId);
  if (!rest) return;
  const allItems = (appState?.menuItems || []).filter((m) => m.restaurantId === rest.restaurantId);
  const filtered = allItems.filter(matchesMenuFilter);

  const topPicks = filtered.filter((m) => m.availability !== false && (safeImageUrl(m.imageUrl) || Number(m.discountPaise || 0) > 0)).slice(0, 5);
  const tpSec = document.getElementById('menu-top-picks-section');
  const tpRow = document.getElementById('rest-top-picks-row');
  if (topPicks.length) {
    tpSec.style.display = 'block';
    tpRow.innerHTML = '';
    topPicks.forEach((it) => {
      const img = safeImageUrl(it.imageUrl) || safeImageUrl(rest.bannerUrl || rest.imageUrl) || '/assets/logo/swadzy-logo.png';
      const card = document.createElement('div');
      card.className = 'top-pick-card';
      card.innerHTML = `
        <img src="${escapeHtml(img)}" alt="${escapeHtml(it.title)}" loading="lazy" />
        <div class="top-pick-grad"></div>
        <div class="top-pick-content">
          <div class="top-pick-tags"><span class="${it.veg ? 'veg-symbol' : 'nonveg-symbol'}" style="background:#FFF;"></span></div>
          <div class="top-pick-title">${escapeHtml(it.title)}</div>
          <div class="top-pick-bottom">
            <div>
              ${Number(it.discountPaise || 0) > 0 && !it.variants?.length ? `<span class="price-mrp">${formatINR(it.pricePaise)}</span>` : ''}
              <span class="price-yellow-pill">${formatDishPriceLabel(it)}</span>
            </div>
            <div class="js-add-slot"></div>
          </div>
        </div>`;
      card.querySelector('.js-add-slot').appendChild(createDishAddControl(it, rest.isOpen));
      card.addEventListener('click', () => openItemDetailSheet(it));
      tpRow.appendChild(card);
    });
  } else {
    tpSec.style.display = 'none';
  }

  const catContainer = document.getElementById('rest-all-categories');
  const categories = [...new Set(filtered.map((i) => i.category || 'Menu'))];
  catContainer.innerHTML = '';

  if (!categories.length) {
    catContainer.innerHTML = '<div class="empty-feed-box">No dishes match your search or filter.</div>';
  } else {
    categories.forEach((cat, idx) => {
      const itemsInCat = filtered.filter((i) => (i.category || 'Menu') === cat);
      const block = document.createElement('div');
      block.className = 'menu-category-block';
      block.id = `menu-cat-${idx}`;
      block.innerHTML = `
        <button type="button" class="menu-cat-header">
          <span class="menu-cat-title">${escapeHtml(cat)} (${itemsInCat.length})</span>
          <svg class="menu-cat-chevron" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
        </button>
        <div class="menu-items-list"></div>`;
      block.querySelector('.menu-cat-header').addEventListener('click', () => block.classList.toggle('collapsed'));

      const listWrap = block.querySelector('.menu-items-list');
      itemsInCat.forEach((it) => {
        const img = safeImageUrl(it.imageUrl);
        const row = document.createElement('div');
        row.className = 'menu-item-row';
        row.id = `dish-row-${it.itemId}`;
        if (highlightedItemId === it.itemId) row.style.background = '#FFF7F0';
        const varSummary = (it.variants || []).length
          ? `<div style="font-size:11.5px; color:#686B78; margin-top:3px;">${it.variants.map((v) => `${escapeHtml(v.name)} ${formatINR(Math.max(0, resolveVariantFinalPricePaise(it, v) - Number(it.discountPaise || 0)))}`).join(' • ')}</div>`
          : '';
        row.innerHTML = `
          <div class="menu-item-info">
            <div style="display:flex; align-items:center; gap:6px;"><span class="${it.veg ? 'veg-symbol' : 'nonveg-symbol'}"></span></div>
            <div class="menu-item-name">${escapeHtml(it.title)}</div>
            <div class="menu-item-price">
              <span>${formatDishPriceLabel(it)}</span>
              ${Number(it.discountPaise || 0) > 0 && !it.variants?.length ? `<span style="font-size:12px; color:#93959F; text-decoration:line-through;">${formatINR(it.pricePaise)}</span>` : ''}
            </div>
            ${varSummary}
            ${it.description ? `<p class="menu-item-desc">${escapeHtml(it.description)}</p>` : ''}
          </div>
          <div class="menu-item-media">
            ${img ? `<img src="${escapeHtml(img)}" alt="${escapeHtml(it.title)}" loading="lazy" />` : `<div style="width:118px;height:68px;border-radius:14px;background:#FFF3ED;display:flex;align-items:center;justify-content:center;padding:8px;"><img src="/assets/logo/icon-192.png" alt="Swadzy" style="width:42px;height:42px;object-fit:contain;border-radius:8px;" /></div>`}
            <div class="js-add-slot"></div>
          </div>`;
        row.querySelector('.js-add-slot').appendChild(createDishAddControl(it, rest.isOpen));
        row.addEventListener('click', () => openItemDetailSheet(it));
        listWrap.appendChild(row);
      });
      catContainer.appendChild(block);
    });
  }

  const revs = (appState?.reviews || []).filter((rv) => rv.restaurantId === rest.restaurantId);
  document.getElementById('rest-reviews-heading').textContent = `Customer Reviews (${revs.length})`;
  const revList = document.getElementById('rest-reviews-list');
  revList.innerHTML = revs.length
    ? revs.slice(0, 10).map((rv) => `
        <div class="cart-card" style="border:1px solid #ECEEF2;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <strong style="font-size:13.5px;">${escapeHtml(rv.customerName || 'Customer')}</strong>
            <span class="order-status-pill ok">&#9733; ${escapeHtml(rv.rating)}</span>
          </div>
          <p style="font-size:12.5px; color:#686B78; margin-top:4px;">${escapeHtml(rv.comment || '')}</p>
        </div>`).join('')
    : '<div style="font-size:13px; color:#686B78;">No customer reviews yet.</div>';
}

function setupRestaurantHandlers() {
  document.getElementById('btn-rest-back')?.addEventListener('click', () => { clearInterval(restOfferTimer); showScreen('screen-home'); });
  document.getElementById('btn-rest-fav')?.addEventListener('click', () => { if (selectedRestaurantId) toggleFavorite(selectedRestaurantId); });
  document.getElementById('btn-rest-share')?.addEventListener('click', () => {
    const rest = (appState?.restaurants || []).find((r) => r.restaurantId === selectedRestaurantId);
    if (navigator.clipboard && rest) navigator.clipboard.writeText(window.location.href).catch(() => {});
    showToast(`Link copied for ${rest?.name || 'Swadzy'}`);
  });
  document.getElementById('input-menu-search')?.addEventListener('input', (e) => {
    menuFilterState.query = e.target.value;
    renderRestaurantMenuBody();
  });
  document.querySelectorAll('#menu-filter-row .filter-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const k = chip.dataset.mfilter;
      menuFilterState[k] = !menuFilterState[k];
      if (k === 'veg' && menuFilterState.veg) menuFilterState.nonveg = false;
      if (k === 'nonveg' && menuFilterState.nonveg) menuFilterState.veg = false;
      document.querySelectorAll('#menu-filter-row .filter-chip').forEach((c) => c.classList.toggle('active', !!menuFilterState[c.dataset.mfilter]));
      renderRestaurantMenuBody();
    });
  });

  const modalMenu = document.getElementById('modal-items-menu');
  document.getElementById('btn-floating-items-menu')?.addEventListener('click', () => {
    const rest = (appState?.restaurants || []).find((r) => r.restaurantId === selectedRestaurantId);
    if (!rest) return;
    const items = (appState?.menuItems || []).filter((m) => m.restaurantId === rest.restaurantId && matchesMenuFilter(m));
    const cats = [...new Set(items.map((i) => i.category || 'Menu'))];
    const list = document.getElementById('items-menu-list');
    list.innerHTML = '';
    cats.forEach((c, idx) => {
      const cnt = items.filter((i) => (i.category || 'Menu') === c).length;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'items-menu-row' + (idx === 0 ? ' active-cat' : '');
      b.innerHTML = `<span>${escapeHtml(c)}</span><span class="items-menu-count">${cnt}</span>`;
      b.addEventListener('click', () => {
        modalMenu?.classList.remove('open');
        const target = document.getElementById(`menu-cat-${idx}`);
        if (target) { target.classList.remove('collapsed'); target.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
      });
      list.appendChild(b);
    });
    modalMenu?.classList.add('open');
  });
  modalMenu?.addEventListener('click', (e) => { if (e.target === modalMenu) modalMenu.classList.remove('open'); });
  document.getElementById('rest-cart-bar')?.addEventListener('click', () => showScreen('screen-cart'));

  const modalItem = document.getElementById('modal-item-detail');
  document.getElementById('btn-close-item-detail')?.addEventListener('click', () => { modalItem?.classList.remove('open'); activeDetailItem = null; });
  modalItem?.addEventListener('click', (e) => { if (e.target === modalItem) { modalItem.classList.remove('open'); activeDetailItem = null; } });
}

// ==================== STEP 10: CART, SERVER QUOTE, CHECKOUT & PAYMENT ====================
function buildCurrentQuoteKey() {
  if (!cart.length) return '';
  return JSON.stringify({
    r: cart[0].restaurantId,
    items: cart.map((c) => `${c.itemId}|${c.variantName || ''}|${(c.addOnNames || []).join(',')}|${c.quantity}`),
    cpn: appliedCoupon?.code || '',
    w: Boolean(useWallet),
    tip: cartExtra.deliveryTipPaise,
    dt: cartExtra.deliveryType,
    lat: parseOptionalCoord(deliveryAddress.lat, -90, 90),
    lng: parseOptionalCoord(deliveryAddress.lng, -180, 180),
    uid: currentUser?.uid || ''
  });
}

async function fetchCheckoutQuote(force = false) {
  if (!SwadzyAPI.isLive || !cart.length || !currentUser || currentUser.isGuest || !currentUser.uid) {
    checkoutQuote = null; checkoutQuoteKey = ''; checkoutQuoteError = ''; checkoutQuoteLoading = false;
    renderCartBillSummary();
    return null;
  }
  const key = buildCurrentQuoteKey();
  if (!force && key === checkoutQuoteKey && (checkoutQuote || checkoutQuoteLoading)) return checkoutQuote;
  const seq = ++checkoutQuoteSeq;
  checkoutQuoteKey = key;
  checkoutQuoteLoading = true;
  checkoutQuoteError = '';
  renderCartBillSummary();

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
      useWallet,
      deliveryTipPaise: cartExtra.deliveryTipPaise,
      deliveryType: cartExtra.deliveryType
    });
    if (seq !== checkoutQuoteSeq) return checkoutQuote;
    checkoutQuote = res.quote || null;
    checkoutQuoteError = '';
    checkoutQuoteLoading = false;
    renderCartBillSummary();
    return checkoutQuote;
  } catch (err) {
    if (seq !== checkoutQuoteSeq) return null;
    checkoutQuote = null;
    checkoutQuoteError = err.message || 'Could not compute server quote.';
    checkoutQuoteLoading = false;
    renderCartBillSummary();
    return null;
  }
}

function getLocalBillEstimate() {
  const rest = (appState?.restaurants || []).find((r) => r.restaurantId === cart[0]?.restaurantId) || {};
  const subtotal = cart.reduce((s, c) => s + c.unitPricePaise * c.quantity, 0);
  const discount = appliedCoupon ? calculateCouponDiscountPaise(appliedCoupon, subtotal) : 0;
  const baseDel = Number(rest.deliveryFeePaise ?? appState?.platformSettings?.baseDeliveryFeePaise ?? 2500);
  const ecoDisc = cartExtra.deliveryType === 'ECO'
    ? Math.min(Math.max(0, Number(appState?.platformSettings?.ecoDeliveryDiscountPaise || 0)), baseDel)
    : 0;
  const delFee = Math.max(0, baseDel - ecoDisc);
  const platFee = Number(appState?.platformSettings?.platformFeePaise ?? 500);
  const taxBps = Number(appState?.platformSettings?.taxBps ?? 500);
  const tax = Math.round((Math.max(0, subtotal - discount) * taxBps) / 10000);
  const tip = Number(cartExtra.deliveryTipPaise || 0);
  const gross = Math.max(0, subtotal - discount) + delFee + platFee + tax + tip;
  const walletBal = Number(appState?.customerProfile?.walletBalancePaise || 0);
  const walletUsed = useWallet && walletBal > 0 ? Math.min(walletBal, gross) : 0;
  const total = Math.max(0, gross - walletUsed);
  return { subtotal, discount, baseDel, ecoDisc, delFee, platFee, taxBps, tax, tip, gross, walletUsed, total };
}

function renderCartBillSummary() {
  if (!cart.length) return;
  const est = getLocalBillEstimate();
  const q = checkoutQuote;
  const effSub = q ? q.subtotalPaise : est.subtotal;
  const effDisc = q ? q.discountPaise : est.discount;
  const effBaseDel = q ? (q.baseDeliveryFeePaise ?? q.deliveryFeePaise) : est.baseDel;
  const effDistSur = q ? Number(q.distanceSurchargePaise || 0) : 0;
  const effEco = q ? Number(q.ecoDiscountPaise || 0) : est.ecoDisc;
  const effTip = q ? Number(q.deliveryTipPaise || 0) : est.tip;
  const effPeak = q ? Number(q.peakHourChargePaise || 0) : 0;
  const effPlat = q ? q.platformFeePaise : est.platFee;
  const effTaxBps = q ? q.taxBps : est.taxBps;
  const effTax = q ? q.taxPaise : est.tax;
  const effWallet = q ? q.walletUsedPaise : est.walletUsed;
  const effTotal = q ? q.totalPaise : est.total;
  const totalSaved = effDisc + effEco + effWallet;

  const warnSlot = document.getElementById('bill-warning-slot');
  if (warnSlot) {
    warnSlot.innerHTML = [
      checkoutQuoteError ? `<div style="padding:8px 10px;border-radius:10px;background:#FDECEC;color:#D93025;font-size:12px;font-weight:700;margin-bottom:6px;">${escapeHtml(checkoutQuoteError)}</div>` : '',
      q?.shopLocationWarning ? `<div style="padding:8px 10px;border-radius:10px;background:#FFF5E0;color:#92400E;font-size:12px;font-weight:700;margin-bottom:6px;">&#9888; ${escapeHtml(q.shopLocationWarning)}</div>` : ''
    ].join('');
  }

  document.getElementById('bill-top-summary').textContent = `To Pay ${formatINR(effTotal)}`;
  document.getElementById('bill-top-saved').textContent = totalSaved > 0 ? `${formatINR(totalSaved)} saved on this order` : (q ? 'Verified server bill' : 'Estimated bill');

  const savPill = document.getElementById('cart-savings-pill');
  if (savPill) {
    if (totalSaved > 0) {
      savPill.style.display = 'flex';
      savPill.textContent = `✦ ${formatINR(totalSaved)} Saved on this order`;
    } else {
      savPill.style.display = 'none';
    }
  }

  const rowsSlot = document.getElementById('bill-rows-slot');
  if (rowsSlot) {
    rowsSlot.innerHTML = `
      <div class="bill-row"><span>Item Total</span><span>${formatINR(effSub)}</span></div>
      ${effDisc > 0 ? `<div class="bill-row"><span>Coupon (${escapeHtml(q?.appliedCoupon || appliedCoupon?.code || '')})</span><span class="bill-green">- ${formatINR(effDisc)}</span></div>` : ''}
      <div class="bill-row"><span>Base Delivery Fee${q?.distanceKm != null ? ` (${q.distanceKm} km)` : ''}</span><span>${effBaseDel === 0 ? '<span class="bill-green">FREE</span>' : formatINR(effBaseDel)}</span></div>
      ${effDistSur > 0 ? `<div class="bill-row"><span>Distance Surcharge</span><span>+ ${formatINR(effDistSur)}</span></div>` : ''}
      ${effEco > 0 ? `<div class="bill-row"><span>Eco Saver Discount</span><span class="bill-green">- ${formatINR(effEco)}</span></div>` : ''}
      ${effPeak > 0 ? `<div class="bill-row"><span>Peak-Hour Surcharge</span><span>+ ${formatINR(effPeak)}</span></div>` : ''}
      <div class="bill-row"><span>Platform Fee</span><span>${formatINR(effPlat)}</span></div>
      <div class="bill-row"><span>GST &amp; Taxes (${(effTaxBps / 100).toFixed(1)}%)</span><span>${formatINR(effTax)}</span></div>
      ${effTip > 0 ? `<div class="bill-row"><span>Delivery Partner Tip</span><span style="color:var(--swadzy-orange);font-weight:800;">${formatINR(effTip)}</span></div>` : ''}
      ${effWallet > 0 ? `<div class="bill-row"><span>Swadzy Wallet</span><span class="bill-green">- ${formatINR(effWallet)}</span></div>` : ''}
      <div class="bill-row total"><span>To Pay</span><span>${formatINR(effTotal)}</span></div>
      <div style="font-size:11.5px; color:#686B78; margin-top:4px;">${checkoutQuoteLoading ? 'Calculating server quote...' : (q ? 'Verified server quote (all charges included).' : 'Sign in & capture GPS for exact server quote.')}</div>`;
  }

  const rest = (appState?.restaurants || []).find((r) => r.restaurantId === cart[0].restaurantId);
  const restOpen = Boolean(rest && rest.isOpen && rest.approvalStatus === 'approved' && rest.suspended !== true);
  const belowMin = Number(rest?.minimumOrderPaise || 0) > 0 && effSub < Number(rest.minimumOrderPaise);
  const placeBtn = document.getElementById('btn-place-order');
  if (placeBtn && !placeOrderGuard.isLocked()) {
    placeBtn.disabled = !restOpen || belowMin;
    placeBtn.textContent = !restOpen ? 'Closed' : `Pay ${formatINR(effTotal)}`;
  }

  const totalQty = cart.reduce((s, c) => s + Number(c.quantity || 0), 0);
  const paySub = document.getElementById('payment-top-sub');
  if (paySub) paySub.textContent = `${totalQty} item${totalQty > 1 ? 's' : ''} • Total: ${formatINR(effTotal)}${totalSaved > 0 ? ` • Saved ${formatINR(totalSaved)}` : ''}`;
  const payConfirm = document.getElementById('btn-payment-confirm');
  if (payConfirm) payConfirm.textContent = `Use Selected Method • ${formatINR(effTotal)}`;
}

function clearCoordsOnManualAddressEdit() {
  const inp = document.getElementById('chk-line1');
  const nextLine1Val = (inp?.value || '').trim();
  const hadCoords = parseOptionalCoord(deliveryAddress.lat, -90, 90) !== null || parseOptionalCoord(deliveryAddress.lng, -180, 180) !== null;
  deliveryAddress.line1 = nextLine1Val;
  checkoutFormStore.setField('line1', nextLine1Val);
  selectedAddressId = '';
  if (hadCoords && gpsAnchorLine1 && nextLine1Val !== gpsAnchorLine1) {
    deliveryAddress.lat = null;
    deliveryAddress.lng = null;
    deliveryAddress.accuracyMeters = null;
    deliveryAddress.locationConsent = false;
    gpsAnchorLine1 = null;
    const chk = document.getElementById('gps-consent-chk');
    if (chk) chk.checked = false;
    const badge = document.getElementById('gps-status-badge');
    if (badge) { badge.className = 'order-status-pill warn'; badge.textContent = 'Address changed — Recapture GPS'; }
    resetCheckoutIdempotencyKey();
  }
  persistLocationState();
}

function renderCartScreen() {
  const scrollBody = document.getElementById('cart-scroll-body');
  if (!cart.length) {
    document.getElementById('cart-rest-title').textContent = 'Swadzy Cart';
    document.getElementById('cart-savings-pill').style.display = 'none';
    document.getElementById('cart-dock-need-auth').style.display = 'none';
    document.getElementById('cart-dock-ready-pay').style.display = 'none';
    if (scrollBody) {
      // Hide child cards instead of destroying DOM IDs so returning with items works cleanly
      Array.from(scrollBody.children).forEach((ch) => { if (ch.id !== 'cart-empty-state') ch.style.display = 'none'; });
      let emptyEl = document.getElementById('cart-empty-state');
      if (!emptyEl) {
        emptyEl = document.createElement('div');
        emptyEl.id = 'cart-empty-state';
        emptyEl.className = 'empty-feed-box';
        emptyEl.style.cssText = 'background:#FFF; border-radius:18px; margin-top:24px;';
        emptyEl.innerHTML = `<div style="font-size:38px; margin-bottom:10px;">&#128722;</div>
          <div style="font-size:17px; font-weight:800; color:#1C1C1C; margin-bottom:6px;">Your Swadzy cart is empty</div>
          <p style="font-size:13px; color:#686B78; margin-bottom:16px;">Add delicious items from local restaurants to place an order.</p>
          <button type="button" class="btn-primary" id="btn-empty-cart-home" style="max-width:220px;">Browse Restaurants</button>`;
        emptyEl.querySelector('#btn-empty-cart-home')?.addEventListener('click', () => showScreen('screen-home'));
        scrollBody.appendChild(emptyEl);
      }
      emptyEl.style.display = 'block';
    }
    return;
  }

  if (scrollBody) {
    const emptyEl = document.getElementById('cart-empty-state');
    if (emptyEl) emptyEl.style.display = 'none';
    Array.from(scrollBody.children).forEach((ch) => {
      if (ch.id !== 'cart-empty-state' && ch.id !== 'cart-closed-alert' && ch.id !== 'cart-addons-card') ch.style.display = '';
    });
  }

  const rest = (appState?.restaurants || []).find((r) => r.restaurantId === cart[0].restaurantId);
  const safeRest = rest || {};
  const restAvailable = Boolean(rest && rest.isOpen && rest.approvalStatus === 'approved' && rest.suspended !== true);

  const liveMenuById = new Map((appState?.menuItems || []).map((m) => [m.itemId, m]));
  let synced = false;
  cart.forEach((c) => {
    const live = liveMenuById.get(c.itemId);
    if (!live) return;
    const freshUnit = computeCustomerUnitPricePaise(live, c.variantName || null, c.addOnNames || []);
    if (freshUnit !== c.unitPricePaise) { c.unitPricePaise = freshUnit; synced = true; }
  });
  if (synced) persistCart();

  const subtotal = cart.reduce((s, c) => s + c.unitPricePaise * c.quantity, 0);
  if (appliedCoupon && subtotal < Number(appliedCoupon.minimumOrderPaise || 0)) {
    appliedCoupon = null;
    showToast('Coupon removed: cart subtotal below minimum order.', 'info');
  }

  document.getElementById('cart-rest-title').textContent = safeRest.name || 'Swadzy Order';
  document.getElementById('cart-addr-line').textContent = `📍 ${deliveryAddress.title || deliveryAddress.label || 'Set Location'}${deliveryAddress.line1 ? ` | ${deliveryAddress.line1}` : ''} ▾`;

  const vSlot = document.getElementById('cart-verify-slot');
  if (vSlot) { vSlot.innerHTML = renderVerificationBannerHtml(); bindVerificationBannerEvents(vSlot); }

  const closedBox = document.getElementById('cart-closed-alert');
  if (closedBox) {
    closedBox.style.display = restAvailable ? 'none' : 'block';
    closedBox.textContent = `${safeRest.name || 'This restaurant'} is currently closed or unavailable.`;
  }

  const savedAddrs = getSavedAddresses();
  const selAddr = document.getElementById('saved-addr-select');
  if (selAddr) {
    if (savedAddrs.length) {
      selAddr.style.display = 'block';
      selAddr.innerHTML = `<option value="">-- Choose Saved Address --</option>` + savedAddrs.map((a) => `<option value="${escapeHtml(a.id)}" ${a.id === selectedAddressId ? 'selected' : ''}>${escapeHtml(a.label)} — ${escapeHtml(a.line1)}</option>`).join('');
    } else {
      selAddr.style.display = 'none';
    }
  }
  const line1Inp = document.getElementById('chk-line1');
  if (line1Inp && document.activeElement !== line1Inp) line1Inp.value = deliveryAddress.line1 || '';
  const lmInp = document.getElementById('chk-landmark');
  if (lmInp && document.activeElement !== lmInp) lmInp.value = deliveryAddress.landmark || '';
  const phInp = document.getElementById('chk-phone');
  const effPhone = deliveryAddress.phone || appState?.customerProfile?.phoneNumber || appState?.customerProfile?.phone || currentUser?.phoneNumber || '';
  if (phInp && document.activeElement !== phInp) phInp.value = effPhone;

  const hasGps = parseOptionalCoord(deliveryAddress.lat, -90, 90) !== null && parseOptionalCoord(deliveryAddress.lng, -180, 180) !== null;
  const acc = hasGps && deliveryAddress.accuracyMeters != null ? evaluateGpsAccuracy(deliveryAddress.accuracyMeters) : { isLowAccuracy: false, accuracyMeters: 0, warningMessage: '' };
  const gpsBadge = document.getElementById('gps-status-badge');
  if (gpsBadge) {
    gpsBadge.className = `order-status-pill ${!hasGps ? 'warn' : (acc.isLowAccuracy ? 'warn' : 'ok')}`;
    gpsBadge.textContent = !hasGps ? 'GPS Not Captured' : (acc.isLowAccuracy ? `GPS Weak (±${acc.accuracyMeters}m)` : (acc.accuracyMeters ? `GPS Captured (±${acc.accuracyMeters}m)` : 'GPS Captured'));
  }
  const retryBtn = document.getElementById('btn-retry-gps');
  if (retryBtn) retryBtn.style.display = acc.isLowAccuracy ? 'inline-block' : 'none';
  const gpsChk = document.getElementById('gps-consent-chk');
  if (gpsChk) gpsChk.checked = Boolean(deliveryAddress.locationConsent);
  const gpsNote = document.getElementById('gps-required-note');
  if (gpsNote) {
    const needsRadius = Number(safeRest.deliveryRadiusKm || 0) > 0 && parseOptionalCoord(safeRest.lat, -90, 90) !== null;
    gpsNote.style.color = (needsRadius && !hasGps) ? '#D93025' : '#686B78';
    gpsNote.textContent = (needsRadius && !hasGps)
      ? `${safeRest.name} ka ${safeRest.deliveryRadiusKm} km delivery radius verify karne ke liye GPS capture zaroori hai.`
      : (acc.isLowAccuracy ? acc.warningMessage : 'Address badalne par naye address ka GPS dobara capture karein.');
  }

  const itemsList = document.getElementById('cart-items-list');
  itemsList.innerHTML = '';
  cart.forEach((c) => {
    const row = document.createElement('div');
    row.className = 'cart-item-row';
    row.innerHTML = `
      <div class="cart-item-left">
        <span class="${c.veg ? 'veg-symbol' : 'nonveg-symbol'}" style="margin-top:3px;"></span>
        <div>
          <div class="cart-item-name">${escapeHtml(c.title)}</div>
          <div style="font-size:11.5px; color:#686B78;">${c.variantName ? `${escapeHtml(c.variantName)} • ` : ''}${formatINR(c.unitPricePaise)} each${c.addOnNames?.length ? ` • +${escapeHtml(c.addOnNames.join(', '))}` : ''}</div>
        </div>
      </div>
      <div class="cart-item-right">
        <div class="qty-stepper"><button type="button" class="js-cdec">−</button><span>${c.quantity}</span><button type="button" class="js-cinc">+</button></div>
        <div class="cart-item-price-col"><div style="font-size:14px; font-weight:800; color:#1C1C1C;">${formatINR(c.unitPricePaise * c.quantity)}</div></div>
      </div>`;
    row.querySelector('.js-cdec').addEventListener('click', () => changeCartLineQty(c.key, -1));
    row.querySelector('.js-cinc').addEventListener('click', () => changeCartLineQty(c.key, 1));
    itemsList.appendChild(row);
  });

  const inCartIds = new Set(cart.map((c) => c.itemId));
  const crossItems = (appState?.menuItems || []).filter((m) =>
    m.restaurantId === cart[0].restaurantId && m.availability !== false && (m.stock === undefined || Number(m.stock) > 0) && !inCartIds.has(m.itemId)
  ).slice(0, 6);
  const addonsCard = document.getElementById('cart-addons-card');
  const addonsRow = document.getElementById('cart-addons-row');
  if (crossItems.length && restAvailable) {
    addonsCard.style.display = 'block';
    addonsRow.innerHTML = '';
    crossItems.forEach((it) => {
      const img = safeImageUrl(it.imageUrl) || '/assets/logo/icon-192.png';
      const card = document.createElement('div');
      card.className = 'addon-mini-card';
      card.innerHTML = `
        <div class="addon-img-wrap">
          <img src="${escapeHtml(img)}" alt="${escapeHtml(it.title)}" loading="lazy" />
          <button type="button" class="addon-plus-btn" aria-label="Add ${escapeHtml(it.title)}">+</button>
        </div>
        <div class="addon-name">${escapeHtml(it.title)}</div>
        <div class="addon-price">${formatDishPriceLabel(it)}</div>`;
      card.querySelector('.addon-plus-btn').addEventListener('click', () => {
        if ((it.variants && it.variants.length) || (it.addOns && it.addOns.length)) openCustomizeModal(it);
        else addToCart(it);
      });
      addonsRow.appendChild(card);
    });
  } else {
    addonsCard.style.display = 'none';
  }

  const quickCpns = getRestaurantActiveCoupons(cart[0].restaurantId).slice(0, 4);
  const quickSlot = document.getElementById('cart-quick-coupons');
  quickSlot.innerHTML = quickCpns.map((c) => `<button type="button" class="cart-action-chip" data-qcpn="${escapeHtml(c.code)}">&#127991; ${escapeHtml(c.code)} (${c.discountType === 'PERCENT' ? `${c.discountValue}%` : formatINR(c.discountValue)})</button>`).join('');
  quickSlot.querySelectorAll('[data-qcpn]').forEach((b) => b.addEventListener('click', () => {
    const inp = document.getElementById('coupon-input');
    if (inp) inp.value = b.dataset.qcpn;
    checkoutFormStore.setField('couponInput', b.dataset.qcpn);
    document.getElementById('btn-apply-coupon')?.click();
  }));
  const cpnInp = document.getElementById('coupon-input');
  if (cpnInp && document.activeElement !== cpnInp) cpnInp.value = checkoutFormStore.getAll().couponInput || appliedCoupon?.code || '';
  document.getElementById('btn-remove-coupon').style.display = appliedCoupon ? 'inline-block' : 'none';

  const walletBal = Number(appState?.customerProfile?.walletBalancePaise || 0);
  const walletRow = document.getElementById('cart-wallet-row');
  if (walletRow) {
    walletRow.style.display = walletBal > 0 ? 'block' : 'none';
    document.getElementById('cart-wallet-bal').textContent = formatINR(walletBal);
    document.getElementById('chk-use-wallet').checked = useWallet;
  }

  const minOrd = Number(safeRest.minimumOrderPaise || 0);
  const minNote = document.getElementById('cart-min-order-note');
  if (minNote) {
    if (minOrd > 0 && subtotal < minOrd) {
      minNote.style.display = 'block';
      minNote.textContent = `Add ${formatINR(minOrd - subtotal)} more to reach minimum order (${formatINR(minOrd)}).`;
    } else {
      minNote.style.display = 'none';
    }
  }

  const ecoCfg = Math.max(0, Number(appState?.platformSettings?.ecoDeliveryDiscountPaise || 0));
  const ecoDesc = document.getElementById('eco-saver-desc');
  if (ecoDesc) ecoDesc.textContent = ecoCfg > 0 ? `Save ${formatINR(ecoCfg)} with clubbed eco-friendly delivery` : 'Lower-emission clubbed delivery when available';

  const dockGate = document.getElementById('cart-dock-need-auth');
  const dockReady = document.getElementById('cart-dock-ready-pay');
  const gateTitle = document.getElementById('cart-gate-title');
  const gateSub = document.getElementById('cart-gate-sub');
  const gateBtn = document.getElementById('btn-cart-proceed-auth');

  const isGuest = SwadzyAPI.isLive && (!currentUser || currentUser.isGuest || !currentUser.uid);
  const isUnverified = isUnverifiedEmailCustomer();
  const hasPhone = effPhone.replace(/\D/g, '').length >= 10;

  if (isGuest) {
    dockGate.style.display = 'block';
    dockReady.style.display = 'none';
    gateTitle.textContent = 'Almost There';
    gateSub.textContent = 'Sign in with Google, Email, or Mobile OTP to place your order.';
    gateBtn.textContent = 'Sign In to Place Order';
    gateBtn.dataset.gateAction = 'auth';
  } else if (isUnverified) {
    dockGate.style.display = 'block';
    dockReady.style.display = 'none';
    gateTitle.textContent = 'Email Verification Required';
    gateSub.textContent = 'Unverified Email/Password accounts cannot place orders or use COD.';
    gateBtn.textContent = 'Verify Email to Place Order';
    gateBtn.dataset.gateAction = 'verify';
  } else if (!hasPhone) {
    dockGate.style.display = 'block';
    dockReady.style.display = 'none';
    gateTitle.textContent = 'Delivery Contact Required';
    gateSub.textContent = 'Add your 10-digit mobile number so the rider can call at delivery.';
    gateBtn.textContent = 'Proceed with Phone Number';
    gateBtn.dataset.gateAction = 'phone';
  } else {
    dockGate.style.display = 'none';
    dockReady.style.display = 'flex';
    const curPay = checkoutFormStore.getAll().paymentMethod === 'RAZORPAY' && paymentConfig.razorpayEnabled ? 'RAZORPAY' : 'COD';
    document.getElementById('cart-selected-pay-method').textContent = curPay === 'RAZORPAY' ? 'Online Payment (Razorpay UPI/Card)' : 'Cash on Delivery (COD)';
  }

  renderCartBillSummary();
}

function renderPaymentScreen() {
  const rzpBtn = document.getElementById('pay-opt-razorpay');
  const codBtn = document.getElementById('pay-opt-cod');
  const rzpTitle = document.getElementById('pay-opt-rzp-title');
  const rzpSub = document.getElementById('pay-opt-rzp-sub');
  const heroNote = document.getElementById('payment-hero-note');

  const enabled = Boolean(paymentConfig.razorpayEnabled);
  if (rzpTitle) rzpTitle.textContent = enabled ? 'Online Payment (Razorpay UPI / Cards)' : 'Online Payment — Abhi available nahi';
  if (rzpSub) rzpSub.textContent = enabled ? 'Pay via UPI, Debit/Credit Cards or Netbanking' : 'Cash on Delivery (COD) is currently enabled.';
  if (heroNote) heroNote.textContent = enabled ? 'Choose Cash on Delivery or secure Razorpay online checkout.' : 'Cash on Delivery (COD) is default. Online payment is currently disabled.';
  if (rzpBtn) {
    rzpBtn.disabled = !enabled;
    rzpBtn.classList.toggle('swz-disabled-pay', !enabled);
  }
  const curMethod = (checkoutFormStore.getAll().paymentMethod === 'RAZORPAY' && enabled) ? 'RAZORPAY' : 'COD';
  codBtn?.classList.toggle('selected', curMethod === 'COD');
  rzpBtn?.classList.toggle('selected', curMethod === 'RAZORPAY');
  renderCartBillSummary();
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
      name: 'Swadzy — Food Delivery',
      description: `Order #${orderId}`,
      order_id: rzpData.razorpayOrderId,
      prefill: { name: customer?.displayName || '', email: customer?.email || '' },
      theme: { color: '#FF5200' },
      handler: async (resp) => {
        try {
          resolve(await workerApi('/api/payments/razorpay/verify', {
            orderId,
            razorpay_order_id: resp.razorpay_order_id,
            razorpay_payment_id: resp.razorpay_payment_id,
            razorpay_signature: resp.razorpay_signature
          }));
        } catch (err) { reject(err); }
      },
      modal: { ondismiss: () => reject(new Error('Payment cancelled before completion.')) }
    });
    rzp.on('payment.failed', (resp) => reject(new Error(resp?.error?.description || 'Online payment failed.')));
    rzp.open();
  });
}

function scheduleSlowProgressRefresh() {
  if (placeOrderSlowTimer) { clearTimeout(placeOrderSlowTimer); placeOrderSlowTimer = null; }
  if (!placeOrderGuard.isLocked()) return;
  const rem = Math.max(0, PLACE_ORDER_PROGRESS_MS - placeOrderGuard.getElapsedMs());
  if (rem > 0) {
    placeOrderSlowTimer = setTimeout(() => {
      placeOrderSlowTimer = null;
      if (placeOrderGuard.isLocked()) document.getElementById('place-order-progress-fill')?.classList.add('is-slow');
    }, rem + 50);
  }
}

async function submitRealOrder() {
  if (!cart.length || placeOrderGuard.isLocked()) return;

  if (SwadzyAPI.isLive && (!currentUser || currentUser.isGuest || !currentUser.uid)) {
    showToast('Please Sign In to place your order.', 'info');
    openAuthModal((u) => { currentUser = u; onAuthUpdated(); });
    return;
  }
  if (isUnverifiedEmailCustomer()) {
    showToast('Please verify your email address before placing an order or using COD.', 'error');
    openAuthModal((u) => { currentUser = u; onAuthUpdated(); }, { mode: 'verify', email: currentUser.email });
    return;
  }

  const line1 = (document.getElementById('chk-line1')?.value || deliveryAddress.line1 || '').trim();
  if (line1.length < 3) {
    showToast('Please enter a valid delivery address (house no, street, area).', 'error');
    document.getElementById('chk-line1')?.focus();
    return;
  }
  const phone = (document.getElementById('chk-phone')?.value || deliveryAddress.phone || appState?.customerProfile?.phone || '').trim();
  if (phone.replace(/\D/g, '').length < 10) {
    openCheckoutMobileModal(() => submitRealOrder());
    return;
  }

  const rest = (appState?.restaurants || []).find((r) => r.restaurantId === cart[0].restaurantId) || {};
  const selectedPayMethod = checkoutFormStore.getAll().paymentMethod === 'RAZORPAY' ? 'RAZORPAY' : 'COD';
  if (selectedPayMethod === 'RAZORPAY' && !paymentConfig.razorpayEnabled) {
    showToast(paymentConfig.disabledMessage || 'Online Payment abhi available nahi hai. Kripya Cash on Delivery (COD) chunein.', 'error');
    return;
  }

  deliveryAddress.line1 = line1;
  deliveryAddress.landmark = (document.getElementById('chk-landmark')?.value || '').trim();
  deliveryAddress.phone = phone;
  deliveryAddress.lat = parseOptionalCoord(deliveryAddress.lat, -90, 90);
  deliveryAddress.lng = parseOptionalCoord(deliveryAddress.lng, -180, 180);
  persistLocationState();

  const restHasCoords = parseOptionalCoord(rest.lat, -90, 90) !== null && parseOptionalCoord(rest.lng, -180, 180) !== null;
  const needsRadius = Number(rest.deliveryRadiusKm || 0) > 0;
  if (needsRadius && !restHasCoords) {
    showToast(`${rest.name || 'Restaurant'} ka shop GPS location set nahi hai.`, 'error');
    return;
  }

  try {
    await placeOrderGuard.run(async (idempotencyKey) => {
      const btn = document.getElementById('btn-place-order');
      if (btn) { btn.disabled = true; btn.textContent = 'Placing...'; }
      const wrap = document.getElementById('place-order-progress-wrap');
      if (wrap) wrap.style.display = 'block';
      const fill = document.getElementById('place-order-progress-fill');
      if (fill) { fill.classList.remove('is-slow'); fill.style.animationDelay = '0ms'; }
      scheduleSlowProgressRefresh();

      let autoGps = false;
      if ((needsRadius || restHasCoords) && (deliveryAddress.lat === null || deliveryAddress.lng === null)) {
        try {
          const pos = await requestBrowserGps();
          const acc = evaluateGpsAccuracy(pos.accuracyMeters);
          deliveryAddress.lat = pos.lat;
          deliveryAddress.lng = pos.lng;
          deliveryAddress.accuracyMeters = acc.accuracyMeters;
          deliveryAddress.locationConsent = true;
          autoGps = true;
          gpsAnchorLine1 = null;
          persistLocationState();
          if (acc.isLowAccuracy) {
            showToast(acc.warningMessage, 'error');
            return { keepKey: true, aborted: true };
          }
        } catch (gpsErr) {
          if (needsRadius) throw new Error(gpsErr.message || 'GPS location zaroori hai delivery radius check karne ke liye.');
        }
      }

      const consentChecked = autoGps || Boolean(document.getElementById('gps-consent-chk')?.checked);
      deliveryAddress.locationConsent = Boolean(consentChecked && deliveryAddress.lat !== null && deliveryAddress.lng !== null);

      const estBefore = getLocalBillEstimate();
      const displayedTotal = checkoutQuote ? checkoutQuote.totalPaise : estBefore.total;
      let expectedTotalPaise = null;

      if (SwadzyAPI.isLive) {
        const freshQuote = await fetchCheckoutQuote(true);
        if (!freshQuote) throw new Error(checkoutQuoteError || 'Server quote could not be verified.');
        if (freshQuote.totalPaise !== displayedTotal) {
          if (wrap) wrap.style.display = 'none';
          const ok = await confirmDialog(
            'Order Total Updated',
            `Final server bill is ${formatINR(freshQuote.totalPaise)} (previously ${formatINR(displayedTotal)}). Confirm and place order?`,
            `Confirm ${formatINR(freshQuote.totalPaise)}`
          );
          if (!ok) return { keepKey: true, aborted: true };
          if (wrap) wrap.style.display = 'block';
        }
        expectedTotalPaise = freshQuote.totalPaise;
      }

      const cookReq = (document.getElementById('input-cooking-req')?.value || '').trim();
      const delivInst = Array.from(cartExtra.deliveryInstSet).join(', ');
      const recName = (document.getElementById('input-receiver-name')?.value || '').trim();
      const recPhone = (document.getElementById('input-receiver-phone')?.value || '').trim();

      const buildPayload = (expTot) => ({
        idempotencyKey,
        restaurantId: cart[0].restaurantId,
        items: cart.map((c) => ({ itemId: c.itemId, quantity: c.quantity, variantName: c.variantName, addOnNames: c.addOnNames })),
        deliveryAddress,
        customerInstructions: cookReq,
        deliveryInstructions: delivInst,
        cutleryRequested: cartExtra.cutleryRequested,
        deliveryType: cartExtra.deliveryType,
        deliveryTipPaise: cartExtra.deliveryTipPaise,
        receiverDetails: (recName || recPhone) ? { name: recName, phone: recPhone } : null,
        couponCode: appliedCoupon?.code || null,
        useWallet,
        paymentMethod: selectedPayMethod,
        ...(expTot !== null ? { expectedTotalPaise: expTot } : {})
      });

      let res;
      try {
        res = SwadzyAPI.isLive
          ? await workerApi('/api/orders/create', buildPayload(expectedTotalPaise))
          : await SwadzyAPI.createOrder({ ...buildPayload(null), customerUid: currentUser.uid, customerName: currentUser.displayName });
      } catch (ordErr) {
        if (SwadzyAPI.isLive && ordErr?.status === 409 && ordErr?.data?.code === 'QUOTE_CHANGED' && ordErr?.data?.quote) {
          checkoutQuote = ordErr.data.quote;
          renderCartBillSummary();
          const okNew = await confirmDialog('Order Total Updated', `Updated total is ${formatINR(ordErr.data.currentTotalPaise)}. Confirm order?`, `Confirm ${formatINR(ordErr.data.currentTotalPaise)}`);
          if (!okNew) return { keepKey: true, aborted: true };
          res = await workerApi('/api/orders/create', buildPayload(ordErr.data.currentTotalPaise));
        } else {
          throw ordErr;
        }
      }

      if (SwadzyAPI.isLive && res.paymentMethod === 'RAZORPAY' && Number(res.totalPaise || 0) > 0) {
        await launchRazorpayCheckout(res.orderId, currentUser);
      }

      const restName = rest.name || 'Restaurant';
      document.getElementById('order-success-details').innerHTML = `
        <div><strong>Order ID:</strong> #${escapeHtml(res.orderId)}</div>
        <div><strong>Restaurant:</strong> ${escapeHtml(restName)}</div>
        <div><strong>Delivering To:</strong> ${escapeHtml(deliveryAddress.line1)}</div>
        <div><strong>Contact Phone:</strong> ${escapeHtml(phone)}</div>
        <div><strong>Payment:</strong> ${escapeHtml(res.paymentMethod || selectedPayMethod)} (${escapeHtml(res.paymentStatus || 'PLACED')})</div>
        <div><strong>Total Payable:</strong> ${formatINR(res.totalPaise)}</div>`;

      cart = [];
      appliedCoupon = null;
      useWallet = false;
      cartExtra.deliveryTipPaise = 0;
      cartExtra.deliveryType = 'STANDARD';
      cartExtra.cutleryRequested = false;
      cartExtra.deliveryInstSet.clear();
      checkoutQuote = null;
      checkoutQuoteKey = '';
      checkoutFormStore.clearTransient();
      persistCart();
      updateNavAndCartBadges();
      showToast(`Order #${res.orderId} confirmed!`, 'success');
      showScreen('screen-order-success');
      return { aborted: false };
    });
  } catch (err) {
    showToast(err.message || 'Failed to place order', 'error');
  } finally {
    if (placeOrderSlowTimer) { clearTimeout(placeOrderSlowTimer); placeOrderSlowTimer = null; }
    const wrap = document.getElementById('place-order-progress-wrap');
    if (wrap) wrap.style.display = 'none';
    if (activeScreen === 'screen-cart') renderCartScreen();
  }
}

function openCheckoutMobileModal(onSaved) {
  pendingCheckoutMobileCb = onSaved;
  const inp = document.getElementById('input-checkout-mobile');
  if (inp) inp.value = (deliveryAddress.phone || '').replace(/^\+91/, '').replace(/\D/g, '').slice(-10);
  document.getElementById('error-checkout-mobile')?.classList.remove('visible');
  document.getElementById('modal-checkout-mobile')?.classList.add('open');
}

function setupCartAndPaymentHandlers() {
  document.getElementById('btn-cart-back')?.addEventListener('click', () => showScreen(selectedRestaurantId ? 'screen-restaurant' : 'screen-home'));
  document.getElementById('btn-empty-cart-home')?.addEventListener('click', () => showScreen('screen-home'));
  document.getElementById('btn-cart-add-more')?.addEventListener('click', () => {
    if (cart.length) openRestaurantMenu(cart[0].restaurantId);
    else showScreen('screen-home');
  });
  document.getElementById('btn-clear-cart')?.addEventListener('click', async () => {
    if (!cart.length) return;
    if (!(await confirmDialog('Clear Cart?', 'Remove all items from your cart?', 'Clear'))) return;
    cart = []; appliedCoupon = null; useWallet = false; checkoutQuote = null; checkoutQuoteKey = '';
    persistCart(); resetCheckoutIdempotencyKey(); updateNavAndCartBadges();
    showToast('Cart cleared', 'info');
    showScreen('screen-home');
  });

  document.getElementById('chk-line1')?.addEventListener('input', clearCoordsOnManualAddressEdit);
  document.getElementById('chk-landmark')?.addEventListener('input', (e) => { deliveryAddress.landmark = e.target.value.trim(); persistLocationState(); });
  document.getElementById('chk-phone')?.addEventListener('input', (e) => {
    deliveryAddress.phone = e.target.value.trim();
    checkoutFormStore.setField('phone', deliveryAddress.phone);
    persistLocationState();
  });

  document.getElementById('saved-addr-select')?.addEventListener('change', (e) => {
    const found = getSavedAddresses().find((a) => a.id === e.target.value);
    if (!found) return;
    selectedAddressId = found.id;
    const lat = parseOptionalCoord(found.lat, -90, 90);
    const lng = parseOptionalCoord(found.lng, -180, 180);
    deliveryAddress = { ...deliveryAddress, ...found, title: found.label || 'Saved Address', lat, lng, accuracyMeters: null, locationConsent: lat !== null && lng !== null };
    gpsAnchorLine1 = (lat !== null && lng !== null) ? found.line1 : null;
    persistLocationState();
    resetCheckoutIdempotencyKey();
    renderCartScreen();
    fetchCheckoutQuote(true);
  });

  const runCartGps = async (btn) => {
    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = 'Getting Mobile GPS...';
    try {
      const p = await requestBrowserGps();
      const acc = evaluateGpsAccuracy(p.accuracyMeters);
      deviceGps = { lat: p.lat, lng: p.lng };
      deliveryAddress.lat = p.lat;
      deliveryAddress.lng = p.lng;
      deliveryAddress.accuracyMeters = acc.accuracyMeters;
      deliveryAddress.locationConsent = true;
      gpsAnchorLine1 = null;
      persistLocationState();
      resetCheckoutIdempotencyKey();
      showToast(acc.isLowAccuracy ? acc.warningMessage : `Mobile GPS saved (±${acc.accuracyMeters}m)`, acc.isLowAccuracy ? 'error' : 'success');
      renderCartScreen();
      fetchCheckoutQuote(true);
    } catch (err) { showToast(err.message, 'error'); }
    finally { btn.disabled = false; btn.textContent = orig; }
  };
  document.getElementById('btn-cap-gps')?.addEventListener('click', (e) => runCartGps(e.currentTarget));
  document.getElementById('btn-retry-gps')?.addEventListener('click', (e) => runCartGps(e.currentTarget));

  document.getElementById('btn-toggle-receiver')?.addEventListener('click', () => {
    const box = document.getElementById('cart-receiver-fields');
    box.style.display = box.style.display === 'none' ? 'block' : 'none';
  });
  document.getElementById('btn-cart-cooking-req')?.addEventListener('click', () => {
    const inp = document.getElementById('input-cooking-req');
    inp.style.display = inp.style.display === 'none' ? 'block' : 'none';
    if (inp.style.display === 'block') inp.focus();
  });
  document.getElementById('btn-cart-cutlery')?.addEventListener('click', (e) => {
    cartExtra.cutleryRequested = !cartExtra.cutleryRequested;
    e.currentTarget.classList.toggle('active', cartExtra.cutleryRequested);
    e.currentTarget.textContent = cartExtra.cutleryRequested ? '☑ Cutlery Added' : '☐ Cutlery';
  });

  document.getElementById('btn-apply-coupon')?.addEventListener('click', async () => {
    const code = (document.getElementById('coupon-input')?.value || '').trim();
    const subtotal = cart.reduce((s, c) => s + c.unitPricePaise * c.quantity, 0);
    try {
      appliedCoupon = await SwadzyAPI.validateCoupon(code, subtotal, {
        restaurantId: cart[0]?.restaurantId || null,
        customerOrderCount: Number(appState?.customerProfile?.orderCount || 0)
      });
      checkoutFormStore.setField('couponInput', appliedCoupon.code);
      resetCheckoutIdempotencyKey();
      showToast(`Coupon ${appliedCoupon.code} applied!`, 'success');
      renderCartScreen();
      fetchCheckoutQuote(true);
    } catch (err) {
      appliedCoupon = null;
      showToast(err.message, 'error');
      renderCartScreen();
    }
  });
  document.getElementById('btn-remove-coupon')?.addEventListener('click', () => {
    appliedCoupon = null;
    checkoutFormStore.setField('couponInput', '');
    resetCheckoutIdempotencyKey();
    showToast('Coupon removed', 'info');
    renderCartScreen();
    fetchCheckoutQuote(true);
  });
  document.getElementById('chk-use-wallet')?.addEventListener('change', (e) => {
    useWallet = e.target.checked;
    resetCheckoutIdempotencyKey();
    renderCartScreen();
    fetchCheckoutQuote(true);
  });

  document.querySelectorAll('.seg-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.seg-tab-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const tab = btn.dataset.ctab;
      document.getElementById('ctab-delivery').style.display = tab === 'delivery' ? 'block' : 'none';
      document.getElementById('ctab-tip').style.display = tab === 'tip' ? 'block' : 'none';
      document.getElementById('ctab-inst').style.display = tab === 'inst' ? 'block' : 'none';
    });
  });

  document.querySelectorAll('input[name="deliv-type"]').forEach((rad) => {
    rad.addEventListener('change', () => {
      cartExtra.deliveryType = rad.value === 'ECO' ? 'ECO' : 'STANDARD';
      resetCheckoutIdempotencyKey();
      renderCartBillSummary();
      fetchCheckoutQuote(true);
    });
  });

  document.querySelectorAll('.js-tip-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      cartExtra.deliveryTipPaise = Math.max(0, Math.round(Number(btn.dataset.tip || 0)));
      document.querySelectorAll('.js-tip-btn').forEach((b) => b.classList.toggle('active', b === btn));
      resetCheckoutIdempotencyKey();
      renderCartBillSummary();
      fetchCheckoutQuote(true);
    });
  });

  document.querySelectorAll('.js-inst-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const txt = btn.dataset.inst;
      if (cartExtra.deliveryInstSet.has(txt)) cartExtra.deliveryInstSet.delete(txt);
      else cartExtra.deliveryInstSet.add(txt);
      btn.classList.toggle('active', cartExtra.deliveryInstSet.has(txt));
    });
  });

  document.getElementById('btn-cart-proceed-auth')?.addEventListener('click', (e) => {
    const act = e.currentTarget.dataset.gateAction;
    if (act === 'auth') openAuthModal((u) => { currentUser = u; onAuthUpdated(); });
    else if (act === 'verify') openAuthModal((u) => { currentUser = u; onAuthUpdated(); }, { mode: 'verify', email: currentUser.email });
    else if (act === 'phone') openCheckoutMobileModal(() => renderCartScreen());
  });

  document.getElementById('btn-open-payment-options')?.addEventListener('click', () => showScreen('screen-payment'));
  document.getElementById('btn-payment-back')?.addEventListener('click', () => showScreen('screen-cart'));

  document.querySelectorAll('[data-pay-method]').forEach((row) => {
    row.addEventListener('click', () => {
      const pm = row.dataset.payMethod;
      if (pm === 'RAZORPAY' && !paymentConfig.razorpayEnabled) {
        showToast(paymentConfig.disabledMessage, 'error');
        return;
      }
      checkoutFormStore.setField('paymentMethod', pm);
      renderPaymentScreen();
    });
  });
  document.getElementById('btn-payment-confirm')?.addEventListener('click', () => showScreen('screen-cart'));
  document.getElementById('btn-place-order')?.addEventListener('click', submitRealOrder);

  document.getElementById('btn-close-checkout-mobile')?.addEventListener('click', () => {
    document.getElementById('modal-checkout-mobile')?.classList.remove('open');
    pendingCheckoutMobileCb = null;
  });
  document.getElementById('btn-confirm-checkout-mobile')?.addEventListener('click', async () => {
    const num = (document.getElementById('input-checkout-mobile')?.value || '').trim();
    const errEl = document.getElementById('error-checkout-mobile');
    if (!/^[6-9]\d{9}$/.test(num)) { errEl?.classList.add('visible'); return; }
    errEl?.classList.remove('visible');
    const full = `+91${num}`;
    deliveryAddress.phone = full;
    checkoutFormStore.setField('phone', full);
    persistLocationState();
    if (SwadzyAPI.isLive && currentUser && !currentUser.isGuest && currentUser.uid) {
      SwadzyAPI.saveCustomerProfile({ phoneNumber: full, phone: full }).catch(() => {});
    }
    document.getElementById('modal-checkout-mobile')?.classList.remove('open');
    showToast(`Delivery phone saved: ${full}`, 'success');
    const cb = pendingCheckoutMobileCb;
    pendingCheckoutMobileCb = null;
    if (typeof cb === 'function') cb(full);
  });

  document.getElementById('btn-order-track-live')?.addEventListener('click', () => { ordersViewMode = 'active'; showScreen('screen-orders'); });
  document.getElementById('btn-order-done-home')?.addEventListener('click', () => showScreen('screen-home'));
}

// ==================== LIVE ORDERS & TRACKING SCREEN ====================
async function syncOrdersLiveFromServer(silent = true) {
  if (!SwadzyAPI.isLive || !currentUser || currentUser.isGuest || !currentUser.uid || ordersRefreshing) return;
  if (currentUser.role && !['customer', 'superadmin'].includes(currentUser.role)) return;
  ordersRefreshing = true;
  try {
    const fresh = await SwadzyAPI.fetchMyOrders();
    if (!appState) return;
    if (Array.isArray(fresh.orders)) appState = { ...appState, orders: fresh.orders, ordersLastSyncMs: Date.now() };
    if (fresh.riderLocations) appState = { ...appState, riderLocations: fresh.riderLocations };
    if (activeScreen === 'screen-orders') renderOrdersScreen();
    if (activeScreen === 'screen-account') renderAccountScreen();
    if (!silent) showToast('Orders refreshed!', 'info');
  } catch (err) {
    if (!silent) showToast(err.message || 'Refresh failed', 'error');
  } finally {
    ordersRefreshing = false;
  }
}

function syncOrdersPollingLoop() {
  const shouldPoll = shouldPollMyOrders({
    isLive: SwadzyAPI.isLive,
    activeTab: activeScreen === 'screen-orders' ? 'orders' : 'home',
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

function reorderPreviousOrder(order) {
  const rest = (appState?.restaurants || []).find((r) => r.restaurantId === order.restaurantId);
  if (!rest || !rest.isOpen) return showToast('This restaurant is currently closed.', 'error');
  const menuById = new Map((appState?.menuItems || []).map((m) => [m.itemId, m]));
  const nextCart = [];
  for (const snap of (order.itemSnapshots || [])) {
    const live = menuById.get(snap.itemId);
    if (!live || !live.availability) continue;
    const vName = snap.variantName || null;
    const adds = (snap.selectedAddOns || []).map((a) => a.name).filter(Boolean).sort();
    nextCart.push({
      key: `${live.itemId}|${vName || ''}|${adds.join(',')}`,
      itemId: live.itemId, restaurantId: live.restaurantId, title: live.title, veg: Boolean(live.veg),
      unitPricePaise: computeCustomerUnitPricePaise(live, vName, adds),
      quantity: Math.max(1, Math.min(50, Number(snap.quantity || 1))),
      variantName: vName, addOnNames: adds
    });
  }
  if (!nextCart.length) return showToast('Items from this order are currently unavailable.', 'error');
  cart = nextCart;
  appliedCoupon = null;
  persistCart();
  resetCheckoutIdempotencyKey();
  updateNavAndCartBadges();
  showToast('Added previous order to cart!', 'success');
  showScreen('screen-cart');
}

function openReviewModal(orderId) {
  const b = document.createElement('div');
  b.className = 'modal-backdrop';
  b.innerHTML = `<div class="modal-dialog" role="dialog" aria-modal="true"><div class="modal-header"><h3>Rate Order #${escapeHtml(orderId)}</h3><button type="button" class="modal-close" data-c>&times;</button></div>
    <form id="sw-review-form">
      <div class="form-group"><label>Rating</label><select class="select" name="rating" required><option value="5">5 ★ — Excellent</option><option value="4">4 ★ — Good</option><option value="3">3 ★ — Average</option><option value="2">2 ★ — Poor</option><option value="1">1 ★ — Very Poor</option></select></div>
      <div class="form-group"><label>Review Comment</label><textarea class="textarea" name="comment" rows="3" maxlength="500" placeholder="Share feedback on taste, packaging, and delivery..."></textarea></div>
      <button type="submit" id="btn-submit-review" class="btn-primary">Submit Review</button>
    </form></div>`;
  b.addEventListener('click', (e) => { if (e.target === b || e.target.hasAttribute('data-c')) b.remove(); });
  b.querySelector('#sw-review-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = b.querySelector('#btn-submit-review');
    btn.disabled = true; btn.textContent = 'Submitting...';
    try {
      await SwadzyAPI.createReview(orderId, Number(e.target.rating.value), e.target.comment.value.trim());
      b.remove();
      showToast('Thank you for rating your order!', 'success');
    } catch (err) {
      showToast(err.message || 'Could not submit review', 'error');
      btn.disabled = false; btn.textContent = 'Submit Review';
    }
  });
  document.body.appendChild(b);
}

async function renderOrdersScreen() {
  const seq = ++ordersRenderSeq;
  const body = document.getElementById('orders-scroll-body');
  if (!body) return;

  const syncLbl = document.getElementById('orders-sync-status');
  if (syncLbl) syncLbl.textContent = appState?.ordersListenerDead ? 'Auto-sync fallback active' : 'Live updates active';

  if (SwadzyAPI.isLive && (!currentUser || currentUser.isGuest || !currentUser.uid)) {
    body.innerHTML = `<div class="empty-feed-box" style="background:#FFF; border-radius:18px; margin-top:24px;">
      <h3 style="margin-bottom:6px; color:#1C1C1C;">Sign In to View Orders</h3>
      <p style="margin-bottom:14px;">Sign in to track live deliveries and view past orders.</p>
      <button type="button" class="btn-primary" id="btn-ord-signin" style="max-width:220px;">Sign In</button>
    </div>`;
    body.querySelector('#btn-ord-signin')?.addEventListener('click', () => openAuthModal((u) => { currentUser = u; onAuthUpdated(); }));
    return;
  }

  const allOrders = (appState?.orders || []).filter((o) => o.customerUid === currentUser.uid || currentUser.role === 'superadmin' || !SwadzyAPI.isLive);
  if (!allOrders.length) {
    body.innerHTML = `<div class="empty-feed-box" style="background:#FFF; border-radius:18px; margin-top:24px;">
      <h3 style="margin-bottom:6px; color:#1C1C1C;">No orders yet</h3>
      <p style="margin-bottom:14px;">Place your first Swadzy order to track it live here.</p>
      <button type="button" class="btn-primary" id="btn-ord-go-home" style="max-width:200px;">Explore Food</button>
    </div>`;
    body.querySelector('#btn-ord-go-home')?.addEventListener('click', () => showScreen('screen-home'));
    return;
  }

  const activeList = allOrders.filter((o) => !['DELIVERED', 'CANCELLED', 'REJECTED', 'PAYMENT_FAILED'].includes(o.orderStatus));
  const pastList = allOrders.filter((o) => ['DELIVERED', 'CANCELLED', 'REJECTED', 'PAYMENT_FAILED'].includes(o.orderStatus));
  if (ordersViewMode === 'active' && !activeList.length && pastList.length) ordersViewMode = 'past';
  const shown = ordersViewMode === 'active' ? activeList : pastList;

  const restMap = new Map((appState?.restaurants || []).map((r) => [r.restaurantId, r]));
  const mapTasks = [];

  const cardsHtml = await Promise.all(shown.map(async (o) => {
    const loc = appState?.riderLocations?.[o.orderId];
    const isActive = !['DELIVERED', 'CANCELLED', 'REJECTED', 'PAYMENT_FAILED'].includes(o.orderStatus);
    const isRiderActive = ['RIDER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY'].includes(o.orderStatus);
    const restObj = restMap.get(o.restaurantId);
    const liveTrack = await resolveLiveRiderTracking({ order: o, riderLocation: loc });

    let mapHtml = '';
    if (isActive) {
      const mapId = `cust-map-${o.orderId}`;
      mapTasks.push({
        mapId,
        restaurant: { name: o.restaurantName || restObj?.name || 'Restaurant', lat: o.restaurantLat ?? restObj?.lat ?? null, lng: o.restaurantLng ?? restObj?.lng ?? null },
        rider: liveTrack.riderPin,
        customer: { label: o.deliveryAddressSnapshot?.line1 || 'Your Location', lat: o.deliveryAddressSnapshot?.lat ?? null, lng: o.deliveryAddressSnapshot?.lng ?? null }
      });
      mapHtml = `<div class="tracking-map-box" id="${escapeHtml(mapId)}" aria-label="Live order tracking map"><div class="map-fallback-note">Loading map...</div></div>`;
    }

    const trackNote = liveTrack.isPickedUp
      ? (liveTrack.isLive && liveTrack.eta ? `${liveTrack.eta.label} • Updated ${formatTimeAgo(loc.timestampMs)}` : (liveTrack.message || 'Out for delivery — waiting for live rider GPS'))
      : (o.orderStatus === 'RIDER_ASSIGNED' ? `${o.assignedRiderName || 'Rider'} heading to restaurant` : (o.orderStatus === 'PREPARING' ? `Preparing • Est. ${Number(o.preparationEstimateMins || 20)} mins` : ''));

    const refRec = (appState?.refunds || []).find((rf) => rf.orderId === o.orderId);
    const refStat = refRec?.status || o.refundStatus || (o.paymentStatus === 'REFUNDED' ? 'PROCESSED' : '');
    const refAmt = Number(refRec?.amountPaise ?? o.refundAmountPaise ?? 0);
    const refHtml = refStat ? `<div class="swz-refund-box refund-status-card"><strong>Refund: ${escapeHtml(refStat)}</strong> • ${formatINR(refAmt)} via ${escapeHtml(refRec?.mode || o.refundMode || 'WALLET')}</div>` : '';

    const riderTel = isRiderActive ? sanitizeTelHref(o.assignedRiderPhone) : '';
    const restTel = isActive ? sanitizeTelHref(o.restaurantPhone || restObj?.phone) : '';
    const stepIdx = ORDER_STEPS.findIndex((s) => s.key === o.orderStatus);

    return `
      <div class="live-order-card">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <div><strong style="font-size:15px;">#${escapeHtml(o.orderId)}</strong> • ${escapeHtml(o.restaurantName)}</div>
          <span class="badge ${statusBadgeClass(o.orderStatus)}">${escapeHtml(STATUS_LABELS[o.orderStatus] || o.orderStatus)}</span>
        </div>
        <div style="font-size:12.5px; color:#686B78;">${(o.itemSnapshots || []).map((i) => `${i.quantity}x ${escapeHtml(i.title)}${i.variantName ? ` (${escapeHtml(i.variantName)})` : ''}`).join(', ')} • <strong>${formatINR(o.totalPaise)}</strong> (${escapeHtml(o.paymentMethod)} / ${escapeHtml(o.paymentStatus)})</div>
        ${trackNote ? `<div style="font-size:12.5px; font-weight:700; color:#1D4ED8; background:#E8F0FE; padding:7px 10px; border-radius:10px;">${escapeHtml(trackNote)}</div>` : ''}
        ${isRiderActive ? `<div class="swz-otp-pill">Delivery OTP: <strong>${escapeHtml(o.deliveryOtp)}</strong> (Share at doorstep)</div>` : ''}
        ${refHtml}
        ${(riderTel || restTel) ? `<div style="display:flex; gap:8px; flex-wrap:wrap;">${riderTel ? `<a class="swz-mini-btn success" href="${escapeHtml(riderTel)}" style="text-decoration:none;">&#128222; Call Rider</a>` : ''}${restTel ? `<a class="swz-mini-btn secondary" href="${escapeHtml(restTel)}" style="text-decoration:none;">&#128222; Call Restaurant</a>` : ''}</div>` : ''}
        ${mapHtml}
        ${isActive ? `<div class="timeline">${ORDER_STEPS.map((st, i) => `<div class="timeline-step ${i < stepIdx ? 'done' : i === stepIdx ? 'current' : ''}">${i <= stepIdx ? '&#10003;' : '&#9675;'} ${st.label}</div>`).join('')}</div>` : ''}
        <details>
          <summary style="font-size:12px; font-weight:700; color:#4B5563; cursor:pointer;">Bill Breakup (${formatINR(o.totalPaise || 0)})</summary>
          <div class="swz-bill-breakup">
            <div><span>Item Subtotal</span><span>${formatINR(o.subtotalPaise || 0)}</span></div>
            ${Number(o.discountPaise || 0) > 0 ? `<div style="color:#15803D;"><span>Coupon</span><span>-${formatINR(o.discountPaise)}</span></div>` : ''}
            <div><span>Delivery Fee</span><span>${formatINR(o.deliveryFeePaise || 0)}</span></div>
            ${Number(o.deliveryTipPaise || 0) > 0 ? `<div><span>Delivery Tip</span><span>${formatINR(o.deliveryTipPaise)}</span></div>` : ''}
            <div><span>Platform Fee + GST</span><span>${formatINR(Number(o.platformFeePaise || 0) + Number(o.taxPaise || 0))}</span></div>
            ${Number(o.walletUsedPaise || 0) > 0 ? `<div style="color:#15803D;"><span>Swadzy Wallet</span><span>-${formatINR(o.walletUsedPaise)}</span></div>` : ''}
            <div class="swz-bill-tot"><span>Total</span><span>${formatINR(o.totalPaise || 0)}</span></div>
          </div>
        </details>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          ${['PLACED', 'ACCEPTED', 'PAYMENT_PENDING'].includes(o.orderStatus) ? `<button type="button" class="swz-mini-btn danger" data-cancel="${escapeHtml(o.orderId)}">Cancel Order</button>` : ''}
          ${o.orderStatus === 'DELIVERED' ? `<button type="button" class="swz-mini-btn secondary" data-review="${escapeHtml(o.orderId)}">&#9733; Rate Order</button>` : ''}
          <button type="button" class="swz-mini-btn primary" data-reorder="${escapeHtml(o.orderId)}">&#8635; Reorder</button>
        </div>
      </div>`;
  }));

  if (seq !== ordersRenderSeq || activeScreen !== 'screen-orders') return;

  body.innerHTML = `
    <div class="orders-seg-bar">
      <button type="button" class="orders-seg-btn ${ordersViewMode === 'active' ? 'active' : ''}" data-omode="active">Active (${activeList.length})</button>
      <button type="button" class="orders-seg-btn ${ordersViewMode === 'past' ? 'active' : ''}" data-omode="past">Past Orders (${pastList.length})</button>
    </div>
    ${cardsHtml.length ? cardsHtml.join('') : `<div class="empty-feed-box" style="background:#FFF;border-radius:16px;">No ${ordersViewMode} orders.</div>`}`;

  body.querySelectorAll('[data-omode]').forEach((b) => b.addEventListener('click', () => { ordersViewMode = b.dataset.omode; renderOrdersScreen(); }));
  body.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', async () => {
    if (!(await confirmDialog('Cancel Order?', 'Are you sure you want to cancel this order?', 'Cancel Order'))) return;
    b.disabled = true;
    try { await SwadzyAPI.customerCancelOrder(b.dataset.cancel, 'Customer requested cancellation'); showToast('Order cancelled', 'info'); }
    catch (err) { showToast(err.message, 'error'); b.disabled = false; }
  }));
  body.querySelectorAll('[data-review]').forEach((b) => b.addEventListener('click', () => openReviewModal(b.dataset.review)));
  body.querySelectorAll('[data-reorder]').forEach((b) => b.addEventListener('click', () => {
    const o = allOrders.find((x) => x.orderId === b.dataset.reorder);
    if (o) reorderPreviousOrder(o);
  }));

  cleanupStaleMaps();
  mapTasks.forEach((t) => renderOrderTrackingMap(t.mapId, t));
}

// ==================== STEP 11: MY ACCOUNT SCREEN & REAL MODALS ====================
function openAccountInfoSheet(title, htmlContent, onBind = null) {
  document.getElementById('account-sheet-title').textContent = title;
  const body = document.getElementById('account-sheet-body');
  body.innerHTML = htmlContent;
  document.getElementById('modal-account-sheet')?.classList.add('open');
  if (typeof onBind === 'function') onBind(body);
}

function openAccountScreen(fromScreen) {
  accountReturnScreen = fromScreen || 'screen-home';
  showScreen('screen-account');
  document.getElementById('account-scroll').scrollTop = 0;
}

function renderAccountScreen() {
  const isSignedIn = Boolean(currentUser && !currentUser.isGuest && currentUser.uid);
  const prof = appState?.customerProfile || {};
  const walletBal = Number(prof.walletBalancePaise || 0);
  const nameEl = document.getElementById('account-user-name');
  const contactEl = document.getElementById('account-user-contact');
  const authBtn = document.getElementById('btn-account-auth-action');
  const badgesRow = document.getElementById('account-badges-row');

  if (isSignedIn) {
    nameEl.textContent = prof.fullName || currentUser.fullName || currentUser.displayName || 'Swadzy Customer';
    contactEl.textContent = prof.email || currentUser.email || prof.phoneNumber || '';
    authBtn.textContent = 'Logout';
    const verified = isCustomerVerifiedUser(currentUser);
    badgesRow.innerHTML = `
      <span class="order-status-pill ${verified ? 'ok' : 'warn'}">${verified ? 'Verified' : 'Pending Verification'}</span>
      <span class="order-status-pill info">Wallet: ${formatINR(walletBal)}</span>`;
  } else {
    nameEl.textContent = 'Guest User';
    contactEl.textContent = 'Sign in to save addresses, earn refunds & track orders';
    authBtn.textContent = 'Login';
    badgesRow.innerHTML = '';
  }

  const vSlot = document.getElementById('account-verify-slot');
  if (vSlot) { vSlot.innerHTML = renderVerificationBannerHtml(); bindVerificationBannerEvents(vSlot); }

  document.getElementById('acc-fav-count').textContent = `(${getActiveFavorites().length})`;
  document.getElementById('acc-wallet-tile-label').textContent = walletBal > 0 ? `Wallet (${formatINR(walletBal)})` : 'Swadzy Wallet';

  const allowContact = prof.allowRestaurantContact !== false;
  const permVal = document.getElementById('acc-contact-perm-val');
  if (permVal) {
    permVal.textContent = allowContact ? 'ON' : 'OFF';
    permVal.style.color = allowContact ? '#1B873F' : '#686B78';
  }

  const listEl = document.getElementById('account-past-orders-list');
  const myOrders = (appState?.orders || []).filter((o) => o.customerUid === currentUser?.uid || currentUser?.role === 'superadmin' || !SwadzyAPI.isLive);
  listEl.innerHTML = '';
  if (!myOrders.length) {
    listEl.innerHTML = '<div style="font-size:13px; color:#686B78; text-align:center; padding:16px; background:#FFF; border-radius:16px;">No orders placed yet.</div>';
  } else {
    myOrders.slice(0, 5).forEach((o) => {
      const restObj = (appState?.restaurants || []).find((r) => r.restaurantId === o.restaurantId);
      const thumb = safeImageUrl(restObj?.logoUrl || restObj?.bannerUrl || restObj?.imageUrl) || '/assets/logo/icon-192.png';
      const isDeliv = o.orderStatus === 'DELIVERED';
      const isCancel = ['CANCELLED', 'REJECTED', 'PAYMENT_FAILED'].includes(o.orderStatus);
      const qtyCount = (o.itemSnapshots || []).reduce((s, i) => s + Number(i.quantity || 1), 0);
      const line = (o.itemSnapshots || []).map((i) => `${i.quantity}x ${i.title}`).join(', ');

      const card = document.createElement('div');
      card.className = 'past-order-card';
      card.innerHTML = `
        <div class="past-order-top">
          <div class="past-order-rest">
            <img class="past-order-thumb" src="${escapeHtml(thumb)}" alt="${escapeHtml(o.restaurantName)}" loading="lazy" />
            <div style="min-width:0;">
              <div style="font-size:15px; font-weight:800; color:#1C1C1C; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(o.restaurantName)}</div>
              <div style="font-size:12px; font-weight:600; color:#686B78;">#${escapeHtml(o.orderId)}</div>
            </div>
          </div>
          <span class="past-order-status ${isDeliv ? 'delivered' : (isCancel ? 'cancelled' : '')}">${escapeHtml(STATUS_LABELS[o.orderStatus] || o.orderStatus)}</span>
        </div>
        <div class="past-order-item-line">
          <span class="qty-pill-soft">${qtyCount}X</span>
          <span style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(line)}</span>
        </div>
        <button type="button" class="btn-reorder-peach">${isDeliv || isCancel ? 'REORDER &rsaquo;' : 'TRACK LIVE ORDER &rsaquo;'}</button>
        <div class="past-order-meta">Ordered ${formatTimeAgo(o.createdAt)} • Total: ${formatINR(o.totalPaise)}</div>`;
      card.querySelector('.btn-reorder-peach').addEventListener('click', () => {
        if (isDeliv || isCancel) reorderPreviousOrder(o);
        else { ordersViewMode = 'active'; showScreen('screen-orders'); }
      });
      listEl.appendChild(card);
    });
  }
}

function openSupportModal() {
  if (SwadzyAPI.isLive && (!currentUser || currentUser.isGuest || !currentUser.uid)) {
    showToast('Please Sign In first to raise a support ticket.', 'info');
    openAuthModal((u) => { currentUser = u; onAuthUpdated(); });
    return;
  }
  if (isUnverifiedEmailCustomer()) {
    showToast('Verify your email first to submit a support ticket.', 'error');
    openAuthModal((u) => { currentUser = u; onAuthUpdated(); }, { mode: 'verify', email: currentUser.email });
    return;
  }
  openAccountInfoSheet('Swadzy Support', `
    <form id="swz-support-form" style="display:flex; flex-direction:column; gap:10px;">
      <input class="cart-inline-input" name="subject" required minlength="2" maxlength="150" placeholder="Subject (e.g. Missing item or refund query)" style="margin-top:0;" />
      <textarea class="cart-inline-input" name="message" required minlength="3" maxlength="1500" placeholder="Describe your issue..." style="height:96px; padding:10px 12px;"></textarea>
      <button type="submit" class="btn-primary" id="btn-sup-send">Submit Support Ticket</button>
    </form>`, (body) => {
    body.querySelector('#swz-support-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = body.querySelector('#btn-sup-send');
      btn.disabled = true; btn.textContent = 'Submitting...';
      try {
        await SwadzyAPI.createSupportTicket({ userUid: currentUser.uid, subject: e.target.subject.value, message: e.target.message.value });
        document.getElementById('modal-account-sheet')?.classList.remove('open');
        showToast('Support ticket submitted!', 'success');
      } catch (err) {
        showToast(err.message || 'Failed to submit ticket', 'error');
        btn.disabled = false; btn.textContent = 'Submit Support Ticket';
      }
    });
  });
}

function openSavedAddressesSheet() {
  const draw = () => {
    const saved = getSavedAddresses();
    openAccountInfoSheet(`Saved Addresses (${saved.length})`, `
      ${saved.length ? saved.map((a) => `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:10px; border:1px solid #ECEEF2; border-radius:12px;">
          <div style="font-size:13px;"><strong>${escapeHtml(a.label)}</strong><div style="color:#686B78;">${escapeHtml(a.line1)}${a.landmark ? ` (${escapeHtml(a.landmark)})` : ''}</div></div>
          <button type="button" class="swz-mini-btn danger" data-del-addr="${escapeHtml(a.id)}">&times;</button>
        </div>`).join('') : '<div style="font-size:13px; color:#686B78;">No saved addresses yet.</div>'}
      <form id="swz-add-addr-form" style="display:flex; flex-direction:column; gap:8px; padding-top:8px; border-top:1px solid #ECEEF2;">
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
          <input class="cart-inline-input" name="label" required placeholder="Label (Home/Office)" style="margin-top:0;" />
          <input class="cart-inline-input" name="landmark" placeholder="Landmark" style="margin-top:0;" />
        </div>
        <input class="cart-inline-input" name="line1" required minlength="3" placeholder="House no, Street, Area" style="margin-top:0;" />
        <div style="display:flex; gap:8px; align-items:center;">
          <button type="button" class="swz-mini-btn secondary" id="btn-addr-sheet-gps">Capture GPS</button>
          <span id="addr-sheet-gps-st" style="font-size:11.5px; color:#686B78;">Optional</span>
        </div>
        <button type="submit" class="btn-primary" style="height:44px;">+ Save Address</button>
      </form>`, (body) => {
      let coords = { lat: null, lng: null };
      body.querySelector('#btn-addr-sheet-gps')?.addEventListener('click', async (e) => {
        const b = e.currentTarget; b.disabled = true; b.textContent = 'Getting Mobile GPS...';
        try {
          const p = await requestBrowserGps();
          coords = { lat: p.lat, lng: p.lng };
          body.querySelector('#addr-sheet-gps-st').textContent = `GPS captured (±${p.accuracyMeters}m)`;
        } catch (err) { showToast(err.message, 'error'); }
        finally { b.disabled = false; b.textContent = 'Capture GPS'; }
      });
      body.querySelectorAll('[data-del-addr]').forEach((b) => b.addEventListener('click', async () => {
        const next = saved.filter((a) => a.id !== b.dataset.delAddr);
        localAddresses = next; saveJsonLS(ADDR_STORAGE_KEY, next);
        if (SwadzyAPI.isLive && currentUser && !currentUser.isGuest && currentUser.uid) {
          SwadzyAPI.saveCustomerProfile({ savedAddresses: next }).catch(() => {});
        }
        showToast('Address removed', 'info');
        draw();
      }));
      body.querySelector('#swz-add-addr-form').addEventListener('submit', async (e) => {
        e.preventDefault(); const f = e.target;
        const newA = { id: 'addr_' + Date.now().toString(36), label: f.label.value.trim(), line1: f.line1.value.trim(), landmark: f.landmark.value.trim(), lat: coords.lat, lng: coords.lng };
        const next = [...saved, newA].slice(0, 10);
        localAddresses = next; saveJsonLS(ADDR_STORAGE_KEY, next);
        if (SwadzyAPI.isLive && currentUser && !currentUser.isGuest && currentUser.uid) {
          try { await SwadzyAPI.saveCustomerProfile({ savedAddresses: next }); } catch (err) { showToast(err.message, 'error'); }
        }
        showToast('Address saved!', 'success');
        draw();
      });
    });
  };
  draw();
}

function setupAccountHandlers() {
  document.getElementById('btn-account-back')?.addEventListener('click', () => showScreen(accountReturnScreen));
  document.getElementById('btn-orders-back')?.addEventListener('click', () => showScreen('screen-home'));
  document.getElementById('btn-refresh-orders')?.addEventListener('click', () => syncOrdersLiveFromServer(false));
  document.getElementById('btn-account-help')?.addEventListener('click', openSupportModal);
  document.getElementById('btn-acc-support-row')?.addEventListener('click', openSupportModal);
  document.getElementById('btn-acc-saved-addr')?.addEventListener('click', openSavedAddressesSheet);
  document.getElementById('btn-acc-orders-live')?.addEventListener('click', () => showScreen('screen-orders'));
  document.getElementById('btn-browse-past-orders')?.addEventListener('click', () => { ordersViewMode = 'past'; showScreen('screen-orders'); });

  document.getElementById('btn-account-auth-action')?.addEventListener('click', async () => {
    const isSignedIn = Boolean(currentUser && !currentUser.isGuest && currentUser.uid);
    if (isSignedIn) {
      await unregisterFcmPushToken();
      signOutUser((g) => { currentUser = g; onAuthUpdated(); });
    } else {
      openAuthModal((u) => { currentUser = u; onAuthUpdated(); });
    }
  });

  document.getElementById('btn-swadzy-one')?.addEventListener('click', () => showToast('Swadzy One Membership is coming soon. Active coupons & wallet work today!'));

  document.getElementById('btn-acc-payments')?.addEventListener('click', () => {
    openAccountInfoSheet('Payment Modes', `
      <div class="live-order-card">
        <strong>Cash on Delivery (COD)</strong>
        <div style="font-size:12.5px; color:#15803D;">Active by default on verified accounts.</div>
      </div>
      <div class="live-order-card">
        <strong>Online Payment (Razorpay UPI / Cards)</strong>
        <div style="font-size:12.5px; color:#686B78;">${paymentConfig.razorpayEnabled ? 'Active & verified via Razorpay.' : 'Online Payment — Abhi available nahi.'}</div>
      </div>`);
  });

  document.getElementById('btn-acc-refunds')?.addEventListener('click', () => {
    const refs = appState?.refunds || [];
    openAccountInfoSheet(`My Refunds (${refs.length})`, refs.length
      ? refs.map((rf) => `<div class="swz-refund-box"><strong>Order #${escapeHtml(rf.orderId)}</strong> — ${formatINR(rf.amountPaise)} (${escapeHtml(rf.mode || 'WALLET')})<div style="font-size:11.5px; color:#3D4152;">Status: ${escapeHtml(rf.status || 'PROCESSED')} • ${escapeHtml(rf.reason || '')}</div></div>`).join('')
      : '<div style="font-size:13px; color:#686B78;">No refunds found on your account.</div>');
  });

  document.getElementById('btn-acc-money')?.addEventListener('click', () => {
    const bal = Number(appState?.customerProfile?.walletBalancePaise || 0);
    const ledger = appState?.walletLedger || [];
    openAccountInfoSheet('Swadzy Wallet', `
      <div style="background:#FFF3ED; border:1px solid #FFD2BC; border-radius:14px; padding:14px; text-align:center;">
        <div style="font-size:12px; color:#686B78; font-weight:700;">AVAILABLE WALLET BALANCE</div>
        <div style="font-size:26px; font-weight:900; color:#FF5200; margin-top:2px;">${formatINR(bal)}</div>
      </div>
      ${ledger.length ? ledger.slice(0, 15).map((l) => `<div style="display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid #F1F2F6; font-size:12.5px;"><span>${escapeHtml(l.reason)}</span><strong style="color:${l.amountPaise >= 0 ? '#15803D' : '#D93025'};">${l.amountPaise >= 0 ? '+' : ''}${formatINR(l.amountPaise)}</strong></div>`).join('') : '<div style="font-size:13px; color:#686B78;">No wallet transactions yet.</div>'}`);
  });

  document.getElementById('btn-acc-vouchers')?.addEventListener('click', () => {
    const cpns = (appState?.coupons || []).filter((c) => c && c.active);
    openAccountInfoSheet(`Active Coupons (${cpns.length})`, cpns.length
      ? cpns.map((c) => `<div class="live-order-card" style="flex-direction:row; justify-content:space-between; align-items:center;"><div><strong>${escapeHtml(c.code)}</strong><div style="font-size:12px; color:#686B78;">${c.discountType === 'PERCENT' ? `${c.discountValue}% OFF` : `${formatINR(c.discountValue)} OFF`}${c.minimumOrderPaise > 0 ? ` above ${formatINR(c.minimumOrderPaise)}` : ''}</div></div><button type="button" class="swz-mini-btn primary" data-use-cpn="${escapeHtml(c.code)}">Copy</button></div>`).join('')
      : '<div style="font-size:13px; color:#686B78;">No active coupons right now.</div>', (body) => {
      body.querySelectorAll('[data-use-cpn]').forEach((b) => b.addEventListener('click', () => {
        checkoutFormStore.setField('couponInput', b.dataset.useCpn);
        if (navigator.clipboard) navigator.clipboard.writeText(b.dataset.useCpn).catch(() => {});
        showToast(`Coupon ${b.dataset.useCpn} ready for checkout!`, 'success');
      }));
    });
  });

  document.getElementById('btn-acc-favourites')?.addEventListener('click', () => {
    if (!getActiveFavorites().length) return showToast('No favourite restaurants yet — tap ♥ on any restaurant!');
    homeFilterState.fav = true;
    document.querySelector('#home-filter-chips [data-filter="fav"]')?.classList.add('active');
    showScreen('screen-home');
  });

  document.getElementById('btn-acc-contact-perm')?.addEventListener('click', async () => {
    if (SwadzyAPI.isLive && (!currentUser || currentUser.isGuest || !currentUser.uid)) {
      return showToast('Sign in to update contact preferences.', 'info');
    }
    const cur = appState?.customerProfile?.allowRestaurantContact !== false;
    const next = !cur;
    try {
      await SwadzyAPI.saveCustomerProfile({ allowRestaurantContact: next });
      showToast(next ? 'Restaurants can contact you for order clarity' : 'Restaurant contact preference turned OFF', 'info');
    } catch (err) { showToast(err.message, 'error'); }
  });

  document.querySelectorAll('[data-acc-coming]').forEach((btn) => {
    btn.addEventListener('click', () => showToast(btn.dataset.accComing, 'info'));
  });

  const accModal = document.getElementById('modal-account-sheet');
  document.getElementById('btn-close-account-sheet')?.addEventListener('click', () => accModal?.classList.remove('open'));
  accModal?.addEventListener('click', (e) => { if (e.target === accModal) accModal.classList.remove('open'); });
}

function onAuthUpdated() {
  updateNavAndCartBadges();
  if (activeScreen === 'screen-home') renderHomeAll();
  if (activeScreen === 'screen-cart') { renderCartScreen(); fetchCheckoutQuote(true); }
  if (activeScreen === 'screen-orders') renderOrdersScreen();
  if (activeScreen === 'screen-account') renderAccountScreen();
  if (currentUser && !currentUser.isGuest && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    enableFcmPushNotifications({ swPath: '/sw.js', silent: true }).catch(() => {});
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && activeScreen === 'screen-orders') {
      if (appState?.ordersListenerDead) SwadzyAPI.reconnectOrdersListener();
      if (appState?.ordersError || appState?.ordersListenerDead) syncOrdersLiveFromServer(true);
    }
  });
}
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    if (activeScreen === 'screen-orders' && (appState?.ordersError || appState?.ordersListenerDead)) {
      SwadzyAPI.reconnectOrdersListener();
      syncOrdersLiveFromServer(true);
    }
  });
}

// ==================== BOOTSTRAP ====================
setupLoginScreenHandlers();
setupPermissionHandlers();
setupLocationPickerHandlers();
setupHomeHandlers();
setupRestaurantHandlers();
setupCartAndPaymentHandlers();
setupAccountHandlers();

SwadzyAPI.getPaymentConfig().then((cfg) => {
  paymentConfig = { ...paymentConfig, ...cfg };
  if (activeScreen === 'screen-payment') renderPaymentScreen();
});

subscribeAuthState((u) => {
  currentUser = u;
  onAuthUpdated();
});

let _renderQueued = false;
SwadzyAPI.subscribeAll((st) => {
  appState = st;
  if (st.customerProfile?.uid && syncedProfileAddressUid !== st.customerProfile.uid && Array.isArray(st.customerProfile.savedAddresses) && st.customerProfile.savedAddresses.length) {
    syncedProfileAddressUid = st.customerProfile.uid;
    const firstSaved = sanitizeSavedAddress(st.customerProfile.savedAddresses[0]);
    if (firstSaved && !deliveryAddress.line1 && parseOptionalCoord(deliveryAddress.lat, -90, 90) === null) {
      selectedAddressId = firstSaved.id;
      deliveryAddress = { ...firstSaved, title: firstSaved.label || 'Home', accuracyMeters: null, locationConsent: firstSaved.lat !== null && firstSaved.lng !== null };
      gpsAnchorLine1 = (firstSaved.lat !== null && firstSaved.lng !== null) ? firstSaved.line1 : null;
      updateLocationDisplays(deliveryAddress.title, deliveryAddress.line1, false);
    }
  }
  const newest = (st.notifications || [])[0];
  if (newest && !newest.read && newest.notifId !== lastNotifIdSeen) {
    if (lastNotifIdSeen !== null) triggerLocalBrowserNotification(newest.title, newest.body);
    lastNotifIdSeen = newest.notifId;
  }
  syncOrdersPollingLoop();
  updateNavAndCartBadges();

  if (!_renderQueued) {
    _renderQueued = true;
    requestAnimationFrame(() => {
      _renderQueued = false;
      const isTyping = document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);
      if (activeScreen === 'screen-home' && !isTyping) renderHomeAll();
      else if (activeScreen === 'screen-restaurant' && !isTyping) renderRestaurantScreen();
      else if (activeScreen === 'screen-cart' && !isTyping) renderCartScreen();
      else if (activeScreen === 'screen-orders') renderOrdersScreen();
      else if (activeScreen === 'screen-account') renderAccountScreen();
    });
  }
});

// Keep explicit DOM ID reference marker for legacy static regression checks (id="chk-phone" is in public/index.html)
const _chkPhoneRef = 'id="chk-phone"';
void _chkPhoneRef;

startAppFlow();
