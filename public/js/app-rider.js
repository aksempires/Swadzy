import { getFirebaseServices } from './firebase-client.js';
import { getVerifiedStaffSession, renderStaffLoginCard, workerApi, staffLogout } from './staff-auth.js';
import { STATUS_LABELS, statusBadgeClass } from './state-machine.js';
import { requestBrowserGps } from './geo-utils.js';
import { escapeHtml, formatINR, formatTimeAgo, showToast, playOrderAlertTone, registerServiceWorker } from './ui-utils.js';
import { openNotificationsModal, triggerLocalBrowserNotification, enableFcmPushNotifications, unregisterFcmPushToken } from './notifications.js';
import { isLocationStale } from './geo-utils.js';
import { renderOrderTrackingMap, cleanupStaleMaps, buildNavigationUrl, sanitizeTelHref } from './map-view.js';

registerServiceWorker('/sw-rider.js');

let session = null;
let riderProfile = null;
let openJobs = [];
let myJobs = [];
let codLedger = [];
let notifications = [];
let activeTab = 'jobs'; // jobs | earnings | history
let unsubs = [];
let listenError = '';
let lastAvailCount = 0;
let pendingRender = false;
let gpsWatchId = null;
let gpsActiveOrderId = null;
let lastRiderGps = null;

function clearUnsubs() {
  unsubs.forEach((u) => { try { u && u(); } catch (_) {} });
  unsubs = [];
}

function stopGpsWatch() {
  if (gpsWatchId !== null && 'geolocation' in navigator) {
    try { navigator.geolocation.clearWatch(gpsWatchId); } catch (_) {}
  }
  gpsWatchId = null;
  gpsActiveOrderId = null;
}

function startRealGpsForOrder(orderId, highAccuracy = true) {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    showToast('GPS is not supported by this browser.', 'error');
    return;
  }
  stopGpsWatch();
  gpsActiveOrderId = orderId;
  let lastSent = 0;
  gpsWatchId = navigator.geolocation.watchPosition(
    async (pos) => {
      const now = Date.now();
      if (now - lastSent < 8000) return; // throttle updates to once per 8s
      lastSent = now;
      try {
        lastRiderGps = { lat: pos.coords.latitude, lng: pos.coords.longitude, timestampMs: Date.now(), label: 'You (Live)' };
        await workerApi('/api/rider/location', {
          orderId,
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracyMeters: Math.round(pos.coords.accuracy || 15),
          active: true
        });
      } catch (_) {}
    },
    (err) => {
      if (err && err.code !== 1 && highAccuracy) {
        // Fallback to network/cell location if indoor high-accuracy GPS times out
        startRealGpsForOrder(orderId, false);
        return;
      }
      showToast(err?.code === 1 ? 'GPS permission denied. Location sharing stopped.' : 'GPS signal unavailable.', 'error');
      stopGpsWatch();
      scheduleRender(true);
    },
    { enableHighAccuracy: highAccuracy, timeout: highAccuracy ? 10000 : 20000, maximumAge: highAccuracy ? 10000 : 30000 }
  );
  if (highAccuracy) showToast('Live GPS sharing enabled (real device location).', 'success');
  scheduleRender(true);
}

function isTypingOtp() {
  const active = document.activeElement;
  const root = document.getElementById('rider-root');
  return Boolean(active && root && root.contains(active) && active.tagName === 'INPUT');
}

function scheduleRender(force = false) {
  if (!force && session && isTypingOtp()) { pendingRender = true; return; }
  pendingRender = false;
  render();
}

function render(mismatchInfo = null) {
  const root = document.getElementById('rider-root');
  const hdr = document.getElementById('header-actions');
  if (!session) {
    if (hdr) hdr.innerHTML = '';
    renderStaffLoginCard(
      root,
      'Rider Login V4.0',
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

  const unread = notifications.filter((n) => !n.read).length;
  const isOnline = riderProfile?.availability !== false;
  if (hdr) {
    hdr.innerHTML = `
      <button class="btn btn-sm ${isOnline ? 'btn-success' : 'btn-outline'}" id="btn-rider-online">${isOnline ? 'Online' : 'Offline'}</button>
      <button class="btn btn-sm btn-secondary notif-btn" id="btn-rider-notifs">&#128276;${unread ? `<span class="notif-dot">${unread}</span>` : ''}</button>
      <button class="btn btn-sm btn-outline" id="btn-rider-logout">Logout</button>`;
    hdr.querySelector('#btn-rider-online').addEventListener('click', async (e) => {
      e.currentTarget.disabled = true;
      try {
        let coords = {};
        if (!isOnline) {
          try { const g = await requestBrowserGps(); coords = { lat: g.lat, lng: g.lng }; } catch (_) {}
        }
        await workerApi('/api/rider/availability', { availability: !isOnline, ...coords });
        showToast(!isOnline ? 'You are now ONLINE for deliveries.' : 'You are now OFFLINE.', 'info');
      } catch (err) { showToast(err.message, 'error'); e.currentTarget.disabled = false; }
    });
    hdr.querySelector('#btn-rider-notifs').addEventListener('click', () => openNotificationsModal(notifications, null, { swPath: '/sw-rider.js' }));
    hdr.querySelector('#btn-rider-logout').addEventListener('click', async () => {
      await unregisterFcmPushToken();
      stopGpsWatch();
      clearUnsubs();
      staffLogout(() => { session = null; riderProfile = null; openJobs = []; myJobs = []; render(); });
    });
  }

  const myActive = myJobs.filter((j) => j.orderStatus !== 'DELIVERED' && j.orderStatus !== 'CANCELLED');
  const myHistory = myJobs.filter((j) => j.orderStatus === 'DELIVERED' || j.orderStatus === 'CANCELLED');
  const available = openJobs.filter((j) =>
    j.orderStatus === 'READY_FOR_PICKUP' &&
    !(Array.isArray(j.rejectedByUids) && j.rejectedByUids.includes(session.uid))
  );
  if (available.length > lastAvailCount) {
    playOrderAlertTone();
    triggerLocalBrowserNotification('New Pickup Job Available', `${available.length} delivery job(s) ready for pickup.`);
  }
  lastAvailCount = available.length;

  const tabsHtml = `
    <div class="tab-pills">
      <button class="chip ${activeTab === 'jobs' ? 'active' : ''}" data-rt="jobs">Jobs (${myActive.length} Active / ${available.length} Open)</button>
      <button class="chip ${activeTab === 'earnings' ? 'active' : ''}" data-rt="earnings">Earnings &amp; COD</button>
      <button class="chip ${activeTab === 'history' ? 'active' : ''}" data-rt="history">Delivery History (${myHistory.length})</button>
    </div>`;

  if (activeTab === 'jobs') {
    root.innerHTML = `
      ${listenError ? `<div class="card" style="background:var(--danger-bg);color:var(--danger);margin-bottom:14px"><strong>Sync Error:</strong> ${escapeHtml(listenError)}</div>` : ''}
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px">
        <h2 style="margin:0">Rider Delivery Desk</h2>
        <span class="badge ${isOnline ? 'badge-success' : 'badge-danger'}">${isOnline ? 'Available for Dispatch' : 'Offline Mode'}</span>
      </div>
      ${tabsHtml}

      ${myActive.length ? `<h3>My Active Jobs (${myActive.length})</h3>` + myActive.map((j) => {
        const gpsOn = gpsActiveOrderId === j.orderId;
        const custTel = sanitizeTelHref(j.customerPhone || j.deliveryAddressSnapshot?.phone);
        const restTel = sanitizeTelHref(j.restaurantPhone);
        const targetCoord = j.orderStatus === 'RIDER_ASSIGNED'
          ? { lat: j.restaurantLat, lng: j.restaurantLng }
          : { lat: j.deliveryAddressSnapshot?.lat, lng: j.deliveryAddressSnapshot?.lng };
        const freshRiderPos = (lastRiderGps && !isLocationStale(lastRiderGps.timestampMs)) ? lastRiderGps : null;
        const navUrl = buildNavigationUrl(freshRiderPos, targetCoord);
        return `
        <div class="card" style="border:2px solid var(--brand-orange);margin-bottom:14px">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px">
            <strong>#${escapeHtml(j.orderId)} — ${escapeHtml(j.restaurantName)}</strong>
            <span class="badge ${statusBadgeClass(j.orderStatus)}">${escapeHtml(STATUS_LABELS[j.orderStatus] || j.orderStatus)}</span>
          </div>
          <p style="margin:8px 0;font-size:0.9rem">
            <strong>Drop:</strong> ${escapeHtml(j.deliveryAddressSnapshot?.line1 || 'Customer address')}${j.deliveryAddressSnapshot?.landmark ? ` (${escapeHtml(j.deliveryAddressSnapshot.landmark)})` : ''}<br/>
            <strong>Distance:</strong> ${j.distanceKm ? `${j.distanceKm} km` : 'Standard'} • <strong>Est. Payout:</strong> ${formatINR(j.riderPayPaise || 2500)}<br/>
            <strong>Collect:</strong> ${j.amountToCollectPaise > 0 ? `COD ${formatINR(j.amountToCollectPaise)}` : 'Prepaid'}
          </p>
          <div class="call-action-row">
            ${custTel ? `<a class="btn btn-sm btn-success" href="${escapeHtml(custTel)}">&#128222; Call Customer</a>` : ''}
            ${restTel ? `<a class="btn btn-sm btn-outline" href="${escapeHtml(restTel)}">&#128222; Call Restaurant</a>` : ''}
            ${navUrl ? `<a class="btn btn-sm btn-secondary" href="${escapeHtml(navUrl)}" target="_blank" rel="noopener">&#129517; Navigate</a>` : ''}
          </div>
          <div class="tracking-map-box" id="rider-map-${escapeHtml(j.orderId)}" aria-label="Delivery route map"><div class="map-fallback-note">Loading delivery map...</div></div>
          <div style="margin:10px 0;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <button class="btn btn-sm ${gpsOn ? 'btn-danger' : 'btn-secondary'}" data-gps="${escapeHtml(j.orderId)}">${gpsOn ? 'Stop Live GPS Sharing' : 'Share Live GPS (Opt-In)'}</button>
            ${gpsOn ? '<span class="badge badge-info">GPS Active</span>' : '<span style="font-size:0.78rem;color:var(--text-secondary)">Privacy: GPS only shares while active.</span>'}
          </div>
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
        </div>`;
      }).join('') : ''}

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
              <strong>Distance:</strong> ${j.distanceKm ? `${j.distanceKm} km` : 'Standard'} • <strong>Payout:</strong> ${formatINR(j.riderPayPaise || 2500)}<br/>
              <strong>Collect:</strong> ${j.amountToCollectPaise > 0 ? `COD ${formatINR(j.amountToCollectPaise)}` : 'Prepaid'}
            </p>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button class="btn btn-success btn-sm" data-claim="${escapeHtml(j.orderId)}">Accept Job</button>
              <button class="btn btn-danger btn-sm" data-reject="${escapeHtml(j.orderId)}">Reject</button>
            </div>
          </div>`).join('') : '<div class="empty-state">No jobs waiting for pickup right now.</div>'}
      </div>
    `;
  } else if (activeTab === 'earnings') {
    const completed = Number(riderProfile?.completedDeliveries || myHistory.filter((j) => j.orderStatus === 'DELIVERED').length);
    const rejected = Number(riderProfile?.rejectedCount || 0);
    const acceptRate = (completed + rejected) > 0 ? Math.round((completed / (completed + rejected)) * 100) : 100;
    root.innerHTML = `
      <h2 style="margin:0 0 10px">Earnings, Incentives &amp; COD Ledger</h2>
      ${tabsHtml}
      <div class="grid-4" style="margin-bottom:18px">
        <div class="kpi-card"><div class="kpi-label">Total Earnings</div><div class="kpi-value">${formatINR(riderProfile?.totalEarningsPaise || 0)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Incentives Earned</div><div class="kpi-value">${formatINR(riderProfile?.incentiveEarnedPaise || 0)}</div></div>
        <div class="kpi-card"><div class="kpi-label">COD Cash Holding</div><div class="kpi-value">${formatINR(riderProfile?.codHoldingPaise || 0)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Performance (${completed} done / ${rejected} rej)</div><div class="kpi-value">${acceptRate}%</div></div>
      </div>
      <h3>COD Collection &amp; Settlement Ledger (${codLedger.length})</h3>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Time</th><th>Type</th><th>Note</th><th>Amount</th><th>Balance</th></tr></thead><tbody>
        ${codLedger.length ? codLedger.map((c) => `<tr>
          <td>${formatTimeAgo(c.createdAt)}</td><td><code>${escapeHtml(c.type)}</code></td><td>${escapeHtml(c.note || '-')}</td>
          <td style="color:${c.amountPaise >= 0 ? 'var(--warning)' : 'var(--success)'}"><strong>${c.amountPaise >= 0 ? '+' : ''}${formatINR(c.amountPaise)}</strong></td>
          <td>${formatINR(c.balanceAfterPaise)}</td>
        </tr>`).join('') : '<tr><td colspan="5">No COD ledger entries yet.</td></tr>'}
      </tbody></table></div>`;
  } else {
    root.innerHTML = `
      <h2 style="margin:0 0 10px">Delivery History (${myHistory.length})</h2>
      ${tabsHtml}
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Order</th><th>Restaurant</th><th>Distance</th><th>Payout</th><th>Status</th><th>Time</th></tr></thead><tbody>
        ${myHistory.length ? myHistory.map((j) => `<tr>
          <td><strong>#${escapeHtml(j.orderId)}</strong></td><td>${escapeHtml(j.restaurantName)}</td>
          <td>${j.distanceKm ? `${j.distanceKm} km` : '-'}</td>
          <td><strong>${formatINR(j.riderPayPaise || 2500)}</strong></td>
          <td><span class="badge ${statusBadgeClass(j.orderStatus)}">${escapeHtml(STATUS_LABELS[j.orderStatus] || j.orderStatus)}</span></td>
          <td>${formatTimeAgo(j.deliveredAt || j.updatedAt)}</td>
        </tr>`).join('') : '<tr><td colspan="6">No completed deliveries yet.</td></tr>'}
      </tbody></table></div>`;
  }

  if (activeTab === 'jobs') {
    cleanupStaleMaps();
    myActive.forEach((j) => {
      renderOrderTrackingMap(`rider-map-${j.orderId}`, {
        restaurant: { name: j.restaurantName || 'Restaurant', lat: j.restaurantLat, lng: j.restaurantLng },
        rider: (lastRiderGps && !isLocationStale(lastRiderGps.timestampMs)) ? lastRiderGps : null,
        customer: { label: j.deliveryAddressSnapshot?.line1 || 'Customer Drop', lat: j.deliveryAddressSnapshot?.lat, lng: j.deliveryAddressSnapshot?.lng }
      });
    });
  }
  root.querySelectorAll('[data-rt]').forEach((b) => b.addEventListener('click', () => { activeTab = b.dataset.rt; render(); }));
  root.querySelectorAll('[data-gps]').forEach((b) => b.addEventListener('click', () => {
    const id = b.dataset.gps;
    if (gpsActiveOrderId === id) { stopGpsWatch(); showToast('Live GPS sharing stopped.', 'info'); render(); }
    else startRealGpsForOrder(id);
  }));
  root.querySelectorAll('[data-claim]').forEach((b) => b.addEventListener('click', async () => {
    const orig = b.textContent; b.disabled = true; b.textContent = 'Accepting...';
    try { await workerApi('/api/rider/claim', { orderId: b.dataset.claim }); showToast('Job accepted!', 'success'); }
    catch (err) { showToast(err.message, 'error'); b.disabled = false; b.textContent = orig; }
  }));
  root.querySelectorAll('[data-reject]').forEach((b) => b.addEventListener('click', async () => {
    const orig = b.textContent; b.disabled = true; b.textContent = 'Updating...';
    try {
      if (gpsActiveOrderId === b.dataset.reject) stopGpsWatch();
      await workerApi('/api/rider/reject', { orderId: b.dataset.reject });
      showToast('Job skipped/released.', 'info');
    } catch (err) { showToast(err.message, 'error'); b.disabled = false; b.textContent = orig; }
  }));
  root.querySelectorAll('[data-pickup]').forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.pickup;
    const otp = (document.getElementById(`pick-otp-${id}`)?.value || '').trim();
    if (!otp) return showToast('Enter the Pickup OTP from the restaurant.', 'error');
    const orig = b.textContent; b.disabled = true; b.textContent = 'Verifying...';
    try { await workerApi('/api/rider/pickup', { orderId: id, pickupOtp: otp }); showToast('Pickup confirmed! Out for delivery.', 'success'); }
    catch (err) { showToast(err.message, 'error'); b.disabled = false; b.textContent = orig; }
  }));
  root.querySelectorAll('[data-deliver]').forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.deliver;
    const otp = (document.getElementById(`del-otp-${id}`)?.value || '').trim();
    if (!otp) return showToast('Enter the Customer Delivery OTP.', 'error');
    const needsCod = b.dataset.cod === '1';
    const codCollected = needsCod ? Boolean(document.getElementById(`cod-${id}`)?.checked) : true;
    const orig = b.textContent; b.disabled = true; b.textContent = 'Completing...';
    try {
      await workerApi('/api/rider/deliver', { orderId: id, deliveryOtp: otp, codCollected });
      if (gpsActiveOrderId === id) stopGpsWatch();
      showToast('Delivery completed & payout credited!', 'success');
    } catch (err) { showToast(err.message, 'error'); b.disabled = false; b.textContent = orig; }
  }));
}

document.getElementById('rider-root')?.addEventListener('focusout', () => {
  setTimeout(() => { if (pendingRender && !isTypingOtp()) scheduleRender(true); }, 150);
});

async function startSession(sess) {
  session = sess;
  listenError = '';
  clearUnsubs();
  render();
  const fb = await getFirebaseServices();
  const { db, fsMod } = fb;
  const onErr = (label) => (err) => { console.error(`[Rider ${label}]`, err); listenError = `${label}: ${err.message || err.code}`; scheduleRender(true); };

  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    enableFcmPushNotifications({ swPath: '/sw-rider.js', silent: true }).catch(() => {});
  }
  unsubs.push(
    fsMod.onSnapshot(fsMod.doc(db, 'riderProfiles', session.uid), (s) => { if (s.exists()) { riderProfile = s.data(); scheduleRender(); } }, () => {}),
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'riderJobs'), fsMod.where('assignedRiderUid', '==', null)), (snap) => {
      openJobs = snap.docs.map((d) => ({ orderId: d.id, ...d.data() })).sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
      scheduleRender();
    }, onErr('available jobs')),
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'riderJobs'), fsMod.where('assignedRiderUid', '==', session.uid)), (snap) => {
      myJobs = snap.docs.map((d) => ({ orderId: d.id, ...d.data() })).sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
      scheduleRender();
    }, onErr('my jobs')),
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'codLedger'), fsMod.where('riderUid', '==', session.uid)), (snap) => {
      codLedger = snap.docs.map((d) => ({ entryId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      scheduleRender();
    }, () => {}),
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'notifications'), fsMod.where('targetUid', '==', session.uid)), (snap) => {
      notifications = snap.docs.map((d) => ({ notifId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      scheduleRender();
    }, () => {})
  );
}

(async function boot() {
  const { session: s, mismatchRole, mismatchEmail } = await getVerifiedStaffSession('rider');
  if (s) await startSession(s);
  else render(mismatchRole ? { mismatchRole, mismatchEmail } : null);
})();
