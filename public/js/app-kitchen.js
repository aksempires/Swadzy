import { getFirebaseServices } from './firebase-client.js';
import { getVerifiedStaffSession, renderStaffLoginCard, workerApi, staffLogout } from './staff-auth.js';
import { escapeHtml, formatTimeAgo, showToast, playOrderAlertTone, registerServiceWorker } from './ui-utils.js';
import { triggerLocalBrowserNotification, enableFcmPushNotifications, unregisterFcmPushToken } from './notifications.js';

registerServiceWorker('/sw-kitchen.js');

let session = null;
let orders = [];
let unsub = null;
let listenError = '';
let kdsView = 'active'; // active | completed
let lastQueueCount = 0;
let timerHandle = null;

function formatElapsedTimer(iso) {
  const ms = Date.parse(iso || '');
  if (Number.isNaN(ms)) return '00:00';
  const secs = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function isOrderDelayed(o) {
  const ms = Date.parse(o.prepStartedAt || o.createdAt || '');
  if (Number.isNaN(ms)) return false;
  const estMins = Number(o.preparationEstimateMins || 20);
  return ((Date.now() - ms) / 60000) > estMins;
}

function render(mismatchInfo = null) {
  const root = document.getElementById('kitchen-root');
  const hdr = document.getElementById('header-actions');
  if (!session) {
    if (hdr) hdr.innerHTML = '';
    renderStaffLoginCard(
      root,
      'Swadzy Dinning Partner — Kitchen KDS Login',
      'Sign in with your restaurant owner or kitchen staff account.',
      (newSess) => {
        if (!['restaurant', 'kitchen'].includes(newSess.role)) {
          showToast(`This account is "${newSess.role}". Use a Restaurant or Kitchen account.`, 'error');
          render({ mismatchRole: newSess.role, mismatchEmail: newSess.email });
          return;
        }
        startSession(newSess);
      },
      mismatchInfo
    );
    return;
  }
  if (hdr) {
    hdr.innerHTML = `
      ${session.role === 'restaurant' ? '<a class="btn btn-sm btn-secondary" href="/restaurant.html">&larr; Panel</a>' : ''}
      <button class="btn btn-sm btn-outline" id="btn-kds-logout">Logout</button>`;
    hdr.querySelector('#btn-kds-logout').addEventListener('click', async () => {
      await unregisterFcmPushToken();
      if (unsub) { unsub(); unsub = null; }
      if (timerHandle) { clearInterval(timerHandle); timerHandle = null; }
      staffLogout(() => { session = null; orders = []; render(); });
    });
  }

  const active = orders
    .filter((o) => ['ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP'].includes(o.orderStatus))
    .sort((a, b) => (a.priority === 'HIGH' ? -1 : 1) - (b.priority === 'HIGH' ? -1 : 1) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  const completed = orders.filter((o) => ['RIDER_ASSIGNED', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(o.orderStatus));

  if (active.length > lastQueueCount) {
    playOrderAlertTone();
    triggerLocalBrowserNotification('New Kitchen Order!', `${active.length} active ticket(s) in KDS queue.`);
  }
  lastQueueCount = active.length;

  const shown = kdsView === 'active' ? active : completed.slice(0, 30);

  root.innerHTML = `
    ${listenError ? `<div class="card" style="background:var(--danger-bg);color:var(--danger);margin-bottom:14px">${escapeHtml(listenError)}</div>` : ''}
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:10px">
      <h2 style="margin:0;color:#FFF">Swadzy Dinning Partner — Live KDS</h2>
      <div style="display:flex;gap:8px;align-items:center">
        <button class="chip ${kdsView === 'active' ? 'active' : ''}" data-kv="active">Active Queue (${active.length})</button>
        <button class="chip ${kdsView === 'completed' ? 'active' : ''}" data-kv="completed">Completed (${completed.length})</button>
      </div>
    </div>
    ${shown.length ? `<div class="grid-3">${shown.map((o) => {
      const delayed = kdsView === 'active' && o.orderStatus !== 'READY_FOR_PICKUP' && isOrderDelayed(o);
      return `
      <div class="kds-card ${o.priority === 'HIGH' ? 'priority-high' : (delayed || o.orderStatus === 'ACCEPTED' ? 'urgent' : '')}">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <strong style="font-size:1.15rem">#${escapeHtml(o.orderId)}</strong>
          <span class="kds-timer" data-timer-iso="${escapeHtml(o.prepStartedAt || o.createdAt)}">${formatElapsedTimer(o.prepStartedAt || o.createdAt)}</span>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <span class="badge ${o.priority === 'HIGH' ? 'badge-danger' : 'badge-info'}">${o.priority === 'HIGH' ? 'HIGH PRIORITY' : 'NORMAL'}</span>
          <span class="badge badge-warning">Est: ${Number(o.preparationEstimateMins || 20)}m</span>
          ${delayed ? '<span class="badge badge-danger">OVERDUE</span>' : ''}
        </div>
        <ul style="margin:0;padding-left:18px;font-size:1rem;line-height:1.6">
          ${(o.itemSnapshots || []).map((i) => `<li><strong>${i.quantity}x</strong> ${escapeHtml(i.title)}${i.variantName ? ` (${escapeHtml(i.variantName)})` : ''}</li>`).join('')}
        </ul>
        ${o.customerInstructions ? `<div class="badge badge-warning">Note: ${escapeHtml(o.customerInstructions)}</div>` : ''}
        ${kdsView === 'active' ? `
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button class="btn btn-sm btn-outline" style="color:#FFE8D6;border-color:#6B2A2A" data-prio="${escapeHtml(o.orderId)}" data-pnext="${o.priority === 'HIGH' ? 'NORMAL' : 'HIGH'}">${o.priority === 'HIGH' ? 'Normal Priority' : 'Mark Priority'}</button>
          ${o.orderStatus !== 'READY_FOR_PICKUP' ? `<button class="btn btn-sm btn-secondary" data-delay="${escapeHtml(o.orderId)}">+10m Delay Alert</button>` : ''}
        </div>
        <div style="margin-top:auto">
          ${o.orderStatus === 'ACCEPTED' ? `<button class="btn btn-primary btn-block" data-kds="${escapeHtml(o.orderId)}" data-next="PREPARING">Start Preparing</button>` : ''}
          ${o.orderStatus === 'PREPARING' ? `<button class="btn btn-success btn-block" data-kds="${escapeHtml(o.orderId)}" data-next="READY_FOR_PICKUP">Mark Ready for Pickup</button>` : ''}
          ${o.orderStatus === 'READY_FOR_PICKUP' ? `<div class="badge badge-success" style="width:100%;justify-content:center;padding:10px">Ready — Waiting for Rider</div>` : ''}
        </div>` : `<div class="badge badge-success">${escapeHtml(o.orderStatus)} • ${formatTimeAgo(o.updatedAt || o.createdAt)}</div>`}
      </div>`;
    }).join('')}</div>` : `<div class="empty-state" style="background:#280E0E;color:#FFD9B3;border-color:#4A1B1B">No orders in ${kdsView} queue.</div>`}
  `;

  root.querySelectorAll('[data-kv]').forEach((b) => b.addEventListener('click', () => { kdsView = b.dataset.kv; render(); }));
  root.querySelectorAll('[data-prio]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try { await workerApi('/api/kitchen/priority', { orderId: b.dataset.prio, priority: b.dataset.pnext }); showToast('Priority updated', 'info'); }
    catch (err) { showToast(err.message, 'error'); b.disabled = false; }
  }));
  root.querySelectorAll('[data-delay]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try { await workerApi('/api/kitchen/delay', { orderId: b.dataset.delay, extraMins: 10 }); showToast('Delay alert sent to customer & admin!', 'warning'); }
    catch (err) { showToast(err.message, 'error'); b.disabled = false; }
  }));
  root.querySelectorAll('[data-kds]').forEach((b) => b.addEventListener('click', async () => {
    const orig = b.textContent;
    b.disabled = true; b.textContent = 'Updating...';
    try {
      await workerApi('/api/orders/status', { orderId: b.dataset.kds, nextStatus: b.dataset.next });
      showToast(`Ticket updated to ${b.dataset.next}`, 'success');
    } catch (err) { showToast(err.message, 'error'); b.disabled = false; b.textContent = orig; }
  }));
}

async function startSession(sess) {
  session = sess;
  listenError = '';
  if (unsub) { unsub(); unsub = null; }
  if (timerHandle) { clearInterval(timerHandle); timerHandle = null; }
  render();
  const restId = session.claims?.restaurantId;
  if (!restId) { listenError = 'Missing restaurantId claim.'; render(); return; }
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    enableFcmPushNotifications({ swPath: '/sw-kitchen.js', silent: true }).catch(() => {});
  }
  const fb = await getFirebaseServices();
  unsub = fb.fsMod.onSnapshot(
    fb.fsMod.query(fb.fsMod.collection(fb.db, 'restaurantOrders'), fb.fsMod.where('restaurantId', '==', restId)),
    (snap) => {
      orders = snap.docs.map((d) => ({ orderId: d.id, ...d.data() }))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      render();
    },
    (err) => { listenError = err.message || err.code; render(); }
  );
  timerHandle = setInterval(() => {
    document.querySelectorAll('[data-timer-iso]').forEach((el) => {
      el.textContent = formatElapsedTimer(el.getAttribute('data-timer-iso'));
    });
  }, 15000);
}

(async function boot() {
  const res = await getVerifiedStaffSession(['kitchen', 'restaurant']);
  if (res.session) await startSession(res.session);
  else render(res.mismatchRole ? { mismatchRole: res.mismatchRole, mismatchEmail: res.mismatchEmail } : null);
})();
