import { escapeHtml, formatTimeAgo, showToast } from './ui-utils.js';
import { workerApi } from './staff-auth.js';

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

export function openNotificationsModal(notifications = [], onMarkedRead = null) {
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
        <button class="btn btn-sm btn-secondary" id="btn-enable-push">Enable Browser Alerts</button>
        ${unreadIds.length ? `<button class="btn btn-sm btn-outline" id="btn-mark-all-read">Mark All Read (${unreadIds.length})</button>` : ''}
      </div>
      <div style="display:flex;flex-direction:column;gap:8px">
        ${notifications.length ? notifications.slice(0, 40).map((n) => `
          <div class="card" style="padding:12px;border-left:4px solid ${n.read ? 'var(--border-color)' : 'var(--brand-orange)'}">
            <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
              <strong>${escapeHtml(n.title || 'Update')}</strong>
              <span style="font-size:0.75rem;color:var(--text-secondary)">${formatTimeAgo(n.createdAt)}</span>
            </div>
            <div style="font-size:0.86rem;color:var(--text-secondary);margin-top:4px">${escapeHtml(n.body || '')}</div>
          </div>`).join('') : '<div class="empty-state">No notifications yet.</div>'}
      </div>
    </div>`;
  b.addEventListener('click', (e) => { if (e.target === b || e.target.hasAttribute('data-c')) b.remove(); });
  b.querySelector('#btn-enable-push')?.addEventListener('click', async () => {
    try {
      await requestBrowserNotificationPermission();
      showToast('Browser notifications enabled!', 'success');
    } catch (err) { showToast(err.message, 'error'); }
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
