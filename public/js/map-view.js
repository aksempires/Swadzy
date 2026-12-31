/**
 * SWADZY V4.0.4 — FREE OPEN-SOURCE LIVE TRACKING MAP (Leaflet + OpenStreetMap) & CALL HELPERS
 * Zero paid API keys, zero npm packages, Node-safe (no top-level window access).
 */
import { parseOptionalCoord } from './geo-utils.js';
import { escapeHtml } from './ui-utils.js';

const LEAFLET_CSS = 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css';
const LEAFLET_JS = 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js';

let leafletPromise = null;
const mapInstances = new Map();

export function sanitizeTelHref(phone) {
  const cleaned = String(phone || '').replace(/[^+\d]/g, '');
  if (cleaned.replace(/\+/g, '').length < 7) return '';
  return `tel:${cleaned}`;
}

export function buildRoutePoints({ restaurant = null, rider = null, customer = null } = {}) {
  const pts = [];
  const rLat = parseOptionalCoord(restaurant?.lat, -90, 90);
  const rLng = parseOptionalCoord(restaurant?.lng, -180, 180);
  if (rLat !== null && rLng !== null) {
    pts.push({ role: 'restaurant', label: restaurant?.name || 'Restaurant', lat: rLat, lng: rLng, icon: '🍽️' });
  }
  const rdLat = parseOptionalCoord(rider?.lat, -90, 90);
  const rdLng = parseOptionalCoord(rider?.lng, -180, 180);
  if (rdLat !== null && rdLng !== null) {
    pts.push({ role: 'rider', label: rider?.label || 'Rider (Live)', lat: rdLat, lng: rdLng, icon: '🛵' });
  }
  const cLat = parseOptionalCoord(customer?.lat, -90, 90);
  const cLng = parseOptionalCoord(customer?.lng, -180, 180);
  if (cLat !== null && cLng !== null) {
    pts.push({ role: 'customer', label: customer?.label || 'Delivery Drop', lat: cLat, lng: cLng, icon: '🏠' });
  }
  return pts;
}

export function buildNavigationUrl(from, to) {
  const tLat = parseOptionalCoord(to?.lat, -90, 90);
  const tLng = parseOptionalCoord(to?.lng, -180, 180);
  if (tLat === null || tLng === null) return '';
  const fLat = parseOptionalCoord(from?.lat, -90, 90);
  const fLng = parseOptionalCoord(from?.lng, -180, 180);
  if (fLat !== null && fLng !== null) {
    return `https://www.openstreetmap.org/directions?engine=fossgis_osrm_car&route=${fLat}%2C${fLng}%3B${tLat}%2C${tLng}`;
  }
  return `https://www.openstreetmap.org/?mlat=${tLat}&mlon=${tLng}#map=16/${tLat}/${tLng}`;
}

export function loadLeaflet() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(null);
  }
  if (window.L) return Promise.resolve(window.L);
  if (leafletPromise) return leafletPromise;

  leafletPromise = new Promise((resolve) => {
    if (!document.querySelector(`link[href="${LEAFLET_CSS}"]`)) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = LEAFLET_CSS;
      document.head.appendChild(link);
    }
    const script = document.createElement('script');
    script.src = LEAFLET_JS;
    script.async = true;
    script.onload = () => resolve(window.L || null);
    script.onerror = () => { leafletPromise = null; resolve(null); };
    document.head.appendChild(script);
  });
  return leafletPromise;
}

export function cleanupStaleMaps() {
  if (typeof document === 'undefined') return;
  for (const [id, inst] of mapInstances.entries()) {
    const el = document.getElementById(id);
    if (!el) {
      try { inst.map.remove(); } catch (_) {}
      mapInstances.delete(id);
    }
  }
}

export async function renderOrderTrackingMap(containerId, { restaurant = null, rider = null, customer = null } = {}) {
  if (typeof document === 'undefined') return false;
  const el = document.getElementById(containerId);
  if (!el) return false;
  const points = buildRoutePoints({ restaurant, rider, customer });
  if (!points.length) {
    el.innerHTML = '<div class="map-fallback-note">Map coordinates not available for this order yet.</div>';
    return false;
  }

  const L = await loadLeaflet();
  if (!L) {
    el.innerHTML = '<div class="map-fallback-note">Map offline — live ETA &amp; directions link remain active.</div>';
    return false;
  }
  // Container may have been unmounted while Leaflet loaded
  const freshEl = document.getElementById(containerId);
  if (!freshEl) return false;

  const existing = mapInstances.get(containerId);
  if (existing) {
    try { existing.map.remove(); } catch (_) {}
    mapInstances.delete(containerId);
  }
  freshEl.innerHTML = '';

  const map = L.map(freshEl, { zoomControl: true, attributionControl: true, scrollWheelZoom: false });
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap'
  }).addTo(map);

  const latLngs = [];
  for (const pt of points) {
    const divIcon = L.divIcon({
      className: `sw-map-pin sw-pin-${pt.role}`,
      html: `<span>${pt.icon}</span>`,
      iconSize: [34, 34],
      iconAnchor: [17, 17]
    });
    L.marker([pt.lat, pt.lng], { icon: divIcon }).addTo(map).bindPopup(`<strong>${escapeHtml(pt.label)}</strong>`);
    latLngs.push([pt.lat, pt.lng]);
  }

  if (latLngs.length >= 2) {
    L.polyline(latLngs, { color: '#F25222', weight: 4, dashArray: '8, 6', opacity: 0.9 }).addTo(map);
    map.fitBounds(L.latLngBounds(latLngs), { padding: [30, 30], maxZoom: 16 });
  } else {
    map.setView(latLngs[0], 15);
  }

  mapInstances.set(containerId, { map });
  setTimeout(() => { try { map.invalidateSize(); } catch (_) {} }, 120);
  return true;
}

export async function renderShopLocationPreviewMap(containerId, { lat, lng, name = 'Shop Location', accuracyMeters = null } = {}) {
  if (typeof document === 'undefined') return false;
  const el = document.getElementById(containerId);
  if (!el) return false;
  const sLat = parseOptionalCoord(lat, -90, 90);
  const sLng = parseOptionalCoord(lng, -180, 180);
  if (sLat === null || sLng === null) {
    el.innerHTML = '<div class="map-fallback-note">Shop GPS location abhi set nahi hai.</div>';
    return false;
  }

  const L = await loadLeaflet();
  if (!L) {
    el.innerHTML = `<div class="map-fallback-note">Map preview offline — Coordinates: ${sLat.toFixed(5)}, ${sLng.toFixed(5)}</div>`;
    return false;
  }
  const freshEl = document.getElementById(containerId);
  if (!freshEl) return false;

  const existing = mapInstances.get(containerId);
  if (existing) {
    try { existing.map.remove(); } catch (_) {}
    mapInstances.delete(containerId);
  }
  freshEl.innerHTML = '';

  const map = L.map(freshEl, { zoomControl: true, attributionControl: true, scrollWheelZoom: false });
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap'
  }).addTo(map);

  const divIcon = L.divIcon({
    className: 'sw-map-pin sw-pin-restaurant',
    html: '<span>🍽️</span>',
    iconSize: [34, 34],
    iconAnchor: [17, 17]
  });
  L.marker([sLat, sLng], { icon: divIcon }).addTo(map).bindPopup(`<strong>${escapeHtml(name)}</strong>`).openPopup();

  const acc = Number(accuracyMeters || 0);
  if (Number.isFinite(acc) && acc > 0) {
    L.circle([sLat, sLng], { radius: Math.min(acc, 1000), color: '#F25222', fillOpacity: 0.14, weight: 1.5 }).addTo(map);
  }

  map.setView([sLat, sLng], acc > 300 ? 15 : 17);
  mapInstances.set(containerId, { map });
  setTimeout(() => { try { map.invalidateSize(); } catch (_) {} }, 120);
  return true;
}
