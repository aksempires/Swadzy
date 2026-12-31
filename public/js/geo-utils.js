import { MAPS_CONFIG } from './firebase-config.js';

export const LEGACY_DEFAULT_REWA_COORDS = Object.freeze({ lat: 24.5385, lng: 81.3070 });
export const GPS_ACCURACY_WARN_METERS = 200;

export function parseOptionalCoord(val, min = -180, max = 180) {
  if (val === null || val === undefined || typeof val === 'boolean') return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num < min || num > max) return null;
  return num;
}

export function isDefaultLegacyRewaCoords(lat, lng, locationVerified = false) {
  if (locationVerified === true) return false;
  const a = parseOptionalCoord(lat, -90, 90);
  const o = parseOptionalCoord(lng, -180, 180);
  if (a === null || o === null) return false;
  return Math.abs(a - LEGACY_DEFAULT_REWA_COORDS.lat) < 0.0002 && Math.abs(o - LEGACY_DEFAULT_REWA_COORDS.lng) < 0.0002;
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

export function isLocationStale(ts, limitMs = 90000, nowMs = Date.now()) {
  const n = Number(ts);
  return !Number.isFinite(n) || n <= 0 || (nowMs - n > limitMs);
}

/**
 * Issue 1: After pickup (PICKED_UP / OUT_FOR_DELIVERY), live distance & ETA MUST use ONLY
 * fresh rider phone GPS and customer GPS. Stale or inactive positions are NEVER shown as live.
 */
export async function resolveLiveRiderTracking({ order, riderLocation = null, nowMs = Date.now(), staleLimitMs = 90000 } = {}) {
  const status = String(order?.orderStatus || '');
  const isPickedUp = status === 'PICKED_UP' || status === 'OUT_FOR_DELIVERY';
  const isRiderAssigned = status === 'RIDER_ASSIGNED' || isPickedUp;
  if (!isRiderAssigned) {
    return { isPickedUp: false, isLive: false, isStale: false, riderPin: null, eta: null, message: '' };
  }

  const rLat = parseOptionalCoord(riderLocation?.lat, -90, 90);
  const rLng = parseOptionalCoord(riderLocation?.lng, -180, 180);
  const hasCoords = Boolean(riderLocation && riderLocation.active === true && rLat !== null && rLng !== null);
  const stale = !hasCoords || isLocationStale(riderLocation?.timestampMs, staleLimitMs, nowMs);

  if (!hasCoords || stale) {
    return {
      isPickedUp,
      isLive: false,
      isStale: Boolean(hasCoords && stale),
      riderPin: null,
      eta: null,
      message: isPickedUp
        ? (hasCoords
            ? 'Rider ka live GPS signal purana (stale) hai — naye location ka wait ho raha hai.'
            : 'Rider ka live GPS abhi share nahi ho raha hai.')
        : ''
    };
  }

  const riderPin = {
    lat: rLat,
    lng: rLng,
    label: order?.assignedRiderName ? `${order.assignedRiderName} (Live)` : 'Rider (Live)'
  };

  if (!isPickedUp) {
    return { isPickedUp: false, isLive: true, isStale: false, riderPin, eta: null, message: '' };
  }

  const cLat = parseOptionalCoord(order?.deliveryAddressSnapshot?.lat, -90, 90);
  const cLng = parseOptionalCoord(order?.deliveryAddressSnapshot?.lng, -180, 180);
  if (cLat === null || cLng === null) {
    return {
      isPickedUp: true,
      isLive: true,
      isStale: false,
      riderPin,
      eta: null,
      message: 'Rider live GPS active hai, lekin customer GPS available nahi hai.'
    };
  }

  const eta = await computeDistanceAndEta({ lat: rLat, lng: rLng }, { lat: cLat, lng: cLng });
  return { isPickedUp: true, isLive: true, isStale: false, riderPin, eta, message: '' };
}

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
