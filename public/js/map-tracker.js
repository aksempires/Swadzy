import { MAPS_CONFIG } from './firebase-config.js';
import { isValidCoords } from './geo-utils.js';

const mapInstances = new Map();

function createDivIcon(L, emoji, bgColor, label) {
  return L.divIcon({
    className: 'swadzy-map-pin-wrap',
    html: `<div class="swadzy-map-pin" style="background:${bgColor}" title="${label}"><span>${emoji}</span></div>`,
    iconSize: [34, 34],
    iconAnchor: [17, 34],
    popupAnchor: [0, -32]
  });
}

export function destroyMap(containerId) {
  const existing = mapInstances.get(containerId);
  if (existing && existing.map) {
    try { existing.map.remove(); } catch (_) {}
  }
  mapInstances.delete(containerId);
}

export function cleanupDetachedMaps() {
  for (const [id, entry] of mapInstances.entries()) {
    const el = document.getElementById(id);
    if (!el || el !== entry.container) {
      try { entry.map && entry.map.remove(); } catch (_) {}
      mapInstances.delete(id);
    }
  }
}

/**
 * Mounts or smoothly updates an interactive Leaflet + OpenStreetMap map.
 * Never throws if Leaflet failed to load (e.g., offline/blocked CDN) — returns { ok: false }.
 */
export function renderOrUpdateTrackingMap(containerId, {
  riderCoords = null,
  destCoords = null,
  pickupCoords = null,
  routeCoords = null,
  riderLabel = 'Delivery Partner',
  destLabel = 'Delivery Destination',
  pickupLabel = 'Restaurant Pickup'
} = {}) {
  const el = document.getElementById(containerId);
  if (!el) return { ok: false, reason: 'missing_container' };

  const L = typeof window !== 'undefined' ? window.L : null;
  if (!L) {
    el.innerHTML = `<div class="map-fallback-box">Interactive map unavailable right now. Live order status &amp; distance updates continue normally.</div>`;
    return { ok: false, reason: 'leaflet_unavailable' };
  }

  const validPoints = [];
  if (isValidCoords(riderCoords)) validPoints.push([Number(riderCoords.lat), Number(riderCoords.lng)]);
  if (isValidCoords(destCoords)) validPoints.push([Number(destCoords.lat), Number(destCoords.lng)]);
  if (isValidCoords(pickupCoords)) validPoints.push([Number(pickupCoords.lat), Number(pickupCoords.lng)]);

  if (!validPoints.length) {
    destroyMap(containerId);
    el.innerHTML = `<div class="map-fallback-box">Waiting for GPS coordinates to display live map...</div>`;
    return { ok: false, reason: 'no_coords' };
  }

  let entry = mapInstances.get(containerId);
  if (entry && entry.container !== el) {
    destroyMap(containerId);
    entry = null;
  }

  if (!entry) {
    el.innerHTML = '';
    const map = L.map(el, {
      zoomControl: true,
      attributionControl: true,
      scrollWheelZoom: false
    }).setView(validPoints[0], 15);

    L.tileLayer(MAPS_CONFIG.tileUrl, {
      attribution: MAPS_CONFIG.tileAttribution,
      maxZoom: 19
    }).addTo(map);

    entry = {
      container: el,
      map,
      riderMarker: null,
      destMarker: null,
      pickupMarker: null,
      routeLine: null,
      fittedOnce: false
    };
    mapInstances.set(containerId, entry);
  }

  const { map } = entry;

  // Rider marker
  if (isValidCoords(riderCoords)) {
    const pos = [Number(riderCoords.lat), Number(riderCoords.lng)];
    if (!entry.riderMarker) {
      entry.riderMarker = L.marker(pos, { icon: createDivIcon(L, '&#128757;', '#F25222', riderLabel) })
        .addTo(map)
        .bindPopup(`<strong>${riderLabel}</strong>`);
    } else {
      entry.riderMarker.setLatLng(pos);
    }
  } else if (entry.riderMarker) {
    map.removeLayer(entry.riderMarker);
    entry.riderMarker = null;
  }

  // Destination marker
  if (isValidCoords(destCoords)) {
    const pos = [Number(destCoords.lat), Number(destCoords.lng)];
    if (!entry.destMarker) {
      entry.destMarker = L.marker(pos, { icon: createDivIcon(L, '&#127968;', '#1F8A4C', destLabel) })
        .addTo(map)
        .bindPopup(`<strong>${destLabel}</strong>`);
    } else {
      entry.destMarker.setLatLng(pos);
    }
  } else if (entry.destMarker) {
    map.removeLayer(entry.destMarker);
    entry.destMarker = null;
  }

  // Optional pickup restaurant marker
  if (isValidCoords(pickupCoords)) {
    const pos = [Number(pickupCoords.lat), Number(pickupCoords.lng)];
    if (!entry.pickupMarker) {
      entry.pickupMarker = L.marker(pos, { icon: createDivIcon(L, '&#127869;', '#340808', pickupLabel) })
        .addTo(map)
        .bindPopup(`<strong>${pickupLabel}</strong>`);
    } else {
      entry.pickupMarker.setLatLng(pos);
    }
  } else if (entry.pickupMarker) {
    map.removeLayer(entry.pickupMarker);
    entry.pickupMarker = null;
  }

  // Road route polyline (OSRM GeoJSON) or clear if unavailable
  if (entry.routeLine) {
    map.removeLayer(entry.routeLine);
    entry.routeLine = null;
  }
  if (Array.isArray(routeCoords) && routeCoords.length >= 2) {
    entry.routeLine = L.polyline(routeCoords, {
      color: '#1F8A4C',
      weight: 4,
      opacity: 0.9
    }).addTo(map);
  }

  // Fit bounds smoothly
  const boundsPoints = [...validPoints];
  if (Array.isArray(routeCoords) && routeCoords.length >= 2) {
    boundsPoints.push(routeCoords[0], routeCoords[routeCoords.length - 1]);
  }
  if (boundsPoints.length >= 2) {
    map.fitBounds(L.latLngBounds(boundsPoints), { padding: [36, 36], maxZoom: 16 });
  } else {
    map.setView(boundsPoints[0], 15);
  }
  setTimeout(() => { try { map.invalidateSize(); } catch (_) {} }, 120);
  return { ok: true };
}
