import { MAPS_CONFIG } from './firebase-config.js';

const routeCache = new Map();
const ROUTE_CACHE_TTL_MS = 25000;
const geocodeCache = new Map();

export function isValidCoords(pt) {
  if (!pt || typeof pt !== 'object') return false;
  const lat = Number(pt.lat);
  const lng = Number(pt.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
  if (Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001) return false;
  return true;
}

export function haversineKm(lat1, lng1, lat2, lng2) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  return haversineKm(lat1, lng1, lat2, lng2) * 1000;
}

function routeCacheKey(from, to) {
  return `${Number(from.lat).toFixed(4)},${Number(from.lng).toFixed(4)}->${Number(to.lat).toFixed(4)},${Number(to.lng).toFixed(4)}`;
}

/**
 * Computes road distance, ETA, and polyline geometry using configured free OSRM server.
 * STRICT TRUTHFULNESS POLICY:
 * - When routing service succeeds: returns road distance, ETA, and GeoJSON polyline.
 * - When routing service is unavailable: returns straight-line distance explicitly labelled
 *   "approx. X km" and etaMins: null / "ETA unavailable" (never fabricates road distance or ETA).
 */
export async function computeDistanceAndEta(from, to, { includeGeometry = true, timeoutMs = 7000 } = {}) {
  if (!isValidCoords(from) || !isValidCoords(to)) {
    return {
      distanceKm: null,
      etaMins: null,
      isApproximate: true,
      routeCoords: null,
      source: 'UNAVAILABLE',
      distanceLabel: 'Distance unavailable',
      etaLabel: 'ETA unavailable',
      label: 'Location coordinates unavailable'
    };
  }

  const key = routeCacheKey(from, to);
  const cached = routeCache.get(key);
  if (cached && (Date.now() - cached.ts) < ROUTE_CACHE_TTL_MS) {
    return cached.data;
  }

  if (MAPS_CONFIG.routingProvider === 'OSRM' && MAPS_CONFIG.osrmUrl) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const base = String(MAPS_CONFIG.osrmUrl).replace(/\/+$/, '');
      const overview = includeGeometry ? 'full&geometries=geojson' : 'false';
      const url = `${base}/route/v1/driving/${Number(from.lng)},${Number(from.lat)};${Number(to.lng)},${Number(to.lat)}?overview=${overview}`;
      const r = await fetch(url, controller ? { signal: controller.signal } : undefined);
      if (r.ok) {
        const d = await r.json();
        const rt = d.routes && d.routes[0];
        if (rt && Number.isFinite(Number(rt.distance)) && Number.isFinite(Number(rt.duration))) {
          const km = Number((Number(rt.distance) / 1000).toFixed(2));
          const mins = Math.max(1, Math.ceil(Number(rt.duration) / 60));
          const routeCoords = Array.isArray(rt.geometry?.coordinates)
            ? rt.geometry.coordinates.map(([lng, lat]) => [lat, lng])
            : null;
          const result = {
            distanceKm: km,
            etaMins: mins,
            isApproximate: false,
            routeCoords,
            source: 'OSRM',
            distanceLabel: `${km} km`,
            etaLabel: `~${mins} min`,
            label: `${km} km • ~${mins} min`
          };
          routeCache.set(key, { ts: Date.now(), data: result });
          return result;
        }
      }
    } catch (_) {
      // Routing server temporarily unavailable or timed out — fall through to truthful straight-line fallback
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const km = Number(haversineKm(Number(from.lat), Number(from.lng), Number(to.lat), Number(to.lng)).toFixed(2));
  const fallback = {
    distanceKm: km,
    etaMins: null,
    isApproximate: true,
    routeCoords: null,
    source: 'HAVERSINE_FALLBACK',
    distanceLabel: `approx. ${km} km`,
    etaLabel: 'ETA unavailable',
    label: `approx. ${km} km • ETA unavailable`
  };
  return fallback;
}

/**
 * Rate-limited Nominatim geocoding helper ONLY for addresses lacking saved coordinates.
 * Never guesses coordinates — returns null if address cannot be geocoded.
 */
export async function geocodeAddressSafe(addressText) {
  const q = String(addressText || '').trim();
  if (q.length < 5 || !MAPS_CONFIG.nominatimUrl) return null;
  const cacheKey = q.toLowerCase();
  if (geocodeCache.has(cacheKey)) return geocodeCache.get(cacheKey);
  try {
    const base = String(MAPS_CONFIG.nominatimUrl).replace(/\/+$/, '');
    const r = await fetch(`${base}/search?format=json&limit=1&q=${encodeURIComponent(q)}`, {
      headers: { Accept: 'application/json' }
    });
    if (!r.ok) { geocodeCache.set(cacheKey, null); return null; }
    const rows = await r.json();
    const first = Array.isArray(rows) ? rows[0] : null;
    if (first && Number.isFinite(Number(first.lat)) && Number.isFinite(Number(first.lon))) {
      const coords = { lat: Number(first.lat), lng: Number(first.lon), geocoded: true };
      geocodeCache.set(cacheKey, coords);
      return coords;
    }
  } catch (_) {}
  geocodeCache.set(cacheKey, null);
  return null;
}

export function isLocationStale(ts, limitMs = 90000) {
  return !ts || (Date.now() - Number(ts) > limitMs);
}

export function requestBrowserGps() {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) return reject(new Error('GPS not supported in this browser.'));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({
        lat: p.coords.latitude,
        lng: p.coords.longitude,
        accuracyMeters: Math.round(p.coords.accuracy || 0),
        timestampMs: Date.now()
      }),
      (e) => reject(new Error(
        e.code === 1
          ? 'Location permission denied.'
          : e.code === 2
            ? 'GPS position unavailable. Please turn on device location.'
            : 'GPS request timed out.'
      )),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 }
    );
  });
}

export function normalizePhoneForTel(rawPhone) {
  const raw = String(rawPhone || '').trim();
  if (!raw) return { valid: false, display: '', telHref: '' };
  const hasPlus = raw.startsWith('+');
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return { valid: false, display: '', telHref: '' };
  }
  const normalized = hasPlus ? `+${digits}` : (digits.length === 10 ? `+91${digits}` : digits);
  return { valid: true, display: raw, telHref: `tel:${normalized}` };
}

export function buildExternalNavUrl(dest, origin = null, fallbackAddress = '') {
  if (isValidCoords(dest)) {
    if (isValidCoords(origin)) {
      return `https://www.openstreetmap.org/directions?engine=fossgis_osrm_car&route=${encodeURIComponent(`${origin.lat},${origin.lng};${dest.lat},${dest.lng}`)}`;
    }
    return `https://www.openstreetmap.org/?mlat=${encodeURIComponent(dest.lat)}&mlon=${encodeURIComponent(dest.lng)}#map=16/${encodeURIComponent(dest.lat)}/${encodeURIComponent(dest.lng)}`;
  }
  const q = String(fallbackAddress || '').trim();
  if (q) {
    return `https://www.openstreetmap.org/search?query=${encodeURIComponent(q)}`;
  }
  return '';
}
