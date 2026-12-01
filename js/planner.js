// Der Kern der App: plant die Suchrunde, die die erwartete Gesamtzeit
// (Fahren + Parkieren + Fussweg zum Ziel) minimiert, und wählt Parkhäuser als Plan B / C.
//
// Modell
// ------
// Jeder passende Platz ist mit Wahrscheinlichkeit p frei (abhängig vom Parkdruck).
// Fährt man einen Abschnitt mit n passenden Plätzen ab, findet man dort mit
// P = 1 - Π(1 - p_i) einen Platz. Ein Abschnitt, den man schon gesehen hat, bringt
// nichts Neues (die Plätze waren ja eben besetzt). Doppelt fahren kostet also nur Zeit.
//
// Erwartete Kosten einer Route e1..ek:
//   J = Σ P(noch nichts gefunden vor e_i) · P_i · (Fahrzeit bis e_i + Parkieren + Fussweg von e_i)
//     + P(nichts gefunden) · (Fahrzeit der Runde + Kosten für Plan B)
// Gesucht ist die Route mit dem kleinsten J. Wir suchen sie mit Beam Search
// über den gerichteten Strassengraphen (Einbahnstrassen respektiert, kein Wenden ausser in Sackgassen).

import { haversine } from './geo.js';

export const PRESSURE = {
  // Wahrscheinlichkeit, dass ein einzelner Platz beim Vorbeifahren frei ist (grobe Annahme).
  tief:   { 0: 0.10, 1: 0.12, 2: 0.16, 3: 0.3, 4: 0.3 },
  mittel: { 0: 0.04, 1: 0.05, 2: 0.08, 3: 0.2, 4: 0.2 },
  hoch:   { 0: 0.015, 1: 0.02, 2: 0.035, 3: 0.1, 4: 0.1 },
};

export function autoPressure(date = new Date()) {
  const h = date.getHours();
  const day = date.getDay(); // 0 = So
  if (h >= 19 || h < 7) return 'hoch';            // Anwohner sind zuhause
  if (day === 0) return 'mittel';
  if (h >= 9 && h < 17) return 'mittel';
  return 'hoch';                                   // Stosszeiten
}

const SEARCH_SPEED = 4.5;    // m/s (~16 km/h beim langsamen Suchen)
const DRIVE_SPEED = 7;       // m/s für die Fahrt zum Parkhaus
const TURN_DELAY = 4;        // s pro Kreuzung
const WALK_SPEED = 1.3;      // m/s
const DETOUR = 1.25;         // Luftlinie -> Fussweg
const PARK_STREET = 45;      // s fürs Einparken
const PARK_GARAGE = 120;     // s Einfahrt, Ticket, Rampe
const CORRELATION = 0.7;     // Abhängigkeit der Plätze innerhalb eines Abschnitts
const REUSE_PENALTY = 25;   // s Strafe pro doppelt gefahrenem Abschnitt (der Nutzer will das nicht)
const NO_FALLBACK = 900;     // s wenn kein Parkhaus erlaubt ist: "weiter suchen"
const BEAM = 250;
const MAX_STEPS = 90;
const MAX_DRIVE = 15 * 60;   // s maximale Suchrunde

export function spotAllowed(spot, opts) {
  if (!opts.cats.includes(spot.cat)) return false;
  if (spot.dauer && spot.dauer < opts.duration) return false;
  return true;
}

/** Berechnet pro Strassenabschnitt den "Wert" (Fundwahrscheinlichkeit, mittlerer Fussweg). */
export function evaluateSegments(graph, dest, opts) {
  const pTable = PRESSURE[opts.pressure];
  let total = 0;
  for (const s of graph.segs) {
    s.val = null;
    let logNone = 0, wSum = 0, pSum = 0;
    const ok = [];
    for (const sp of s.spots || []) {
      if (!spotAllowed(sp, opts)) continue;
      const walk = haversine(sp.lon, sp.lat, dest.lon, dest.lat) * DETOUR;
      if (walk > opts.maxWalk) continue;
      const p = pTable[sp.cat];
      logNone += Math.log(1 - p); pSum += p; wSum += p * walk;
      ok.push(sp);
    }
    if (ok.length) {
      // Plätze in derselben Strasse sind nicht unabhängig (ist einer besetzt, sind es die Nachbarn meist auch).
      // Darum zählen n Plätze nur wie n^CORRELATION unabhängige.
      const nEff = Math.pow(ok.length, CORRELATION);
      const pFind = 1 - Math.exp(logNone / ok.length * nEff);
      s.val = { pFind, walk: wSum / pSum, spots: ok };
      total += ok.length;
    }
  }
  return total;
}

/** Parkhäuser bewerten: Fussweg, Live-Belegung, Einfahrtshöhe. */
export function rankGarages(garages, live, dest, opts) {
  const maxWalk = Math.max(opts.maxWalk * 2, 900);
  const list = [];
  for (const g of garages) {
    const walk = haversine(g.lon, g.lat, dest.lon, dest.lat) * DETOUR;
    if (walk > maxWalk) continue;
    const l = g.pls ? live?.get(g.pls) : null;
    const full = l ? (!l.open || l.free === 0) : false;
    const tooLow = opts.carHeight && g.maxheight && g.maxheight < opts.carHeight;
    const price = opts.priceOf ? opts.priceOf(g) : null;
    let score = walk / WALK_SPEED;
    // Preis zählt mit: 1 CHF ~ 20 s. Unbekannter Preis -> typischer Zürcher Tarif (~CHF 4/h).
    score += (price ?? 4 * Math.max(1, opts.duration / 60)) * 20;
    if (!l) score += 120 + 6000 / Math.max(g.plaetze || 0, 10); // Belegung unbekannt -> Risiko, bei kleinen Häusern grösser
    else if (l.free < 10) score += 300;         // fast voll
    if (full) score += 10000;
    if (tooLow) score += 20000;
    list.push({ ...g, walk, live: l, full, tooLow, score, price });
  }
  list.sort((a, b) => a.score - b.score);
  return list;
}

function fallbackCost(node, garage, opts) {
  if (!garage || !opts.allowGarage) return NO_FALLBACK;
  const drive = haversine(node.lon, node.lat, garage.lon, garage.lat) * 1.4 / DRIVE_SPEED;
  return drive + PARK_GARAGE + garage.walk / WALK_SPEED + opts.garagePenalty;
}

/** Beam Search nach der besten Suchrunde ab startNode. */
export function planSearchLoop(graph, startNode, opts, garage) {
  const { nodes, edges, segs, out } = graph;
  const fb = nodes.map(n => fallbackCost(n, garage, opts));

  const pathHas = (path, segId) => { for (let p = path; p; p = p.parent) if (edges[p.eid].seg === segId) return true; return false; };

  const turnOk = graph.turnAllowed || (() => true);
  const init = { node: startNode, prevSeg: -1, prevEdge: -1, t: 0, cost: 0, pnf: 1, path: null, steps: 0 };
  init.J = fb[startNode];
  let best = init;
  let bestRoute = null; // beste nicht-leere Runde (der Nutzer will zuerst auf der Strasse suchen)
  let beam = [init];

  for (let step = 0; step < MAX_STEPS && beam.length; step++) {
    const next = new Map();
    for (const st of beam) {
      if (st.pnf < 0.01 || st.t > MAX_DRIVE) continue;
      const outs = out[st.node].filter(eid => turnOk(st.prevEdge, eid)); // Abbiegeverbote
      let cand = outs.filter(eid => edges[eid].seg !== st.prevSeg);
      if (!cand.length) cand = outs; // Sackgasse: hier darf man wenden
      for (const eid of cand) {
        const e = edges[eid];
        const seg = segs[e.seg];
        const dt = e.len / SEARCH_SPEED + TURN_DELAY;
        let { cost, pnf } = st;
        const seen = pathHas(st.path, e.seg);
        if (seen) {
          cost += pnf * REUSE_PENALTY;
        } else if (seg.val) {
          const g = pnf * seg.val.pFind;
          cost += g * (st.t + dt / 2 + PARK_STREET + seg.val.walk / WALK_SPEED);
          pnf *= 1 - seg.val.pFind;
        }
        const t = st.t + dt;
        const ns = { node: e.to, prevSeg: e.seg, prevEdge: eid, t, cost, pnf, path: { eid, parent: st.path }, steps: st.steps + 1 };
        ns.J = cost + pnf * (t + fb[e.to]);
        const old = next.get(eid);
        if (!old || ns.J < old.J) next.set(eid, ns);
        if (ns.J < best.J) best = ns;
        if (ns.pnf < 1 && (!bestRoute || ns.J < bestRoute.J)) bestRoute = ns;
      }
    }
    beam = [...next.values()].sort((a, b) => a.J - b.J).slice(0, BEAM);
  }

  // Wäre ein Parkhaus sofort günstiger, trotzdem die beste Strassenrunde planen (ohne Parkhaus-Ausweg) – mit Hinweis.
  if (!best.path && bestRoute && opts.allowGarage) {
    const r = planSearchLoop(graph, startNode, { ...opts, allowGarage: false }, null);
    return { ...r, garageFaster: true, garageDirect: init.J };
  }

  // Pfad rekonstruieren
  const route = [];
  for (let p = best.path; p; p = p.parent) route.push(p.eid);
  route.reverse();

  const seenSegs = new Set();
  let dist = 0, spotsPassed = 0, reused = 0;
  for (const eid of route) {
    const e = edges[eid];
    dist += e.len;
    if (seenSegs.has(e.seg)) { reused++; continue; }
    seenSegs.add(e.seg);
    if (segs[e.seg].val) spotsPassed += segs[e.seg].val.spots.length;
  }
  return {
    route, dist, driveTime: best.t, spotsPassed, reused,
    pFound: 1 - best.pnf, expectedTotal: best.J,
    garageFaster: false, garageDirect: init.J,
  };
}

/** Wählt den Startknoten: Richtung Herkunft, sonst beim Ziel. */
export function pickStart(graph, dest, origin, nearestNode) {
  if (!origin) return nearestNode(graph, dest.lon, dest.lat);
  return nearestNode(graph, origin.lon, origin.lat);
}

export const CONSTANTS = { WALK_SPEED, SEARCH_SPEED, DETOUR };
