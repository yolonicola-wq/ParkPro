// Strassennetz aus OpenStreetMap (Overpass API) laden und als gerichteten Graphen aufbauen.
// Knoten = Kreuzungen, Kanten = Strassenabschnitte zwischen zwei Kreuzungen (mit Einbahn-Info).
import { bboxAround, makeProjection, pointSegDist } from './geo.js';
import { conditionalValue, conditionActive } from './conditional.js';

const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

// Strassen, auf denen man mit dem Auto Parkplätze suchen kann.
const HIGHWAYS = 'primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street';
// Fahrverbote (wie tools/build-streets.ps1): diese Werte sperren eine Strasse für Autos ganz
const BAN = 'no|private|agricultural|forestry|delivery|agricultural;forestry|forestry;agricultural';
const ZUBRINGER_RADIUS = 120; // m: "Zubringerdienst gestattet"-Strassen so nahe am Ziel darf man befahren
/** Zubringerdienst gestattet (Fahrverbot mit Ausnahme)? Spezifischster Schlüssel gewinnt. */
function isNoThrough(t = {}) {
  const v = t.motorcar ?? t.motor_vehicle ?? t.vehicle ?? t.access;
  return v === 'destination' || v === 'customers';
}

const BAN_SET = new Set(BAN.split('|'));
const MODES = ['motorcar', 'motor_vehicle', 'vehicle', 'access'];
const ACC_KEY = /^(access|vehicle|motor_vehicle|motorcar)(:forward|:backward)?(:conditional)?$|^oneway:conditional$/;
/** Nur die Zufahrts-Tags eines Wegs, falls er zeit- oder richtungsabhängige Regeln hat (sonst null). */
function accessTags(t = {}) {
  const keys = Object.keys(t).filter(k => ACC_KEY.test(k));
  if (!keys.some(k => /:(conditional|forward|backward)/.test(k))) return null;
  return Object.fromEntries(keys.map(k => [k, t[k]]));
}
/** Gültiger Zufahrtswert in Fahrrichtung dir ('forward'|'backward') zum Zeitpunkt when. Spezifischstes Verkehrsmittel gewinnt. */
function accessValue(acc, dir, when) {
  for (const m of MODES) {
    for (const k of [`${m}:${dir}`, m]) {
      const c = conditionalValue(acc[k + ':conditional'], when);
      if (c !== undefined) return c;
      if (acc[k] !== undefined) return acc[k];
    }
  }
  return undefined;
}
const classify = (v) => (v == null ? 'ok' : BAN_SET.has(v) ? 'ban' : v === 'destination' || v === 'customers' ? 'dest' : 'ok');
/** Zufahrt eines Wegs zum Zeitpunkt when: {fwd, bwd: 'ok'|'ban'|'dest', oneway: Richtung oder undefined, timed: zeitliche Regel greift gerade} */
function wayAccess(tags, when) {
  const acc = tags.acc;
  if (!acc) { const s = tags.noThrough ? 'dest' : 'ok'; return { fwd: s, bwd: s }; }
  const fwd = classify(accessValue(acc, 'forward', when)), bwd = classify(accessValue(acc, 'backward', when));
  const o = conditionalValue(acc['oneway:conditional'], when);
  const oneway = o === undefined ? undefined : o === 'yes' || o === '1' || o === 'true' ? 1 : o === '-1' || o === 'reverse' ? -1 : 0;
  // Greift gerade eine Zeitregel? (Vergleich mit einem Zeitpunkt, an dem keine Bedingung zutrifft, ist nicht möglich –
  // darum: irgendein ":conditional"-Wert ist aktiv)
  const timed = Object.keys(acc).some(k => k.endsWith(':conditional') && conditionalValue(acc[k], when) !== undefined);
  return { fwd, bwd, oneway, timed };
}

async function overpass(query) {
  let lastErr;
  for (const url of OVERPASS) {
    try {
      const res = await fetch(url, {
        method: 'POST', signal: AbortSignal.timeout(20000),
        body: 'data=' + encodeURIComponent(query),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      if (res.ok) return await res.json();
      lastErr = new Error(`Overpass ${res.status}`);
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('Overpass nicht erreichbar');
}

function onewayDir(tags) {
  const o = tags.oneway;
  if (o === 'yes' || o === 'true' || o === '1') return 1;
  if (o === '-1' || o === 'reverse') return -1;
  if (o === 'no') return 0;
  if (tags.junction === 'roundabout' || tags.junction === 'circular') return 1;
  if (tags.highway === 'motorway' || tags.highway === 'motorway_link') return 1;
  return 0;
}

/**
 * Lädt das Strassennetz im Umkreis und baut den Graphen.
 * @returns {{nodes, segs, edges, out, proj}}
 *  nodes: [{id, lon, lat, x, y}]                      Kreuzungen
 *  segs:  [{id, a, b, coords, xy, len, name, oneway}] ungerichtete Abschnitte (a,b = Knotenindex)
 *  edges: [{id, seg, from, to, len, reverse}]        befahrbare Richtungen
 *  out:   Knotenindex -> [edge ids]
 */
export async function loadStreetGraph(lon, lat, radiusM, when = new Date()) {
  const bb = bboxAround(lon, lat, radiusM);
  await overridesReady;
  let elements;
  try {
    elements = await localStreets(bb);
  } catch {
    elements = null;
  }
  if (!elements || !elements.some(e => e.type === 'way')) {
    // Ausserhalb des vorberechneten Gebiets: live von Overpass laden.
    const q = `[out:json][timeout:25];
(
  way["highway"~"^(${HIGHWAYS})$"]["access"!~"^(${BAN})$"]["vehicle"!~"^(${BAN})$"]["motor_vehicle"!~"^(${BAN})$"]["motorcar"!~"^(${BAN})$"](${bb.s},${bb.w},${bb.n},${bb.e});
  way["highway"~"^(${HIGHWAYS})$"][~"^(access|vehicle|motor_vehicle|motorcar)(:forward|:backward)?:conditional$"~"."](${bb.s},${bb.w},${bb.n},${bb.e});
);
out body;
>;
out skel qt;`;
    elements = (await overpass(q)).elements;
    for (const e of elements) {
      if (e.type !== 'way') continue;
      if (isNoThrough(e.tags)) e.tags.noThrough = true;
      const acc = accessTags(e.tags);
      if (acc) e.tags.acc = acc;
    }
  }
  return buildGraph(elements, lon, lat, when);
}

// Vorberechnetes Strassennetz der Stadt Zürich (tools/build-streets.ps1), einmal geladen und gecacht.
let streetsPromise = null;
function loadLocalStreets() {
  if (!streetsPromise) {
    streetsPromise = fetch('data/streets.json').then(r => {
      if (!r.ok) throw new Error('streets.json fehlt');
      return r.json();
    });
    streetsPromise.catch(() => { streetsPromise = null; });
  }
  return streetsPromise;
}

async function localStreets(bb) {
  const d = await loadLocalStreets();
  const N = d.nodes;
  const inside = (i) => {
    const lo = N[2 * i], la = N[2 * i + 1];
    return la >= bb.s && la <= bb.n && lo >= bb.w && lo <= bb.e;
  };
  const elements = [];
  const used = new Set();
  const noThrough = new Set(d.noThrough || []);
  const access = new Map((d.access || []).map(([i, a]) => [i, a]));
  d.ways.forEach((w, wayIdx) => {
    const refs = w.slice(3);
    if (!refs.some(inside)) return;
    const dir = w[0];
    elements.push({
      type: 'way', id: wayIdx, nodes: refs,
      tags: { oneway: dir === 1 ? 'yes' : dir === -1 ? '-1' : 'no', highway: d.highways[w[1]], name: d.names[w[2]], noThrough: noThrough.has(wayIdx), acc: access.get(wayIdx) || null },
    });
    for (const r of refs) used.add(r);
  });
  for (const i of used) elements.push({ type: 'node', id: i, lon: N[2 * i], lat: N[2 * i + 1] });
  for (const [only, from, via, to, cond] of d.restrictions || []) {
    if (used.has(via)) elements.push({ type: 'restriction', only: only === 1, from, via, to, cond: cond || null });
  }
  return elements;
}

// Korrekturen (z.B. neue Abbiegeverbote durch Velorouten), einmal geladen
let overrideBans = [];
let overrideBlocked = []; // gemeldete Fahrverbote für alle (data/overrides.json "blocked")
const overridesReady = fetch('data/overrides.json').then(r => (r.ok ? r.json() : {})).then(o => { overrideBans = o.turnBans || []; overrideBlocked = o.blocked || []; }).catch(() => {});

// Selbst gemeldete Fahrverbote ("Hier darf man nicht durch"): sofort für dich gesperrt, nur auf diesem Gerät.
const BLOCK_KEY = 'parkpro.blocked.v1';
const BLOCK_RADIUS = 30; // m: Meldung gilt für den Abschnitt dieser Strasse, der so nahe am gemeldeten Punkt liegt
export function userBlocks() {
  try { return JSON.parse(localStorage.getItem(BLOCK_KEY) || '[]'); } catch { return []; }
}
export function addUserBlock(b) {
  const list = userBlocks().filter(x => !(x.name === b.name && Math.abs(x.lon - b.lon) < 1e-5 && Math.abs(x.lat - b.lat) < 1e-5));
  list.push({ name: b.name, lon: +b.lon.toFixed(6), lat: +b.lat.toFixed(6), t: Date.now() });
  try { localStorage.setItem(BLOCK_KEY, JSON.stringify(list)); } catch { /* Speicher gesperrt */ }
}
export function clearUserBlocks() { try { localStorage.removeItem(BLOCK_KEY); } catch { /* egal */ } }
/** Ist dieser Abschnitt gemeldet gesperrt? (gleicher Strassenname und nahe am gemeldeten Punkt) */
function isBlocked(seg, proj, blocks) {
  for (const b of blocks) {
    if ((b.name || '') !== seg.name) continue;
    const [px, py] = proj.toXY(b.lon, b.lat);
    for (let k = 1; k < seg.xy.length; k++) {
      if (pointSegDist(px, py, ...seg.xy[k - 1], ...seg.xy[k]).d <= BLOCK_RADIUS) return true;
    }
  }
  return false;
}

export function buildGraph(elements, lon0, lat0, when = new Date()) {
  const proj = makeProjection(lon0, lat0);
  const osmNodes = new Map();
  const ways = [];
  const restrictions = [];
  for (const el of elements) {
    if (el.type === 'node') osmNodes.set(el.id, el);
    else if (el.type === 'way') ways.push(el);
    // Zeitabhängige Abbiegeverbote nur, wenn sie zur Suchzeit gelten
    else if (el.type === 'restriction' && (!el.cond || conditionActive(el.cond, when))) restrictions.push(el);
  }

  // Wie oft wird ein OSM-Knoten von Wegen benutzt? >1 oder Wegende = Kreuzung.
  const uses = new Map();
  for (const w of ways) {
    w.nodes.forEach((n, i) => {
      const endpoint = i === 0 || i === w.nodes.length - 1;
      uses.set(n, (uses.get(n) || 0) + (endpoint ? 2 : 1));
    });
  }

  const nodes = [];
  const nodeIndex = new Map();
  const nodeOf = (osmId) => {
    let i = nodeIndex.get(osmId);
    if (i === undefined) {
      const n = osmNodes.get(osmId);
      const [x, y] = proj.toXY(n.lon, n.lat);
      i = nodes.length;
      nodes.push({ id: i, osm: osmId, lon: n.lon, lat: n.lat, x, y });
      nodeIndex.set(osmId, i);
    }
    return i;
  };

  const segs = [];
  const timedNames = new Set();
  for (const w of ways) {
    const acc = wayAccess(w.tags || {}, when);
    if (acc.timed && (acc.fwd !== 'ok' || acc.bwd !== 'ok' || acc.oneway !== undefined) && w.tags?.name) timedNames.add(w.tags.name);
    const dir = acc.oneway ?? onewayDir(w.tags || {});
    let start = 0;
    for (let i = 1; i < w.nodes.length; i++) {
      const isLast = i === w.nodes.length - 1;
      if (!isLast && (uses.get(w.nodes[i]) || 0) < 2) continue;
      const ids = w.nodes.slice(start, i + 1);
      if (ids.some(id => !osmNodes.has(id))) { start = i; continue; }
      const coords = ids.map(id => { const n = osmNodes.get(id); return [n.lon, n.lat]; });
      const xy = coords.map(([lo, la]) => proj.toXY(lo, la));
      let len = 0;
      for (let k = 1; k < xy.length; k++) len += Math.hypot(xy[k][0] - xy[k - 1][0], xy[k][1] - xy[k - 1][1]);
      segs.push({
        id: segs.length, a: nodeOf(ids[0]), b: nodeOf(ids[ids.length - 1]),
        coords, xy, len, oneway: dir, way: w.id,
        name: w.tags?.name || '', highway: w.tags?.highway,
        noThrough: acc.fwd === 'dest' || acc.bwd === 'dest', fwd: acc.fwd, bwd: acc.bwd,
      });
      start = i;
    }
  }

  const blocks = [...overrideBlocked, ...userBlocks()];
  if (blocks.length) for (const s of segs) if (isBlocked(s, proj, blocks)) { s.fwd = s.bwd = 'ban'; s.reported = true; }
  const edges = [];
  const out = nodes.map(() => []);
  for (const s of segs) {
    // "Fahrverbot, Zubringerdienst gestattet": keine Durchfahrt für die Suchrunde. Der Abschnitt bleibt im Netz
    // (Parkplätze dort werden ihm zugeordnet statt einer Nachbarstrasse), aber ohne befahrbare Richtung.
    // Ausnahme: das Ziel liegt an dieser Strasse – dann ist man Zubringer und darf hinein.
    // Zeitabhängige Fahrverbote (z.B. Nachtfahrverbot) sind hier schon für die Suchzeit aufgelöst (s.fwd / s.bwd).
    const near = Math.min(...s.xy.map(([x, y]) => Math.hypot(x, y))) <= ZUBRINGER_RADIUS;
    const may = (st) => st === 'ok' || (st === 'dest' && near);
    if (s.oneway >= 0 && may(s.fwd)) { const e = { id: edges.length, seg: s.id, from: s.a, to: s.b, len: s.len, reverse: false }; edges.push(e); out[s.a].push(e.id); }
    if (s.oneway <= 0 && may(s.bwd)) { const e = { id: edges.length, seg: s.id, from: s.b, to: s.a, len: s.len, reverse: true }; edges.push(e); out[s.b].push(e.id); }
  }
  // Abbiegeverbote pro Kreuzung: Knotenindex -> [{only, from, to}] (from/to = Weg-IDs)
  const turnRules = new Map();
  for (const r of restrictions) {
    const v = nodeIndex.get(r.via);
    if (v === undefined) continue;
    if (!turnRules.has(v)) turnRules.set(v, []);
    turnRules.get(v).push(r);
  }
  // Zusätzliche Abbiegeverbote aus data/overrides.json (nach Strassennamen, an jeder Kreuzung der beiden Strassen)
  const extraBans = new Set();
  for (const ban of overrideBans) {
    for (const e1 of edges) {
      if (segs[e1.seg].name !== ban.from) continue;
      for (const e2 of out[e1.to]) if (segs[edges[e2].seg].name === ban.to) extraBans.add(`${e1.id},${e2}`);
    }
  }
  /** Darf man von Kante e1 (endet an der Kreuzung) in Kante e2 abbiegen? */
  const turnAllowed = (e1, e2) => {
    if (e1 < 0) return true;
    if (extraBans.size && extraBans.has(`${e1},${e2}`)) return false;
    const rules = turnRules.get(edges[e1].to);
    if (!rules) return true;
    const from = segs[edges[e1].seg].way, to = segs[edges[e2].seg].way;
    let onlyTo = null;
    for (const r of rules) {
      if (r.from !== from) continue;
      if (r.only) onlyTo = r.to;
      else if (r.to === to) return false;
    }
    return onlyTo === null || onlyTo === to;
  };
  return {
    nodes, segs, edges, out, proj, turnAllowed, turnRuleCount: restrictions.length, extraBanCount: extraBans.size,
    elements, lon0, lat0, when, timeSig: timeSig(elements, when), timedNames: [...timedNames],
  };
}

/** Kurzer Fingerabdruck aller zeitabhängigen Regeln zum Zeitpunkt when – gleich = gleicher Graph. */
function timeSig(elements, when) {
  let s = '';
  for (const el of elements) {
    if (el.type === 'way' && el.tags?.acc) { const a = wayAccess(el.tags, when); s += a.fwd[0] + a.bwd[0] + (a.oneway ?? 'x'); }
    else if (el.type === 'restriction' && el.cond) s += conditionActive(el.cond, when) ? 1 : 0;
  }
  return s;
}

/** Graph für einen anderen Zeitpunkt: derselbe, wenn dort dieselben Fahrverbote gelten, sonst neu aufgebaut. */
export function graphAt(graph, when, force = false) {
  if (!force && timeSig(graph.elements, when) === graph.timeSig) return graph;
  const g = buildGraph(graph.elements, graph.lon0, graph.lat0, when);
  g.radius = graph.radius;
  return g;
}

/**
 * Ordnet jeden Parkplatz dem nächstgelegenen Strassenabschnitt zu (max. maxDist Meter).
 * Ergänzt seg.spots = [spot,...]. Plätze ohne passende Strasse (Hinterhof, Privatstrasse) fallen weg.
 */
export function snapSpots(graph, spots, maxDist = 25) {
  const CELL = 40;
  const grid = new Map();
  const key = (cx, cy) => cx * 100003 + cy;
  for (const s of graph.segs) {
    s.spots = [];
    s.spotOff = []; // Position des Platzes entlang des Abschnitts (m ab Knoten a)
    s.cum = [0];
    for (let k = 1; k < s.xy.length; k++) s.cum.push(s.cum[k - 1] + Math.hypot(s.xy[k][0] - s.xy[k - 1][0], s.xy[k][1] - s.xy[k - 1][1]));
    for (let k = 1; k < s.xy.length; k++) {
      const [ax, ay] = s.xy[k - 1], [bx, by] = s.xy[k];
      const x0 = Math.floor(Math.min(ax, bx) / CELL), x1 = Math.floor(Math.max(ax, bx) / CELL);
      const y0 = Math.floor(Math.min(ay, by) / CELL), y1 = Math.floor(Math.max(ay, by) / CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
        const kk = key(cx, cy);
        if (!grid.has(kk)) grid.set(kk, []);
        grid.get(kk).push([s.id, k]);
      }
    }
  }
  let snapped = 0;
  for (const sp of spots) {
    const [px, py] = graph.proj.toXY(sp.lon, sp.lat);
    const cx = Math.floor(px / CELL), cy = Math.floor(py / CELL);
    let best = null;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const [sid, k] of grid.get(key(cx + dx, cy + dy)) || []) {
        const s = graph.segs[sid];
        const r = pointSegDist(px, py, s.xy[k - 1][0], s.xy[k - 1][1], s.xy[k][0], s.xy[k][1]);
        if (r.d <= maxDist && (!best || r.d < best.d)) best = { d: r.d, sid, off: s.cum[k - 1] + r.t * (s.cum[k] - s.cum[k - 1]) };
      }
    }
    if (best) { const s = graph.segs[best.sid]; s.spots.push(sp); s.spotOff.push(best.off); snapped++; }
  }
  return snapped;
}

/**
 * Einfahrtshöhen von Parkhäusern aus OSM (maxheight) und ordnet sie den städtischen Parkhäusern zu.
 * Ergänzt garage.maxheight (Meter), wenn ein OSM-Parkhaus innerhalb von 120 m liegt.
 */
export async function attachGarageHeights(garages) {
  const res = await fetch('data/garage-heights.json');
  if (!res.ok) return;
  const osm = (await res.json()).filter(o => Number.isFinite(o.h) && o.h > 1 && o.lon);
  const proj = makeProjection(8.5417, 47.3769);
  for (const g of garages) {
    const [gx, gy] = proj.toXY(g.lon, g.lat);
    let best = null, bd = 120;
    for (const o of osm) {
      const [ox, oy] = proj.toXY(o.lon, o.lat);
      const d = Math.hypot(ox - gx, oy - gy);
      if (d < bd) { bd = d; best = o; }
    }
    if (best) g.maxheight = best.h;
  }
}

/** Nächster Kreuzungsknoten zu einer Koordinate, der überhaupt wegführende Kanten hat. */
export function nearestNode(graph, lon, lat) {
  const [px, py] = graph.proj.toXY(lon, lat);
  let best = -1, bd = Infinity;
  for (const n of graph.nodes) {
    if (!graph.out[n.id].length) continue;
    const d = Math.hypot(n.x - px, n.y - py);
    if (d < bd) { bd = d; best = n.id; }
  }
  return best;
}
