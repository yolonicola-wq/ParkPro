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

import { haversine, pointSegDist } from './geo.js';

export const PRESSURE = {
  // Wahrscheinlichkeit, dass ein einzelner Platz beim Vorbeifahren frei ist (grobe Annahme).
  tief:   { 0: 0.10, 1: 0.12, 2: 0.16, 3: 0.3, 4: 0.3 },
  mittel: { 0: 0.04, 1: 0.05, 2: 0.08, 3: 0.2, 4: 0.2 },
  hoch:   { 0: 0.015, 1: 0.02, 2: 0.035, 3: 0.1, 4: 0.1 },
};

// Wahrscheinlichkeit, dass gerade das ganze Quartier voll ist (Event, Abend, Regen ...).
// Dann findet man auf keiner Runde etwas – das begrenzt die "Chance" realistisch nach oben.
export const AREA_FULL = { tief: 0.03, mittel: 0.12, hoch: 0.3 };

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
const DETOUR = 1.25;         // Luftlinie -> Fussweg (nur noch für Parkhäuser)
const MAX_DETOUR = 1.6;      // Fussweg über das Strassennetz höchstens so viel länger als Luftlinie (Fusswege/Treppen fehlen im Netz)
const WALK_WEIGHT = 1.8;     // eine Minute zu Fuss "kostet" mehr als eine Minute im Auto (lieber länger suchen als weit laufen)
const PARK_STREET = 45;      // s fürs Einparken
const PARK_GARAGE = 120;     // s Einfahrt, Ticket, Rampe
const CORRELATION = 0.6;     // Abhängigkeit der Plätze innerhalb eines Abschnitts
const REUSE_PENALTY = 8;    // s pro doppelt gefahrenem Abschnitt: lieber nochmals durch eine Strasse (oder Sackgasse) als weit laufen
const NO_FALLBACK = 1800;    // s wenn kein Parkhaus erlaubt ist: "weiter suchen" (nochmals kreisen, weiter weg) – bewusst teuer, sonst lohnen sich nur Mini-Runden
const BEAM = 250;
const MAX_STEPS = 90;
const MAX_DRIVE = 15 * 60;   // s maximale Suchrunde
const NO_FALLBACK_SURE = 3600; // "Sicher einen Platz": nichts finden zählt wie eine Stunde
const MAX_DRIVE_SURE = 25 * 60;
const MAX_STEPS_SURE = 150;
const CHANCE_SLACK = 90;    // s: so viel "teurer" darf eine Runde sein, wenn sie dafür mehr Chance hat
const MIN_CHANCE = 0.35;    // darunter prüfen, ob eine gezielte Suchrunde deutlich mehr Chance bringt
const ENTRY_WALK = 300;     // m: Suchrunde beginnt spätestens, wenn man so nah am Ziel ist

export function spotAllowed(spot, opts) {
  if (!opts.cats.includes(spot.cat)) return false;
  if (spot.dauer && spot.dauer < opts.duration) return false;
  return true;
}

/**
 * Fussweg-Distanzen vom Ziel zu allen Kreuzungen über das Strassennetz (Dijkstra, Richtung egal).
 * Ergebnis wird pro Ziel am Graphen gecacht.
 */
function walkDistances(graph, dest) {
  const key = `${dest.lon},${dest.lat}`;
  if (graph.walkCache?.key === key) return graph.walkCache;
  const { nodes, segs, proj } = graph;
  const [dx, dy] = proj.toXY(dest.lon, dest.lat);
  // Ziel auf den nächsten Strassenabschnitt projizieren
  let best = { d: Infinity };
  for (const s of segs) {
    let acc = 0;
    for (let k = 1; k < s.xy.length; k++) {
      const [ax, ay] = s.xy[k - 1], [bx, by] = s.xy[k];
      const pl = Math.hypot(bx - ax, by - ay);
      const r = pointSegDist(dx, dy, ax, ay, bx, by);
      if (r.d < best.d) best = { d: r.d, seg: s.id, off: acc + r.t * pl };
      acc += pl;
    }
  }
  const dist = new Float64Array(nodes.length).fill(Infinity);
  const adj = nodes.map(() => []);
  for (const s of segs) { adj[s.a].push([s.b, s.len]); adj[s.b].push([s.a, s.len]); }
  const ds = segs[best.seg];
  dist[ds.a] = Math.min(dist[ds.a], best.d + best.off);
  dist[ds.b] = Math.min(dist[ds.b], best.d + ds.len - best.off);
  // einfacher Dijkstra mit binärem Heap
  const heap = [[dist[ds.a], ds.a], [dist[ds.b], ds.b]];
  const push = (it) => { heap.push(it); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => { const top = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  heap.sort((a, b) => a[0] - b[0]);
  while (heap.length) {
    const [d, v] = pop();
    if (d > dist[v]) continue;
    for (const [w, len] of adj[v]) if (d + len < dist[w]) { dist[w] = d + len; push([dist[w], w]); }
  }
  graph.walkCache = { key, dist, destSeg: best.seg, destOff: best.off, destD: best.d };
  return graph.walkCache;
}

/** Fussweg von einem Platz (auf Abschnitt s, an Position off) zum Ziel. */
function spotWalk(graph, wc, s, off, sp, dest) {
  let net = Math.min(wc.dist[s.a] + off, wc.dist[s.b] + s.len - off);
  if (s.id === wc.destSeg) net = Math.min(net, Math.abs(off - wc.destOff) + wc.destD);
  const straight = haversine(sp.lon, sp.lat, dest.lon, dest.lat);
  // Im Netz fehlen Fusswege/Treppen: höchstens MAX_DETOUR × Luftlinie, mindestens Luftlinie.
  return Math.max(straight, Math.min(net, straight * MAX_DETOUR));
}

/** Berechnet pro Strassenabschnitt den "Wert" (Fundwahrscheinlichkeit, mittlerer Fussweg). */
export function evaluateSegments(graph, dest, opts) {
  const pTable = PRESSURE[opts.pressure];
  const wc = walkDistances(graph, dest);
  // Gebührenpflichtige Plätze "kosten" etwas: ~CHF 3/h, 1 CHF ~ 20 s. Mit "Gratis bevorzugen" deutlich mehr.
  const hours = Math.min(opts.duration, 600) / 60;
  // Echter Strassentarif (Hoch- vs. Normaltarifzone); 1 CHF ~ 20 s. Mit "Gratis bevorzugen" zusätzlich 4 min Abzug.
  const paidPenaltyFor = (sp) => (opts.preferFree ? 240 : 0) + (opts.streetPrice ? opts.streetPrice(opts.duration, sp.high) : 3 * Math.max(0.5, hours)) * 20;
  let total = 0;
  for (const s of graph.segs) {
    s.val = null;
    if (opts.exclude?.has(s.id)) continue; // schon abgefahren (erweiterte Runde)
    let logNone = 0, wSum = 0, pSum = 0, maxW = 0, xSum = 0;
    const ok = [];
    (s.spots || []).forEach((sp, i) => {
      if (!spotAllowed(sp, opts)) return;
      const walk = spotWalk(graph, wc, s, s.spotOff[i], sp, dest);
      if (walk > opts.maxWalk) return;
      // Quartier-Faktor: in gefragten Quartieren seltener frei, in ruhigen öfter
      const p = Math.min(0.5, pTable[sp.cat] * (opts.qFactors && sp.q >= 0 ? opts.qFactors[sp.q] : 1) * (opts.spotFactor ?? 1)); // spotFactor: Grossanlass in der Nähe
      logNone += Math.log(1 - p); pSum += p; wSum += p * walk; maxW = Math.max(maxW, walk);
      if (sp.cat === 2) xSum += p * paidPenaltyFor(sp);
      ok.push(sp);
    });
    if (ok.length) {
      // Plätze in derselben Strasse sind nicht unabhängig (ist einer besetzt, sind es die Nachbarn meist auch).
      // Darum zählen n Plätze nur wie n^CORRELATION unabhängige.
      const nEff = Math.pow(ok.length, CORRELATION);
      const pFind = 1 - Math.exp(logNone / ok.length * nEff);
      s.val = { pFind, expFree: pSum, walk: wSum / pSum, extra: xSum / pSum, maxWalk: maxW, spots: ok };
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
    // Echter Fussweg (falls geladen), sonst Luftlinie x Umweg-Faktor
    const walk = opts.walkOf?.(g) ?? haversine(g.lon, g.lat, dest.lon, dest.lat) * DETOUR;
    if (walk > maxWalk) continue;
    const l = g.pls ? live?.get(g.pls) : null;
    const full = l ? (!l.open || l.free === 0) : false;
    const tooLow = opts.carHeight && g.maxheight && g.maxheight < opts.carHeight;
    const tooShort = g.info?.maxDauer && opts.duration > g.info.maxDauer; // z.B. "max. 3 Stunden"
    const price = opts.priceOf ? opts.priceOf(g) : null;
    let score = walk / WALK_SPEED * WALK_WEIGHT;
    // Preis zählt mit: 1 CHF ~ 20 s. Unbekannter Preis -> typischer Zürcher Tarif (~CHF 4/h).
    score += (price ?? 4 * Math.max(1, opts.duration / 60)) * 20;
    if (!l) score += 120 + 6000 / Math.max(g.plaetze || 0, 10); // Belegung unbekannt -> Risiko, bei kleinen Häusern grösser
    else score += 600 * Math.exp(-l.free / 12);  // wenige freie Plätze -> bis man dort ist, evtl. voll (13 frei: +200 s, 80 frei: +1 s)
    if (full) score += 10000;
    if (tooLow || tooShort) score += 20000;
    if (opts.evMode && g.elektro > 0) score -= 240; // E-Auto: Parkhaus mit Ladeplätzen bevorzugen
    if (g.info?.kunden) score += 300; // nur für Kunden – als Plan B für Besucher weniger geeignet
    list.push({ ...g, walk, live: l, full, tooLow, score, price });
  }
  list.sort((a, b) => a.score - b.score);
  return list;
}

/** Echte Zeit (ohne Gewichtung) bis ans Ziel via Parkhaus: hinfahren, parkieren, zu Fuss. */
function garageTime(node, garage) {
  return haversine(node.lon, node.lat, garage.lon, garage.lat) * 1.4 / DRIVE_SPEED + PARK_GARAGE + garage.walk / WALK_SPEED;
}

function fallbackCost(node, garage, opts) {
  if (opts.sure) return NO_FALLBACK_SURE; // kein Parkhaus gewünscht: nicht finden ist sehr teuer -> Runde mit höchster Chance
  if (!garage || !opts.allowGarage) return NO_FALLBACK;
  const drive = haversine(node.lon, node.lat, garage.lon, garage.lat) * 1.4 / DRIVE_SPEED;
  // Preis zählt wie bei Gebührenplätzen (1 CHF ~ 20 s); unbekannt -> ~CHF 4/h
  const price = garage.price ?? 4 * Math.max(1, opts.duration / 60);
  return drive + PARK_GARAGE + garage.walk / WALK_SPEED * WALK_WEIGHT + price * 20 + opts.garagePenalty;
}

/** Beam Search nach der besten Suchrunde ab startNode. */
export function planSearchLoop(graph, startNode, opts, garage) {
  const { nodes, edges, segs, out } = graph;
  const fb = nodes.map(n => fallbackCost(n, garage, opts));

  const pathHas = (path, segId) => { for (let p = path; p; p = p.parent) if (edges[p.eid].seg === segId) return true; return false; };

  const turnOk = graph.turnAllowed || (() => true);
  const q = AREA_FULL[opts.pressure] ?? 0;
  // Erwartete Kosten = (1-q) · normale Suche + q · "Quartier voll": ganze Runde umsonst, dann Plan B.
  const evalJ = (cost, pnf, t, node) => (1 - q) * (cost + pnf * (t + fb[node])) + q * (t + fb[node]);
  // Ankunft über eine bekannte Kante (aus der Anfahrt): kein sofortiges Wenden, Abbiegeverbote ab dort
  const se = opts.startEdge ?? -1;
  const init = { node: startNode, prevSeg: se >= 0 ? edges[se].seg : -1, prevEdge: se, t: 0, cost: 0, pnf: 1, path: null, steps: 0 };
  init.J = fb[startNode];
  let best = init;
  const near = []; // Kandidaten nahe am Optimum (für "mehr Chance bei fast gleicher Zeit")
  let bestRoute = null; // beste nicht-leere Runde (der Nutzer will zuerst auf der Strasse suchen)
  let beam = [init];

  const maxSteps = opts.sure ? MAX_STEPS_SURE : MAX_STEPS, maxDrive = opts.sure ? MAX_DRIVE_SURE : MAX_DRIVE;
  for (let step = 0; step < maxSteps && beam.length; step++) {
    const next = new Map();
    for (const st of beam) {
      if (st.pnf < 0.01 || st.t > maxDrive) continue;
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
          cost += g * (st.t + dt / 2 + PARK_STREET + seg.val.walk / WALK_SPEED * WALK_WEIGHT + seg.val.extra);
          pnf *= 1 - seg.val.pFind;
        }
        const t = st.t + dt;
        const ns = { node: e.to, prevSeg: e.seg, prevEdge: eid, t, cost, pnf, path: { eid, parent: st.path }, steps: st.steps + 1 };
        ns.J = evalJ(cost, pnf, t, e.to);
        const old = next.get(eid);
        if (!old || ns.J < old.J) next.set(eid, ns);
        if (ns.J < best.J) best = ns;
        if (ns.pnf < 1 && (!bestRoute || ns.J < bestRoute.J)) bestRoute = ns;
        if (ns.J < best.J + CHANCE_SLACK) near.push(ns);
      }
    }
    beam = [...next.values()].sort((a, b) => a.J - b.J).slice(0, BEAM);
  }
  // Unter fast gleich guten Runden (≤ CHANCE_SLACK s schlechter) die mit der höchsten Chance nehmen:
  // lieber etwas länger fahren als mit kleiner Chance ins Parkhaus / weiter weg.
  if (best.path) {
    let pick = best;
    for (const s of near) if (s.path && s.J <= best.J + CHANCE_SLACK && s.pnf < pick.pnf - 0.01) pick = s;
    best = pick;
  }

  // Wäre ein Parkhaus sofort günstiger, trotzdem die beste Strassenrunde planen (ohne Parkhaus-Ausweg) – mit Hinweis.
  if (!best.path && bestRoute && opts.allowGarage) {
    const r = planSearchLoop(graph, startNode, { ...opts, allowGarage: false }, null);
    return { ...r, garageFaster: true, garageDirect: init.J, garageSecs: garageTime(graph.nodes[startNode], garage) };
  }
  if (!best.path && bestRoute) best = bestRoute; // lohnt sich kaum – trotzdem die beste kurze Runde zeigen

  // Mini-Runde mit kaum Chance (z.B. Start auf einer Brücke, wenige Plätze): "gar nicht suchen" ist keine Option –
  // dann eine richtige Runde planen, die auf Finden ausgelegt ist. Ein schnelleres Parkhaus bleibt als Hinweis.
  if (!opts.retry && !opts.sure && (1 - q) * (1 - best.pnf) < MIN_CHANCE) {
    const r = planSearchLoop(graph, startNode, { ...opts, allowGarage: false, sure: true, retry: true }, null);
    if (r.route.length && r.pFound >= (1 - q) * (1 - best.pnf) + 0.1) {
      const gs = garage && opts.allowGarage ? garageTime(graph.nodes[startNode], garage) : undefined;
      return { ...r, garageFaster: gs != null, garageDirect: init.J, garageSecs: gs };
    }
  }

  // Pfad rekonstruieren
  const route = [];
  for (let p = best.path; p; p = p.parent) route.push(p.eid);
  route.reverse();

  const seenSegs = new Set();
  let dist = 0, spotsPassed = 0, reused = 0, maxWalk = 0, expFree = 0;
  const byCat = {}; // Plätze pro Art (Blaue Zone, weiss gratis, ...) auf der Runde
  for (const eid of route) {
    const e = edges[eid];
    dist += e.len;
    if (seenSegs.has(e.seg)) { reused++; continue; }
    seenSegs.add(e.seg);
    const v = segs[e.seg].val;
    if (v) { spotsPassed += v.spots.length; expFree += v.expFree; for (const sp of v.spots) byCat[sp.cat] = (byCat[sp.cat] || 0) + 1; maxWalk = Math.max(maxWalk, v.maxWalk); }
  }
  return {
    route, dist, driveTime: best.t, spotsPassed, byCat, reused, maxWalk,
    pFound: (1 - q) * (1 - best.pnf), expectedTotal: best.J,
    expFree: (1 - q) * expFree, // erwartete Anzahl freier Plätze, an denen man vorbeifährt
    garageFaster: false, garageDirect: init.J,
    endNode: route.length ? edges[route[route.length - 1]].to : startNode,
  };
}

/** Wählt den Startknoten: Richtung Herkunft, sonst beim Ziel. */
export function pickStart(graph, dest, origin, nearestNode) {
  if (!origin) return nearestNode(graph, dest.lon, dest.lat);
  return nearestNode(graph, origin.lon, origin.lat);
}

export const CONSTANTS = { WALK_SPEED, SEARCH_SPEED, DETOUR };

/**
 * Wo beginnt die Suchrunde? Wir fahren die Anfahrt (Koordinaten Standort → Ziel) virtuell ab:
 * Start ist der erste Strassenabschnitt mit passenden Plätzen in Gehdistanz – spätestens dort,
 * wo man in Gehdistanz zum Ziel ist. Braucht evaluateSegments() vorher.
 * Liefert { node, edge, reason: 'spots' | 'walk', name, distToDest } oder null.
 */
export function findEntry(graph, coords, dest, opts) {
  const { segs, edges, proj } = graph;
  const hot = segs.filter(s => s.val && s.xy?.length > 1);
  // Anfahrt in ~10-m-Schritte zerlegen (nur der Teil im geladenen Strassennetz)
  const pts = [];
  for (let i = 1; i < coords.length; i++) {
    const [a, b] = [coords[i - 1], coords[i]];
    const len = haversine(a[0], a[1], b[0], b[1]);
    const n = Math.max(1, Math.ceil(len / 10));
    for (let k = 0; k < n; k++) pts.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
  }
  if (coords.length) pts.push(coords[coords.length - 1]);
  const xy = pts.map(([lon, lat]) => proj.toXY(lon, lat));
  const segDist = (s, [px, py]) => {
    let d = Infinity;
    for (let j = 1; j < s.xy.length; j++) d = Math.min(d, pointSegDist(px, py, s.xy[j - 1][0], s.xy[j - 1][1], s.xy[j][0], s.xy[j][1]).d);
    return d;
  };
  const nodeDist = (id, p) => Math.hypot(graph.nodes[id].x - p[0], graph.nodes[id].y - p[1]);
  // Über welche Kante kommt man an Knoten `node` an? Die, deren Abschnitt den Punkten kurz davor am nächsten liegt.
  const arrivingEdge = (node, i) => {
    const back = xy[Math.max(0, i - 3)];
    let best = -1, bd = 20;
    for (const e of edges) {
      if (e.to !== node) continue;
      const d = segDist(segs[e.seg], back);
      if (d < bd) { bd = d; best = e.id; }
    }
    return best;
  };
  // Passende Plätze (in Gehdistanz) mit ihrem Abschnitt – der Start richtet sich nach dem ersten echten Platz,
  // nicht nach dem Abschnitt (Quai-Abschnitte zwischen zwei Kreuzungen können mehrere hundert Meter lang sein).
  // Der Start richtet sich nach Plätzen in bequemer Gehdistanz (max. ENTRY_WALK) – sonst würde ein grösserer
  // Fussweg den Start weit vom Ziel weg verschieben und die Runde dort draussen enden (weniger Chance statt mehr).
  const entryWalk = Math.min(opts.maxWalk, ENTRY_WALK);
  const spotPts = hot.flatMap(s => s.val.spots
    .filter(sp => haversine(sp.lon, sp.lat, dest.lon, dest.lat) <= entryWalk)
    .map(sp => { const [x, y] = proj.toXY(sp.lon, sp.lat); return { x, y, s }; }));
  for (let i = 0; i < pts.length; i++) {
    const toDest = haversine(pts[i][0], pts[i][1], dest.lon, dest.lat);
    if (toDest > (graph.radius || 750) - 30) continue;
    const near = spotPts.find(p => Math.hypot(p.x - xy[i][0], p.y - xy[i][1]) < 20 && segDist(p.s, xy[i]) < 12);
    if (near) {
      const hit = near.s;
      // Fahrtrichtung im Abschnitt: hinten = Knoten weiter weg vom Punkt kurz danach
      const aheadPt = xy[Math.min(xy.length - 1, i + 3)];
      const behind = nodeDist(hit.a, aheadPt) > nodeDist(hit.b, aheadPt) ? hit.a : hit.b;
      const ahead = behind === hit.a ? hit.b : hit.a;
      if (nodeDist(behind, xy[i]) <= 120) {
        return { node: behind, edge: arrivingEdge(behind, i), reason: 'spots', name: hit.name || '', distToDest: toDest };
      }
      // Kreuzung liegt weit zurück: Runde erst am nächsten Knoten beginnen, man kommt über diesen Abschnitt an
      const e = edges.find(x => x.seg === hit.id && x.to === ahead);
      return { node: ahead, edge: e ? e.id : arrivingEdge(ahead, i), reason: 'spots', name: hit.name || '', distToDest: toDest };
    }
    if (toDest <= entryWalk) {
      let node = -1, bd = Infinity;
      for (const n of graph.nodes) { if (!graph.out[n.id].length) continue; const d = nodeDist(n.id, xy[i]); if (d < bd) { bd = d; node = n.id; } }
      return node >= 0 ? { node, edge: arrivingEdge(node, i), reason: 'walk', name: '', distToDest: toDest } : null;
    }
  }
  return null;
}

/**
 * Ungünstigster Fall ab Start der Suchrunde bis zu Fuss am Ziel (Sekunden) – für "Wann muss ich losfahren?".
 * Mit Parkhaus: ganze Runde ohne Erfolg, dann ins Parkhaus -> garantiert. Ohne Parkhaus: Reserve für zwei Runden, keine Garantie.
 */
export function worstCase(graph, loop, garage, startNode) {
  const hasLoop = loop && loop.route.length;
  const street = hasLoop ? loop.driveTime + PARK_STREET + loop.maxWalk / WALK_SPEED : 0;
  if (garage) {
    const node = graph.nodes[hasLoop ? loop.endNode : startNode];
    const viaGarage = (hasLoop ? loop.driveTime : 0) + garageTime(node, garage);
    return { secs: Math.max(street, viaGarage), guaranteed: true, search: hasLoop ? loop.driveTime : 0, garage: garageTime(node, garage) };
  }
  if (!hasLoop) return null;
  return { secs: 2 * loop.driveTime + PARK_STREET + loop.maxWalk / WALK_SPEED, guaranteed: false, search: 2 * loop.driveTime, rounds: 2 };
}
