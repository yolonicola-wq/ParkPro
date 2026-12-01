// Kleine Geometrie-Helfer. Für Distanzen im Stadtgebiet reicht eine lokale, flache Projektion.

const R = 6371000;

export function haversine(lon1, lat1, lon2, lat2) {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/** Lokale Projektion (Meter) um einen Mittelpunkt. */
export function makeProjection(lon0, lat0) {
  const kx = Math.cos(lat0 * Math.PI / 180) * 111320;
  const ky = 110540;
  return {
    toXY: (lon, lat) => [(lon - lon0) * kx, (lat - lat0) * ky],
    toLonLat: (x, y) => [lon0 + x / kx, lat0 + y / ky],
  };
}

/** Abstand Punkt P zu Strecke AB (alles in Metern), plus Parameter t in [0,1]. */
export function pointSegDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx, cy = ay + t * dy;
  return { d: Math.hypot(px - cx, py - cy), t };
}

export function bboxAround(lon, lat, radiusM) {
  const dLat = radiusM / 110540;
  const dLon = radiusM / (111320 * Math.cos(lat * Math.PI / 180));
  return { s: lat - dLat, w: lon - dLon, n: lat + dLat, e: lon + dLon };
}

/** Kreis als GeoJSON-Polygon (für den Fussweg-Radius). */
export function circlePolygon(lon, lat, radiusM, steps = 64) {
  const { toLonLat } = makeProjection(lon, lat);
  const ring = [];
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * 2 * Math.PI;
    ring.push(toLonLat(Math.cos(a) * radiusM, Math.sin(a) * radiusM));
  }
  return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [ring] }, properties: {} };
}
