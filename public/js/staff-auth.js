import { getFirebaseServices } from './firebase-client.js';
import { escapeHtml, showToast } from './ui-utils.js';

export async function workerLogin(email, password) {
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Login failed');
  const fb = await getFirebaseServices();
  await fb.authMod.signInWithCustomToken(fb.auth, data.customToken);
  return data;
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
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export async function getVerifiedStaffSession(expectedRole) {
  const fb = await getFirebaseServices();
  return new Promise((resolve) => {
    const unsub = fb.authMod.onAuthStateChanged(fb.auth, async (user) => {
      unsub();
      if (!user) return resolve(null);
      try {
        const tk = await user.getIdTokenResult(true);
        if (tk.claims.role !== expectedRole) return resolve(null);
        resolve({ uid: user.uid, claims: tk.claims });
      } catch (_) { resolve(null); }
    });
  });
}

export function renderStaffLoginCard(container, title, subtitle, onSuccess) {
  container.innerHTML = `
    <form class="card staff-login-card" id="staff-login-form">
      <h2 style="margin:0 0 6px">${escapeHtml(title)}</h2>
      <p style="margin:0 0 16px;color:var(--text-secondary);font-size:0.9rem">${escapeHtml(subtitle)}</p>
      <div class="form-group"><label>Email</label><input class="input" type="email" name="email" required placeholder="partner@swadzy.in" /></div>
      <div class="form-group"><label>Password</label><input class="input" type="password" name="password" required minlength="6" placeholder="Enter password" /></div>
      <button type="submit" class="btn btn-primary btn-block" id="btn-staff-login">Sign In</button>
      <p style="margin:12px 0 0;font-size:0.8rem;color:var(--text-secondary)">Password resets are managed only by Swadzy Super Admin.</p>
    </form>
  `;
  container.querySelector('#staff-login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = container.querySelector('#btn-staff-login');
    btn.disabled = true; btn.textContent = 'Signing in...';
    try {
      const f = e.target;
      const res = await workerLogin(f.email.value.trim(), f.password.value);
      showToast('Signed in successfully!', 'success');
      onSuccess && onSuccess(res);
    } catch (err) {
      showToast(err.message || 'Login failed', 'error');
      btn.disabled = false; btn.textContent = 'Sign In';
    }
  });
}

export async function staffLogout() {
  const fb = await getFirebaseServices();
  await fb.authMod.signOut(fb.auth);
  location.reload();
}
