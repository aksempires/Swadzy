import { SwadzyAPI } from './api-service.js';
import { workerApi } from './staff-auth.js';
import { renderEnvBanner, openAuthModal, getCurrentDemoUser, subscribeAuthState, signOutUser } from './auth-ui.js';
import { ORDER_STEPS, STATUS_LABELS, statusBadgeClass } from './state-machine.js';
import { computeDistanceAndEta, requestBrowserGps, isLocationStale } from './geo-utils.js';
import { escapeHtml, formatINR, formatTimeAgo, showToast, confirmDialog, registerServiceWorker } from './ui-utils.js';

registerServiceWorker();
renderEnvBanner();

let appState = null;
let currentUser = getCurrentDemoUser('customer');

function syncStaffPortalVisibility() {
  const isStaffParam = new URLSearchParams(window.location.search).get('staff') === '1';
  const isStaffRole = currentUser && !currentUser.isGuest && currentUser.role && currentUser.role !== 'customer' && currentUser.role !== 'guest';
  document.body.classList.toggle('staff-mode', Boolean(isStaffParam || isStaffRole));
}
syncStaffPortalVisibility();

let activeTab = 'home'; // home | restaurant | cart | orders | profile
let selectedRestaurantId = null;
let searchQuery = '';
let selectedCuisine = 'All';
let vegOnly = false;
let cart = []; // [{ itemId, restaurantId, title, veg, unitPricePaise, quantity, variantName, addOnNames }]
let appliedCoupon = null;
let deliveryAddress = { label: 'Home', line1: 'Ward 09, Main Road', landmark: 'Near Temple Square', lat: 24.5385, lng: 81.3070, locationConsent: false };

// Splash screen auto-dismiss with skip
const splash = document.getElementById('splash-screen');
if (splash) {
  const hideSplash = () => splash.classList.add('fade-out');
  document.getElementById('splash-skip-btn')?.addEventListener('click', hideSplash);
  if (sessionStorage.getItem('sw_splashed')) hideSplash(); else { sessionStorage.setItem('sw_splashed', '1'); setTimeout(hideSplash, 450); }
}

function renderHeaderActions() {
  const slot = document.getElementById('header-actions');
  if (!slot) return;
  slot.innerHTML = `
    <button class="btn btn-sm btn-outline" id="btn-auth">${escapeHtml(currentUser.displayName || 'Sign In')}</button>
  `;
  slot.querySelector('#btn-auth').addEventListener('click', () => {
    openAuthModal((u) => { currentUser = u; renderHeaderActions(); render(); });
  });
}

function addToCart(item, variantName = null, addOnNames = []) {
  if (cart.length && cart[0].restaurantId !== item.restaurantId) {
    if (!confirm('Your cart has items from another restaurant. Clear cart and add this item?')) return;
    cart = [];
    appliedCoupon = null;
  }
  const vObj = (item.variants || []).find((v) => v.name === variantName);
  const addOns = addOnNames.map((n) => (item.addOns || []).find((a) => a.name === n)).filter(Boolean);
  const unitPricePaise = Math.max(0, item.pricePaise - (item.discountPaise || 0) + (vObj?.priceDeltaPaise || 0) + addOns.reduce((s, a) => s + a.pricePaise, 0));
  const key = `${item.itemId}|${variantName || ''}|${addOnNames.slice().sort().join(',')}`;
  const existing = cart.find((c) => c.key === key);
  if (existing) existing.quantity += 1;
  else cart.push({ key, itemId: item.itemId, restaurantId: item.restaurantId, title: item.title, veg: item.veg, unitPricePaise, quantity: 1, variantName, addOnNames });
  showToast(`Added ${item.title} to cart`, 'success');
  render();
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

  b.innerHTML = `<div class="modal-dialog"><div class="modal-header"><h3>Customize ${escapeHtml(item.title)}</h3><button class="modal-close" data-c>&times;</button></div>
    <p style="margin:0 0 14px;color:var(--text-secondary);font-size:0.9rem">${escapeHtml(item.description || '')}</p>
    <form id="cust-form">${variantsHtml}${addOnsHtml}
      <button type="submit" class="btn btn-primary btn-block">Add to Cart • ${formatINR(item.pricePaise - (item.discountPaise || 0))}</button>
    </form></div>`;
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
  slot.querySelector('#go-cart-bar').addEventListener('click', () => { activeTab = 'cart'; syncNav(); render(); });
}

function syncNav() {
  document.querySelectorAll('.mobile-bottom-nav button').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === activeTab);
  });
}

function renderHome(root) {
  const approved = (appState.restaurants || []).filter((r) => r.approvalStatus === 'approved');
  const cuisines = ['All', ...new Set(approved.flatMap((r) => r.cuisines || []))];
  const filtered = approved.filter((r) => {
    const q = searchQuery.toLowerCase();
    const matchText = !q || r.name.toLowerCase().includes(q) || (r.cuisines || []).some((c) => c.toLowerCase().includes(q));
    const matchCuisine = selectedCuisine === 'All' || (r.cuisines || []).includes(selectedCuisine);
    return matchText && matchCuisine;
  });

  root.innerHTML = `
    <section class="hero-banner">
      <div>
        <h1>Craving something delicious?</h1>
        <p>Delivering to <strong>${escapeHtml(deliveryAddress.line1)}</strong></p>
        <div class="search-bar-wrap">
          <input id="home-search" type="search" placeholder="Search restaurants, biryani, pizza, paneer..." value="${escapeHtml(searchQuery)}" />
          <button class="btn btn-primary btn-sm" id="btn-gps-home">Use GPS</button>
        </div>
      </div>
      <div style="text-align:center">
        <img src="/assets/logo/swadzy-logo.png" alt="Swadzy" style="width:128px;margin:0 auto;background:#FFF;padding:10px;border-radius:22px" />
      </div>
    </section>

    <section class="grid-2" style="margin-bottom:16px">
      ${(appState.banners || []).filter((b) => b.active).map((b) => `
        <div class="promo-card">
          <h4>${escapeHtml(b.title)}</h4>
          <p>${escapeHtml(b.subtitle)}</p>
        </div>`).join('')}
    </section>

    <div class="chip-row">
      ${cuisines.map((c) => `<button class="chip ${selectedCuisine === c ? 'active' : ''}" data-cuisine="${escapeHtml(c)}">${escapeHtml(c)}</button>`).join('')}
    </div>

    <div style="display:flex;align-items:center;justify-content:space-between;margin:10px 0 14px">
      <h2 style="margin:0;font-size:1.25rem">Restaurants Near You (${filtered.length})</h2>
      <div style="display:flex;gap:8px">
        <button class="btn btn-sm btn-secondary" id="btn-open-orders">My Orders (${(appState.orders || []).length})</button>
      </div>
    </div>

    <div class="grid-3">
      ${filtered.length ? filtered.map((r) => `
        <article class="rest-card" data-rest="${escapeHtml(r.restaurantId)}">
          <div class="rest-cover" style="${r.imageUrl ? `background:linear-gradient(180deg,rgba(42,6,6,0.25),rgba(42,6,6,0.85)),url(${escapeHtml(r.imageUrl)}) center/cover` : ''}">
            <span class="rest-cover-badge">&#9733; ${r.ratingAvg || '4.5'}</span>
            <div>
              <strong style="font-size:1.05rem">${escapeHtml(r.name)}</strong>
              <div style="font-size:0.78rem;opacity:0.9">${escapeHtml((r.cuisines || []).join(' • '))}</div>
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
        </article>`).join('') : '<div class="empty-state">No matching restaurants found.</div>'}
    </div>
  `;

  root.querySelector('#home-search').addEventListener('input', (e) => { searchQuery = e.target.value; renderHome(root); });
  root.querySelector('#btn-open-orders').addEventListener('click', () => { activeTab = 'orders'; syncNav(); render(); });
  root.querySelector('#btn-gps-home').addEventListener('click', async () => {
    try {
      const pos = await requestBrowserGps();
      deliveryAddress.lat = pos.lat; deliveryAddress.lng = pos.lng; deliveryAddress.locationConsent = true;
      showToast(`GPS captured (±${pos.accuracyMeters}m)`, 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });
  root.querySelectorAll('[data-cuisine]').forEach((el) => el.addEventListener('click', () => { selectedCuisine = el.dataset.cuisine; render(); }));
  root.querySelectorAll('[data-rest]').forEach((el) => el.addEventListener('click', () => { selectedRestaurantId = el.dataset.rest; activeTab = 'restaurant'; render(); }));
}

function renderRestaurantMenu(root) {
  const rest = (appState.restaurants || []).find((r) => r.restaurantId === selectedRestaurantId);
  if (!rest) { activeTab = 'home'; return render(); }
  const items = (appState.menuItems || []).filter((m) => m.restaurantId === rest.restaurantId && (!vegOnly || m.veg));
  const reviews = (appState.reviews || []).filter((rv) => rv.restaurantId === rest.restaurantId);

  root.innerHTML = `
    <button class="btn btn-sm btn-outline" id="btn-back-home" style="margin-bottom:12px">&larr; Back to Restaurants</button>
    <div class="card" style="margin-bottom:16px">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap">
        <div>
          <h2 style="margin:0 0 4px">${escapeHtml(rest.name)}</h2>
          <div style="color:var(--text-secondary);font-size:0.9rem">${escapeHtml((rest.cuisines || []).join(' • '))} • ${escapeHtml(rest.address)}${rest.phone ? ` • 📞 ${escapeHtml(rest.phone)}` : ''}</div>
          <div style="font-size:0.84rem;margin-top:6px">Min Order: <strong>${formatINR(rest.minimumOrderPaise)}</strong> • Delivery: <strong>${formatINR(rest.deliveryFeePaise)}</strong> • Hours: ${escapeHtml(rest.openingHours)}</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center">
          <span class="badge badge-success">&#9733; ${rest.ratingAvg || '4.5'} (${rest.ratingCount || 0})</span>
          <label style="font-size:0.85rem;font-weight:600;cursor:pointer"><input type="checkbox" id="veg-toggle" ${vegOnly ? 'checked' : ''}/> Veg Only</label>
        </div>
      </div>
    </div>

    <div class="grid-2">
      ${items.map((it) => `
        <div class="menu-item-card">
          <div>
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
              <span class="diet-mark ${it.veg ? 'veg' : 'nonveg'}"></span>
              <strong>${escapeHtml(it.title)}</strong>
            </div>
            <div style="font-size:0.84rem;color:var(--text-secondary);margin-bottom:6px">${escapeHtml(it.description || '')}</div>
            <div style="font-weight:800;color:var(--brand-burgundy)">${formatINR(it.pricePaise - (it.discountPaise || 0))} ${it.discountPaise ? `<span style="text-decoration:line-through;color:var(--text-muted);font-weight:500;font-size:0.82rem">${formatINR(it.pricePaise)}</span>` : ''}</div>
          </div>
          <div>
            ${it.availability ? `<button class="btn btn-sm btn-primary" data-add="${escapeHtml(it.itemId)}">Add +</button>` : `<span class="badge badge-danger">Out of Stock</span>`}
          </div>
        </div>`).join('')}
    </div>

    <h3 style="margin-top:24px">Customer Reviews (${reviews.length})</h3>
    <div class="grid-2">
      ${reviews.length ? reviews.map((rv) => `<div class="card"><strong>${escapeHtml(rv.customerName)}</strong> • <span class="badge badge-orange">&#9733; ${rv.rating}</span><p style="margin:6px 0 0;font-size:0.88rem">${escapeHtml(rv.comment)}</p></div>`).join('') : '<div class="empty-state">No reviews yet.</div>'}
    </div>
  `;
  root.querySelector('#btn-back-home').addEventListener('click', () => { activeTab = 'home'; render(); });
  root.querySelector('#veg-toggle').addEventListener('change', (e) => { vegOnly = e.target.checked; render(); });
  root.querySelectorAll('[data-add]').forEach((btn) => btn.addEventListener('click', () => {
    const it = items.find((x) => x.itemId === btn.dataset.add);
    if ((it.variants && it.variants.length > 1) || (it.addOns && it.addOns.length)) openCustomizeModal(it);
    else addToCart(it);
  }));
}

function renderCart(root) {
  if (!cart.length) {
    root.innerHTML = `<div class="empty-state"><h3>Your Swadzy cart is empty</h3><p>Explore restaurants and add delicious dishes.</p><button class="btn btn-primary" id="btn-browse">Browse Restaurants</button></div>`;
    root.querySelector('#btn-browse').addEventListener('click', () => { activeTab = 'home'; syncNav(); render(); });
    return;
  }
  const rest = (appState.restaurants || []).find((r) => r.restaurantId === cart[0].restaurantId) || {};
  const subtotal = cart.reduce((s, c) => s + c.unitPricePaise * c.quantity, 0);
  let discount = 0;
  if (appliedCoupon) {
    discount = appliedCoupon.discountType === 'PERCENT'
      ? Math.min(Math.round(subtotal * appliedCoupon.discountValue / 100), appliedCoupon.maxDiscountPaise || subtotal)
      : Math.min(appliedCoupon.discountValue, subtotal);
  }
  const deliveryFee = rest.deliveryFeePaise || 2500;
  const platformFee = appState.platformSettings?.platformFeePaise || 500;
  const tax = Math.round(Math.max(0, subtotal - discount) * (appState.platformSettings?.taxBps || 500) / 10000);
  const total = Math.max(0, subtotal - discount) + deliveryFee + platformFee + tax;

  root.innerHTML = `
    <h2 style="margin-top:0">Checkout — ${escapeHtml(rest.name || 'Restaurant')}</h2>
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
                <button data-dec="${idx}">-</button><span>${c.quantity}</span><button data-inc="${idx}">+</button>
              </div>
              <strong>${formatINR(c.unitPricePaise * c.quantity)}</strong>
            </div>
          </div>`).join('')}

        <div style="display:flex;gap:8px;margin-top:14px">
          <input class="input" id="coupon-input" placeholder="Coupon code (e.g. SWADZY20)" value="${escapeHtml(appliedCoupon?.code || '')}" />
          <button class="btn btn-secondary" id="btn-apply-coupon">Apply</button>
        </div>
        <div style="margin-top:14px;font-size:0.9rem;display:flex;flex-direction:column;gap:6px">
          <div style="display:flex;justify-content:space-between"><span>Item Subtotal</span><span>${formatINR(subtotal)}</span></div>
          ${discount ? `<div style="display:flex;justify-content:space-between;color:var(--success)"><span>Coupon (${escapeHtml(appliedCoupon.code)})</span><span>-${formatINR(discount)}</span></div>` : ''}
          <div style="display:flex;justify-content:space-between"><span>Delivery Fee</span><span>${formatINR(deliveryFee)}</span></div>
          <div style="display:flex;justify-content:space-between"><span>Platform Fee</span><span>${formatINR(platformFee)}</span></div>
          <div style="display:flex;justify-content:space-between"><span>GST &amp; Taxes</span><span>${formatINR(tax)}</span></div>
          <div style="display:flex;justify-content:space-between;font-size:1.1rem;font-weight:800;border-top:1px solid var(--border-color);padding-top:8px"><span>To Pay</span><span>${formatINR(total)}</span></div>
        </div>
      </div>

      <form class="card" id="checkout-form">
        <h3 style="margin-top:0">Delivery Details &amp; Payment</h3>
        <div class="form-group"><label>Delivery Address</label><input class="input" name="line1" required value="${escapeHtml(deliveryAddress.line1)}" /></div>
        <div class="form-group"><label>Landmark</label><input class="input" name="landmark" value="${escapeHtml(deliveryAddress.landmark)}" /></div>
        <div class="form-group"><label>Cooking / Delivery Instructions</label><input class="input" name="instructions" placeholder="e.g. Ring bell once, less spicy" /></div>
        <div class="form-group">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
            <input type="checkbox" id="gps-consent-chk" ${deliveryAddress.locationConsent ? 'checked' : ''} />
            Share my GPS location with assigned rider for faster delivery
          </label>
          <button type="button" class="btn btn-sm btn-outline" id="btn-cap-gps" style="margin-top:6px">Capture Current GPS</button>
        </div>
        <div class="form-group">
          <label>Payment Method</label>
          <select class="select" name="paymentMethod">
            <option value="COD">Cash on Delivery (COD)</option>
            <option value="RAZORPAY">Online Payment (Razorpay Sandbox/Live)</option>
          </select>
        </div>
        <button type="submit" class="btn btn-primary btn-block">Place Order • ${formatINR(total)}</button>
      </form>
    </div>
  `;

  root.querySelectorAll('[data-inc]').forEach((b) => b.addEventListener('click', () => { cart[b.dataset.inc].quantity++; render(); }));
  root.querySelectorAll('[data-dec]').forEach((b) => b.addEventListener('click', () => {
    const idx = Number(b.dataset.dec);
    if (cart[idx].quantity > 1) cart[idx].quantity--; else cart.splice(idx, 1);
    render();
  }));
  root.querySelector('#btn-apply-coupon').addEventListener('click', async () => {
    try {
      const code = root.querySelector('#coupon-input').value.trim();
      appliedCoupon = await SwadzyAPI.validateCoupon(code, subtotal);
      showToast(`Coupon ${appliedCoupon.code} applied!`, 'success');
      render();
    } catch (err) { appliedCoupon = null; showToast(err.message, 'error'); }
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
      openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(); });
      return;
    }
    const f = e.target;
    deliveryAddress.line1 = f.line1.value.trim();
    deliveryAddress.landmark = f.landmark.value.trim();
    deliveryAddress.locationConsent = root.querySelector('#gps-consent-chk').checked;
    try {
      const res = await workerApi('/api/orders/create', {
        idempotencyKey: 'idem_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
        customerUid: currentUser.uid,
        customerName: currentUser.displayName,
        restaurantId: cart[0].restaurantId,
        items: cart.map((c) => ({ itemId: c.itemId, quantity: c.quantity, variantName: c.variantName, addOnNames: c.addOnNames })),
        deliveryAddress,
        customerInstructions: f.instructions.value.trim(),
        couponCode: appliedCoupon?.code || null,
        paymentMethod: f.paymentMethod.value
      });
      cart = []; appliedCoupon = null;
      showToast(`Order #${res.orderId} placed!`, 'success');
      activeTab = 'orders'; syncNav(); render();
    } catch (err) { showToast(err.message || 'Failed to place order', 'error'); }
  });
}

async function renderOrders(root) {
  if (SwadzyAPI.isLive && (!currentUser || currentUser.isGuest || !currentUser.uid)) {
    root.innerHTML = `<div class="empty-state"><h3>Sign In to View Your Orders</h3><p>Sign in to track live deliveries and order history.</p><button class="btn btn-primary" id="btn-ord-signin">Sign In / Create Account</button></div>`;
    root.querySelector('#btn-ord-signin').addEventListener('click', () => openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(); }));
    return;
  }
  const orders = (appState.orders || []).filter((o) => o.customerUid === currentUser.uid || !SwadzyAPI.isLive);
  if (!orders.length) {
    root.innerHTML = `<div class="empty-state"><h3>No orders yet</h3><p>Place your first Swadzy order to track it live here.</p><button class="btn btn-primary" id="btn-go-h">Explore Food</button></div>`;
    root.querySelector('#btn-go-h').addEventListener('click', () => { activeTab = 'home'; syncNav(); render(); });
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
          <div><strong>#${escapeHtml(o.orderId)}</strong> • ${escapeHtml(o.restaurantName)}</div>
          <span class="badge ${statusBadgeClass(o.orderStatus)}">${escapeHtml(STATUS_LABELS[o.orderStatus] || o.orderStatus)}</span>
        </div>
        <div style="font-size:0.85rem;color:var(--text-secondary);margin:6px 0">
          ${(o.itemSnapshots || []).map((i) => `${i.quantity}x ${escapeHtml(i.title)}`).join(', ')} • <strong>${formatINR(o.totalPaise)}</strong> (${escapeHtml(o.paymentMethod)} / ${escapeHtml(o.paymentStatus)})
        </div>
        ${['RIDER_ASSIGNED','PICKED_UP','OUT_FOR_DELIVERY'].includes(o.orderStatus) ? `<div class="badge badge-warning" style="margin:6px 0">Customer Delivery OTP: <strong>${escapeHtml(o.deliveryOtp)}</strong> (Share only at doorstep)</div>` : ''}
        ${trackingHtml}
        <div class="timeline">
          ${ORDER_STEPS.map((st, i) => `<div class="timeline-step ${i < stepIdx ? 'done' : i === stepIdx ? 'current' : ''}">${i <= stepIdx ? '&#10003;' : '&#9675;'} ${st.label}</div>`).join('')}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          ${['PLACED','ACCEPTED'].includes(o.orderStatus) ? `<button class="btn btn-sm btn-danger" data-cancel="${escapeHtml(o.orderId)}">Cancel Order</button>` : ''}
          ${o.orderStatus === 'DELIVERED' ? `<button class="btn btn-sm btn-secondary" data-review="${escapeHtml(o.orderId)}">Rate Order</button>` : ''}
        </div>
      </div>`;
  }));

  root.innerHTML = `<h2 style="margin-top:0">Your Orders &amp; Live Tracking</h2>${cards.join('')}`;
  root.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', async () => {
    if (!(await confirmDialog('Cancel Order?', 'Are you sure you want to cancel this order?', 'Cancel Order'))) return;
    try { await workerApi('/api/orders/cancel', { orderId: b.dataset.cancel, reason: 'Customer requested cancellation' }); showToast('Order cancelled', 'info'); }
    catch (err) { showToast(err.message, 'error'); }
  }));
  root.querySelectorAll('[data-review]').forEach((b) => b.addEventListener('click', async () => {
    const rating = prompt('Rate this order from 1 to 5:', '5');
    if (!rating) return;
    const comment = prompt('Write a short review:', 'Great taste and fast delivery!') || '';
    try { await SwadzyAPI.createReview(b.dataset.review, Number(rating), comment); showToast('Review submitted!', 'success'); }
    catch (err) { showToast(err.message, 'error'); }
  }));
}

function renderProfile(root) {
  const accountHtml = (!currentUser || currentUser.isGuest) ? `
        <h3 style="margin-top:0">Guest Account</h3>
        <p style="color:var(--text-secondary)">Sign in or create an account to place orders and track live delivery.</p>
        <button class="btn btn-primary" id="btn-switch-acc">Sign In / Create Account</button>
  ` : `
        <h3 style="margin-top:0">Account</h3>
        <p><strong>Name:</strong> ${escapeHtml(currentUser.displayName)}<br/><strong>Email:</strong> ${escapeHtml(currentUser.email)}</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-secondary" id="btn-switch-acc">Switch Account</button>
          <button class="btn btn-outline" id="btn-signout-acc">Sign Out</button>
        </div>
  `;
  root.innerHTML = `
    <h2 style="margin-top:0">Profile &amp; Help Support</h2>
    <div class="grid-2">
      <div class="card">
        ${accountHtml}
      </div>
      <form class="card" id="support-form">
        <h3 style="margin-top:0">Need Help? Raise a Support Ticket</h3>
        <div class="form-group"><label>Subject</label><input class="input" name="subject" required placeholder="e.g. Missing item or refund query" /></div>
        <div class="form-group"><label>Message</label><textarea class="textarea" name="message" rows="3" required placeholder="Describe your issue..."></textarea></div>
        <button type="submit" class="btn btn-primary">Submit Ticket</button>
      </form>
    </div>
  `;
  root.querySelector('#btn-switch-acc').addEventListener('click', () => openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(); }));
  root.querySelector('#btn-signout-acc')?.addEventListener('click', () => signOutUser((g) => { currentUser = g; syncStaffPortalVisibility(); renderHeaderActions(); render(); }));
  root.querySelector('#support-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (SwadzyAPI.isLive && (!currentUser || currentUser.isGuest || !currentUser.uid)) {
      showToast('Please Sign In first to submit a support ticket.', 'info');
      openAuthModal((u) => { currentUser = u; syncStaffPortalVisibility(); renderHeaderActions(); render(); });
      return;
    }
    try {
      await SwadzyAPI.createSupportTicket({ userUid: currentUser.uid, subject: e.target.subject.value, message: e.target.message.value });
      e.target.reset(); showToast('Support ticket submitted!', 'success');
    } catch (err) { showToast(err.message || 'Failed to submit ticket', 'error'); }
  });
}

function render() {
  if (!appState) return;
  const root = document.getElementById('customer-root');
  if (activeTab === 'home') renderHome(root);
  else if (activeTab === 'restaurant') renderRestaurantMenu(root);
  else if (activeTab === 'cart') renderCart(root);
  else if (activeTab === 'orders') renderOrders(root);
  else if (activeTab === 'profile') renderProfile(root);
  renderStickyCart();
}

document.querySelectorAll('.mobile-bottom-nav button').forEach((btn) => {
  btn.addEventListener('click', () => { activeTab = btn.dataset.tab; syncNav(); render(); });
});

renderHeaderActions();
subscribeAuthState((u) => {
  currentUser = u;
  syncStaffPortalVisibility();
  renderHeaderActions();
  render();
});
let _custRQ = false; SwadzyAPI.subscribeAll((st) => { appState = st; if (!_custRQ) { _custRQ = true; requestAnimationFrame(() => { _custRQ = false; render(); }); } });
