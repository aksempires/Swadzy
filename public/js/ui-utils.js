export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatINR(paise) {
  const num = Number(paise || 0) / 100;
  return `₹${num.toFixed(num % 1 === 0 ? 0 : 2)}`;
}

export function formatTimeAgo(isoOrMs) {
  if (!isoOrMs) return 'just now';
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (Number.isNaN(ms)) return 'just now';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m ago`;
}

export function showToast(message, type = 'info') {
  let stack = document.getElementById('swadzy-toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'swadzy-toast-stack';
    stack.className = 'toast-stack';
    stack.setAttribute('aria-live', 'polite');
    document.body.appendChild(stack);
  }
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

export function confirmDialog(title, message, confirmLabel = 'Confirm') {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `
      <div class="modal-dialog" role="dialog" aria-modal="true">
        <div class="modal-header">
          <h3>${escapeHtml(title)}</h3>
          <button class="modal-close" data-act="cancel" aria-label="Close">&times;</button>
        </div>
        <p style="margin:0 0 18px;color:var(--text-secondary)">${escapeHtml(message)}</p>
        <div style="display:flex;gap:10px;justify-content:flex-end">
          <button class="btn btn-outline" data-act="cancel">Cancel</button>
          <button class="btn btn-danger" data-act="ok">${escapeHtml(confirmLabel)}</button>
        </div>
      </div>
    `;
    backdrop.addEventListener('click', (e) => {
      const act = e.target.getAttribute('data-act');
      if (act === 'ok') { backdrop.remove(); resolve(true); }
      else if (act === 'cancel' || e.target === backdrop) { backdrop.remove(); resolve(false); }
    });
    document.body.appendChild(backdrop);
  });
}

export function playOrderAlertTone() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    [587.33, 880].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.value = freq;
      gain.gain.value = 0.14;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + idx * 0.16);
      osc.stop(ctx.currentTime + idx * 0.16 + 0.15);
    });
  } catch (_) {}
}

export function exportRowsToCsv(filename, headers, rows) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))];
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function formatClockTime(isoOrMs) {
  if (!isoOrMs) return '';
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (Number.isNaN(ms)) return '';
  try {
    return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch (_) {
    return '';
  }
}

export function registerServiceWorker(swUrl = '/sw.js', scope = '/') {
  if ('serviceWorker' in navigator) {
    const opts = scope ? { scope } : undefined;
    navigator.serviceWorker.register(swUrl, opts).catch(() => {
      // Fallback safely when opened via legacy .html route outside partner directory scope
      if (swUrl !== '/sw.js') {
        navigator.serviceWorker.register(swUrl).catch(() => {});
      }
    });
  }
}
