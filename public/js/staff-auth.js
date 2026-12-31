import { getFirebaseServices } from './firebase-client.js';
import { escapeHtml, showToast } from './ui-utils.js';

export async function workerLogin(email, password) {
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Login failed (${res.status})`);
  const fb = await getFirebaseServices();
  const cred = await fb.authMod.signInWithCustomToken(fb.auth, data.customToken);
  const tk = await cred.user.getIdTokenResult(true);
  return { uid: cred.user.uid, email: data.email || email, claims: tk.claims, role: tk.claims.role };
}

export async function workerApi(path, body = {}) {
  const fb = await getFirebaseServices();
  const user = fb.auth.currentUser;
  if (!user) throw new Error('Not signed in.');
  const idToken = await user.getIdToken();
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, data });
  return data;
}

export async function getVerifiedStaffSession(expectedRole) {
  const allowed = Array.isArray(expectedRole) ? expectedRole : [expectedRole];
  const fb = await getFirebaseServices();
  if (!fb) return { session: null, mismatchRole: null };
  return new Promise((resolve) => {
    const unsub = fb.authMod.onAuthStateChanged(fb.auth, async (user) => {
      unsub();
      if (!user) return resolve({ session: null, mismatchRole: null });
      try {
        let tk = await user.getIdTokenResult(false);
        if (!tk.claims.role) tk = await user.getIdTokenResult(true);
        if (!allowed.includes(tk.claims.role)) {
          return resolve({ session: null, mismatchRole: tk.claims.role || 'customer', mismatchEmail: user.email || '' });
        }
        resolve({ session: { uid: user.uid, email: user.email || '', claims: tk.claims, role: tk.claims.role }, mismatchRole: null });
      } catch (_) {
        resolve({ session: null, mismatchRole: null });
      }
    });
  });
}

export function renderStaffLoginCard(container, title, subtitle, onSuccess, mismatchInfo = null) {
  const mismatchHtml = mismatchInfo?.mismatchRole
    ? `<div class="badge badge-warning" style="width:100%;justify-content:space-between;flex-wrap:wrap;padding:10px 12px;margin-bottom:14px;border-radius:10px">
         <span>Currently signed in as <strong>${escapeHtml(mismatchInfo.mismatchRole)}</strong>${mismatchInfo.mismatchEmail ? ` (${escapeHtml(mismatchInfo.mismatchEmail)})` : ''}.</span>
         <button type="button" class="btn btn-sm btn-outline" id="btn-switch-role" style="min-height:30px;padding:2px 10px">Sign Out</button>
       </div>`
    : '';
  container.innerHTML = `
    <form class="card staff-login-card" id="staff-login-form">
      ${mismatchHtml}
      <h2 style="margin:0 0 6px">${escapeHtml(title)}</h2>
      <p style="margin:0 0 16px;color:var(--text-secondary);font-size:0.9rem">${escapeHtml(subtitle)}</p>
      <div class="form-group"><label>Email</label><input class="input" type="email" name="email" autocomplete="username" required placeholder="partner@swadzy.in" /></div>
      <div class="form-group"><label>Password</label><input class="input" type="password" name="password" autocomplete="current-password" required minlength="6" placeholder="Enter password" /></div>
      <button type="submit" class="btn btn-primary btn-block" id="btn-staff-login">Sign In</button>
      <p style="margin:12px 0 0;font-size:0.8rem;color:var(--text-secondary)">Password resets are managed only by Swadzy Super Admin.</p>
    </form>
  `;
  container.querySelector('#btn-switch-role')?.addEventListener('click', () => staffLogout());
  container.querySelector('#staff-login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = container.querySelector('#btn-staff-login');
    btn.disabled = true; btn.textContent = 'Signing in...';
    try {
      const f = e.target;
      const sess = await workerLogin(f.email.value.trim(), f.password.value);
      showToast('Signed in successfully!', 'success');
      if (onSuccess) onSuccess(sess);
    } catch (err) {
      showToast(err.message || 'Login failed', 'error');
      btn.disabled = false; btn.textContent = 'Sign In';
    }
  });
}

export async function staffLogout(onDone) {
  // AUDIT-07 FIX: Always unregister stored FCM token before Firebase signOut so shared devices don't keep getting prior user's pushes
  try {
    const token = typeof localStorage !== 'undefined' ? localStorage.getItem('swadzy_fcm_token_v1') : null;
    if (token) {
      await workerApi('/api/push/unregister', { token }).catch(() => {});
      localStorage.removeItem('swadzy_fcm_token_v1');
    }
  } catch (_) {}
  const fb = await getFirebaseServices();
  if (fb) await fb.authMod.signOut(fb.auth);
  if (onDone) onDone();
  else location.reload();
}
