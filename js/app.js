import { CATEGORIES, parkingStand, loadParking, loadGarages, loadGarageInfo, loadManualGarageInfo, garagePrice, loadLiveOccupancy, spotsWithin, loadTariffZones, isHighTariff, streetPrice, zonesInfo, DAY_PERMIT_CHF, loadCharging, loadChargingStatus, chargingName, loadQuartiere, quartierFactors, pressureLabel, quartiere, loadEvents, activeEvents, upcomingEvents } from './data.js';
import { recordTrip, applyLearning, tripCount, resetLearning, BAND_TEXT, band } from './learn.js';
import { loadStreetGraph, snapSpots, nearestNode, attachGarageHeights, graphAt, addUserBlock, userBlocks, clearUserBlocks } from './streets.js';
import { evaluateSegments, rankGarages, planSearchLoop, autoPressure, findEntry, worstCase } from './planner.js';
import { circlePolygon, haversine } from './geo.js';
import { startNavigation, osrmRoute, footRoute } from './nav.js';
import { icon } from './icons.js';
import { getParked, clearParked, deadline, fmtClock, icsFor } from './car.js';

const ZURICH = { lon: 8.5417, lat: 47.3769 };
const STYLE = 'https://tiles.openfreemap.org/styles/positron';
const GRAPH_MARGIN = 350; // m Strassennetz über den Fussweg-Radius hinaus
const GARAGE_PENALTY = 420; // s: Parkhaus ist "worst case" – erst wenn die Strasse wirklich nichts bringt

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  spots: [], garages: [], live: null,
  dest: null, origin: null,
  graph: null, graphKey: null,
  result: null,
};

// ---------------------------------------------------------------- Einstellungen
function readOpts() {
  const cats = [...document.querySelectorAll('#catChips input:checked')].map(i => +i.value);
  if ($('evMode').checked) cats.push(4); // E-Ladeplätze an der Strasse
  const p = $('pressure').value;
  const h = parseFloat($('carHeight').value);
  // Parkdruck zur Suchzeit (jetzt + Anfahrt oder Termin), angepasst mit eigenen Fahrten und Grossanlässen
  const when = searchTime();
  const learned = applyLearning(quartierFactors(when), when);
  const events = state.dest ? activeEvents(state.dest.lon, state.dest.lat, when) : [];
  return {
    when, learnInfo: learned.info, events,
    spotFactor: events.length ? Math.min(...events.map(e => e.factor)) : 1,
    cats,
    duration: +$('duration').value,
    // "Sicher einen Platz": kein Parkhaus, notfalls länger suchen und weiter laufen
    sure: $('sureMode').checked,
    maxWalk: $('sureMode').checked ? Math.max(+$('maxWalk').value, 700) : +$('maxWalk').value,
    allowGarage: $('allowGarage').checked && !$('sureMode').checked,
    preferFree: $('preferFree').checked,
    evMode: $('evMode').checked,
    pressure: p === 'auto' ? autoPressure(when) : p,
    pressureAuto: p === 'auto',
    carHeight: Number.isFinite(h) ? h : null,
    startMode: $('startMode').value,
    walkOf: garageWalk, // echter Fussweg Parkhaus -> Ziel (falls schon geladen)
    garagePenalty: GARAGE_PENALTY,
    priceOf: (g) => garagePrice(g.info, +$('duration').value),
    qFactors: learned.factors,
    streetPrice,
  };
}

const SETTINGS_KEY = 'parkpro.settings.v1';
function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      cats: readOpts().cats, duration: $('duration').value, maxWalk: $('maxWalk').value,
      allowGarage: $('allowGarage').checked, preferFree: $('preferFree').checked, testMode: $('testMode').checked, buzz: $('buzzMode').checked, hiContrast: $('hiContrast').checked, evMode: $('evMode').checked, sureMode: $('sureMode').checked, pressure: $('pressure').value,
      carHeight: $('carHeight').value, startMode2: $('startMode').value,
    }));
  } catch { /* Speicher nicht verfügbar */ }
}
// Fahr-Einstellungen: Vibration (liest nav.js) und kontraststarke Navigation (Klasse am <html>)
function applyDriveSettings() {
  try { localStorage.setItem('parkpro.buzz', $('buzzMode').checked ? '1' : '0'); } catch { /* egal */ }
  document.documentElement.classList.toggle('hc', $('hiContrast').checked);
}
function restoreSettings() {
  let s;
  try { s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null'); } catch { s = null; }
  if (!s) return;
  document.querySelectorAll('#catChips input').forEach(i => { i.checked = s.cats?.includes(+i.value) ?? i.checked; });
  for (const k of ['duration', 'maxWalk', 'pressure', 'carHeight']) if (s[k] != null) $(k).value = s[k];
  if (s.startMode2) $('startMode').value = s.startMode2; // neu: Standard "wo ich ankomme" (alte Einstellung wird ignoriert)
  if (s.allowGarage != null) $('allowGarage').checked = s.allowGarage;
  if (s.preferFree != null) $('preferFree').checked = s.preferFree;
  if (s.sureMode != null) $('sureMode').checked = s.sureMode;
  if (s.testMode != null) $('testMode').checked = s.testMode;
  if (s.evMode != null) $('evMode').checked = s.evMode;
  if (s.buzz != null) $('buzzMode').checked = s.buzz;
  if (s.hiContrast != null) $('hiContrast').checked = s.hiContrast;
  applyDriveSettings();
}

// ---------------------------------------------------------------- Status
let statusTimer;
function status(msg, { error = false, ms = 0 } = {}) {
  const el = $('status');
  clearTimeout(statusTimer);
  if (!msg) { el.hidden = true; return; }
  el.textContent = msg; el.hidden = false; el.classList.toggle('error', error);
  if (ms) statusTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// ---------------------------------------------------------------- Karte
// Dunkle Karte im Dark Mode und nachts (wie Apple Maps), sonst hell.
const STYLE_DARK = 'https://tiles.openfreemap.org/styles/dark';
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const isNight = () => { const h = new Date().getHours(); return h >= 19 || h < 7; };

// Satellit: Luftbilder von swisstopo (SWISSIMAGE, 10 cm, frei nutzbar) + Strassen- und Ortsnamen aus OpenStreetMap.
const SAT_STYLE = {
  version: 8,
  glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
  sources: {
    sat: {
      type: 'raster', tileSize: 256, maxzoom: 20,
      tiles: ['https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage/default/current/3857/{z}/{x}/{y}.jpeg'],
      attribution: '<a href="https://www.swisstopo.admin.ch" target="_blank" rel="noopener">© swisstopo</a>',
    },
    omt: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' },
  },
  layers: [
    { id: 'background', type: 'background', paint: { 'background-color': '#1f2a1f' } },
    { id: 'sat', type: 'raster', source: 'sat', paint: { 'raster-fade-duration': 150 } },
    {
      id: 'road-labels', type: 'symbol', source: 'omt', 'source-layer': 'transportation_name', minzoom: 14,
      layout: { 'symbol-placement': 'line', 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': ['interpolate', ['linear'], ['zoom'], 14, 11, 18, 14] },
      paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(0,0,0,0.85)', 'text-halo-width': 1.6 },
    },
    {
      id: 'place-labels', type: 'symbol', source: 'omt', 'source-layer': 'place', maxzoom: 15,
      layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Bold'], 'text-size': 13 },
      paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(0,0,0,0.85)', 'text-halo-width': 1.8 },
    },
  ],
};
let mapType = (() => { try { return localStorage.getItem('parkpro.mapType') || 'map'; } catch { return 'map'; } })();
const styleKey = () => (mapType === 'sat' ? 'sat' : darkQuery.matches || isNight() ? 'dark' : 'light');
const STYLES = { light: STYLE, dark: STYLE_DARK, sat: SAT_STYLE };
let currentStyle = styleKey();

const map = new maplibregl.Map({
  container: 'map', style: STYLES[currentStyle], center: [ZURICH.lon, ZURICH.lat], zoom: 13, maxZoom: 20,
  // Quellenangabe: eigene, gut lesbare Pille unten rechts + Quellen-Fenster (statt des winzigen MapLibre-Knopfs)
  attributionControl: false,
});
function updateCredits() {
  const el = $('creditsText');
  if (el) el.textContent = currentStyle === 'sat' ? '© swisstopo · OpenStreetMap' : '© OpenStreetMap';
}
function applyMapStyle() {
  const want = styleKey();
  // diff: false – sonst entfernt MapLibre beim Wechsel unsere eigenen Ebenen, ohne "style.load" auszulösen
  if (want !== currentStyle) { currentStyle = want; map.setStyle(STYLES[want], { diff: false }); }
  updateCredits();
}
updateCredits();
$('credits').addEventListener('click', () => $('creditsSheet').showModal());
$('creditsDone').addEventListener('click', () => closeSheet($('creditsSheet')));

/**
 * Die Nacht-Karte von OpenFreeMap ist sehr kontrastarm (Strassen #181818 auf #0c0c0c).
 * Eigene Palette im Stil der Apple-Karten bei Nacht: blaugrau, Strassen klar sichtbar, Beschriftung hell.
 */
function tuneDarkStyle() {
  const P = (id, prop, v) => { if (map.getLayer(id)) map.setPaintProperty(id, prop, v); };
  P('background', 'background-color', '#1c2330');
  P('landuse_residential', 'fill-color', '#212938'); P('landuse_residential', 'fill-opacity', 1);
  P('landcover_wood', 'fill-color', '#1f3328'); P('landuse_park', 'fill-color', '#22382c');
  P('water', 'fill-color', '#0f2c47'); P('waterway', 'line-color', '#0f2c47');
  P('building', 'fill-color', '#2a3343'); P('building', 'fill-outline-color', '#364154');
  P('highway_path', 'line-color', '#3b4556');
  P('highway_minor', 'line-color', '#4a5568'); P('highway_minor', 'line-opacity', 1);
  P('highway_major_casing', 'line-color', '#2b3444');
  P('highway_major_inner', 'line-color', '#66728a');
  P('highway_major_subtle', 'line-color', '#66728a');
  P('highway_motorway_casing', 'line-color', '#3a3326');
  P('highway_motorway_inner', 'line-color', '#8a7448');
  P('highway_motorway_subtle', 'line-color', '#8a7448');
  for (const id of ['railway_transit', 'railway_minor', 'railway']) P(id, 'line-color', '#4b5263');
  for (const id of ['railway_transit_dashline', 'railway_minor_dashline', 'railway_dashline']) P(id, 'line-color', '#1c2330');
  for (const id of ['highway_name_other', 'highway_name_motorway']) {
    P(id, 'text-color', '#d6dbe4'); P(id, 'text-halo-color', '#111827'); P(id, 'text-halo-width', 1.5);
  }
  for (const id of ['place_other', 'place_suburb', 'place_village', 'place_town', 'place_city', 'place_city_large']) {
    P(id, 'text-color', '#eef1f6'); P(id, 'text-halo-color', 'rgba(17,24,39,0.9)'); P(id, 'text-halo-width', 1.6);
  }
  P('water_name', 'text-color', '#8fb7dc'); P('water_name', 'text-halo-color', '#0f2c47');
  P('road_oneway', 'icon-opacity', 0.8); P('road_oneway_opposite', 'icon-opacity', 0.8);
}

/** Knopf "Karte / Satellit" unter den Zoom-Knöpfen. */
class MapTypeControl {
  onAdd() {
    this.el = document.createElement('div');
    this.el.className = 'maplibregl-ctrl maplibregl-ctrl-group';
    this.btn = document.createElement('button');
    this.btn.type = 'button';
    this.btn.className = 'maptype-btn';
    this.btn.addEventListener('click', () => {
      mapType = mapType === 'sat' ? 'map' : 'sat';
      try { localStorage.setItem('parkpro.mapType', mapType); } catch { /* egal */ }
      this.render();
      applyMapStyle();
    });
    this.el.append(this.btn);
    this.render();
    return this.el;
  }
  render() {
    const sat = mapType === 'sat';
    this.btn.innerHTML = icon(sat ? 'map' : 'satellite', 22);
    this.btn.setAttribute('aria-label', sat ? 'Zur Kartenansicht wechseln' : 'Zur Satellitenansicht wechseln');
    this.btn.title = sat ? 'Karte' : 'Satellit';
  }
  onRemove() { this.el.remove(); }
}
/** Zahnrad unter "Karte / Satellit": Einstellungen direkt erreichbar (vorher nur über den Dauer-Knopf). */
class SettingsControl {
  onAdd() {
    this.el = document.createElement('div');
    this.el.className = 'maplibregl-ctrl maplibregl-ctrl-group';
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'settings-btn';
    b.setAttribute('aria-label', 'Einstellungen'); b.title = 'Einstellungen';
    b.setAttribute('aria-haspopup', 'dialog');
    b.innerHTML = icon('gear', 22);
    b.addEventListener('click', () => $('openSettings').click());
    this.el.append(b);
    return this.el;
  }
  onRemove() { this.el.remove(); }
}
darkQuery.addEventListener?.('change', applyMapStyle);
setInterval(applyMapStyle, 5 * 60 * 1000);

// Daten der eigenen Kartenebenen merken, damit sie einen Stilwechsel überleben.
const mapData = {};
function setData(name, data) {
  mapData[name] = data;
  map.getSource(name)?.setData(data);
}
map.addControl(new maplibregl.NavigationControl({ showCompass: true, visualizePitch: true }), 'top-right');
// Kompass nur zeigen, wenn die Karte gedreht oder geneigt ist (wie Google Maps); Tippen = Norden oben
const updateCompass = () => document.body.classList.toggle('map-rotated', Math.abs(map.getBearing()) > 0.5 || map.getPitch() > 1);
map.on('rotate', updateCompass); map.on('pitch', updateCompass); map.on('load', updateCompass);
if (location.hostname === 'localhost') window.__map = map; // nur für lokale Tests
if (location.hostname === 'localhost') setTimeout(() => { window.__pp = { parseFeatures, parseTariff, openGarageSheet, state, readOpts }; });
map.addControl(new maplibregl.GeolocateControl({ trackUserLocation: true }), 'top-right');
map.addControl(new MapTypeControl(), 'top-right');
map.addControl(new SettingsControl(), 'top-right');

const destMarker = new maplibregl.Marker({ color: '#dc2626' });
const startMarker = new maplibregl.Marker({ color: '#16a34a', scale: 0.8 });

function arrowImage() {
  const size = 32, c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d');
  ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 4; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.beginPath(); ctx.moveTo(11, 8); ctx.lineTo(21, 16); ctx.lineTo(11, 24); ctx.stroke();
  return ctx.getImageData(0, 0, size, size);
}

/** Runder Parkhaus-Marker (Farbe nach Belegung) als Kartenbild – als Symbol mit Kollisionserkennung, damit sich nichts überlappt. */
const GARAGE_COLORS = { ok: '#16a34a', low: '#d97706', full: '#9ca3af', unknown: '#64748b' };
// Voll: graues P mit rotem Ring statt einer alarmierenden roten 0 – wichtig sind die freien
const GARAGE_RING = { full: '#dc2626' };
function badgeImage(color, ring = '#ffffff') {
  const r = 22, size = 2 * r + 4, c = document.createElement('canvas'); // Pixelverhältnis 2 → 24 px auf dem Bildschirm
  c.width = c.height = size;
  const ctx = c.getContext('2d');
  ctx.beginPath(); ctx.arc(size / 2, size / 2, r - 2, 0, Math.PI * 2);
  ctx.fillStyle = color; ctx.fill();
  ctx.lineWidth = 4; ctx.strokeStyle = ring; ctx.stroke();
  return ctx.getImageData(0, 0, size, size);
}

const empty = { type: 'FeatureCollection', features: [] };

let markMapReady;
const mapReady = new Promise(r => { markMapReady = r; });

// Eigene Ebenen – bei jedem Laden eines Kartenstils neu anlegen (auch nach Wechsel hell/dunkel).
map.on('style.load', () => {
  if (currentStyle === 'dark') tuneDarkStyle();
  if (!map.hasImage('pp-arrow')) map.addImage('pp-arrow', arrowImage(), { pixelRatio: 2 });
  for (const [k, col] of Object.entries(GARAGE_COLORS)) if (!map.hasImage('g-' + k)) map.addImage('g-' + k, badgeImage(col, GARAGE_RING[k]), { pixelRatio: 2 });
  for (const name of ['walk', 'spots', 'routeSpots', 'garages', 'nav-approach', 'walkRoute']) {
    if (!map.getSource(name)) map.addSource(name, { type: 'geojson', data: mapData[name] || empty });
  }
  if (!map.getSource('route')) map.addSource('route', { type: 'geojson', data: mapData.route || empty, lineMetrics: true });

  map.addLayer({ id: 'walk-fill', type: 'fill', source: 'walk', paint: { 'fill-color': '#2563eb', 'fill-opacity': 0.05 } });
  map.addLayer({ id: 'walk-line', type: 'line', source: 'walk', paint: { 'line-color': '#2563eb', 'line-opacity': 0.5, 'line-dasharray': [2, 2], 'line-width': 1.5 } });

  const catColor = ['match', ['get', 'cat'], ...CATEGORIES.flatMap(c => [c.id, c.color]), '#888'];
  map.addLayer({
    id: 'spots', type: 'circle', source: 'spots', minzoom: 13,
    paint: {
      'circle-color': catColor, 'circle-opacity': 0.35,
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 14, 1.5, 18, 5],
    },
  });

  map.addLayer({ id: 'nav-approach-casing', type: 'line', source: 'nav-approach', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 11 } });
  map.addLayer({ id: 'nav-approach', type: 'line', source: 'nav-approach', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#64748b', 'line-width': 6 } });

  map.addLayer({
    id: 'route-casing', type: 'line', source: 'route',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#ffffff', 'line-width': ['interpolate', ['linear'], ['zoom'], 13, 7, 18, 14] },
  });
  map.addLayer({
    id: 'route', type: 'line', source: 'route',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-width': ['interpolate', ['linear'], ['zoom'], 13, 4, 18, 9],
      'line-gradient': ['interpolate', ['linear'], ['line-progress'], 0, '#16a34a', 0.5, '#2563eb', 1, '#7c3aed'],
    },
  });
  map.addLayer({
    id: 'route-arrows', type: 'symbol', source: 'route',
    layout: {
      'symbol-placement': 'line', 'symbol-spacing': 60, 'icon-image': 'pp-arrow',
      'icon-size': ['interpolate', ['linear'], ['zoom'], 13, 0.5, 18, 1], 'icon-allow-overlap': true, 'icon-ignore-placement': true,
    },
  });

  // Fussweg vom Parkplatz zum Ziel (nach "Parkiert")
  map.addLayer({ id: 'walkRoute-casing', type: 'line', source: 'walkRoute', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 9 } });
  map.addLayer({
    id: 'walkRoute', type: 'line', source: 'walkRoute', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#2563eb', 'line-width': 5, 'line-dasharray': [1, 1.2] },
  });
  map.addLayer({
    id: 'routeSpots', type: 'circle', source: 'routeSpots',
    paint: {
      'circle-color': catColor, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1,
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 13, 2.5, 18, 7],
    },
  });

  // Parkhäuser: Kreis + Zahl als ein Symbol. Überdecken sich zwei, bleibt das wichtigere sichtbar
  // (Plan B/C > frei > knapp > voll > unbekannt, dann mehr freie Plätze); die anderen erscheinen beim Hineinzoomen.
  const garageLayout = (plan) => ({
    'icon-image': ['concat', 'g-', ['get', 'state']],
    'icon-size': plan ? 1.3 : ['case', ['==', ['get', 'state'], 'unknown'], 0.8, 1],
    'text-field': ['get', 'label'], 'text-font': ['Noto Sans Bold'],
    'text-size': ['case', ['>=', ['length', ['get', 'label']], 3], plan ? 11 : 9, plan ? 13 : 11],
    'icon-allow-overlap': plan, 'text-allow-overlap': plan, 'icon-padding': 1,
    'symbol-sort-key': ['get', 'rank'],
  });
  map.addLayer({ id: 'garages', type: 'symbol', source: 'garages', filter: ['!', ['get', 'plan']], layout: garageLayout(false), paint: { 'text-color': '#ffffff' } });
  map.addLayer({ id: 'garages-plan', type: 'symbol', source: 'garages', filter: ['get', 'plan'], layout: garageLayout(true), paint: { 'text-color': '#ffffff' } });
  // Ladestationen (nur im E-Auto-Modus sichtbar): Quadrat mit Blitz-Farbe nach Live-Status
  if (!map.getSource('charging')) map.addSource('charging', { type: 'geojson', data: mapData.charging || empty });
  map.addLayer({
    id: 'charging', type: 'circle', source: 'charging', minzoom: 12,
    layout: { visibility: $('evMode').checked ? 'visible' : 'none' },
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 5, 16, 10],
      'circle-color': ['match', ['get', 'state'], 'free', '#0d9488', 'busy', '#dc2626', 'off', '#6b7280', '#64748b'],
      'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2,
    },
  });
  map.addLayer({
    id: 'charging-labels', type: 'symbol', source: 'charging', minzoom: 14,
    layout: { visibility: $('evMode').checked ? 'visible' : 'none', 'text-field': ['get', 'label'], 'text-font': ['Noto Sans Bold'], 'text-size': 10, 'text-allow-overlap': true },
    paint: { 'text-color': '#ffffff' },
  });
  applySpotStyle();
  // Quellenangabe auf dem Handy zugeklappt starten (bleibt über ⓘ erreichbar)
  document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
  markMapReady();
});

// ---------------------------------------------------------------- E-Auto: Ladestationen
function chargingCounts(st) {
  let free = 0, busy = 0, off = 0, known = 0;
  for (const [id] of st.e) {
    const s = state.evStatus?.get(id);
    if (s === 'Available') { free++; known++; } else if (s === 'Occupied') { busy++; known++; } else if (s === 'OutOfService') { off++; known++; }
  }
  const kw = Math.max(...st.e.map(e => e[1] || 0));
  const plugs = [...new Set(st.e.flatMap(e => String(e[2] || '').split('/')).filter(Boolean))].join(', ');
  return { free, busy, off, known, total: st.e.length, kw, plugs, state: !known ? 'unknown' : free ? 'free' : busy ? 'busy' : 'off' };
}
function renderCharging() {
  setData('charging', {
    type: 'FeatureCollection',
    features: (state.charging || []).map((st, i) => {
      const c = chargingCounts(st);
      return { type: 'Feature', geometry: { type: 'Point', coordinates: [st.lon, st.lat] }, properties: { i, state: c.state, label: c.known ? String(c.free) : 'E' } };
    }),
  });
}
let evAt = 0;
async function refreshCharging() {
  if (!$('evMode').checked || document.hidden || !state.charging?.length) return;
  evAt = Date.now();
  try {
    state.evStatus = await loadChargingStatus(new Set(state.charging.flatMap(st => st.e.map(e => e[0]))));
    renderCharging();
    if (state.result && !nav) renderResult();
  } catch { /* ohne Live-Status: Stationen trotzdem zeigen */ }
}
function applyEvMode() {
  const on = $('evMode').checked;
  for (const l of ['charging', 'charging-labels']) if (map.getLayer(l)) map.setLayoutProperty(l, 'visibility', on ? 'visible' : 'none');
  if (on && Date.now() - evAt > LIVE_EVERY) refreshCharging();
}
setInterval(refreshCharging, 2 * 60 * 1000);

function chargingPopupHtml(st) {
  const c = chargingCounts(st);
  const status = c.known
    ? `<b class="${c.free ? 'free-ok' : 'free-full'}">${c.free} von ${c.total} frei</b>${c.off ? ` · ${c.off} ausser Betrieb` : ''}`
    : `${c.total} Ladepunkte · Status unbekannt`;
  return `<div class="pp"><b><span class="dot" style="--c:#0d9488"></span>${esc(chargingName(st))}</b>
    <p>${status}</p><p>bis ${c.kw} kW · ${esc(c.plugs)}${st.pay ? ' · kostenpflichtig' : ''}</p>
    <p>${esc(st.op)}${st.a ? ` · ${esc(st.a)}` : ''}</p>${goBtn}</div>`;
}

/** Ohne Route: Parkplätze deutlich zeigen (Karte erkunden). Mit Route: zurücknehmen, die Runde steht im Vordergrund. */
function applySpotStyle() {
  if (!map.getLayer('spots')) return;
  const browsing = !state.result;
  // Mit Ergebnis: alles ausser Runde und Plan B/C abblenden, damit die Runde heraussticht
  // Ohne Ziel: weit draussen zart (sonst ein Teppich aus Punkten), beim Hineinzoomen kräftig
  map.setPaintProperty('spots', 'circle-opacity', browsing ? ['interpolate', ['linear'], ['zoom'], 13, 0.25, 14.5, 0.5, 16, 0.9] : 0.2);
  if (map.getLayer('garages')) {
    map.setPaintProperty('garages', 'icon-opacity', browsing ? 1 : 0.45);
    map.setPaintProperty('garages', 'text-opacity', browsing ? 1 : 0.45);
  }
  map.setPaintProperty('spots', 'circle-radius', browsing
    ? ['interpolate', ['linear'], ['zoom'], 13, 1.5, 15, 3, 18, 7]
    : ['interpolate', ['linear'], ['zoom'], 14, 1.5, 18, 5]);
  map.setPaintProperty('spots', 'circle-stroke-width', browsing ? ['interpolate', ['linear'], ['zoom'], 15, 0, 17, 1] : 0);
  map.setPaintProperty('spots', 'circle-stroke-color', '#ffffff');
}

// ---------------------------------------------------------------- Karte erkunden
// Tippen plant NICHT sofort: Parkplatz/Parkhaus -> Info-Blase; leere Stelle -> Markierung mit "Hierhin fahren".
// Ist eine Blase offen, schliesst ein Tippen daneben nur die Blase.
let popup = null;
function closePopup() { popup?.remove(); popup = null; }
function openPopup(lngLat, html, target) {
  closePopup();
  popup = new maplibregl.Popup({ offset: 14, closeButton: false, maxWidth: '280px', className: 'pp-popup' })
    .setLngLat(lngLat).setHTML(html).addTo(map);
  const el = popup.getElement();
  // ✕ zum Schliessen (oben rechts, 44 pt Trefferfläche)
  const x = document.createElement('button');
  x.type = 'button'; x.className = 'pp-close'; x.setAttribute('aria-label', 'Schliessen');
  x.innerHTML = icon('x', 16);
  x.addEventListener('click', (ev) => { ev.stopPropagation(); closePopup(); });
  el.querySelector('.maplibregl-popup-content')?.prepend(x);
  el.querySelector('[data-act="go"]')?.addEventListener('click', () => {
    closePopup();
    setDestination(target);
  });
  const release = backable(closePopup);
  popup.on('close', () => { release(); if (popup?.getElement() === el) popup = null; });
  requestAnimationFrame(() => keepPopupVisible(el));
}

/** Blase ganz sichtbar machen: Karte verschieben, falls sie am Rand oder unter Suche/Panel liegt. */
function keepPopupVisible(el) {
  if (!el?.isConnected) return;
  {
    const r = el.getBoundingClientRect();
    const top = (document.querySelector('.quick')?.getBoundingClientRect().bottom || 0) + 8;
    const panelOpen = !$('panel').classList.contains('is-empty');
    const bottom = window.innerWidth < 820 && panelOpen ? $('panel').getBoundingClientRect().top - 8 : window.innerHeight - 40;
    const left = window.innerWidth >= 820 && panelOpen ? $('panel').getBoundingClientRect().right + 8 : 8;
    const dx = r.left < left ? r.left - left : r.right > window.innerWidth - 8 ? r.right - (window.innerWidth - 8) : 0;
    const dy = r.top < top ? r.top - top : r.bottom > bottom ? Math.min(r.bottom - bottom, r.top - top) : 0;
    if (dx || dy) map.panBy([dx, dy], { duration: reduceMotion.matches ? 0 : 300 });
  }
}
const goBtn = `<button class="btn primary pp-go" data-act="go">${icon('navigate', 16)} Hierhin fahren</button>`;

/** 45 → "45 min", 120 → "2 h", 75 → "1 h 15" */
const fmtDur = (min) => min < 60 ? `${min} min` : min % 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}` : `${min / 60} h`;
const chf = (x) => (x === 0 ? 'gratis' : `CHF ${Number.isInteger(x) ? `${x}.–` : x.toFixed(2)}`);

/** Info-Blase eines Strassenparkplatzes: Art, Höchstdauer und was er kostet. */
function spotInfo(cat, dauer, lon, lat) {
  const c = CATEGORIES.find(x => x.id === cat);
  const want = +$('duration').value;
  const maxTxt = dauer ? `max. ${fmtDur(dauer)}` : null;
  const lines = [];
  let cost = '';
  if (cat === 2) {
    const high = isHighTariff(lon, lat);
    const steps = [30, 60, 120, 240].filter(m => !dauer || m <= dauer);
    lines.push(`${high ? 'Hochtarifzone (Innenstadt/Oerlikon)' : 'Normaltarif'}${maxTxt ? ` · ${maxTxt}` : ''}`);
    cost = `<div class="pp-price">${steps.map(m => `<span>${fmtDur(m)} <b>${chf(streetPrice(m, high))}</b></span>`).join('')}</div>`;
    if (dauer && want > dauer) lines.push(`Deine Parkdauer (${fmtDur(want)}) ist hier nicht erlaubt.`);
    else if (!steps.includes(want) && want < 1440) lines.push(`Für deine Parkdauer (${fmtDur(want)}): ${chf(streetPrice(want, high))}`);
    lines.push(high && zonesInfo?.bedienungszeiten ? `Gebührenpflichtig ${zonesInfo.bedienungszeiten.replace('Montag - Samstag', 'Mo–Sa').replace(' - ', '–')}, sonst gratis · Parkuhr oder App`
      : 'Gebührenpflichtig zu den Betriebszeiten der Parkuhr · Parkuhr oder App');
  } else if (cat === 0) {
    cost = `<div class="pp-price"><span>${fmtDur(dauer || 60)} <b>gratis</b></span><span>ganzer Tag <b>${chf(DAY_PERMIT_CHF)}</b></span></div>`;
    lines.push(`Mit Parkscheibe gratis, ${maxTxt || 'max. 1 h'} (Mo–Sa; Mittag bis 14.30, abends bis 9 Uhr)`);
    lines.push(`Länger: <a href="https://www.stadt-zuerich.ch/de/mobilitaet/parkieren/parkbewilligungen/tagesbewilligungen.html" target="_blank" rel="noopener">Tagesbewilligung Blaue Zone</a> ${chf(DAY_PERMIT_CHF)}, digital – kein Ausdruck nötig`);
  } else if (cat === 1) {
    cost = `<div class="pp-price"><span>${maxTxt || 'Parkieren'} <b>gratis</b></span></div>`;
  } else {
    lines.push(cat === 3 ? 'Nur mit Behindertenausweis' : cat === 4 ? 'Nur für Elektroautos beim Laden' : '');
  }
  return {
    title: c?.label || 'Parkplatz', color: c?.color || '#888',
    html: cost + lines.filter(Boolean).map(l => `<p>${l}</p>`).join(''),
  };
}

async function reverseLabel(lon, lat) {
  try {
    const res = await fetch(`https://photon.komoot.io/reverse?lang=de&lon=${lon}&lat=${lat}`, { signal: AbortSignal.timeout(4000) });
    const p = (await res.json()).features?.[0]?.properties;
    if (!p) return null;
    return [p.name && p.osm_key !== 'highway' ? p.name : null, [p.street, p.housenumber].filter(Boolean).join(' ')].filter(Boolean).join(', ') || null;
  } catch { return null; }
}

map.on('click', async (e) => {
  if (nav) return;
  const pad = 14; // Fingerbreite
  const box = [[e.point.x - pad, e.point.y - pad], [e.point.x + pad, e.point.y + pad]];
  const layers = ['charging', 'garages-plan', 'garages', 'routeSpots', 'spots', 'route'].filter(l => map.getLayer(l) && map.getLayoutProperty(l, 'visibility') !== 'none');
  const hit = map.queryRenderedFeatures(box, { layers })[0];
  if (hit?.layer.id === 'charging') {
    const st = state.charging[+hit.properties.i];
    openPopup([st.lon, st.lat], chargingPopupHtml(st), { lon: st.lon, lat: st.lat, label: `Ladestation ${chargingName(st)}` });
    return;
  }
  if (hit?.layer.id.startsWith('garages')) {
    const p = hit.properties;
    const [lon, lat] = hit.geometry.coordinates;
    // Voll/geschlossen: deutlich sagen und das nächste freie Parkhaus anbieten statt blind hinzuschicken
    const full = p.state === 'full';
    const alt = full ? state.garages
      .filter(g => g.name !== p.name && garageState(g).state === 'ok')
      .map(g => ({ g, d: haversine(g.lon, g.lat, lon, lat) }))
      .filter(x => x.d < 1200).sort((a, b) => a.d - b.d)[0] : null;
    const info = full ? esc(p.info).replace(/^(voll|geschlossen)/, '<b class="free-full">$1</b>') : esc(p.info);
    openPopup([lon, lat], `<div class="pp"><b><span class="pbadge" aria-hidden="true">P</span> ${esc(p.name)}</b><p>${info}</p>
      ${alt ? `<button class="btn primary pp-go" data-gnav="${esc(alt.g.name)}">${icon('navigate', 16)} ${esc(alt.g.name)} <small>${esc(garageState(alt.g).text)}, ${fmtDist(alt.d)}</small></button>` : ''}
      ${alt ? '<div class="pp-row">' : ''}<button class="btn pp-info" data-ginfo="${esc(p.name)}">${icon('info', 16)} ${alt ? 'Infos' : 'Alle Infos'}</button>${alt
        ? `<button class="btn pp-go" data-gnav="${esc(p.name)}">Trotzdem hin</button></div>`
        : `<button class="btn ${full ? '' : 'primary '}pp-go" data-gnav="${esc(p.name)}">${icon('navigate', 16)} ${full ? 'Trotzdem hin' : 'Hinfahren'}</button>`}</div>`,
      { lon, lat, label: `Parkhaus ${p.name}` });
    popup.getElement().querySelector('[data-ginfo]')?.addEventListener('click', () => openGarageSheet(p.name));
    popup.getElement().querySelectorAll('[data-gnav]').forEach(b => b.addEventListener('click', () => driveToGarage(b.dataset.gnav)));
    return;
  }
  if (hit?.layer.id === 'route') { reportPopup(e.lngLat); return; }
  if (hit) {
    const [lon, lat] = hit.geometry.coordinates;
    const t = spotInfo(+hit.properties.cat, +hit.properties.dauer || 0, lon, lat);
    openPopup([lon, lat], `<div class="pp"><b><span class="dot" style="--c:${t.color}"></span>${esc(t.title)}</b>${t.html}${goBtn}</div>`,
      { lon, lat, label: `${t.title}-Parkplatz` });
    return;
  }
  if (popup) { closePopup(); return; } // erst Blase schliessen, nicht gleich neue Markierung
  const lngLat = e.lngLat;
  const target = { lon: lngLat.lng, lat: lngLat.lat, label: 'Punkt auf der Karte' };
  openPopup(lngLat, `<div class="pp"><b>${icon('pin', 16)} <span class="pp-addr">Gewählter Punkt</span></b>${goBtn}</div>`, target);
  const mine = popup;
  const addr = await reverseLabel(lngLat.lng, lngLat.lat);
  if (addr && popup === mine) {
    popup.getElement().querySelector('.pp-addr').textContent = addr;
    requestAnimationFrame(() => keepPopupVisible(popup?.getElement()));
    target.label = addr;
  }
});
for (const l of ['charging', 'garages', 'garages-plan', 'spots', 'routeSpots']) {
  map.on('mouseenter', l, () => { map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', l, () => { map.getCanvas().style.cursor = ''; });
}

// ---------------------------------------------------------------- Fahrverbot melden
const REPO = 'yolonicola-wq/ParkPro';
/** Strassenabschnitt der Suchrunde am angetippten Punkt. */
function loopSegAt(lon, lat) {
  const g = state.graph, route = state.result?.loop?.route;
  if (!g || !route?.length) return null;
  const [px, py] = g.proj.toXY(lon, lat);
  let best = null, bd = 40;
  for (const id of new Set(route.map(eid => g.edges[eid].seg))) {
    const s = g.segs[id];
    for (let k = 1; k < s.xy.length; k++) {
      const d = pointSegDistXY(px, py, s.xy[k - 1], s.xy[k]);
      if (d < bd) { bd = d; best = s; }
    }
  }
  return best;
}
function pointSegDistXY(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}
/** Blase auf der Suchrunde: "Hier darf man nicht durch" – sperrt den Abschnitt sofort für dich, Meldung für alle über GitHub. */
function reportPopup(lngLat) {
  const seg = loopSegAt(lngLat.lng, lngLat.lat);
  if (!seg) return;
  const name = seg.name || 'Strasse ohne Namen';
  // Punkt auf der Strasse (Mitte des Abschnitts), nicht der ungenaue Fingertipp
  const mid = seg.coords[Math.floor(seg.coords.length / 2)];
  openPopup(lngLat, `<div class="pp"><b>${icon('info', 16)} ${esc(name)}</b><p>Darf man hier nicht durchfahren (Fahrverbot, gesperrt, Baustelle)?</p>
    <button class="btn primary" data-block>${icon('x', 16)} Fahrverbot melden</button></div>`);
  popup.getElement().querySelector('[data-block]')?.addEventListener('click', () => {
    addUserBlock({ name: seg.name || '', lon: mid[0], lat: mid[1] });
    state.graph = graphAt(state.graph, readOpts().when, true);
    snapSpots(state.graph, spotsWithin(state.spots, state.dest.lon, state.dest.lat, state.graph.radius + 50));
    replan(); fitToResult();
    const body = `Gemeldet in der App am ${new Date().toLocaleDateString('de-CH')}.

parkpro-block: ${JSON.stringify({ name: seg.name || '', lon: +mid[0].toFixed(6), lat: +mid[1].toFixed(6) })}

(Wird bei der nächsten wöchentlichen Aktualisierung für alle gesperrt.)`;
    const url = `https://github.com/${REPO}/issues/new?` + new URLSearchParams({ title: `Fahrverbot: ${name}`, labels: 'fahrverbot', body });
    openPopup(lngLat, `<div class="pp"><b>${icon('check', 16)} Für dich gesperrt</b><p>${esc(name)} wird nicht mehr befahren, die Runde ist neu berechnet.</p>
      <a class="btn" target="_blank" rel="noopener" href="${esc(url)}">${icon('flag', 16)} Für alle melden (GitHub)</a></div>`);
  });
}

// ---------------------------------------------------------------- Daten laden
async function loadChargingAndTariffs() { await loadTariffZones(); return loadCharging(); }
const dataReady = (async () => {
  try {
    status('Lade Parkplatzdaten …');
    [state.spots, state.garages] = await Promise.all([loadParking(), loadGarages()]);
    await attachGarageHeights(state.garages).catch(() => {}); // Einfahrtshöhen aus OSM (optional)
    const [info, manual, charging] = await Promise.all([loadGarageInfo().catch(() => ({})), loadManualGarageInfo(), loadChargingAndTariffs()]);
    state.charging = charging;
    for (const s of state.spots) if (s.cat === 2) s.high = isHighTariff(s.lon, s.lat); // Hochtarifzone?
    await Promise.all([loadQuartiere(state.spots), loadEvents()]); // Quartier pro Parkplatz (Parkdruck), Grossanlässe
    if (!state.dest && !nav) mapReady.then(() => { if (!state.dest && !nav) renderHome(); }); // Anlässe von heute auf der Startseite
    for (const g of state.garages) {
      // Parkleitsystem zuerst; fehlen dort Preise, ergänzen die recherchierten Angaben (z.B. Helvetiaplatz)
      const pls = g.pls ? info[g.pls] : null;
      const plsHasPrice = pls && (pls.tarife?.length || pls.stundenpreis);
      g.info = pls && plsHasPrice ? pls : (manual[g.name] ? { ...(pls || {}), ...manual[g.name] } : pls || null);
      if (g.info?.hoehe) g.maxheight = g.info.hoehe; // Angabe des Betreibers ist genauer als OSM
    }
    // Kein Hinweis-Bubble: die Zahl steht auf dem Ladebildschirm
    const sub = $('splashSub'); if (sub) sub.textContent = `${state.spots.length.toLocaleString('de-CH')} Parkplätze bereit`;
    status(null);
  } catch (e) {
    status(e.message, { error: true });
    throw e;
  }
})();

Promise.all([dataReady, mapReady]).then(() => {
  setData('spots', {
    type: 'FeatureCollection',
    features: state.spots.map(s => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [s.lon, s.lat] }, properties: { cat: s.cat, dauer: s.dauer } })),
  });
  renderGarages();
  renderCharging();
  applyEvMode();
});

// Live-Belegung der Parkhäuser: alle 2 min – aber nur, solange die App sichtbar ist (Akku, Datenvolumen).
const LIVE_EVERY = 2 * 60 * 1000;
let liveAt = 0;
async function refreshLive() {
  if (document.hidden) return;
  liveAt = Date.now();
  try {
    state.live = await loadLiveOccupancy();
    renderGarages();
    if (state.result && !nav) replan();
  } catch {
    state.live = null; // Plan B funktioniert auch ohne Live-Daten
  }
}
refreshLive();
setInterval(refreshLive, LIVE_EVERY);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (Date.now() - liveAt > LIVE_EVERY) refreshLive(); // zurück in der App: sofort aktualisieren, falls veraltet
  if (Date.now() - evAt > LIVE_EVERY) refreshCharging();
  applyMapStyle();
  if (!state.dest && !nav) renderHome(); // Auto-Countdown aktualisieren
});

// ---------------------------------------------------------------- Suche mit Vorschlägen beim Tippen
// Adressen (mit Hausnummer): Bund/swisstopo. Orte & Geschäfte (z.B. "Kunsthaus", "HB"): Photon (OpenStreetMap).
// Beide sind für Suche-beim-Tippen gedacht (Nominatim verbietet das, wird nur noch als Rückfall beim Absenden genutzt).
const ZH_BOX = { w: 8.44, s: 47.315, e: 8.63, n: 47.44 };
const inZh = (lon, lat) => lon >= ZH_BOX.w && lon <= ZH_BOX.e && lat >= ZH_BOX.s && lat <= ZH_BOX.n;
const stripTags = (s) => String(s || '').replace(/<[^>]+>/g, '');

async function searchAddresses(q, signal) {
  const url = `https://api3.geo.admin.ch/rest/services/api/SearchServer?type=locations&origins=address&limit=20&sr=4326&searchText=${encodeURIComponent(q)}`;
  const res = await fetch(url, { signal });
  if (!res.ok) return [];
  const { results = [] } = await res.json();
  return results.map(r => r.attrs).filter(a => inZh(a.lon, a.lat)).map(a => {
    const label = stripTags(a.label);              // "Langstrasse 10 8004 Zürich"
    const m = label.match(/^(.*?)\s+(\d{4}\s+.*)$/);
    return { kind: 'address', title: m ? m[1] : label, sub: m ? m[2] : 'Zürich', lon: a.lon, lat: a.lat };
  });
}

async function searchPlaces(q, signal) {
  const url = `https://photon.komoot.io/api/?lang=de&limit=10&lat=47.3769&lon=8.5417&bbox=${ZH_BOX.w},${ZH_BOX.s},${ZH_BOX.e},${ZH_BOX.n}&q=${encodeURIComponent(q)}`;
  const res = await fetch(url, { signal });
  if (!res.ok) return [];
  const { features = [] } = await res.json();
  const SKIP = new Set(['bus_stop', 'tram_stop', 'platform', 'stop_position', 'stop']);
  return features.filter(f => !SKIP.has(f.properties.osm_value)).map(f => {
    const p = f.properties;
    const street = [p.street, p.housenumber].filter(Boolean).join(' ');
    const title = p.name || street;
    const sub = [p.name ? street : '', [p.postcode, p.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    return { kind: p.name && p.osm_key !== 'highway' && p.osm_key !== 'place' ? 'place' : 'address', title, sub, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] };
  });
}

async function suggest(q, signal) {
  const [addr, places] = await Promise.all([
    searchAddresses(q, signal).catch(() => []),
    searchPlaces(q, signal).catch(() => []),
  ]);
  // Mit Hausnummer zuerst Adressen, sonst zuerst Orte; Doppelte (gleicher Name, < 60 m) weglassen
  const ordered = /\d/.test(q) ? [...addr, ...places] : [...places.slice(0, 4), ...addr, ...places.slice(4)];
  const out = [];
  for (const h of ordered) {
    if (out.some(o => o.title === h.title && haversine(o.lon, o.lat, h.lon, h.lat) < 60)) continue;
    out.push(h);
    if (out.length >= 7) break;
  }
  return out;
}

const search = { hits: [], active: -1, ctrl: null, timer: null, empty: false };

/** Google-/Apple-Maps-Link oder "47.37, 8.54" -> Ziel. Nur in der Region Zürich. */
function parseMapLink(q) {
  const m = q.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/)                                       // google.com/maps/…@47.37,8.54,17z
    || q.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/)                                         // Google-Ortsdaten
    || q.match(/[?&](?:q|ll|sll|daddr|destination|query)=(-?\d+\.\d+)(?:,|%2C)\s*(-?\d+\.\d+)/i) // ?q=47.37,8.54 (auch Apple)
    || q.match(/^\s*(-?\d{1,3}\.\d{3,})\s*[,; ]\s*(-?\d{1,3}\.\d{3,})\s*$/);            // reine Koordinaten
  if (!m) return null;
  let lat = +m[1], lon = +m[2];
  if (lat < 20 && lon > 40) [lat, lon] = [lon, lat]; // Reihenfolge vertauscht
  if (lon < 8.35 || lon > 8.75 || lat < 47.28 || lat > 47.48) return null;
  let name = '';
  try { name = decodeURIComponent((q.match(/\/place\/([^/@?]+)/) || [])[1] || '').replace(/\+/g, ' '); } catch { /* egal */ }
  return { kind: 'link', title: name || 'Ort aus Link', sub: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, lon, lat };
}

// ---------------------------------------------------------------- Gemerkte und zuletzt gesuchte Ziele
// Erscheinen beim Antippen des leeren Suchfelds – ohne Tippen zum Ziel. Bleiben auf dem Gerät.
const RECENT_KEY = 'parkpro.recent.v1', FAV_KEY = 'parkpro.favs.v1';
const readList = (k) => { try { return JSON.parse(localStorage.getItem(k) || '[]'); } catch { return []; } };
const writeList = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* voll */ } };
const sameDest = (a, b) => Math.abs(a.lon - b.lon) < 2e-4 && Math.abs(a.lat - b.lat) < 2e-4;
function rememberRecent(dest) {
  const list = readList(RECENT_KEY).filter(d => !sameDest(d, dest));
  list.unshift({ label: dest.label || 'Ziel', lon: dest.lon, lat: dest.lat });
  writeList(RECENT_KEY, list.slice(0, 8));
}
function isFav(dest) { return readList(FAV_KEY).some(d => sameDest(d, dest)); }
function toggleFav(dest) {
  const list = readList(FAV_KEY);
  const on = list.some(d => sameDest(d, dest));
  writeList(FAV_KEY, on ? list.filter(d => !sameDest(d, dest)) : [{ label: dest.label || 'Ziel', lon: dest.lon, lat: dest.lat }, ...list].slice(0, 10));
  return !on;
}
function quickHits() {
  const favs = readList(FAV_KEY).map(d => ({ title: d.label, note: 'Gemerkt', lon: d.lon, lat: d.lat, kind: 'fav' }));
  const recent = readList(RECENT_KEY).filter(d => !favs.some(f => sameDest(f, d)))
    .map(d => ({ title: d.label, note: 'Zuletzt gesucht', lon: d.lon, lat: d.lat, kind: 'recent' }));
  return [...favs, ...recent].slice(0, 7);
}
function showQuickHits() {
  search.hits = quickHits(); search.active = -1; renderSuggestions();
}

function renderSuggestions() {
  const list = $('suggestions');
  if (!search.hits.length && search.empty) {
    // Nichts gefunden: sagen, wie man trotzdem ans Ziel kommt (viele Praxen und Firmen fehlen in OpenStreetMap)
    list.innerHTML = `<li class="sug-empty" role="option" aria-disabled="true"><span class="sug-ic">${icon('info', 18)}</span>
      <span class="sug-txt">Nicht gefunden<small>Strasse und Hausnummer eingeben, auf die Karte tippen oder einen Link aus Google/Apple Maps einfügen.</small></span></li>`;
    list.hidden = false;
    return;
  }
  if (!search.hits.length) { list.hidden = true; $('destInput').setAttribute('aria-expanded', 'false'); return; }
  list.innerHTML = search.hits.map((h, i) => `
    <li role="option" id="sug-${i}" data-i="${i}" aria-selected="${i === search.active}"${i === search.active ? ' class="active"' : ''}>
      <span class="sug-ic${h.kind === 'fav' ? ' fav' : ''}">${icon({ place: 'star', fav: 'star', recent: 'clock' }[h.kind] || 'pin', 18)}</span>
      <span class="sug-txt">${esc(h.title)}<small>${esc(h.sub || h.note || '')}</small></span>
    </li>`).join('');
  list.hidden = false;
  $('destInput').setAttribute('aria-expanded', 'true');
  $('destInput').setAttribute('aria-activedescendant', search.active >= 0 ? `sug-${search.active}` : '');
}

$('destInput').addEventListener('input', () => {
  const q = $('destInput').value.trim();
  clearTimeout(search.timer);
  search.ctrl?.abort();
  if (q.length < 2) { search.empty = false; if (!q && document.activeElement === $('destInput')) showQuickHits(); else { search.hits = []; renderSuggestions(); } return; }
  search.timer = setTimeout(async () => {
    search.ctrl = new AbortController();
    try {
      const link = parseMapLink(q); // eingefügter Google-/Apple-Maps-Link oder Koordinaten
      search.hits = link ? [link] : await suggest(q, search.ctrl.signal);
      search.active = -1;
      search.empty = !search.hits.length && q.length >= 3;
      renderSuggestions();
    } catch { /* abgebrochen */ }
  }, 220);
});

// Das ✕ im Suchfeld leert es (Ereignis "search") – dann auch die Route verwerfen, wie in Apple Maps
$('destInput').addEventListener('search', () => { if (!$('destInput').value && state.dest) clearDestination(); });

$('destInput').addEventListener('keydown', (e) => {
  if (!search.hits.length) return;
  if (e.key === 'ArrowDown') { search.active = (search.active + 1) % search.hits.length; renderSuggestions(); e.preventDefault(); }
  else if (e.key === 'ArrowUp') { search.active = (search.active - 1 + search.hits.length) % search.hits.length; renderSuggestions(); e.preventDefault(); }
  else if (e.key === 'Escape') { search.hits = []; search.empty = false; renderSuggestions(); }
});

$('suggestions').addEventListener('pointerdown', (e) => e.preventDefault()); // Fokus im Feld behalten
$('suggestions').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-i]');
  if (li) pickHit(search.hits[+li.dataset.i]);
});
$('destInput').addEventListener('blur', () => setTimeout(() => { search.hits = []; search.empty = false; renderSuggestions(); }, 150));
$('destInput').addEventListener('focus', () => {
  const q = $('destInput').value.trim();
  if (q.length >= 2) $('destInput').dispatchEvent(new Event('input'));
  else if (!q) showQuickHits(); // gemerkte und letzte Ziele
});

// Absenden (Enter / "Los"): markierter bzw. erster Vorschlag, sonst Rückfall auf Nominatim
$('searchForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const q = $('destInput').value.trim();
  if (!q) return;
  clearTimeout(search.timer); search.ctrl?.abort();
  if (search.hits.length) { pickHit(search.hits[Math.max(0, search.active)]); return; }
  try {
    status('Suche Adresse …');
    let hits = await suggest(q);
    if (!hits.length) {
      const url = new URL('https://nominatim.openstreetmap.org/search');
      url.search = new URLSearchParams({ format: 'jsonv2', q: /zürich|zurich/i.test(q) ? q : `${q}, Zürich`, limit: '1', countrycodes: 'ch', viewbox: '8.44,47.44,8.63,47.32', bounded: '1' });
      const res = await fetch(url, { headers: { 'Accept-Language': 'de' } });
      const j = res.ok ? await res.json() : [];
      hits = j.map(h => ({ title: h.display_name.split(', ')[0], sub: h.display_name.split(', ').slice(1, 3).join(', '), lon: +h.lon, lat: +h.lat }));
    }
    status(null);
    if (!hits.length) { status('Keine Adresse in Zürich gefunden', { error: true, ms: 3000 }); return; }
    pickHit(hits[0]);
  } catch {
    status('Adresssuche nicht erreichbar', { error: true, ms: 4000 });
  }
});

function pickHit(h) {
  clearTimeout(search.timer); search.ctrl?.abort(); // noch laufende Vorschlags-Suche darf die Liste nicht wieder öffnen
  search.hits = []; search.active = -1; search.empty = false; renderSuggestions();
  $('destInput').value = h.title;
  $('destInput').blur();
  setDestination({ lon: +h.lon, lat: +h.lat, label: h.kind === 'place' || h.kind === 'link' || !h.sub ? h.title : `${h.title}, ${h.sub.replace(/^\d{4}\s+/, '')}` });
}

// ---------------------------------------------------------------- Planung
/** Ziel und Route verwerfen – zurück zum Erkunden der Karte. */
function clearDestination() {
  planSeq++; // laufende Planung verwerfen
  state.dest = null; state.result = null; state.origin = null; state.tune = null;
  destMarker.remove(); startMarker.remove(); closePopup();
  for (const s of ['route', 'routeSpots', 'walk', 'nav-approach']) setData(s, empty);
  renderGarages();
  applySpotStyle();
  $('destInput').value = '';
  renderHome();
  setSheet(getParked() ? 1 : 0);
}

// ---------------------------------------------------------------- Mein Auto
const carMarker = (() => {
  const el = document.createElement('div');
  el.className = 'car-pin';
  el.innerHTML = icon('car', 18);
  el.setAttribute('role', 'button');
  el.setAttribute('aria-label', 'Mein Auto – Karte öffnen');
  el.tabIndex = 0;
  // Antippen holt die (weggewischte) Karte "Mein Auto" zurück
  const reopen = (e) => { e.stopPropagation(); if (state.dest || nav) return; state.homeHidden = false; renderHome(); setSheet(Math.max(1, sheet.idx)); };
  el.addEventListener('click', reopen);
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') reopen(e); });
  return new maplibregl.Marker({ element: el });
})();

function carCardHtml() {
  const rec = getParked();
  if (!rec) { carMarker.remove(); return ''; }
  carMarker.setLngLat([rec.lon, rec.lat]).addTo(map);
  const dl = deadline(rec);
  const ago = Math.max(0, Math.round((Date.now() - rec.time) / 60000));
  const since = `seit ${fmtClock(new Date(rec.time))} (${ago < 60 ? `${ago} min` : `${Math.floor(ago / 60)} h ${ago % 60} min`})`;
  let status = '';
  if (dl.until) {
    const left = Math.round((dl.until - Date.now()) / 60000);
    status = left > 0
      ? `<p class="car-left ${left <= 10 ? 'free-full' : left <= 20 ? 'free-low' : 'free-ok'}">noch ${left < 60 ? `${left} min` : `${Math.floor(left / 60)} h ${left % 60} min`} · bis ${fmtClock(dl.until)}</p>`
      : `<p class="car-left free-full">Parkzeit abgelaufen seit ${-left} min (${fmtClock(dl.until)})</p>`;
  }
  const where = rec.garage ? `Parkhaus ${esc(rec.garage)}` : esc(dl.label);
  const canRemind = dl.until && dl.until - Date.now() > 12 * 60000;
  return `<div class="plan primary car-card">
    <header><span class="badge">${icon('car', 14)} Mein Auto</span><h3><span>${where}</span></h3></header>
    ${status}
    <p class="meta">Parkiert ${since}${dl.disc ? ` · Parkscheibe auf <b class="price">${fmtClock(dl.disc)}</b>` : ''}</p>
    ${dl.disc ? '<p class="note">Regeln der Blauen Zone (Mittag bis 14.30, abends bis 9 Uhr) sind berücksichtigt, Feiertage nicht. Signale vor Ort gehen vor.</p>' : ''}
    <div class="actions">
      <button class="btn primary" data-act="car-walk">${icon('walk', 18)} Zum Auto</button>
      ${canRemind ? `<button class="btn" data-act="car-ics">${icon('info', 16)} Erinnerung in Kalender</button>` : ''}
      <button class="btn" data-act="car-show">${icon('pin', 16)} Auf Karte</button>
      <button class="btn" data-act="car-done">${icon('check', 16)} Auto abgeholt</button>
    </div>
  </div>`;
}

/** "Standort nutzen": fragt nach dem Standort; mit Standort beginnt die Runde dort, wo man ankommt. */
async function locateAndReplan() {
  status('Bestimme Standort …');
  const pos = await getPosition();
  if (!pos) {
    status('Standort nicht verfügbar – in den Einstellungen des Browsers/Handys für diese Seite erlauben.', { error: true, ms: 6000 });
    return;
  }
  status(null);
  state.origin = pos;
  await loadApproach(pos);
  if (state.dest) { replan(); fitToResult(); }
}

/** Grossanlässe heute: "Heute 20:30 · FCZ – FC Lugano · Stadion Letzigrund – rundherum wird’s voll". Antippen = Karte dorthin. */
function eventsHtml() {
  const now = Date.now();
  const list = upcomingEvents(now, 12);
  if (!list.length) return '';
  const day = (t) => (new Date(t).toDateString() === new Date(now).toDateString() ? 'Heute' : 'Morgen');
  return `<div class="plan events-card"><header><span class="badge">${icon('flag', 13)} Anlässe</span><h3>Hier wird’s voll</h3></header>
    ${list.slice(0, 3).map(e => `<button type="button" class="ev-row" data-act="ev-show" data-lon="${e.lon}" data-lat="${e.lat}">
      <b>${e.now ? 'Jetzt' : `${day(e.start)} ${hhmm(new Date(e.start))}`}</b><span>${esc(e.name)}<small>${esc(e.venue)} – rundherum schwieriger parkieren</small></span></button>`).join('')}
  </div>`;
}

/** Startansicht ohne Ziel: ggf. "Mein Auto" + Hinweis. */
function renderHome() {
  const card = carCardHtml() + eventsHtml();
  $('results').innerHTML = card;
  showPanel(!!card && !state.homeHidden); // ohne Ziel und ohne parkiertes Auto (oder weggewischt): nur die Karte
  fitSheetToContent();
}

/** Panel nur zeigen, wenn es etwas zu zeigen gibt (Route, Mein Auto). */
/** Panel nur so hoch wie der Inhalt (ohne Ziel). Mit Ziel gilt wieder die normale Höhe. */
function fitSheetToContent() {
  requestAnimationFrame(() => {
    const body = document.querySelector('#panel .sheet-body');
    const pad = body ? parseFloat(getComputedStyle(body).paddingTop) + parseFloat(getComputedStyle(body).paddingBottom) : 24;
    if (state.dest || !$('results').innerHTML.trim()) { if (sheet.fit) { sheet.fit = 0; setSheet(sheet.idx); } return; }
    sheet.fit = Math.ceil($('panelHandle').offsetHeight + $('results').scrollHeight + pad + 8);
    setSheet(sheet.idx);
  });
}
function showPanel(on) {
  $('panel').classList.toggle('is-empty', !on);
  document.body.classList.toggle('panel-open', on);
  // Weggewischt: kleiner Knopf unten holt es zurück (sonst wären die Anlässe bis zum nächsten Ziel weg)
  const peek = !on && state.homeHidden && !state.dest && !nav && !!$('results').innerHTML.trim();
  $('homePeek').hidden = !peek;
  if (peek) $('homePeekText').textContent = [getParked() && 'Mein Auto', upcomingEvents(Date.now(), 12).length && 'Anlässe'].filter(Boolean).join(' & ') || 'Anzeigen';
}
$('homePeek').insertAdjacentHTML('afterbegin', icon('chevron', 14, 'ic-up'));
$('homePeek').addEventListener('click', () => { state.homeHidden = false; renderHome(); setSheet(Math.max(1, sheet.idx)); });

function downloadReminder() {
  const rec = getParked();
  const dl = rec && deadline(rec);
  if (!dl?.until) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(icsFor(rec, dl.until));
  a.download = 'parkpro-erinnerung.ics';
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  status(`Erinnerung für ${fmtClock(new Date(dl.until - 10 * 60000))} – im Kalender hinzufügen`, { ms: 4000 });
}

// Countdown aktuell halten (nur wenn die Startansicht sichtbar ist)
setInterval(() => { if (!state.dest && !nav && !document.hidden && getParked()) renderHome(); }, 30000);

async function setDestination(dest) {
  state.dest = dest;
  if (sheet.fit) { sheet.fit = 0; setSheet(sheet.idx); } // wieder normale Höhe (war auf "Mein Auto" verkleinert)
  rememberRecent(dest);
  state.homeHidden = false; // nach diesem Ziel wieder normal anzeigen
  destMarker.setLngLat([dest.lon, dest.lat]).addTo(map);
  // Platzhalter, bis die Suchrunde berechnet ist
  $('results').innerHTML = `<h2 class="dest-title">${icon('pin', 20)}<span>${esc(dest.label || 'Ziel')}</span></h2>
    <div class="skeleton" aria-hidden="true"><i></i><i></i><i></i></div><div class="skeleton" aria-hidden="true"><i></i><i></i></div>`;
  showPanel(true);
  if (sheet.idx === 0) setSheet(1);
  await plan();
}

function getPosition() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      p => resolve({ lon: p.coords.longitude, lat: p.coords.latitude }),
      () => resolve(null), { timeout: 8000, maximumAge: 60000 });
  });
}

/** Route Standort → Ziel (OSRM). Daraus bestimmt findEntry() den Start der Suchrunde. */
async function loadApproach(origin) {
  state.approach = null; state.approachRoute = null;
  if (haversine(origin.lon, origin.lat, state.dest.lon, state.dest.lat) < 120) return; // schon da
  try {
    status('Berechne Anfahrt …');
    state.approachRoute = await osrmRoute(origin, state.dest); // {coords, maneuvers} – die Navigation fährt genau diese Anfahrt
    state.approach = state.approachRoute.coords;
  } catch { /* ohne Anfahrt: Start beim Ziel */ }
}

let planSeq = 0;
// ---------------------------------------------------------------- Echte Fusswege Parkhaus -> Ziel
// Luftlinie x 1.25 unterschätzt den Weg bei Flüssen, Bahngeleisen, grossen Blöcken oder am Hang deutlich (bis +35 %).
// Darum einmal pro Ziel die echten Fusswege aller Parkhäuser in der Nähe holen (OSRM Fuss-Profil, eine Abfrage),
// dazu die Höhe von Parkhaus und Ziel (swisstopo): bergauf zählt jeder Höhenmeter wie ~16 m Weg
// (Schweizer Wanderformel: 300 Hm pro Stunde ≈ 12 s pro Höhenmeter).
const CLIMB_M = 16;
const footWalks = { key: '', map: new Map() };
const destKey = (d) => `${d.lon.toFixed(5)},${d.lat.toFixed(5)}`;
/** {dist, up, eff} – eff = Weg + Steigung als "gefühlte" Meter (für Minuten und Bewertung) */
function garageWalkInfo(g) {
  return state.dest && footWalks.key === destKey(state.dest) ? footWalks.map.get(g.name) ?? null : null;
}
function garageWalk(g) { return garageWalkInfo(g)?.eff ?? null; }
/** ", 30 m bergauf" – erst ab 8 Höhenmetern erwähnenswert */
function upTxt(g) { const up = garageWalkInfo(g)?.up || 0; return up >= 8 ? `, ${up} m bergauf` : ''; }
/** WGS84 -> LV95 (Näherungsformel swisstopo, ~1 m genau) */
function toLV95(lon, lat) {
  const p = (lat * 3600 - 169028.66) / 10000, l = (lon * 3600 - 26782.5) / 10000;
  return {
    e: 2600072.37 + 211455.93 * l - 10938.51 * l * p - 0.36 * l * p * p - 44.54 * l ** 3,
    n: 1200147.07 + 308807.95 * p + 3745.25 * l * l + 76.63 * p * p - 194.56 * l * l * p + 119.79 * p ** 3,
  };
}
const heightCache = new Map();
async function heightAt(lon, lat) {
  const k = `${lon.toFixed(5)},${lat.toFixed(5)}`;
  if (!heightCache.has(k)) {
    const { e, n } = toLV95(lon, lat);
    heightCache.set(k, fetch(`https://api3.geo.admin.ch/rest/services/height?easting=${e.toFixed(1)}&northing=${n.toFixed(1)}&sr=2056`, { signal: AbortSignal.timeout(6000) })
      .then(r => (r.ok ? r.json() : null)).then(j => (j ? +j.height : null)).catch(() => null));
  }
  return heightCache.get(k);
}
async function loadGarageWalks(dest) {
  const key = destKey(dest);
  if (footWalks.key === key) return false;
  const near = state.garages.filter(g => haversine(g.lon, g.lat, dest.lon, dest.lat) < 1100).slice(0, 60);
  if (!near.length) return false;
  try {
    const coords = [...near.map(g => `${g.lon},${g.lat}`), `${dest.lon},${dest.lat}`].join(';');
    const res = await fetch(`https://routing.openstreetmap.de/routed-foot/table/v1/foot/${coords}?destinations=${near.length}&annotations=distance`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return false;
    const j = await res.json();
    const map = new Map();
    near.forEach((g, i) => {
      const d = j.distances?.[i]?.[0];
      // Nie kürzer als die Luftlinie; Ausreisser (Router fand keinen Weg) ignorieren
      const air = haversine(g.lon, g.lat, dest.lon, dest.lat);
      if (Number.isFinite(d) && d >= air * 0.95 && d < air * 4 + 300) map.set(g.name, { g, dist: Math.max(d, air), up: 0 });
    });
    // Höhen nur für die, die als Plan B/C in Frage kommen (Fussweg bis ~1.3 km)
    const cand = [...map.values()].filter(w => w.dist <= 1300).sort((a, b) => a.dist - b.dist).slice(0, 15);
    const [hDest, ...hs] = await Promise.all([heightAt(dest.lon, dest.lat), ...cand.map(w => heightAt(w.g.lon, w.g.lat))]);
    cand.forEach((w, i) => { if (hDest != null && hs[i] != null) w.up = Math.max(0, Math.round(hDest - hs[i])); });
    for (const w of map.values()) { w.eff = w.dist + w.up * CLIMB_M; delete w.g; }
    footWalks.key = key; footWalks.map = map;
    return true;
  } catch { return false; } // offline: Schätzung bleibt
}

async function plan() {
  if (!state.dest) return;
  const seq = ++planSeq;
  const opts = readOpts();
  const dest = state.dest;
  try {
    await Promise.all([dataReady, mapReady]);
    const radius = opts.maxWalk + GRAPH_MARGIN;
    const key = `${dest.lon.toFixed(5)},${dest.lat.toFixed(5)}`;
    if (!state.graph || state.graphKey !== key || state.graph.radius < radius) {
      status('Lade Strassennetz (OpenStreetMap) …');
      const loadRadius = Math.max(radius, 750);
      const graph = await loadStreetGraph(dest.lon, dest.lat, loadRadius, searchTime());
      if (seq !== planSeq) return;
      graph.radius = loadRadius;
      snapSpots(graph, spotsWithin(state.spots, dest.lon, dest.lat, loadRadius + 50));
      state.graph = graph; state.graphKey = key;
    }
    const walks = loadGarageWalks(dest); // läuft im Hintergrund, danach wird neu gerechnet
    state.origin = null; state.approach = null; state.approachRoute = null;
    if (opts.startMode === 'auto') {
      // Anfahrt vom Standort zum Ziel: die Suchrunde beginnt dort, wo diese die ersten passenden Plätze erreicht
      status('Bestimme Standort …');
      state.origin = await getPosition();
      if (seq !== planSeq) return;
      if (state.origin) await loadApproach(state.origin);
      if (seq !== planSeq) return;
    }
    if (seq !== planSeq) return;
    replan();
    fitToResult();
    walks.then((changed) => { if (changed && seq === planSeq && state.dest === dest && !nav) replan(); });
  } catch (e) {
    console.error(e);
    status('Fehler: ' + e.message, { error: true, ms: 6000 });
  }
}

/** Wann wird gesucht? Ankunftszeit (Termin) oder jetzt + Anfahrt. Danach richten sich zeitliche Fahrverbote. */
function searchTime() {
  if (state.appt) return new Date(apptDate(state.appt) - 10 * 60e3);
  const drive = state.approachRoute?.dur ? state.approachRoute.dur * trafficFactor(new Date()) : 0;
  return new Date(Date.now() + drive * 1000);
}
/** Strassennetz auf die Suchzeit bringen (Nachtfahrverbot, Sonntagsfahrverbot, Baustellen …). */
function syncGraphTime(when = searchTime()) {
  const g = graphAt(state.graph, when);
  if (g === state.graph) return false;
  snapSpots(g, spotsWithin(state.spots, state.dest.lon, state.dest.lat, g.radius + 50));
  state.graph = g;
  return true;
}

function replan() {
  if (!state.graph || !state.dest || !map.getSource('walk')) return;
  syncGraphTime();
  const opts = readOpts();
  const t0 = performance.now();
  const n = evaluateSegments(state.graph, state.dest, opts);
  const garages = rankGarages(state.garages, state.live, state.dest, opts).filter(g => !g.tooLow);
  const usable = garages.filter(g => !g.full);
  const planB = opts.allowGarage ? usable[0] : null;
  const planC = opts.allowGarage ? usable[1] : null;

  let loop = null;
  if (opts.cats.length && n > 0) {
    const entry = state.approach ? findEntry(state.graph, state.approach, state.dest, opts) : null;
    const start = entry ? entry.node : nearestNode(state.graph, state.dest.lon, state.dest.lat);
    loop = planSearchLoop(state.graph, start, { ...opts, startEdge: entry?.edge >= 0 ? entry.edge : undefined }, planB);
    loop.start = start; loop.entry = entry;
  }
  state.result = { opts, loop, planB, planC, garages, candidates: n, ms: performance.now() - t0 };
  status(null);
  renderResult();
}

// ---------------------------------------------------------------- Darstellung
function routeCoords(route) {
  const { edges, segs } = state.graph;
  const coords = [];
  for (const eid of route) {
    const e = edges[eid];
    const c = segs[e.seg].coords;
    const part = e.reverse ? [...c].reverse() : c;
    for (const p of part) {
      const last = coords[coords.length - 1];
      if (!last || last[0] !== p[0] || last[1] !== p[1]) coords.push(p);
    }
  }
  return coords;
}

/** Google-Maps-Suche nach dem Parkhaus: zeigt Bewertungen und Fotos (ohne API-Key). */
function garageReviewsUrl(g) {
  return 'https://www.google.com/maps/search/?' + new URLSearchParams({ api: '1', query: `Parkhaus ${g.name}, ${g.adresse}, Zürich` });
}

// ---------------------------------------------------------------- Parkhaus-Details (ⓘ)
// Die PLS-Tarife sind Fliesstext ("0.5 Std. / CHF 1.50 1.0 Std. / CHF 2.00 … Jede weitere Stunde CHF 3.00").
// Wir zerlegen ihn in Zeilen: Dauer → Preis, plus Zusätze (Tagespauschale, Ticketverlust …).
const PRICE_RE = /CHF\s*(\d+(?:[.,]\d{1,2})?)(?:\.[–-])?(\s*\/\s*Std\.?)?/g;
const WINDOW_RE = /(?:(?:Mo|Di|Mi|Do|Fr|Sa|So)\s*-\s*(?:Mo|Di|Mi|Do|Fr|Sa|So)\s*:?\s*)?\(?\d{1,2}\.\d{2}(?:\s*Uhr)?\s*(?:-|bis)\s*\d{1,2}\.\d{2}\s*Uhr\)?/;
const fmtHours = (h) => { const m = Math.round(h * 60); if (m < 60) return `${m} min`; const hh = Math.floor(m / 60), mm = m % 60; return mm ? `${hh} h ${mm}` : `${hh} h`; };
const fmtWindow = (s) => s.replace(/[()]/g, '').replace(/(\d{1,2})\.(\d{2})/g, '$1:$2').replace(/\s*Uhr\s*(?=-|bis)/g, ' ').replace(/\s*(?:-|bis)\s*(?=\d)/g, '–').replace(/\b(Mo|Di|Mi|Do|Fr|Sa|So)\s*-\s*(?=(?:Mo|Di|Mi|Do|Fr|Sa|So)\b)/g, '$1–').replace(/:\s*$/, '').replace(/\s+/g, ' ').trim();
function normLabel(s) {
  return s.replace(/^[\s|/:+]+|[\s|/:+]+$/g, '')
    .replace(/(\d+)\s*Std\.?\s*(\d+)\s*min/gi, '$1 h $2')
    .replace(/(\d+(?:\.\d+)?)\s*(?:Std\.?|Stunden?)(?![a-zäöü])/gi, (_, n) => (+n % 1 ? fmtHours(+n) : `${+n} h`))
    .replace(/(\d)\s*min\.?/gi, '$1 min').replace(/\bpro Std\.?/g, 'pro Stunde').replace(/\bMin\./g, 'min')
    .replace(/(\d)\s*-\s*(\d)/g, '$1–$2').replace(/\s+/g, ' ').trim();
}
/**
 * Tariftext → { when, rows: [{k, v} | {head}] }. Zerlegt am Preis ("CHF …"): Text davor ist die Bezeichnung.
 * Formate der Betreiber: "0.5 Std. / CHF 1.50", "bis 30min | CHF 2", "CHF 2.50 pro Stunde", Zeitfenster dazwischen …
 */
function parseTariff(text) {
  if (!text) return null;
  const t = ` ${text.replace(/^\s*:\s*/, '')} `
    .replace(/Parkabonnement:\s*([^|]*?)\s*Wert\s*(CHF\s*\d+)\s*\|\s*Preis\s*(CHF\s*\d+)/gi, 'Parkabonnement ($1) $3 (Wert $2)')
    .replace(/(CHF\s*[\d.]+[–-]?)\s*\+\s*Std\.\s*Tarif/gi, '$1 (plus Stundentarif)');
  const parts = [];
  let last = 0;
  for (const m of t.matchAll(PRICE_RE)) {
    parts.push([t.slice(last, m.index), chf(+m[1].replace(',', '.')) + (m[2] ? '/h' : '')]);
    last = m.index + m[0].length;
  }
  let tail = t.slice(last).trim();
  let when = '';
  const w0 = parts[0]?.[0].match(WINDOW_RE);
  if (w0 && !parts[0][0].slice(w0.index + w0[0].length).replace(/[\s:]/g, '')) { when = fmtWindow(parts[0][0]); parts[0][0] = ''; }
  if (parts.length && !parts[0][0].trim()) { // Preis zuerst ("CHF 2.50 pro Stunde"): Bezeichnung steht danach
    const labels = [...parts.slice(1).map(p => p[0]), tail];
    parts.forEach((p, i) => { p[0] = labels[i]; });
    tail = '';
  }
  const rows = [];
  const prev = () => [...rows].reverse().find(r => r.k != null);
  for (let [lab, val] of parts) {
    lab = lab.trim().replace(/^\)\s*/, '');
    const g = lab.match(/^\(([^)]*)\)\s*/); // "(Wert CHF …)" gehört zum vorherigen Preis
    if (g && prev()) { prev().v += ` (${g[1].trim()})`; lab = lab.slice(g[0].length); }
    const w = lab.match(WINDOW_RE);
    if (w) {
      const head = fmtWindow(lab.slice(0, w.index + w[0].length));
      lab = lab.slice(w.index + w[0].length);
      if (!rows.length && !when) when = head; else rows.push({ head });
    }
    lab = lab.trim();
    if (/^\(/.test(lab) && prev()) { prev().v += ` ${lab.replace(/\s*:?$/, ':')} ${val})`.replace(/\(\s*/, '('); continue; }
    if ((lab === '' || lab === '+') && prev()) { prev().v += `${lab === '+' ? ' +' : ''} ${val}`; continue; }
    rows.push({ k: normLabel(lab).replace(/\s+:/g, ':') || 'Tarif', v: val });
  }
  tail = tail.replace(/^\)\s*/, '').trim();
  if (tail) {
    if (tail.length <= 20 && prev()) prev().v += ` ${tail}`;
    else rows.push({ k: normLabel(tail), v: '' });
  }
  return { when, rows };
}
function tariffBlock(ic, title, text) {
  const t = parseTariff(text);
  if (!t || !t.rows.length) return '';
  const n = t.rows.filter(r => r.k != null).length;
  return `<section class="tariff-block">
    <h4>${icon(ic, 16)}<span>${title}</span>${t.when ? `<small>${esc(t.when)}</small>` : ''}</h4>
    <div class="tariff-rows${n > 10 ? ' two' : ''}">${t.rows.map(r => r.head ? `<h5>${esc(r.head)}</h5>`
      : r.v ? `<div${/^(\d|bis |ab |pro )/.test(r.k) && r.v.length <= 10 ? '' : ' class="wide"'}><span>${esc(r.k)}</span><b>${esc(r.v)}</b></div>` : `<p>${esc(r.k)}</p>`).join('')}</div>
  </section>`;
}

// "Besonderes" (Freitext) → Ausstattung mit Symbolen. Erkannte Stellen werden aus dem Text entfernt,
// Unbekanntes bleibt als kurzer Hinweis stehen.
const FEATURES = [
  [/(\d+) Parkplätze im ([\d.]+)\s*UG mit (?:E-Tankstelle|Ladestationen|Elektro-Tankstelle)(?: für Elektrofahrzeuge)?/gi, 'bolt', (m) => `${m[1]} E-Ladeplätze`],
  [/E-Tankstelle(?:\s*\(([^)]*)\))?/gi, 'bolt', (m) => `E-Laden${m[1] ? ` (${m[1]})` : ''}`],
  [/(?:das parkhaus ist )?video[üu]berwach(?:t|ung)\.?/gi, 'camera', 'Videoüberwacht'],
  [/(?<![\wäöü])[üÜ]berwacht(?![\wäöü])/g, 'shield', 'Überwacht'], // \b kennt keine Umlaute
  [/\|?\s*zudem (\d+) Parkplätze à ([\d.]+) m/gi, 'car', (m) => `${m[1]} Plätze bis ${m[2]} m Höhe`],
  [/kein lift/gi, 'elevator', 'Kein Lift', 'neg'],
  [/lift und toilett(?:e|en) (?:auch )?für behinderte\.?/gi, 'accessible', 'Lift & WC rollstuhlgängig'],
  [/\blift\b/gi, 'elevator', 'Lift'],
  [/\btoilett(?:e|en)\b/gi, 'wc', 'WC'],
  [/spezielle behinderten- und frauen-?parkplätze/gi, 'person', 'Frauen- & Behindertenplätze'],
  [/(?:bediente )?(?<![-\w])tankstelle(?:,)?/gi, 'fuel', 'Tankstelle'],
  [/(?:und )?auto-?wasch(?:strasse|anlage)/gi, 'drop', 'Autowäsche'],
  [/dauermiete(?:\/-parkplätze inkl\. od\. exkl\. strom)?|dauerkarten \(auf anfrage\)/gi, 'key', 'Dauermiete'],
  [/\/?\s*handyempfang/gi, 'signal', 'Handyempfang'],
  [/betriebszentrale 24 std\. besetzt/gi, 'headset', '24 h besetzt'],
  [/ausleihe von regenschirmen/gi, 'umbrella', 'Schirme zum Ausleihen'],
  [/aufladbare wertkarten \(rabatt-?gewährung\)/gi, 'card', 'Wertkarten mit Rabatt'],
  [/vorauszahlung möglich/gi, 'card', 'Vorauszahlung'],
  [/bediente paketausgabe[^.]*?ladenöffnungszeiten/gi, 'package', 'Paketausgabe'],
  [/max\. parkzeit (\d+) std\./gi, 'clock', (m) => `max. ${m[1]} h`],
];
const TICKET_RE = [
  [/bei ticketverlust:.*?chf\s*(\d+)[^.]*?24 std\./gi, (m) => `CHF ${m[1]} pro angefangene 24 h`],
  [/(?:kosten bei )?ticketverlust wird durch eingabe des kennzeichens[^.]*\.?/gi, () => 'nach Parkdauer (Kennzeichen)'],
  [/verlorenes ticket chf\s*([\d.]+)/gi, (m) => `CHF ${fmtChf(+m[1])}`],
];
function parseFeatures(text) {
  let t = ` ${text || ''} `;
  const feats = new Map();
  let ticket = '';
  for (const [re, label] of TICKET_RE) t = t.replace(re, (...m) => { ticket ||= label(m); return ' '; });
  t = t.replace(/(?:max\.\s*)?einfahrt?s?höhe[^0-9]{0,12}\d[.,]\d+\s*m/gi, ' '); // steht schon bei "Einfahrtshöhe"
  for (const [re, ic, label, cls] of FEATURES) {
    t = t.replace(re, (...m) => {
      const txt = typeof label === 'function' ? label(m) : label;
      if (!feats.has(txt)) feats.set(txt, { ic, txt, cls });
      return ' ';
    });
  }
  // Doppelte: "Lift & WC rollstuhlgängig" deckt "Lift"/"WC" ab, "Kein Lift" schliesst "Lift" aus
  if (feats.has('Lift & WC rollstuhlgängig')) { feats.delete('Lift'); feats.delete('WC'); }
  if (feats.has('Kein Lift')) feats.delete('Lift');
  if (feats.has('Videoüberwacht')) feats.delete('Überwacht');
  const rest = t.replace(/[|]/g, ' ').replace(/\s+/g, ' ').replace(/^(und|auch|zudem)\s+/i, '').trim();
  return { feats: [...feats.values()], ticket, rest: rest.length >= 6 ? rest : '' };
}

function openGarageSheet(name) {
  const g = state.garages.find(x => x.name === name);
  if (!g) return;
  closePopup();
  const i = g.info || {};
  const l = g.pls ? state.live?.get(g.pls) : null;
  const want = +$('duration').value;
  const carH = parseFloat($('carHeight').value);
  const row = (k, v) => (v ? `<div class="row-item"><span>${k}</span><span class="row-val">${v}</span></div>` : '');

  // Belegung
  let occ = '<p class="meta">Keine Live-Belegung (nicht am Parkleitsystem angeschlossen).</p>';
  if (l) {
    const used = g.plaetze ? Math.max(0, Math.min(1, 1 - (l.free ?? 0) / g.plaetze)) : null;
    const cls = !l.open || l.free === 0 ? 'free-full' : l.free < 10 ? 'free-low' : 'free-ok';
    occ = `<p class="car-left ${cls}">${!l.open ? 'geschlossen' : l.free === 0 ? 'voll' : `${l.free} von ${g.plaetze} frei`}</p>
      ${used != null ? `<div class="occ-bar" role="img" aria-label="${Math.round(used * 100)} % belegt"><i class="${cls}" style="width:${Math.round(used * 100)}%"></i></div>` : ''}
      <p class="meta">Live vom Parkleitsystem${l.updated ? `, Stand ${fmtClock(l.updated)}` : ''}</p>`;
  }

  // Preise
  const durs = [[30, '30 min'], [60, '1 h'], [120, '2 h'], [180, '3 h'], [240, '4 h'], [480, '8 h'], [1440, 'ganzer Tag']];
  if (want < 1440 && !durs.some(([m]) => m === want)) { durs.push([want, fmtDur(want)]); durs.sort((a, b) => a[0] - b[0]); }
  const prices = durs.map(([m, t]) => [m, t, garagePrice(i, m)]).filter(([, , p]) => p != null);
  const priceHtml = prices.length
    ? `<div class="price-grid">${prices.map(([m, t, p]) => `<div class="${m === want ? 'is-want' : ''}"><span>${t}</span><b>${p === 0 ? 'gratis' : `CHF ${fmtChf(p)}`}</b></div>`).join('')}</div>`
    : `<p class="meta">Keine Tarife veröffentlicht.</p><a class="btn" href="${esc(garagePriceSearchUrl(g))}" target="_blank" rel="noopener">${icon('search', 16)} Preise suchen</a>`;

  const heightWarn = g.maxheight && Number.isFinite(carH) && carH > g.maxheight ? ` <b class="free-full">– zu niedrig für dein Auto (${carH} m)</b>` : '';
  const walk = state.dest ? Math.round(garageWalk(g) ?? haversine(g.lon, g.lat, state.dest.lon, state.dest.lat) * 1.25) : null;

  const fullTariff = [tariffBlock('sun', 'Tag', i.normalText), tariffBlock('moon', 'Nacht', i.nacht), tariffBlock('calendar', 'Sonn- & Feiertage', i.sonntag)].join('');
  const feat = parseFeatures(i.besonderes);

  $('garageTitle').textContent = g.name;
  $('garageBody').innerHTML = `
    ${i.kunden ? '<p class="nav-hint">Kundenparkplatz – nur beim Einkauf</p>' : ''}
    <h3 class="sec">Belegung</h3><div class="group pad">${occ}</div>
    <h3 class="sec">Preise${want < 1440 ? ` · deine Parkdauer ${durationLabel(want)} markiert` : ''}</h3>
    <div class="group pad">${priceHtml}
      ${fullTariff ? `<details class="tarif"><summary><span>Ganzer Tarif</span>${icon('chevron', 16)}</summary><div class="tarif-body">${fullTariff}</div></details>` : ''}
    </div>
    ${feat.feats.length || feat.ticket || feat.rest ? `<h3 class="sec">Ausstattung</h3>
    <div class="group pad">
      ${feat.feats.length ? `<div class="feats">${feat.feats.map(f => `<span class="feat${f.cls ? ' ' + f.cls : ''}">${icon(f.ic, 17)}${esc(f.txt)}</span>`).join('')}</div>` : ''}
      ${feat.ticket ? `<p class="feat-line">${icon('ticket', 16)}<span>Ticket verloren: <b>${esc(feat.ticket)}</b></span></p>` : ''}
      ${feat.rest ? `<p class="feat-line">${icon('info', 16)}<span>${esc(feat.rest)}</span></p>` : ''}
    </div>` : ''}
    <h3 class="sec">Infos</h3>
    <div class="group">
      ${row('Adresse', esc(g.adresse))}
      ${walk != null ? row('Zu Fuss zum Ziel', `${fmtDist(garageWalkInfo(g)?.dist ?? walk)}${upTxt(g)} (≈ ${walkMin(walk)} min)`) : ''}
      ${row('Öffnungszeiten', esc(i.oeffnung || ''))}
      ${row('Einfahrtshöhe', g.maxheight ? `max. ${g.maxheight} m${heightWarn}` : 'unbekannt')}
      ${row('Plätze', g.plaetze ? String(g.plaetze) : '')}
      ${row('E-Ladeplätze', g.elektro ? String(g.elektro) : '')}
      ${row('Behindertenplätze', g.behinderte ? String(g.behinderte) : '')}
      ${row('Betreiberin', esc(i.betreiber || ''))}
    </div>
    <div class="actions sheet-actions">
      <button class="btn primary" data-gnav="${esc(g.name)}">${icon('navigate', 18)} Hinfahren</button>
      <a class="btn" href="${esc(garageReviewsUrl(g))}" target="_blank" rel="noopener">${icon('star', 16)} Bewertungen &amp; Fotos</a>
      ${g.link ? `<a class="btn" href="${esc(g.link)}" target="_blank" rel="noopener">Parkleitsystem</a>` : ''}
    </div>
    <p class="sec-foot">Quelle: ${i.quelle ? `<a href="${esc(i.quelle)}" target="_blank" rel="noopener">${esc(new URL(i.quelle).hostname.replace(/^www\./, ''))}</a>` : g.pls ? '<a href="https://www.pls-zh.ch" target="_blank" rel="noopener">Parkleitsystem Zürich</a>' : 'Stadt Zürich'}${i.geprueft ? `, geprüft ${esc(new Date(i.geprueft).toLocaleDateString('de-CH'))}` : ''}</p>`;
  $('garageSheet').showModal();
}
/** Sheet animiert schliessen (gleitet nach unten), danach erst wirklich close() – so feuert 'close' wie gewohnt. */
function closeSheet(d) {
  if (!d.open || d.dataset.closing) return;
  if (reduceMotion.matches) { d.close(); return; }
  d.dataset.closing = '1';
  d.classList.add('is-closing');
  const done = () => {
    if (!d.dataset.closing) return;
    delete d.dataset.closing;
    d.removeEventListener('animationend', onEnd);
    d.classList.remove('is-closing');
    d.close();
  };
  const onEnd = (e) => { if (e.target === d) done(); };
  d.addEventListener('animationend', onEnd);
  setTimeout(done, 450); // falls animationend ausbleibt
}
for (const d of document.querySelectorAll('dialog.modal')) {
  d.addEventListener('cancel', (e) => { e.preventDefault(); closeSheet(d); }); // Esc / Zurück-Geste
  d.addEventListener('click', (e) => { if (e.target === d) closeSheet(d); });  // Tippen auf den Hintergrund
}
// Zurück-Geste (iPhone: vom Rand wischen, Android: Zurück) schliesst zuerst das offene Fenster
// statt die App zu verlassen. Solange etwas offen ist, liegt genau ein eigener Eintrag im Verlauf.
const overlays = [];
let histEntry = false, skipPop = false;
function backable(close) {
  const o = { close };
  overlays.push(o);
  if (!histEntry) { history.pushState({ ppOverlay: 1 }, ''); histEntry = true; }
  return () => { // anders geschlossen (✕, Fertig, daneben tippen): Verlaufseintrag wieder wegnehmen
    const i = overlays.indexOf(o);
    if (i < 0) return;
    overlays.splice(i, 1);
    // kurz warten: wird gleich ein neues Fenster geöffnet (andere Blase), bleibt der Eintrag stehen
    setTimeout(() => { if (!overlays.length && histEntry) { histEntry = false; skipPop = true; history.back(); } }, 0);
  };
}
addEventListener('popstate', () => {
  if (skipPop) { skipPop = false; return; }
  if (!histEntry) return;
  histEntry = false;
  overlays.pop()?.close();
  if (overlays.length && !histEntry) { history.pushState({ ppOverlay: 1 }, ''); histEntry = true; }
});
for (const d of document.querySelectorAll('dialog')) {
  let release = null;
  new MutationObserver(() => {
    if (d.open && !release) release = backable(() => (d.classList.contains('modal') ? closeSheet(d) : d.close()));
  }).observe(d, { attributes: true, attributeFilter: ['open'] });
  d.addEventListener('close', () => { release?.(); release = null; });
}
$('garageDone').addEventListener('click', () => closeSheet($('garageSheet')));
$('garageBody').addEventListener('click', (e) => { const b = e.target.closest('[data-gnav]'); if (b) driveToGarage(b.dataset.gnav); });

/** Websuche nach den Tarifen eines Parkhauses, wenn wir keinen Preis kennen. */
function garagePriceSearchUrl(g) {
  return 'https://www.google.com/search?' + new URLSearchParams({ q: `Parkhaus ${g.name} ${g.adresse} Zürich Tarife` });
}

const fmtChf = (x) => Number.isInteger(x) ? String(x) : x.toFixed(2);
function durationLabel(min) {
  if (min >= 1440) return 'den ganzen Tag';
  return fmtDur(min);
}

function garageState(g) {
  const l = g.live ?? (g.pls ? state.live?.get(g.pls) : null);
  if (!l) return { state: 'unknown', text: 'Belegung unbekannt', short: 'P' };
  if (!l.open || l.free === 0) return { state: 'full', text: l.open ? 'voll' : 'geschlossen', short: 'P' };
  if (l.free < 10) return { state: 'low', text: `nur ${l.free} frei`, short: String(l.free) };
  return { state: 'ok', text: `${l.free} frei`, short: String(l.free) };
}

function renderGarages() {
  const planIds = new Set([state.result?.planB?.name, state.result?.planC?.name].filter(Boolean));
  setData('garages', {
    type: 'FeatureCollection',
    features: state.garages.map(g => {
      const s = garageState(g);
      const info = [`${s.text}`, `${g.plaetze} Plätze`, g.maxheight ? `Einfahrt max. ${g.maxheight} m` : null, g.adresse].filter(Boolean).join(' · ');
      return {
        type: 'Feature', geometry: { type: 'Point', coordinates: [g.lon, g.lat] },
        properties: {
          name: g.name, state: s.state, label: s.short, info, plan: planIds.has(g.name),
          // Wichtigkeit bei Überdeckung (kleiner = wichtiger)
          rank: { ok: 0, low: 1, full: 2, unknown: 3 }[s.state] * 10000 - Math.min(9999, g.live?.free ?? state.live?.get(g.pls)?.free ?? 0),
        },
      };
    }),
  });
}

const fmtMin = (s) => `${Math.max(1, Math.round(s / 60))} min`;
const fmtDist = (m) => m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 10) * 10} m`;

let paidOnLoop = [];
// ---------------------------------------------------------------- Termin: Wann muss ich losfahren?
// Rechnet rückwärts ab Termin: Anfahrt (OSRM, mit Verkehrszuschlag) + ungünstigster Fall der Suche
// (mit Parkhaus: Runde erfolglos -> Parkhaus = garantiert; ohne: Reserve für 2 Runden) + Fussweg + Puffer.
const APPT_BUFFER = 3 * 60;
const hhmm = (d) => d.toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit' });
function apptDate(v) {
  const [h, m] = v.split(':').map(Number);
  const d = new Date(); d.setHours(h, m, 0, 0);
  if (d < Date.now() - 5 * 60e3) d.setDate(d.getDate() + 1); // schon vorbei -> morgen
  return d;
}
function trafficFactor(d) { // OSRM rechnet ohne Verkehr: Stosszeiten an Werktagen deutlich langsamer
  const h = d.getHours() + d.getMinutes() / 60, wd = d.getDay() >= 1 && d.getDay() <= 5;
  return wd && ((h >= 7 && h < 9) || (h >= 16 && h < 19)) ? 1.4 : 1.15;
}
function apptPlan(r) {
  if (!state.appt) return null;
  const at = apptDate(state.appt);
  const start = r.loop?.start ?? nearestNode(state.graph, state.dest.lon, state.dest.lat);
  const wc = worstCase(state.graph, r.loop, r.planB, start);
  if (!wc) return { at, none: true };
  const drive = state.approachRoute?.dur != null ? state.approachRoute.dur * trafficFactor(at) : null;
  const total = (drive ?? 0) + wc.secs + APPT_BUFFER;
  return { at, wc, drive, leave: new Date(at - total * 1000) };
}
function apptBlock(r) {
  // Die Uhrzeit wird im Optionen-Panel gesetzt ("Ankunft am Ziel bis"); hier nur das Ergebnis, schlank.
  const p = apptPlan(r);
  if (!p) return '';
  const x = `<button class="icon-btn sm" data-act="appt-clear" aria-label="Ankunftszeit entfernen">${icon('x', 15)}</button>`;
  if (p.none) return `<div class="appt"><p class="appt-note">Ankunft bis ${state.appt}: ohne Suchrunde und Parkhaus nicht berechenbar.</p>${x}</div>`;
  const late = p.leave < Date.now();
  const what = p.drive != null ? 'Losfahren' : 'Beim Start der Suchrunde';
  const parts = [p.drive != null ? `Fahrt ${fmtMin(p.drive)}` : null, `Suche + Weg bis ${fmtMin(p.wc.secs)}`, `${APPT_BUFFER / 60} min Puffer`].filter(Boolean);
  const note = p.wc.guaranteed
    ? `${icon('shield', 14)}Garantiert: findest du auf der Runde nichts, reicht es noch ins Parkhaus.`
    : `${icon('info', 14)}Ohne Parkhaus keine Garantie – Zeit reicht für zwei Runden (Chance pro Runde ≈ ${Math.round((r.loop?.pFound ?? 0) * 100)} %).`;
  return `<details class="appt${late ? ' late' : ''}"><summary>${icon('clock', 17)}
      <span class="appt-main"><b>${late ? `Zu knapp – ${what.toLowerCase()} sofort` : `${what} um ${hhmm(p.leave)}`}</b><span>Ankunft bis ${state.appt}</span></span>${x}</summary>
    <div class="appt-out"><span>${parts.join(' · ')}${p.drive == null ? ' · Standort fehlt für die Anfahrt' : ''}</span>
      <small>${note}</small></div></details>`;
}

/** Warum gibt es keine Suchrunde? Konkret sagen, wie lange man in der Nähe auf der Strasse parkieren darf. */
function noLoopText(opts, dest) {
  const near = spotsWithin(state.spots, dest.lon, dest.lat, opts.maxWalk).filter(s => opts.cats.includes(s.cat));
  if (!near.length) return `Keine Strassenparkplätze der gewählten Arten innerhalb von ${opts.maxWalk} m Fussweg.`;
  const maxDur = Math.max(...near.map(s => s.dauer || 1440));
  if (maxDur < opts.duration) return `In ${opts.maxWalk} m Umkreis darf man auf der Strasse höchstens ${fmtDur(maxDur)} parkieren – für ${opts.duration >= 1440 ? 'einen ganzen Tag' : fmtDur(opts.duration)} bleibt nur das Parkhaus.`;
  return `Keine passenden Strassenparkplätze innerhalb von ${opts.maxWalk} m Fussweg.`;
}

/** Chance in Worten – im Auto sagt "86 %" wenig. */
function chanceWord(p) {
  if (p >= 0.9) return { text: 'fast sicher', cls: 'good' };
  if (p >= 0.75) return { text: 'gute Chance', cls: 'good' };
  if (p >= 0.55) return { text: 'eher knapp', cls: 'mid' };
  if (p >= 0.35) return { text: 'knapp', cls: 'bad' };
  return { text: 'Plan B einplanen', cls: 'bad' };
}

// ---------------------------------------------------------------- Kennzahlen antippen -> direkt anpassen
// Chance: "Sicher einen Platz" + Fussweg · Zeit: Parkhaus als Ausweg + Fussweg · Fussweg: Schieber.
function statBtn(key, inner, label) {
  const on = state.tune === key;
  return `<button type="button" class="stat${on ? ' on' : ''}" data-tune="${key}" aria-expanded="${on}"${label ? ` aria-label="${label} – antippen zum Anpassen"` : ''}>${inner}${icon('sliders', 13, 'stat-ic')}</button>`;
}
function tunePanel(opts) {
  if (!state.tune) return '';
  const w = +$('maxWalk').value;
  const walk = `<label class="tune-row column"><span class="row-line"><span>Max. Fussweg</span><output>${walkTxt(opts.maxWalk)}</output></span>
    <input type="range" data-tune-walk min="100" max="900" step="50" value="${w}" aria-label="Maximaler Fussweg"></label>`;
  const sw = (id, label, sub) => `<label class="tune-row"><span>${label}<small>${sub}</small></span>
    <input type="checkbox" class="switch" role="switch" data-tune-sw="${id}" ${$(id).checked ? 'checked' : ''}></label>`;
  const body = {
    chance: `<p class="tune-hint">Mehr Chance = längere Runde oder etwas weiter laufen.</p>${sw('sureMode', 'Sicher einen Platz', 'Kein Parkhaus, notfalls länger suchen und bis 700 m laufen')}${walk}`,
    time: `<p class="tune-hint">Schneller am Ziel: Parkhaus als Ausweg erlauben oder etwas weiter laufen.</p>${sw('allowGarage', 'Parkhaus als Plan B / C', 'Nach erfolgloser Runde direkt ins Parkhaus')}${walk}`,
    walk: `<p class="tune-hint">Weniger laufen = kürzere Runde, aber kleinere Chance.</p>${walk}`,
  }[state.tune];
  return `<div class="tune">${body}</div>`;
}
$('results').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tune]');
  if (!b) return;
  state.tune = state.tune === b.dataset.tune ? null : b.dataset.tune;
  renderResult();
});
$('results').addEventListener('input', (e) => {
  if (!e.target.matches('[data-tune-walk]')) return;
  const out = e.target.closest('label').querySelector('output');
  if (out) out.textContent = walkTxt(+e.target.value);
});
$('results').addEventListener('change', (e) => {
  const t = e.target;
  if (t.matches('[data-tune-walk]')) { $('maxWalk').value = t.value; $('maxWalk').dispatchEvent(new Event('input')); $('maxWalk').dispatchEvent(new Event('change')); }
  else if (t.matches('[data-tune-sw]')) { const el = $(t.dataset.tuneSw); el.checked = t.checked; el.dispatchEvent(new Event('change')); }
});

function renderResult() {
  const r = state.result;
  const { loop, opts } = r;
  const dest = state.dest;

  setData('walk', circlePolygon(dest.lon, dest.lat, opts.maxWalk));
  if (loop && loop.route.length) {
    setData('route', { type: 'Feature', geometry: { type: 'LineString', coordinates: routeCoords(loop.route) }, properties: {} });
    const seen = new Set();
    const feats = [];
    paidOnLoop = [];
    for (const eid of loop.route) {
      const seg = state.graph.segs[state.graph.edges[eid].seg];
      if (!seg.val || seen.has(seg.id)) continue;
      seen.add(seg.id);
      paidOnLoop.push(...seg.val.spots.filter(s => s.cat === 2));
      for (const s of seg.val.spots) feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [s.lon, s.lat] }, properties: { cat: s.cat, dauer: s.dauer } });
    }
    setData('routeSpots', { type: 'FeatureCollection', features: feats });
    const st = state.graph.nodes[loop.start];
    startMarker.setLngLat([st.lon, st.lat]).addTo(map);
  } else {
    setData('route', empty);
    setData('routeSpots', empty);
    startMarker.remove();
  }
  renderGarages();

  let pressureTxt = opts.pressureAuto ? `${opts.pressure} (automatisch für ${hhmm(opts.when)})` : opts.pressure;
  // Quartier am Ziel: Parkdruck aus Einwohnern/Beschäftigten pro Parkplatz
  const nearQ = spotsWithin(state.spots, dest.lon, dest.lat, 200).find(s => s.q >= 0)?.q;
  if (nearQ != null && opts.qFactors) {
    pressureTxt += `; Quartier ${quartiere[nearQ].n}: Parkdruck ${pressureLabel(opts.qFactors[nearQ])} (${quartiere[nearQ].pop.toLocaleString('de-CH')} Einwohner, ${quartiere[nearQ].jobs.toLocaleString('de-CH')} Beschäftigte, ${quartiere[nearQ].spots.toLocaleString('de-CH')} Parkplätze)`;
  }
  // Was die eigenen Fahrten an der Schätzung ändern
  const li = nearQ != null ? opts.learnInfo?.get(nearQ) : null;
  const learnTxt = li ? `Aus ${li.n} eigenen Fahrt${li.n === 1 ? '' : 'en'} in ${esc(quartiere[nearQ].n)}${li.sameBand ? ` (${BAND_TEXT[band(opts.when)]})` : ''} gelernt: ${Math.abs(li.m - 1) < 0.05 ? 'wie geschätzt' : li.m > 1 ? `leichter als geschätzt (+${Math.round((li.m - 1) * 100)} %)` : `schwieriger als geschätzt (−${Math.round((1 - li.m) * 100)} %)`}` : '';
  const eventTxt = opts.events.length ? `${opts.events.map(e => esc(e.name)).join(', ')} – rundherum ist es voller als sonst` : '';
  applySpotStyle();
  const fav = isFav(dest);
  let html = `<h2 class="dest-title">${icon('pin', 20)}<span>${esc(dest.label || 'Ziel')}</span>
    <button class="icon-btn fav-btn${fav ? ' on' : ''}" data-act="fav" aria-pressed="${fav}" aria-label="${fav ? 'Nicht mehr merken' : 'Ziel merken'}">${icon('star', 18)}</button>
    <button class="icon-btn" data-act="clear" aria-label="Ziel entfernen, zurück zur Karte">${icon('x', 18)}</button></h2>`;
  html += apptBlock(r); // nur wenn "Ankunft am Ziel bis" gesetzt ist
  if (eventTxt) html += `<div class="callout event">${icon('flag', 16)}<span><b>Grossanlass:</b> ${eventTxt}</span></div>`;

  // Plan A
  if (!opts.cats.length) {
    html += `<div class="plan"><p class="meta">Keine Strassenparkplätze gewählt – nur Parkhäuser.</p></div>`;
  } else if (!loop || !loop.route.length) {
    html += `<div class="plan note"><header><h3>Keine Suchrunde auf der Strasse</h3></header>
      <p class="meta">${r.candidates ? 'Ein Parkhaus ist hier klar schneller als die Suche auf der Strasse.' : noLoopText(opts, dest)}</p></div>`;
  } else {
    const chance = Math.round(loop.pFound * 100);
    const cw = chanceWord(loop.pFound);
    // Erwartete freie Plätze unterwegs (Summe der Einzelwahrscheinlichkeiten) – greifbarer als nur Prozent
    const ef = loop.expFree ?? 0;
    const freeTxt = ef < 0.75 ? '< 1' : `≈ ${Math.round(ef)}`;
    // Plätze pro Art auf der Runde (in der Farbe der Karte) – Gebühr mit Preis für die gewählte Dauer
    const SHORT = { 0: 'Blaue Zone', 1: 'Weiss gratis', 2: 'Gebühr', 3: 'Behinderte', 4: 'E-Laden' };
    const paidPrices = new Set(paidOnLoop.map(sp => streetPrice(opts.duration, sp.high)));
    const paidTxt = paidPrices.size ? ` · CHF ${[...paidPrices].sort((a, b) => a - b).map(fmtChf).join('–')}` : '';
    const mix = CATEGORIES.filter(c => loop.byCat?.[c.id]).map(c =>
      `<span class="mix" style="--c:${c.color}"><b>${loop.byCat[c.id]}</b>${SHORT[c.id]}${c.id === 2 ? `<small>${paidTxt.slice(3)}</small>` : ''}</span>`).join('');
    const e = loop.entry;
    const startTxt = e ? (e.reason === 'spots' ? `Start${e.name ? ` ${esc(e.name)}` : ''} – erste passende Plätze auf deiner Anfahrt` : 'Start, sobald du in Gehdistanz bist')
      : opts.startMode === 'auto' ? 'Start beim Ziel (Standort unbekannt)' : 'Start beim Ziel';
    const gTip = loop.garageFaster && r.planB && loop.garageSecs < loop.expectedTotal;
    html += `<div class="plan primary">
      <header><span class="badge">Plan A</span><h3>Suchrunde${opts.sure ? ` <span class="sure-tag">${icon('shield', 13)}sicher</span>` : ''}</h3><span class="plan-sub">${fmtDist(loop.dist)} · ${fmtMin(loop.driveTime)}</span></header>
      <div class="stats" role="group" aria-label="Kennzahlen – antippen zum Anpassen">
        ${statBtn('chance', `<b>${freeTxt} frei</b><span class="cw ${cw.cls}">${cw.text}</span>`, `${freeTxt} freie Plätze erwartet, ${cw.text}, ${chance} Prozent Chance`)}
        ${statBtn('time', opts.sure ? `<b>≤ ${fmtMin(loop.driveTime)}</b><span>Runde</span>` : `<b>${fmtMin(loop.expectedTotal)}</b><span>bis Ziel</span>`)}
        ${statBtn('walk', `<b>${walkMin(loop.maxWalk)} min</b><span>max. ${fmtDist(loop.maxWalk)}</span>`, `Fussweg höchstens ${walkMin(loop.maxWalk)} Minuten, ${fmtDist(loop.maxWalk)}`)}
      </div>
      ${tunePanel(opts)}
      <div class="mixes" aria-label="Parkplätze auf der Runde">${mix}</div>
      <p class="legend"><span class="lg-grad" aria-hidden="true"></span><span>Runde von <b>Start</b> (grün) bis <b>Ende</b> (violett), Pfeile = Fahrtrichtung, Punkte = passende Plätze</span></p>
      <p class="meta start-line">${icon('flag', 15)}<span>${startTxt}</span>${!e && opts.startMode === 'auto' && !state.origin
        ? `<button type="button" class="btn small" data-act="locate">${icon('navigate', 14)} Standort nutzen</button>` : ''}</p>
      ${gTip ? `<div class="callout">${icon('clock', 16)}<span>Parkhaus <b>${esc(r.planB.name)}</b> ist wohl schneller: ≈ ${fmtMin(loop.garageSecs)} statt ${fmtMin(loop.expectedTotal)} bis am Ziel.</span>
        <button class="btn callout-btn" data-act="gnav" data-name="${esc(r.planB.name)}">${icon('navigate', 15)} Stattdessen ins Parkhaus</button></div>` : ''}
      <div class="actions">
        <button class="btn primary grow" data-act="nav">${icon('navigate', 18)} Navigation starten</button>
        ${$('testMode').checked ? `<button class="btn" data-act="sim" aria-label="Testfahrt">${icon('play', 16)}</button>` : ''}
      </div>
      <details class="more"><summary>Details${icon('chevron', 14)}</summary>
        <ul>
          <li>Chance ${chance} % (${cw.text}), erwartet ≈ ${ef.toFixed(1)} freie Plätze unterwegs</li>
          <li>Runde ${fmtDist(loop.dist)}, ≈ ${fmtMin(loop.driveTime)} Fahrt, ${loop.spotsPassed} passende Plätze${loop.reused ? `, ${loop.reused}× doppelt (unvermeidbar)` : ', keine doppelten Wege'}</li>
          <li>Parkdruck: ${esc(pressureTxt)}</li>
          ${learnTxt ? `<li>${learnTxt}</li>` : ''}
          ${state.graph.timedNames?.length ? `<li>Zeitliche Fahrverbote um ${hhmm(state.graph.when)} beachtet: ${state.graph.timedNames.slice(0, 4).map(esc).join(', ')}${state.graph.timedNames.length > 4 ? ' …' : ''}</li>` : ''}
          <li>Chance ist geschätzt – Live-Belegung gibt es für Strassenparkplätze (noch) nicht.</li>
          <li>Parkplätze: Stand ${parkingStand ? new Date(parkingStand).toLocaleDateString('de-CH') : 'unbekannt'} (Stadt Zürich)</li>
        </ul>
      </details>
    </div>`;
  }

  // Plan B / C – kompakt: Belegung, Fussweg, Preis. Alles andere unter ⓘ.
  // Was kostet die Strasse auf der Suchrunde? (zum Vergleich in der Parkhaus-Karte)
  const streetCosts = loop?.route.length ? [
    ...(loop.byCat?.[0] || loop.byCat?.[1] || loop.byCat?.[4] ? [0] : []),
    ...paidOnLoop.map(sp => streetPrice(opts.duration, sp.high)),
  ] : [];
  const streetTxt = streetCosts.length ? (() => {
    const lo = Math.min(...streetCosts), hi = Math.max(...streetCosts);
    const f = (x) => (x === 0 ? 'gratis' : `CHF ${fmtChf(x)}`);
    return lo === hi ? f(lo) : `${f(lo)} bis ${f(hi)}`;
  })() : '';
  const garageCard = (g, badge, primary) => {
    const s = garageState(g);
    const cls = { ok: 'free-ok', low: 'free-low', full: 'free-full' }[s.state] || '';
    const limited = g.info?.oeffnung && !/durchgehend|24 ?h|24 Stunden/i.test(g.info.oeffnung);
    const priceTxt = g.price != null ? (g.price === 0 ? 'gratis' : `CHF ${fmtChf(g.price)}`) : 'Preis ?';
    // Ausweg-Parkhaus (Plan B/C): eine kompakte Zeile, damit es ohne Scrollen sichtbar ist. Details unter ⓘ.
    if (!primary) {
      const warn = g.info?.kunden ? 'nur Kunden' : limited ? 'Öffnungszeiten beachten' : '';
      return `<div class="plan compact">
        <button class="g-row" data-act="ginfo" data-name="${esc(g.name)}" aria-label="${badge}: ${esc(g.name)}, alle Infos">
          <span class="g-top"><span class="g-name"><span class="pbadge" aria-hidden="true">P</span><span class="g-nm">${esc(g.name)}</span></span><b class="g-price${g.price == null ? ' unknown' : ''}">${g.price == null ? 'Preis ?' : priceTxt}</b></span>
          <span class="g-line"><span class="g-tag">${badge}</span>${s.state !== 'unknown' ? `<span class="${cls}">${esc(s.text)}</span> · ` : ''}${walkMin(g.walk)} min zu Fuss${upTxt(g)}${warn ? ` · <span class="free-low">${warn}</span>` : ''}</span>
        </button>
        <button class="btn icon-only" data-act="gnav" data-name="${esc(g.name)}" aria-label="Zum Parkhaus ${esc(g.name)} fahren">${icon('navigate', 18)}</button>
      </div>`;
    }
    return `<div class="plan${primary ? ' primary' : ''}">
      <header><span class="badge">${badge}</span><h3><span class="pbadge" aria-hidden="true">P</span><span>${esc(g.name)}</span></h3>
        <button class="icon-btn" data-act="ginfo" data-name="${esc(g.name)}" aria-label="Alle Infos zu ${esc(g.name)}">${icon('info', 20)}</button></header>
      <div class="g-facts">
        <span class="${cls}">${esc(s.text)}</span>
        <span>${icon('walk', 15)}${walkMin(g.walk)} min · ${fmtDist(garageWalkInfo(g)?.dist ?? g.walk)}${upTxt(g)}</span>
        <span>${g.price != null ? `<b class="price">${priceTxt}</b>` : priceTxt}${streetTxt ? `<small class="cmp"> · Strasse: ${streetTxt}</small>` : ''}</span>
        ${g.elektro && opts.evMode ? `<span>${icon('bolt', 15)}${g.elektro}</span>` : ''}
      </div>
      ${g.info?.kunden ? `<p class="meta free-low">Nur für Kunden</p>` : ''}
      ${limited ? `<p class="meta free-low">${icon('clock', 14)} ${esc(g.info.oeffnung)}</p>` : ''}
      <div class="actions">
        <button class="btn grow${primary ? ' primary' : ''}" data-act="gnav" data-name="${esc(g.name)}">${icon('navigate', 16)} Hinfahren</button>
      </div>
    </div>`;
  };
  const hasA = loop && loop.route.length;
  if (opts.allowGarage) {
    if (r.planB) html += garageCard(r.planB, hasA ? 'Plan B' : 'Plan A', !hasA);
    if (r.planC) html += garageCard(r.planC, hasA ? 'Plan C' : 'Plan B', false);
    if (!r.planB) html += `<div class="plan"><p class="meta">Kein freies Parkhaus in Gehdistanz gefunden.</p></div>`;
  }

  // E-Auto: nächste Ladestationen beim Ziel
  if (opts.evMode && state.charging?.length) {
    const near = state.charging
      .map(st => ({ st, d: haversine(st.lon, st.lat, dest.lon, dest.lat) * 1.25, c: chargingCounts(st) }))
      .filter(x => x.d <= Math.max(opts.maxWalk * 2, 800))
      .sort((a, b) => (b.c.free > 0) - (a.c.free > 0) || a.d - b.d)
      .slice(0, 3);
    html += `<div class="plan"><header><span class="badge">E</span><h3><span>Laden in der Nähe</span></h3></header>
      ${near.length ? near.map(({ st, d, c }) => `<p class="meta"><b class="${c.known ? (c.free ? 'free-ok' : 'free-full') : ''}">${c.known ? `${c.free}/${c.total} frei` : `${c.total} Ladepunkte`}</b> · ${esc(chargingName(st))} · bis ${c.kw} kW · ${fmtDist(d)} zu Fuss
        <a href="https://www.google.com/maps/dir/?api=1&destination=${st.lat},${st.lon}&travelmode=driving" target="_blank" rel="noopener">Navigation</a></p>`).join('')
        : '<p class="meta">Keine öffentliche Ladestation in Gehdistanz.</p>'}
      <p class="note">Quelle: Bundesamt für Energie (BFE), Status live.</p></div>`;
  }

  $('results').innerHTML = html;
}

function fitToResult() {
  const r = state.result;
  if (!r) return;
  const b = new maplibregl.LngLatBounds();
  b.extend([state.dest.lon, state.dest.lat]);
  if (r.loop?.route.length) for (const c of routeCoords(r.loop.route)) b.extend(c);
  // Parkhaus nur einbeziehen, wenn es keine Runde gibt – sonst wird die Runde (das Wichtigste) zu klein
  if (r.planB && !r.loop?.route.length && haversine(r.planB.lon, r.planB.lat, state.dest.lon, state.dest.lat) < 1500) b.extend([r.planB.lon, r.planB.lat]);
  const wide = window.innerWidth >= 820;
  // Freier Kartenbereich: unter Suchleiste + Zonen-Chips, über dem Panel (Zielhöhe, das Panel kann noch animieren)
  const chips = document.querySelector('.quick')?.getBoundingClientRect().bottom || 120;
  map.fitBounds(b, {
    padding: wide ? { top: 60, bottom: 60, left: 430, right: 60 }
      : { top: chips + 12, bottom: Math.min(detents()[sheet.idx], window.innerHeight * 0.6) + 12, left: 20, right: 56 }, // rechts: Kartenknöpfe
    maxZoom: 17, duration: reduceMotion.matches ? 0 : 800, pitch: 0, bearing: 0, // nach der Navigation wieder flach und genordet
  });
}

// ---------------------------------------------------------------- Navigation
let nav = null;
// Zurück-Geste während der Navigation: nicht die App verlassen, sondern "Navigation beenden?" fragen
let navGuard = null;
function guardNav() {
  navGuard = backable(() => { navGuard = null; if (nav) { nav.confirmStop(); guardNav(); } });
}
async function startNav(simulate) {
  if (!state.result?.loop?.route.length) return;
  // iOS erlaubt Sprachausgabe nur, wenn sie direkt durch einen Tipp gestartet wird -> hier freischalten
  try { speechSynthesis.speak(new SpeechSynthesisUtterance(' ')); } catch { /* keine Sprachausgabe */ }
  // Testfahrt: Anfahrt aus ca. 1 km Entfernung (vom HB, oder vom Stauffacher wenn das Ziel beim HB ist)
  const simOrigin = haversine(state.dest.lon, state.dest.lat, 8.5402, 47.3779) > 700 ? { lon: 8.5402, lat: 47.3779 } : { lon: 8.5290, lat: 47.3730 };
  // Die Runde soll dort beginnen, wo man ankommt: Anfahrt bestimmen, falls noch nicht bekannt
  const keep = { approach: state.approach, approachRoute: state.approachRoute };
  // Anfahrt ab dem aktuellen Standort (neu berechnet – man ist evtl. seit dem Planen unterwegs)
  if (simulate) { await loadApproach(simOrigin); replan(); }
  else if ($('startMode').value === 'auto') {
    const pos = await getPosition();
    if (pos) { state.origin = pos; await loadApproach(pos); replan(); }
  }
  status(null);
  const r = state.result;
  if (!r?.loop?.route.length) return;
  nav?.stop();
  navGuard?.(); guardNav();
  nav = startNavigation({
    map, setData, dest: state.dest, loop: r.loop, graph: state.graph, planB: r.planB, simulate, approach: state.approachRoute,
    simSpeed: +new URLSearchParams(location.search).get('simspeed') || 1, // nur zum Testen: ?simspeed=8
    simOrigin,
    status: (msg, ms) => status(msg, { ms: ms || 0 }),
    replanLoop,
    spotAt,
    duration: readOpts().duration,
    onTrip: ({ found, searchSecs }) => {
      const q = spotsWithin(state.spots, state.dest.lon, state.dest.lat, 200).find(s => s.q >= 0)?.q;
      recordTrip({ q: q ?? -1, time: Date.now(), predicted: r.loop.pFound, found, searchSecs });
    },
    onExit: ({ parked } = {}) => {
      navGuard?.(); navGuard = null;
      nav = null;
      if (simulate) { Object.assign(state, keep); if (!parked) replan(); } // Testfahrt-Anfahrt nicht behalten
      if (parked) { clearDestination(); setSheet(1); } else if (state.result) { renderResult(); fitToResult(); } },
  });
}

/**
 * Parkhaus direkt als Ziel: Navigation in der App bis zur Einfahrt (statt Suchrunde, ohne Google Maps).
 * Im Testmodus als simulierte Fahrt.
 */
function driveToGarage(name) {
  const g = state.garages.find(x => x.name === name);
  if (!g) return;
  try { speechSynthesis.speak(new SpeechSynthesisUtterance(' ')); } catch { /* keine Sprachausgabe */ }
  closePopup();
  if ($('garageSheet').open) closeSheet($('garageSheet'));
  const simulate = $('testMode').checked;
  const dest = state.dest || { lon: g.lon, lat: g.lat, label: g.name };
  const simOrigin = haversine(g.lon, g.lat, 8.5402, 47.3779) > 700 ? { lon: 8.5402, lat: 47.3779 } : { lon: 8.5290, lat: 47.3730 };
  const walk = garageWalk(g) ?? haversine(g.lon, g.lat, dest.lon, dest.lat) * 1.25;
  nav?.stop();
  navGuard?.(); guardNav();
  nav = startNavigation({
    map, setData, dest, loop: null, graph: state.graph, planB: { ...g, walk }, garageOnly: true, simulate, simOrigin,
    simSpeed: +new URLSearchParams(location.search).get('simspeed') || 1,
    status: (msg, ms) => status(msg, { ms: ms || 0 }),
    replanLoop, spotAt, duration: readOpts().duration,
    onExit: ({ parked } = {}) => {
      navGuard?.(); navGuard = null;
      nav = null;
      if (parked) { clearDestination(); setSheet(1); } else if (state.result) { renderResult(); fitToResult(); } // Karte zurück auf die Suchrunde
    },
  });
}

/** Neue Runde ab einer Position (Umweg gefahren oder erweiterte Runde nach erfolgloser Suche). */
async function replanLoop(pos, { extraWalk = 0, exclude } = {}) {
  const opts = { ...readOpts(), exclude };
  opts.maxWalk += extraWalk;
  const radius = opts.maxWalk + GRAPH_MARGIN;
  if (state.graph.radius < radius) {
    const graph = await loadStreetGraph(state.dest.lon, state.dest.lat, radius, new Date());
    graph.radius = radius;
    snapSpots(graph, spotsWithin(state.spots, state.dest.lon, state.dest.lat, radius + 50));
    state.graph = graph;
    exclude = null; // Abschnitt-IDs des alten Graphen gelten nicht mehr
    opts.exclude = null;
  } else syncGraphTime(new Date()); // unterwegs: Fahrverbote ab jetzt (Abschnitt-IDs bleiben gleich)
  const n = evaluateSegments(state.graph, state.dest, opts);
  if (!n) return null;
  const start = nearestNode(state.graph, pos.lon, pos.lat);
  const planB = state.result?.planB;
  const loop = planSearchLoop(state.graph, start, opts, planB);
  return { loop, graph: state.graph };
}

/** Nächster Strassenparkplatz (≤ 25 m) – für den Hinweis nach dem Parkieren. */
function spotAt(pos) {
  let best = null, bd = 25;
  for (const s of spotsWithin(state.spots, pos.lon, pos.lat, 25)) {
    const d = haversine(pos.lon, pos.lat, s.lon, s.lat);
    if (d < bd) { bd = d; best = s; }
  }
  return best;
}

// "Ankunft am Ziel bis" (Optionen-Panel): Abfahrtszeit neu rechnen
$('apptTime').addEventListener('change', () => {
  state.appt = $('apptTime').value || null;
  if (state.result) renderResult();
});
$('results').addEventListener('click', (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'clear') clearDestination();
  if (act === 'fav' && state.dest) { const on = toggleFav(state.dest); status(on ? 'Ziel gemerkt – erscheint beim Antippen der Suche' : 'Nicht mehr gemerkt', { ms: 2500 }); renderResult(); }
  if (act === 'appt-clear') { e.preventDefault(); state.appt = null; $('apptTime').value = ''; renderResult(); }
  if (act === 'ginfo') openGarageSheet(e.target.closest('[data-name]').dataset.name);
  if (act === 'gnav') driveToGarage(e.target.closest('[data-name]').dataset.name);
  if (act === 'car-ics') downloadReminder();
  if (act === 'car-done') { clearParked(); setData('walkRoute', empty); renderHome(); setSheet(0); }
  if (act === 'car-walk') walkToCar();
  if (act === 'ev-show') { const b = e.target.closest('[data-lon]'); map.flyTo({ center: [+b.dataset.lon, +b.dataset.lat], zoom: 14.5, duration: reduceMotion.matches ? 0 : 800 }); }
  if (act === 'locate') locateAndReplan();
  if (act === 'car-show') { const r = getParked(); if (r) map.flyTo({ center: [r.lon, r.lat], zoom: 17, duration: reduceMotion.matches ? 0 : 800 }); }
  if (act === 'nav') startNav(false);
  if (act === 'sim') startNav(true);
});

/** Fussweg vom Standort zum parkierten Auto – in der App, ohne Google Maps. */
async function walkToCar() {
  const car = getParked();
  if (!car) return;
  status('Suche Fussweg zum Auto …');
  const pos = await getPosition();
  if (!pos) { status('Standort nicht verfügbar – das Auto ist auf der Karte markiert', { ms: 3500 }); map.flyTo({ center: [car.lon, car.lat], zoom: 17 }); return; }
  try {
    const w = await footRoute(pos, car);
    setData('walkRoute', { type: 'Feature', geometry: { type: 'LineString', coordinates: w.coords }, properties: {} });
    const lons = w.coords.map(c => c[0]), lats = w.coords.map(c => c[1]);
    map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: { top: 140, bottom: 280, left: 40, right: 40 }, maxZoom: 17, duration: reduceMotion.matches ? 0 : 800 });
    status(`Zum Auto: ${walkMin(w.dist)} min · ${fmtDist(w.dist)} zu Fuss`, { ms: 6000 });
  } catch { status('Fussweg nicht verfügbar', { error: true, ms: 3000 }); }
}

// ---------------------------------------------------------------- UI-Ereignisse
// Fussweg in Metern und Minuten (~80 m pro Minute), damit man sich's vorstellen kann
function walkMin(m) { return Math.max(1, Math.round(m / 80)); }
function walkTxt(m) { return `${m} m · ${walkMin(m)} min`; }
$('maxWalk').addEventListener('input', updateSummary);
for (const el of document.querySelectorAll('#settingsSheet input, #settingsSheet select, #catChips input, #sureMode')) {
  el.addEventListener('change', () => {
    saveSettings();
    updateSummary();
    if (el.id === 'evMode') applyEvMode();
    if (el.id === 'buzzMode' || el.id === 'hiContrast') { applyDriveSettings(); return; }
    if (!state.dest) return;
    if (el.id === 'startMode' || el.id === 'maxWalk' || el.id === 'sureMode') plan(); else replan();
  });
}

// Schnellfilter: Dauer-Chip öffnet ein Mini-Panel mit zwei Schiebern (Parkdauer, Fussweg).
// Die Schieber steuern die "echten" Felder im Einstellungsfenster, damit Speichern/Neuplanen gleich bleibt.
// Bis 2 h in Viertelstunden (1 h 15 ist etwas anderes als 2 h: Preis und erlaubte Plätze), danach gröber.
const DUR_STOPS = [15, 30, 45, 60, 75, 90, 105, 120, 150, 180, 210, 240, 300, 360, 480, 1440];
// Kurz für den Knopf oben (muss mit den drei Zonen auf ein Handy passen): 75 → "1¼ h", 90 → "1½ h"
const FRAC = { 15: '¼', 30: '½', 45: '¾' };
const durShort = (d) => d >= 1440 ? 'Tag' : d < 60 ? `${d} min` : `${Math.floor(d / 60)}${FRAC[d % 60] || ''} h`;
const durLong = (d) => d >= 1440 ? "ganzer Tag" : fmtDur(d);
const durIdx = (d) => { const i = DUR_STOPS.findIndex(x => x >= d); return i < 0 ? DUR_STOPS.length - 1 : i; };
function updateSummary() {
  const d = +$('duration').value, w = $('maxWalk').value;
  $('durChipText').textContent = durShort(d);
  $('durChip').setAttribute('aria-label', `Parkdauer ${durLong(d)}, Fussweg bis ${w} Meter – ändern`);
  $('qpDur').value = durIdx(d); $('qpDurOut').textContent = durLong(d);
  // Im Sicher-Modus gilt mindestens 700 m – das zeigen, statt den Schieber zu verstecken
  $('qpWalk').value = w; $('qpWalkOut').textContent = walkTxt($('sureMode').checked ? Math.max(+w, 700) : +w);
  $('maxWalkOut').textContent = walkTxt(+w);
  $('durChip').classList.toggle('is-sure', $('sureMode').checked);
}
$('durChip').insertAdjacentHTML('afterbegin', icon('clock', 17, 'ic-clock') + icon('shield', 17, 'ic-sure'));
// Pfeil nach unten: zeigt, dass sich hier etwas aufklappen lässt (Testpersonen haben die Uhr nicht als Knopf erkannt)
$('durChip').insertAdjacentHTML('beforeend', icon('chevron', 14, 'ic-caret'));
// Einmaliger Hinweis unter der Leiste, bis die Uhr zum ersten Mal angetippt wurde
const COACH_KEY = 'parkpro.durHint';
try { $('durCoach').hidden = !!localStorage.getItem(COACH_KEY); } catch { /* egal */ }
document.body.classList.toggle('has-coach', !$('durCoach').hidden);
$('durChip').addEventListener('click', () => {
  $('durCoach').hidden = true; document.body.classList.remove('has-coach');
  try { localStorage.setItem(COACH_KEY, '1'); } catch { /* egal */ }
});
$('openSettings').insertAdjacentHTML('afterbegin', icon('sliders', 17));
$('openSettings').insertAdjacentHTML('beforeend', icon('chevron', 15));
const pop = $('quickPop');
let popRelease = null;
function setPop(open) {
  if (open === !pop.hidden) return;
  pop.hidden = !open;
  if (open) popRelease = backable(() => setPop(false));
  else { popRelease?.(); popRelease = null; }
  $('durChip').setAttribute('aria-expanded', String(open));
  $('durChip').classList.toggle('is-open', open);
}
$('durChip').addEventListener('click', () => setPop(pop.hidden));
document.addEventListener('pointerdown', (e) => { if (!pop.hidden && !pop.contains(e.target) && !$('durChip').contains(e.target)) setPop(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) { setPop(false); $('durChip').focus(); } });
$('qpDur').addEventListener('input', () => {
  const d = DUR_STOPS[+$('qpDur').value];
  $('qpDurOut').textContent = durLong(d); $('durChipText').textContent = durShort(d);
});
$('qpDur').addEventListener('change', () => { $('duration').value = DUR_STOPS[+$('qpDur').value]; $('duration').dispatchEvent(new Event('change')); });
$('qpWalk').addEventListener('input', () => { $('maxWalk').value = $('qpWalk').value; $('maxWalk').dispatchEvent(new Event('input')); });
$('qpWalk').addEventListener('change', () => $('maxWalk').dispatchEvent(new Event('change')));

// Einstellungsfenster (iOS-Sheet): "Alle Einstellungen" öffnet es, "Fertig", Tippen daneben oder Esc schliesst es.
const dlg = $('settingsSheet');
$('openSettings').addEventListener('click', () => { setPop(false); renderLearnInfo(); dlg.showModal(); });
function renderLearnInfo() {
  const n = tripCount(), b = userBlocks().length;
  $('learnInfo').textContent = n ? `${n} Fahrt${n === 1 ? '' : 'en'} gespeichert – die Chance ist an deine Erfahrung angepasst. Bleibt auf dem Gerät.` : 'Nach jedem „Parkiert“ passt ParkPro die Chance an deine Erfahrung an. Bleibt auf dem Gerät.';
  $('blockInfo').textContent = b ? `${b} Strasse${b === 1 ? '' : 'n'} von dir gesperrt.` : 'Tippe auf die Suchrunde, um eine gesperrte Strasse zu melden.';
  $('resetLearn').disabled = !n; $('resetBlocks').disabled = !b;
}
$('resetLearn').addEventListener('click', () => { resetLearning(); renderLearnInfo(); if (state.graph) replan(); });
$('resetBlocks').addEventListener('click', () => {
  clearUserBlocks(); renderLearnInfo(); closePopup();
  if (state.graph && state.dest) {
    state.graph = graphAt(state.graph, readOpts().when, true);
    snapSpots(state.graph, spotsWithin(state.spots, state.dest.lon, state.dest.lat, state.graph.radius + 50));
    replan();
  }
});
$('settingsDone').addEventListener('click', () => closeSheet(dlg));
// ---------------------------------------------------------------- Bottom Sheet (Handy)
// Drei Rasthöhen wie ein iOS-Sheet: klein / mittel / gross. Ziehen am Griff oder Tippen zum Wechseln.
const sheet = { idx: 1, startY: 0, startH: 0, moved: false, fit: 0 };
const safeProbe = Object.assign(document.createElement('div'), { style: 'position:fixed;top:0;height:0;padding-top:env(safe-area-inset-top);visibility:hidden;pointer-events:none' });
document.body.append(safeProbe);
const detents = () => {
  const vh = window.innerHeight;
  const top = (parseFloat(getComputedStyle(safeProbe).paddingTop) || 0) + 76; // Platz für die Suchleiste
  // Mittlere Höhe: halber Bildschirm – oder weniger, wenn der Inhalt kleiner ist (z. B. nur "Mein Auto")
  const mid = sheet.fit ? Math.min(sheet.fit, Math.round(vh * 0.5)) : Math.round(vh * 0.5);
  return [Math.min(170, vh * 0.3, mid), mid, vh - top];
};
function setSheet(idx) {
  sheet.idx = Math.max(0, Math.min(2, idx));
  $('panel').style.setProperty('--sheet-h', `${detents()[sheet.idx]}px`);
  document.documentElement.style.setProperty('--sheet-h', `${detents()[sheet.idx]}px`); // Quellen-Pille sitzt über dem Panel
  document.documentElement.dataset.sheet = sheet.idx; // ganz offen: Pille ausblenden
  $('panelHandle').setAttribute('aria-label', ['Panel vergrössern', 'Panel vergrössern', 'Panel verkleinern'][sheet.idx]);
}
const handle = $('panelHandle');
handle.addEventListener('pointerdown', (e) => {
  sheet.startY = e.clientY; sheet.startH = $('panel').getBoundingClientRect().height; sheet.moved = false;
  try { handle.setPointerCapture(e.pointerId); } catch { /* z.B. synthetisches Ereignis */ }
  $('panel').classList.add('dragging');
});
handle.addEventListener('pointermove', (e) => {
  if (!handle.hasPointerCapture(e.pointerId)) return;
  const dy = sheet.startY - e.clientY;
  if (Math.abs(dy) > 4) sheet.moved = true;
  const [lo, , hi] = detents();
  $('panel').style.setProperty('--sheet-h', `${Math.max(lo * 0.8, Math.min(hi, sheet.startH + dy))}px`);
});
handle.addEventListener('pointerup', (e) => {
  $('panel').classList.remove('dragging');
  if (!sheet.moved) { setSheet(sheet.idx === 2 ? 0 : sheet.idx + 1); return; } // Tippen: nächste Höhe
  const h = $('panel').getBoundingClientRect().height;
  const ds = detents();
  let best = 0; ds.forEach((d, i) => { if (Math.abs(d - h) < Math.abs(ds[best] - h)) best = i; });
  // Schwung nach oben/unten bevorzugt die nächste Stufe in dieser Richtung
  const dy = sheet.startY - e.clientY;
  // Ohne Ziel ganz nach unten gewischt: Panel ausblenden (Antippen des Auto-Symbols holt es zurück)
  if (!state.dest && !nav && dy < -60 && (sheet.idx === 0 || h < ds[0] * 0.9)) {
    state.homeHidden = true; showPanel(false); setSheet(sheet.idx);

    return;
  }
  if (Math.abs(dy) > 40 && best === sheet.idx) best += dy > 0 ? 1 : -1;
  setSheet(best);
});
handle.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp') { setSheet(sheet.idx + 1); e.preventDefault(); }
  if (e.key === 'ArrowDown') { setSheet(sheet.idx - 1); e.preventDefault(); }
});
window.addEventListener('resize', () => setSheet(sheet.idx));
setSheet(0); // ohne Ziel klein, damit die Karte sichtbar ist

restoreSettings();
mapReady.then(() => { if (!state.dest) { renderHome(); if (getParked()) setSheet(1); } });
// (Fussweg-Text setzt updateSummary)
updateSummary();

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// ---------------------------------------------------------------- Ladebildschirm
// Verschwindet, sobald Karte und Daten bereit sind (mind. 0.7 s, damit er nicht nur aufblitzt; spätestens nach 8 s).
(() => {
  const t0 = performance.now();
  const hide = () => {
    const wait = Math.max(0, (reduceMotion.matches ? 500 : 2600) - (performance.now() - t0)); // Auto darf fertig einparkieren
    setTimeout(() => { $('splash')?.classList.add('is-done'); setTimeout(() => $('splash')?.remove(), 600); }, wait);
  };
  Promise.all([dataReady, mapReady]).then(hide, hide);
  setTimeout(hide, 8000);
})();

// ---------------------------------------------------------------- Einführung (erster Start)
// Drei Karten zum Wischen: Suchrunde, Plan B, Fahrverbot melden. Danach nie wieder (ausser über Einstellungen).
const INTRO_KEY = 'parkpro.intro.v1';
(() => {
  const dlg = $('intro'), track = $('introTrack'), next = $('introNext');
  const cards = [...track.children];
  const idx = () => Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
  const sync = () => {
    const i = idx();
    dlg.querySelectorAll('.intro-dots i').forEach((d, k) => d.classList.toggle('on', k === i));
    next.textContent = i === cards.length - 1 ? 'Los geht’s' : 'Weiter';
  };
  const close = () => { try { localStorage.setItem(INTRO_KEY, '1'); } catch { /* egal */ } dlg.close(); };
  track.addEventListener('scroll', sync, { passive: true });
  next.addEventListener('click', () => {
    const i = idx();
    if (i >= cards.length - 1) close();
    else track.scrollTo({ left: (i + 1) * track.clientWidth, behavior: reduceMotion.matches ? 'auto' : 'smooth' });
  });
  $('introSkip').addEventListener('click', close);
  dlg.addEventListener('cancel', () => { try { localStorage.setItem(INTRO_KEY, '1'); } catch { /* egal */ } });
  const open = () => { track.scrollLeft = 0; dlg.showModal(); sync(); };
  $('showIntro').addEventListener('click', () => { $('settingsSheet').close(); open(); });
  let seen = true;
  try { seen = !!localStorage.getItem(INTRO_KEY); } catch { /* egal */ }
  // Nicht bei geteilten Links/Testseiten mit Ziel in der URL und nicht, wenn schon ein Auto parkiert ist
  if (!seen && !getParked() && !location.search.includes('dest')) mapReady.then(() => setTimeout(open, 600));
})();

// ---------------------------------------------------------------- Offline-Hinweis
// Ohne Netz läuft vieles weiter (Daten im Cache), aber Suche, Live-Belegung und Fusswege nicht – das sagen.
const syncOnline = () => { $('offline').hidden = navigator.onLine; };
window.addEventListener('online', () => { syncOnline(); if (state.dest && !nav) plan(); });
window.addEventListener('offline', syncOnline);
syncOnline();
