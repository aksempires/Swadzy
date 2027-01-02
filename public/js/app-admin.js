import { getFirebaseServices } from './firebase-client.js';
import { getVerifiedStaffSession, renderStaffLoginCard, workerApi, staffLogout } from './staff-auth.js';
import { normalizeCoupon } from './api-service.js';
import { STATUS_LABELS, statusBadgeClass } from './state-machine.js';
import { escapeHtml, formatINR, formatTimeAgo, showToast, confirmDialog, exportRowsToCsv, playOrderAlertTone, registerServiceWorker } from './ui-utils.js';
import { openNotificationsModal, enableFcmPushNotifications, unregisterFcmPushToken, triggerLocalBrowserNotification } from './notifications.js';
import { sanitizeTelHref, renderShopLocationPreviewMap } from './map-view.js';
import { requestBrowserGps, parseOptionalCoord, isDefaultLegacyRewaCoords, evaluateGpsAccuracy } from './geo-utils.js';

registerServiceWorker();

let session = null;
let restaurants = [];
let riders = [];
let customers = [];
let adminOrders = [];
let coupons = [];
let banners = [];
let categories = [];
let zones = [];
let settlements = [];
let refunds = [];
let payments = [];
let reviews = [];
let riderPayouts = [];
let platformSettings = {
  brandName: 'Swadzy – Food Delivery', taxBps: 500, platformFeePaise: 500,
  defaultCommissionBps: 1500, baseDeliveryFeePaise: 2500, deliveryBaseKm: 3, deliveryPerKmPaise: 0,
  peakHourEnabled: false, peakHourChargePaise: 0, autoAssignRider: false,
  riderBasePayPaise: 2000, riderPerKmPayPaise: 500, markupRoundingMode: 'NEAREST_PRICE_POINT', markupPriceStepPaise: 1000, restaurantAcceptTimeoutMins: 5, supportPhone: '', supportEmail: ''
};
let auditLogs = [];
let loginHistory = [];
let supportTickets = [];
let activeTab = 'overview';
let adminRestSearch = '';
let newRestGpsDraft = null;
let adminOrderSearch = '';
let unsubs = [];
let renderQueued = false;
let listenError = '';
let adminNotifications = [];
let lastAdminNotifId = null;
let slaPollTimer = null;
function todayIstStr() {
  const ist = new Date(Date.now() + 330 * 60 * 1000);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}-${String(ist.getUTCDate()).padStart(2, '0')}`;
}
let dailyReportDate = todayIstStr();
let dailyReportData = null;
let dailyReportLoading = false;

function scheduleRender(force = false) {
  if (!force && document.activeElement?.closest('form')) return;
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
  const unread = adminNotifications.filter((n) => !n.read).length;
  hdr.innerHTML = `
    <button class="btn btn-sm btn-secondary notif-btn" id="btn-adm-notifs" aria-label="Admin Alerts">&#128276;${unread ? `<span class="notif-dot">${unread}</span>` : ''}</button>
    <button class="btn btn-sm btn-outline" id="btn-adm-logout">Logout</button>`;
  hdr.querySelector('#btn-adm-notifs').addEventListener('click', () => {
    openNotificationsModal(adminNotifications, () => renderHeader(), { swPath: '/sw.js' });
  });
  hdr.querySelector('#btn-adm-logout').addEventListener('click', async () => {
    if (slaPollTimer) { clearInterval(slaPollTimer); slaPollTimer = null; }
    await unregisterFcmPushToken();
    clearUnsubs();
    staffLogout(() => { session = null; restaurants = []; riders = []; customers = []; adminOrders = []; adminNotifications = []; dailyReportData = null; renderHeader(); render(); });
  });
}

function safeAdminPreviewUrl(url) {
  const raw = String(url || '').trim();
  if (!raw || /[\s"'()<>\\]/.test(raw)) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^\/api\/media\/[A-Za-z0-9_-]{4,96}$/.test(raw)) return raw;
  if (/^\/assets\/[A-Za-z0-9_./-]+$/.test(raw) && !raw.includes('..') && !raw.startsWith('//')) return raw;
  return '';
}


function openRestaurantLocationModal(rest) {
  const curLat = parseOptionalCoord(rest.lat, -90, 90);
  const curLng = parseOptionalCoord(rest.lng, -180, 180);
  const hasSaved = curLat !== null && curLng !== null;
  const isLegacyRewa = isDefaultLegacyRewaCoords(curLat, curLng, rest.locationVerified === true);
  let captured = null;

  const b = document.createElement('div');
  b.className = 'modal-backdrop';
  const mapId = `adm-loc-map-${rest.restaurantId}`;
  b.innerHTML = `
    <div class="modal-dialog" role="dialog" aria-modal="true" style="max-width:560px">
      <div class="modal-header">
        <h3>Shop GPS Location — ${escapeHtml(rest.name)}</h3>
        <button class="modal-close" data-c aria-label="Close">&times;</button>
      </div>
      <div id="adm-loc-status" style="margin-bottom:10px;font-size:0.86rem">
        ${!hasSaved
          ? '<span class="badge badge-danger">Location not set (null)</span>'
          : (isLegacyRewa
              ? `<span class="badge badge-danger">Legacy Default Rewa GPS (${curLat.toFixed(4)}, ${curLng.toFixed(4)}) — Update zaroori hai!</span>`
              : `<span class="badge badge-success">Current: ${curLat.toFixed(5)}, ${curLng.toFixed(5)}</span>`)}
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-adm-cap-shop-gps">Use this phone's GPS as shop location</button>
        <span id="adm-loc-acc" style="font-size:0.8rem;color:var(--text-secondary)"></span>
      </div>
      <div class="grid-3" style="margin-bottom:8px;align-items:end">
        <div class="form-group" style="margin-bottom:0"><label style="font-size:0.75rem">Manual Lat (optional)</label><input class="input" id="adm-manual-lat" type="number" step="any" placeholder="e.g. 24.3742" value="${hasSaved && !isLegacyRewa ? curLat : ''}" /></div>
        <div class="form-group" style="margin-bottom:0"><label style="font-size:0.75rem">Manual Lng (optional)</label><input class="input" id="adm-manual-lng" type="number" step="any" placeholder="e.g. 81.3008" value="${hasSaved && !isLegacyRewa ? curLng : ''}" /></div>
        <button type="button" class="btn btn-outline btn-sm" id="btn-adm-preview-manual">Preview Pin</button>
      </div>
      <div id="adm-loc-warn" style="display:none;font-size:0.8rem;color:var(--warning);font-weight:600;margin-bottom:8px"></div>
      <div class="tracking-map-box" id="${escapeHtml(mapId)}" style="height:220px"><div class="map-fallback-note">${hasSaved ? 'Loading map preview...' : 'Tap button above to capture phone GPS.'}</div></div>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px">
        <button type="button" class="btn btn-outline btn-sm" data-c>Cancel</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-adm-save-shop-gps" disabled>Confirm &amp; Save Shop Location</button>
      </div>
    </div>`;

  b.addEventListener('click', (e) => { if (e.target === b || e.target.hasAttribute('data-c')) b.remove(); });
  document.body.appendChild(b);

  if (hasSaved) {
    renderShopLocationPreviewMap(mapId, { lat: curLat, lng: curLng, name: rest.name, accuracyMeters: rest.locationAccuracyMeters ?? null });
  }

  b.querySelector('#btn-adm-cap-shop-gps').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = 'Locating Phone GPS...';
    try {
      const pos = await requestBrowserGps();
      const acc = evaluateGpsAccuracy(pos.accuracyMeters);
      captured = { lat: pos.lat, lng: pos.lng, accuracyMeters: acc.accuracyMeters };
      b.querySelector('#adm-loc-acc').textContent = `Captured: ${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)} (±${acc.accuracyMeters}m)`;
      const warnEl = b.querySelector('#adm-loc-warn');
      if (acc.isLowAccuracy) {
        warnEl.style.display = 'block';
        warnEl.textContent = acc.warningMessage;
      } else {
        warnEl.style.display = 'none';
      }
      const ml = b.querySelector('#adm-manual-lat');
      const mo = b.querySelector('#adm-manual-lng');
      if (ml) ml.value = String(pos.lat);
      if (mo) mo.value = String(pos.lng);
      b.querySelector('#btn-adm-save-shop-gps').disabled = false;
      renderShopLocationPreviewMap(mapId, { lat: pos.lat, lng: pos.lng, name: `${rest.name} (New GPS)`, accuracyMeters: acc.accuracyMeters });
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false; btn.textContent = orig;
    }
  });
  b.querySelector('#btn-adm-preview-manual')?.addEventListener('click', () => {
    const mLat = parseOptionalCoord(b.querySelector('#adm-manual-lat')?.value, -90, 90);
    const mLng = parseOptionalCoord(b.querySelector('#adm-manual-lng')?.value, -180, 180);
    if (mLat === null || mLng === null) {
      showToast('Sahi Latitude (-90..90) aur Longitude (-180..180) dalein.', 'error');
      return;
    }
    captured = { lat: mLat, lng: mLng, accuracyMeters: null };
    b.querySelector('#adm-loc-acc').textContent = `Manual Pin: ${mLat.toFixed(5)}, ${mLng.toFixed(5)}`;
    b.querySelector('#adm-loc-warn').style.display = 'none';
    b.querySelector('#btn-adm-save-shop-gps').disabled = false;
    renderShopLocationPreviewMap(mapId, { lat: mLat, lng: mLng, name: `${rest.name} (Preview)` });
  });

  b.querySelector('#btn-adm-save-shop-gps').addEventListener('click', async (e) => {
    if (!captured) return;
    const ok = await confirmDialog(
      'Confirm Shop Location?',
      `Save ${captured.lat.toFixed(5)}, ${captured.lng.toFixed(5)} (±${captured.accuracyMeters}m) for ${rest.name}?`,
      'Confirm & Save'
    );
    if (!ok) return;
    const btn = e.currentTarget;
    btn.disabled = true; btn.textContent = 'Saving...';
    try {
      await workerApi('/api/admin/restaurant/update', {
        restaurantId: rest.restaurantId,
        lat: captured.lat,
        lng: captured.lng,
        locationAccuracyMeters: captured.accuracyMeters
      });
      b.remove();
      showToast(`Shop GPS saved for ${rest.name}!`, 'success');
      scheduleRender(true);
    } catch (err) {
      showToast(err.message, 'error');
      btn.disabled = false; btn.textContent = 'Confirm & Save Shop Location';
    }
  });
}

function openRestaurantBrandingModal(rest) {
  const b = document.createElement('div');
  b.className = 'modal-backdrop';
  b.innerHTML = `
    <div class="modal-dialog" role="dialog" aria-modal="true">
      <div class="modal-header">
        <h3>Edit Banner &amp; Logo — ${escapeHtml(rest.name)}</h3>
        <button class="modal-close" data-c aria-label="Close">&times;</button>
      </div>
      <form id="adm-brand-form">
        <div class="form-group">
          <label>Restaurant Banner URL (https:// or /assets/... — leave empty to clear)</label>
          <input class="input" name="bannerUrl" id="adm-b-banner" value="${escapeHtml(rest.bannerUrl || rest.imageUrl || '')}" placeholder="https://... or /assets/restaurants/banner.jpg" />
          <span style="font-size:0.75rem;color:var(--text-secondary)">Recommended: 1200×600 px (16:9 or 2:1), JPG/WebP/PNG</span>
          <div id="adm-b-banner-wrap" class="brand-preview-wrap" style="display:none"><img id="adm-b-banner-img" class="brand-banner-preview" alt="Banner preview" /></div>
          <span id="adm-b-banner-err" style="font-size:0.75rem;color:var(--danger)"></span>
        </div>
        <div class="form-group">
          <label>Restaurant Logo URL (https:// or /assets/... — leave empty to clear)</label>
          <input class="input" name="logoUrl" id="adm-b-logo" value="${escapeHtml(rest.logoUrl || '')}" placeholder="https://... or /assets/restaurants/logo.png" />
          <span style="font-size:0.75rem;color:var(--text-secondary)">Recommended: 256×256 px (1:1 square), PNG/WebP/JPG</span>
          <div id="adm-b-logo-wrap" class="brand-preview-wrap" style="display:none"><img id="adm-b-logo-img" class="rest-logo-lg" alt="Logo preview" /></div>
          <span id="adm-b-logo-err" style="font-size:0.75rem;color:var(--danger)"></span>
        </div>
        <div style="display:flex;gap:8px;justify-content:flex-end">
          <button type="button" class="btn btn-outline" data-c>Cancel</button>
          <button type="submit" id="btn-save-brand" class="btn btn-primary">Save Branding</button>
        </div>
      </form>
    </div>`;
  const wire = (inp, wrap, img, err) => {
    const sync = () => {
      const u = safeAdminPreviewUrl(inp.value);
      err.textContent = '';
      if (!u) {
        wrap.style.display = 'none'; img.removeAttribute('src');
        if (inp.value.trim()) err.textContent = 'URL must start with https:// or /assets/';
        return;
      }
      wrap.style.display = 'block'; img.style.display = 'block'; img.src = u;
    };
    img.addEventListener('error', () => { img.style.display = 'none'; err.textContent = 'Preview failed to load. Check URL.'; });
    inp.addEventListener('input', sync);
    sync();
  };
  wire(b.querySelector('#adm-b-banner'), b.querySelector('#adm-b-banner-wrap'), b.querySelector('#adm-b-banner-img'), b.querySelector('#adm-b-banner-err'));
  wire(b.querySelector('#adm-b-logo'), b.querySelector('#adm-b-logo-wrap'), b.querySelector('#adm-b-logo-img'), b.querySelector('#adm-b-logo-err'));
  b.addEventListener('click', (e) => { if (e.target === b || e.target.hasAttribute('data-c')) b.remove(); });
  b.querySelector('#adm-brand-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = b.querySelector('#btn-save-brand');
    btn.disabled = true; btn.textContent = 'Saving...';
    try {
      await workerApi('/api/admin/restaurant/update', {
        restaurantId: rest.restaurantId,
        bannerUrl: b.querySelector('#adm-b-banner').value.trim(),
        logoUrl: b.querySelector('#adm-b-logo').value.trim()
      });
      b.remove();
      showToast(`Banner & Logo updated for ${rest.name}!`, 'success');
      scheduleRender(true);
    } catch (err) {
      showToast(err.message, 'error');
      btn.disabled = false; btn.textContent = 'Save Branding';
    }
  });
  document.body.appendChild(b);
}

function getOverdueUnacceptedOrders() {
  const timeoutMins = Math.max(1, Math.min(60, Math.round(Number(platformSettings.restaurantAcceptTimeoutMins ?? 5))));
  const now = Date.now();
  const restById = new Map(restaurants.map((r) => [r.restaurantId, r]));
  return adminOrders
    .filter((o) => o.orderStatus === 'PLACED')
    .map((o) => {
      const createdMs = Date.parse(o.createdAt || '');
      const elapsedMins = Number.isFinite(createdMs) ? Math.floor((now - createdMs) / 60000) : 0;
      const rest = restById.get(o.restaurantId);
      return { ...o, elapsedMins, restaurantPhone: rest?.phone || '' };
    })
    .filter((o) => o.elapsedMins >= timeoutMins);
}

function renderShopLocationWarningBannerHtml() {
  const legacyRewaRests = restaurants.filter((r) => isDefaultLegacyRewaCoords(r.lat, r.lng, r.locationVerified === true));
  const missingLocRests = restaurants.filter((r) => parseOptionalCoord(r.lat, -90, 90) === null || parseOptionalCoord(r.lng, -180, 180) === null);
  if (!legacyRewaRests.length && !missingLocRests.length) return '';
  return `
    <div class="card" style="background:var(--danger-bg);border:2px solid var(--danger);margin-bottom:14px">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
        <strong style="color:var(--danger)">&#9888; Shop GPS Location Warning</strong>
        ${activeTab !== 'restaurants' ? '<button class="btn btn-sm btn-danger" data-goto-rests="1">Fix Shop GPS Now</button>' : ''}
      </div>
      ${legacyRewaRests.length ? `<div style="font-size:0.86rem;margin-top:4px"><strong>${legacyRewaRests.length}</strong> restaurant(s) abhi bhi purane default Rewa coordinate (24.5385, 81.3070) par hain: <strong>${escapeHtml(legacyRewaRests.map((r) => r.name).join(', '))}</strong>. Isse galat ~17 km distance surcharge lag sakta hai — <strong>Shop Location</strong> par click karke asli GPS set karein.</div>` : ''}
      ${missingLocRests.length ? `<div style="font-size:0.84rem;margin-top:4px"><strong>${missingLocRests.length}</strong> restaurant(s) ka shop GPS abhi set nahi hai: <strong>${escapeHtml(missingLocRests.map((r) => r.name).join(', '))}</strong>.</div>` : ''}
    </div>`;
}

function renderSlaAlertBannerHtml() {
  const overdue = getOverdueUnacceptedOrders();
  if (!overdue.length) return '';
  const limit = Math.max(1, Math.round(Number(platformSettings.restaurantAcceptTimeoutMins ?? 5)));
  return `
    <div class="card" style="background:var(--danger-bg);border:2px solid var(--danger);margin-bottom:14px">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px">
        <strong style="color:var(--danger)">&#9888; Unaccepted Order SLA Alert (${overdue.length}) — Over ${limit} min(s)</strong>
        <button class="btn btn-sm btn-danger" id="btn-run-sla-check">Trigger Alert &amp; Push Now</button>
      </div>
      <div style="display:flex;flex-direction:column;gap:6px">
        ${overdue.map((o) => {
          const tel = sanitizeTelHref(o.restaurantPhone);
          return `<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;background:#FFF;padding:8px 10px;border-radius:8px;font-size:0.86rem">
            <span><strong>#${escapeHtml(o.orderId)}</strong> — ${escapeHtml(o.restaurantName)} (<strong>${o.elapsedMins}m</strong> waiting)</span>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              ${tel ? `<a class="btn btn-sm btn-secondary" href="${escapeHtml(tel)}">&#128222; Call Restaurant</a>` : ''}
              <button class="btn btn-sm btn-outline" data-goto-orders="1">View in Orders</button>
            </div>
          </div>`;
        }).join('')}
      </div>
    </div>`;
}

async function fetchDailyReport(dateStr = dailyReportDate) {
  dailyReportDate = dateStr || todayIstStr();
  dailyReportLoading = true;
  render();
  try {
    const res = await workerApi('/api/admin/reports/daily', { date: dailyReportDate });
    dailyReportData = res.report || null;
  } catch (err) {
    showToast(err.message || 'Could not load daily report', 'error');
  } finally {
    dailyReportLoading = false;
    render();
  }
}

function render(mismatchInfo = null) {
  const root = document.getElementById('admin-root');
  if (!root) return;
  if (!session) {
    renderStaffLoginCard(
      root,
      'Swadzy Super Admin V4.0 Login',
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

  const errBanner = listenError ? `<div class="card" style="background:var(--danger-bg);color:var(--danger);margin-bottom:12px">${escapeHtml(listenError)}</div>` : '';
  const gmv = adminOrders.reduce((s, o) => s + Number(o.grossTotalPaise ?? o.totalPaise ?? 0), 0);
  const platformRev = adminOrders.filter((o) => o.orderStatus !== 'CANCELLED' && o.orderStatus !== 'REJECTED')
    .reduce((s, o) => s + Number(o.platformRevenuePaise ?? (Number(o.marginPaise || 0) + Number(o.commissionPaise || 0) + Number(o.platformFeePaise || 0))), 0);
  const pendingOrders = adminOrders.filter((o) => !['DELIVERED', 'CANCELLED', 'REJECTED'].includes(o.orderStatus)).length;
  const completedOrders = adminOrders.filter((o) => o.orderStatus === 'DELIVERED').length;
  const cancelledOrders = adminOrders.filter((o) => ['CANCELLED', 'REJECTED'].includes(o.orderStatus)).length;
  const readyCount = adminOrders.filter((o) => o.orderStatus === 'READY_FOR_PICKUP').length;

  if (activeTab === 'overview') {
    root.innerHTML = `
      ${errBanner}
      ${renderShopLocationWarningBannerHtml()}
      ${renderSlaAlertBannerHtml()}
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:14px">
        <h2 style="margin:0">Business Overview</h2>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-sm btn-outline" id="btn-check-sla-ov">Check Unaccepted Orders</button>
          <button class="btn btn-sm btn-secondary" id="btn-sync-jobs">Sync Missing Rider Jobs (${readyCount})</button>
        </div>
      </div>
      <div class="grid-4" style="margin-bottom:14px">
        <div class="kpi-card"><div class="kpi-label">Total Orders</div><div class="kpi-value">${adminOrders.length}</div></div>
        <div class="kpi-card"><div class="kpi-label">Total Sales (GMV)</div><div class="kpi-value">${formatINR(gmv)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Platform Revenue</div><div class="kpi-value">${formatINR(platformRev)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Pending / Completed / Cancelled</div><div class="kpi-value" style="font-size:1.15rem">${pendingOrders} / ${completedOrders} / ${cancelledOrders}</div></div>
      </div>
      <div class="grid-4">
        <div class="kpi-card"><div class="kpi-label">Restaurants</div><div class="kpi-value">${restaurants.length}</div></div>
        <div class="kpi-card"><div class="kpi-label">Customers</div><div class="kpi-value">${customers.length}</div></div>
        <div class="kpi-card"><div class="kpi-label">Riders</div><div class="kpi-value">${riders.length}</div></div>
        <div class="kpi-card"><div class="kpi-label">Open Support Tickets</div><div class="kpi-value">${supportTickets.filter((t) => t.status !== 'resolved').length}</div></div>
      </div>`;
    const bindSlaCheck = (btn) => btn?.addEventListener('click', async (e) => {
      const b = e.currentTarget; const orig = b.textContent; b.disabled = true; b.textContent = 'Checking...';
      try {
        const res = await workerApi('/api/admin/alerts/check-unaccepted', {});
        showToast(res.alertedCount ? `Alerted ${res.alertedCount} unaccepted order(s)!` : `All orders within ${res.timeoutMins}m SLA.`, res.alertedCount ? 'warning' : 'success');
      } catch (err) { showToast(err.message, 'error'); }
      finally { b.disabled = false; b.textContent = orig; }
    });
    bindSlaCheck(root.querySelector('#btn-check-sla-ov'));
    bindSlaCheck(root.querySelector('#btn-run-sla-check'));
    root.querySelectorAll('[data-goto-rests]').forEach((b) => b.addEventListener('click', () => {
      activeTab = 'restaurants';
      document.querySelectorAll('[data-atab]').forEach((x) => x.classList.toggle('active', x.dataset.atab === 'restaurants'));
      render();
    }));
    root.querySelectorAll('[data-goto-orders]').forEach((b) => b.addEventListener('click', () => {
      activeTab = 'orders';
      document.querySelectorAll('[data-atab]').forEach((x) => x.classList.toggle('active', x.dataset.atab === 'orders'));
      render();
    }));
    root.querySelector('#btn-sync-jobs').addEventListener('click', async (e) => {
      const btn = e.currentTarget; btn.disabled = true; btn.textContent = 'Syncing...';
      try { const res = await workerApi('/api/admin/sync-rider-jobs', {}); showToast(`Synced ${res.syncedCount} rider job(s)!`, 'success'); }
      catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = `Sync Missing Rider Jobs (${readyCount})`; }
    });
  } else if (activeTab === 'restaurants') {
    const legacyRewaRests = restaurants.filter((r) => isDefaultLegacyRewaCoords(r.lat, r.lng, r.locationVerified === true));
    const missingLocRests = restaurants.filter((r) => parseOptionalCoord(r.lat, -90, 90) === null || parseOptionalCoord(r.lng, -180, 180) === null);
    const locWarnBanner = (legacyRewaRests.length || missingLocRests.length) ? `
      <div class="card" style="background:var(--danger-bg);border:2px solid var(--danger);margin-bottom:14px">
        <strong style="color:var(--danger)">&#9888; Shop GPS Location Warning</strong>
        ${legacyRewaRests.length ? `<div style="font-size:0.86rem;margin-top:4px"><strong>${legacyRewaRests.length}</strong> restaurant(s) abhi bhi purane default Rewa coordinate (24.5385, 81.3070) par hain (${escapeHtml(legacyRewaRests.map((r) => r.name).join(', '))}). Isse galat 17 km distance surcharge lag sakta hai — har row par <strong>Shop Location</strong> dabakar asli shop GPS set karein.</div>` : ''}
        ${missingLocRests.length ? `<div style="font-size:0.84rem;margin-top:4px"><strong>${missingLocRests.length}</strong> restaurant(s) ka shop GPS abhi set nahi hai (${escapeHtml(missingLocRests.map((r) => r.name).join(', '))}).</div>` : ''}
      </div>` : '';

    const pendingRests = restaurants.filter((r) => r.approvalStatus === 'pending');
    const pendingRestHtml = pendingRests.length ? `
      <div class="card" style="background:var(--warning-bg);border:2px solid var(--warning);margin-bottom:14px">
        <h3 style="margin:0 0 8px">Pending Restaurant KYC Verifications (${pendingRests.length})</h3>
        ${pendingRests.map((r) => `
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;background:#FFF;padding:10px;border-radius:10px;margin-bottom:6px;font-size:0.86rem">
            <div>
              <strong>${escapeHtml(r.name)}</strong> (${escapeHtml(r.city || '-')}) • Owner: ${escapeHtml(r.ownerName || '-')} • ${escapeHtml(r.phone || '-')}<br/>
              FSSAI: <code>${escapeHtml(r.kycDocs?.fssaiNumber || '-')}</code> ${r.kycDocs?.gstin ? `• GSTIN: <code>${escapeHtml(r.kycDocs.gstin)}</code>` : ''}
              ${r.kycDocs?.fssaiDocUrl ? ` • <a href="${escapeHtml(r.kycDocs.fssaiDocUrl)}" target="_blank" rel="noopener" style="color:var(--info);text-decoration:underline">View FSSAI Doc</a>` : ''}
              ${r.kycDocs?.idProofUrl ? ` • <a href="${escapeHtml(r.kycDocs.idProofUrl)}" target="_blank" rel="noopener" style="color:var(--info);text-decoration:underline">View ID</a>` : ''}
            </div>
            <div style="display:flex;gap:6px">
              <button class="btn btn-sm btn-success" data-rkyc="${escapeHtml(r.restaurantId)}" data-dec="APPROVE">Approve KYC</button>
              <button class="btn btn-sm btn-danger" data-rkyc="${escapeHtml(r.restaurantId)}" data-dec="REJECT">Reject</button>
            </div>
          </div>`).join('')}
      </div>` : '';
    root.innerHTML = `
      ${errBanner}
      ${pendingRestHtml}
      ${locWarnBanner}
      <h2 style="margin-top:0">Restaurants &amp; Partner Controls (${restaurants.length})</h2>
      <form class="card" id="adm-rest-form" style="margin-bottom:16px">
        <h3 style="margin-top:0">Onboard New Restaurant</h3>
        <div class="grid-3">
          <div class="form-group"><label>Restaurant Name *</label><input class="input" name="name" required /></div>
          <div class="form-group"><label>Address *</label><input class="input" name="address" required /></div>
          <div class="form-group"><label>Cuisines *</label><input class="input" name="cuisines" required placeholder="North Indian, Pizza" /></div>
        </div>
        <div class="grid-3">
          <div class="form-group"><label>Login Email *</label><input class="input" name="email" type="email" required /></div>
          <div class="form-group"><label>Password (8+ chars) *</label><input class="input" name="password" type="password" minlength="8" required /></div>
          <div class="form-group"><label>Phone</label><input class="input" name="phone" /></div>
        </div>
        <div class="grid-4">
          <div class="form-group"><label>City</label><input class="input" name="city" placeholder="City name" /></div>
          <div class="form-group"><label>Commission (%)</label><input class="input" name="commissionPct" type="number" step="0.5" value="15" /></div>
          <div class="form-group"><label>Markup (%)</label><input class="input" name="markupPct" type="number" step="0.5" value="10" /></div>
          <div class="form-group"><label>Radius (km, 0 = no limit)</label><input class="input" name="deliveryRadiusKm" type="number" min="0" max="50" value="0" /></div>
        </div>
        <div class="grid-2">
          <div class="form-group"><label>Banner Image URL (optional)</label><input class="input" name="bannerUrl" placeholder="https://... or /assets/..." /></div>
          <div class="form-group"><label>Logo Image URL (optional)</label><input class="input" name="logoUrl" placeholder="https://... or /assets/..." /></div>
        </div>
        <div class="form-group" style="background:var(--bg-subtle);padding:10px 12px;border-radius:10px">
          <label style="margin-bottom:6px">Shop GPS Location (Optional — Never Defaults to Rewa)</label>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-adm-new-shop-gps">Use this phone's GPS as shop location</button>
            <span id="adm-new-gps-status" style="font-size:0.8rem;color:var(--text-secondary)">${newRestGpsDraft ? `Captured: ${newRestGpsDraft.lat.toFixed(5)}, ${newRestGpsDraft.lng.toFixed(5)} (±${newRestGpsDraft.accuracyMeters}m)` : 'Not captured yet'}</span>
            ${newRestGpsDraft ? '<button type="button" class="btn btn-outline btn-sm" id="btn-adm-clear-new-gps">Clear</button>' : ''}
          </div>
          <div class="tracking-map-box" id="adm-new-shop-map" style="height:170px;display:${newRestGpsDraft ? 'block' : 'none'}"><div class="map-fallback-note">Loading map preview...</div></div>
          ${newRestGpsDraft ? '<label style="display:flex;align-items:center;gap:6px;margin-top:6px;font-size:0.84rem;cursor:pointer"><input type="checkbox" id="chk-confirm-new-shop-gps" checked /> Confirm this map pin as the shop location</label>' : ''}
        </div>
        <button class="btn btn-primary" type="submit" id="btn-add-r">+ Create Restaurant &amp; Login</button>
      </form>
      <div class="card" style="margin-bottom:16px">
        <h3 style="margin-top:0">Staff Password Reset / Disable Account</h3>
        <form id="adm-reset-form" style="display:flex;gap:8px;flex-wrap:wrap">
          <input class="input" name="email" type="email" required placeholder="Staff email" style="flex:1;min-width:180px" />
          <input class="input" name="newPassword" type="password" minlength="8" placeholder="New password (optional)" style="flex:1;min-width:180px" />
          <select class="select" name="disabled" style="width:auto"><option value="false">Keep Active</option><option value="true">Disable Account</option></select>
          <button class="btn btn-secondary" type="submit">Update &amp; Revoke Sessions</button>
        </form>
      </div>
      <div style="margin-bottom:10px"><input class="input" id="adm-rest-search" type="search" placeholder="Search restaurants by name, email, or city..." value="${escapeHtml(adminRestSearch)}" /></div>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Restaurant</th><th>Comm / Markup</th><th>Approval</th><th>Status</th><th>Actions</th></tr></thead><tbody>
        ${restaurants.filter((r) => !adminRestSearch.trim() || `${r.name} ${r.loginEmail || ''} ${r.city || ''}`.toLowerCase().includes(adminRestSearch.trim().toLowerCase())).map((r) => {
          const rLat = parseOptionalCoord(r.lat, -90, 90);
          const rLng = parseOptionalCoord(r.lng, -180, 180);
          const rDefaultRewa = isDefaultLegacyRewaCoords(rLat, rLng, r.locationVerified === true);
          const rNoLoc = rLat === null || rLng === null;
          return `<tr>
          <td><strong>${escapeHtml(r.name)}</strong> ${r.featured ? '<span class="badge badge-warning">Featured</span>' : ''} ${rDefaultRewa ? '<span class="badge badge-danger">Default Rewa GPS!</span>' : (rNoLoc ? '<span class="badge badge-warning">No Shop GPS</span>' : '')}<br/><span style="font-size:0.78rem;color:var(--text-secondary)">${escapeHtml(r.loginEmail || '-')} • ${escapeHtml(r.city || '-')} • Radius: ${Number(r.deliveryRadiusKm) > 0 ? `${r.deliveryRadiusKm} km` : 'No limit'}</span></td>
          <td>${((r.commissionBps ?? 1500) / 100).toFixed(1)}% / ${r.markupEnabled ? `${((r.markupBps ?? 1000) / 100).toFixed(1)}%` : '0%'}</td>
          <td><span class="badge ${r.suspended ? 'badge-danger' : 'badge-success'}">${r.suspended ? 'Suspended' : escapeHtml(r.approvalStatus || 'approved')}</span></td>
          <td><span class="badge ${r.isOpen ? 'badge-success' : 'badge-danger'}">${r.isOpen ? 'Open' : 'Closed'}</span></td>
          <td style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn btn-sm ${(rDefaultRewa || rNoLoc) ? 'btn-danger' : 'btn-outline'}" data-rloc="${escapeHtml(r.restaurantId)}">Shop Location</button>
            <button class="btn btn-sm btn-secondary" data-rbrand="${escapeHtml(r.restaurantId)}">Banner/Logo</button>
            <button class="btn btn-sm btn-outline" data-rtog="${escapeHtml(r.restaurantId)}" data-open="${r.isOpen ? '0' : '1'}">${r.isOpen ? 'Close' : 'Open'}</button>
            <button class="btn btn-sm btn-secondary" data-rmark="${escapeHtml(r.restaurantId)}" data-mk="${r.markupEnabled ? '0' : '1'}">${r.markupEnabled ? '0% Mk' : '10% Mk'}</button>
            <button class="btn btn-sm btn-outline" data-rfeat="${escapeHtml(r.restaurantId)}" data-f="${r.featured ? '0' : '1'}">${r.featured ? 'Unfeature' : 'Feature'}</button>
            <button class="btn btn-sm ${r.suspended ? 'btn-success' : 'btn-danger'}" data-rsus="${escapeHtml(r.restaurantId)}" data-s="${r.suspended ? '0' : '1'}">${r.suspended ? 'Reactivate' : 'Suspend'}</button>
          </td>
        </tr>`;
        }).join('')}
      </tbody></table></div>`;

    if (newRestGpsDraft) {
      renderShopLocationPreviewMap('adm-new-shop-map', {
        lat: newRestGpsDraft.lat, lng: newRestGpsDraft.lng, name: 'New Shop Pin', accuracyMeters: newRestGpsDraft.accuracyMeters
      });
    }
    // BUG-5 FIX: Update GPS status & map preview in-place without re-rendering #adm-rest-form (preserves all typed inputs!)
    const updateNewShopGpsUiInPlace = () => {
      const stEl = root.querySelector('#adm-new-gps-status');
      const mapEl = root.querySelector('#adm-new-shop-map');
      let clrBtn = root.querySelector('#btn-adm-clear-new-gps');
      let chkWrap = root.querySelector('#adm-new-gps-confirm-wrap');
      if (newRestGpsDraft) {
        if (stEl) stEl.textContent = `Captured: ${newRestGpsDraft.lat.toFixed(5)}, ${newRestGpsDraft.lng.toFixed(5)} (±${newRestGpsDraft.accuracyMeters}m)`;
        if (mapEl) {
          mapEl.style.display = 'block';
          renderShopLocationPreviewMap('adm-new-shop-map', {
            lat: newRestGpsDraft.lat, lng: newRestGpsDraft.lng, name: 'New Shop Pin', accuracyMeters: newRestGpsDraft.accuracyMeters
          });
        }
        if (!clrBtn && stEl?.parentElement) {
          clrBtn = document.createElement('button');
          clrBtn.type = 'button'; clrBtn.id = 'btn-adm-clear-new-gps'; clrBtn.className = 'btn btn-outline btn-sm'; clrBtn.textContent = 'Clear';
          clrBtn.addEventListener('click', () => { newRestGpsDraft = null; updateNewShopGpsUiInPlace(); });
          stEl.parentElement.appendChild(clrBtn);
        }
        if (!chkWrap && mapEl?.parentElement) {
          chkWrap = document.createElement('label');
          chkWrap.id = 'adm-new-gps-confirm-wrap';
          chkWrap.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:6px;font-size:0.84rem;cursor:pointer';
          chkWrap.innerHTML = '<input type="checkbox" id="chk-confirm-new-shop-gps" checked /> Confirm this map pin as the shop location';
          mapEl.parentElement.appendChild(chkWrap);
        }
      } else {
        if (stEl) stEl.textContent = 'Not captured yet';
        if (mapEl) { mapEl.style.display = 'none'; mapEl.innerHTML = ''; }
        clrBtn?.remove();
        chkWrap?.remove();
      }
    };
    root.querySelector('#btn-adm-new-shop-gps')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget; const orig = btn.textContent;
      btn.disabled = true; btn.textContent = 'Locating Phone GPS...';
      try {
        const pos = await requestBrowserGps();
        const acc = evaluateGpsAccuracy(pos.accuracyMeters);
        newRestGpsDraft = { lat: pos.lat, lng: pos.lng, accuracyMeters: acc.accuracyMeters };
        showToast(acc.isLowAccuracy ? acc.warningMessage : `Shop GPS captured (±${acc.accuracyMeters}m)`, acc.isLowAccuracy ? 'error' : 'success');
        updateNewShopGpsUiInPlace();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.disabled = false; btn.textContent = orig;
      }
    });
    root.querySelector('#btn-adm-clear-new-gps')?.addEventListener('click', () => { newRestGpsDraft = null; updateNewShopGpsUiInPlace(); });
    root.querySelector('#adm-rest-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-add-r');
      const useCapturedGps = Boolean(newRestGpsDraft && root.querySelector('#chk-confirm-new-shop-gps')?.checked);
      btn.disabled = true; btn.textContent = 'Creating...';
      try {
        await workerApi('/api/admin/restaurants', {
          name: f.name.value, address: f.address.value, email: f.email.value, password: f.password.value,
          cuisines: f.cuisines.value, phone: f.phone.value, city: f.city.value,
          commissionBps: Math.round(Number(f.commissionPct.value || 15) * 100),
          markupBps: Math.round(Number(f.markupPct.value || 10) * 100),
          deliveryRadiusKm: Math.max(0, Number(f.deliveryRadiusKm.value || 0)),
          lat: useCapturedGps ? newRestGpsDraft.lat : null,
          lng: useCapturedGps ? newRestGpsDraft.lng : null,
          locationAccuracyMeters: useCapturedGps ? newRestGpsDraft.accuracyMeters : null,
          bannerUrl: f.bannerUrl.value.trim(),
          logoUrl: f.logoUrl.value.trim()
        });
        newRestGpsDraft = null;
        f.reset(); showToast('Restaurant created!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = '+ Create Restaurant & Login'; }
    });
    root.querySelector('#adm-reset-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target;
      if (!(await confirmDialog('Update Staff Credentials?', `Revoke active sessions for ${f.email.value}?`, 'Confirm Update'))) return;
      try {
        await workerApi('/api/admin/staff/reset', { email: f.email.value, newPassword: f.newPassword.value || undefined, disabled: f.disabled.value === 'true' });
        f.reset(); showToast('Updated & old sessions revoked!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    });
    root.querySelector('#adm-rest-search')?.addEventListener('input', (e) => { adminRestSearch = e.target.value; render(); const el = root.querySelector('#adm-rest-search'); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } });
    root.querySelectorAll('[data-rloc]').forEach((b) => b.addEventListener('click', () => {
      const r = restaurants.find((x) => x.restaurantId === b.dataset.rloc);
      if (r) openRestaurantLocationModal(r);
    }));
    root.querySelectorAll('[data-rbrand]').forEach((b) => b.addEventListener('click', () => {
      const r = restaurants.find((x) => x.restaurantId === b.dataset.rbrand);
      if (r) openRestaurantBrandingModal(r);
    }));
    root.querySelectorAll('[data-rtog]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try { await workerApi('/api/admin/restaurant/update', { restaurantId: b.dataset.rtog, isOpen: b.dataset.open === '1' }); showToast('Updated', 'success'); scheduleRender(true); }
      catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
    root.querySelectorAll('[data-rmark]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        const res = await workerApi('/api/admin/restaurant/update', { restaurantId: b.dataset.rmark, markupEnabled: b.dataset.mk === '1' });
        showToast(`Markup updated (${res.repricedItems || 0} dish price(s) synced)!`, 'success');
        scheduleRender(true);
      } catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
    root.querySelectorAll('[data-rfeat]').forEach((b) => b.addEventListener('click', async () => {
      if (b.disabled) return; b.disabled = true;
      try { await workerApi('/api/admin/restaurant/update', { restaurantId: b.dataset.rfeat, featured: b.dataset.f === '1' }); showToast('Featured updated', 'success'); scheduleRender(true); }
      catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
    root.querySelectorAll('[data-rkyc]').forEach((b) => b.addEventListener('click', async () => {
      if (b.disabled) return;
      const dec = b.dataset.dec;
      const note = dec === 'REJECT' ? (prompt('Enter rejection note for restaurant:') || 'Documents incomplete') : 'Verified by Admin';
      b.disabled = true;
      try {
        await workerApi('/api/admin/restaurant/verify', { restaurantId: b.dataset.rkyc, decision: dec, note });
        showToast(dec === 'APPROVE' ? 'Restaurant approved & notified!' : 'Restaurant KYC rejected.', 'info');
      } catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
    root.querySelectorAll('[data-rsus]').forEach((b) => b.addEventListener('click', async () => {
      if (b.disabled) return;
      const sus = b.dataset.s === '1';
      if (!(await confirmDialog(sus ? 'Suspend Restaurant?' : 'Reactivate Restaurant?', 'Confirm this status change.', sus ? 'Suspend' : 'Reactivate'))) return;
      b.disabled = true;
      try { await workerApi('/api/admin/restaurant/update', { restaurantId: b.dataset.rsus, suspended: sus, approvalStatus: sus ? 'suspended' : 'approved' }); showToast('Status updated', 'info'); scheduleRender(true); }
      catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
  } else if (activeTab === 'riders') {
    const pendingRiders = riders.filter((r) => r.approvalStatus === 'pending');
    const pendingRidersHtml = pendingRiders.length ? `
      <div class="card" style="background:var(--warning-bg);border:2px solid var(--warning);margin-bottom:14px">
        <h3 style="margin:0 0 8px">Pending Delivery Partner KYC Verifications (${pendingRiders.length})</h3>
        ${pendingRiders.map((r) => `
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;background:#FFF;padding:10px;border-radius:10px;margin-bottom:6px;font-size:0.86rem">
            <div>
              <strong>${escapeHtml(r.name)}</strong> (${escapeHtml(r.vehicle || '-')}) • ${escapeHtml(r.phone || '-')} • ${escapeHtml(r.city || '-')}<br/>
              License/ID: <code>${escapeHtml(r.kycDocs?.licenseNumber || '-')}</code>
              ${r.kycDocs?.licenseDocUrl ? ` • <a href="${escapeHtml(r.kycDocs.licenseDocUrl)}" target="_blank" rel="noopener" style="color:var(--info);text-decoration:underline">View License</a>` : ''}
              ${r.kycDocs?.idProofUrl ? ` • <a href="${escapeHtml(r.kycDocs.idProofUrl)}" target="_blank" rel="noopener" style="color:var(--info);text-decoration:underline">View ID</a>` : ''}
            </div>
            <div style="display:flex;gap:6px">
              <button class="btn btn-sm btn-success" data-ridkyc="${escapeHtml(r.riderUid)}" data-dec="APPROVE">Approve KYC</button>
              <button class="btn btn-sm btn-danger" data-ridkyc="${escapeHtml(r.riderUid)}" data-dec="REJECT">Reject</button>
            </div>
          </div>`).join('')}
      </div>` : '';
    root.innerHTML = `
      ${errBanner}
      ${pendingRidersHtml}
      <h2 style="margin-top:0">Delivery Partners, KYC, COD &amp; Payouts (${riders.length})</h2>
      <form class="card" id="adm-rider-form" style="margin-bottom:16px">
        <h3 style="margin-top:0">Create Rider Account</h3>
        <div class="grid-3">
          <div class="form-group"><label>Name *</label><input class="input" name="name" required /></div>
          <div class="form-group"><label>Phone</label><input class="input" name="phone" /></div>
          <div class="form-group"><label>Vehicle</label><input class="input" name="vehicle" placeholder="MP-17-..." /></div>
        </div>
        <div class="grid-2">
          <div class="form-group"><label>Login Email *</label><input class="input" name="email" type="email" required /></div>
          <div class="form-group"><label>Password (8+ chars) *</label><input class="input" name="password" type="password" minlength="8" required /></div>
        </div>
        <button class="btn btn-primary" type="submit" id="btn-add-rider">+ Create Rider</button>
      </form>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Rider</th><th>Status</th><th>Done / Rej</th><th>Earnings</th><th>COD Holding</th><th>Actions</th></tr></thead><tbody>
        ${riders.map((r) => `<tr>
          <td><strong>${escapeHtml(r.name)}</strong><br/><span style="font-size:0.78rem;color:var(--text-secondary)">${escapeHtml(r.email || '')} • ${escapeHtml(r.vehicle || '')}</span></td>
          <td><span class="badge ${r.suspended ? 'badge-danger' : (r.availability ? 'badge-success' : 'badge-warning')}">${r.suspended ? 'Suspended' : (r.availability ? 'Online' : 'Offline')}</span></td>
          <td>${r.completedDeliveries || 0} / ${r.rejectedCount || 0}</td>
          <td>${formatINR(r.totalEarningsPaise || 0)}</td>
          <td><strong>${formatINR(r.codHoldingPaise || 0)}</strong></td>
          <td style="display:flex;gap:6px;flex-wrap:wrap">
            ${(r.codHoldingPaise || 0) > 0 ? `<button class="btn btn-sm btn-secondary" data-codrec="${escapeHtml(r.riderUid)}" data-amt="${r.codHoldingPaise}">Settle COD</button>` : ''}
            ${Math.max(0, Number(r.totalEarningsPaise || 0) - Number(r.paidOutPaise || 0)) >= 100 ? `<button class="btn btn-sm btn-success" data-rpayout="${escapeHtml(r.riderUid)}" data-pamt="${Math.max(0, Number(r.totalEarningsPaise || 0) - Number(r.paidOutPaise || 0))}">Pay ${formatINR(Math.max(0, Number(r.totalEarningsPaise || 0) - Number(r.paidOutPaise || 0)))}</button>` : ''}
            <button class="btn btn-sm btn-outline" data-inc="${escapeHtml(r.riderUid)}">+₹50 Bonus</button>
            <button class="btn btn-sm ${r.suspended ? 'btn-success' : 'btn-danger'}" data-ridsus="${escapeHtml(r.riderUid)}" data-s="${r.suspended ? '0' : '1'}">${r.suspended ? 'Reactivate' : 'Suspend'}</button>
          </td>
        </tr>`).join('')}
      </tbody></table></div>`;
    root.querySelector('#adm-rider-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-add-rider');
      btn.disabled = true; btn.textContent = 'Creating...';
      try { await workerApi('/api/admin/riders', { name: f.name.value, phone: f.phone.value, vehicle: f.vehicle.value, email: f.email.value, password: f.password.value }); f.reset(); showToast('Rider created!', 'success'); }
      catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = '+ Create Rider'; }
    });
    root.querySelectorAll('[data-codrec]').forEach((b) => b.addEventListener('click', async () => {
      if (b.disabled) return;
      if (!(await confirmDialog('Reconcile Rider COD?', `Confirm rider deposited ${formatINR(Number(b.dataset.amt))} cash?`, 'Mark Settled'))) return;
      b.disabled = true;
      try { await workerApi('/api/admin/rider/cod-reconcile', { riderUid: b.dataset.codrec, amountPaise: Number(b.dataset.amt) }); showToast('COD reconciled!', 'success'); }
      catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
    root.querySelectorAll('[data-inc]').forEach((b) => b.addEventListener('click', async () => {
      if (b.disabled) return;
      if (!(await confirmDialog('Credit Rider Incentive?', 'Credit ₹50 performance incentive to this rider?', 'Credit ₹50'))) return;
      b.disabled = true;
      try { await workerApi('/api/admin/rider/incentive', { riderUid: b.dataset.inc, amountPaise: 5000, reason: 'Admin performance bonus' }); showToast('Incentive credited!', 'success'); }
      catch (err) { showToast(err.message, 'error'); }
      finally { b.disabled = false; }
    }));
    root.querySelectorAll('[data-ridkyc]').forEach((b) => b.addEventListener('click', async () => {
      if (b.disabled) return;
      const dec = b.dataset.dec;
      const note = dec === 'REJECT' ? (prompt('Enter rejection note for rider:') || 'Documents incomplete') : 'Verified by Admin';
      b.disabled = true;
      try {
        await workerApi('/api/admin/rider/verify', { riderUid: b.dataset.ridkyc, decision: dec, note });
        showToast(dec === 'APPROVE' ? 'Rider KYC approved!' : 'Rider KYC rejected.', 'info');
      } catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
    root.querySelectorAll('[data-rpayout]').forEach((b) => b.addEventListener('click', async () => {
      if (b.disabled) return;
      const amt = Number(b.dataset.pamt || 0);
      if (!(await confirmDialog('Record Rider Payout?', `Record manual bank/UPI transfer of ${formatINR(amt)} to this rider?`, 'Mark Paid'))) return;
      b.disabled = true;
      try {
        await workerApi('/api/admin/rider/payout', { riderUid: b.dataset.rpayout, amountPaise: amt, referenceNo: 'MANUAL_UPI_SETTLEMENT' });
        showToast('Rider payout recorded!', 'success');
      } catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
    root.querySelectorAll('[data-ridsus]').forEach((b) => b.addEventListener('click', async () => {
      if (b.disabled) return;
      const sus = b.dataset.s === '1';
      if (!(await confirmDialog(sus ? 'Suspend Rider?' : 'Reactivate Rider?', 'Confirm rider access change.', sus ? 'Suspend' : 'Reactivate'))) return;
      b.disabled = true;
      try { await workerApi('/api/admin/rider/update', { riderUid: b.dataset.ridsus, suspended: sus, approvalStatus: sus ? 'suspended' : 'approved' }); showToast('Rider updated', 'info'); }
      catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
  } else if (activeTab === 'customers') {
    root.innerHTML = `
      ${errBanner}
      <h2 style="margin-top:0">Customers &amp; Wallet Management (${customers.length})</h2>
      <form class="card" id="adm-wallet-form" style="margin-bottom:16px">
        <h3 style="margin-top:0">Credit / Debit Customer Wallet</h3>
        <div class="grid-3">
          <input class="input" name="customerUid" required placeholder="Customer UID" />
          <input class="input" name="amountInr" type="number" step="1" required placeholder="Amount INR (+credit / -debit)" />
          <input class="input" name="reason" required placeholder="Reason (e.g. Goodwill refund)" />
        </div>
        <button class="btn btn-primary btn-sm" style="margin-top:10px" type="submit">Update Wallet</button>
      </form>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Customer UID</th><th>Name / Email / Auth</th><th>Status</th><th>Orders</th><th>Wallet</th><th>Action</th></tr></thead><tbody>
        ${customers.length ? customers.map((c) => `<tr>
          <td><code>${escapeHtml(c.uid)}</code></td>
          <td><strong>${escapeHtml(c.fullName || c.displayName || '-')}</strong><br/><span style="font-size:0.78rem;color:var(--text-secondary)">${escapeHtml(c.email || '')} • ${escapeHtml(c.authProvider || 'email')}</span></td>
          <td><span class="badge ${c.accountStatus === 'SUSPENDED' ? 'badge-danger' : (c.accountStatus === 'PENDING_VERIFICATION' ? 'badge-warning' : 'badge-success')}">${escapeHtml(c.accountStatus || 'ACTIVE')}</span></td>
          <td>${c.orderCount || 0}</td><td><strong>${formatINR(c.walletBalancePaise || 0)}</strong></td>
          <td><button class="btn btn-sm ${c.accountStatus === 'SUSPENDED' ? 'btn-success' : 'btn-danger'}" data-custst="${escapeHtml(c.uid)}" data-next="${c.accountStatus === 'SUSPENDED' ? 'ACTIVE' : 'SUSPENDED'}">${c.accountStatus === 'SUSPENDED' ? 'Activate' : 'Suspend'}</button></td>
        </tr>`).join('') : '<tr><td colspan="6">No customer profiles recorded yet.</td></tr>'}
      </tbody></table></div>`;
    root.querySelectorAll('[data-custst]').forEach((b) => b.addEventListener('click', async () => {
      if (b.disabled) return;
      b.disabled = true;
      try {
        await workerApi('/api/admin/customer/status', { customerUid: b.dataset.custst, accountStatus: b.dataset.next });
        showToast(`Customer set to ${b.dataset.next}`, 'info');
      } catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
    root.querySelector('#adm-wallet-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target;
      if (!(await confirmDialog('Adjust Customer Wallet?', `Apply ₹${f.amountInr.value} to ${f.customerUid.value}?`, 'Confirm'))) return;
      try {
        await workerApi('/api/admin/customer/wallet-credit', { customerUid: f.customerUid.value.trim(), amountPaise: Math.round(Number(f.amountInr.value) * 100), reason: f.reason.value.trim() });
        f.reset(); showToast('Wallet updated!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    });
  } else if (activeTab === 'orders') {
    const approvedRiders = riders.filter((r) => r.approvalStatus === 'approved' && !r.suspended);
    root.innerHTML = `
      ${errBanner}
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px">
        <h2 style="margin:0">Order Monitoring, Dispatch &amp; Refunds (${adminOrders.length})</h2>
        <button class="btn btn-sm btn-secondary" id="btn-export-orders">Export Orders CSV</button>
      </div>
      <div style="margin-bottom:10px"><input class="input" id="adm-ord-search" type="search" placeholder="Search orders by Order ID, restaurant, or status..." value="${escapeHtml(adminOrderSearch)}" /></div>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Order</th><th>Restaurant</th><th>Base / Sell / Margin</th><th>Status</th><th>Manual Dispatch / Actions</th></tr></thead><tbody>
        ${adminOrders.filter((o) => !adminOrderSearch.trim() || `${o.orderId} ${o.restaurantName || ''} ${o.orderStatus || ''}`.toLowerCase().includes(adminOrderSearch.trim().toLowerCase())).map((o) => `<tr>
          <td><strong>#${escapeHtml(o.orderId)}</strong><br/><span style="font-size:0.75rem;color:var(--text-secondary)">${formatTimeAgo(o.createdAt)}</span></td>
          <td>${escapeHtml(o.restaurantName)}</td>
          <td>${formatINR(o.baseSubtotalPaise)} / ${formatINR(o.sellingSubtotalPaise)} / <strong>${formatINR(o.marginPaise)}</strong></td>
          <td><span class="badge ${statusBadgeClass(o.orderStatus)}">${escapeHtml(STATUS_LABELS[o.orderStatus] || o.orderStatus)}</span><br/><span style="font-size:0.75rem">${escapeHtml(o.paymentStatus || '')}</span></td>
          <td style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            ${['READY_FOR_PICKUP', 'RIDER_ASSIGNED'].includes(o.orderStatus) && approvedRiders.length ? `
              <select class="select" id="assign-${escapeHtml(o.orderId)}" style="width:auto;min-height:32px;padding:2px 6px;font-size:0.8rem">
                ${approvedRiders.map((r) => `<option value="${escapeHtml(r.riderUid)}" ${o.assignedRiderUid === r.riderUid ? 'selected' : ''}>${escapeHtml(r.name)}</option>`).join('')}
              </select>
              <button class="btn btn-sm btn-secondary" data-assign="${escapeHtml(o.orderId)}">Assign</button>` : ''}
            ${!['DELIVERED', 'CANCELLED', 'REJECTED'].includes(o.orderStatus) ? `<button class="btn btn-sm btn-danger" data-acancel="${escapeHtml(o.orderId)}">Cancel</button>` : ''}
            ${(['DELIVERED', 'CANCELLED', 'REJECTED'].includes(o.orderStatus) && o.paymentStatus !== 'REFUNDED' && (['PAID', 'COD_COLLECTED'].includes(o.paymentStatus) || (Number(o.walletUsedPaise || 0) > 0 && !o.walletRefunded))) ? `<button class="btn btn-sm btn-outline" data-refund="${escapeHtml(o.orderId)}">Refund Wallet</button>` : ''}
          </td>
        </tr>`).join('')}
      </tbody></table></div>`;
    root.querySelector('#adm-ord-search')?.addEventListener('input', (e) => { adminOrderSearch = e.target.value; render(); const el = root.querySelector('#adm-ord-search'); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } });
    root.querySelector('#btn-export-orders').addEventListener('click', () => {
      exportRowsToCsv('swadzy_v4_orders.csv', ['OrderId', 'Restaurant', 'Status', 'Payment', 'Total INR', 'Margin INR', 'CreatedAt'],
        adminOrders.map((o) => [o.orderId, o.restaurantName, o.orderStatus, o.paymentStatus, ((o.grossTotalPaise ?? o.totalPaise ?? 0) / 100).toFixed(2), ((o.marginPaise || 0) / 100).toFixed(2), o.createdAt]));
    });
    root.querySelectorAll('[data-assign]').forEach((b) => b.addEventListener('click', async () => {
      if (b.disabled) return;
      const sel = document.getElementById(`assign-${b.dataset.assign}`);
      if (!sel) return;
      b.disabled = true;
      try { await workerApi('/api/admin/rider/assign', { orderId: b.dataset.assign, riderUid: sel.value }); showToast('Rider assigned!', 'success'); }
      catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
    root.querySelectorAll('[data-acancel]').forEach((b) => b.addEventListener('click', async () => {
      if (b.disabled) return;
      if (!(await confirmDialog('Cancel Order?', `Force-cancel order #${b.dataset.acancel}?`, 'Cancel Order'))) return;
      b.disabled = true;
      try { await workerApi('/api/orders/cancel', { orderId: b.dataset.acancel, reason: 'Cancelled by Super Admin' }); showToast('Order cancelled', 'info'); }
      catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
    root.querySelectorAll('[data-refund]').forEach((b) => b.addEventListener('click', async () => {
      if (b.disabled) return;
      if (!(await confirmDialog('Issue Wallet Refund?', `Refund full order amount for #${b.dataset.refund} to customer wallet?`, 'Issue Refund'))) return;
      b.disabled = true;
      try { await workerApi('/api/admin/refunds/create', { orderId: b.dataset.refund, mode: 'WALLET', reason: 'Admin refund' }); showToast('Refund credited to customer wallet!', 'success'); }
      catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
  } else if (activeTab === 'finance') {
    const now = Date.now();
    const sumSince = (msAgo) => adminOrders
      .filter((o) => o.orderStatus === 'DELIVERED' && (now - Date.parse(o.createdAt || '')) <= msAgo)
      .reduce((s, o) => s + Number(o.grossTotalPaise ?? o.totalPaise ?? 0), 0);
    const dr = dailyReportData;
    const ds = dr?.summary;
    root.innerHTML = `
      ${errBanner}
      <h2 style="margin-top:0">Daily Financial Report, Settlements &amp; Ledger</h2>

      <div class="card" style="margin-bottom:18px;border:1.5px solid var(--brand-orange)">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px">
          <div>
            <h3 style="margin:0">Daily Report (IST) — Sales, Commission, Rider Cash &amp; Restaurant Payouts</h3>
            <span style="font-size:0.78rem;color:var(--text-secondary)">Server-calculated integer paise report for selected IST calendar date.</span>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <input type="date" class="input" id="daily-report-date" value="${escapeHtml(dailyReportDate)}" style="width:auto;min-height:36px;padding:4px 10px" />
            <button class="btn btn-sm btn-primary" id="btn-load-daily" ${dailyReportLoading ? 'disabled' : ''}>${dailyReportLoading ? 'Loading...' : 'Load Report'}</button>
            ${dr ? '<button class="btn btn-sm btn-secondary" id="btn-export-daily-csv">Export CSV</button>' : ''}
          </div>
        </div>
        ${ds ? `
          <div class="grid-4" style="margin-bottom:14px">
            <div class="kpi-card"><div class="kpi-label">Delivered Sales (${ds.deliveredOrders}/${ds.totalOrders})</div><div class="kpi-value">${formatINR(ds.grossSalesPaise)}</div>${ds.refundedOrders ? `<div style="font-size:0.74rem;color:var(--danger)">Refunded: ${ds.refundedOrders} (${formatINR(ds.refundedAmountPaise || 0)})</div>` : ''}</div>
            <div class="kpi-card"><div class="kpi-label">Commission + Markup Rev</div><div class="kpi-value">${formatINR(ds.totalPlatformRevenuePaise)}</div><div style="font-size:0.74rem;color:var(--text-secondary)">Comm ${formatINR(ds.totalCommissionPaise)} • Mk ${formatINR(ds.totalMarkupMarginPaise)}</div></div>
            <div class="kpi-card"><div class="kpi-label">Rider Cash (COD Today)</div><div class="kpi-value">${formatINR(ds.totalRiderCodCollectedPaise)}</div><div style="font-size:0.74rem;color:var(--text-secondary)">Deposited ${formatINR(ds.totalRiderCodDepositedPaise)} • Holding ${formatINR(ds.totalRiderCodOutstandingPaise)}</div></div>
            <div class="kpi-card"><div class="kpi-label">Restaurant Net Payouts</div><div class="kpi-value">${formatINR(ds.totalRestaurantNetPayoutPaise)}</div><div style="font-size:0.74rem;color:var(--text-secondary)">Unsettled ${formatINR(ds.unsettledRestaurantPayoutPaise)}</div></div>
          </div>
          <h4 style="margin:12px 0 8px">Restaurant Payouts (${dr.restaurantPayouts.length})</h4>
          <div class="table-wrap" style="margin-bottom:14px"><table class="data-table"><thead><tr><th>Restaurant</th><th>Delivered</th><th>Base Sales</th><th>Commission</th><th>Markup</th><th>Net Payout</th><th>Unsettled</th></tr></thead><tbody>
            ${dr.restaurantPayouts.length ? dr.restaurantPayouts.map((rp) => `<tr>
              <td><strong>${escapeHtml(rp.restaurantName)}</strong></td><td>${rp.deliveredOrders}</td>
              <td>${formatINR(rp.baseSalesPaise)}</td><td>${formatINR(rp.commissionPaise)} (${(rp.commissionBps / 100).toFixed(1)}%)</td>
              <td>${formatINR(rp.markupMarginPaise)}</td><td><strong>${formatINR(rp.netPayoutPaise)}</strong></td>
              <td>${formatINR(rp.unsettledNetPayoutPaise)}</td>
            </tr>`).join('') : '<tr><td colspan="7">No delivered restaurant orders on this date.</td></tr>'}
          </tbody></table></div>
          <h4 style="margin:12px 0 8px">Rider Cash (COD) &amp; Earnings (${dr.riderCash.length})</h4>
          <div class="table-wrap"><table class="data-table"><thead><tr><th>Rider</th><th>Delivered</th><th>COD Collected</th><th>COD Deposited</th><th>Current Cash Holding</th><th>Earnings Today</th></tr></thead><tbody>
            ${dr.riderCash.length ? dr.riderCash.map((rc) => `<tr>
              <td><strong>${escapeHtml(rc.riderName)}</strong>${rc.phone ? `<br/><span style="font-size:0.75rem;color:var(--text-secondary)">${escapeHtml(rc.phone)}</span>` : ''}</td>
              <td>${rc.deliveredOrders}</td><td>${formatINR(rc.codCollectedTodayPaise)}</td>
              <td>${formatINR(rc.codDepositedTodayPaise)}</td><td><strong>${formatINR(rc.currentCodHoldingPaise)}</strong></td>
              <td>${formatINR(rc.earningsTodayPaise)}</td>
            </tr>`).join('') : '<tr><td colspan="6">No rider COD activity on this date.</td></tr>'}
          </tbody></table></div>
        ` : `<div class="empty-state" style="padding:18px">${dailyReportLoading ? 'Calculating daily report on server...' : 'Click "Load Report" to fetch the IST financial breakdown.'}</div>`}
      </div>

      <div class="grid-3" style="margin-bottom:16px">
        <div class="kpi-card"><div class="kpi-label">Delivered Sales (24h)</div><div class="kpi-value">${formatINR(sumSince(86400000))}</div></div>
        <div class="kpi-card"><div class="kpi-label">Delivered Sales (7 Days)</div><div class="kpi-value">${formatINR(sumSince(7 * 86400000))}</div></div>
        <div class="kpi-card"><div class="kpi-label">Delivered Sales (30 Days)</div><div class="kpi-value">${formatINR(sumSince(30 * 86400000))}</div></div>
      </div>
      <div class="card" style="margin-bottom:16px">
        <h3 style="margin-top:0">Generate Restaurant Settlement</h3>
        <form id="adm-settle-form" style="display:flex;gap:8px;flex-wrap:wrap">
          <select class="select" name="restaurantId" style="flex:1;min-width:220px" required>
            ${restaurants.map((r) => `<option value="${escapeHtml(r.restaurantId)}">${escapeHtml(r.name)}</option>`).join('')}
          </select>
          <button class="btn btn-primary" type="submit">Generate Settlement Statement</button>
        </form>
      </div>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Settlement</th><th>Restaurant</th><th>Orders</th><th>Base</th><th>Commission</th><th>Net Payout</th><th>Status</th><th>Action</th></tr></thead><tbody>
        ${settlements.length ? settlements.map((s) => `<tr>
          <td><code>${escapeHtml(s.settlementId)}</code></td><td>${escapeHtml(s.restaurantName)}</td><td>${s.orderCount}</td>
          <td>${formatINR(s.baseTotalPaise)}</td><td>${formatINR(s.commissionTotalPaise)}</td><td><strong>${formatINR(s.netPayoutPaise)}</strong></td>
          <td><span class="badge ${s.status === 'PAID' ? 'badge-success' : 'badge-warning'}">${escapeHtml(s.status)}</span></td>
          <td>${s.status !== 'PAID' ? `<button class="btn btn-sm btn-success" data-spaid="${escapeHtml(s.settlementId)}">Mark Paid</button>` : 'Paid'}</td>
        </tr>`).join('') : '<tr><td colspan="8">No settlements generated yet.</td></tr>'}
      </tbody></table></div>
      <h3 style="margin-top:20px">Online Payments Log (${payments.length})</h3>
      <div class="table-wrap card" style="margin-bottom:16px"><table class="data-table"><thead><tr><th>Payment ID</th><th>Order</th><th>Gateway</th><th>Amount</th><th>Status</th><th>Time</th></tr></thead><tbody>
        ${payments.length ? payments.slice(0, 40).map((pm) => `<tr>
          <td><code>${escapeHtml(pm.paymentId)}</code></td><td><strong>#${escapeHtml(pm.orderId || '-')}</strong></td>
          <td>${escapeHtml(pm.gateway || 'RAZORPAY')}</td><td><strong>${formatINR(pm.amountPaise || 0)}</strong></td>
          <td><span class="badge ${pm.status === 'PAID' ? 'badge-success' : 'badge-warning'}">${escapeHtml(pm.status || '-')}</span></td>
          <td>${formatTimeAgo(pm.createdAt)}</td>
        </tr>`).join('') : '<tr><td colspan="6">No online payment records yet.</td></tr>'}
      </tbody></table></div>
      <h3 style="margin-top:20px">Refunds History (${refunds.length})</h3>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Refund ID</th><th>Order</th><th>Mode</th><th>Amount</th><th>Reason</th><th>Status</th><th>Time</th></tr></thead><tbody>
        ${refunds.length ? refunds.map((rf) => `<tr>
          <td><code>${escapeHtml(rf.refundId)}</code></td><td><strong>#${escapeHtml(rf.orderId)}</strong></td>
          <td>${escapeHtml(rf.mode)}</td><td><strong>${formatINR(rf.amountPaise)}</strong></td>
          <td>${escapeHtml(rf.reason || '-')}</td>
          <td><span class="badge badge-success">${escapeHtml(rf.status || 'PROCESSED')}</span></td>
          <td>${formatTimeAgo(rf.createdAt)}</td>
        </tr>`).join('') : '<tr><td colspan="7">No refunds issued yet.</td></tr>'}
      </tbody></table></div>`;
    root.querySelector('#btn-load-daily')?.addEventListener('click', () => {
      const d = root.querySelector('#daily-report-date')?.value || todayIstStr();
      fetchDailyReport(d);
    });
    root.querySelector('#btn-export-daily-csv')?.addEventListener('click', () => {
      if (!dailyReportData) return;
      const d = dailyReportData;
      const rows = [
        ['SUMMARY', d.dateIst, d.summary.deliveredOrders, (d.summary.grossSalesPaise / 100).toFixed(2), (d.summary.totalCommissionPaise / 100).toFixed(2), (d.summary.totalRiderCodCollectedPaise / 100).toFixed(2), (d.summary.totalRestaurantNetPayoutPaise / 100).toFixed(2)],
        ...d.restaurantPayouts.map((rp) => ['RESTAURANT_PAYOUT', rp.restaurantName, rp.deliveredOrders, (rp.baseSalesPaise / 100).toFixed(2), (rp.commissionPaise / 100).toFixed(2), '0.00', (rp.netPayoutPaise / 100).toFixed(2)]),
        ...d.riderCash.map((rc) => ['RIDER_CASH', rc.riderName, rc.deliveredOrders, (rc.earningsTodayPaise / 100).toFixed(2), '0.00', (rc.codCollectedTodayPaise / 100).toFixed(2), (rc.currentCodHoldingPaise / 100).toFixed(2)])
      ];
      exportRowsToCsv(`swadzy_daily_report_${d.dateIst}.csv`, ['Section', 'Entity / Date', 'Delivered Orders', 'Sales / Earnings INR', 'Commission INR', 'COD Collected INR', 'Net Payout / Cash Holding INR'], rows);
    });
    root.querySelector('#adm-settle-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      if (btn?.disabled) return;
      if (btn) { btn.disabled = true; btn.textContent = 'Generating...'; }
      try { await workerApi('/api/admin/settlements/generate', { restaurantId: e.target.restaurantId.value }); showToast('Settlement generated!', 'success'); }
      catch (err) { showToast(err.message, 'error'); }
      finally { if (btn) { btn.disabled = false; btn.textContent = 'Generate Settlement Statement'; } }
    });
    root.querySelectorAll('[data-spaid]').forEach((b) => b.addEventListener('click', async () => {
      if (b.disabled) return;
      if (!(await confirmDialog('Mark Settlement Paid?', `Confirm bank/UPI transfer completed for ${b.dataset.spaid}?`, 'Mark Paid'))) return;
      b.disabled = true;
      try { await workerApi('/api/admin/settlements/mark-paid', { settlementId: b.dataset.spaid, referenceNo: 'MANUAL_BANK_TRANSFER' }); showToast('Marked as PAID!', 'success'); }
      catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
  } else if (activeTab === 'content') {
    root.innerHTML = `
      ${errBanner}
      <h2 style="margin-top:0">Banners, Categories, Coupons, Multi-City Zones &amp; Broadcasts</h2>
      <div class="grid-2" style="margin-bottom:16px">
        <form class="card" id="adm-banner-form">
          <h3 style="margin-top:0">Homepage Banners (${banners.length})</h3>
          <div class="form-group"><input class="input" name="title" required placeholder="Banner Headline (e.g. Flat 20% OFF)" /></div>
          <div class="form-group"><input class="input" name="subtitle" placeholder="Subtitle / Promo Details" /></div>
          <button class="btn btn-primary btn-sm" type="submit">+ Save Banner</button>
          <div style="margin-top:10px">${banners.map((b) => `<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border-color)"><span><strong>${escapeHtml(b.title)}</strong></span><button type="button" class="btn btn-sm btn-danger" data-bdel="${escapeHtml(b.bannerId)}">&times;</button></div>`).join('')}</div>
        </form>
        <form class="card" id="adm-cat-form">
          <h3 style="margin-top:0">Food Categories (${categories.length})</h3>
          <div class="grid-2">
            <input class="input" name="name" required placeholder="Category (Biryani, Pizza)" />
            <input class="input" name="icon" value="🍽️" placeholder="Emoji" />
          </div>
          <button class="btn btn-primary btn-sm" style="margin-top:10px" type="submit">+ Save Category</button>
          <div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap">${categories.map((c) => `<span class="badge badge-orange">${escapeHtml(c.name)} <button type="button" style="border:none;background:none;cursor:pointer" data-cdel="${escapeHtml(c.categoryId)}">&times;</button></span>`).join('')}</div>
        </form>
      </div>
      <div class="card" style="margin-bottom:16px">
        <h3 style="margin-top:0">Coupons &amp; Offer Budgets (${coupons.length})</h3>
        <form id="adm-cpn-form" class="grid-3">
          <input class="input" name="code" required placeholder="CODE (SWADZY20)" />
          <select class="select" name="discountType"><option value="FLAT">Flat Off (INR)</option><option value="PERCENT">Percent (%)</option></select>
          <input class="input" name="discountValue" type="number" min="1" required placeholder="Value (INR or %)" />
          <input class="input" name="minOrderInr" type="number" min="0" value="199" placeholder="Min Order INR" />
          <input class="input" name="budgetInr" type="number" min="0" placeholder="Total Budget Cap INR" />
          <button class="btn btn-primary btn-sm" type="submit">+ Save Coupon</button>
        </form>
        <div class="table-wrap" style="margin-top:12px"><table class="data-table"><thead><tr><th>Code</th><th>Discount</th><th>Min</th><th>Spent / Budget</th><th>Status</th><th>Action</th></tr></thead><tbody>
          ${coupons.map((c) => `<tr>
            <td><strong>${escapeHtml(c.code)}</strong></td>
            <td>${c.discountType === 'PERCENT' ? `${c.discountValue}%` : formatINR(c.discountValue)}</td>
            <td>${formatINR(c.minimumOrderPaise)}</td>
            <td>${formatINR(c.spentPaise || 0)} / ${c.budgetPaise ? formatINR(c.budgetPaise) : 'Unlimited'}</td>
            <td><span class="badge ${c.active ? 'badge-success' : 'badge-danger'}">${c.active ? 'Active' : 'Inactive'}</span></td>
            <td style="display:flex;gap:6px"><button class="btn btn-sm btn-outline" data-ctog="${escapeHtml(c.code)}" data-active="${c.active ? '0' : '1'}">${c.active ? 'Disable' : 'Enable'}</button><button class="btn btn-sm btn-danger" data-cdelcpn="${escapeHtml(c.code)}">&times;</button></td>
          </tr>`).join('')}
        </tbody></table></div>
      </div>
      <div class="grid-2">
        <form class="card" id="adm-zone-form">
          <h3 style="margin-top:0">Multi-City &amp; Service Zones (${zones.length})</h3>
          <div class="grid-2">
            <input class="input" name="city" required placeholder="City (e.g. Rewa)" />
            <input class="input" name="zoneName" required placeholder="Zone (e.g. Govindgarh)" />
          </div>
          <button class="btn btn-secondary btn-sm" style="margin-top:10px" type="submit">+ Add Service Zone</button>
          <div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap">${zones.map((z) => `<span class="badge badge-info">${escapeHtml(z.city)} — ${escapeHtml(z.zoneName)} <button type="button" style="border:none;background:none;cursor:pointer;color:inherit;font-weight:800" data-zdel="${escapeHtml(z.zoneId)}">&times;</button></span>`).join('')}</div>
        </form>
        <form class="card" id="adm-bcast-form">
          <h3 style="margin-top:0">Send In-App Notification Broadcast</h3>
          <div class="form-group"><input class="input" name="title" required placeholder="Alert Title" /></div>
          <div class="form-group"><input class="input" name="body" required placeholder="Announcement message..." /></div>
          <div style="display:flex;gap:8px">
            <select class="select" name="audience" style="width:auto"><option value="customers">Customers</option><option value="riders">Riders</option><option value="all">All Users</option></select>
            <button class="btn btn-primary btn-sm" type="submit">Send Broadcast</button>
          </div>
        </form>
      </div>`;
    root.querySelector('#adm-banner-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target;
      try { await workerApi('/api/admin/banners/save', { title: f.title.value, subtitle: f.subtitle.value, active: true }); f.reset(); showToast('Banner saved!', 'success'); }
      catch (err) { showToast(err.message, 'error'); }
    });
    root.querySelectorAll('[data-bdel]').forEach((b) => b.addEventListener('click', async () => {
      try { await workerApi('/api/admin/banners/delete', { bannerId: b.dataset.bdel }); showToast('Banner deleted', 'info'); } catch (err) { showToast(err.message, 'error'); }
    }));
    root.querySelector('#adm-cat-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target;
      try { await workerApi('/api/admin/categories/save', { name: f.name.value, icon: f.icon.value }); f.reset(); showToast('Category saved!', 'success'); }
      catch (err) { showToast(err.message, 'error'); }
    });
    root.querySelectorAll('[data-cdel]').forEach((b) => b.addEventListener('click', async () => {
      try { await workerApi('/api/admin/categories/delete', { categoryId: b.dataset.cdel }); showToast('Category deleted', 'info'); } catch (err) { showToast(err.message, 'error'); }
    }));
    root.querySelector('#adm-cpn-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target;
      try {
        const dt = f.discountType.value; const val = Number(f.discountValue.value);
        await workerApi('/api/admin/coupons/save', {
          code: f.code.value.trim().toUpperCase(), discountType: dt,
          discountValue: dt === 'PERCENT' ? Math.round(val) : Math.round(val * 100),
          minimumOrderPaise: Math.round(Number(f.minOrderInr.value || 0) * 100),
          budgetPaise: f.budgetInr.value ? Math.round(Number(f.budgetInr.value) * 100) : null,
          active: true
        });
        f.reset(); showToast('Coupon saved!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    });
    root.querySelectorAll('[data-ctog]').forEach((b) => b.addEventListener('click', async () => {
      try { await workerApi('/api/admin/coupons/toggle', { code: b.dataset.ctog, active: b.dataset.active === '1' }); showToast('Coupon toggled', 'success'); } catch (err) { showToast(err.message, 'error'); }
    }));
    root.querySelectorAll('[data-cdelcpn]').forEach((b) => b.addEventListener('click', async () => {
      if (!(await confirmDialog('Delete Coupon?', `Permanently delete coupon ${b.dataset.cdelcpn}?`, 'Delete'))) return;
      try { await workerApi('/api/admin/coupons/delete', { code: b.dataset.cdelcpn }); showToast('Coupon deleted', 'info'); } catch (err) { showToast(err.message, 'error'); }
    }));
    root.querySelectorAll('[data-zdel]').forEach((b) => b.addEventListener('click', async () => {
      try { await workerApi('/api/admin/zones/delete', { zoneId: b.dataset.zdel }); showToast('Zone deleted', 'info'); } catch (err) { showToast(err.message, 'error'); }
    }));
    root.querySelector('#adm-zone-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target;
      try { await workerApi('/api/admin/zones/save', { city: f.city.value, zoneName: f.zoneName.value }); f.reset(); showToast('Zone added!', 'success'); } catch (err) { showToast(err.message, 'error'); }
    });
    root.querySelector('#adm-bcast-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target;
      try { const res = await workerApi('/api/admin/notifications/broadcast', { title: f.title.value, body: f.body.value, audience: f.audience.value }); f.reset(); showToast(`Sent to ${res.sentCount} user(s)!`, 'success'); } catch (err) { showToast(err.message, 'error'); }
    });
  } else if (activeTab === 'settings') {
    root.innerHTML = `
      ${errBanner}
      <h2 style="margin-top:0">Automation, Pricing &amp; Global Settings</h2>
      <form class="card" id="adm-settings-form" style="max-width:720px">
        <div class="grid-2">
          <div class="form-group"><label>Brand Name</label><input class="input" name="brandName" required value="${escapeHtml(platformSettings.brandName || 'Swadzy – Food Delivery')}" /></div>
          <div class="form-group"><label>Default Commission (%)</label><input class="input" name="defaultCommissionPct" type="number" step="0.5" value="${((platformSettings.defaultCommissionBps ?? 1500) / 100).toFixed(1)}" /></div>
        </div>
        <div class="grid-3">
          <div class="form-group"><label>GST / Tax (%)</label><input class="input" name="taxPct" type="number" step="0.1" value="${((platformSettings.taxBps ?? 500) / 100).toFixed(1)}" /></div>
          <div class="form-group"><label>Platform Fee (INR)</label><input class="input" name="platformFeeInr" type="number" step="0.5" value="${((platformSettings.platformFeePaise ?? 500) / 100).toFixed(2)}" /></div>
          <div class="form-group"><label>Base Delivery Fee (INR)</label><input class="input" name="baseDeliveryInr" type="number" step="1" value="${((platformSettings.baseDeliveryFeePaise ?? 2500) / 100).toFixed(0)}" /></div>
        </div>
        <div class="grid-3">
          <div class="form-group"><label>Base Distance (km)</label><input class="input" name="deliveryBaseKm" type="number" step="0.5" value="${platformSettings.deliveryBaseKm ?? 3}" /></div>
          <div class="form-group"><label>Extra Delivery Per-KM (INR)</label><input class="input" name="deliveryPerKmInr" type="number" step="1" value="${((platformSettings.deliveryPerKmPaise ?? 0) / 100).toFixed(0)}" /></div>
          <div class="form-group"><label>Peak-Hour Charge (INR)</label><input class="input" name="peakHourInr" type="number" step="1" value="${((platformSettings.peakHourChargePaise ?? 0) / 100).toFixed(0)}" /></div>
        </div>
        <div class="grid-2">
          <div class="form-group"><label>Rider Base Pay (INR)</label><input class="input" name="riderBasePayInr" type="number" step="1" value="${((platformSettings.riderBasePayPaise ?? 2000) / 100).toFixed(0)}" /></div>
          <div class="form-group"><label>Rider Per-KM Pay (INR)</label><input class="input" name="riderPerKmPayInr" type="number" step="1" value="${((platformSettings.riderPerKmPayPaise ?? 500) / 100).toFixed(0)}" /></div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label>Markup Price-Point Rule</label>
            <select class="select" name="markupRoundingMode">
              <option value="NEAREST_PRICE_POINT" ${(platformSettings.markupRoundingMode || 'NEAREST_PRICE_POINT') === 'NEAREST_PRICE_POINT' ? 'selected' : ''}>Nearest Price Point (₹10, ₹20, ₹30...)</option>
              <option value="CHARM_9_MARKUP" ${platformSettings.markupRoundingMode === 'CHARM_9_MARKUP' ? 'selected' : ''}>Charm-9 Markup (₹9, ₹19, ₹29, ₹39, ₹49...)</option>
              <option value="EXACT" ${platformSettings.markupRoundingMode === 'EXACT' ? 'selected' : ''}>Exact Percentage (No Rounding)</option>
            </select>
            <span style="font-size:0.75rem;color:var(--text-secondary)">Nearest ₹10 rounds final price (₹100→₹110, ₹160→₹180); Charm-9 sets markup to ₹9/₹19/₹29/₹39/₹49 (₹100→₹109, ₹200→₹219).</span>
          </div>
          <div class="form-group">
            <label>Nearest Price Point Step (INR)</label>
            <input class="input" name="markupPriceStepInr" type="number" min="0" step="1" value="${((platformSettings.markupPriceStepPaise ?? 1000) / 100).toFixed(0)}" />
            <span style="font-size:0.75rem;color:var(--text-secondary)">Default ₹10 step (snaps 10% target to nearest ₹10; never below base price).</span>
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label>Restaurant Accept Timeout Alert (mins)</label>
            <input class="input" name="restaurantAcceptTimeoutMins" type="number" min="1" max="60" value="${platformSettings.restaurantAcceptTimeoutMins ?? 5}" />
            <span style="font-size:0.75rem;color:var(--text-secondary)">Alerts Super Admin if a PLACED order is not accepted within this limit.</span>
          </div>
          <div class="form-group" style="justify-content:center">
            <label><input type="checkbox" name="peakHourEnabled" ${platformSettings.peakHourEnabled ? 'checked' : ''} /> Enable Peak-Hour Surcharge</label>
            <label style="margin-top:6px"><input type="checkbox" name="autoAssignRider" ${platformSettings.autoAssignRider ? 'checked' : ''} /> Auto-Assign Nearest Online Rider on Ready</label>
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group"><label>Support Phone</label><input class="input" name="supportPhone" value="${escapeHtml(platformSettings.supportPhone || '')}" /></div>
          <div class="form-group"><label>Support Email</label><input class="input" name="supportEmail" type="email" value="${escapeHtml(platformSettings.supportEmail || '')}" /></div>
        </div>
        <button class="btn btn-primary" type="submit" id="btn-save-settings">Save Automation &amp; Settings</button>
      </form>`;
    root.querySelector('#adm-settings-form').addEventListener('submit', async (e) => {
      e.preventDefault(); const f = e.target; const btn = root.querySelector('#btn-save-settings');
      btn.disabled = true; btn.textContent = 'Saving...';
      try {
        await workerApi('/api/admin/settings', {
          brandName: f.brandName.value.trim(),
          defaultCommissionBps: Math.round(Number(f.defaultCommissionPct.value) * 100),
          taxBps: Math.round(Number(f.taxPct.value) * 100),
          platformFeePaise: Math.round(Number(f.platformFeeInr.value) * 100),
          baseDeliveryFeePaise: Math.round(Number(f.baseDeliveryInr.value) * 100),
          deliveryBaseKm: Number(f.deliveryBaseKm.value),
          deliveryPerKmPaise: Math.round(Number(f.deliveryPerKmInr.value) * 100),
          peakHourEnabled: Boolean(f.peakHourEnabled.checked),
          peakHourChargePaise: Math.round(Number(f.peakHourInr.value) * 100),
          autoAssignRider: Boolean(f.autoAssignRider.checked),
          restaurantAcceptTimeoutMins: Math.max(1, Math.min(60, Math.round(Number(f.restaurantAcceptTimeoutMins.value || 5)))),
          riderBasePayPaise: Math.round(Number(f.riderBasePayInr.value) * 100),
          riderPerKmPayPaise: Math.round(Number(f.riderPerKmPayInr.value) * 100),
          markupRoundingMode: f.markupRoundingMode.value,
          markupPriceStepPaise: Math.max(0, Math.round(Number(f.markupPriceStepInr.value || 10) * 100)),
          supportPhone: f.supportPhone.value.trim(),
          supportEmail: f.supportEmail.value.trim()
        });
        showToast('Automation & markup pricing rules saved & synced across menus!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = 'Save Automation & Settings'; }
    });
  } else if (activeTab === 'security') {
    root.innerHTML = `
      ${errBanner}
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:14px">
        <h2 style="margin:0">Reviews, Support, Audit Trail &amp; Backup</h2>
        <button class="btn btn-sm btn-primary" id="btn-export-backup">Download Platform Backup (JSON)</button>
      </div>
      <h3>Ratings &amp; Reviews Moderation (${reviews.length})</h3>
      <div class="table-wrap card" style="margin-bottom:18px"><table class="data-table"><thead><tr><th>Customer</th><th>Order / Restaurant</th><th>Rating</th><th>Comment</th><th>Action</th></tr></thead><tbody>
        ${reviews.length ? reviews.slice(0, 40).map((rv) => `<tr>
          <td><strong>${escapeHtml(rv.customerName || '-')}</strong></td>
          <td>#${escapeHtml(rv.orderId || '-')}<br/><span style="font-size:0.75rem;color:var(--text-secondary)">${escapeHtml(rv.restaurantId || '')}</span></td>
          <td><span class="badge badge-orange">&#9733; ${escapeHtml(rv.rating)}</span></td>
          <td style="font-size:0.84rem">${escapeHtml(rv.comment || '-')}</td>
          <td><button class="btn btn-sm btn-danger" data-delrev="${escapeHtml(rv.reviewId)}">Delete</button></td>
        </tr>`).join('') : '<tr><td colspan="5">No customer reviews yet.</td></tr>'}
      </tbody></table></div>
      <h3>Support Tickets (${supportTickets.length})</h3>
      <div class="table-wrap card" style="margin-bottom:18px"><table class="data-table"><thead><tr><th>Ticket</th><th>Subject &amp; Message</th><th>Status</th><th>Action</th></tr></thead><tbody>
        ${supportTickets.length ? supportTickets.map((t) => `<tr>
          <td><strong>${escapeHtml(t.ticketId)}</strong><br/><span style="font-size:0.75rem">${formatTimeAgo(t.createdAt)}</span></td>
          <td><strong>${escapeHtml(t.subject)}</strong><br/><span style="font-size:0.82rem;color:var(--text-secondary)">${escapeHtml(t.message)}</span></td>
          <td><span class="badge ${t.status === 'resolved' ? 'badge-success' : 'badge-warning'}">${escapeHtml(t.status || 'open')}</span></td>
          <td><button class="btn btn-sm btn-outline" data-tkt="${escapeHtml(t.ticketId)}" data-next="${t.status === 'resolved' ? 'open' : 'resolved'}">${t.status === 'resolved' ? 'Reopen' : 'Resolve'}</button></td>
        </tr>`).join('') : '<tr><td colspan="4">No support tickets.</td></tr>'}
      </tbody></table></div>

      <h3>Recent Staff Login History (${loginHistory.length})</h3>
      <div class="table-wrap card" style="margin-bottom:18px"><table class="data-table"><thead><tr><th>Time</th><th>Email</th><th>Role</th><th>Result</th></tr></thead><tbody>
        ${loginHistory.length ? loginHistory.slice(0, 40).map((h) => `<tr>
          <td>${formatTimeAgo(h.createdAt)}</td><td>${escapeHtml(h.email || h.emailHash)}</td><td>${escapeHtml(h.role)}</td>
          <td><span class="badge ${h.success ? 'badge-success' : 'badge-danger'}">${h.success ? 'SUCCESS' : 'FAILED'}</span></td>
        </tr>`).join('') : '<tr><td colspan="4">No login history recorded yet.</td></tr>'}
      </tbody></table></div>

      <h3>Admin Audit Logs (${auditLogs.length})</h3>
      <div class="table-wrap card"><table class="data-table"><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Target</th><th>Details</th></tr></thead><tbody>
        ${auditLogs.length ? auditLogs.slice(0, 80).map((l) => `<tr>
          <td>${formatTimeAgo(l.createdAt)}</td><td>${escapeHtml(l.actorRole || '-')}</td>
          <td><code>${escapeHtml(l.action || '')}</code></td><td>${escapeHtml(l.targetId || '')}</td>
          <td style="font-size:0.82rem;color:var(--text-secondary)">${escapeHtml(l.details || '')}</td>
        </tr>`).join('') : '<tr><td colspan="5">No audit logs yet.</td></tr>'}
      </tbody></table></div>`;
    root.querySelector('#btn-export-backup')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget; btn.disabled = true; btn.textContent = 'Exporting...';
      try {
        const res = await workerApi('/api/admin/backup/export', {});
        const blob = new Blob([JSON.stringify(res.backup, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = `swadzy_backup_${todayIstStr()}.json`; a.click();
        URL.revokeObjectURL(url);
        showToast('Platform JSON backup downloaded!', 'success');
      } catch (err) { showToast(err.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = 'Download Platform Backup (JSON)'; }
    });
    root.querySelectorAll('[data-delrev]').forEach((b) => b.addEventListener('click', async () => {
      if (!(await confirmDialog('Delete Review?', 'Remove this review and recalculate restaurant rating?', 'Delete'))) return;
      b.disabled = true;
      try { await workerApi('/api/admin/reviews/delete', { reviewId: b.dataset.delrev }); showToast('Review deleted & rating updated.', 'info'); }
      catch (err) { showToast(err.message, 'error'); b.disabled = false; }
    }));
    root.querySelectorAll('[data-tkt]').forEach((b) => b.addEventListener('click', async () => {
      try { await workerApi('/api/admin/support/update', { ticketId: b.dataset.tkt, status: b.dataset.next }); showToast('Ticket updated', 'success'); }
      catch (err) { showToast(err.message, 'error'); }
    }));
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
  const onErr = (label) => (err) => { listenError = `${label}: ${err.message || err.code}`; scheduleRender(true); };
  unsubs.push(
    fsMod.onSnapshot(fsMod.collection(db, 'restaurants'), (s) => { restaurants = s.docs.map((d) => ({ restaurantId: d.id, ...d.data() })); scheduleRender(); }, onErr('restaurants')),
    fsMod.onSnapshot(fsMod.collection(db, 'riderProfiles'), (s) => { riders = s.docs.map((d) => ({ riderUid: d.id, ...d.data() })); scheduleRender(); }, onErr('riders')),
    fsMod.onSnapshot(fsMod.collection(db, 'customerProfiles'), (s) => { customers = s.docs.map((d) => ({ uid: d.id, ...d.data() })); scheduleRender(); }, () => {}),
    fsMod.onSnapshot(fsMod.collection(db, 'adminOrders'), (s) => {
      adminOrders = s.docs.map((d) => ({ orderId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      scheduleRender();
    }, onErr('orders')),
    fsMod.onSnapshot(fsMod.collection(db, 'coupons'), (s) => { coupons = s.docs.map((d) => normalizeCoupon({ couponId: d.id, ...d.data() })).filter(Boolean); scheduleRender(); }, () => {}),
    fsMod.onSnapshot(fsMod.collection(db, 'banners'), (s) => { banners = s.docs.map((d) => ({ bannerId: d.id, ...d.data() })); scheduleRender(); }, () => {}),
    fsMod.onSnapshot(fsMod.collection(db, 'categories'), (s) => { categories = s.docs.map((d) => ({ categoryId: d.id, ...d.data() })); scheduleRender(); }, () => {}),
    fsMod.onSnapshot(fsMod.collection(db, 'serviceZones'), (s) => { zones = s.docs.map((d) => ({ zoneId: d.id, ...d.data() })); scheduleRender(); }, () => {}),
    fsMod.onSnapshot(fsMod.collection(db, 'settlements'), (s) => {
      settlements = s.docs.map((d) => ({ settlementId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      scheduleRender();
    }, () => {}),
    fsMod.onSnapshot(fsMod.collection(db, 'refunds'), (s) => { refunds = s.docs.map((d) => ({ refundId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))); scheduleRender(); }, () => {}),
    fsMod.onSnapshot(fsMod.collection(db, 'payments'), (s) => { payments = s.docs.map((d) => ({ paymentId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))); scheduleRender(); }, () => {}),
    fsMod.onSnapshot(fsMod.collection(db, 'reviews'), (s) => { reviews = s.docs.map((d) => ({ reviewId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))); scheduleRender(); }, () => {}),
    fsMod.onSnapshot(fsMod.collection(db, 'riderPayouts'), (s) => { riderPayouts = s.docs.map((d) => ({ payoutId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))); scheduleRender(); }, () => {}),
    fsMod.onSnapshot(fsMod.doc(db, 'platformSettings', 'public'), (s) => { if (s.exists()) { platformSettings = { ...platformSettings, ...s.data() }; scheduleRender(); } }, () => {}),
    fsMod.onSnapshot(fsMod.collection(db, 'supportTickets'), (s) => {
      supportTickets = s.docs.map((d) => ({ ticketId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      scheduleRender();
    }, onErr('supportTickets')),
    fsMod.onSnapshot(fsMod.collection(db, 'auditLogs'), (s) => {
      auditLogs = s.docs.map((d) => ({ logId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      scheduleRender();
    }, onErr('auditLogs')),
    fsMod.onSnapshot(fsMod.collection(db, 'loginHistory'), (s) => {
      loginHistory = s.docs.map((d) => ({ entryId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      scheduleRender();
    }, () => {}),
    fsMod.onSnapshot(fsMod.query(fsMod.collection(db, 'notifications'), fsMod.where('targetUid', '==', 'superadmin_primary')), (s) => {
      adminNotifications = s.docs.map((d) => ({ notifId: d.id, ...d.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      const newest = adminNotifications[0];
      if (newest && !newest.read && newest.notifId !== lastAdminNotifId) {
        if (lastAdminNotifId !== null) {
          playOrderAlertTone();
          triggerLocalBrowserNotification(newest.title, newest.body);
        }
        lastAdminNotifId = newest.notifId;
      }
      renderHeader();
    }, () => {})
  );

  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    enableFcmPushNotifications({ swPath: '/sw.js', silent: true }).catch(() => {});
  }
  if (slaPollTimer) clearInterval(slaPollTimer);
  // Check unaccepted orders SLA once on login and every 60s while dashboard is open
  workerApi('/api/admin/alerts/check-unaccepted', {}).catch(() => {});
  slaPollTimer = setInterval(() => {
    workerApi('/api/admin/alerts/check-unaccepted', {}).catch(() => {});
  }, 60000);
}

document.querySelectorAll('[data-atab]').forEach((b) => b.addEventListener('click', () => {
  activeTab = b.dataset.atab;
  document.querySelectorAll('[data-atab]').forEach((x) => x.classList.toggle('active', x === b));
  if (activeTab === 'finance' && session && !dailyReportData && !dailyReportLoading) {
    fetchDailyReport(dailyReportDate);
  } else {
    render();
  }
}));

(async function boot() {
  const { session: s, mismatchRole, mismatchEmail } = await getVerifiedStaffSession('superadmin');
  if (s) await startSession(s);
  else { renderHeader(); render(mismatchRole ? { mismatchRole, mismatchEmail } : null); }
})();
