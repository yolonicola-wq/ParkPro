// Laden der statischen Parkdaten (Stadt Zürich OGD) und der Live-Belegung der Parkhäuser (PLS).
import { haversine } from './geo.js';

export const CATEGORIES = [
  { id: 0, key: 'blue',     label: 'Blaue Zone',          color: '#2563eb' },
  { id: 1, key: 'whiteFree', label: 'Weiss (gratis)',      color: '#16a34a' },
  { id: 2, key: 'whitePaid', label: 'Weiss (Gebühr)',      color: '#ea580c' },
  { id: 3, key: 'disabled', label: 'Behindertenparkplatz', color: '#9333ea' },
  { id: 4, key: 'ev',       label: 'Elektro',             color: '#0d9488' },
];

/** Alle Strassenparkplätze als Liste {lon, lat, cat, dauer} (dauer in Minuten, 0 = unbekannt/unbegrenzt). */
export async function loadParking() {
  const res = await fetch('data/parking.json');
  if (!res.ok) throw new Error('Parkplatzdaten konnten nicht geladen werden');
  const { p } = await res.json();
  const spots = new Array(p.length / 4);
  for (let i = 0, j = 0; i < p.length; i += 4, j++) {
    spots[j] = { id: j, lon: p[i], lat: p[i + 1], cat: p[i + 2], dauer: p[i + 3] };
  }
  return spots;
}

export async function loadGarages() {
  const res = await fetch('data/garages.json');
  if (!res.ok) throw new Error('Parkhausdaten konnten nicht geladen werden');
  return res.json();
}

/**
 * Live-Belegung aus dem Parkleitsystem Zürich (RSS, CC-0, CORS erlaubt).
 * Liefert Map pid -> { open: bool, free: number, updated: Date }.
 */
export async function loadLiveOccupancy() {
  const res = await fetch('https://www.pls-zh.ch/plsFeed/rss');
  if (!res.ok) throw new Error('PLS-Feed nicht erreichbar');
  const xml = new DOMParser().parseFromString(await res.text(), 'text/xml');
  const live = new Map();
  for (const item of xml.querySelectorAll('item')) {
    const link = item.querySelector('link')?.textContent || '';
    const m = link.match(/pid=([^&]+)/);
    if (!m) continue;
    const desc = (item.querySelector('description')?.textContent || '').trim();
    const [status, free] = desc.split('/').map(s => s.trim());
    const date = item.getElementsByTagNameNS('http://purl.org/dc/elements/1.1/', 'date')[0]?.textContent;
    live.set(m[1], {
      open: status === 'open',
      free: Number.isFinite(parseInt(free, 10)) ? parseInt(free, 10) : null,
      updated: date ? new Date(date) : null,
    });
  }
  return live;
}

/** Plätze im Umkreis (einfacher Filter; 46k Punkte sind schnell genug). */
export function spotsWithin(spots, lon, lat, radiusM) {
  const dLat = radiusM / 110540;
  const dLon = radiusM / (111320 * Math.cos(lat * Math.PI / 180));
  const out = [];
  for (const s of spots) {
    if (Math.abs(s.lat - lat) > dLat || Math.abs(s.lon - lon) > dLon) continue;
    if (haversine(lon, lat, s.lon, s.lat) <= radiusM) out.push(s);
  }
  return out;
}
