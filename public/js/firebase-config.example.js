/**
 * Safe Firebase Web Client Configuration Template
 * Copy values from Firebase Console -> Project Settings -> Your Web App.
 * Note: Firebase Web config values are public project identifiers (not private secrets).
 */
const DEFAULT_CONFIG = {
  apiKey: "YOUR_FIREBASE_WEB_API_KEY",
  authDomain: "your-project-id.firebaseapp.com",
  projectId: "your-project-id",
  storageBucket: "your-project-id.firebasestorage.app",
  messagingSenderId: "000000000000",
  appId: "1:000000000000:web:replace-with-app-id"
};

const _envGlobal = typeof window !== 'undefined' ? window : globalThis;
export const FIREBASE_CONFIG = _envGlobal.__SWADZY_FIREBASE_CONFIG__ || DEFAULT_CONFIG;
export const FIREBASE_REGION = 'asia-south1';
export const USE_SPARK_DIRECT_FIRESTORE = false;
export const MAPS_CONFIG = {
  routingProvider: _envGlobal.__SWADZY_ROUTING_PROVIDER__ || 'NONE',
  osrmUrl: _envGlobal.__SWADZY_OSRM_URL__ || ''
};

export function isFirebaseConfigured() {
  return Boolean(
    FIREBASE_CONFIG &&
    FIREBASE_CONFIG.apiKey &&
    !FIREBASE_CONFIG.apiKey.startsWith('YOUR_') &&
    FIREBASE_CONFIG.projectId &&
    FIREBASE_CONFIG.projectId !== 'your-project-id'
  );
}
