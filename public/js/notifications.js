import { escapeHtml, formatTimeAgo, showToast, playOrderAlertTone } from './ui-utils.js';
import { workerApi } from './staff-auth.js';
import { getFirebaseServices } from './firebase-client.js';

const FCM_TOKEN_STORAGE_KEY = 'swadzy_fcm_token_v1';
let fgBound = false;

export async function requestBrowserNotificationPermission() {
  if (typeof Notification === 'undefined') {
    throw new Error('Browser notifications are not supported on this device.');
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Notification permission was not granted.');
  return perm;
}

export function triggerLocalBrowserNotification(title, body) {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      new Notification(title, { body, icon: '/assets/logo/icon-192.png' });
    }
  } catch (_) {}
}

/**
 * Registers Free Firebase Cloud Messaging (FCM) Web Push for the active signed-in user.
 * Gracefully falls back to browser foreground alerts if FCM_VAPID_KEY is not yet configured.
 */
export async function enableFcmPushNotifications({ swPath = '/sw.js', silent = false } = {}) {
  await requestBrowserNotificationPermission();
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return { mode: 'browser_only', fcmRegistered: false };
  }

  let cfg = { fcmEnabled: false, vapidKey: null };
  try {
    const res = await fetch('/api/push/config');
    if (res.ok) cfg = await res.json();
  } catch (_) {}

  if (!cfg.fcmEnabled || !cfg.vapidKey) {
    if (!silent) showToast('Browser alerts ON! (Background FCM ke liye Cloudflare me FCM_VAPID_KEY set karein)', 'info');
    return { mode: 'browser_only', fcmRegistered: false };
  }

  const fb = await getFirebaseServices();
  if (!fb || !fb.auth.currentUser) {
    return { mode: 'browser_only', fcmRegistered: false };
  }

  try {
    const msgMod = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging.js');
    const supported = typeof msgMod.isSupported === 'function' ? await msgMod.isSupported() : true;
    if (!supported) {
      return { mode: 'browser_only', fcmRegistered: false };
    }
    const reg = await navigator.serviceWorker.register(swPath);
    const messaging = msgMod.getMessaging(fb.app);
    const token = await msgMod.getToken(messaging, {
      vapidKey: cfg.vapidKey,
      serviceWorkerRegistration: reg
    });
    if (token) {
      await workerApi('/api/push/register', { token });
      try { localStorage.setItem(FCM_TOKEN_STORAGE_KEY, token); } catch (_) {}
      if (!fgBound && typeof msgMod.onMessage === 'function') {
        fgBound = true;
        msgMod.onMessage(messaging, (payload) => {
          const t = payload?.notification?.title || payload?.data?.title || 'Swadzy Update';
          const b = payload?.notification?.body || payload?.data?.body || '';
          playOrderAlertTone();
          showToast(b ? `${t}: ${b}` : t, 'info');
          triggerLocalBrowserNotification(t, b);
        });
      }
      if (!silent) showToast('Free FCM Push Notifications enabled!', 'success');
      return { mode: 'fcm', fcmRegistered: true, token };
    }
  } catch (err) {
    if (!silent) showToast(`Browser alerts ON (FCM setup pending: ${err.message || 'error'})`, 'info');
  }
  return { mode: 'browser_only', fcmRegistered: false };
}

export async function unregisterFcmPushToken() {
  try {
    const token = typeof localStorage !== 'undefined' ? localStorage.getItem(FCM_TOKEN_STORAGE_KEY) : null;
    if (!token) return;
    await workerApi('/api/push/unregister', { token }).catch(() => {});
    localStorage.removeItem(FCM_TOKEN_STORAGE_KEY);
  } catch (_) {}
}

export function openNotificationsModal(notifications = [], onMarkedRead = null, options = {}) {
  const swPath = options?.swPath || '/sw.js';
  const b = document.createElement('div');
  b.className = 'modal-backdrop';
  const unreadIds = notifications.filter((n) => !n.read).map((n) => n.notifId);
  b.innerHTML = `
    <div class="modal-dialog" role="dialog" aria-modal="true">
      <div class="modal-header">
        <h3>Notifications (${notifications.length})</h3>
        <button class="modal-close" data-c aria-label="Close">&times;</button>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:12px;flex-wrap:wrap">
        <button class="btn btn-sm btn-secondary" id="btn-enable-push">Enable Push Alerts (FCM)</button>
        ${unreadIds.length ? `<button class="btn btn-sm btn-outline" id="btn-mark-all-read">Mark All Read (${unreadIds.length})</button>` : ''}
      </div>
      <div style="display:flex;flex-direction:column;gap:8px">
        ${notifications.length ? notifications.slice(0, 40).map((n) => `
          <div class="card" style="padding:12px;border-left:4px solid ${n.type === 'sla_alert' ? 'var(--danger)' : (n.read ? 'var(--border-color)' : 'var(--brand-orange)')}">
            <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
              <strong>${escapeHtml(n.title || 'Update')}</strong>
              <span style="font-size:0.75rem;color:var(--text-secondary)">${formatTimeAgo(n.createdAt)}</span>
            </div>
            <div style="font-size:0.86rem;color:var(--text-secondary);margin-top:4px">${escapeHtml(n.body || '')}</div>
          </div>`).join('') : '<div class="empty-state">No notifications yet.</div>'}
      </div>
    </div>`;
  b.addEventListener('click', (e) => { if (e.target === b || e.target.hasAttribute('data-c')) b.remove(); });
  b.querySelector('#btn-enable-push')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; btn.textContent = 'Enabling...';
    try {
      await enableFcmPushNotifications({ swPath });
    } catch (err) {
      showToast(err.message || 'Permission denied', 'error');
    } finally {
      btn.disabled = false; btn.textContent = 'Enable Push Alerts (FCM)';
    }
  });
  b.querySelector('#btn-mark-all-read')?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try {
      await workerApi('/api/notifications/read', { notifIds: unreadIds });
      showToast('Marked notifications as read.', 'info');
      if (onMarkedRead) onMarkedRead();
      b.remove();
    } catch (err) { showToast(err.message, 'error'); e.currentTarget.disabled = false; }
  });
  document.body.appendChild(b);
}
