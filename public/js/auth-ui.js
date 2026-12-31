import { isFirebaseConfigured } from './firebase-config.js';
import { getFirebaseServices } from './firebase-client.js';
import { showToast } from './ui-utils.js';

const KEY = 'swadzy_demo_user';

export function getGuestUser() {
  return { uid: null, displayName: 'Sign In', email: '', role: 'guest', isGuest: true };
}

export function getCurrentDemoUser(role = 'customer') {
  if (isFirebaseConfigured()) {
    return getGuestUser();
  }
  try { const r = sessionStorage.getItem(KEY); if (r) return JSON.parse(r); } catch (_) {}
  return { uid: `demo_${role}_1`, displayName: role === 'customer' ? 'Guest User' : `Demo ${role}`, email: `${role}@swadzy.demo`, role, isGuest: role === 'customer' };
}

export async function subscribeAuthState(onChange) {
  if (!isFirebaseConfigured()) return;
  try {
    const fb = await getFirebaseServices();
    fb.authMod.onAuthStateChanged(fb.auth, async (user) => {
      if (user) {
        let role = 'customer';
        try {
          const tk = await user.getIdTokenResult();
          if (tk.claims && tk.claims.role) role = tk.claims.role;
        } catch (_) {}

        onChange({
          uid: user.uid,
          displayName: user.displayName || (user.email ? user.email.split('@')[0] : 'Account'),
          email: user.email || '',
          role,
          isGuest: false
        });
      } else {
        onChange(getGuestUser());
      }
    });
  } catch (_) {}
}

export async function signOutUser(onDone) {
  try {
    if (isFirebaseConfigured()) {
      const fb = await getFirebaseServices();
      // AUDIT-07 FIX: Unregister stored FCM device token before signing out
      try {
        const storedTok = typeof localStorage !== 'undefined' ? localStorage.getItem('swadzy_fcm_token_v1') : null;
        if (storedTok && fb?.auth?.currentUser) {
          const idToken = await fb.auth.currentUser.getIdToken();
          await fetch('/api/push/unregister', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
            body: JSON.stringify({ token: storedTok })
          }).catch(() => {});
          localStorage.removeItem('swadzy_fcm_token_v1');
        }
      } catch (_) {}
      await fb.authMod.signOut(fb.auth);
    } else {
      sessionStorage.removeItem(KEY);
    }
    showToast('Signed out successfully', 'info');
    onDone && onDone(getGuestUser());
  } catch (err) {
    showToast(err.message || 'Sign out failed', 'error');
  }
}

export function renderEnvBanner(id = 'env-banner-slot') {
  const el = document.getElementById(id); if (!el) return;
  const isCustomerPage = document.body.classList.contains('customer-page');
  if (isFirebaseConfigured() && isCustomerPage) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = isFirebaseConfigured()
    ? `<div class="env-banner live"><strong>LIVE FIREBASE CONNECTED</strong> — Swadzy Staff Portal</div>`
    : `<div class="env-banner"><strong>DEMO SANDBOX MODE</strong> — Firebase keys not configured yet.</div>`;
}

export function openAuthModal(onSuccess) {
  const b = document.createElement('div'); b.className = 'modal-backdrop';
  b.innerHTML = `<div class="modal-dialog"><div class="modal-header"><h3>Sign In to Swadzy</h3><button class="modal-close" data-c>&times;</button></div>
    <form id="sw-auth-f">
      <div class="form-group"><label>Full Name (for Create Account)</label><input class="input" type="text" name="name" placeholder="Your full name"/></div>
      <div class="form-group"><label>Email</label><input class="input" type="email" name="email" required placeholder="you@example.com"/></div>
      <div class="form-group"><label>Password</label><input class="input" type="password" name="password" required minlength="6" placeholder="Min 6 characters"/></div>
      <div style="display:flex;gap:10px"><button type="submit" id="sw-signin" class="btn btn-primary" style="flex:1">Sign In</button><button type="button" id="sw-reg" class="btn btn-secondary">Create Account</button></div>
      <div style="margin-top:10px;text-align:right">
        <button type="button" id="sw-forgot" style="background:none;border:none;color:var(--brand-orange);font-size:0.84rem;font-weight:600;cursor:pointer;padding:4px 0">Forgot Password?</button>
      </div>
    </form>
  </div>`;
  b.addEventListener('click', (e) => { if (e.target === b || e.target.hasAttribute('data-c')) b.remove(); });
  const setBusy = (busy) => {
    const sBtn = b.querySelector('#sw-signin');
    const rBtn = b.querySelector('#sw-reg');
    const fBtn = b.querySelector('#sw-forgot');
    if (sBtn) sBtn.disabled = busy;
    if (rBtn) rBtn.disabled = busy;
    if (fBtn) fBtn.disabled = busy;
  };
  const run = async (signup) => {
    const f = b.querySelector('#sw-auth-f');
    const name = (f.name?.value || '').trim();
    const email = f.email.value.trim(), pw = f.password.value;
    if (!email || pw.length < 6) return showToast('Enter valid email and 6+ char password.', 'error');
    setBusy(true);
    try {
      if (isFirebaseConfigured()) {
        const fb = await getFirebaseServices();
        const cred = signup
          ? await fb.authMod.createUserWithEmailAndPassword(fb.auth, email, pw)
          : await fb.authMod.signInWithEmailAndPassword(fb.auth, email, pw);
        if (signup && name && fb.authMod.updateProfile) {
          await fb.authMod.updateProfile(cred.user, { displayName: name });
        }
        let role = 'customer';
        try {
          const tk = await cred.user.getIdTokenResult();
          if (tk.claims && tk.claims.role) role = tk.claims.role;
        } catch (_) {}
        const displayName = cred.user.displayName || name || email.split('@')[0];
        b.remove();
        // MED-06 FIX: showToast uses textContent; do not double-escape HTML entities
        showToast(`Signed in as ${displayName}`, 'success');
        onSuccess && onSuccess({ uid: cred.user.uid, displayName, email: cred.user.email, role, isGuest: false });
      } else {
        const u = { uid: 'demo_customer_1', displayName: name || email.split('@')[0], email, role: 'customer', isGuest: false };
        sessionStorage.setItem(KEY, JSON.stringify(u)); b.remove(); showToast(`Signed in: ${email}`, 'success');
        onSuccess && onSuccess(u);
      }
    } catch (err) { showToast(err.message || 'Auth failed', 'error'); }
    finally { setBusy(false); }
  };
  b.querySelector('#sw-auth-f').addEventListener('submit', (e) => { e.preventDefault(); run(false); });
  b.querySelector('#sw-reg').addEventListener('click', () => run(true));
  b.querySelector('#sw-forgot').addEventListener('click', async () => {
    const email = (b.querySelector('#sw-auth-f')?.email?.value || '').trim();
    if (!email || !email.includes('@')) return showToast('Enter your registered email above first.', 'error');
    setBusy(true);
    try {
      if (isFirebaseConfigured()) {
        const fb = await getFirebaseServices();
        await fb.authMod.sendPasswordResetEmail(fb.auth, email);
        showToast(`Password reset link sent to ${email}. Check Inbox/Spam.`, 'success');
      } else {
        showToast('Password reset requires live Firebase Auth.', 'info');
      }
    } catch (err) { showToast(err.message || 'Could not send reset email', 'error'); }
    finally { setBusy(false); }
  });
  document.body.appendChild(b);
}
