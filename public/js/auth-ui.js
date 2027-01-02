import { isFirebaseConfigured } from './firebase-config.js';
import { getFirebaseServices } from './firebase-client.js';
import { escapeHtml, showToast } from './ui-utils.js';

const KEY = 'swadzy_demo_user';
const RESEND_COOLDOWN_MS = 60_000;
let lastVerificationSentAt = 0;
let redirectResultHandled = false;

export function getGuestUser() {
  return {
    uid: null,
    displayName: 'Sign In',
    fullName: '',
    email: '',
    emailVerified: false,
    phoneNumber: '',
    authProvider: 'guest',
    accountStatus: 'GUEST',
    role: 'guest',
    isGuest: true
  };
}

export function getCurrentDemoUser(role = 'customer') {
  if (isFirebaseConfigured()) {
    return getGuestUser();
  }
  try {
    const r = sessionStorage.getItem(KEY);
    if (r) return JSON.parse(r);
  } catch (_) {}
  return {
    uid: `demo_${role}_1`,
    displayName: role === 'customer' ? 'Guest User' : `Demo ${role}`,
    fullName: role === 'customer' ? 'Guest User' : `Demo ${role}`,
    email: `${role}@swadzy.demo`,
    emailVerified: true,
    phoneNumber: '',
    authProvider: 'demo',
    accountStatus: 'ACTIVE',
    role,
    isGuest: role === 'customer'
  };
}

export function deriveAuthProvider(firebaseUser) {
  const providers = Array.isArray(firebaseUser?.providerData)
    ? firebaseUser.providerData.map((p) => String(p?.providerId || '').toLowerCase()).filter(Boolean)
    : [];
  if (providers.includes('google.com') && providers.includes('password')) return 'google+password';
  if (providers.includes('google.com')) return 'google';
  if (providers.includes('phone')) return 'phone';
  if (providers.includes('password')) return 'password';
  return providers[0] || 'password';
}

export function isCustomerVerifiedUser(user) {
  if (!user || user.isGuest || !user.uid) return false;
  if (user.role && user.role !== 'customer' && user.role !== 'guest') return true;
  if (user.authProvider === 'google' || user.authProvider === 'google+password' || user.authProvider === 'phone' || user.authProvider === 'demo') return true;
  return user.emailVerified === true;
}

export function mapAuthErrorMessage(err) {
  const code = String(err?.code || '').toLowerCase();
  const map = {
    'auth/email-already-in-use': 'An account already exists with this email. Please Sign In or Continue with Google.',
    'auth/invalid-email': 'Please enter a valid email address.',
    'auth/weak-password': 'Password must be at least 6 characters long.',
    'auth/wrong-password': 'Incorrect email or password. Try again or use Forgot Password.',
    'auth/invalid-credential': 'Incorrect email or password. If you signed up with Google, use "Continue with Google".',
    'auth/user-not-found': 'No account found with this email. Please Create Account first.',
    'auth/too-many-requests': 'Too many attempts. Please wait a few minutes before trying again.',
    'auth/popup-closed-by-user': 'Google sign-in popup was closed before completing login.',
    'auth/cancelled-popup-request': 'Another sign-in window is already open.',
    'auth/popup-blocked': 'Popup was blocked by your browser. Redirecting to Google Sign-In...',
    'auth/unauthorized-domain': 'This domain is not authorized in Firebase Console -> Authentication -> Authorized domains.',
    'auth/account-exists-with-different-credential': 'An account with this email already exists using a different sign-in method. Sign in with your original method first.',
    'auth/network-request-failed': 'Network error. Please check your internet connection and try again.',
    'auth/user-disabled': 'This account has been disabled. Please contact Swadzy Support.',
    'auth/billing-not-enabled': 'Mobile SMS OTP requires Firebase Blaze plan (Phone Auth). Use Continue with Google or Email/Password for free.',
    'auth/operation-not-allowed': 'Phone OTP sign-in is not enabled in Firebase Console -> Authentication -> Sign-in method.',
    'auth/invalid-phone-number': 'Enter a valid mobile number with country code (e.g. +919876543210).',
    'auth/invalid-verification-code': 'Incorrect OTP code. Please check the SMS and try again.',
    'auth/code-expired': 'OTP has expired. Please request a fresh OTP.'
  };
  return map[code] || err?.message || 'Authentication failed. Please try again.';
}

async function buildNormalizedUser(firebaseUser, forceRefresh = false) {
  let role = 'customer';
  let tokenEmailVerified = Boolean(firebaseUser.emailVerified);
  let signInProvider = '';

  try {
    const tk = await firebaseUser.getIdTokenResult(forceRefresh);
    if (tk.claims?.role) role = tk.claims.role;
    if (tk.claims?.email_verified === true) tokenEmailVerified = true;
    signInProvider = String(tk.claims?.firebase?.sign_in_provider || '').toLowerCase();
  } catch (_) {}

  const authProvider = signInProvider === 'google.com' ? 'google' : (signInProvider === 'phone' ? 'phone' : deriveAuthProvider(firebaseUser));
  const isTrustedProvider = authProvider === 'google' || authProvider === 'google+password' || authProvider === 'phone' || signInProvider === 'google.com' || signInProvider === 'phone';
  const emailVerified = isTrustedProvider ? true : Boolean(firebaseUser.emailVerified && tokenEmailVerified);
  const fullName = (firebaseUser.displayName || (firebaseUser.email ? firebaseUser.email.split('@')[0] : 'Account')).trim();

  return {
    uid: firebaseUser.uid,
    displayName: fullName,
    fullName,
    email: firebaseUser.email || '',
    emailVerified,
    phoneNumber: firebaseUser.phoneNumber || '',
    authProvider,
    accountStatus: emailVerified ? 'ACTIVE' : 'PENDING_VERIFICATION',
    role,
    isGuest: false
  };
}

/**
 * Syncs verified Firebase customer identity with Cloudflare Worker -> Firestore customerProfiles/{uid}.
 * Never sends privileged flags (role/emailVerified/accountStatus); server reads them from the signed JWT.
 */
export async function syncCustomerProfileWithBackend(firebaseUser, extra = {}) {
  if (!isFirebaseConfigured() || !firebaseUser) return null;
  try {
    const tk = await firebaseUser.getIdTokenResult(false);
    if (tk.claims?.role && tk.claims.role !== 'customer') return null;

    const idToken = await firebaseUser.getIdToken(false);
    const payload = {};
    if (extra.fullName || firebaseUser.displayName) {
      payload.fullName = String(extra.fullName || firebaseUser.displayName).trim().slice(0, 80);
    }
    if (extra.phoneNumber) {
      payload.phoneNumber = String(extra.phoneNumber).trim().slice(0, 20);
    }

    const res = await fetch('/api/customer/auth/sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data.code === 'DUPLICATE_EMAIL_CONFLICT') {
        const dupErr = Object.assign(
          new Error(data.error || 'An account with this email already exists. Please sign in with your original method.'),
          { code: 'DUPLICATE_EMAIL_CONFLICT' }
        );
        if (extra.throwOnConflict) throw dupErr;
        showToast(dupErr.message, 'error');
      }
      return null;
    }
    return data.profile || null;
  } catch (err) {
    if (extra.throwOnConflict && err?.code === 'DUPLICATE_EMAIL_CONFLICT') throw err;
    return null;
  }
}

export async function processPendingGoogleRedirect() {
  if (!isFirebaseConfigured() || redirectResultHandled) return null;
  redirectResultHandled = true;
  try {
    const fb = await getFirebaseServices();
    if (!fb?.authMod?.getRedirectResult) return null;
    const result = await fb.authMod.getRedirectResult(fb.auth);
    if (result?.user) {
      await syncCustomerProfileWithBackend(result.user, { fullName: result.user.displayName || '' });
      const normalized = await buildNormalizedUser(result.user, true);
      showToast(`Signed in with Google as ${normalized.fullName}`, 'success');
      return normalized;
    }
  } catch (err) {
    showToast(mapAuthErrorMessage(err), 'error');
  }
  return null;
}

export async function resendVerificationEmail() {
  if (!isFirebaseConfigured()) {
    showToast('Email verification requires live Firebase Auth.', 'info');
    return { ok: false };
  }
  const now = Date.now();
  const waitMs = RESEND_COOLDOWN_MS - (now - lastVerificationSentAt);
  if (waitMs > 0) {
    const secs = Math.ceil(waitMs / 1000);
    throw new Error(`Please wait ${secs}s before requesting another verification link.`);
  }
  const fb = await getFirebaseServices();
  const user = fb.auth.currentUser;
  if (!user) throw new Error('Please sign in first.');
  await user.reload();
  if (user.emailVerified) {
    await user.getIdToken(true);
    await syncCustomerProfileWithBackend(user);
    return { ok: true, alreadyVerified: true };
  }
  const actionSettings = typeof window !== 'undefined' && window.location?.origin
    ? { url: `${window.location.origin}/index.html`, handleCodeInApp: false }
    : undefined;
  await fb.authMod.sendEmailVerification(user, actionSettings);
  lastVerificationSentAt = Date.now();
  return { ok: true, alreadyVerified: false };
}

export async function refreshVerificationStatus(onChange) {
  if (!isFirebaseConfigured()) return { verified: true, user: getCurrentDemoUser('customer') };
  const fb = await getFirebaseServices();
  const user = fb.auth.currentUser;
  if (!user) throw new Error('No active session found. Please sign in again.');
  await user.reload();
  // Force-refresh ID token so Firebase embeds updated email_verified: true claim for Worker validation
  await user.getIdToken(true);
  const normalized = await buildNormalizedUser(user, false);
  if (normalized.emailVerified) {
    await syncCustomerProfileWithBackend(user);
  }
  if (typeof onChange === 'function') onChange(normalized);
  return { verified: normalized.emailVerified, user: normalized };
}

export async function subscribeAuthState(onChange) {
  if (!isFirebaseConfigured()) return;
  try {
    const fb = await getFirebaseServices();
    await processPendingGoogleRedirect();

    fb.authMod.onAuthStateChanged(fb.auth, async (user) => {
      if (user) {
        const normalized = await buildNormalizedUser(user, false);
        if (normalized.role === 'customer') {
          syncCustomerProfileWithBackend(user).catch(() => {});
        }
        onChange(normalized);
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
  const el = document.getElementById(id);
  if (!el) return;
  const isCustomerPage = document.body.classList.contains('customer-page');
  if (isFirebaseConfigured() && isCustomerPage) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = isFirebaseConfigured()
    ? `<div class="env-banner live"><strong>LIVE FIREBASE CONNECTED</strong> — Swadzy Staff Portal</div>`
    : `<div class="env-banner"><strong>DEMO SANDBOX MODE</strong> — Firebase keys not configured yet.</div>`;
}

function shouldPreferRedirectForGoogle() {
  if (typeof window === 'undefined') return false;
  const isStandalonePwa = Boolean(
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    window.navigator?.standalone === true
  );
  const ua = String(window.navigator?.userAgent || '');
  const isInAppWebView = /FBAN|FBAV|Instagram|Line\/|wv\)/i.test(ua);
  return isStandalonePwa || isInAppWebView;
}

export function openAuthModal(onSuccess, options = {}) {
  const initialMode = ['register', 'forgot', 'verify', 'phone'].includes(options.mode)
    ? options.mode
    : 'login';

  const b = document.createElement('div');
  b.className = 'modal-backdrop';

  const state = {
    mode: initialMode,
    busy: false,
    feedbackType: '',
    feedbackMsg: '',
    pendingEmail: options.email || '',
    pendingPhone: '',
    otpConfirmation: null
  };

  const googleSvg = `<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.611 20.083H42V20H24v8h11.303C33.655 32.657 29.215 36 24 36c-6.627 0-12-5.373-12-12s5.373-12 12-12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 12.955 4 4 12.955 4 24s8.955 20 20 20 20-8.955 20-20c0-1.341-.138-2.65-.389-3.917z"/><path fill="#FF3D00" d="M6.306 14.691l6.571 4.819C14.655 15.108 18.961 12 24 12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 16.318 4 9.656 8.337 6.306 14.691z"/><path fill="#4CAF50" d="M24 44c5.166 0 9.86-1.977 13.409-5.192l-6.19-5.238A11.91 11.91 0 0 1 24 36c-5.202 0-9.619-3.317-11.283-7.946l-6.522 5.025C9.505 39.556 16.227 44 24 44z"/><path fill="#1976D2" d="M43.611 20.083H42V20H24v8h11.303a12.04 12.04 0 0 1-4.087 5.571l.003-.002 6.19 5.238C36.971 39.205 44 34 44 24c0-1.341-.138-2.65-.389-3.917z"/></svg>`;

  const setFeedback = (type, msg) => {
    state.feedbackType = type;
    state.feedbackMsg = msg;
    const box = b.querySelector('#sw-auth-feedback');
    if (box) {
      box.className = `auth-feedback ${type ? `auth-feedback-${type}` : 'hidden'}`;
      box.textContent = msg || '';
    }
  };

  const setBusy = (busy) => {
    state.busy = busy;
    b.querySelectorAll('button, input').forEach((el) => {
      if (!el.hasAttribute('data-c')) el.disabled = busy;
    });
  };

  const renderModal = () => {
    const titleMap = {
      login: 'Sign In to Swazy',
      register: 'Create Swazy Account',
      phone: 'Mobile Number & OTP',
      forgot: 'Reset Your Password',
      verify: 'Verify Your Email'
    };

    const feedbackHtml = `<div id="sw-auth-feedback" role="alert" class="auth-feedback ${state.feedbackType ? `auth-feedback-${state.feedbackType}` : 'hidden'}">${escapeHtml(state.feedbackMsg)}</div>`;

    let bodyHtml = '';
    if (state.mode === 'verify') {
      bodyHtml = `
        <div class="auth-verify-card">
          <div class="auth-verify-icon">&#9993;</div>
          <h4 style="margin:6px 0">Verification Email Sent</h4>
          <p style="margin:0 0 12px;color:var(--text-secondary);font-size:0.9rem">
            We sent a verification link to <strong>${escapeHtml(state.pendingEmail || 'your email')}</strong>.
            Open the email (check Spam/Promotions too) and click the link to activate your Swadzy account.
          </p>
          <p style="margin:0 0 14px;font-size:0.82rem;color:var(--warning);background:var(--warning-bg);padding:8px 10px;border-radius:8px">
            Unverified accounts cannot place orders or use Cash on Delivery (COD).
          </p>
          <div style="display:flex;flex-direction:column;gap:8px">
            <button type="button" id="sw-check-verified" class="btn btn-primary btn-block">I've Verified — Check Status</button>
            <button type="button" id="sw-resend-verify" class="btn btn-secondary btn-block">Resend Verification Link</button>
            <button type="button" id="sw-verify-signout" class="btn btn-outline btn-block btn-sm">Sign Out / Use Another Account</button>
          </div>
        </div>
      `;
    } else if (state.mode === 'phone') {
      bodyHtml = `
        <div class="auth-tabs auth-tabs-3" role="tablist">
          <button type="button" role="tab" aria-selected="false" class="auth-tab" data-mode="login">Sign In</button>
          <button type="button" role="tab" aria-selected="false" class="auth-tab" data-mode="register">Create Account</button>
          <button type="button" role="tab" aria-selected="true" class="auth-tab active" data-mode="phone">Mobile OTP</button>
        </div>
        <form id="sw-phone-form" novalidate>
          <p style="margin:0 0 12px;font-size:0.84rem;color:var(--text-secondary)">
            Sign in with your mobile number via Firebase Phone OTP (requires Firebase Phone Auth enabled).
          </p>
          <div class="form-group">
            <label for="sw-phone-input">Mobile Number (with +91)</label>
            <input class="input" id="sw-phone-input" type="tel" name="phone" required value="${escapeHtml(state.pendingPhone || '+91')}" placeholder="+919876543210" />
          </div>
          ${state.otpConfirmation ? `
            <div class="form-group">
              <label for="sw-otp-code">Enter 6-Digit SMS OTP</label>
              <input class="input" id="sw-otp-code" type="text" inputmode="numeric" maxlength="6" name="otp" required placeholder="123456" />
            </div>
            <button type="submit" id="sw-verify-otp" class="btn btn-primary btn-block">Verify OTP &amp; Continue</button>
          ` : `
            <div id="sw-recaptcha-box" style="margin-bottom:10px"></div>
            <button type="submit" id="sw-send-otp" class="btn btn-primary btn-block">Send OTP via Firebase</button>
          `}
          <div class="auth-footer-links">
            <button type="button" class="auth-link-btn" data-mode="login">&larr; Use Google or Email instead</button>
          </div>
        </form>
      `;
    } else if (state.mode === 'forgot') {
      bodyHtml = `
        <form id="sw-forgot-form" novalidate>
          <p style="margin:0 0 14px;font-size:0.88rem;color:var(--text-secondary)">
            Enter your registered email address and we will send a secure password reset link via Firebase.
          </p>
          <div class="form-group">
            <label for="sw-forgot-email">Email Address</label>
            <input class="input" id="sw-forgot-email" type="email" name="email" autocomplete="email" required value="${escapeHtml(state.pendingEmail)}" placeholder="you@example.com" />
          </div>
          <button type="submit" id="sw-send-reset" class="btn btn-primary btn-block">Send Password Reset Link</button>
          <div class="auth-footer-links">
            <button type="button" class="auth-link-btn" data-mode="login">&larr; Back to Sign In</button>
          </div>
        </form>
      `;
    } else {
      const isReg = state.mode === 'register';
      bodyHtml = `
        <div class="auth-tabs auth-tabs-3" role="tablist">
          <button type="button" role="tab" aria-selected="${!isReg}" class="auth-tab ${!isReg ? 'active' : ''}" data-mode="login">Sign In</button>
          <button type="button" role="tab" aria-selected="${isReg}" class="auth-tab ${isReg ? 'active' : ''}" data-mode="register">Create Account</button>
          <button type="button" role="tab" aria-selected="false" class="auth-tab" data-mode="phone">Mobile OTP</button>
        </div>

        <button type="button" id="sw-google-btn" class="btn btn-google btn-block">
          ${googleSvg}
          <span>Continue with Google</span>
        </button>

        <div class="auth-divider"><span>or continue with email</span></div>

        <form id="sw-auth-f" novalidate>
          ${isReg ? `
            <div class="form-group">
              <label for="sw-name">Full Name</label>
              <input class="input" id="sw-name" type="text" name="name" autocomplete="name" required minlength="2" maxlength="80" placeholder="Enter your full name" />
            </div>
          ` : ''}
          <div class="form-group">
            <label for="sw-email">Email Address</label>
            <input class="input" id="sw-email" type="email" name="email" autocomplete="email" required value="${escapeHtml(state.pendingEmail)}" placeholder="you@example.com" />
          </div>
          <div class="form-group">
            <label for="sw-password">Password</label>
            <input class="input" id="sw-password" type="password" name="password" autocomplete="${isReg ? 'new-password' : 'current-password'}" required minlength="6" placeholder="Min 6 characters" />
          </div>
          ${isReg ? `
            <div class="form-group">
              <label for="sw-confirm-password">Confirm Password</label>
              <input class="input" id="sw-confirm-password" type="password" name="confirmPassword" autocomplete="new-password" required minlength="6" placeholder="Re-enter password" />
            </div>
          ` : ''}
          <button type="submit" id="${isReg ? 'sw-reg' : 'sw-signin'}" class="btn btn-primary btn-block">
            ${isReg ? 'Create Account &amp; Send Verification Link' : 'Sign In with Email'}
          </button>
          <div class="auth-footer-links">
            ${!isReg
              ? `<button type="button" id="sw-forgot" class="auth-link-btn" data-mode="forgot">Forgot Password?</button>`
              : `<span style="font-size:0.78rem;color:var(--text-secondary)">Email verification is required before placing orders.</span>`
            }
          </div>
        </form>
      `;
    }

    b.innerHTML = `
      <div class="modal-dialog auth-modal-dialog" role="dialog" aria-modal="true">
        <div class="modal-header">
          <div style="display:flex;align-items:center;gap:10px">
            <img src="/assets/logo/icon-192.png" alt="Swadzy" style="width:32px;height:32px;border-radius:8px" />
            <h3>${titleMap[state.mode]}</h3>
          </div>
          <button type="button" class="modal-close" data-c aria-label="Close">&times;</button>
        </div>
        ${feedbackHtml}
        ${bodyHtml}
      </div>
    `;

    bindEvents();
  };

  const bindEvents = () => {
    b.querySelectorAll('[data-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const emailInput = b.querySelector('input[name="email"]');
        if (emailInput?.value) state.pendingEmail = emailInput.value.trim();
        state.mode = btn.dataset.mode;
        state.feedbackType = '';
        state.feedbackMsg = '';
        renderModal();
      });
    });

    // METHOD 1: GOOGLE AUTHENTICATION
    b.querySelector('#sw-google-btn')?.addEventListener('click', async () => {
      setFeedback('', '');
      setBusy(true);
      try {
        if (!isFirebaseConfigured()) {
          const demoGoogle = {
            uid: 'demo_google_customer_1',
            displayName: 'Google Customer',
            fullName: 'Google Customer',
            email: 'google.customer@swadzy.demo',
            emailVerified: true,
            phoneNumber: '',
            authProvider: 'google',
            accountStatus: 'ACTIVE',
            role: 'customer',
            isGuest: false
          };
          sessionStorage.setItem(KEY, JSON.stringify(demoGoogle));
          b.remove();
          showToast('Signed in with Google (Demo Mode)', 'success');
          onSuccess && onSuccess(demoGoogle);
          return;
        }

        const fb = await getFirebaseServices();
        const provider = new fb.authMod.GoogleAuthProvider();
        provider.addScope('email');
        provider.addScope('profile');
        provider.setCustomParameters({ prompt: 'select_account' });

        if (shouldPreferRedirectForGoogle()) {
          await fb.authMod.signInWithRedirect(fb.auth, provider);
          return;
        }

        let cred;
        try {
          cred = await fb.authMod.signInWithPopup(fb.auth, provider);
        } catch (popupErr) {
          if (popupErr?.code === 'auth/popup-blocked' || popupErr?.code === 'auth/operation-not-supported-in-this-environment') {
            setFeedback('info', 'Popup blocked — redirecting to Google Sign-In...');
            await fb.authMod.signInWithRedirect(fb.auth, provider);
            return;
          }
          throw popupErr;
        }

        try {
          await syncCustomerProfileWithBackend(cred.user, { fullName: cred.user.displayName || '', throwOnConflict: true });
        } catch (syncErr) {
          if (syncErr?.code === 'DUPLICATE_EMAIL_CONFLICT') {
            await fb.authMod.signOut(fb.auth).catch(() => {});
          }
          throw syncErr;
        }
        const normalized = await buildNormalizedUser(cred.user, true);
        b.remove();
        showToast(`Welcome, ${normalized.fullName}!`, 'success');
        onSuccess && onSuccess(normalized);
      } catch (err) {
        const msg = mapAuthErrorMessage(err);
        setFeedback('error', msg);
        showToast(msg, 'error');
      } finally {
        setBusy(false);
      }
    });

    // METHOD 2: EMAIL/PASSWORD LOGIN & REGISTRATION
    b.querySelector('#sw-auth-f')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      const isReg = state.mode === 'register';
      const fullName = (f.name?.value || '').trim();
      const email = (f.email?.value || '').trim().toLowerCase();
      const pw = f.password?.value || '';
      const confirmPw = f.confirmPassword?.value || '';

      if (isReg && fullName.length < 2) {
        return setFeedback('error', 'Please enter your Full Name (at least 2 characters).');
      }
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return setFeedback('error', 'Please enter a valid email address.');
      }
      if (pw.length < 6) {
        return setFeedback('error', 'Password must be at least 6 characters long.');
      }
      if (isReg && pw !== confirmPw) {
        return setFeedback('error', 'Password and Confirm Password do not match.');
      }

      setFeedback('', '');
      setBusy(true);
      try {
        if (!isFirebaseConfigured()) {
          const u = {
            uid: 'demo_customer_1',
            displayName: fullName || email.split('@')[0],
            fullName: fullName || email.split('@')[0],
            email,
            emailVerified: !isReg,
            phoneNumber: '',
            authProvider: 'password',
            accountStatus: isReg ? 'PENDING_VERIFICATION' : 'ACTIVE',
            role: 'customer',
            isGuest: false
          };
          sessionStorage.setItem(KEY, JSON.stringify(u));
          b.remove();
          showToast(`Signed in: ${email}`, 'success');
          onSuccess && onSuccess(u);
          return;
        }

        const fb = await getFirebaseServices();
        if (isReg) {
          const cred = await fb.authMod.createUserWithEmailAndPassword(fb.auth, email, pw);
          if (fullName && fb.authMod.updateProfile) {
            await fb.authMod.updateProfile(cred.user, { displayName: fullName });
          }
          const actionSettings = typeof window !== 'undefined' && window.location?.origin
            ? { url: `${window.location.origin}/index.html`, handleCodeInApp: false }
            : undefined;
          await fb.authMod.sendEmailVerification(cred.user, actionSettings);
          lastVerificationSentAt = Date.now();
          await syncCustomerProfileWithBackend(cred.user, { fullName });
          const normalized = await buildNormalizedUser(cred.user, true);
          onSuccess && onSuccess(normalized);

          state.pendingEmail = email;
          state.mode = 'verify';
          state.feedbackType = 'success';
          state.feedbackMsg = 'Account created! Please verify your email before placing orders.';
          renderModal();
          showToast(`Verification link sent to ${email}`, 'success');
        } else {
          const cred = await fb.authMod.signInWithEmailAndPassword(fb.auth, email, pw);
          await cred.user.reload();
          await cred.user.getIdToken(true);
          const normalized = await buildNormalizedUser(cred.user, false);

          if (normalized.role === 'customer') {
            try {
              await syncCustomerProfileWithBackend(cred.user, { throwOnConflict: true });
            } catch (syncErr) {
              if (syncErr?.code === 'DUPLICATE_EMAIL_CONFLICT') {
                await fb.authMod.signOut(fb.auth).catch(() => {});
              }
              throw syncErr;
            }
          }

          if (!isCustomerVerifiedUser(normalized)) {
            onSuccess && onSuccess(normalized);
            state.pendingEmail = email;
            state.mode = 'verify';
            state.feedbackType = 'warning';
            state.feedbackMsg = 'Your email is not verified yet. Please verify to activate your account and place orders.';
            renderModal();
            showToast('Email verification required before ordering.', 'info');
            return;
          }

          b.remove();
          showToast(`Signed in as ${normalized.fullName}`, 'success');
          onSuccess && onSuccess(normalized);
        }
      } catch (err) {
        const msg = mapAuthErrorMessage(err);
        setFeedback('error', msg);
        showToast(msg, 'error');
      } finally {
        setBusy(false);
      }
    });

    // METHOD 3: MOBILE NUMBER + FIREBASE PHONE OTP (REAL FIREBASE AUTH — ZERO FAKE OTP)
    b.querySelector('#sw-phone-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      const rawPhone = String(f.phone?.value || '').trim().replace(/[\s-]/g, '');
      const phone = rawPhone.startsWith('+') ? rawPhone : (rawPhone.length === 10 ? `+91${rawPhone}` : rawPhone);
      if (!/^\+\d{10,15}$/.test(phone)) {
        return setFeedback('error', 'Enter a valid mobile number with country code (e.g. +919876543210).');
      }
      state.pendingPhone = phone;
      setFeedback('', '');
      setBusy(true);
      try {
        if (!isFirebaseConfigured()) {
          setFeedback('info', 'Firebase Phone OTP requires live Firebase configuration.');
          return;
        }
        const fb = await getFirebaseServices();
        if (!state.otpConfirmation) {
          if (!fb.authMod.RecaptchaVerifier || !fb.authMod.signInWithPhoneNumber) {
            throw new Error('Firebase Phone Auth SDK unavailable.');
          }
          const recaptchaContainer = b.querySelector('#sw-recaptcha-box');
          if (recaptchaContainer) recaptchaContainer.innerHTML = '';
          const verifier = new fb.authMod.RecaptchaVerifier(fb.auth, recaptchaContainer, { size: 'invisible' });
          state.otpConfirmation = await fb.authMod.signInWithPhoneNumber(fb.auth, phone, verifier);
          state.feedbackType = 'success';
          state.feedbackMsg = `OTP sent to ${phone}. Enter the 6-digit SMS code below.`;
          renderModal();
        } else {
          const code = String(f.otp?.value || '').trim();
          if (!/^\d{6}$/.test(code)) {
            setFeedback('error', 'Please enter the 6-digit OTP code.');
            return;
          }
          const cred = await state.otpConfirmation.confirm(code);
          await syncCustomerProfileWithBackend(cred.user, { phoneNumber: phone });
          const normalized = await buildNormalizedUser(cred.user, true);
          b.remove();
          showToast(`Signed in as ${normalized.phoneNumber || normalized.fullName}`, 'success');
          onSuccess && onSuccess(normalized);
        }
      } catch (err) {
        const msg = mapAuthErrorMessage(err);
        setFeedback('error', msg);
        showToast(msg, 'error');
      } finally {
        setBusy(false);
      }
    });

    // FORGOT PASSWORD
    b.querySelector('#sw-forgot-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = (e.target.email?.value || '').trim().toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return setFeedback('error', 'Please enter a valid registered email address.');
      }
      setFeedback('', '');
      setBusy(true);
      try {
        if (isFirebaseConfigured()) {
          const fb = await getFirebaseServices();
          const actionSettings = typeof window !== 'undefined' && window.location?.origin
            ? { url: `${window.location.origin}/index.html`, handleCodeInApp: false }
            : undefined;
          await fb.authMod.sendPasswordResetEmail(fb.auth, email, actionSettings);
          setFeedback('success', `Password reset link sent to ${email}. Check your Inbox and Spam folder.`);
          showToast(`Reset link sent to ${email}`, 'success');
        } else {
          setFeedback('info', 'Password reset requires live Firebase Auth.');
        }
      } catch (err) {
        const msg = mapAuthErrorMessage(err);
        setFeedback('error', msg);
        showToast(msg, 'error');
      } finally {
        setBusy(false);
      }
    });

    // VERIFICATION STATUS CHECK
    b.querySelector('#sw-check-verified')?.addEventListener('click', async () => {
      setFeedback('', '');
      setBusy(true);
      try {
        const res = await refreshVerificationStatus((u) => onSuccess && onSuccess(u));
        if (res.verified) {
          b.remove();
          showToast('Email verified! Your Swadzy account is now active.', 'success');
        } else {
          setFeedback('warning', 'Email is still not verified. Click the link in your inbox, then tap Check Status again.');
        }
      } catch (err) {
        setFeedback('error', err.message || 'Could not refresh verification status.');
      } finally {
        setBusy(false);
      }
    });

    // RESEND VERIFICATION LINK
    b.querySelector('#sw-resend-verify')?.addEventListener('click', async () => {
      setFeedback('', '');
      setBusy(true);
      try {
        const res = await resendVerificationEmail();
        if (res.alreadyVerified) {
          const refreshed = await refreshVerificationStatus((u) => onSuccess && onSuccess(u));
          if (refreshed.verified) {
            b.remove();
            showToast('Email already verified! Account activated.', 'success');
          }
        } else {
          setFeedback('success', `A fresh verification link was sent to ${state.pendingEmail || 'your email'}.`);
          showToast('Verification link resent!', 'success');
        }
      } catch (err) {
        setFeedback('error', mapAuthErrorMessage(err));
      } finally {
        setBusy(false);
      }
    });

    // SIGN OUT FROM VERIFY SCREEN
    b.querySelector('#sw-verify-signout')?.addEventListener('click', async () => {
      setBusy(true);
      await signOutUser((g) => {
        onSuccess && onSuccess(g);
        state.mode = 'login';
        state.feedbackType = 'info';
        state.feedbackMsg = 'Signed out. You can sign in with another account or Continue with Google.';
        renderModal();
      });
      setBusy(false);
    });
  };

  b.addEventListener('click', (e) => {
    if (e.target === b || e.target.hasAttribute('data-c')) b.remove();
  });

  renderModal();
  document.body.appendChild(b);
}
