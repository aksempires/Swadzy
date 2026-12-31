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

export const FIREBASE_CONFIG = window.__SWADZY_FIREBASE_CONFIG__ || DEFAULT_CONFIG;
export const FIREBASE_REGION = 'asia-south1';
export const USE_SPARK_DIRECT_FIRESTORE = true; // 100% Free Spark Plan mode (no Blaze Cloud Functions needed)

/**
 * Free / Open-Source Mapping & Routing Configuration (Zero Billing Account Required).
 * All endpoints can be overridden via window.__SWADZY_* globals or self-hosted servers as traffic scales.
 * Notice: Public OpenStreetMap tile servers, public OSRM demo servers and Nominatim have fair-use rate limits.
 */
export const MAPS_CONFIG = {
  tileUrl: window.__SWADZY_TILE_URL__ || 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
  tileAttribution: window.__SWADZY_TILE_ATTRIBUTION__ || '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors',
  routingProvider: window.__SWADZY_ROUTING_PROVIDER__ || 'OSRM',
  osrmUrl: window.__SWADZY_OSRM_URL__ || 'https://router.project-osrm.org',
  nominatimUrl: window.__SWADZY_NOMINATIM_URL__ || 'https://nominatim.openstreetmap.org'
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
