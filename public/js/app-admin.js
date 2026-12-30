import { getFirebaseServices } from './firebase-client.js';
import { getVerifiedStaffSession, renderStaffLoginCard, workerApi, staffLogout } from './staff-auth.js';
import { STATUS_LABELS, statusBadgeClass } from './state-machine.js';
import { escapeHtml, formatINR, showToast, registerServiceWorker } from './ui-utils.js';

registerServiceWorker();

let session = null;
let restaurants = [];
let riders = [];
let adminOrders = [];
let activeTab = 'overview';

function renderHeader() {
  const hdr = document.getElementById('header-actions');
  if (!hdr) return;
  if (!session) { hdr.innerHTML = ''; return; }
  hdr.innerHTML = `<button class="btn btn-sm btn-outline" id="btn-adm-logout">Logout</button>`;
  hdr.querySelector('#btn-adm-logout').addEventListener('click', staffLogout);
}

function render() {
  const root = document.getElementById('admin-root');
  if (!session) {
    renderStaffLoginCard(root, 'Swadzy Super Admin Login', 'Sign in with your Super Admin credentials stored in Worker Secrets.', () => location.reload());
    return;
  }

  const totalMargin = adminOrders.reduce((s, o) => s + Number(o.marginPaise || 0), 0);
  const gmv = adminOrders.reduce((s, o) => s + Number(o.totalPaise || 0), 0);

  if (activeTab === 'overview') {
    root.innerHTML = `
      <h2 style="margin-top:0">Super Admin Overview</h2>
      <div class="grid-4" style="margin-bottom:18px">
        <div class="kpi-card"><div class="kpi-label">Orders</div><div class="kpi-value">${adminOrders.length}</div></div>
        <div class="kpi-card"><div class="kpi-label">GMV</div><div class="kpi-value">${formatINR(gmv)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Total Markup Margin</div><div class="kpi-value">${formatINR(totalMargin)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Restaurants / Riders</div><div class="kpi-value">${restaurants.length} / ${riders.length}</div></div>
      </div>`;
  } else if (activeTab === 'restaurants') {
    root.innerHTML = `
      <h2 style="margin-top:0">Restaurants (${restaurants.length})</h2>
      <form class="card" id="adm-rest-form" style="margin-bottom:16px">
        <h3 style="margin-top:0">Add Restaurant (With Dedicated Login &amp; 10% Hidden Markup)</h3>
        <div class="grid-2">
          <div class="form-group"><label>Restaurant Name *</label><input class="input" name="name" required /></div>
          <div class="form-group"><label>Address *</label><input class="input" name="address" required /></div>
        </div>
        <div class="grid-2">
          <div class="form-group"><label>Login Email (Unique) *</label><input class="input" name="email" type="email" required placeholder="dhaba@swadzy.in" /></div>
          <div class="form-group"><label>Login Password (min 8 chars) *</label><input class="input" name="password" type="password" minlength="8" required /></div>
        </div>
        <div class="grid-2">
          <div class="form-group"><label>Cuisines *</label><input class="input" name="cuisines" required placeholder="North Indian, Thali" /></div>
          <div class="form-group"><label>Phone</label><input class="input" name="phone" placeholder="+91-..." /></div>
        </div>
        <button class="btn btn-primary" type="submit" id="btn-add-r">+ Create Restaurant &amp; Login</button>
      </form>
      <div class="card" style="margin-bottom:16px">
        <h3 style="margin-top:0">Reset Staff Password / Disable Account</h3>
        <form id="adm-reset-form" style="display:flex;gap:8px;flex-wrap:wrap">
          <input class="input" name="email" type="email" required placeholder="Staff email" style="flex:1;min-width:180px" />
          <input class="input" name="newPassword" type="password" minlength="8" placeholder="New password (optional)" style="flex:1;min-width:180px" />
          <select class="select" name="disabled" style="width:auto"><option value="false">Keep Active</option><option value="true">Disable Account</option></select>
          <button class="btn btn-secondary" type="submit">Update &amp; Revoke Old Sessions</button>
        </form>
      </div>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Restaurant</th><th>Address</th><th>Markup</th><th>Status</th></tr></thead><tbody>
        ${restaurants.map((r) => `<tr><td><strong>${escapeHtml(r.name)}</strong></td><td>${escapeHtml(r.address)}</td><td>${r.markupEnabled ? '10% ON' : '0%'}</td><td>${r.isOpen ? 'Open' : 'Closed'}</td></tr>`).join('')}
      </tbody></table></div>`;

    root.querySelector('#adm-rest-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-add-r');
      btn.disabled = true;
      try {
        await workerApi('/api/admin/restaurants', {
          name: f.name.value, address: f.address.value, email: f.email.value, password: f.password.value,
          cuisines: f.cuisines.value, phone: f.phone.value
        });
        f.reset(); showToast('Restaurant & login created!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; }
    });
    root.querySelector('#adm-reset-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target;
      try {
        await workerApi('/api/admin/staff/reset', {
          email: f.email.value, newPassword: f.newPassword.value || undefined, disabled: f.disabled.value === 'true'
        });
        f.reset(); showToast('Password/status updated & old sessions revoked!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    });
  } else if (activeTab === 'riders') {
    root.innerHTML = `
      <h2 style="margin-top:0">Riders (${riders.length})</h2>
      <form class="card" id="adm-rider-form" style="margin-bottom:16px">
        <h3 style="margin-top:0">Create Rider Account</h3>
        <div class="grid-2">
          <div class="form-group"><label>Name *</label><input class="input" name="name" required /></div>
          <div class="form-group"><label>Phone</label><input class="input" name="phone" /></div>
        </div>
        <div class="grid-3">
          <div class="form-group"><label>Vehicle</label><input class="input" name="vehicle" placeholder="MP-17-..." /></div>
          <div class="form-group"><label>Login Email *</label><input class="input" name="email" type="email" required /></div>
          <div class="form-group"><label>Password (8+ chars) *</label><input class="input" name="password" type="password" minlength="8" required /></div>
        </div>
        <button class="btn btn-primary" type="submit">+ Create Rider</button>
      </form>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Name</th><th>Email</th><th>Vehicle</th></tr></thead><tbody>
        ${riders.map((r) => `<tr><td><strong>${escapeHtml(r.name)}</strong></td><td>${escapeHtml(r.email || '')}</td><td>${escapeHtml(r.vehicle || '')}</td></tr>`).join('')}
      </tbody></table></div>`;
    root.querySelector('#adm-rider-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target;
      try {
        await workerApi('/api/admin/riders', { name: f.name.value, phone: f.phone.value, vehicle: f.vehicle.value, email: f.email.value, password: f.password.value });
        f.reset(); showToast('Rider created!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    });
  } else if (activeTab === 'orders') {
    root.innerHTML = `
      <h2 style="margin-top:0">All Orders (Base vs Selling vs Margin)</h2>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Order</th><th>Restaurant</th><th>Base</th><th>Selling</th><th>Margin</th><th>Status</th></tr></thead><tbody>
        ${adminOrders.map((o) => `<tr><td><strong>#${escapeHtml(o.orderId)}</strong></td><td>${escapeHtml(o.restaurantName)}</td>
          <td>${formatINR(o.baseSubtotalPaise)}</td><td>${formatINR(o.sellingSubtotalPaise)}</td>
          <td><strong>${formatINR(o.marginPaise)}</strong></td>
          <td><span class="badge ${statusBadgeClass(o.orderStatus)}">${escapeHtml(STATUS_LABELS[o.orderStatus] || o.orderStatus)}</span></td></tr>`).join('')}
      </tbody></table></div>`;
  } else {
    root.innerHTML = `<div class="card"><p>Select Overview, Restaurants, Riders, or Orders from the menu.</p></div>`;
  }
}

document.querySelectorAll('[data-atab]').forEach((b) => b.addEventListener('click', () => {
  activeTab = b.dataset.atab;
  document.querySelectorAll('[data-atab]').forEach((x) => x.classList.toggle('active', x === b));
  render();
}));

(async function boot() {
  session = await getVerifiedStaffSession('superadmin');
  renderHeader();
  render();
  if (!session) return;
  const fb = await getFirebaseServices();
  fb.fsMod.onSnapshot(fb.fsMod.collection(fb.db, 'restaurants'), (s) => { restaurants = s.docs.map((d) => ({ restaurantId: d.id, ...d.data() })); render(); });
  fb.fsMod.onSnapshot(fb.fsMod.collection(fb.db, 'riderProfiles'), (s) => { riders = s.docs.map((d) => ({ riderUid: d.id, ...d.data() })); render(); });
  fb.fsMod.onSnapshot(fb.fsMod.collection(fb.db, 'adminOrders'), (s) => { adminOrders = s.docs.map((d) => ({ orderId: d.id, ...d.data() })); render(); });
})();
