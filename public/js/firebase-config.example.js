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

export const FIREBASE_CONFIG = window.__SWADZY_FIREBASE_CONFIG__ || DEFAULT_CONFIG;
export const FIREBASE_REGION = 'asia-south1';
export const USE_SPARK_DIRECT_FIRESTORE = false;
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
