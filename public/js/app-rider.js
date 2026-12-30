import { getFirebaseServices } from './firebase-client.js';
import { getVerifiedStaffSession, renderStaffLoginCard, workerApi, staffLogout } from './staff-auth.js';
import { STATUS_LABELS, statusBadgeClass } from './state-machine.js';
import { escapeHtml, formatINR, formatTimeAgo, showToast, playOrderAlertTone, registerServiceWorker } from './ui-utils.js';

registerServiceWorker();

let session = null;
let openJobs = [];
let myJobs = [];
let unsubs = [];
let listenError = '';
let lastAvailCount = 0;

function clearUnsubs() {
  unsubs.forEach((u) => { try { u && u(); } catch (_) {} });
  unsubs = [];
}

function render(mismatchInfo = null) {
  const root = document.getElementById('rider-root');
  const hdr = document.getElementById('header-actions');
  if (!session) {
    if (hdr) hdr.innerHTML = '';
    renderStaffLoginCard(
      root,
      'Rider Login',
      'Sign in with your rider email & password created by Swadzy Admin.',
      (newSess) => {
        if (newSess.role !== 'rider') {
          showToast(`This account is "${newSess.role}". Use a Rider account here.`, 'error');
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
    hdr.innerHTML = `<button class="btn btn-sm btn-outline" id="btn-rider-logout">Logout</button>`;
    hdr.querySelector('#btn-rider-logout').addEventListener('click', () => {
      clearUnsubs();
      staffLogout(() => { session = null; openJobs = []; myJobs = []; render(); });
    });
  }

  const myActive = myJobs.filter((j) => j.orderStatus !== 'DELIVERED' && j.orderStatus !== 'CANCELLED');
  const available = openJobs.filter((j) =>
    j.orderStatus === 'READY_FOR_PICKUP' &&
    !(Array.isArray(j.rejectedByUids) && j.rejectedByUids.includes(session.uid))
  );
  if (available.length > lastAvailCount) playOrderAlertTone();
  lastAvailCount = available.length;

  root.innerHTML = `
    ${listenError ? `<div class="card" style="background:var(--danger-bg);color:var(--danger);margin-bottom:14px"><strong>Sync Error:</strong> ${escapeHtml(listenError)}</div>` : ''}
    <h2 style="margin:0 0 14px">Rider Delivery Desk</h2>

    ${myActive.length ? `<h3>My Active Jobs (${myActive.length})</h3>` + myActive.map((j) => `
      <div class="card" style="border:2px solid var(--brand-orange);margin-bottom:14px">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px">
          <strong>#${escapeHtml(j.orderId)} — ${escapeHtml(j.restaurantName)}</strong>
          <span class="badge ${statusBadgeClass(j.orderStatus)}">${escapeHtml(STATUS_LABELS[j.orderStatus] || j.orderStatus)}</span>
        </div>
        <p style="margin:8px 0;font-size:0.9rem">
          <strong>Drop:</strong> ${escapeHtml(j.deliveryAddressSnapshot?.line1 || 'Customer address')}${j.deliveryAddressSnapshot?.landmark ? ` (${escapeHtml(j.deliveryAddressSnapshot.landmark)})` : ''}<br/>
          <strong>Collect:</strong> ${j.amountToCollectPaise > 0 ? `COD ${formatINR(j.amountToCollectPaise)}` : 'Prepaid'}
        </p>
        ${j.orderStatus === 'RIDER_ASSIGNED' ? `
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px">
            <input class="input" id="pick-otp-${escapeHtml(j.orderId)}" inputmode="numeric" maxlength="6" placeholder="Pickup OTP" style="max-width:140px;min-height:38px" />
            <button class="btn btn-primary btn-sm" data-pickup="${escapeHtml(j.orderId)}">Confirm Pickup</button>
            <button class="btn btn-danger btn-sm" data-reject="${escapeHtml(j.orderId)}">Release Job</button>
          </div>` : ''}
        ${j.orderStatus === 'OUT_FOR_DELIVERY' ? `
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px">
            <input class="input" id="del-otp-${escapeHtml(j.orderId)}" inputmode="numeric" maxlength="6" placeholder="Delivery OTP" style="max-width:140px;min-height:38px" />
            ${j.amountToCollectPaise > 0 ? `<label style="font-size:0.85rem;display:flex;align-items:center;gap:4px"><input type="checkbox" id="cod-${escapeHtml(j.orderId)}" /> COD Received</label>` : ''}
            <button class="btn btn-success btn-sm" data-deliver="${escapeHtml(j.orderId)}" data-cod="${j.amountToCollectPaise > 0 ? '1' : '0'}">Complete Delivery</button>
          </div>` : ''}
      </div>`).join('') : ''}

    <h3>Available Pickup Jobs (${available.length})</h3>
    <div class="grid-2">
      ${available.length ? available.map((j) => `
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
            <strong>#${escapeHtml(j.orderId)} — ${escapeHtml(j.restaurantName)}</strong>
            <span style="font-size:0.78rem;color:var(--text-secondary)">${formatTimeAgo(j.updatedAt || j.createdAt)}</span>
          </div>
          <p style="font-size:0.86rem;color:var(--text-secondary);margin:8px 0">
            <strong>Drop:</strong> ${escapeHtml(j.deliveryAddressSnapshot?.line1 || '-')}<br/>
            <strong>Collect:</strong> ${j.amountToCollectPaise > 0 ? `COD ${formatINR(j.amountToCollectPaise)}` : 'Prepaid'}
          </p>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-success btn-sm" data-claim="${escapeHtml(j.orderId)}">Accept Job</button>
            <button class="btn btn-danger btn-sm" data-reject="${escapeHtml(j.orderId)}">Reject</button>
          </div>
        </div>`).join('') : '<div class="empty-state">No jobs waiting for pickup right now.</div>'}
    </div>
  `;

  root.querySelectorAll('[data-claim]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true; b.textContent = 'Accepting...';
    try {
      await workerApi('/api/rider/claim', { orderId: b.dataset.claim });
      showToast('Job accepted!', 'success');
    } catch (err) { showToast(err.message, 'error'); b.disabled = false; b.textContent = 'Accept Job'; }
  }));
  root.querySelectorAll('[data-reject]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true; b.textContent = 'Rejecting...';
    try {
      await workerApi('/api/rider/reject', { orderId: b.dataset.reject });
      showToast('Job skipped/released.', 'info');
    } catch (err) { showToast(err.message, 'error'); b.disabled = false; b.textContent = 'Reject'; }
  }));
  root.querySelectorAll('[data-pickup]').forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.pickup;
    const otp = (root.querySelector(`#pick-otp-${id}`)?.value || '').trim();
    b.disabled = true; b.textContent = 'Verifying...';
    try {
      await workerApi('/api/rider/pickup', { orderId: id, pickupOtp: otp });
      showToast('Pickup confirmed! Out for delivery.', 'success');
    } catch (err) { showToast(err.message, 'error'); b.disabled = false; b.textContent = 'Confirm Pickup'; }
  }));
  root.querySelectorAll('[data-deliver]').forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.deliver;
    const otp = (root.querySelector(`#del-otp-${id}`)?.value || '').trim();
    const needsCod = b.dataset.cod === '1';
    const codCollected = needsCod ? Boolean(root.querySelector(`#cod-${id}`)?.checked) : true;
    b.disabled = true; b.textContent = 'Completing...';
    try {
      await workerApi('/api/rider/deliver', { orderId: id, deliveryOtp: otp, codCollected });
      showToast('Delivery completed!', 'success');
    } catch (err) { showToast(err.message, 'error'); b.disabled = false; b.textContent = 'Complete Delivery'; }
  }));
}

async function startSession(sess) {
  session = sess;
  listenError = '';
  clearUnsubs();
  render();
  const fb = await getFirebaseServices();
  const { db, fsMod } = fb;
  const onErr = (label) => (err) => {
    console.error(`[Rider ${label}]`, err);
    listenError = `${label}: ${err.message || err.code}`;
    render();
  };

  // CRITICAL FIX: Two rule-compliant scoped queries instead of unfiltered collection('riderJobs')
  const qOpen = fsMod.query(fsMod.collection(db, 'riderJobs'), fsMod.where('assignedRiderUid', '==', null));
  const qMine = fsMod.query(fsMod.collection(db, 'riderJobs'), fsMod.where('assignedRiderUid', '==', session.uid));

  unsubs.push(
    fsMod.onSnapshot(qOpen, (snap) => {
      openJobs = snap.docs.map((d) => ({ orderId: d.id, ...d.data() }))
        .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
      render();
    }, onErr('available jobs')),
    fsMod.onSnapshot(qMine, (snap) => {
      myJobs = snap.docs.map((d) => ({ orderId: d.id, ...d.data() }))
        .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
      render();
    }, onErr('my jobs'))
  );
}

(async function boot() {
  const { session: s, mismatchRole, mismatchEmail } = await getVerifiedStaffSession('rider');
  if (s) await startSession(s);
  else render(mismatchRole ? { mismatchRole, mismatchEmail } : null);
})();
