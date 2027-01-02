import { getFirebaseServices } from './firebase-client.js';
import { getVerifiedStaffSession, renderStaffLoginCard, workerApi, staffLogout } from './staff-auth.js';
import { STATUS_LABELS, statusBadgeClass } from './state-machine.js';
import { escapeHtml, formatINR, formatTimeAgo, showToast, confirmDialog, playOrderAlertTone, exportRowsToCsv, registerServiceWorker } from './ui-utils.js';
import { openNotificationsModal, enableFcmPushNotifications, unregisterFcmPushToken } from './notifications.js';
import { requestBrowserGps, parseOptionalCoord, isDefaultLegacyRewaCoords, evaluateGpsAccuracy } from './geo-utils.js';
import { renderShopLocationPreviewMap } from './map-view.js';
import { uploadCompressedImage } from './media-upload.js';

registerServiceWorker('/sw-restaurant.js');

let session = null;
let restaurantDoc = null;
let menuItems = [];
let orders = [];
let settlements = [];
let staffList = [];
let offersList = [];
let restReviews = [];
let notifications = [];
let restAuthView = 'login'; // login | register
let pendingShopGps = null;
let profFormDraft = null;
let activeTab = 'orders'; // orders | menu | reports | staff | profile
let orderFilter = 'active'; // active | history
let editingItemId = null;
let lastPlacedCount = 0;
let unsubs = [];
let renderQueued = false;
let listenError = '';

function scheduleRender(force = false) {
  if (!force && ['menu', 'profile', 'staff', 'offers'].includes(activeTab) && document.activeElement?.closest('form')) return;
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

function clearUnsubs() {
  unsubs.forEach((u) => { try { u && u(); } catch (_) {} });
  unsubs = [];
}

function renderHeader() {
  const hdr = document.getElementById('header-actions');
  if (!hdr) return;
  if (!session) { hdr.innerHTML = ''; return; }
  const unread = notifications.filter((n) => !n.read).length;
  hdr.innerHTML = `
    <button class="btn btn-sm btn-secondary notif-btn" id="btn-rest-notifs" aria-label="Notifications">&#128276;${unread ? `<span class="notif-dot">${unread}</span>` : ''}</button>
    <a class="btn btn-sm btn-secondary" href="/kitchen.html">Kitchen KDS</a>
    <button class="btn btn-sm btn-outline" id="btn-rest-logout">Logout</button>`;
  hdr.querySelector('#btn-rest-notifs').addEventListener('click', () => {
    openNotificationsModal(notifications, () => renderHeader(), { swPath: '/sw-restaurant.js' });
  });
  hdr.querySelector('#btn-rest-logout').addEventListener('click', async () => {
    await unregisterFcmPushToken();
    clearUnsubs();
    staffLogout(() => { session = null; restaurantDoc = null; menuItems = []; orders = []; settlements = []; staffList = []; notifications = []; renderHeader(); render(); });
  });
}

function safePreviewUrl(url) {
  const raw = String(url || '').trim();
  if (!raw || /[\s"'()<>\\]/.test(raw)) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^\/api\/media\/[A-Za-z0-9_-]{4,96}$/.test(raw)) return raw;
  if (/^\/assets\/[A-Za-z0-9_./-]+$/.test(raw) && !raw.includes('..') && !raw.startsWith('//')) return raw;
  return '';
}

function bindLivePreview(inputEl, previewWrap, imgEl, errEl) {
  if (!inputEl || !previewWrap || !imgEl) return;
  const sync = () => {
    const u = safePreviewUrl(inputEl.value);
    if (errEl) errEl.textContent = '';
    if (!u) {
      previewWrap.style.display = 'none';
      imgEl.removeAttribute('src');
      if (inputEl.value.trim() && errEl) errEl.textContent = 'URL must start with https:// or /assets/';
      return;
    }
    previewWrap.style.display = 'block';
    imgEl.style.display = 'block';
    imgEl.src = u;
  };
  imgEl.addEventListener('error', () => {
    imgEl.style.display = 'none';
    if (errEl) errEl.textContent = 'Image failed to load. Check the URL.';
  });
  inputEl.addEventListener('input', sync);
  sync();
}

function parseVariantLines(text) {
  return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [name, inr] = l.split(':').map((x) => x.trim());
    const basePricePaise = Math.max(0, Math.round(Number(inr || 0) * 100));
    return { name, basePricePaise, priceMode: 'ABSOLUTE' };
  }).filter((v) => v.name && v.basePricePaise > 0);
}
function parseAddOnLines(text) {
  return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [name, inr] = l.split(':').map((x) => x.trim());
    return { name, pricePaise: Math.max(0, Math.round(Number(inr || 0) * 100)) };
  }).filter((a) => a.name);
}

function render(mismatchInfo = null) {
  const root = document.getElementById('restaurant-root');
  const sidebar = document.getElementById('rest-sidebar');
  if (!root) return;
  if (!session) {
    if (sidebar) sidebar.style.display = 'none';
    if (restAuthView === 'register') {
      root.innerHTML = `
        <div class="card staff-login-card" style="max-width:560px">
          <div class="auth-tabs" style="margin-bottom:14px">
            <button type="button" class="auth-tab" data-rview="login">Partner Login</button>
            <button type="button" class="auth-tab active" data-rview="register">Register Restaurant</button>
          </div>
          <h2 style="margin:0 0 6px">Join Swadzy Restaurant Partner</h2>
          <p style="margin:0 0 14px;color:var(--text-secondary);font-size:0.86rem">Submit your restaurant &amp; FSSAI details. Admin will verify documents and activate your listing.</p>
          <form id="rest-self-reg-form">
            <div class="grid-2">
              <div class="form-group"><label>Restaurant Name *</label><input class="input" name="name" required placeholder="e.g. Royal Spice Kitchen" /></div>
              <div class="form-group"><label>Owner Full Name *</label><input class="input" name="ownerName" required placeholder="Your full name" /></div>
            </div>
            <div class="grid-2">
              <div class="form-group"><label>Business Email *</label><input class="input" name="email" type="email" required placeholder="owner@restaurant.in" /></div>
              <div class="form-group"><label>Password (8+ chars) *</label><input class="input" name="password" type="password" minlength="8" required placeholder="Strong password" /></div>
            </div>
            <div class="grid-2">
              <div class="form-group"><label>Phone Number *</label><input class="input" name="phone" type="tel" required placeholder="+91 9876543210" /></div>
              <div class="form-group"><label>City *</label><input class="input" name="city" required placeholder="e.g. Rewa / Govindgarh" /></div>
            </div>
            <div class="form-group"><label>Full Shop Address *</label><input class="input" name="address" required placeholder="Shop No., Street, Landmark" /></div>
            <div class="form-group"><label>Cuisines (comma separated) *</label><input class="input" name="cuisines" required placeholder="North Indian, Biryani, Chinese" /></div>
            <div class="grid-2">
              <div class="form-group"><label>FSSAI License No. *</label><input class="input" name="fssaiNumber" required minlength="6" placeholder="14-digit FSSAI number" /></div>
              <div class="form-group"><label>GSTIN (Optional)</label><input class="input" name="gstin" placeholder="Optional GSTIN" /></div>
            </div>
            <div class="form-group"><label>Settlement Bank / UPI ID</label><input class="input" name="bankOrUpi" placeholder="e.g. restaurant@upi or A/C + IFSC" /></div>
            <div class="grid-2">
              <div class="form-group"><label>FSSAI Document URL (Optional)</label><input class="input" name="fssaiDocUrl" placeholder="https://..." /></div>
              <div class="form-group"><label>Owner ID Proof URL (Optional)</label><input class="input" name="idProofUrl" placeholder="https://..." /></div>
            </div>
            <button type="submit" class="btn btn-primary btn-block" id="btn-rest-self-reg">Submit Registration for Verification</button>
          </form>
        </div>`;
      root.querySelectorAll('[data-rview]').forEach((b) => b.addEventListener('click', () => { restAuthView = b.dataset.rview; render(); }));
      root.querySelector('#rest-self-reg-form').addEventListener('submit', async (e) => {
        e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-rest-self-reg');
        btn.disabled = true; btn.textContent = 'Submitting...';
        try {
          const res = await fetch('/api/public/restaurant/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: f.name.value.trim(), ownerName: f.ownerName.value.trim(),
              email: f.email.value.trim(), password: f.password.value,
              phone: f.phone.value.trim(), city: f.city.value.trim(),
              address: f.address.value.trim(), cuisines: f.cuisines.value.trim(),
              fssaiNumber: f.fssaiNumber.value.trim(), gstin: f.gstin.value.trim(),
              bankOrUpi: f.bankOrUpi.value.trim(),
              fssaiDocUrl: f.fssaiDocUrl.value.trim(), idProofUrl: f.idProofUrl.value.trim()
            })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Registration failed');
          showToast(data.message || 'Registration submitted! Sign in now.', 'success');
          restAuthView = 'login';
          render();
        } catch (err) {
          showToast(err.message, 'error');
          btn.disabled = false; btn.textContent = 'Submit Registration for Verification';
        }
      });
      return;
    }

    renderStaffLoginCard(
      root,
      'Swadzy Restaurant Partner',
      'Sign in with your partner credentials or register a new restaurant below.',
      (newSess) => {
        if (newSess.role !== 'restaurant') {
          showToast(`This account is "${newSess.role}". Use a Restaurant account here.`, 'error');
          render({ mismatchRole: newSess.role, mismatchEmail: newSess.email });
          return;
        }
        startSession(newSess);
      },
      mismatchInfo
    );
    const card = root.querySelector('.staff-login-card');
    if (card) {
      const regCta = document.createElement('div');
      regCta.style.cssText = 'margin-top:14px;padding-top:12px;border-top:1px solid var(--border-color);text-align:center';
      regCta.innerHTML = `<button type="button" class="btn btn-secondary btn-block btn-sm" id="btn-go-rest-register">New Restaurant? Register &amp; Submit KYC</button>`;
      regCta.querySelector('#btn-go-rest-register').addEventListener('click', () => { restAuthView = 'register'; render(); });
      card.appendChild(regCta);
    }
    return;
  }

  if (sidebar) sidebar.style.display = '';
  const restName = restaurantDoc?.name || 'Your Restaurant';
  const errBanner = listenError ? `<div class="card" style="background:var(--danger-bg);color:var(--danger);margin-bottom:12px"><strong>Sync Error:</strong> ${escapeHtml(listenError)}</div>` : '';

  const placedCount = orders.filter((o) => o.orderStatus === 'PLACED').length;
  if (placedCount > lastPlacedCount) playOrderAlertTone();
  lastPlacedCount = placedCount;

  if (activeTab === 'orders') {
    const activeOrders = orders.filter((o) => !['DELIVERED', 'CANCELLED', 'REJECTED'].includes(o.orderStatus));
    const historyOrders = orders.filter((o) => ['DELIVERED', 'CANCELLED', 'REJECTED'].includes(o.orderStatus));
    const shown = orderFilter === 'active' ? activeOrders : historyOrders;
    const _rLat = parseOptionalCoord(restaurantDoc?.lat, -90, 90);
    const _rLng = parseOptionalCoord(restaurantDoc?.lng, -180, 180);
    const _isLegRewa = isDefaultLegacyRewaCoords(_rLat, _rLng, restaurantDoc?.locationVerified === true);
    const shopLocAlert = (restaurantDoc && (_rLat === null || _rLng === null || _isLegRewa))
      ? `<div class="card" style="background:var(--danger-bg);border:2px solid var(--danger);margin-bottom:14px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
           <span style="color:var(--danger);font-size:0.86rem"><strong>&#9888; Shop GPS Alert:</strong> ${_isLegRewa ? 'Aapki shop abhi purane default Rewa location (24.5385, 81.3070) par set hai — customers ko galat ~17 km charge lag sakta hai!' : 'Aapki shop ka GPS location abhi set nahi hai.'}</span>
           <button class="btn btn-sm btn-danger" id="btn-fix-shop-gps-now">Set Shop GPS Now</button>
         </div>`
      : '';

    const kycBanner = restaurantDoc && restaurantDoc.approvalStatus !== 'approved'
      ? `<div class="card" style="background:var(--warning-bg);border:2px solid var(--warning);margin-bottom:14px">
           <strong>KYC Verification Status: ${escapeHtml(restaurantDoc.kycStatus || restaurantDoc.approvalStatus || 'PENDING')}</strong>
           <div style="font-size:0.84rem;margin-top:4px">${restaurantDoc.approvalStatus === 'rejected'
             ? `Verification note: ${escapeHtml(restaurantDoc.kycNote || 'Please update your documents and contact Admin.')}`
             : 'Your restaurant is awaiting Swadzy Admin approval. You can prepare your menu & shop GPS now; live orders unlock once approved.'}</div>
         </div>` : '';
    root.innerHTML = `
      ${errBanner}
      ${kycBanner}
      ${shopLocAlert}
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;flex-wrap:wrap;gap:8px">
        <h2 style="margin:0">${escapeHtml(restName)} — Orders</h2>
        <div style="display:flex;gap:8px;align-items:center">
          <button class="btn btn-sm ${restaurantDoc?.isOpen ? 'btn-success' : 'btn-danger'}" id="btn-toggle-open">${restaurantDoc?.isOpen ? 'Store: OPEN' : 'Store: CLOSED'}</button>
        </div>
      </div>
      <div class="tab-pills">
        <button class="chip ${orderFilter === 'active' ? 'active' : ''}" data-of="active">Live Incoming (${activeOrders.length})</button>
        <button class="chip ${orderFilter === 'history' ? 'active' : ''}" data-of="history">Order History (${historyOrders.length})</button>
      </div>
      ${shown.length ? shown.map((o) => `
        <div class="card" style="margin-bottom:12px">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
            <div><strong>#${escapeHtml(o.orderId)}</strong> • ${formatTimeAgo(o.createdAt)} • Base: <strong>${formatINR(o.baseSubtotalPaise)}</strong></div>
            <span class="badge ${statusBadgeClass(o.orderStatus)}">${escapeHtml(STATUS_LABELS[o.orderStatus] || o.orderStatus)}</span>
          </div>
          <div style="margin:8px 0;font-size:0.9rem">${(o.itemSnapshots || []).map((i) => `${i.quantity}x ${escapeHtml(i.title)}${i.variantName ? ` (${escapeHtml(i.variantName)})` : ''} (${formatINR(i.basePricePaise)})`).join(', ')}</div>
          ${o.customerInstructions ? `<div class="badge badge-warning" style="margin-bottom:8px">Note: ${escapeHtml(o.customerInstructions)}</div>` : ''}
          ${o.orderStatus === 'RIDER_ASSIGNED' ? `<div class="badge badge-info" style="margin-bottom:8px">Rider Pickup OTP: <strong>${escapeHtml(o.pickupOtp)}</strong></div>` : ''}
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            ${o.orderStatus === 'PLACED' ? `
              <select class="select" id="prep-${escapeHtml(o.orderId)}" style="width:auto;min-height:36px;padding:4px 8px">
                <option value="15">15 min prep</option><option value="20" selected>20 min prep</option><option value="30">30 min prep</option><option value="45">45 min prep</option>
              </select>
              <button class="btn btn-sm btn-success" data-st="${escapeHtml(o.orderId)}" data-next="ACCEPTED">Accept</button>
              <button class="btn btn-sm btn-danger" data-st="${escapeHtml(o.orderId)}" data-next="REJECTED">Reject</button>` : ''}
            ${o.orderStatus === 'ACCEPTED' ? `<button class="btn btn-sm btn-primary" data-st="${escapeHtml(o.orderId)}" data-next="PREPARING">Start Preparing</button>` : ''}
            ${o.orderStatus === 'PREPARING' ? `<button class="btn btn-sm btn-success" data-st="${escapeHtml(o.orderId)}" data-next="READY_FOR_PICKUP">Mark Ready for Pickup</button>` : ''}
          </div>
        </div>`).join('') : '<div class="empty-state">No orders in this view.</div>'}
    `;
    root.querySelectorAll('[data-of]').forEach((b) => b.addEventListener('click', () => { orderFilter = b.dataset.of; render(); }));
    root.querySelector('#btn-fix-shop-gps-now')?.addEventListener('click', () => {
      activeTab = 'profile';
      document.querySelectorAll('[data-rtab]').forEach((x) => x.classList.toggle('active', x.dataset.rtab === 'profile'));
      render();
    });
    root.querySelector('#btn-toggle-open')?.addEventListener('click', async (e) => {
      e.currentTarget.disabled = true;
      try {
        await workerApi('/api/restaurant/profile', { isOpen: !restaurantDoc?.isOpen });
        showToast('Store status updated!', 'success');
      } catch (err) { showToast(err.message, 'error'); e.currentTarget.disabled = false; }
    });
    root.querySelectorAll('[data-st]').forEach((b) => b.addEventListener('click', async () => {
      const orig = b.textContent;
      b.disabled = true; b.textContent = 'Updating...';
      try {
        const prepSel = document.getElementById(`prep-${b.dataset.st}`);
        await workerApi('/api/orders/status', {
          orderId: b.dataset.st, nextStatus: b.dataset.next,
          ...(prepSel ? { prepMins: Number(prepSel.value) } : {})
        });
        showToast(`Order updated to ${STATUS_LABELS[b.dataset.next] || b.dataset.next}`, 'success');
      } catch (err) { showToast(err.message, 'error'); b.disabled = false; b.textContent = orig; }
    }));
  } else if (activeTab === 'menu') {
    const editing = editingItemId ? menuItems.find((x) => x.itemId === editingItemId) : null;
    const varText = (editing?.variants || []).map((v) => {
      const amt = Number(v.basePricePaise ?? v.pricePaise ?? v.priceDeltaPaise ?? editing?.basePricePaise ?? 0);
      return `${v.name}: ${(amt / 100).toFixed(amt % 100 === 0 ? 0 : 2)}`;
    }).join('\n');
    const addText = (editing?.addOns || []).map((a) => `${a.name}: ${(Number(a.pricePaise || 0) / 100).toFixed(0)}`).join('\n');

    root.innerHTML = `
      ${errBanner}
      <h2 style="margin-top:0">Menu, Categories, Variants &amp; Stock (${menuItems.length})</h2>
      <form class="card" id="add-item-form" style="margin-bottom:16px">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <h3 style="margin-top:0">${editing ? `Edit Dish: ${escapeHtml(editing.title)}` : 'Add New Menu Item (Base Price)'}</h3>
          ${editing ? '<button type="button" class="btn btn-sm btn-outline" id="btn-cancel-edit">Cancel Edit</button>' : ''}
        </div>
        <div class="grid-3">
          <div class="form-group"><label>Dish Name *</label><input class="input" name="title" required value="${escapeHtml(editing?.title || '')}" placeholder="Paneer Tikka" /></div>
          <div class="form-group"><label>Category *</label><input class="input" name="category" required value="${escapeHtml(editing?.category || 'Main Course')}" placeholder="Biryani, Starters..." /></div>
          <div class="form-group"><label>Base Price (INR) *</label><input class="input" name="price" type="number" min="1" step="0.5" required value="${editing ? (editing.basePricePaise / 100).toFixed(2) : ''}" /></div>
        </div>
        <div class="grid-3">
          <div class="form-group"><label>Diet</label><select class="select" name="veg"><option value="true" ${editing?.veg !== false ? 'selected' : ''}>Veg</option><option value="false" ${editing?.veg === false ? 'selected' : ''}>Non-Veg</option></select></div>
          <div class="form-group"><label>Stock Qty</label><input class="input" name="stock" type="number" min="0" value="${editing?.stock ?? 50}" /></div>
          <div class="form-group"><label>Food Image (Upload or URL)</label><div style="display:flex;gap:6px"><input class="input" name="imageUrl" id="dish-img-input" value="${escapeHtml(editing?.imageUrl || '')}" placeholder="https://... or /api/media/..." /><label class="btn btn-sm btn-secondary" style="flex-shrink:0;cursor:pointer">Upload<input type="file" id="dish-img-file" accept="image/jpeg,image/png,image/webp" style="display:none" /></label></div><div id="dish-img-prev-wrap" class="brand-preview-wrap" style="display:none"><img id="dish-img-prev" class="menu-thumb" alt="Dish preview" /></div><span id="dish-img-err" style="font-size:0.75rem;color:var(--danger)"></span></div>
        </div>
        <div class="form-group"><label>Description</label><input class="input" name="description" value="${escapeHtml(editing?.description || '')}" placeholder="Short appetizing description" /></div>
        <div class="grid-2">
          <div class="form-group"><label>Variants — Final Base Price per Variant (Name: INR)</label><textarea class="textarea" name="variants" rows="2" placeholder="Half: 100&#10;Full: 160">${escapeHtml(varText)}</textarea><span style="font-size:0.75rem;color:var(--text-secondary)">Enter the FULL final base price for each variant (not an extra add-on charge).</span></div>
          <div class="form-group"><label>Add-Ons (one per line: Name: INR)</label><textarea class="textarea" name="addOns" rows="2" placeholder="Butter Naan: 45&#10;Extra Cheese: 40">${escapeHtml(addText)}</textarea></div>
        </div>
        <button class="btn btn-primary btn-sm" type="submit" id="btn-save-item">${editing ? 'Update Menu Item' : '+ Save Menu Item'}</button>
      </form>
      <div class="grid-2">
        ${menuItems.length ? menuItems.map((it) => `<div class="card" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
          <div>
            <span class="diet-mark ${it.veg ? 'veg' : 'nonveg'}"></span>
            <strong>${escapeHtml(it.title)}</strong> — ${formatINR(it.basePricePaise)}
            <div style="font-size:0.78rem;color:var(--text-secondary)">${escapeHtml(it.category || 'Main Course')} • Stock: ${it.stock ?? 50} • ${(it.variants || []).length} var / ${(it.addOns || []).length} add-ons</div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn btn-sm btn-outline" data-edit="${escapeHtml(it.itemId)}">Edit</button>
            <button class="btn btn-sm ${it.availability ? 'btn-secondary' : 'btn-outline'}" data-tog="${escapeHtml(it.itemId)}">${it.availability ? 'In Stock' : 'Out'}</button>
            <button class="btn btn-sm btn-danger" data-del="${escapeHtml(it.itemId)}">Delete</button>
          </div>
        </div>`).join('') : '<div class="empty-state">No dishes added yet.</div>'}
      </div>
    `;
    bindLivePreview(root.querySelector('#dish-img-input'), root.querySelector('#dish-img-prev-wrap'), root.querySelector('#dish-img-prev'), root.querySelector('#dish-img-err'));
    root.querySelector('#dish-img-file')?.addEventListener('change', async (ev) => {
      const file = ev.target.files?.[0];
      if (!file) return;
      try {
        showToast('Compressing & uploading dish image...', 'info');
        const url = await uploadCompressedImage(file, 'dish');
        const inp = root.querySelector('#dish-img-input');
        if (inp) { inp.value = url; inp.dispatchEvent(new Event('input')); }
        showToast('Dish image uploaded!', 'success');
      } catch (err) { showToast(err.message || 'Image upload failed', 'error'); }
    });
    root.querySelector('#btn-cancel-edit')?.addEventListener('click', () => { editingItemId = null; render(); });
    root.querySelector('#add-item-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-save-item');
      btn.disabled = true; btn.textContent = 'Saving...';
      try {
        await workerApi('/api/menu/save', {
          ...(editingItemId ? { itemId: editingItemId } : {}),
          title: f.title.value.trim(),
          category: f.category.value.trim() || 'Main Course',
          description: f.description.value.trim(),
          imageUrl: f.imageUrl.value.trim(),
          basePricePaise: Math.round(Number(f.price.value) * 100),
          veg: f.veg.value === 'true',
          stock: Math.max(0, Math.round(Number(f.stock.value || 50))),
          variants: parseVariantLines(f.variants.value),
          addOns: parseAddOnLines(f.addOns.value),
          availability: true
        });
        editingItemId = null;
        f.reset(); showToast('Menu item saved!', 'success'); scheduleRender(true);
      } catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = '+ Save Menu Item'; }
    });
    root.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => { editingItemId = b.dataset.edit; render(); }));
    root.querySelectorAll('[data-tog]').forEach((b) => b.addEventListener('click', async () => {
      const it = menuItems.find((x) => x.itemId === b.dataset.tog);
      if (!it) return;
      b.disabled = true;
      try {
        await workerApi('/api/menu/save', { ...it, availability: !it.availability });
        showToast('Stock updated', 'info'); scheduleRender(true);
      } catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
    root.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      const it = menuItems.find((x) => x.itemId === b.dataset.del);
      if (!it) return;
      if (!(await confirmDialog('Delete Menu Item?', `Remove "${it.title}" from your menu?`, 'Delete'))) return;
      b.disabled = true;
      try {
        await workerApi('/api/menu/delete', { itemId: it.itemId });
        showToast('Menu item deleted', 'info'); scheduleRender(true);
      } catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
  } else if (activeTab === 'offers') {
    root.innerHTML = `
      ${errBanner}
      <h2 style="margin-top:0">Restaurant Offers &amp; Promo Codes (${offersList.length})</h2>
      <form class="card" id="rest-offer-form" style="margin-bottom:16px">
        <h3 style="margin-top:0">Create Restaurant Promo Offer</h3>
        <div class="grid-3">
          <div class="form-group"><label>Promo Code *</label><input class="input" name="code" required placeholder="e.g. SPICE15" /></div>
          <div class="form-group"><label>Discount Type</label><select class="select" name="discountType"><option value="PERCENT">Percent (%) — up to 50%</option><option value="FLAT">Flat Off (INR)</option></select></div>
          <div class="form-group"><label>Discount Value (% or INR) *</label><input class="input" name="discountValue" type="number" min="1" required placeholder="15" /></div>
        </div>
        <div class="grid-3">
          <div class="form-group"><label>Min Order (INR)</label><input class="input" name="minOrderInr" type="number" min="0" value="149" /></div>
          <div class="form-group"><label>Max Discount Cap (INR)</label><input class="input" name="maxDiscountInr" type="number" min="0" placeholder="100" /></div>
          <div class="form-group"><label>Headline</label><input class="input" name="title" placeholder="e.g. 15% OFF on Orders above ₹149" /></div>
        </div>
        <button class="btn btn-primary btn-sm" type="submit" id="btn-save-offer">+ Publish Restaurant Offer</button>
      </form>
      <div class="grid-2">
        ${offersList.length ? offersList.map((of) => `
          <div class="card" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
            <div>
              <span class="badge badge-orange">${escapeHtml(of.code)}</span>
              <strong style="margin-left:6px">${escapeHtml(of.title)}</strong>
              <div style="font-size:0.78rem;color:var(--text-secondary);margin-top:4px">
                ${of.discountType === 'PERCENT' ? `${of.discountValue}% OFF` : `Flat ${formatINR(of.discountValue)} OFF`} • Min Order ${formatINR(of.minimumOrderPaise)}
              </div>
            </div>
            <button type="button" class="btn btn-sm btn-danger" data-del-offer="${escapeHtml(of.offerId)}">Delete</button>
          </div>`).join('') : '<div class="empty-state">No active restaurant offers yet. Create one above to boost orders!</div>'}
      </div>`;
    root.querySelector('#rest-offer-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-save-offer');
      btn.disabled = true; btn.textContent = 'Saving...';
      try {
        const dt = f.discountType.value;
        const rawVal = Number(f.discountValue.value);
        await workerApi('/api/restaurant/offers/save', {
          code: f.code.value.trim().toUpperCase(),
          discountType: dt,
          discountValue: dt === 'PERCENT' ? Math.round(rawVal) : Math.round(rawVal * 100),
          minimumOrderPaise: Math.round(Number(f.minOrderInr.value || 0) * 100),
          maxDiscountPaise: f.maxDiscountInr.value ? Math.round(Number(f.maxDiscountInr.value) * 100) : null,
          title: f.title.value.trim()
        });
        f.reset(); showToast('Restaurant offer published!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = '+ Publish Restaurant Offer'; }
    });
    root.querySelectorAll('[data-del-offer]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try { await workerApi('/api/restaurant/offers/delete', { offerId: b.dataset.delOffer }); showToast('Offer deleted.', 'info'); }
      catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
  } else if (activeTab === 'reviews') {
    root.innerHTML = `
      ${errBanner}
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:14px">
        <h2 style="margin:0">Customer Ratings &amp; Reviews (${restReviews.length})</h2>
        <span class="badge badge-success" style="font-size:0.95rem">&#9733; ${escapeHtml(restaurantDoc?.ratingAvg || '4.5')} Average (${restaurantDoc?.ratingCount || restReviews.length})</span>
      </div>
      <div class="grid-2">
        ${restReviews.length ? restReviews.map((rv) => `
          <div class="card">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
              <strong>${escapeHtml(rv.customerName || 'Customer')}</strong>
              <span class="badge badge-orange">&#9733; ${escapeHtml(rv.rating)}</span>
            </div>
            <p style="margin:8px 0 4px;font-size:0.9rem">${escapeHtml(rv.comment || 'No comment left.')}</p>
            <div style="font-size:0.75rem;color:var(--text-secondary)">Order #${escapeHtml(rv.orderId || '-')} • ${formatTimeAgo(rv.createdAt)}</div>
          </div>`).join('') : '<div class="empty-state">No customer reviews received yet.</div>'}
      </div>`;
  } else if (activeTab === 'reports') {
    const delivered = orders.filter((o) => o.orderStatus === 'DELIVERED');
    const todayStr = new Date().toISOString().slice(0, 10);
    const monthStr = todayStr.slice(0, 7);
    const todaySales = delivered.filter((o) => String(o.createdAt || '').startsWith(todayStr)).reduce((s, o) => s + Number(o.baseSubtotalPaise || 0), 0);
    const monthSales = delivered.filter((o) => String(o.createdAt || '').startsWith(monthStr)).reduce((s, o) => s + Number(o.baseSubtotalPaise || 0), 0);
    const commBps = Number(restaurantDoc?.commissionBps ?? 1500);
    const totalBase = delivered.reduce((s, o) => s + Number(o.baseSubtotalPaise || 0), 0);
    const totalComm = delivered.reduce((s, o) => s + Number(o.commissionPaise ?? Math.round((Number(o.baseSubtotalPaise || 0) * commBps) / 10000)), 0);
    const netReceivable = Math.max(0, totalBase - totalComm);

    root.innerHTML = `
      ${errBanner}
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:14px">
        <h2 style="margin:0">Sales, Commission &amp; Settlement Reports</h2>
        <button class="btn btn-sm btn-secondary" id="btn-export-sales">Export CSV</button>
      </div>
      <div class="grid-4" style="margin-bottom:18px">
        <div class="kpi-card"><div class="kpi-label">Today's Base Sales</div><div class="kpi-value">${formatINR(todaySales)}</div></div>
        <div class="kpi-card"><div class="kpi-label">This Month Sales</div><div class="kpi-value">${formatINR(monthSales)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Commission (${(commBps / 100).toFixed(1)}%)</div><div class="kpi-value">${formatINR(totalComm)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Net Payout Earned</div><div class="kpi-value">${formatINR(netReceivable)}</div></div>
      </div>
      <h3>Settlement Statements (${settlements.length})</h3>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Settlement</th><th>Orders</th><th>Base Total</th><th>Commission</th><th>Net Payout</th><th>Status</th></tr></thead><tbody>
        ${settlements.length ? settlements.map((s) => `<tr>
          <td><code>${escapeHtml(s.settlementId)}</code><br/><span style="font-size:0.75rem;color:var(--text-secondary)">${formatTimeAgo(s.createdAt)}</span></td>
          <td>${s.orderCount}</td><td>${formatINR(s.baseTotalPaise)}</td><td>${formatINR(s.commissionTotalPaise)}</td>
          <td><strong>${formatINR(s.netPayoutPaise)}</strong></td>
          <td><span class="badge ${s.status === 'PAID' ? 'badge-success' : 'badge-warning'}">${escapeHtml(s.status)}</span></td>
        </tr>`).join('') : '<tr><td colspan="6">No settlements generated by Super Admin yet.</td></tr>'}
      </tbody></table></div>`;
    root.querySelector('#btn-export-sales').addEventListener('click', () => {
      exportRowsToCsv('swadzy_restaurant_sales.csv', ['Order ID', 'Date', 'Status', 'Base INR', 'Commission INR'],
        delivered.map((o) => [o.orderId, o.createdAt, o.orderStatus, (o.baseSubtotalPaise / 100).toFixed(2), ((o.commissionPaise || 0) / 100).toFixed(2)]));
    });
  } else if (activeTab === 'staff') {
    root.innerHTML = `
      ${errBanner}
      <h2 style="margin-top:0">Restaurant &amp; Kitchen Staff (${staffList.length})</h2>
      <form class="card" id="rest-staff-form" style="margin-bottom:16px">
        <h3 style="margin-top:0">Add Kitchen / Manager Staff</h3>
        <div class="grid-4">
          <input class="input" name="name" required placeholder="Staff Name" />
          <input class="input" name="email" type="email" required placeholder="kitchen@restaurant.in" />
          <input class="input" name="password" type="password" minlength="8" required placeholder="Password (8+ chars)" />
          <select class="select" name="staffRole"><option value="kitchen">Kitchen KDS Only</option><option value="restaurant">Restaurant Manager</option></select>
        </div>
        <button class="btn btn-primary btn-sm" style="margin-top:10px" type="submit" id="btn-add-staff">+ Create Staff Login</button>
      </form>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Action</th></tr></thead><tbody>
        ${staffList.length ? staffList.map((st) => `<tr>
          <td><strong>${escapeHtml(st.name)}</strong></td><td>${escapeHtml(st.email)}</td><td>${escapeHtml(st.role)}</td>
          <td><span class="badge ${st.disabled ? 'badge-danger' : 'badge-success'}">${st.disabled ? 'Disabled' : 'Active'}</span></td>
          <td><button class="btn btn-sm btn-outline" data-stog="${escapeHtml(st.staffUid)}" data-dis="${st.disabled ? '0' : '1'}">${st.disabled ? 'Reactivate' : 'Disable'}</button></td>
        </tr>`).join('') : '<tr><td colspan="5">No extra staff accounts added yet.</td></tr>'}
      </tbody></table></div>`;
    root.querySelector('#rest-staff-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-add-staff');
      btn.disabled = true; btn.textContent = 'Creating...';
      try {
        await workerApi('/api/restaurant/staff/create', { name: f.name.value, email: f.email.value, password: f.password.value, staffRole: f.staffRole.value });
        f.reset(); showToast('Staff login created!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = '+ Create Staff Login'; }
    });
    root.querySelectorAll('[data-stog]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await workerApi('/api/restaurant/staff/toggle', { staffUid: b.dataset.stog, disabled: b.dataset.dis === '1' });
        showToast('Staff access updated!', 'info');
      } catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
  } else if (activeTab === 'profile') {
    const curLat = parseOptionalCoord(restaurantDoc?.lat, -90, 90);
    const curLng = parseOptionalCoord(restaurantDoc?.lng, -180, 180);
    const hasSavedCoords = curLat !== null && curLng !== null;
    const isLegacyRewa = isDefaultLegacyRewaCoords(curLat, curLng, restaurantDoc?.locationVerified === true);
    const previewLoc = pendingShopGps || (hasSavedCoords ? { lat: curLat, lng: curLng, accuracyMeters: restaurantDoc?.locationAccuracyMeters ?? null } : null);
    const pendingAcc = pendingShopGps ? evaluateGpsAccuracy(pendingShopGps.accuracyMeters) : null;

    root.innerHTML = `
      ${errBanner}
      <h2 style="margin-top:0">Restaurant Profile, Shop GPS &amp; Schedule</h2>

      <div class="card" style="max-width:640px;margin-bottom:16px;border:${(!hasSavedCoords || isLegacyRewa) ? '2px solid var(--danger)' : '1px solid var(--border-color)'}">
        <h3 style="margin-top:0">Shop GPS Location</h3>
        ${!hasSavedCoords
          ? '<div class="badge badge-danger" style="margin-bottom:8px;white-space:normal">Shop GPS location set nahi hai! Sahi distance aur radius check ke liye shop ke andar khade hokar GPS save karein.</div>'
          : (isLegacyRewa
              ? '<div class="badge badge-danger" style="margin-bottom:8px;white-space:normal">Warning: Is shop par purana default Rewa coordinate (24.5385, 81.3070) save hai! Isse galat per-km charge lag sakta hai — apni asli shop ka GPS set karein.</div>'
              : `<div style="font-size:0.86rem;margin-bottom:8px"><strong>Saved Location:</strong> ${curLat.toFixed(5)}, ${curLng.toFixed(5)} ${restaurantDoc?.locationAccuracyMeters ? `(±${restaurantDoc.locationAccuracyMeters}m)` : ''} <span class="badge badge-success">Verified</span></div>`)}
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-rest-shop-gps">Use this phone's GPS as shop location</button>
          ${pendingShopGps ? `<span class="badge ${pendingAcc?.isLowAccuracy ? 'badge-warning' : 'badge-info'}">Captured: ${pendingShopGps.lat.toFixed(5)}, ${pendingShopGps.lng.toFixed(5)} (±${pendingShopGps.accuracyMeters}m)</span>` : ''}
        </div>
        ${pendingAcc?.isLowAccuracy ? `<div style="font-size:0.8rem;color:var(--warning);font-weight:600;margin-bottom:8px">${escapeHtml(pendingAcc.warningMessage)}</div>` : ''}
        <div class="tracking-map-box" id="rest-shop-map-preview" style="height:200px"><div class="map-fallback-note">${previewLoc ? 'Loading shop map preview...' : 'Shop GPS capture karein map preview dekhne ke liye.'}</div></div>
        ${pendingShopGps ? `
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
            <button type="button" class="btn btn-primary btn-sm" id="btn-confirm-shop-gps">Confirm &amp; Save Shop Location</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-cancel-shop-gps">Cancel</button>
          </div>` : ''}
      </div>

      <form class="card" id="rest-prof-form" style="max-width:640px">
        <div class="grid-2">
          <div class="form-group"><label>Phone</label><input class="input" name="phone" value="${escapeHtml(restaurantDoc?.phone || '')}" /></div>
          <div class="form-group"><label>Opening / Closing Schedule</label><input class="input" name="openingHours" value="${escapeHtml(restaurantDoc?.openingHours || '10:00 AM - 11:00 PM')}" /></div>
        </div>
        <div class="form-group"><label>Description</label><textarea class="textarea" name="description" rows="2">${escapeHtml(restaurantDoc?.description || '')}</textarea></div>
        <div class="grid-2">
          <div class="form-group">
            <label>Restaurant Logo (Upload or URL)</label>
            <div style="display:flex;gap:6px"><input class="input" name="logoUrl" id="prof-logo-input" value="${escapeHtml(restaurantDoc?.logoUrl || '')}" placeholder="https://... or /api/media/..." /><label class="btn btn-sm btn-secondary" style="flex-shrink:0;cursor:pointer">Upload<input type="file" id="prof-logo-file" accept="image/jpeg,image/png,image/webp" style="display:none" /></label></div>
            <span style="font-size:0.75rem;color:var(--text-secondary)">Recommended: Square 1:1 (e.g. 256×256 px, PNG/WebP/JPG)</span>
            <div id="prof-logo-wrap" class="brand-preview-wrap" style="display:none"><img id="prof-logo-prev" class="rest-logo-lg" alt="Logo preview" /></div>
            <span id="prof-logo-err" style="font-size:0.75rem;color:var(--danger)"></span>
          </div>
          <div class="form-group">
            <label>Restaurant Banner (Upload or URL)</label>
            <div style="display:flex;gap:6px"><input class="input" name="bannerUrl" id="prof-banner-input" value="${escapeHtml(restaurantDoc?.bannerUrl || restaurantDoc?.imageUrl || '')}" placeholder="https://... or /api/media/..." /><label class="btn btn-sm btn-secondary" style="flex-shrink:0;cursor:pointer">Upload<input type="file" id="prof-banner-file" accept="image/jpeg,image/png,image/webp" style="display:none" /></label></div>
            <span style="font-size:0.75rem;color:var(--text-secondary)">Recommended: Wide 16:9 / 2:1 (e.g. 1200×600 px, JPG/WebP/PNG)</span>
            <div id="prof-banner-wrap" class="brand-preview-wrap" style="display:none"><img id="prof-banner-prev" class="brand-banner-preview" alt="Banner preview" /></div>
            <span id="prof-banner-err" style="font-size:0.75rem;color:var(--danger)"></span>
          </div>
        </div>
        <div class="grid-3">
          <div class="form-group"><label>Default Prep (mins)</label><input class="input" name="defaultPrepMins" type="number" min="5" max="120" value="${restaurantDoc?.defaultPrepMins ?? 20}" /></div>
          <div class="form-group"><label>Delivery Radius (km, 0 = no limit)</label><input class="input" name="deliveryRadiusKm" type="number" min="0" max="50" value="${restaurantDoc?.deliveryRadiusKm ?? 0}" /></div>
          <div class="form-group"><label>Min Order (INR)</label><input class="input" name="minimumOrderInr" type="number" min="0" value="${((restaurantDoc?.minimumOrderPaise ?? 9900) / 100).toFixed(0)}" /></div>
        </div>
        <button class="btn btn-primary" type="submit" id="btn-save-prof">Save Profile Changes</button>
      </form>`;

    if (previewLoc) {
      renderShopLocationPreviewMap('rest-shop-map-preview', {
        lat: previewLoc.lat,
        lng: previewLoc.lng,
        name: restaurantDoc?.name || 'Your Shop',
        accuracyMeters: previewLoc.accuracyMeters
      });
    }
    if (profFormDraft) {
      const pf = root.querySelector('#rest-prof-form');
      if (pf) {
        if (profFormDraft.phone !== undefined) pf.phone.value = profFormDraft.phone;
        if (profFormDraft.openingHours !== undefined) pf.openingHours.value = profFormDraft.openingHours;
        if (profFormDraft.description !== undefined) pf.description.value = profFormDraft.description;
        if (profFormDraft.logoUrl !== undefined) pf.logoUrl.value = profFormDraft.logoUrl;
        if (profFormDraft.bannerUrl !== undefined) pf.bannerUrl.value = profFormDraft.bannerUrl;
        if (profFormDraft.defaultPrepMins !== undefined) pf.defaultPrepMins.value = profFormDraft.defaultPrepMins;
        if (profFormDraft.deliveryRadiusKm !== undefined) pf.deliveryRadiusKm.value = profFormDraft.deliveryRadiusKm;
        if (profFormDraft.minimumOrderInr !== undefined) pf.minimumOrderInr.value = profFormDraft.minimumOrderInr;
      }
    }
    const snapshotProfDraft = () => {
      const pf = root.querySelector('#rest-prof-form');
      if (!pf) return;
      profFormDraft = {
        phone: pf.phone.value, openingHours: pf.openingHours.value, description: pf.description.value,
        logoUrl: pf.logoUrl.value, bannerUrl: pf.bannerUrl.value,
        defaultPrepMins: pf.defaultPrepMins.value, deliveryRadiusKm: pf.deliveryRadiusKm.value, minimumOrderInr: pf.minimumOrderInr.value
      };
    };
    root.querySelector('#btn-rest-shop-gps')?.addEventListener('click', async (e) => {
      snapshotProfDraft();
      const btn = e.currentTarget;
      const orig = btn.textContent;
      btn.disabled = true; btn.textContent = 'Locating Phone GPS...';
      try {
        const pos = await requestBrowserGps();
        pendingShopGps = { lat: pos.lat, lng: pos.lng, accuracyMeters: pos.accuracyMeters };
        showToast(`GPS captured (±${pos.accuracyMeters}m). Map par verify karke Confirm dabayein.`, 'info');
        render();
      } catch (err) {
        showToast(err.message, 'error');
        btn.disabled = false; btn.textContent = orig;
      }
    });
    root.querySelector('#btn-cancel-shop-gps')?.addEventListener('click', () => {
      pendingShopGps = null;
      render();
    });
    root.querySelector('#btn-confirm-shop-gps')?.addEventListener('click', async (e) => {
      if (!pendingShopGps) return;
      const ok = await confirmDialog(
        'Confirm Shop Location?',
        `Save ${pendingShopGps.lat.toFixed(5)}, ${pendingShopGps.lng.toFixed(5)} (±${pendingShopGps.accuracyMeters}m) as your shop GPS location?`,
        'Confirm & Save'
      );
      if (!ok) return;
      const btn = e.currentTarget;
      btn.disabled = true; btn.textContent = 'Saving...';
      try {
        await workerApi('/api/restaurant/profile', {
          lat: pendingShopGps.lat,
          lng: pendingShopGps.lng,
          locationAccuracyMeters: pendingShopGps.accuracyMeters
        });
        pendingShopGps = null;
        showToast('Shop GPS location saved!', 'success');
        render();
      } catch (err) {
        showToast(err.message, 'error');
        btn.disabled = false; btn.textContent = 'Confirm & Save Shop Location';
      }
    });

    bindLivePreview(root.querySelector('#prof-logo-input'), root.querySelector('#prof-logo-wrap'), root.querySelector('#prof-logo-prev'), root.querySelector('#prof-logo-err'));
    bindLivePreview(root.querySelector('#prof-banner-input'), root.querySelector('#prof-banner-wrap'), root.querySelector('#prof-banner-prev'), root.querySelector('#prof-banner-err'));
    const wireImgUpload = (fileSel, inpSel, purpose) => {
      root.querySelector(fileSel)?.addEventListener('change', async (ev) => {
        const file = ev.target.files?.[0];
        if (!file) return;
        try {
          showToast(`Uploading ${purpose}...`, 'info');
          const url = await uploadCompressedImage(file, purpose);
          const inp = root.querySelector(inpSel);
          if (inp) { inp.value = url; inp.dispatchEvent(new Event('input')); }
          showToast(`${purpose} uploaded! Click Save Profile Changes.`, 'success');
        } catch (err) { showToast(err.message || 'Upload failed', 'error'); }
      });
    };
    wireImgUpload('#prof-logo-file', '#prof-logo-input', 'logo');
    wireImgUpload('#prof-banner-file', '#prof-banner-input', 'banner');
    root.querySelector('#rest-prof-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-save-prof');
      btn.disabled = true; btn.textContent = 'Saving...';
      try {
        await workerApi('/api/restaurant/profile', {
          phone: f.phone.value.trim(),
          openingHours: f.openingHours.value.trim(),
          description: f.description.value.trim(),
          logoUrl: f.logoUrl.value.trim(),
          bannerUrl: f.bannerUrl.value.trim(),
          defaultPrepMins: Number(f.defaultPrepMins.value),
          deliveryRadiusKm: Math.max(0, Number(f.deliveryRadiusKm.value || 0)),
          minimumOrderPaise: Math.round(Number(f.minimumOrderInr.value || 0) * 100)
        });
        profFormDraft = null;
        showToast('Restaurant profile saved!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = 'Save Profile Changes'; }
    });
  }
}

async function startSession(sess) {
  session = sess;
  listenError = '';
  clearUnsubs();
  renderHeader();
  render();

  const restId = session.claims?.restaurantId;
  if (!restId) { listenError = 'Account is missing restaurantId claim.'; render(); return; }
  const fb = await getFirebaseServices();
  const { db, fsMod } = fb;
  const onErr = (label) => (err) => { console.error(`[Restaurant ${label}]`, err); listenError = `${label}: ${err.message || err.code}`; scheduleRender(true); };

  unsubs.push(
    fsMod.onSnapshot(fsMod.doc(db, 'restaurants', restId), (s) => { if (s.exists()) { restaurantDoc = s.data(); scheduleRender(); } }, onErr('restaurant')),
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'restaurantMenuItems'), fsMod.where('restaurantId', '==', restId)), (snap) => {
      menuItems = snap.docs.map((d) => ({ itemId: d.id, ...d.data() })).sort((a, b) => String(a.title || '').localeCompare(String(b.title || '')));
      scheduleRender();
    }, onErr('menu')),
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'restaurantOrders'), fsMod.where('restaurantId', '==', restId)), (snap) => {
      orders = snap.docs.map((d) => ({ orderId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      scheduleRender();
    }, onErr('orders')),
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'settlements'), fsMod.where('restaurantId', '==', restId)), (snap) => {
      settlements = snap.docs.map((d) => ({ settlementId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      scheduleRender();
    }, () => {}),
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'restaurantStaff'), fsMod.where('restaurantId', '==', restId)), (snap) => {
      staffList = snap.docs.map((d) => ({ staffUid: d.id, ...d.data() }));
      scheduleRender();
    }, () => {}),
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'restaurantOffers'), fsMod.where('restaurantId', '==', restId)), (snap) => {
      offersList = snap.docs.map((d) => ({ offerId: d.id, ...d.data() }));
      scheduleRender();
    }, () => {}),
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'reviews'), fsMod.where('restaurantId', '==', restId)), (snap) => {
      restReviews = snap.docs.map((d) => ({ reviewId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      scheduleRender();
    }, () => {}),
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'notifications'), fsMod.where('targetUid', '==', session.uid)), (snap) => {
      notifications = snap.docs.map((d) => ({ notifId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      renderHeader();
    }, () => {})
  );
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    enableFcmPushNotifications({ swPath: '/sw-restaurant.js', silent: true }).catch(() => {});
  }
}

document.querySelectorAll('[data-rtab]').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.rtab === 'kds') { window.location.href = '/kitchen.html'; return; }
  activeTab = b.dataset.rtab;
  document.querySelectorAll('[data-rtab]').forEach((x) => x.classList.toggle('active', x === b));
  render();
}));

(async function boot() {
  const { session: s, mismatchRole, mismatchEmail } = await getVerifiedStaffSession('restaurant');
  if (s) await startSession(s);
  else { renderHeader(); render(mismatchRole ? { mismatchRole, mismatchEmail } : null); }
})();
