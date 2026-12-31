import { getFirebaseServices } from './firebase-client.js';
import { getVerifiedStaffSession, renderStaffLoginCard, workerApi, staffLogout } from './staff-auth.js';
import { STATUS_LABELS, statusBadgeClass } from './state-machine.js';
import {
  requestBrowserGps,
  computeDistanceAndEta,
  geocodeAddressSafe,
  haversineMeters,
  isValidCoords,
  isLocationStale,
  buildExternalNavUrl
} from './geo-utils.js';
import { renderOrUpdateTrackingMap, cleanupDetachedMaps } from './map-tracker.js';
import { escapeHtml, formatINR, formatTimeAgo, showToast, confirmDialog, playOrderAlertTone, registerServiceWorker } from './ui-utils.js';
import { openNotificationsModal, triggerLocalBrowserNotification } from './notifications.js';

registerServiceWorker('/Rider/sw.js', '/Rider');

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
let renderSeq = 0;

// Live GPS state
let gpsWatchId = null;
let gpsActiveOrderId = null;
let gpsLastCoords = null;
let gpsLastSentMs = 0;
let gpsLastSentCoords = null;
let gpsStatusText = 'GPS paused — enable when starting delivery.';
let gpsErrorState = '';
let pendingGpsSyncPayload = null;

// Cache geocoded addresses per orderId (only when order lacks saved coordinates)
const orderDestCoordsCache = new Map();

function clearUnsubs() {
  unsubs.forEach((u) => { try { u && u(); } catch (_) {} });
  unsubs = [];
}

async function stopGpsWatch({ notifyServer = false } = {}) {
  const prevOrderId = gpsActiveOrderId;
  if (gpsWatchId !== null && 'geolocation' in navigator) {
    try { navigator.geolocation.clearWatch(gpsWatchId); } catch (_) {}
  }
  gpsWatchId = null;
  gpsActiveOrderId = null;
  pendingGpsSyncPayload = null;
  gpsStatusText = 'GPS sharing stopped.';
  if (notifyServer && prevOrderId && session) {
    try { await workerApi('/api/rider/location', { orderId: prevOrderId, active: false }); } catch (_) {}
  }
}

async function pushLocationToBackend(payload) {
  try {
    await workerApi('/api/rider/location', payload);
    gpsLastSentMs = Date.now();
    gpsLastSentCoords = { lat: payload.lat, lng: payload.lng };
    pendingGpsSyncPayload = null;
    gpsErrorState = '';
    gpsStatusText = `Live GPS active (±${payload.accuracyMeters}m)`;
  } catch (err) {
    pendingGpsSyncPayload = payload;
    gpsErrorState = err.message || 'Network unavailable — will retry automatically.';
  }
}

function startRealGpsForOrder(orderId) {
  if (!('geolocation' in navigator)) {
    gpsErrorState = 'GPS is not supported by this browser.';
    showToast(gpsErrorState, 'error');
    scheduleRender(true);
    return;
  }
  stopGpsWatch();
  gpsActiveOrderId = orderId;
  gpsErrorState = '';
  gpsStatusText = 'Acquiring GPS lock...';

  gpsWatchId = navigator.geolocation.watchPosition(
    async (pos) => {
      const lat = pos.coords.latitude;
      const lng = pos.coords.longitude;
      const accuracyMeters = Math.round(pos.coords.accuracy || 15);
      const now = Date.now();
      gpsLastCoords = { lat, lng, accuracyMeters, timestampMs: now };

      if (accuracyMeters > 1500) {
        gpsErrorState = `Poor GPS accuracy (±${accuracyMeters}m). Move outdoors for a clearer signal.`;
        scheduleRender();
        return;
      }

      const elapsedMs = now - gpsLastSentMs;
      const movedM = gpsLastSentCoords
        ? haversineMeters(gpsLastSentCoords.lat, gpsLastSentCoords.lng, lat, lng)
        : Infinity;

      // Smart battery & Firestore write throttling: send only if moved >= 15m or >= 10s elapsed
      if (elapsedMs >= 10000 || movedM >= 15) {
        const speedKmh = Number.isFinite(pos.coords.speed) && pos.coords.speed >= 0
          ? Number((pos.coords.speed * 3.6).toFixed(1))
          : null;
        const heading = Number.isFinite(pos.coords.heading) && pos.coords.heading >= 0
          ? Math.round(pos.coords.heading)
          : null;
        await pushLocationToBackend({
          orderId,
          lat,
          lng,
          accuracyMeters,
          heading,
          speedKmh,
          clientTimestampMs: now,
          active: true
        });
        scheduleRender();
      }
    },
    (err) => {
      if (err.code === 1) {
        gpsErrorState = 'GPS permission denied. Enable location access in browser settings to share live tracking.';
        stopGpsWatch();
      } else if (err.code === 2) {
        gpsErrorState = 'GPS disabled or signal unavailable. Please turn on device location.';
      } else {
        gpsErrorState = 'GPS timed out — retrying automatically...';
      }
      showToast(gpsErrorState, 'error');
      scheduleRender(true);
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 8000 }
  );
  showToast('Live GPS sharing enabled for active delivery.', 'success');
  scheduleRender(true);
}

// Recover safely when mobile network returns
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    if (pendingGpsSyncPayload && gpsActiveOrderId && session) {
      pushLocationToBackend({ ...pendingGpsSyncPayload, clientTimestampMs: Date.now() }).then(() => scheduleRender());
    }
  });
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

async function resolveOrderDestinationCoords(job) {
  const snap = job.deliveryAddressSnapshot;
  if (isValidCoords(snap)) {
    return { lat: Number(snap.lat), lng: Number(snap.lng), source: 'ORDER_PIN' };
  }
  if (orderDestCoordsCache.has(job.orderId)) {
    return orderDestCoordsCache.get(job.orderId);
  }
  const addressQuery = [snap?.line1, snap?.landmark, snap?.city].filter(Boolean).join(', ');
  if (addressQuery.length >= 6) {
    const geocoded = await geocodeAddressSafe(addressQuery);
    orderDestCoordsCache.set(job.orderId, geocoded);
    return geocoded;
  }
  orderDestCoordsCache.set(job.orderId, null);
  return null;
}

async function render(mismatchInfo = null) {
  const seq = ++renderSeq;
  const root = document.getElementById('rider-root');
  const hdr = document.getElementById('header-actions');
  if (!session) {
    cleanupDetachedMaps();
    if (hdr) hdr.innerHTML = '';
    renderStaffLoginCard(
      root,
      'Swadzy Delivery Partner Login',
      'Sign in with your delivery partner email & password created by Swadzy Admin.',
      (newSess) => {
        if (newSess.role !== 'rider') {
          showToast(`This account is "${newSess.role}". Use a Delivery Partner account here.`, 'error');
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
      <button class="btn btn-sm btn-secondary notif-btn" id="btn-rider-notifs" aria-label="Notifications">&#128276;${unread ? `<span class="notif-dot">${unread}</span>` : ''}</button>
      <button class="btn btn-sm btn-outline" id="btn-rider-logout">Logout</button>`;
    hdr.querySelector('#btn-rider-online').addEventListener('click', async (e) => {
      e.currentTarget.disabled = true;
      try {
        let coords = {};
        if (!isOnline) {
          try { const g = await requestBrowserGps(); coords = { lat: g.lat, lng: g.lng }; } catch (_) {}
        } else {
          // Stop live GPS sharing when rider goes offline
          await stopGpsWatch({ notifyServer: true });
        }
        await workerApi('/api/rider/availability', { availability: !isOnline, ...coords });
        showToast(!isOnline ? 'You are now ONLINE for deliveries.' : 'You are now OFFLINE.', 'info');
      } catch (err) { showToast(err.message, 'error'); e.currentTarget.disabled = false; }
    });
    hdr.querySelector('#btn-rider-notifs').addEventListener('click', () => openNotificationsModal(notifications));
    hdr.querySelector('#btn-rider-logout').addEventListener('click', async () => {
      await stopGpsWatch({ notifyServer: true });
      clearUnsubs();
      cleanupDetachedMaps();
      staffLogout(() => { session = null; riderProfile = null; openJobs = []; myJobs = []; render(); });
    });
  }

  const myActive = myJobs.filter((j) => j.orderStatus !== 'DELIVERED' && j.orderStatus !== 'CANCELLED');
  const myHistory = myJobs.filter((j) => j.orderStatus === 'DELIVERED' || j.orderStatus === 'CANCELLED');

  // Safety guard: automatically stop GPS if active job ended (delivered or cancelled)
  if (gpsActiveOrderId && !myActive.some((j) => j.orderId === gpsActiveOrderId)) {
    stopGpsWatch();
  }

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
    const mapQueue = [];
    const activeCards = await Promise.all(myActive.map(async (j) => {
      const gpsOn = gpsActiveOrderId === j.orderId;
      const destCoords = await resolveOrderDestinationCoords(j);
      const pickupCoords = isValidCoords({ lat: j.restaurantLat, lng: j.restaurantLng })
        ? { lat: Number(j.restaurantLat), lng: Number(j.restaurantLng) }
        : null;
      const currentRiderCoords = isValidCoords(gpsLastCoords)
        ? { lat: gpsLastCoords.lat, lng: gpsLastCoords.lng }
        : (isValidCoords({ lat: riderProfile?.lastLat, lng: riderProfile?.lastLng })
          ? { lat: Number(riderProfile.lastLat), lng: Number(riderProfile.lastLng) }
          : null);

      const navTarget = (j.orderStatus === 'RIDER_ASSIGNED' && pickupCoords) ? pickupCoords : destCoords;
      const etaInfo = (currentRiderCoords && navTarget)
        ? await computeDistanceAndEta(currentRiderCoords, navTarget)
        : null;

      const mapId = `rider-job-map-${j.orderId}`;
      if (currentRiderCoords || destCoords || pickupCoords) {
        mapQueue.push({
          mapId,
          riderCoords: currentRiderCoords,
          destCoords,
          pickupCoords,
          routeCoords: etaInfo?.routeCoords || null,
          riderLabel: 'Your Location',
          destLabel: j.deliveryAddressSnapshot?.label || 'Customer Delivery Drop',
          pickupLabel: j.restaurantName || 'Restaurant Pickup'
        });
      }

      const addressFull = [j.deliveryAddressSnapshot?.line1, j.deliveryAddressSnapshot?.landmark].filter(Boolean).join(', ');
      const navUrl = buildExternalNavUrl(navTarget || destCoords, currentRiderCoords, addressFull);
      const gpsStale = gpsLastCoords ? isLocationStale(gpsLastCoords.timestampMs) : false;

      return `
        <div class="card" style="border:2px solid var(--brand-orange);margin-bottom:14px">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px">
            <strong>#${escapeHtml(j.orderId)} — ${escapeHtml(j.restaurantName)}</strong>
            <span class="badge ${statusBadgeClass(j.orderStatus)}">${escapeHtml(STATUS_LABELS[j.orderStatus] || j.orderStatus)}</span>
          </div>

          <p style="margin:8px 0;font-size:0.9rem;line-height:1.45">
            <strong>Customer Drop:</strong> ${escapeHtml(j.deliveryAddressSnapshot?.line1 || 'Customer address')}${j.deliveryAddressSnapshot?.landmark ? ` (${escapeHtml(j.deliveryAddressSnapshot.landmark)})` : ''}<br/>
            ${j.customerInstructions ? `<strong>Delivery Instructions:</strong> ${escapeHtml(j.customerInstructions)}<br/>` : ''}
            <strong>Est. Payout:</strong> ${formatINR(j.riderPayPaise || 2500)} &middot;
            <strong>Collect:</strong> ${j.amountToCollectPaise > 0 ? `<strong style="color:var(--danger)">COD ${formatINR(j.amountToCollectPaise)}</strong>` : 'Prepaid'}
          </p>

          <div class="live-map-panel" aria-label="Delivery Navigation Map">
            <div class="live-map-stats">
              <div>
                <strong>${j.orderStatus === 'RIDER_ASSIGNED' ? 'Route to Pickup / Drop' : 'Route to Customer'}</strong>
                <div style="font-size:0.78rem;color:var(--text-secondary)">
                  ${etaInfo
                    ? `${escapeHtml(etaInfo.distanceLabel)} &middot; <strong>${escapeHtml(etaInfo.etaLabel)}</strong>`
                    : (destCoords ? 'Turn on Live GPS to calculate route &amp; ETA' : 'Customer GPS pin unavailable — follow saved text address')}
                </div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                ${navUrl ? `<a class="btn btn-sm btn-outline" href="${escapeHtml(navUrl)}" target="_blank" rel="noopener noreferrer" aria-label="Open external navigation">&#128506; Navigate</a>` : ''}
                <button type="button" class="btn btn-sm btn-secondary" data-call-cust="${escapeHtml(j.orderId)}" aria-label="Call Customer">&#128222; Call Customer</button>
              </div>
            </div>
            ${(currentRiderCoords || destCoords || pickupCoords)
              ? `<div id="${escapeHtml(mapId)}" class="live-map-canvas" role="region" aria-label="Rider route map"></div>`
              : `<div class="map-fallback-box">Enable Live GPS to see your position &amp; route on the map.</div>`}
            <div class="live-map-footer">
              <span>${gpsErrorState ? escapeHtml(gpsErrorState) : (gpsOn ? `${escapeHtml(gpsStatusText)}${gpsStale ? ' (Stale)' : ''}` : 'GPS sharing off — enable during delivery')}</span>
              ${destCoords?.geocoded ? '<span class="badge badge-info">Geocoded address</span>' : ''}
            </div>
          </div>

          <div style="margin:10px 0;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <button type="button" class="btn btn-sm ${gpsOn ? 'btn-danger' : 'btn-success'}" data-gps="${escapeHtml(j.orderId)}">${gpsOn ? 'Stop Live GPS Sharing' : 'Start Live GPS Sharing'}</button>
            ${gpsOn ? '<span class="badge badge-success">Sharing Live GPS</span>' : '<span style="font-size:0.78rem;color:var(--text-secondary)">Location is shared only with this order&apos;s customer while active.</span>'}
          </div>

          ${j.orderStatus === 'RIDER_ASSIGNED' ? `
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px">
              <input class="input" id="pick-otp-${escapeHtml(j.orderId)}" inputmode="numeric" maxlength="6" placeholder="Pickup OTP" style="max-width:140px;min-height:38px" />
              <button type="button" class="btn btn-primary btn-sm" data-pickup="${escapeHtml(j.orderId)}">Confirm Pickup</button>
              <button type="button" class="btn btn-danger btn-sm" data-reject="${escapeHtml(j.orderId)}">Release Job</button>
            </div>` : ''}
          ${j.orderStatus === 'OUT_FOR_DELIVERY' ? `
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px">
              <input class="input" id="del-otp-${escapeHtml(j.orderId)}" inputmode="numeric" maxlength="6" placeholder="Customer 4-digit PIN" style="max-width:170px;min-height:38px" />
              ${j.amountToCollectPaise > 0 ? `<label style="font-size:0.85rem;display:flex;align-items:center;gap:4px"><input type="checkbox" id="cod-${escapeHtml(j.orderId)}" /> COD Received</label>` : ''}
              <button type="button" class="btn btn-success btn-sm" data-deliver="${escapeHtml(j.orderId)}" data-cod="${j.amountToCollectPaise > 0 ? '1' : '0'}">Complete Delivery</button>
            </div>` : ''}
        </div>`;
    }));

    if (seq !== renderSeq || activeTab !== 'jobs') return;
    root.innerHTML = `
      ${listenError ? `<div class="card" style="background:var(--danger-bg);color:var(--danger);margin-bottom:14px"><strong>Sync Error:</strong> ${escapeHtml(listenError)}</div>` : ''}
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px">
        <h2 style="margin:0">Swadzy Delivery Partner</h2>
        <span class="badge ${isOnline ? 'badge-success' : 'badge-danger'}">${isOnline ? 'Online for Dispatch' : 'Offline Mode'}</span>
      </div>
      ${tabsHtml}

      ${myActive.length ? `<h3>My Active Deliveries (${myActive.length})</h3>${activeCards.join('')}` : ''}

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
              <strong>Distance:</strong> ${j.distanceKm ? `${j.distanceKm} km` : 'Standard'} &middot; <strong>Payout:</strong> ${formatINR(j.riderPayPaise || 2500)}<br/>
              <strong>Collect:</strong> ${j.amountToCollectPaise > 0 ? `COD ${formatINR(j.amountToCollectPaise)}` : 'Prepaid'}
            </p>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button type="button" class="btn btn-success btn-sm" data-claim="${escapeHtml(j.orderId)}">Accept Job</button>
              <button type="button" class="btn btn-danger btn-sm" data-reject="${escapeHtml(j.orderId)}">Reject</button>
            </div>
          </div>`).join('') : '<div class="empty-state">No jobs waiting for pickup right now.</div>'}
      </div>
    `;

    cleanupDetachedMaps();
    for (const cfg of mapQueue) {
      renderOrUpdateTrackingMap(cfg.mapId, cfg);
    }
  } else if (activeTab === 'earnings') {
    cleanupDetachedMaps();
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
    cleanupDetachedMaps();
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

  root.querySelectorAll('[data-rt]').forEach((b) => b.addEventListener('click', () => { activeTab = b.dataset.rt; render(); }));
  root.querySelectorAll('[data-gps]').forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.gps;
    if (gpsActiveOrderId === id) {
      await stopGpsWatch({ notifyServer: true });
      showToast('Live GPS sharing stopped.', 'info');
      render();
    } else {
      startRealGpsForOrder(id);
    }
  }));
  root.querySelectorAll('[data-call-cust]').forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.callCust;
    const orig = b.innerHTML;
    b.disabled = true;
    b.textContent = 'Checking...';
    try {
      const contact = await workerApi('/api/orders/contact', { orderId: id });
      if (!contact?.available || !contact.telHref) {
        showToast('Customer contact unavailable', 'info');
      } else {
        const ok = await confirmDialog(
          `Call ${contact.name || 'Customer'}?`,
          `${contact.privacyNotice || 'This opens your phone dialer directly for active delivery coordination.'} (${contact.phone})`,
          'Call Customer'
        );
        if (ok) window.location.href = contact.telHref;
      }
    } catch (err) {
      showToast(err.message || 'Customer contact unavailable', 'error');
    } finally {
      b.disabled = false;
      b.innerHTML = orig;
    }
  }));
  root.querySelectorAll('[data-claim]').forEach((b) => b.addEventListener('click', async () => {
    const orig = b.textContent; b.disabled = true; b.textContent = 'Accepting...';
    try { await workerApi('/api/rider/claim', { orderId: b.dataset.claim }); showToast('Job accepted! Start Live GPS to navigate.', 'success'); }
    catch (err) { showToast(err.message, 'error'); b.disabled = false; b.textContent = orig; }
  }));
  root.querySelectorAll('[data-reject]').forEach((b) => b.addEventListener('click', async () => {
    const orig = b.textContent; b.disabled = true; b.textContent = 'Updating...';
    try {
      if (gpsActiveOrderId === b.dataset.reject) await stopGpsWatch({ notifyServer: true });
      await workerApi('/api/rider/reject', { orderId: b.dataset.reject });
      showToast('Job skipped/released.', 'info');
    } catch (err) { showToast(err.message, 'error'); b.disabled = false; b.textContent = orig; }
  }));
  root.querySelectorAll('[data-pickup]').forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.pickup;
    const otp = (document.getElementById(`pick-otp-${id}`)?.value || '').trim();
    if (!otp) return showToast('Enter the Pickup OTP from the restaurant.', 'error');
    const orig = b.textContent; b.disabled = true; b.textContent = 'Verifying...';
    try {
      await workerApi('/api/rider/pickup', { orderId: id, pickupOtp: otp });
      showToast('Pickup confirmed! Out for delivery.', 'success');
      if (gpsActiveOrderId !== id) startRealGpsForOrder(id);
    } catch (err) { showToast(err.message, 'error'); b.disabled = false; b.textContent = orig; }
  }));
  root.querySelectorAll('[data-deliver]').forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.deliver;
    const otp = (document.getElementById(`del-otp-${id}`)?.value || '').trim();
    if (!otp) return showToast('Enter the Customer 4-digit Delivery PIN.', 'error');
    const needsCod = b.dataset.cod === '1';
    const codCollected = needsCod ? Boolean(document.getElementById(`cod-${id}`)?.checked) : true;
    const orig = b.textContent; b.disabled = true; b.textContent = 'Completing...';
    try {
      await workerApi('/api/rider/deliver', { orderId: id, deliveryOtp: otp, codCollected });
      if (gpsActiveOrderId === id) await stopGpsWatch({ notifyServer: false });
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
