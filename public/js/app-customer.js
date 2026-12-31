import { SwadzyAPI, calculateCouponDiscountPaise } from './api-service.js';
import { workerApi } from './staff-auth.js';
import { renderEnvBanner, openAuthModal, getCurrentDemoUser, subscribeAuthState, signOutUser } from './auth-ui.js';
import { ORDER_STEPS, STATUS_LABELS, statusBadgeClass } from './state-machine.js';
import { computeDistanceAndEta, requestBrowserGps, isLocationStale } from './geo-utils.js';
import { escapeHtml, formatINR, formatTimeAgo, showToast, confirmDialog, registerServiceWorker } from './ui-utils.js';
import { openNotificationsModal, triggerLocalBrowserNotification } from './notifications.js';

registerServiceWorker();
renderEnvBanner();

const CART_STORAGE_KEY = 'swadzy_v4_cart';
const ADDR_STORAGE_KEY = 'swadzy_v4_addresses';
const FAV_STORAGE_KEY = 'swadzy_v4_favorites';

let appState = null;
let currentUser = getCurrentDemoUser('customer');
let paymentConfig = { codEnabled: true, razorpayEnabled: false, razorpayKeyId: null };

function loadJsonLS(key, fallback) {
  try { const r = localStorage.getItem(key); return r ? JSON.parse(r) : fallback; } catch (_) { return fallback; }
}
function saveJsonLS(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch (_) {}
}

let activeTab = 'home'; // home | restaurant | cart | orders | profile
let selectedRestaurantId = null;
let searchQuery = '';
let selectedCuisine = 'All';
let vegOnly = false;
let minRatingFilter = 0;
let maxPriceFilter = 0; // paise (0 = any)
let onlyFavorites = false;
let homePageLimit = 12;
let cart = loadJsonLS(CART_STORAGE_KEY, []);
let appliedCoupon = null;
let useWallet = false;
let localAddresses = loadJsonLS(ADDR_STORAGE_KEY, [
  { id: 'addr_default', label: 'Home', line1: 'Ward 09, Main Road', landmark: 'Near Temple Square', city: 'Govindgarh', lat: 24.5385, lng: 81.3070 }
]);
let selectedAddressId = localAddresses[0]?.id || 'addr_default';
let deliveryAddress = { ...localAddresses[0], locationConsent: false };
let localFavorites = loadJsonLS(FAV_STORAGE_KEY, []);
let checkoutIdempotencyKey = null;
let ordersRenderSeq = 0;
let pendingBackgroundRender = false;
let lastNotifIdSeen = null;
let syncedProfileAddressUid = null;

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

function resetCheckoutIdempotencyKey() { checkoutIdempotencyKey = null; }
function getCheckoutIdempotencyKey() {
  if (!checkoutIdempotencyKey) {
    const rand = typeof crypto !== 'undefined' && crypto.getRandomValues
      ? Array.from(crypto.getRandomValues(new Uint8Array(6))).map((b) => b.toString(16).padStart(2, '0')).join('')
      : Math.random().toString(36).slice(2, 10);
    checkoutIdempotencyKey = `idem_${Date.now().toString(36)}_${rand}`;
  }
  return checkoutIdempotencyKey;
}

function safeImageUrl(url) {
  const raw = String(url || '').trim();
  if (!raw || /[\s"'()<>\\]/.test(raw)) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^\/assets\/[A-Za-z0-9_./-]+$/.test(raw) && !raw.includes('..') && !raw.startsWith('//')) return raw;
  return '';
}

function attachImageErrorGuards(container) {
  if (!container) return;
  container.querySelectorAll('img[data-hide-on-error]').forEach((img) => {
    img.addEventListener('error', () => { img.style.display = 'none'; }, { once: true });
  });
}

const splash = document.getElementById('splash-screen');
if (splash) {
  const hideSplash = () => splash.classList.add('fade-out');
  document.getElementById('splash-skip-btn')?.addEventListener('click', hideSplash);
  if (sessionStorage.getItem('sw_splashed')) hideSplash();
  else { sessionStorage.setItem('sw_splashed', '1'); setTimeout(hideSplash, 400); }
}

function renderHeaderActions() {
  const slot = document.getElementById('header-actions');
  if (!slot) return;
  const unread = (appState?.notifications || []).filter((n) => !n.read).length;
  const walletBal = Number(appState?.customerProfile?.walletBalancePaise || 0);
  slot.innerHTML = `
    ${!currentUser.isGuest ? `<span class="stat-pill" title="Swadzy Wallet">&#128179; ${formatINR(walletBal)}</span>` : ''}
    ${!currentUser.isGuest ? `<button class="btn btn-sm btn-secondary notif-btn" id="btn-notifs" aria-label="Notifications">&#128276;${unread ? `<span class="notif-dot">${unread}</span>` : ''}</button>` : ''}
    <button class="btn btn-sm btn-outline" id="btn-auth">${escapeHtml(currentUser.displayName || 'Sign In')}</button>
  `;
  slot.querySelector('#btn-auth').addEventListener('click', () => {
    openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(true); });
  });
  slot.querySelector('#btn-notifs')?.addEventListener('click', () => {
    openNotificationsModal(appState?.notifications || [], () => renderHeaderActions());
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

function addToCart(item, variantName = null, addOnNames = [], qtyToAdd = 1) {
  if (cart.length && cart[0].restaurantId !== item.restaurantId) {
    if (!confirm('Your cart has items from another restaurant. Clear cart and add this item?')) return;
    cart = [];
    appliedCoupon = null;
  }
  const vObj = (item.variants || []).find((v) => v.name === variantName);
  const addOns = addOnNames.map((n) => (item.addOns || []).find((a) => a.name === n)).filter(Boolean);
  const unitPricePaise = Math.max(0, Number(item.pricePaise || 0) - Number(item.discountPaise || 0) + Number(vObj?.priceDeltaPaise || 0) + addOns.reduce((s, a) => s + Number(a.pricePaise || 0), 0));
  const key = `${item.itemId}|${variantName || ''}|${addOnNames.slice().sort().join(',')}`;
  const existing = cart.find((c) => c.key === key);
  if (existing) existing.quantity = Math.min(50, existing.quantity + qtyToAdd);
  else cart.push({ key, itemId: item.itemId, restaurantId: item.restaurantId, title: item.title, veg: item.veg, unitPricePaise, quantity: Math.min(50, qtyToAdd), variantName, addOnNames });
  persistCart();
  resetCheckoutIdempotencyKey();
  showToast(`Added ${item.title} to cart`, 'success');
  render(true);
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
    const addOnNames = (snap.selectedAddOns || []).map((a) => a.name).filter(Boolean);
    const vObj = (live.variants || []).find((v) => v.name === vName);
    const addOns = addOnNames.map((n) => (live.addOns || []).find((a) => a.name === n)).filter(Boolean);
    const unitPricePaise = Math.max(0, Number(live.pricePaise || 0) - Number(live.discountPaise || 0) + Number(vObj?.priceDeltaPaise || 0) + addOns.reduce((s, a) => s + Number(a.pricePaise || 0), 0));
    nextCart.push({
      key: `${live.itemId}|${vName || ''}|${addOnNames.slice().sort().join(',')}`,
      itemId: live.itemId, restaurantId: live.restaurantId, title: live.title, veg: live.veg,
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

function openCustomizeModal(item) {
  const b = document.createElement('div');
  b.className = 'modal-backdrop';
  const variantsHtml = (item.variants || []).length ? `
    <div class="form-group"><label>Choose Variant</label>
      ${item.variants.map((v, idx) => `<label style="display:flex;justify-content:space-between;padding:8px;border:1px solid var(--border-color);border-radius:8px;margin-bottom:6px;cursor:pointer">
        <span><input type="radio" name="variant" value="${escapeHtml(v.name)}" ${idx === 0 ? 'checked' : ''}/> ${escapeHtml(v.name)}</span>
        <strong>+${formatINR(v.priceDeltaPaise)}</strong></label>`).join('')}
    </div>` : '';
  const addOnsHtml = (item.addOns || []).length ? `
    <div class="form-group"><label>Optional Add-Ons</label>
      ${item.addOns.map((a) => `<label style="display:flex;justify-content:space-between;padding:8px;border:1px solid var(--border-color);border-radius:8px;margin-bottom:6px;cursor:pointer">
        <span><input type="checkbox" name="addon" value="${escapeHtml(a.name)}"/> ${escapeHtml(a.name)}</span>
        <strong>+${formatINR(a.pricePaise)}</strong></label>`).join('')}
    </div>` : '';

  const computeCurrentUnit = () => {
    const vName = b.querySelector('input[name="variant"]:checked')?.value || null;
    const vObj = (item.variants || []).find((v) => v.name === vName);
    const selectedAddOnNames = Array.from(b.querySelectorAll('input[name="addon"]:checked')).map((x) => x.value);
    const addOnTotal = selectedAddOnNames
      .map((n) => (item.addOns || []).find((a) => a.name === n))
      .filter(Boolean)
      .reduce((s, a) => s + Number(a.pricePaise || 0), 0);
    return Math.max(0, Number(item.pricePaise || 0) - Number(item.discountPaise || 0) + Number(vObj?.priceDeltaPaise || 0) + addOnTotal);
  };

  b.innerHTML = `<div class="modal-dialog"><div class="modal-header"><h3>Customize ${escapeHtml(item.title)}</h3><button class="modal-close" data-c>&times;</button></div>
    <p style="margin:0 0 14px;color:var(--text-secondary);font-size:0.9rem">${escapeHtml(item.description || '')}</p>
    <form id="cust-form">${variantsHtml}${addOnsHtml}
      <button type="submit" id="cust-add-btn" class="btn btn-primary btn-block">Add to Cart • ${formatINR(item.pricePaise - (item.discountPaise || 0))}</button>
    </form></div>`;

  const updateBtnPrice = () => {
    const btn = b.querySelector('#cust-add-btn');
    if (btn) btn.textContent = `Add to Cart • ${formatINR(computeCurrentUnit())}`;
  };
  b.addEventListener('change', updateBtnPrice);
  updateBtnPrice();

  b.addEventListener('click', (e) => { if (e.target === b || e.target.hasAttribute('data-c')) b.remove(); });
  b.querySelector('#cust-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = b.querySelector('input[name="variant"]:checked')?.value || null;
    const adds = Array.from(b.querySelectorAll('input[name="addon"]:checked')).map((x) => x.value);
    addToCart(item, v, adds);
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
  const slot = document.getElementById('sticky-cart-slot');
  if (!slot) return;
  if (!cart.length || activeTab === 'cart') { slot.innerHTML = ''; return; }
  const count = cart.reduce((s, c) => s + c.quantity, 0);
  const sub = cart.reduce((s, c) => s + c.unitPricePaise * c.quantity, 0);
  slot.innerHTML = `<div class="sticky-cart-bar" id="go-cart-bar">
    <div><strong>${count} item${count > 1 ? 's' : ''}</strong> • ${formatINR(sub)}</div>
    <div style="font-weight:800">View Cart &amp; Checkout &rarr;</div>
  </div>`;
  slot.querySelector('#go-cart-bar').addEventListener('click', () => { activeTab = 'cart'; syncNav(); render(true); });
}

function syncNav() {
  document.querySelectorAll('.mobile-bottom-nav button').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === activeTab);
  });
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
    if (maxPriceFilter > 0 && !restItems.some((m) => Math.max(0, Number(m.pricePaise || 0) - Number(m.discountPaise || 0)) <= maxPriceFilter)) return false;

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
  if (!filtered.length) return '<div class="empty-state">No matching restaurants or dishes found. Try adjusting filters.</div>';
  const favs = new Set(getActiveFavorites());
  const visible = filtered.slice(0, homePageLimit);
  return visible.map((r) => {
    const safeUrl = safeImageUrl(r.bannerUrl || r.imageUrl);
    const safeLogo = safeImageUrl(r.logoUrl);
    const isFav = favs.has(r.restaurantId);
    return `
      <article class="rest-card" data-rest="${escapeHtml(r.restaurantId)}">
        <div class="rest-cover" style="${safeUrl ? `background:linear-gradient(180deg,rgba(42,6,6,0.22),rgba(42,6,6,0.88)),url('${escapeHtml(safeUrl)}') center/cover` : ''}">
          <button type="button" class="fav-btn ${isFav ? 'active' : ''}" data-fav="${escapeHtml(r.restaurantId)}" aria-label="Toggle Favourite">${isFav ? '&#9829;' : '&#9825;'}</button>
          <span class="rest-cover-badge">&#9733; ${escapeHtml(r.ratingAvg || '4.5')}</span>
          ${r.featured ? '<span class="featured-ribbon">Featured</span>' : ''}
          <div class="rest-cover-brand">
            ${safeLogo ? `<img class="rest-logo-sm" src="${escapeHtml(safeLogo)}" alt="${escapeHtml(r.name)} logo" loading="lazy" data-hide-on-error="1" />` : ''}
            <div>
              <strong style="font-size:1.05rem">${escapeHtml(r.name)}</strong>
              <div style="font-size:0.78rem;opacity:0.9">${escapeHtml((r.cuisines || []).join(' • '))}</div>
            </div>
          </div>
        </div>
        <div class="rest-body">
          <div style="font-size:0.84rem;color:var(--text-secondary)">${escapeHtml(r.description || '')}</div>
          <div class="rest-meta">
            <span>${r.defaultPrepMins || 20}-${(r.defaultPrepMins || 20) + 12} mins</span>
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
    activeTab = 'restaurant';
    render(true);
  }));
}

function renderHome(root) {
  const approved = (appState.restaurants || []).filter((r) => r.approvalStatus === 'approved' && r.suspended !== true);
  const customCats = (appState.categories || []).filter((c) => c.active !== false).map((c) => c.name);
  const cuisines = ['All', ...new Set([...customCats, ...approved.flatMap((r) => r.cuisines || [])])];
  const filtered = getFilteredRestaurants();
  const activeCoupons = (appState.coupons || []).filter((c) => c.active);

  root.innerHTML = `
    <section class="hero-banner">
      <div>
        <h1>Craving something delicious?</h1>
        <p>Delivering to <strong>${escapeHtml(deliveryAddress.line1)}</strong></p>
        <div class="search-bar-wrap">
          <input id="home-search" type="search" placeholder="Search restaurants, dishes, biryani, pizza..." value="${escapeHtml(searchQuery)}" />
          <button class="btn btn-primary btn-sm" id="btn-gps-home">Use GPS</button>
        </div>
      </div>
      <div style="text-align:center">
        <img src="/assets/logo/swadzy-logo.png" alt="Swadzy" loading="lazy" style="width:120px;margin:0 auto;background:#FFF;padding:10px;border-radius:22px" />
      </div>
    </section>

    ${(appState.banners || []).filter((b) => b.active).length ? `
    <section class="grid-2" style="margin-bottom:16px">
      ${(appState.banners || []).filter((b) => b.active).map((b) => `
        <div class="promo-card">
          <h4>${escapeHtml(b.title)}</h4>
          <p>${escapeHtml(b.subtitle)}</p>
        </div>`).join('')}
    </section>` : ''}

    ${activeCoupons.length ? `
    <div style="display:flex;gap:8px;overflow-x:auto;padding-bottom:8px;margin-bottom:8px">
      ${activeCoupons.slice(0, 6).map((c) => `<span class="badge badge-orange">Code: <strong>${escapeHtml(c.code)}</strong> (${c.discountType === 'PERCENT' ? `${c.discountValue}% OFF` : `${formatINR(c.discountValue)} OFF`})</span>`).join('')}
    </div>` : ''}

    <div class="chip-row">
      ${cuisines.map((c) => `<button class="chip ${selectedCuisine === c ? 'active' : ''}" data-cuisine="${escapeHtml(c)}">${escapeHtml(c)}</button>`).join('')}
    </div>

    <div class="filter-bar">
      <label class="chip ${vegOnly ? 'active' : ''}" style="display:inline-flex;align-items:center;gap:6px"><input type="checkbox" id="flt-veg" ${vegOnly ? 'checked' : ''} style="margin:0" /> Pure Veg</label>
      <button type="button" class="chip ${onlyFavorites ? 'active' : ''}" id="flt-fav">&#9829; Favourites</button>
      <select class="select" id="flt-rating" aria-label="Minimum Rating">
        <option value="0" ${minRatingFilter === 0 ? 'selected' : ''}>Any Rating</option>
        <option value="4" ${minRatingFilter === 4 ? 'selected' : ''}>4.0+ Stars</option>
        <option value="4.5" ${minRatingFilter === 4.5 ? 'selected' : ''}>4.5+ Stars</option>
      </select>
      <select class="select" id="flt-price" aria-label="Dish Price Filter">
        <option value="0" ${maxPriceFilter === 0 ? 'selected' : ''}>Any Price</option>
        <option value="15000" ${maxPriceFilter === 15000 ? 'selected' : ''}>Dishes under ₹150</option>
        <option value="25000" ${maxPriceFilter === 25000 ? 'selected' : ''}>Dishes under ₹250</option>
        <option value="40000" ${maxPriceFilter === 40000 ? 'selected' : ''}>Dishes under ₹400</option>
      </select>
    </div>

    <div style="display:flex;align-items:center;justify-content:space-between;margin:10px 0 14px;flex-wrap:wrap;gap:8px">
      <h2 style="margin:0;font-size:1.25rem">Restaurants Near You (<span id="home-rest-count">${filtered.length}</span>)</h2>
      <button class="btn btn-sm btn-secondary" id="btn-open-orders">My Orders (${(appState.orders || []).length})</button>
    </div>

    <div class="grid-3" id="home-rest-grid">
      ${renderRestaurantCardsHtml(filtered)}
    </div>
    ${filtered.length > homePageLimit ? `<div style="text-align:center;margin-top:16px"><button class="btn btn-outline" id="btn-load-more">Load More Restaurants</button></div>` : ''}
  `;

  root.querySelector('#home-search').addEventListener('input', (e) => {
    searchQuery = e.target.value;
    const nextFiltered = getFilteredRestaurants();
    const grid = root.querySelector('#home-rest-grid');
    const cnt = root.querySelector('#home-rest-count');
    if (cnt) cnt.textContent = String(nextFiltered.length);
    if (grid) { grid.innerHTML = renderRestaurantCardsHtml(nextFiltered); bindRestaurantCardClicks(grid); }
  });
  root.querySelector('#flt-veg').addEventListener('change', (e) => { vegOnly = e.target.checked; render(true); });
  root.querySelector('#flt-fav').addEventListener('click', () => { onlyFavorites = !onlyFavorites; render(true); });
  root.querySelector('#flt-rating').addEventListener('change', (e) => { minRatingFilter = Number(e.target.value); render(true); });
  root.querySelector('#flt-price').addEventListener('change', (e) => { maxPriceFilter = Number(e.target.value); render(true); });
  root.querySelector('#btn-load-more')?.addEventListener('click', () => { homePageLimit += 12; render(true); });
  root.querySelector('#btn-open-orders').addEventListener('click', () => { activeTab = 'orders'; syncNav(); render(true); });
  root.querySelector('#btn-gps-home').addEventListener('click', async () => {
    try {
      const pos = await requestBrowserGps();
      deliveryAddress.lat = pos.lat; deliveryAddress.lng = pos.lng; deliveryAddress.locationConsent = true;
      showToast(`GPS captured (±${pos.accuracyMeters}m)`, 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });
  root.querySelectorAll('[data-cuisine]').forEach((el) => el.addEventListener('click', () => { selectedCuisine = el.dataset.cuisine; render(true); }));
  bindRestaurantCardClicks(root);
}

function renderRestaurantMenu(root) {
  const rest = (appState.restaurants || []).find((r) => r.restaurantId === selectedRestaurantId);
  if (!rest) { activeTab = 'home'; return render(true); }
  const items = (appState.menuItems || []).filter((m) => m.restaurantId === rest.restaurantId && (!vegOnly || m.veg));
  const reviews = (appState.reviews || []).filter((rv) => rv.restaurantId === rest.restaurantId);
  const categories = [...new Set(items.map((i) => i.category || 'Menu'))];
  const isFav = getActiveFavorites().includes(rest.restaurantId);

  root.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
      <button class="btn btn-sm btn-outline" id="btn-back-home">&larr; Back to Restaurants</button>
      <button class="btn btn-sm ${isFav ? 'btn-primary' : 'btn-outline'}" id="btn-menu-fav">${isFav ? '&#9829; Favourited' : '&#9825; Add Favourite'}</button>
    </div>
    ${safeImageUrl(rest.bannerUrl || rest.imageUrl) ? `<div class="rest-detail-banner"><img src="${escapeHtml(safeImageUrl(rest.bannerUrl || rest.imageUrl))}" alt="${escapeHtml(rest.name)} banner" loading="lazy" data-hide-on-error="1" /></div>` : ''}
    <div class="card" style="margin-bottom:16px">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap">
        <div style="display:flex;gap:12px;align-items:flex-start">
          ${safeImageUrl(rest.logoUrl) ? `<img class="rest-logo-lg" src="${escapeHtml(safeImageUrl(rest.logoUrl))}" alt="${escapeHtml(rest.name)} logo" loading="lazy" data-hide-on-error="1" />` : ''}
          <div>
          <h2 style="margin:0 0 4px">${escapeHtml(rest.name)}</h2>
          <div style="color:var(--text-secondary);font-size:0.9rem">${escapeHtml((rest.cuisines || []).join(' • '))} • ${escapeHtml(rest.address)}${rest.phone ? ` • 📞 ${escapeHtml(rest.phone)}` : ''}</div>
          <div style="font-size:0.84rem;margin-top:6px">Min Order: <strong>${formatINR(rest.minimumOrderPaise)}</strong> • Delivery: <strong>${formatINR(rest.deliveryFeePaise)}</strong> • Radius: ${escapeHtml(rest.deliveryRadiusKm || 10)} km • Hours: ${escapeHtml(rest.openingHours)}</div>
          </div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="badge ${rest.isOpen ? 'badge-success' : 'badge-danger'}">${rest.isOpen ? 'Open Now' : 'Currently Closed'}</span>
          <span class="badge badge-success">&#9733; ${escapeHtml(rest.ratingAvg || '4.5')} (${rest.ratingCount || 0})</span>
          <label style="font-size:0.85rem;font-weight:600;cursor:pointer"><input type="checkbox" id="veg-toggle" ${vegOnly ? 'checked' : ''}/> Veg Only</label>
        </div>
      </div>
    </div>

    ${categories.length ? categories.map((cat) => `
      <h3 style="margin:18px 0 10px">${escapeHtml(cat)}</h3>
      <div class="grid-2">
        ${items.filter((i) => (i.category || 'Menu') === cat).map((it) => {
          const thumb = safeImageUrl(it.imageUrl);
          return `
          <div class="menu-item-card">
            <div style="display:flex;gap:12px;align-items:flex-start">
              ${thumb ? `<img class="menu-thumb" src="${escapeHtml(thumb)}" alt="${escapeHtml(it.title)}" loading="lazy" data-hide-on-error="1" />` : ''}
              <div>
                <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
                  <span class="diet-mark ${it.veg ? 'veg' : 'nonveg'}"></span>
                  <strong>${escapeHtml(it.title)}</strong>
                </div>
                <div style="font-size:0.84rem;color:var(--text-secondary);margin-bottom:6px">${escapeHtml(it.description || '')}</div>
                <div style="font-weight:800;color:var(--brand-burgundy)">${formatINR(it.pricePaise - (it.discountPaise || 0))} ${it.discountPaise ? `<span style="text-decoration:line-through;color:var(--text-muted);font-weight:500;font-size:0.82rem">${formatINR(it.pricePaise)}</span>` : ''}</div>
              </div>
            </div>
            <div>
              ${!rest.isOpen
                ? `<span class="badge badge-danger">Closed</span>`
                : (it.availability && (it.stock === undefined || it.stock > 0)
                  ? `<button class="btn btn-sm btn-primary" data-add="${escapeHtml(it.itemId)}">Add +</button>`
                  : `<span class="badge badge-danger">Out of Stock</span>`)}
            </div>
          </div>`;
        }).join('')}
      </div>`).join('') : '<div class="empty-state">No dishes match this filter.</div>'}

    <h3 style="margin-top:24px">Customer Reviews (${reviews.length})</h3>
    <div class="grid-2">
      ${reviews.length ? reviews.map((rv) => `<div class="card"><strong>${escapeHtml(rv.customerName)}</strong> • <span class="badge badge-orange">&#9733; ${rv.rating}</span><p style="margin:6px 0 0;font-size:0.88rem">${escapeHtml(rv.comment)}</p></div>`).join('') : '<div class="empty-state">No reviews yet.</div>'}
    </div>
  `;
  attachImageErrorGuards(root);
  root.querySelector('#btn-back-home').addEventListener('click', () => { activeTab = 'home'; render(true); });
  root.querySelector('#btn-menu-fav').addEventListener('click', () => toggleFavorite(rest.restaurantId));
  root.querySelector('#veg-toggle').addEventListener('change', (e) => { vegOnly = e.target.checked; render(true); });
  root.querySelectorAll('[data-add]').forEach((btn) => btn.addEventListener('click', () => {
    const it = items.find((x) => x.itemId === btn.dataset.add);
    if (!it) return;
    if ((it.variants && it.variants.length > 0) || (it.addOns && it.addOns.length > 0)) openCustomizeModal(it);
    else addToCart(it);
  }));
}

function renderCart(root) {
  if (!cart.length) {
    root.innerHTML = `<div class="empty-state"><h3>Your Swadzy cart is empty</h3><p>Explore restaurants and add delicious dishes.</p><button class="btn btn-primary" id="btn-browse">Browse Restaurants</button></div>`;
    root.querySelector('#btn-browse').addEventListener('click', () => { activeTab = 'home'; syncNav(); render(true); });
    return;
  }
  const rest = (appState.restaurants || []).find((r) => r.restaurantId === cart[0].restaurantId);
  const restAvailable = Boolean(rest && rest.isOpen && rest.approvalStatus === 'approved' && rest.suspended !== true);
  // Sync displayed cart prices with latest live catalog
  const liveMenuById = new Map((appState.menuItems || []).map((m) => [m.itemId, m]));
  let priceSynced = false;
  cart.forEach((c) => {
    const live = liveMenuById.get(c.itemId);
    if (!live) return;
    const vObj = (live.variants || []).find((v) => v.name === c.variantName);
    const addOns = (c.addOnNames || []).map((n) => (live.addOns || []).find((a) => a.name === n)).filter(Boolean);
    const freshUnit = Math.max(0, Number(live.pricePaise || 0) - Number(live.discountPaise || 0) + Number(vObj?.priceDeltaPaise || 0) + addOns.reduce((s, a) => s + Number(a.pricePaise || 0), 0));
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

  root.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px">
      <h2 style="margin:0">Checkout — ${escapeHtml(safeRest.name || 'Restaurant')}</h2>
      <button type="button" class="btn btn-sm btn-outline" id="btn-clear-cart">Clear Cart</button>
    </div>
    ${!restAvailable ? `<div class="card" style="background:var(--danger-bg);color:var(--danger);border-color:var(--danger);margin-bottom:14px"><strong>Restaurant Unavailable:</strong> ${escapeHtml(safeRest.name || 'This restaurant')} is currently closed or unavailable. You can clear your cart or wait until it opens.</div>` : ''}
    <div class="grid-2">
      <div class="card">
        <h3 style="margin-top:0">Order Items</h3>
        ${cart.map((c, idx) => `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid var(--border-color)">
            <div>
              <strong>${escapeHtml(c.title)}</strong>
              <div style="font-size:0.78rem;color:var(--text-secondary)">${c.variantName ? escapeHtml(c.variantName) : ''} ${c.addOnNames?.length ? '+ ' + escapeHtml(c.addOnNames.join(', ')) : ''}</div>
            </div>
            <div style="display:flex;align-items:center;gap:10px">
              <div class="qty-control">
                <button type="button" data-dec="${idx}">-</button><span>${c.quantity}</span><button type="button" data-inc="${idx}">+</button>
              </div>
              <strong>${formatINR(c.unitPricePaise * c.quantity)}</strong>
            </div>
          </div>`).join('')}

        <div style="display:flex;gap:8px;margin-top:14px">
          <input class="input" id="coupon-input" placeholder="Coupon code (e.g. SWADZY20)" value="${escapeHtml(appliedCoupon?.code || '')}" />
          <button type="button" class="btn btn-secondary" id="btn-apply-coupon">Apply</button>
          ${appliedCoupon ? `<button type="button" class="btn btn-outline btn-sm" id="btn-remove-coupon">Remove</button>` : ''}
        </div>
        ${walletBal > 0 ? `
        <label style="display:flex;align-items:center;gap:8px;margin-top:12px;font-size:0.9rem;cursor:pointer">
          <input type="checkbox" id="chk-use-wallet" ${useWallet ? 'checked' : ''} />
          Apply Swadzy Wallet Balance (Available: <strong>${formatINR(walletBal)}</strong>)
        </label>` : ''}
        ${belowMin ? `<div class="badge badge-warning" style="margin-top:10px;width:100%;padding:8px 10px">Add ${formatINR(minOrderPaise - subtotal)} more to meet minimum order (${formatINR(minOrderPaise)}).</div>` : ''}
        <div style="margin-top:14px;font-size:0.9rem;display:flex;flex-direction:column;gap:6px">
          <div style="display:flex;justify-content:space-between"><span>Item Subtotal</span><span>${formatINR(subtotal)}</span></div>
          ${discount ? `<div style="display:flex;justify-content:space-between;color:var(--success)"><span>Coupon (${escapeHtml(appliedCoupon.code)})</span><span>-${formatINR(discount)}</span></div>` : ''}
          <div style="display:flex;justify-content:space-between"><span>Delivery Fee (est.)</span><span>${formatINR(deliveryFee)}</span></div>
          <div style="display:flex;justify-content:space-between"><span>Platform Fee</span><span>${formatINR(platformFee)}</span></div>
          <div style="display:flex;justify-content:space-between"><span>GST &amp; Taxes (${(taxBps / 100).toFixed(1)}%)</span><span>${formatINR(tax)}</span></div>
          ${walletApplied ? `<div style="display:flex;justify-content:space-between;color:var(--success)"><span>Swadzy Wallet</span><span>-${formatINR(walletApplied)}</span></div>` : ''}
          <div style="display:flex;justify-content:space-between;font-size:1.1rem;font-weight:800;border-top:1px solid var(--border-color);padding-top:8px"><span>To Pay</span><span>${formatINR(total)}</span></div>
          <span style="font-size:0.75rem;color:var(--text-secondary)">Final distance surcharge &amp; peak-hour fees (if active) are computed authoritatively on the server.</span>
        </div>
      </div>

      <form class="card" id="checkout-form">
        <h3 style="margin-top:0">Delivery Address &amp; Payment</h3>
        ${savedAddrs.length ? `
        <div class="form-group">
          <label>Saved Addresses</label>
          <select class="select" id="saved-addr-select">
            ${savedAddrs.map((a) => `<option value="${escapeHtml(a.id)}" ${a.id === selectedAddressId ? 'selected' : ''}>${escapeHtml(a.label)} — ${escapeHtml(a.line1)}</option>`).join('')}
          </select>
        </div>` : ''}
        <div class="form-group"><label>Delivery Address *</label><input class="input" name="line1" required minlength="3" value="${escapeHtml(deliveryAddress.line1)}" /></div>
        <div class="form-group"><label>Landmark</label><input class="input" name="landmark" value="${escapeHtml(deliveryAddress.landmark || '')}" /></div>
        <div class="form-group"><label>Cooking / Delivery Instructions</label><input class="input" name="instructions" maxlength="300" placeholder="e.g. Ring bell once, less spicy" /></div>
        <div class="form-group">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
            <input type="checkbox" id="gps-consent-chk" ${deliveryAddress.locationConsent ? 'checked' : ''} />
            Share my GPS location with assigned rider
          </label>
          <button type="button" class="btn btn-sm btn-outline" id="btn-cap-gps" style="margin-top:6px">Capture Current GPS</button>
        </div>
        <div class="form-group">
          <label>Payment Method</label>
          <select class="select" name="paymentMethod">
            <option value="COD" selected>Cash on Delivery (COD)</option>
            <option value="RAZORPAY" ${paymentConfig.razorpayEnabled ? '' : 'disabled'}>${paymentConfig.razorpayEnabled ? 'Online Payment (Razorpay UPI / Cards)' : 'Online Payment (Not Configured — Unavailable)'}</option>
          </select>
          ${!paymentConfig.razorpayEnabled ? `<span style="font-size:0.78rem;color:var(--text-secondary)">Razorpay credentials are not yet configured on the Worker. COD is active.</span>` : ''}
        </div>
        <button type="submit" id="btn-place-order" class="btn btn-primary btn-block" ${belowMin || !restAvailable ? 'disabled' : ''}>${!restAvailable ? 'Restaurant Currently Closed' : `Place Order • ${formatINR(total)}`}</button>
      </form>
    </div>
  `;

  root.querySelector('#saved-addr-select')?.addEventListener('change', (e) => {
    const found = savedAddrs.find((a) => a.id === e.target.value);
    if (found) {
      selectedAddressId = found.id;
      deliveryAddress = { ...found, locationConsent: deliveryAddress.locationConsent };
      render(true);
    }
  });
  root.querySelector('#chk-use-wallet')?.addEventListener('change', (e) => {
    useWallet = e.target.checked;
    resetCheckoutIdempotencyKey();
    render(true);
  });
  root.querySelectorAll('[data-inc]').forEach((b) => b.addEventListener('click', () => {
    cart[Number(b.dataset.inc)].quantity = Math.min(50, cart[Number(b.dataset.inc)].quantity + 1);
    persistCart(); resetCheckoutIdempotencyKey(); render(true);
  }));
  root.querySelectorAll('[data-dec]').forEach((b) => b.addEventListener('click', () => {
    const idx = Number(b.dataset.dec);
    if (cart[idx].quantity > 1) cart[idx].quantity--; else cart.splice(idx, 1);
    persistCart(); resetCheckoutIdempotencyKey(); render(true);
  }));
  root.querySelector('#btn-clear-cart')?.addEventListener('click', async () => {
    if (!(await confirmDialog('Clear Cart?', 'Remove all items from your cart?', 'Clear Cart'))) return;
    cart = []; appliedCoupon = null; useWallet = false; persistCart(); resetCheckoutIdempotencyKey();
    showToast('Cart cleared.', 'info'); render(true);
  });
  root.querySelector('#btn-remove-coupon')?.addEventListener('click', () => {
    appliedCoupon = null; resetCheckoutIdempotencyKey();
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
  root.querySelector('#btn-cap-gps').addEventListener('click', async () => {
    try {
      const p = await requestBrowserGps();
      deliveryAddress.lat = p.lat; deliveryAddress.lng = p.lng; deliveryAddress.locationConsent = true;
      root.querySelector('#gps-consent-chk').checked = true;
      showToast(`GPS saved (±${p.accuracyMeters}m)`, 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });
  root.querySelector('#checkout-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (SwadzyAPI.isLive && (!currentUser || currentUser.isGuest || !currentUser.uid)) {
      showToast('Please Sign In or Create Account to place your order.', 'info');
      openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(true); });
      return;
    }
    const f = e.target;
    const submitBtn = root.querySelector('#btn-place-order');
    if (submitBtn.disabled) return;
    deliveryAddress.line1 = f.line1.value.trim();
    deliveryAddress.landmark = f.landmark.value.trim();
    deliveryAddress.locationConsent = root.querySelector('#gps-consent-chk').checked;

    const origText = submitBtn.textContent;
    submitBtn.disabled = true; submitBtn.textContent = 'Placing Order...';
    try {
      const payload = {
        idempotencyKey: getCheckoutIdempotencyKey(),
        restaurantId: cart[0].restaurantId,
        items: cart.map((c) => ({ itemId: c.itemId, quantity: c.quantity, variantName: c.variantName, addOnNames: c.addOnNames })),
        deliveryAddress,
        customerInstructions: f.instructions.value.trim(),
        couponCode: appliedCoupon?.code || null,
        useWallet,
        paymentMethod: f.paymentMethod.value
      };
      const res = SwadzyAPI.isLive
        ? await workerApi('/api/orders/create', payload)
        : await SwadzyAPI.createOrder({ ...payload, customerUid: currentUser.uid, customerName: currentUser.displayName });
      if (SwadzyAPI.isLive && res.paymentMethod === 'RAZORPAY' && Number(res.totalPaise || 0) > 0) {
        submitBtn.textContent = 'Opening Razorpay...';
        await launchRazorpayCheckout(res.orderId, currentUser);
      }
      cart = []; appliedCoupon = null; useWallet = false; persistCart(); resetCheckoutIdempotencyKey();
      showToast(`Order #${res.orderId} confirmed! Total: ${formatINR(res.totalPaise)}`, 'success');
      activeTab = 'orders'; syncNav(); render(true);
    } catch (err) {
      showToast(err.message || 'Failed to place order', 'error');
      submitBtn.disabled = false; submitBtn.textContent = origText;
    }
  });
}

async function renderOrders(root) {
  const seq = ++ordersRenderSeq;
  if (SwadzyAPI.isLive && (!currentUser || currentUser.isGuest || !currentUser.uid)) {
    root.innerHTML = `<div class="empty-state"><h3>Sign In to View Your Orders</h3><p>Sign in to track live deliveries and order history.</p><button class="btn btn-primary" id="btn-ord-signin">Sign In / Create Account</button></div>`;
    root.querySelector('#btn-ord-signin').addEventListener('click', () => openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(true); }));
    return;
  }
  const orders = (appState.orders || []).filter((o) => o.customerUid === currentUser.uid || !SwadzyAPI.isLive);
  if (!orders.length) {
    root.innerHTML = `<div class="empty-state"><h3>No orders yet</h3><p>Place your first Swadzy order to track it live here.</p><button class="btn btn-primary" id="btn-go-h">Explore Food</button></div>`;
    root.querySelector('#btn-go-h').addEventListener('click', () => { activeTab = 'home'; syncNav(); render(true); });
    return;
  }

  const cards = await Promise.all(orders.map(async (o) => {
    const loc = appState.riderLocations?.[o.orderId];
    let trackingHtml = '';
    if (loc && loc.active) {
      const eta = await computeDistanceAndEta({ lat: loc.lat, lng: loc.lng }, o.deliveryAddressSnapshot);
      const stale = isLocationStale(loc.timestampMs);
      trackingHtml = `<div class="card" style="background:var(--info-bg);border-color:var(--info);margin:10px 0">
        <strong>Live Rider Tracking:</strong> ${escapeHtml(eta.label)}<br/>
        <span style="font-size:0.8rem">Updated ${formatTimeAgo(loc.timestampMs)} ${stale ? '(Location may be stale)' : '• Active'}</span>
      </div>`;
    }
    const stepIdx = ORDER_STEPS.findIndex((s) => s.key === o.orderStatus);
    return `
      <div class="card" style="margin-bottom:14px">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
          <div><strong>#${escapeHtml(o.orderId)}</strong> • ${escapeHtml(o.restaurantName)} <span style="font-size:0.78rem;color:var(--text-secondary)">(${formatTimeAgo(o.createdAt)})</span></div>
          <span class="badge ${statusBadgeClass(o.orderStatus)}">${escapeHtml(STATUS_LABELS[o.orderStatus] || o.orderStatus)}</span>
        </div>
        <div style="font-size:0.85rem;color:var(--text-secondary);margin:6px 0">
          ${(o.itemSnapshots || []).map((i) => `${i.quantity}x ${escapeHtml(i.title)}`).join(', ')} • <strong>${formatINR(o.totalPaise)}</strong> (${escapeHtml(o.paymentMethod)} / ${escapeHtml(o.paymentStatus)})
        </div>
        ${o.delayNote ? `<div class="badge badge-warning" style="margin:4px 0">Kitchen Update: ${escapeHtml(o.delayNote)}</div>` : ''}
        ${['RIDER_ASSIGNED','PICKED_UP','OUT_FOR_DELIVERY'].includes(o.orderStatus) ? `<div class="badge badge-warning" style="margin:6px 0">Customer Delivery OTP: <strong>${escapeHtml(o.deliveryOtp)}</strong> (Share only at doorstep)</div>` : ''}
        ${trackingHtml}
        <div class="timeline">
          ${ORDER_STEPS.map((st, i) => `<div class="timeline-step ${i < stepIdx ? 'done' : i === stepIdx ? 'current' : ''}">${i <= stepIdx ? '&#10003;' : '&#9675;'} ${st.label}</div>`).join('')}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          ${['PLACED','ACCEPTED','PAYMENT_PENDING'].includes(o.orderStatus) ? `<button class="btn btn-sm btn-danger" data-cancel="${escapeHtml(o.orderId)}">Cancel Order</button>` : ''}
          ${o.orderStatus === 'DELIVERED' ? `<button class="btn btn-sm btn-secondary" data-review="${escapeHtml(o.orderId)}">Rate Order</button>` : ''}
          <button class="btn btn-sm btn-outline" data-reorder="${escapeHtml(o.orderId)}">&#8635; Reorder</button>
        </div>
      </div>`;
  }));

  if (seq !== ordersRenderSeq || activeTab !== 'orders') return;
  root.innerHTML = `<h2 style="margin-top:0">Your Orders &amp; Live Tracking</h2>${cards.join('')}`;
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
    const o = orders.find((x) => x.orderId === b.dataset.reorder);
    if (o) reorderPreviousOrder(o);
  }));
}

function renderProfile(root) {
  const savedAddrs = getSavedAddresses();
  const walletBal = Number(appState.customerProfile?.walletBalancePaise || 0);
  const ledger = appState.walletLedger || [];
  const accountHtml = (!currentUser || currentUser.isGuest) ? `
        <h3 style="margin-top:0">Guest Account</h3>
        <p style="color:var(--text-secondary)">Sign in or create an account to save addresses, earn wallet refunds, and track orders.</p>
        <button class="btn btn-primary" id="btn-switch-acc">Sign In / Create Account</button>
  ` : `
        <h3 style="margin-top:0">Account &amp; Swadzy Wallet</h3>
        <p><strong>Name:</strong> ${escapeHtml(currentUser.displayName)}<br/>
        <strong>Email:</strong> ${escapeHtml(currentUser.email)}<br/>
        <strong>Wallet Balance:</strong> <span class="badge badge-success">${formatINR(walletBal)}</span></p>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-secondary btn-sm" id="btn-switch-acc">Switch Account</button>
          <button class="btn btn-outline btn-sm" id="btn-signout-acc">Sign Out</button>
        </div>
        ${ledger.length ? `<div style="margin-top:12px;font-size:0.82rem"><strong>Recent Wallet Ledger:</strong>
          ${ledger.slice(0, 5).map((l) => `<div style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border-color)"><span>${escapeHtml(l.reason)}</span><strong style="color:${l.amountPaise >= 0 ? 'var(--success)' : 'var(--danger)'}">${l.amountPaise >= 0 ? '+' : ''}${formatINR(l.amountPaise)}</strong></div>`).join('')}
        </div>` : ''}
  `;

  root.innerHTML = `
    <h2 style="margin-top:0">Profile, Addresses &amp; Support</h2>
    <div class="grid-2" style="margin-bottom:16px">
      <div class="card">${accountHtml}</div>
      <div class="card">
        <h3 style="margin-top:0">Saved Delivery Addresses (${savedAddrs.length})</h3>
        ${savedAddrs.map((a) => `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border-color);gap:8px">
            <div style="font-size:0.86rem"><strong>${escapeHtml(a.label)}</strong>: ${escapeHtml(a.line1)}${a.landmark ? ` (${escapeHtml(a.landmark)})` : ''}</div>
            <button type="button" class="btn btn-sm btn-outline" data-del-addr="${escapeHtml(a.id)}">&times;</button>
          </div>`).join('')}
        <form id="add-addr-form" style="margin-top:12px">
          <div class="grid-2">
            <input class="input" name="label" required placeholder="Label (Home, Office)" />
            <input class="input" name="landmark" placeholder="Landmark" />
          </div>
          <div class="form-group" style="margin-top:8px"><input class="input" name="line1" required minlength="3" placeholder="House no, Street, Area" /></div>
          <button type="submit" class="btn btn-secondary btn-sm">+ Save Address</button>
        </form>
      </div>
    </div>

    <form class="card" id="support-form">
      <h3 style="margin-top:0">Need Help? Raise a Support Ticket / Complaint</h3>
      <div class="form-group"><label>Subject</label><input class="input" name="subject" required minlength="2" maxlength="150" placeholder="e.g. Missing item or refund query" /></div>
      <div class="form-group"><label>Message</label><textarea class="textarea" name="message" rows="3" required minlength="3" maxlength="1500" placeholder="Describe your issue..."></textarea></div>
      <button type="submit" class="btn btn-primary">Submit Ticket</button>
    </form>
  `;

  root.querySelector('#btn-switch-acc').addEventListener('click', () => openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(true); }));
  root.querySelector('#btn-signout-acc')?.addEventListener('click', () => signOutUser((g) => { currentUser = g; syncStaffPortalVisibility(); renderHeaderActions(); render(true); }));
  root.querySelector('#add-addr-form').addEventListener('submit', async (e) => {
    e.preventDefault(); const f = e.target;
    const newAddr = { id: 'addr_' + Date.now().toString(36), label: f.label.value.trim(), line1: f.line1.value.trim(), landmark: f.landmark.value.trim(), lat: deliveryAddress.lat, lng: deliveryAddress.lng };
    const next = [...savedAddrs, newAddr].slice(0, 10);
    localAddresses = next; saveJsonLS(ADDR_STORAGE_KEY, next);
    if (SwadzyAPI.isLive && currentUser && !currentUser.isGuest && currentUser.uid) {
      try { await SwadzyAPI.saveCustomerProfile({ savedAddresses: next }); } catch (err) { showToast(err.message, 'error'); }
    }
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
    try {
      await SwadzyAPI.createSupportTicket({ userUid: currentUser.uid, subject: e.target.subject.value, message: e.target.message.value });
      e.target.reset(); showToast('Support ticket submitted!', 'success');
    } catch (err) { showToast(err.message || 'Failed to submit ticket', 'error'); }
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
  btn.addEventListener('click', () => { activeTab = btn.dataset.tab; syncNav(); render(true); });
});

SwadzyAPI.getPaymentConfig().then((cfg) => { paymentConfig = cfg; });
render(true);
renderHeaderActions();
subscribeAuthState((u) => {
  currentUser = u;
  syncStaffPortalVisibility();
  renderHeaderActions();
  render(true);
});
let _custRQ = false;
SwadzyAPI.subscribeAll((st) => {
  appState = st;
  if (st.customerProfile?.uid && syncedProfileAddressUid !== st.customerProfile.uid && Array.isArray(st.customerProfile.savedAddresses) && st.customerProfile.savedAddresses.length) {
    syncedProfileAddressUid = st.customerProfile.uid;
    selectedAddressId = st.customerProfile.savedAddresses[0].id;
    deliveryAddress = { ...st.customerProfile.savedAddresses[0], locationConsent: deliveryAddress.locationConsent };
  }
  const newest = (st.notifications || [])[0];
  if (newest && !newest.read && newest.notifId !== lastNotifIdSeen) {
    if (lastNotifIdSeen !== null) triggerLocalBrowserNotification(newest.title, newest.body);
    lastNotifIdSeen = newest.notifId;
  }
  renderHeaderActions();
  if (!_custRQ) {
    _custRQ = true;
    requestAnimationFrame(() => { _custRQ = false; render(false); });
  }
});
