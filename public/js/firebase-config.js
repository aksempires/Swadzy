/**
 * Swadzy – Live Firebase Web Client Configuration
 * Connected to Firebase Project: swadzy-food-delivery (Spark Plan - 100% Free)
 */
const DEFAULT_CONFIG = {
  apiKey: "AIzaSyBzfnEr5WW6I8CNa6xFwQmgv6SmDniyU60",
  authDomain: "swadzy-food-delivery.firebaseapp.com",
  projectId: "swadzy-food-delivery",
  storageBucket: "swadzy-food-delivery.firebasestorage.app",
  messagingSenderId: "103954204344",
  appId: "1:103954204344:web:2f973b1f2300056609d64d"
};

const _envGlobal = typeof window !== 'undefined' ? window : globalThis;

export const FIREBASE_CONFIG = _envGlobal.__SWADZY_FIREBASE_CONFIG__ || DEFAULT_CONFIG;
export const FIREBASE_REGION = 'asia-south1';
export const USE_SPARK_DIRECT_FIRESTORE = true; // 100% Free Spark Plan mode (no Blaze Cloud Functions needed)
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
