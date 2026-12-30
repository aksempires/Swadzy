import { getFirebaseServices } from './firebase-client.js';
import { getVerifiedStaffSession, renderStaffLoginCard, workerApi, staffLogout } from './staff-auth.js';
import { STATUS_LABELS, statusBadgeClass } from './state-machine.js';
import { escapeHtml, formatINR, showToast, registerServiceWorker } from './ui-utils.js';

registerServiceWorker();

let session = null;
let restaurants = [];
let riders = [];
let adminOrders = [];
let coupons = [];
let activeTab = 'overview';
let unsubs = [];
let renderQueued = false;
let listenError = '';

function scheduleRender() {
  if ((activeTab === 'restaurants' || activeTab === 'riders' || activeTab === 'coupons') &&
      document.activeElement?.closest('form')) return;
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
  const sidebar = document.querySelector('.dash-sidebar');
  if (sidebar) sidebar.style.display = session ? '' : 'none';
  if (!hdr) return;
  if (!session) { hdr.innerHTML = ''; return; }
  hdr.innerHTML = `<button class="btn btn-sm btn-outline" id="btn-adm-logout">Logout</button>`;
  hdr.querySelector('#btn-adm-logout').addEventListener('click', () => {
    clearUnsubs();
    staffLogout(() => { session = null; restaurants = []; riders = []; adminOrders = []; renderHeader(); render(); });
  });
}

function render(mismatchInfo = null) {
  const root = document.getElementById('admin-root');
  if (!root) return;
  if (!session) {
    renderStaffLoginCard(
      root,
      'Swadzy Super Admin Login',
      'Sign in with your Super Admin credentials stored in Worker Secrets.',
      (newSess) => {
        if (newSess.role !== 'superadmin') {
          showToast(`This account is "${newSess.role}". Use Super Admin email.`, 'error');
          render({ mismatchRole: newSess.role, mismatchEmail: newSess.email });
          return;
        }
        startSession(newSess);
      },
      mismatchInfo
    );
    return;
  }

  const totalMargin = adminOrders.reduce((s, o) => s + Number(o.marginPaise || 0), 0);
  const gmv = adminOrders.reduce((s, o) => s + Number(o.totalPaise || 0), 0);
  const errBanner = listenError ? `<div class="card" style="background:var(--danger-bg);color:var(--danger);margin-bottom:12px">${escapeHtml(listenError)}</div>` : '';

  if (activeTab === 'overview') {
    const readyCount = adminOrders.filter((o) => o.orderStatus === 'READY_FOR_PICKUP').length;
    root.innerHTML = `
      ${errBanner}
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:14px">
        <h2 style="margin:0">Super Admin Overview</h2>
        <button class="btn btn-sm btn-secondary" id="btn-sync-jobs">Sync Missing Rider Jobs (${readyCount})</button>
      </div>
      <div class="grid-4" style="margin-bottom:18px">
        <div class="kpi-card"><div class="kpi-label">Orders</div><div class="kpi-value">${adminOrders.length}</div></div>
        <div class="kpi-card"><div class="kpi-label">GMV</div><div class="kpi-value">${formatINR(gmv)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Total Markup Margin</div><div class="kpi-value">${formatINR(totalMargin)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Restaurants / Riders</div><div class="kpi-value">${restaurants.length} / ${riders.length}</div></div>
      </div>`;
    root.querySelector('#btn-sync-jobs').addEventListener('click', async (e) => {
      const btn = e.currentTarget; btn.disabled = true; btn.textContent = 'Syncing...';
      try {
        const res = await workerApi('/api/admin/sync-rider-jobs', {});
        showToast(`Synced ${res.syncedCount} rider job(s)!`, 'success');
      } catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = `Sync Missing Rider Jobs (${readyCount})`; }
    });
  } else if (activeTab === 'restaurants') {
    root.innerHTML = `
      ${errBanner}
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
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Restaurant</th><th>Email</th><th>Markup</th><th>Status</th><th>Actions</th></tr></thead><tbody>
        ${restaurants.map((r) => `<tr>
          <td><strong>${escapeHtml(r.name)}</strong><br/><span style="font-size:0.78rem;color:var(--text-secondary)">${escapeHtml(r.address)}</span></td>
          <td>${escapeHtml(r.loginEmail || '-')}</td>
          <td>${r.markupEnabled ? '10% ON' : '0%'}</td>
          <td><span class="badge ${r.isOpen ? 'badge-success' : 'badge-danger'}">${r.isOpen ? 'Open' : 'Closed'}</span></td>
          <td style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn btn-sm btn-outline" data-rtog="${escapeHtml(r.restaurantId)}" data-open="${r.isOpen ? '0' : '1'}">${r.isOpen ? 'Close' : 'Open'}</button>
            <button class="btn btn-sm btn-secondary" data-rmark="${escapeHtml(r.restaurantId)}" data-mk="${r.markupEnabled ? '0' : '1'}">${r.markupEnabled ? '0% Markup' : '10% ON'}</button>
          </td>
        </tr>`).join('')}
      </tbody></table></div>`;

    root.querySelector('#adm-rest-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-add-r');
      btn.disabled = true; btn.textContent = 'Creating...';
      try {
        await workerApi('/api/admin/restaurants', {
          name: f.name.value, address: f.address.value, email: f.email.value, password: f.password.value,
          cuisines: f.cuisines.value, phone: f.phone.value
        });
        f.reset(); showToast('Restaurant & login created!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = '+ Create Restaurant & Login'; }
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
    root.querySelectorAll('[data-rtog]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await workerApi('/api/admin/restaurant/toggle', { restaurantId: b.dataset.rtog, isOpen: b.dataset.open === '1' });
        showToast('Status updated', 'success');
      } catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
    root.querySelectorAll('[data-rmark]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await workerApi('/api/admin/restaurant/toggle', { restaurantId: b.dataset.rmark, markupEnabled: b.dataset.mk === '1' });
        showToast('Markup updated (applies on next menu save/order)', 'success');
      } catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
  } else if (activeTab === 'riders') {
    root.innerHTML = `
      ${errBanner}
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
        <button class="btn btn-primary" type="submit" id="btn-add-rider">+ Create Rider</button>
      </form>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>Vehicle</th></tr></thead><tbody>
        ${riders.map((r) => `<tr><td><strong>${escapeHtml(r.name)}</strong></td><td>${escapeHtml(r.email || '')}</td><td>${escapeHtml(r.phone || '-')}</td><td>${escapeHtml(r.vehicle || '')}</td></tr>`).join('')}
      </tbody></table></div>`;
    root.querySelector('#adm-rider-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-add-rider');
      btn.disabled = true; btn.textContent = 'Creating...';
      try {
        await workerApi('/api/admin/riders', { name: f.name.value, phone: f.phone.value, vehicle: f.vehicle.value, email: f.email.value, password: f.password.value });
        f.reset(); showToast('Rider created!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = '+ Create Rider'; }
    });
  } else if (activeTab === 'orders') {
    root.innerHTML = `
      ${errBanner}
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px">
        <h2 style="margin:0">All Orders (Base vs Selling vs Margin)</h2>
        <button class="btn btn-sm btn-secondary" id="btn-sync-jobs-ord">Sync Rider Jobs</button>
      </div>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Order</th><th>Restaurant</th><th>Base</th><th>Selling</th><th>Margin</th><th>Status</th><th>Action</th></tr></thead><tbody>
        ${adminOrders.map((o) => `<tr><td><strong>#${escapeHtml(o.orderId)}</strong></td><td>${escapeHtml(o.restaurantName)}</td>
          <td>${formatINR(o.baseSubtotalPaise)}</td><td>${formatINR(o.sellingSubtotalPaise)}</td>
          <td><strong>${formatINR(o.marginPaise)}</strong></td>
          <td><span class="badge ${statusBadgeClass(o.orderStatus)}">${escapeHtml(STATUS_LABELS[o.orderStatus] || o.orderStatus)}</span></td>
          <td>${!['DELIVERED', 'CANCELLED', 'REJECTED'].includes(o.orderStatus) ? `<button class="btn btn-sm btn-danger" data-acancel="${escapeHtml(o.orderId)}">Cancel</button>` : '-'}</td>
        </tr>`).join('')}
      </tbody></table></div>`;
    root.querySelector('#btn-sync-jobs-ord').addEventListener('click', async () => {
      try {
        const res = await workerApi('/api/admin/sync-rider-jobs', {});
        showToast(`Synced ${res.syncedCount} rider job(s)!`, 'success');
      } catch (err) { showToast(err.message, 'error'); }
    });
    root.querySelectorAll('[data-acancel]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await workerApi('/api/orders/cancel', { orderId: b.dataset.acancel, reason: 'Cancelled by Super Admin' });
        showToast('Order cancelled', 'info');
      } catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
  } else if (activeTab === 'coupons') {
    root.innerHTML = `
      <h2 style="margin-top:0">Coupons (${coupons.length})</h2>
      <div class="card"><p style="margin:0;color:var(--text-secondary)">Manage promo codes from Firestore <code>coupons</code> collection or add a new code below.</p>
      <form id="adm-cpn-form" class="grid-3" style="margin-top:12px">
        <input class="input" name="code" required placeholder="CODE (e.g. SWADZY20)" />
        <input class="input" name="discountInr" type="number" min="1" required placeholder="Flat Off (INR)" />
        <input class="input" name="minOrderInr" type="number" min="0" value="199" placeholder="Min Order (INR)" />
        <button class="btn btn-primary btn-sm" type="submit">+ Save Coupon</button>
      </form></div>`;
    root.querySelector('#adm-cpn-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target;
      try {
        const fb = await getFirebaseServices();
        const code = f.code.value.trim().toUpperCase();
        await fb.fsMod.setDoc(fb.fsMod.doc(fb.db, 'coupons', code), {
          code, type: 'FLAT', valuePaise: Math.round(Number(f.discountInr.value) * 100),
          minOrderPaise: Math.round(Number(f.minOrderInr.value || 0) * 100), active: true
        });
        f.reset(); showToast(`Coupon ${code} saved!`, 'success');
      } catch (err) { showToast(err.message, 'error'); }
    });
  } else {
    root.innerHTML = `<div class="card"><p>Select Live Overview, Restaurants, Riders, All Orders, or Coupons from the menu.</p></div>`;
  }
}

async function startSession(sess) {
  session = sess;
  listenError = '';
  clearUnsubs();
  renderHeader();
  render();
  const fb = await getFirebaseServices();
  const { db, fsMod } = fb;
  const onErr = (label) => (err) => { listenError = `${label}: ${err.message || err.code}`; scheduleRender(); };
  unsubs.push(
    fsMod.onSnapshot(fsMod.collection(db, 'restaurants'), (s) => { restaurants = s.docs.map((d) => ({ restaurantId: d.id, ...d.data() })); scheduleRender(); }, onErr('restaurants')),
    fsMod.onSnapshot(fsMod.collection(db, 'riderProfiles'), (s) => { riders = s.docs.map((d) => ({ riderUid: d.id, ...d.data() })); scheduleRender(); }, onErr('riders')),
    fsMod.onSnapshot(fsMod.collection(db, 'adminOrders'), (s) => {
      adminOrders = s.docs.map((d) => ({ orderId: d.id, ...d.data() }))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      scheduleRender();
    }, onErr('orders')),
    fsMod.onSnapshot(fsMod.collection(db, 'coupons'), (s) => { coupons = s.docs.map((d) => ({ couponId: d.id, ...d.data() })); scheduleRender(); }, () => {})
  );
}

document.querySelectorAll('[data-atab]').forEach((b) => b.addEventListener('click', () => {
  activeTab = b.dataset.atab;
  document.querySelectorAll('[data-atab]').forEach((x) => x.classList.toggle('active', x === b));
  render();
}));

(async function boot() {
  const { session: s, mismatchRole, mismatchEmail } = await getVerifiedStaffSession('superadmin');
  if (s) await startSession(s);
  else { renderHeader(); render(mismatchRole ? { mismatchRole, mismatchEmail } : null); }
})();
