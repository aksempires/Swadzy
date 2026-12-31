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

export const GPS_ACCURACY_WARN_METERS = 200;

export function evaluateGpsAccuracy(accuracyMeters, thresholdMeters = GPS_ACCURACY_WARN_METERS) {
  const acc = Math.max(0, Math.round(Number(accuracyMeters || 0)));
  const isLowAccuracy = acc > thresholdMeters;
  return {
    accuracyMeters: acc,
    thresholdMeters,
    isLowAccuracy,
    warningMessage: isLowAccuracy
      ? `Aapka GPS location abhi approximate hai (±${acc}m). Sahi location ke liye khuli jagah par jaakar "Retry GPS" dabayein.`
      : ''
  };
}

export function isLocationStale(ts, limitMs = 90000) { return !ts || (Date.now() - Number(ts) > limitMs); }

function getPositionOnce(options) {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({
        lat: p.coords.latitude,
        lng: p.coords.longitude,
        accuracyMeters: Math.round(p.coords.accuracy || 0),
        timestampMs: Date.now()
      }),
      (e) => reject(e),
      options
    );
  });
}

/**
 * BUG-02 FIX: Two-stage real mobile GPS capture.
 * Stage 1: High-accuracy GPS satellite fix (8s timeout).
 * Stage 2: On indoor timeout or unavailable satellite (code 2 or 3), automatically fall back
 *          to network/Wi-Fi/cell location (enableHighAccuracy: false, 12s timeout).
 * Never fakes coordinates and never swallows explicit permission denial (code 1).
 */
export async function requestBrowserGps() {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    throw new Error('Is browser me GPS supported nahi hai.');
  }
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    throw new Error('Mobile GPS ke liye HTTPS connection zaroori hai.');
  }
  try {
    return await getPositionOnce({ enableHighAccuracy: true, timeout: 8000, maximumAge: 15000 });
  } catch (err) {
    if (err && err.code === 1) {
      throw new Error('Location permission denied. Browser Settings me Location Allow karein.');
    }
    try {
      return await getPositionOnce({ enableHighAccuracy: false, timeout: 12000, maximumAge: 60000 });
    } catch (err2) {
      if (err2 && err2.code === 1) {
        throw new Error('Location permission denied. Browser Settings me Location Allow karein.');
      }
      throw new Error('Mobile GPS signal nahi mila. Phone ka Location (GPS) ON karke dobara try karein.');
    }
  }
}
