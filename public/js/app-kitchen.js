import { getFirebaseServices } from './firebase-client.js';
import { getVerifiedStaffSession, renderStaffLoginCard, workerApi, staffLogout } from './staff-auth.js';
import { escapeHtml, formatTimeAgo, showToast, registerServiceWorker } from './ui-utils.js';

registerServiceWorker();

let session = null;
let orders = [];
let unsub = null;
let listenError = '';

function render(mismatchInfo = null) {
  const root = document.getElementById('kitchen-root');
  const hdr = document.getElementById('header-actions');
  if (!session) {
    if (hdr) hdr.innerHTML = '';
    renderStaffLoginCard(
      root,
      'Kitchen KDS — Restaurant Login Required',
      'Sign in with your restaurant account to view kitchen orders.',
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
  if (hdr) {
    // High-contrast buttons visible on light cream .top-header
    hdr.innerHTML = `
      <a class="btn btn-sm btn-secondary" href="/restaurant.html">&larr; Panel</a>
      <button class="btn btn-sm btn-outline" id="btn-kds-logout">Logout</button>`;
    hdr.querySelector('#btn-kds-logout').addEventListener('click', () => {
      if (unsub) { unsub(); unsub = null; }
      staffLogout(() => { session = null; orders = []; render(); });
    });
  }

  const active = orders.filter((o) => ['ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP'].includes(o.orderStatus));
  root.innerHTML = `
    ${listenError ? `<div class="card" style="background:var(--danger-bg);color:var(--danger);margin-bottom:14px">${escapeHtml(listenError)}</div>` : ''}
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:18px;flex-wrap:wrap;gap:10px">
      <h2 style="margin:0;color:#FFF">Kitchen Display System — Active Queue (${active.length})</h2>
      <span class="badge badge-warning">Live Synced</span>
    </div>
    ${active.length ? `<div class="grid-3">${active.map((o) => `
      <div class="kds-card ${o.orderStatus === 'ACCEPTED' ? 'urgent' : ''}">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong style="font-size:1.15rem">#${escapeHtml(o.orderId)}</strong>
          <span class="kds-timer">${formatTimeAgo(o.createdAt)}</span>
        </div>
        <ul style="margin:0;padding-left:18px;font-size:1rem;line-height:1.6">
          ${(o.itemSnapshots || []).map((i) => `<li><strong>${i.quantity}x</strong> ${escapeHtml(i.title)}</li>`).join('')}
        </ul>
        ${o.customerInstructions ? `<div class="badge badge-warning">Note: ${escapeHtml(o.customerInstructions)}</div>` : ''}
        <div style="margin-top:auto">
          ${o.orderStatus === 'ACCEPTED' ? `<button class="btn btn-primary btn-block" data-kds="${escapeHtml(o.orderId)}" data-next="PREPARING">Start Preparing</button>` : ''}
          ${o.orderStatus === 'PREPARING' ? `<button class="btn btn-success btn-block" data-kds="${escapeHtml(o.orderId)}" data-next="READY_FOR_PICKUP">Mark Ready for Pickup</button>` : ''}
          ${o.orderStatus === 'READY_FOR_PICKUP' ? `<div class="badge badge-success" style="width:100%;justify-content:center;padding:10px">Ready — Waiting for Rider</div>` : ''}
        </div>
      </div>`).join('')}</div>` : '<div class="empty-state" style="background:#280E0E;color:#FFD9B3;border-color:#4A1B1B">No active kitchen orders.</div>'}
  `;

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
  render();
  const restId = session.claims?.restaurantId;
  if (!restId) { listenError = 'Missing restaurantId claim.'; render(); return; }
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
}

(async function boot() {
  const { session: s, mismatchRole, mismatchEmail } = await getVerifiedStaffSession('restaurant');
  if (s) await startSession(s);
  else render(mismatchRole ? { mismatchRole, mismatchEmail } : null);
})();
