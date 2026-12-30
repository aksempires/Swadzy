import { getFirebaseServices } from './firebase-client.js';
import { getVerifiedStaffSession, renderStaffLoginCard, workerApi, staffLogout } from './staff-auth.js';
import { STATUS_LABELS, statusBadgeClass } from './state-machine.js';
import { escapeHtml, formatINR, formatTimeAgo, showToast, playOrderAlertTone, registerServiceWorker } from './ui-utils.js';

registerServiceWorker();

let session = null;
let restaurantDoc = null;
let menuItems = [];
let orders = [];
let activeTab = 'orders';
let lastPlacedCount = 0;
let unsubs = [];
let renderQueued = false;
let listenError = '';

function scheduleRender(force = false) {
  if (!force && activeTab === 'menu' && document.activeElement?.closest('#add-item-form')) return;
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
  hdr.innerHTML = `
    <a class="btn btn-sm btn-secondary" href="/kitchen.html">Kitchen KDS</a>
    <button class="btn btn-sm btn-outline" id="btn-rest-logout">Logout</button>`;
  hdr.querySelector('#btn-rest-logout').addEventListener('click', () => {
    clearUnsubs();
    staffLogout(() => { session = null; restaurantDoc = null; menuItems = []; orders = []; renderHeader(); render(); });
  });
}

function render(mismatchInfo = null) {
  const root = document.getElementById('restaurant-root');
  const sidebar = document.getElementById('rest-sidebar');
  if (!root) return;
  if (!session) {
    if (sidebar) sidebar.style.display = 'none';
    renderStaffLoginCard(
      root,
      'Restaurant Partner Login',
      'Sign in with your restaurant email & password provided by Swadzy Admin.',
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
    return;
  }

  if (sidebar) sidebar.style.display = '';
  const restName = restaurantDoc?.name || 'Your Restaurant';
  const errBanner = listenError ? `<div class="card" style="background:var(--danger-bg);color:var(--danger);margin-bottom:12px"><strong>Sync Error:</strong> ${escapeHtml(listenError)}</div>` : '';

  const placedCount = orders.filter((o) => o.orderStatus === 'PLACED').length;
  if (placedCount > lastPlacedCount) playOrderAlertTone();
  lastPlacedCount = placedCount;

  if (activeTab === 'orders') {
    root.innerHTML = `
      ${errBanner}
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;flex-wrap:wrap;gap:8px">
        <h2 style="margin:0">${escapeHtml(restName)} — Live Orders (${orders.length})</h2>
        <span class="badge ${restaurantDoc?.isOpen ? 'badge-success' : 'badge-danger'}">${restaurantDoc ? (restaurantDoc.isOpen ? 'Open' : 'Closed') : 'Syncing...'}</span>
      </div>
      ${orders.length ? orders.map((o) => `
        <div class="card" style="margin-bottom:12px">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
            <div><strong>#${escapeHtml(o.orderId)}</strong> • ${formatTimeAgo(o.createdAt)} • Base: <strong>${formatINR(o.baseSubtotalPaise)}</strong></div>
            <span class="badge ${statusBadgeClass(o.orderStatus)}">${escapeHtml(STATUS_LABELS[o.orderStatus] || o.orderStatus)}</span>
          </div>
          <div style="margin:8px 0;font-size:0.9rem">${(o.itemSnapshots || []).map((i) => `${i.quantity}x ${escapeHtml(i.title)} (${formatINR(i.basePricePaise)})`).join(', ')}</div>
          ${o.customerInstructions ? `<div class="badge badge-warning" style="margin-bottom:8px">Note: ${escapeHtml(o.customerInstructions)}</div>` : ''}
          ${o.orderStatus === 'RIDER_ASSIGNED' ? `<div class="badge badge-info" style="margin-bottom:8px">Rider Pickup OTP: <strong>${escapeHtml(o.pickupOtp)}</strong></div>` : ''}
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            ${o.orderStatus === 'PLACED' ? `<button class="btn btn-sm btn-success" data-st="${escapeHtml(o.orderId)}" data-next="ACCEPTED">Accept</button><button class="btn btn-sm btn-danger" data-st="${escapeHtml(o.orderId)}" data-next="REJECTED">Reject</button>` : ''}
            ${o.orderStatus === 'ACCEPTED' ? `<button class="btn btn-sm btn-primary" data-st="${escapeHtml(o.orderId)}" data-next="PREPARING">Start Preparing</button>` : ''}
            ${o.orderStatus === 'PREPARING' ? `<button class="btn btn-sm btn-success" data-st="${escapeHtml(o.orderId)}" data-next="READY_FOR_PICKUP">Mark Ready for Pickup</button>` : ''}
          </div>
        </div>`).join('') : '<div class="empty-state">No orders yet.</div>'}
    `;
    root.querySelectorAll('[data-st]').forEach((b) => b.addEventListener('click', async () => {
      const orig = b.textContent;
      b.disabled = true; b.textContent = 'Updating...';
      try {
        await workerApi('/api/orders/status', { orderId: b.dataset.st, nextStatus: b.dataset.next });
        showToast(`Order updated to ${STATUS_LABELS[b.dataset.next] || b.dataset.next}`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
        b.disabled = false; b.textContent = orig;
      }
    }));
  } else if (activeTab === 'menu') {
    root.innerHTML = `
      ${errBanner}
      <h2 style="margin-top:0">Menu &amp; Stock (${menuItems.length})</h2>
      <form class="card" id="add-item-form" style="margin-bottom:16px">
        <h3 style="margin-top:0">Add Menu Item (Base Price)</h3>
        <div class="grid-3">
          <input class="input" name="title" required placeholder="Dish Name" />
          <input class="input" name="price" type="number" min="1" step="0.5" required placeholder="Base Price (INR)" />
          <select class="select" name="veg"><option value="true">Veg</option><option value="false">Non-Veg</option></select>
        </div>
        <div class="form-group" style="margin-top:10px"><input class="input" name="description" placeholder="Short description" /></div>
        <button class="btn btn-primary btn-sm" type="submit" id="btn-save-item">+ Save Item</button>
      </form>
      <div class="grid-2">
        ${menuItems.length ? menuItems.map((it) => `<div class="card" style="display:flex;justify-content:space-between;align-items:center;gap:10px">
          <div><span class="diet-mark ${it.veg ? 'veg' : 'nonveg'}"></span> <strong>${escapeHtml(it.title)}</strong> — ${formatINR(it.basePricePaise)}</div>
          <button class="btn btn-sm ${it.availability ? 'btn-secondary' : 'btn-outline'}" data-tog="${escapeHtml(it.itemId)}">${it.availability ? 'In Stock' : 'Out'}</button>
        </div>`).join('') : '<div class="empty-state">No dishes added yet.</div>'}
      </div>
    `;
    root.querySelector('#add-item-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-save-item');
      btn.disabled = true; btn.textContent = 'Saving...';
      try {
        await workerApi('/api/menu/save', {
          title: f.title.value.trim(),
          description: f.description.value.trim(),
          basePricePaise: Math.round(Number(f.price.value) * 100),
          veg: f.veg.value === 'true',
          availability: true
        });
        f.reset(); showToast('Menu item saved!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = '+ Save Item'; }
    });
    root.querySelectorAll('[data-tog]').forEach((b) => b.addEventListener('click', async () => {
      const it = menuItems.find((x) => x.itemId === b.dataset.tog);
      if (!it) return;
      b.disabled = true;
      try {
        await workerApi('/api/menu/save', { ...it, availability: !it.availability });
        showToast('Stock updated', 'info');
      } catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
  } else if (activeTab === 'profile') {
    root.innerHTML = `
      <h2 style="margin-top:0">Restaurant Profile</h2>
      <div class="card" style="max-width:540px">
        <p><strong>Name:</strong> ${escapeHtml(restaurantDoc?.name || restName)}<br/>
        <strong>Address:</strong> ${escapeHtml(restaurantDoc?.address || '-')}<br/>
        <strong>Hours:</strong> ${escapeHtml(restaurantDoc?.openingHours || '-')}<br/>
        <strong>Status:</strong> ${restaurantDoc?.isOpen ? 'Open' : 'Closed'}<br/>
        <strong>Restaurant ID:</strong> <code>${escapeHtml(session.claims.restaurantId || '')}</code></p>
        <p style="font-size:0.82rem;color:var(--text-secondary)">To update restaurant credentials or Open/Closed status, contact Swadzy Super Admin.</p>
      </div>`;
  }
}

async function startSession(sess) {
  session = sess;
  listenError = '';
  clearUnsubs();
  renderHeader();
  render();

  const restId = session.claims?.restaurantId;
  if (!restId) {
    listenError = 'Account is missing restaurantId claim. Ask Super Admin to re-create this restaurant account.';
    render();
    return;
  }

  const fb = await getFirebaseServices();
  const { db, fsMod } = fb;
  const onErr = (label) => (err) => {
    console.error(`[Restaurant ${label}]`, err);
    listenError = `${label}: ${err.message || err.code}`;
    scheduleRender(true);
  };

  unsubs.push(
    fsMod.onSnapshot(fsMod.doc(db, 'restaurants', restId), (s) => {
      if (s.exists()) { restaurantDoc = s.data(); scheduleRender(); }
    }, onErr('restaurant')),
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'restaurantMenuItems'), fsMod.where('restaurantId', '==', restId)), (snap) => {
      menuItems = snap.docs.map((d) => ({ itemId: d.id, ...d.data() }))
        .sort((a, b) => String(a.title || '').localeCompare(String(b.title || '')));
      scheduleRender();
    }, onErr('menu')),
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'restaurantOrders'), fsMod.where('restaurantId', '==', restId)), (snap) => {
      orders = snap.docs.map((d) => ({ orderId: d.id, ...d.data() }))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      scheduleRender();
    }, onErr('orders'))
  );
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
