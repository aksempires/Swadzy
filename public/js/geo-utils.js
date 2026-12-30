import { MAPS_CONFIG } from './firebase-config.js';
export function haversineKm(lat1, lng1, lat2, lng2) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
export async function computeDistanceAndEta(from, to) {
  if (!from || !to || typeof from.lat !== 'number' || typeof to.lat !== 'number') {
    return { distanceKm: null, etaMins: null, isApproximate: true, label: 'Location unavailable' };
  }
  if (MAPS_CONFIG.routingProvider === 'OSRM' && MAPS_CONFIG.osrmUrl) {
    try {
      const r = await fetch(`${MAPS_CONFIG.osrmUrl}/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=false`);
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
  const km = Number(haversineKm(from.lat, from.lng, to.lat, to.lng).toFixed(2));
  const mins = Math.max(3, Math.ceil((km / 20) * 60 + 3));
  return { distanceKm: km, etaMins: mins, isApproximate: true, label: `${km} km (straight-line) • Approx. ${mins} min ETA` };
}
export function isLocationStale(ts, limitMs = 90000) { return !ts || (Date.now() - Number(ts) > limitMs); }
export function requestBrowserGps() {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) return reject(new Error('GPS not supported in this browser.'));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracyMeters: Math.round(p.coords.accuracy || 0), timestampMs: Date.now() }),
      (e) => reject(new Error(e.code === 1 ? 'Location permission denied.' : 'GPS unavailable or timed out.')),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 15000 }
    );
  });
}
