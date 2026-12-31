/**
 * SWADZY V4.1.3 — CHECKOUT DOUBLE-TAP LOCK & FORM DRAFT PERSISTENCE
 * Pure, Node-testable state helpers (zero browser globals required).
 */

export const PLACE_ORDER_PROGRESS_MS = 5000;

export function createCheckoutFormStore(initial = {}) {
  const state = {
    line1: String(initial.line1 || ''),
    landmark: String(initial.landmark || ''),
    phone: String(initial.phone || ''),
    instructions: String(initial.instructions || ''),
    couponInput: String(initial.couponInput || ''),
    paymentMethod: String(initial.paymentMethod || 'COD')
  };
  return {
    getAll() {
      return { ...state };
    },
    setField(field, value) {
      if (Object.prototype.hasOwnProperty.call(state, field)) {
        state[field] = String(value ?? '');
      }
      return this.getAll();
    },
    patch(obj = {}) {
      for (const [k, v] of Object.entries(obj || {})) {
        if (Object.prototype.hasOwnProperty.call(state, k) && v !== undefined) {
          state[k] = String(v ?? '');
        }
      }
      return this.getAll();
    },
    clearTransient() {
      state.instructions = '';
      state.couponInput = '';
      state.paymentMethod = 'COD';
    },
    resetAll() {
      state.line1 = '';
      state.landmark = '';
      state.phone = '';
      state.instructions = '';
      state.couponInput = '';
      state.paymentMethod = 'COD';
    }
  };
}

export function createPlaceOrderGuard({ makeKey } = {}) {
  const genKey = typeof makeKey === 'function'
    ? makeKey
    : () => {
        const rand = typeof crypto !== 'undefined' && crypto.getRandomValues
          ? Array.from(crypto.getRandomValues(new Uint8Array(6))).map((b) => b.toString(16).padStart(2, '0')).join('')
          : Math.random().toString(36).slice(2, 10);
        return `idem_${Date.now().toString(36)}_${rand}`;
      };

  let locked = false;
  let startedAtMs = 0;
  let idempotencyKey = null;

  return {
    isLocked() {
      return locked;
    },
    getStartedAtMs() {
      return startedAtMs;
    },
    getElapsedMs(nowMs = Date.now()) {
      return locked && startedAtMs > 0 ? Math.max(0, nowMs - startedAtMs) : 0;
    },
    isSlowOver5s(nowMs = Date.now()) {
      return locked && this.getElapsedMs(nowMs) >= PLACE_ORDER_PROGRESS_MS;
    },
    getIdempotencyKey() {
      if (!idempotencyKey) idempotencyKey = genKey();
      return idempotencyKey;
    },
    resetIdempotencyKey() {
      if (!locked) idempotencyKey = null;
    },
    /**
     * Runs an async place-order action with strict single-flight lock.
     * - Rapid duplicate taps while locked return `{ ignored: true }` without invoking `actionFn`.
     * - On error (or `{ keepKey: true }`), unlocks and REUSES the exact same idempotencyKey on retry.
     * - On success, unlocks and clears the idempotencyKey.
     */
    async run(actionFn) {
      if (locked) return { ignored: true };
      locked = true;
      startedAtMs = Date.now();
      const key = this.getIdempotencyKey();
      try {
        const result = await actionFn(key);
        locked = false;
        startedAtMs = 0;
        if (!result || result.keepKey !== true) {
          idempotencyKey = null;
        }
        return { ignored: false, ok: true, result };
      } catch (err) {
        locked = false;
        startedAtMs = 0;
        // Keep idempotencyKey intact for safe retry!
        throw err;
      }
    }
  };
}
