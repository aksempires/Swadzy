import { getFirebaseServices } from './firebase-client.js';
import { getVerifiedStaffSession, renderStaffLoginCard, workerApi, staffLogout } from './staff-auth.js';
import { STATUS_LABELS, statusBadgeClass } from './state-machine.js';
import { requestBrowserGps } from './geo-utils.js';
import { escapeHtml, formatINR, formatTimeAgo, showToast, playOrderAlertTone, registerServiceWorker } from './ui-utils.js';
import { openNotificationsModal, triggerLocalBrowserNotification, enableFcmPushNotifications, unregisterFcmPushToken } from './notifications.js';
import { isLocationStale } from './geo-utils.js';
import { renderOrderTrackingMap, cleanupStaleMaps, buildNavigationUrl, sanitizeTelHref } from './map-view.js';
import { uploadCompressedImage } from './media-upload.js';

registerServiceWorker('/sw-rider.js');

let session = null;
let riderProfile = null;
let openJobs = [];
let myJobs = [];
let codLedger = [];
let riderPayouts = [];
let notifications = [];
let activeTab = 'jobs'; // jobs | earnings | history | profile
let riderAuthView = 'login'; // login | register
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
    if (riderAuthView === 'register') {
      root.innerHTML = `
        <div class="card staff-login-card" style="max-width:520px">
          <div class="auth-tabs" style="margin-bottom:14px">
            <button type="button" class="auth-tab" data-rdview="login">Partner Login</button>
            <button type="button" class="auth-tab active" data-rdview="register">Become a Delivery Partner</button>
          </div>
          <h2 style="margin:0 0 6px">Join Swadzy Delivery Partner</h2>
          <p style="margin:0 0 14px;color:var(--text-secondary);font-size:0.86rem">Submit your vehicle &amp; license details. Admin will verify your KYC so you can start delivering.</p>
          <form id="rider-self-reg-form">
            <div class="grid-2">
              <div class="form-group"><label>Full Name *</label><input class="input" name="name" required placeholder="Your full name" /></div>
              <div class="form-group"><label>Mobile Number *</label><input class="input" name="phone" type="tel" required placeholder="+91 9876543210" /></div>
            </div>
            <div class="grid-2">
              <div class="form-group"><label>Email Address *</label><input class="input" name="email" type="email" required placeholder="rider@example.com" /></div>
              <div class="form-group"><label>Password (8+ chars) *</label><input class="input" name="password" type="password" minlength="8" required placeholder="Strong password" /></div>
            </div>
            <div class="grid-2">
              <div class="form-group"><label>Vehicle &amp; Reg No. *</label><input class="input" name="vehicle" required placeholder="e.g. Honda Shine • MP-17-AB-1234" /></div>
              <div class="form-group"><label>City *</label><input class="input" name="city" required placeholder="e.g. Govindgarh / Rewa" /></div>
            </div>
            <div class="grid-2">
              <div class="form-group"><label>Driving License / ID No. *</label><input class="input" name="licenseNumber" required minlength="5" placeholder="DL / Govt ID number" /></div>
              <div class="form-group"><label>UPI ID (for Payouts)</label><input class="input" name="upiId" placeholder="yourname@upi" /></div>
            </div>
            <div class="grid-2">
              <div class="form-group"><label>License Document URL (Optional)</label><input class="input" name="licenseDocUrl" placeholder="https://..." /></div>
              <div class="form-group"><label>Govt ID Proof URL (Optional)</label><input class="input" name="idProofUrl" placeholder="https://..." /></div>
            </div>
            <button type="submit" class="btn btn-primary btn-block" id="btn-rider-self-reg">Submit Application for Verification</button>
          </form>
        </div>`;
      root.querySelectorAll('[data-rdview]').forEach((b) => b.addEventListener('click', () => { riderAuthView = b.dataset.rdview; render(); }));
      root.querySelector('#rider-self-reg-form').addEventListener('submit', async (e) => {
        e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-rider-self-reg');
        btn.disabled = true; btn.textContent = 'Submitting...';
        try {
          const res = await fetch('/api/public/rider/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: f.name.value.trim(), phone: f.phone.value.trim(),
              email: f.email.value.trim(), password: f.password.value,
              vehicle: f.vehicle.value.trim(), city: f.city.value.trim(),
              licenseNumber: f.licenseNumber.value.trim(), upiId: f.upiId.value.trim(),
              licenseDocUrl: f.licenseDocUrl.value.trim(), idProofUrl: f.idProofUrl.value.trim()
            })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Registration failed');
          showToast(data.message || 'Application submitted! Sign in now.', 'success');
          riderAuthView = 'login';
          render();
        } catch (err) {
          showToast(err.message, 'error');
          btn.disabled = false; btn.textContent = 'Submit Application for Verification';
        }
      });
      return;
    }

    renderStaffLoginCard(
      root,
      'Swadzy Delivery Partner',
      'Sign in with your delivery partner credentials or apply below.',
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
    const card = root.querySelector('.staff-login-card');
    if (card) {
      const regCta = document.createElement('div');
      regCta.style.cssText = 'margin-top:14px;padding-top:12px;border-top:1px solid var(--border-color);text-align:center';
      regCta.innerHTML = `<button type="button" class="btn btn-secondary btn-block btn-sm" id="btn-go-rider-register">New Delivery Partner? Register &amp; Submit KYC</button>`;
      regCta.querySelector('#btn-go-rider-register').addEventListener('click', () => { riderAuthView = 'register'; render(); });
      card.appendChild(regCta);
    }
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
      <button class="chip ${activeTab === 'history' ? 'active' : ''}" data-rt="history">History (${myHistory.length})</button>
      <button class="chip ${activeTab === 'profile' ? 'active' : ''}" data-rt="profile">Profile &amp; Support</button>
    </div>`;

  if (activeTab === 'jobs') {
    const riderKycBanner = riderProfile && riderProfile.approvalStatus !== 'approved'
      ? `<div class="card" style="background:var(--warning-bg);border:2px solid var(--warning);margin-bottom:14px">
           <strong>KYC Verification Status: ${escapeHtml(riderProfile.kycStatus || riderProfile.approvalStatus || 'PENDING')}</strong>
           <div style="font-size:0.84rem;margin-top:4px">${riderProfile.approvalStatus === 'rejected'
             ? `Admin Note: ${escapeHtml(riderProfile.kycNote || 'Please update your KYC documents in Profile tab.')}`
             : 'Your documents are under review by Swadzy Admin. You can go Online and accept deliveries once approved.'}</div>
         </div>` : '';
    root.innerHTML = `
      ${listenError ? `<div class="card" style="background:var(--danger-bg);color:var(--danger);margin-bottom:14px"><strong>Sync Error:</strong> ${escapeHtml(listenError)}</div>` : ''}
      ${riderKycBanner}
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
    const deliveredJobs = myHistory.filter((j) => j.orderStatus === 'DELIVERED');
    const nowMs = Date.now();
    const todayStr = new Date(nowMs + 330 * 60 * 1000).toISOString().slice(0, 10);
    const dailyEarnings = deliveredJobs
      .filter((j) => {
        const ms = Date.parse(j.deliveredAt || j.updatedAt || '');
        return Number.isFinite(ms) && new Date(ms + 330 * 60 * 1000).toISOString().slice(0, 10) === todayStr;
      })
      .reduce((s, j) => s + Number(j.riderPayPaise || 2500), 0);
    const weeklyEarnings = deliveredJobs
      .filter((j) => (nowMs - Date.parse(j.deliveredAt || j.updatedAt || '')) <= 7 * 86400000)
      .reduce((s, j) => s + Number(j.riderPayPaise || 2500), 0);
    const totalEarned = Number(riderProfile?.totalEarningsPaise || 0);
    const paidOut = Number(riderProfile?.paidOutPaise || 0);
    const pendingPayout = Math.max(0, totalEarned - paidOut);
    const completed = Number(riderProfile?.completedDeliveries || deliveredJobs.length);
    const rejected = Number(riderProfile?.rejectedCount || 0);
    const acceptRate = (completed + rejected) > 0 ? Math.round((completed / (completed + rejected)) * 100) : 100;
    root.innerHTML = `
      <h2 style="margin:0 0 10px">Daily, Weekly Earnings &amp; Payouts</h2>
      ${tabsHtml}
      <div class="grid-4" style="margin-bottom:14px">
        <div class="kpi-card"><div class="kpi-label">Today's Earnings</div><div class="kpi-value">${formatINR(dailyEarnings)}</div></div>
        <div class="kpi-card"><div class="kpi-label">This Week (7 Days)</div><div class="kpi-value">${formatINR(weeklyEarnings)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Pending Payout</div><div class="kpi-value">${formatINR(pendingPayout)}</div><div style="font-size:0.74rem;color:var(--text-secondary)">Paid Out: ${formatINR(paidOut)}</div></div>
        <div class="kpi-card"><div class="kpi-label">COD Cash Holding</div><div class="kpi-value">${formatINR(riderProfile?.codHoldingPaise || 0)}</div></div>
      </div>
      <div class="grid-3" style="margin-bottom:18px">
        <div class="kpi-card"><div class="kpi-label">Lifetime Earnings</div><div class="kpi-value">${formatINR(totalEarned)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Incentives Earned</div><div class="kpi-value">${formatINR(riderProfile?.incentiveEarnedPaise || 0)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Accept Rate (${completed} done / ${rejected} rej)</div><div class="kpi-value">${acceptRate}%</div></div>
      </div>
      <h3>Earnings Payout History (${riderPayouts.length})</h3>
      <div class="table-wrap card" style="margin-bottom:16px"><table class="data-table"><thead><tr><th>Time</th><th>Amount</th><th>Reference</th><th>Note</th><th>Status</th></tr></thead><tbody>
        ${riderPayouts.length ? riderPayouts.map((p) => `<tr>
          <td>${formatTimeAgo(p.createdAt)}</td><td><strong>${formatINR(p.amountPaise)}</strong></td>
          <td><code>${escapeHtml(p.referenceNo || '-')}</code></td><td>${escapeHtml(p.note || '-')}</td>
          <td><span class="badge badge-success">${escapeHtml(p.status || 'PAID')}</span></td>
        </tr>`).join('') : '<tr><td colspan="5">No payout settlements recorded yet.</td></tr>'}
      </tbody></table></div>
      <h3>COD Collection &amp; Settlement Ledger (${codLedger.length})</h3>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Time</th><th>Type</th><th>Note</th><th>Amount</th><th>Balance</th></tr></thead><tbody>
        ${codLedger.length ? codLedger.map((c) => `<tr>
          <td>${formatTimeAgo(c.createdAt)}</td><td><code>${escapeHtml(c.type)}</code></td><td>${escapeHtml(c.note || '-')}</td>
          <td style="color:${c.amountPaise >= 0 ? 'var(--warning)' : 'var(--success)'}"><strong>${c.amountPaise >= 0 ? '+' : ''}${formatINR(c.amountPaise)}</strong></td>
          <td>${formatINR(c.balanceAfterPaise)}</td>
        </tr>`).join('') : '<tr><td colspan="5">No COD ledger entries yet.</td></tr>'}
      </tbody></table></div>`;
  } else if (activeTab === 'history') {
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
  } else if (activeTab === 'profile') {
    const kyc = riderProfile?.kycDocs || {};
    root.innerHTML = `
      <h2 style="margin:0 0 10px">Delivery Partner Profile, KYC &amp; Support</h2>
      ${tabsHtml}
      <div class="grid-2" style="margin-bottom:16px">
        <form class="card" id="rider-prof-form">
          <h3 style="margin-top:0">My Details &amp; KYC</h3>
          <p style="font-size:0.86rem;margin-top:0">
            <strong>Name:</strong> ${escapeHtml(riderProfile?.name || '-')}<br/>
            <strong>Email:</strong> ${escapeHtml(riderProfile?.email || session.email)}<br/>
            <strong>Verification Status:</strong> <span class="badge ${riderProfile?.approvalStatus === 'approved' ? 'badge-success' : 'badge-warning'}">${escapeHtml(riderProfile?.kycStatus || riderProfile?.approvalStatus || 'pending')}</span><br/>
            <strong>License No:</strong> ${escapeHtml(kyc.licenseNumber || 'Not submitted')}
          </p>
          <div class="form-group"><label>Phone</label><input class="input" name="phone" required value="${escapeHtml(riderProfile?.phone || '')}" /></div>
          <div class="form-group"><label>Vehicle Details</label><input class="input" name="vehicle" required value="${escapeHtml(riderProfile?.vehicle || '')}" /></div>
          <div class="form-group"><label>UPI ID (for Earnings Payouts)</label><input class="input" name="upiId" value="${escapeHtml(riderProfile?.upiId || '')}" placeholder="yourname@upi" /></div>
          <div class="form-group">
            <label>License Document (Upload or URL)</label>
            <div style="display:flex;gap:6px"><input class="input" name="licenseDocUrl" id="rider-dl-inp" value="${escapeHtml(kyc.licenseDocUrl || '')}" placeholder="https://... or /api/media/..." /><label class="btn btn-sm btn-secondary" style="cursor:pointer;flex-shrink:0">Upload<input type="file" id="rider-dl-file" accept="image/jpeg,image/png,image/webp" style="display:none" /></label></div>
          </div>
          <button type="submit" class="btn btn-primary btn-sm" id="btn-save-rprof">Save Profile</button>
        </form>
        <form class="card" id="rider-support-form">
          <h3 style="margin-top:0">Partner Support &amp; Help</h3>
          <div class="form-group"><label>Subject</label><input class="input" name="subject" required minlength="2" maxlength="150" placeholder="e.g. Payout query or COD issue" /></div>
          <div class="form-group"><label>Message</label><textarea class="textarea" name="message" rows="4" required minlength="3" maxlength="1500" placeholder="Describe your issue..."></textarea></div>
          <button type="submit" class="btn btn-secondary btn-sm" id="btn-rider-sup">Submit Support Ticket</button>
        </form>
      </div>`;
    root.querySelector('#rider-dl-file')?.addEventListener('change', async (ev) => {
      const f = ev.target.files?.[0];
      if (!f) return;
      try {
        showToast('Uploading license photo...', 'info');
        const url = await uploadCompressedImage(f, 'rider_kyc');
        const inp = root.querySelector('#rider-dl-inp');
        if (inp) inp.value = url;
        showToast('Document uploaded! Click Save Profile.', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    });
    root.querySelector('#rider-prof-form')?.addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-save-rprof');
      btn.disabled = true; btn.textContent = 'Saving...';
      try {
        await workerApi('/api/rider/profile', {
          phone: f.phone.value.trim(), vehicle: f.vehicle.value.trim(),
          upiId: f.upiId.value.trim(), licenseDocUrl: f.licenseDocUrl.value.trim()
        });
        showToast('Rider profile updated!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = 'Save Profile'; }
    });
    root.querySelector('#rider-support-form')?.addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-rider-sup');
      btn.disabled = true; btn.textContent = 'Submitting...';
      try {
        const fb = await getFirebaseServices();
        const id = 'TKT' + Date.now().toString(36).toUpperCase();
        await fb.fsMod.setDoc(fb.fsMod.doc(fb.db, 'supportTickets', id), {
          ticketId: id, userUid: session.uid, userEmail: session.email || '', userRole: 'rider',
          subject: f.subject.value.trim(), message: f.message.value.trim(), status: 'open', createdAt: new Date().toISOString()
        });
        f.reset(); showToast('Support ticket submitted!', 'success');
      } catch (err) { showToast(err.message || 'Could not submit ticket', 'error'); }
      finally { btn.disabled = false; btn.textContent = 'Submit Support Ticket'; }
    });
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
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'riderPayouts'), fsMod.where('riderUid', '==', session.uid)), (snap) => {
      riderPayouts = snap.docs.map((d) => ({ payoutId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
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
