import { MAPS_CONFIG } from './firebase-config.js';

export function parseOptionalCoord(val, min = -180, max = 180) {
  if (val === null || val === undefined || typeof val === 'boolean') return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num < min || num > max) return null;
  return num;
}

export function haversineKm(lat1, lng1, lat2, lng2) {
  const a1 = parseOptionalCoord(lat1, -90, 90);
  const o1 = parseOptionalCoord(lng1, -180, 180);
  const a2 = parseOptionalCoord(lat2, -90, 90);
  const o2 = parseOptionalCoord(lng2, -180, 180);
  if (a1 === null || o1 === null || a2 === null || o2 === null) return null;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(a2 - a1), dLng = rad(o2 - o1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a1)) * Math.cos(rad(a2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export async function computeDistanceAndEta(from, to) {
  const fLat = parseOptionalCoord(from?.lat, -90, 90);
  const fLng = parseOptionalCoord(from?.lng, -180, 180);
  const tLat = parseOptionalCoord(to?.lat, -90, 90);
  const tLng = parseOptionalCoord(to?.lng, -180, 180);
  if (fLat === null || fLng === null || tLat === null || tLng === null) {
    return { distanceKm: null, etaMins: null, isApproximate: true, label: 'Location unavailable' };
  }
  if (MAPS_CONFIG.routingProvider === 'OSRM' && MAPS_CONFIG.osrmUrl) {
    try {
      const r = await fetch(`${MAPS_CONFIG.osrmUrl}/route/v1/driving/${fLng},${fLat};${tLng},${tLat}?overview=false`);
      if (r.ok) {
        const d = await r.json();
        const rt = d.routes && d.routes[0];
        if (rt) {
          const km = Number((rt.distance / 1000).toFixed(2)), mins = Math.max(2, Math.ceil(rt.duration / 60));
          return { distanceKm: km, etaMins: mins, isApproximate: false, label: `${km} km • ~${mins} min (Route ETA)` };
        }
      }
    } catch (_) {}
  }
  const dist = haversineKm(fLat, fLng, tLat, tLng);
  const km = Number(dist.toFixed(2));
  const mins = Math.max(3, Math.ceil((km / 20) * 60 + 3));
  return { distanceKm: km, etaMins: mins, isApproximate: true, label: `${km} km (straight-line) • Approx. ${mins} min ETA` };
}

export function isLocationStale(ts, limitMs = 90000) { return !ts || (Date.now() - Number(ts) > limitMs); }

export function requestBrowserGps() {
  return new Promise((resolve, reject) => {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
      return reject(new Error('GPS not supported in this browser.'));
    }
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracyMeters: Math.round(p.coords.accuracy || 0), timestampMs: Date.now() }),
      (e) => reject(new Error(e.code === 1 ? 'Location permission denied.' : 'GPS unavailable or timed out.')),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 15000 }
    );
  });
}
