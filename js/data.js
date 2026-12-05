// Laden der statischen Parkdaten (Stadt Zürich OGD) und der Live-Belegung der Parkhäuser (PLS).
import { haversine } from './geo.js';

export const CATEGORIES = [
  { id: 0, key: 'blue',     label: 'Blaue Zone',          color: '#2563eb' },
  { id: 1, key: 'whiteFree', label: 'Weiss (gratis)',      color: '#16a34a' },
  { id: 2, key: 'whitePaid', label: 'Weiss (Gebühr)',      color: '#ea580c' },
  { id: 3, key: 'disabled', label: 'Behindertenparkplatz', color: '#9333ea' },
  { id: 4, key: 'ev',       label: 'Elektro',             color: '#0d9488' },
];

/** Datum der Parkplatzdaten (z.B. "2026-12-01"). */
export let parkingStand = null;

/** Alle Strassenparkplätze als Liste {lon, lat, cat, dauer} (dauer in Minuten, 0 = unbekannt/unbegrenzt). */
export async function loadParking() {
  const res = await fetch('data/parking.json');
  if (!res.ok) throw new Error('Parkplatzdaten konnten nicht geladen werden');
  const { p, stand } = await res.json();
  parkingStand = stand || null;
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

// ---------------------------------------------------------------- Gebühren Strassenparkplätze
// Quelle: Stadt Zürich, Vorschriften über die Parkierungs- und Parkuhrkontrollgebühren (AS 551.330, Fassung 2017),
// Tarifzonen aus dem Geodatensatz "Gebietseinteilung Parkierungsgebühren". Abgeglichen mit Tarif-Angaben in OSM.
export const DAY_PERMIT_CHF = 15; // Tagesbewilligung Blaue Zone (stadt-zuerich.ch, Tagesbewilligungen)
let zones = [];
export let zonesInfo = null;

export async function loadTariffZones() {
  try {
    const res = await fetch('data/tarifzonen.geojson');
    if (!res.ok) return;
    const fc = await res.json();
    // Liste von Polygonen, jedes = [Aussenring, ...Löcher]
    zones = fc.features.flatMap(f => (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates));
    zonesInfo = fc.features[0]?.properties || null;
  } catch { /* ohne Zonen: alle als Normaltarif */ }
}

function inRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
/** Liegt der Punkt in der Hochtarifzone (Innenstadt, Oerlikon)? */
export function isHighTariff(lon, lat) {
  return zones.some(poly => inRing(lon, lat, poly[0]) && !poly.slice(1).some(hole => inRing(lon, lat, hole)));
}

/**
 * Gebühr in CHF für einen gebührenpflichtigen Strassenparkplatz.
 * Hochtarif: Parkuhrkontrollgebühr CHF 0.50 / 20 min; ab 30 min zusätzlich Parkierungsgebühr
 *            CHF 0.50 / 10 min bis 2 h, danach CHF 0.50 / h  →  30 min 1.–, 1 h 3.–, 2 h 7.50
 * Übrige Stadt: CHF 0.50 / h
 */
export function streetPrice(minutes, high) {
  const t = Math.max(1, minutes);
  if (!high) return 0.5 * Math.ceil(t / 60);
  let p = 0.5 * Math.ceil(t / 20);
  if (t > 30) p += 0.5 * Math.ceil((Math.min(t, 120) - 30) / 10) + 0.5 * Math.ceil(Math.max(0, t - 120) / 60);
  return Math.round(p * 100) / 100;
}

// ---------------------------------------------------------------- Ladestationen (BFE)
/** Öffentliche Ladestationen (tools/build-charging.ps1). [{n, a, lon, lat, op, pay, h24, e:[[evseId, kW, Stecker]]}] */
export async function loadCharging() {
  try {
    const res = await fetch('data/charging.json');
    return res.ok ? (await res.json()).s : [];
  } catch { return []; }
}
/** Live-Status aller Ladepunkte der Schweiz (BFE, ~170 KB komprimiert). Map EvseID -> Available|Occupied|OutOfService|Unknown */
export async function loadChargingStatus(ids) {
  const res = await fetch('https://data.geo.admin.ch/ch.bfe.ladestellen-elektromobilitaet/status/oicp/ch.bfe.ladestellen-elektromobilitaet.json');
  if (!res.ok) throw new Error('Ladestatus nicht erreichbar');
  const j = await res.json();
  const m = new Map();
  for (const op of j.EVSEStatuses || []) for (const r of op.EVSEStatusRecord || []) if (ids.has(r.EvseID)) m.set(r.EvseID, r.EVSEStatus);
  return m;
}

/** Tarife & Infos der PLS-Parkhäuser (tools/build-garage-info.ps1), Map pls-id -> info. */
export async function loadGarageInfo() {
  const res = await fetch('data/garage-info.json');
  if (!res.ok) return {};
  return res.json();
}

/** Von Hand recherchierte Tarife (offizielle Betreiberseiten) für Parkhäuser ohne Parkleitsystem. Map Name -> info. */
export async function loadManualGarageInfo() {
  try {
    const res = await fetch('data/garage-prices-manual.json');
    if (!res.ok) return {};
    return (await res.json()).garages || {};
  } catch { return {}; }
}

/**
 * Geschätzter Preis in CHF für eine Parkdauer (Minuten) nach Normal-Tarif, oder null wenn unbekannt.
 */
export function garagePrice(info, minutes) {
  if (!info) return null;
  const h = minutes / 60;
  const steps = [...(info.tarife || [])].sort((a, b) => a[0] - b[0]);
  let price = null;
  const hit = steps.find(([sh]) => sh >= h - 1e-6);
  if (hit) price = hit[1];
  else if (steps.length && info.stundenpreis) {
    const [lh, lp] = steps[steps.length - 1];
    price = lp + Math.ceil(h - lh) * info.stundenpreis;
  } else if (info.stundenpreis) price = Math.ceil(h) * info.stundenpreis;
  else if (steps.length && h >= 9 && info.tagespauschale) price = info.tagespauschale;
  if (info.tagespauschale && (price === null ? h >= 9 : price > info.tagespauschale)) price = info.tagespauschale;
  // Ohne veröffentlichte Tagespauschale nicht über einen halben Tag hinaus hochrechnen
  if (!info.tagespauschale && h > 12 && !(hit && hit[0] >= h)) price = null;
  return price;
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

/** Anzeigename einer Ladestation: interne Codes wie "2_211" durch die Adresse ersetzen. */
export function chargingName(st) {
  const n = String(st.n || '').trim();
  const looksLikeCode = !n || !/[a-zäöü]{3}/i.test(n) || /^[A-Z]{2}\*/.test(n);
  return looksLikeCode ? (st.a || st.op || 'Ladestation') : n;
}
