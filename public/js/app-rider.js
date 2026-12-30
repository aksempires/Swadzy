import { getFirebaseServices } from './firebase-client.js';
import { getVerifiedStaffSession, renderStaffLoginCard, workerApi, staffLogout } from './staff-auth.js';
import { STATUS_LABELS, statusBadgeClass } from './state-machine.js';
import { escapeHtml, formatINR, showToast, registerServiceWorker } from './ui-utils.js';

registerServiceWorker();

let session = null;
let jobs = [];

function render() {
  const root = document.getElementById('rider-root');
  const hdr = document.getElementById('header-actions');
  if (!session) {
    if (hdr) hdr.innerHTML = '';
    renderStaffLoginCard(root, 'Rider Login', 'Sign in with your rider email & password created by Swadzy Admin.', () => location.reload());
    return;
  }
  if (hdr) {
    hdr.innerHTML = `<button class="btn btn-sm btn-outline" id="btn-rider-logout">Logout</button>`;
    hdr.querySelector('#btn-rider-logout').addEventListener('click', staffLogout);
  }

  const myActive = jobs.filter((j) => j.assignedRiderUid === session.uid && j.orderStatus !== 'DELIVERED');
  const available = jobs.filter((j) => !j.assignedRiderUid && j.orderStatus === 'READY_FOR_PICKUP');

  root.innerHTML = `
    <h2 style="margin:0 0 14px">Rider Delivery Desk</h2>
    ${myActive.length ? `<h3>My Active Jobs (${myActive.length})</h3>` + myActive.map((j) => `
      <div class="card" style="border:2px solid var(--brand-orange);margin-bottom:14px">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>#${escapeHtml(j.orderId)} — ${escapeHtml(j.restaurantName)}</strong>
          <span class="badge ${statusBadgeClass(j.orderStatus)}">${escapeHtml(STATUS_LABELS[j.orderStatus] || j.orderStatus)}</span>
        </div>
        <p style="margin:8px 0;font-size:0.9rem">
          <strong>Drop:</strong> ${escapeHtml(j.deliveryAddressSnapshot?.line1 || '')}<br/>
          <strong>Collect:</strong> ${j.amountToCollectPaise > 0 ? `COD ${formatINR(j.amountToCollectPaise)}` : 'Prepaid'}
        </p>
      </div>`).join('') : ''}

    <h3>Available Pickup Jobs (${available.length})</h3>
    <div class="grid-2">
      ${available.length ? available.map((j) => `
        <div class="card">
          <strong>#${escapeHtml(j.orderId)} — ${escapeHtml(j.restaurantName)}</strong>
          <p style="font-size:0.85rem;color:var(--text-secondary)">Drop: ${escapeHtml(j.deliveryAddressSnapshot?.line1 || '')} • Collect: ${formatINR(j.amountToCollectPaise)}</p>
          <button class="btn btn-primary btn-sm" data-claim="${escapeHtml(j.orderId)}">Accept Job (Atomic)</button>
        </div>`).join('') : '<div class="empty-state">No jobs waiting for pickup right now.</div>'}
    </div>
  `;

  root.querySelectorAll('[data-claim]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await workerApi('/api/rider/claim', { orderId: b.dataset.claim });
      showToast('Job claimed atomically!', 'success');
    } catch (err) {
      showToast(err.message, 'error');
      b.disabled = false;
    }
  }));
}

(async function boot() {
  session = await getVerifiedStaffSession('rider');
  render();
  if (!session) return;
  const fb = await getFirebaseServices();
  fb.fsMod.onSnapshot(fb.fsMod.collection(fb.db, 'riderJobs'), (snap) => {
    jobs = snap.docs.map((d) => ({ orderId: d.id, ...d.data() }));
    render();
  });
})();
