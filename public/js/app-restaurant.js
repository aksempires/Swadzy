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

function renderHeader() {
  const hdr = document.getElementById('header-actions');
  if (!hdr) return;
  if (!session) { hdr.innerHTML = ''; return; }
  hdr.innerHTML = `<button class="btn btn-sm btn-outline" id="btn-rest-logout">Logout</button>`;
  hdr.querySelector('#btn-rest-logout').addEventListener('click', staffLogout);
}

function render() {
  const root = document.getElementById('restaurant-root');
  const sidebar = document.getElementById('rest-sidebar');
  if (!session) {
    if (sidebar) sidebar.style.display = 'none';
    renderStaffLoginCard(root, 'Restaurant Partner Login', 'Sign in with your restaurant email & password provided by Swadzy Admin.', () => location.reload());
    return;
  }
  if (sidebar) sidebar.style.display = '';
  const restName = restaurantDoc?.name || 'Your Restaurant';

  const placedCount = orders.filter((o) => o.orderStatus === 'PLACED').length;
  if (placedCount > lastPlacedCount) playOrderAlertTone();
  lastPlacedCount = placedCount;

  if (activeTab === 'orders') {
    root.innerHTML = `
      <h2 style="margin:0 0 14px">${escapeHtml(restName)} — Live Orders</h2>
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
      try {
        await workerApi('/api/orders/status', { orderId: b.dataset.st, nextStatus: b.dataset.next });
        showToast(`Order updated to ${b.dataset.next}`, 'success');
      } catch (err) { showToast(err.message, 'error'); }
    }));
  } else if (activeTab === 'menu') {
    root.innerHTML = `
      <h2 style="margin-top:0">Menu &amp; Stock (${menuItems.length})</h2>
      <form class="card" id="add-item-form" style="margin-bottom:16px">
        <h3 style="margin-top:0">Add Menu Item (Base Price)</h3>
        <div class="grid-3">
          <input class="input" name="title" required placeholder="Dish Name" />
          <input class="input" name="price" type="number" min="1" required placeholder="Base Price (INR)" />
          <select class="select" name="veg"><option value="true">Veg</option><option value="false">Non-Veg</option></select>
        </div>
        <div class="form-group" style="margin-top:10px"><input class="input" name="description" placeholder="Short description" /></div>
        <button class="btn btn-primary btn-sm" type="submit">+ Save Item</button>
      </form>
      <div class="grid-2">
        ${menuItems.map((it) => `<div class="card" style="display:flex;justify-content:space-between;align-items:center;gap:10px">
          <div><span class="diet-mark ${it.veg ? 'veg' : 'nonveg'}"></span> <strong>${escapeHtml(it.title)}</strong> — ${formatINR(it.basePricePaise)}</div>
          <button class="btn btn-sm btn-secondary" data-tog="${escapeHtml(it.itemId)}">${it.availability ? 'In Stock' : 'Out'}</button>
        </div>`).join('')}
      </div>
    `;
    root.querySelector('#add-item-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target;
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
    });
    root.querySelectorAll('[data-tog]').forEach((b) => b.addEventListener('click', async () => {
      const it = menuItems.find((x) => x.itemId === b.dataset.tog);
      if (!it) return;
      try {
        await workerApi('/api/menu/save', { ...it, availability: !it.availability });
        showToast('Stock updated', 'info');
      } catch (err) { showToast(err.message, 'error'); }
    }));
  } else if (activeTab === 'profile') {
    root.innerHTML = `
      <h2 style="margin-top:0">Restaurant Profile</h2>
      <div class="card" style="max-width:540px">
        <p><strong>Name:</strong> ${escapeHtml(restaurantDoc?.name || '')}<br/>
        <strong>Address:</strong> ${escapeHtml(restaurantDoc?.address || '')}<br/>
        <strong>Hours:</strong> ${escapeHtml(restaurantDoc?.openingHours || '')}<br/>
        <strong>Status:</strong> ${restaurantDoc?.isOpen ? 'Open' : 'Closed'}</p>
        <p style="font-size:0.82rem;color:var(--text-secondary)">To update restaurant credentials or status, contact Swadzy Super Admin.</p>
      </div>`;
  } else if (activeTab === 'kds') {
    window.location.href = '/kitchen.html';
  }
}

document.querySelectorAll('[data-rtab]').forEach((b) => b.addEventListener('click', () => {
  activeTab = b.dataset.rtab;
  document.querySelectorAll('[data-rtab]').forEach((x) => x.classList.toggle('active', x === b));
  render();
}));

(async function boot() {
  session = await getVerifiedStaffSession('restaurant');
  renderHeader();
  render();
  if (!session) return;

  const restId = session.claims.restaurantId;
  const fb = await getFirebaseServices();
  const { db, fsMod } = fb;

  fsMod.onSnapshot(fsMod.doc(db, 'restaurants', restId), (s) => {
    if (s.exists()) { restaurantDoc = s.data(); render(); }
  });
  fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'restaurantMenuItems'), fsMod.where('restaurantId', '==', restId)), (snap) => {
    menuItems = snap.docs.map((d) => ({ itemId: d.id, ...d.data() }));
    render();
  });
  fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'restaurantOrders'), fsMod.where('restaurantId', '==', restId)), (snap) => {
    orders = snap.docs.map((d) => ({ orderId: d.id, ...d.data() }))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    render();
  });
})();
