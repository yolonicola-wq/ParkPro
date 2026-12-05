// Navigation in ParkPro: Anfahrt (OSRM) + Suchrunde (eigener Graph), GPS-Verfolgung,
// Abbiegehinweise mit Sprachausgabe, "Parkiert"-Knopf, Plan B und erweiterte Runde.
import { haversine, makeProjection, pointSegDist } from './geo.js';
import { icon as svg } from './icons.js';
import { setParked, deadline, fmtClock } from './car.js';

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const AUTO_EXTEND_S = 10;    // s: so lange wartet die App am Rundenende, dann startet die erweiterte Runde von selbst

const OSRM = [
  'https://routing.openstreetmap.de/routed-car/route/v1/driving',
  'https://router.project-osrm.org/route/v1/driving',
];
const OSRM_FOOT = 'https://routing.openstreetmap.de/routed-foot/route/v1/foot';
/** Fussweg (OSRM Fuss-Profil): {coords, dist, dur} */
export async function footRoute(from, to) {
  const res = await fetch(`${OSRM_FOOT}/${from.lon},${from.lat};${to.lon},${to.lat}?overview=full&geometries=geojson`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Routing ${res.status}`);
  const r = (await res.json()).routes?.[0];
  if (!r) throw new Error('Kein Fussweg gefunden');
  return { coords: r.geometry.coordinates, dist: r.distance, dur: r.distance / 1.3 }; // eigene Gehgeschwindigkeit wie überall in der App
}
const OFF_ROUTE_M = 45;      // weiter weg = von der Route abgekommen
const OFF_ROUTE_FIXES = 3;   // so viele GPS-Punkte in Folge, dann neu berechnen
const ANNOUNCE_FAR = 150;    // m: "In 150 Metern rechts …"
const ANNOUNCE_NOW = 35;     // m: "Jetzt rechts …"

// ------------------------------------------------------------------ Texte
const MOD = {
  left: ['links', 'left'], right: ['rechts', 'right'], 'slight left': ['leicht links', 'slight-left'], 'slight right': ['leicht rechts', 'slight-right'],
  'sharp left': ['scharf links', 'sharp-left'], 'sharp right': ['scharf rechts', 'sharp-right'], straight: ['geradeaus', 'straight'], uturn: ['wenden', 'uturn'],
};

function osrmManeuver(step) {
  const m = step.maneuver;
  const name = step.name || step.ref || '';
  const [dir, icon] = MOD[m.modifier] || ['geradeaus', 'straight'];
  const into = name ? ` in ${name}` : '';
  switch (m.type) {
    case 'depart': return { text: `Losfahren${name ? ` auf ${name}` : ''}`, icon: 'straight', silent: true };
    case 'arrive': return null;
    case 'roundabout': case 'rotary': case 'roundabout turn':
      return { text: `Im Kreisel ${m.exit || 1}. Ausfahrt${name ? ` – ${name}` : ''}`, icon: 'roundabout' };
    case 'new name': case 'continue':
      if (!m.modifier || m.modifier === 'straight') return name ? { text: `Weiter auf ${name}`, icon: 'straight', silent: true } : null;
      return { text: `${cap(dir)} halten${into}`, icon };
    case 'fork': return { text: `An der Gabelung ${dir}${into}`, icon };
    case 'end of road': return { text: `Am Strassenende ${dir}${into}`, icon };
    case 'merge': return { text: `Einfädeln${into}`, icon };
    default:
      if (m.modifier === 'straight') return { text: `Geradeaus${into}`, icon };
      if (m.modifier === 'uturn') return { text: 'Wenden', icon };
      return { text: `${cap(dir)} abbiegen${into}`, icon };
  }
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function bearing([lon1, lat1], [lon2, lat2]) {
  const x = (lon2 - lon1) * Math.cos(((lat1 + lat2) / 2) * Math.PI / 180);
  const y = lat2 - lat1;
  return (Math.atan2(x, y) * 180 / Math.PI + 360) % 360;
}
const angleDiff = (a, b) => ((b - a + 540) % 360) - 180; // >0 = rechts

// ------------------------------------------------------------------ Routenteile
/** Anfahrt über OSRM. Liefert {coords, maneuvers:[{idx, text, icon}], dist}. */
export async function osrmRoute(from, to) {
  let lastErr;
  for (const base of OSRM) {
    try {
      const url = `${base}/${from.lon},${from.lat};${to.lon},${to.lat}?overview=full&geometries=geojson&steps=true`;
      const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
      if (!res.ok) throw new Error(`Routing ${res.status}`);
      const j = await res.json();
      const r = j.routes?.[0];
      if (!r) throw new Error('Keine Route gefunden');
      const coords = r.geometry.coordinates;
      const maneuvers = [];
      let searchFrom = 0;
      for (const step of r.legs[0].steps) {
        const loc = step.maneuver.location;
        let idx = searchFrom, bd = Infinity;
        for (let i = searchFrom; i < coords.length; i++) {
          const d = Math.abs(coords[i][0] - loc[0]) + Math.abs(coords[i][1] - loc[1]);
          if (d < bd) { bd = d; idx = i; }
          if (d === 0) break;
        }
        searchFrom = idx;
        const m = osrmManeuver(step);
        if (m) maneuvers.push({ idx, ...m });
      }
      return { coords, maneuvers, dist: r.distance, dur: r.duration };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('Routing nicht erreichbar');
}

/** Suchrunde aus dem eigenen Graphen inkl. Abbiegehinweise. */
export function loopPart(graph, route) {
  const { edges, segs, out } = graph;
  const coordsOf = (eid) => { const e = edges[eid]; const c = segs[e.seg].coords; return e.reverse ? [...c].reverse() : c; };
  const coords = [];
  const startIdx = [];
  for (const eid of route) {
    const part = coordsOf(eid);
    startIdx.push(Math.max(0, coords.length - 1));
    for (const p of part) {
      const last = coords[coords.length - 1];
      if (!last || last[0] !== p[0] || last[1] !== p[1]) coords.push(p);
    }
  }
  const maneuvers = [{ idx: 0, text: 'Suchrunde beginnt – Augen offen für freie Plätze', icon: 'search' }];
  for (let i = 1; i < route.length; i++) {
    const a = coordsOf(route[i - 1]), b = coordsOf(route[i]);
    const ePrev = edges[route[i - 1]], eCur = edges[route[i]];
    const inB = bearing(a[a.length - 2], a[a.length - 1]);
    const outB = bearing(b[0], b[1]);
    const d = angleDiff(inB, outB);
    const name = segs[eCur.seg].name, prevName = segs[ePrev.seg].name;
    const into = name ? ` in ${name}` : '';
    let m = null;
    if (eCur.seg === ePrev.seg || Math.abs(d) > 155) m = { text: 'Wenden', icon: 'uturn' };
    else if (Math.abs(d) >= 35) {
      const side = d > 0 ? 'rechts' : 'links';
      const dirKey = d > 0 ? 'right' : 'left';
      const sharp = Math.abs(d) > 125, slight = Math.abs(d) < 60;
      const kind = slight ? `Leicht ${side}` : sharp ? `Scharf ${side}` : cap(side);
      const icon = slight ? `slight-${dirKey}` : sharp ? `sharp-${dirKey}` : dirKey;
      m = { text: `${kind} abbiegen${into}`, icon };
    } else if (out[ePrev.to].length > 1 && name && name !== prevName) {
      m = { text: `Geradeaus weiter${into}`, icon: 'straight' };
    }
    if (m) maneuvers.push({ idx: startIdx[i], ...m });
  }
  maneuvers.push({ idx: coords.length - 1, text: 'Ende der Suchrunde', icon: 'flag', end: true });
  return { coords, maneuvers };
}

/** Teile (Anfahrt, Runde, …) zu einem Pfad zusammensetzen. */
function buildPath(parts, proj) {
  const coords = [], cum = [], xy = [], maneuvers = [], ranges = [];
  for (const part of parts) {
    const offset = coords.length ? coords.length - 1 : 0;
    const startLen = cum.length ? cum[cum.length - 1] : 0;
    part.coords.forEach((c, i) => {
      if (i === 0 && coords.length) return; // Übergangspunkt nicht doppelt
      const prev = coords[coords.length - 1];
      cum.push(prev ? cum[cum.length - 1] + haversine(prev[0], prev[1], c[0], c[1]) : 0);
      coords.push(c);
      xy.push(proj.toXY(c[0], c[1]));
    });
    // Punkt i des Teils liegt global bei offset + i (der erste Punkt fällt mit dem letzten des vorherigen Teils zusammen)
    for (const m of part.maneuvers) maneuvers.push({ ...m, kind: part.kind, at: cum[Math.min(offset + m.idx, cum.length - 1)] });
    ranges.push({ kind: part.kind, from: startLen, to: cum[cum.length - 1], segs: part.segs });
  }
  return { coords, cum, xy, maneuvers, ranges, total: cum[cum.length - 1] || 0 };
}

// ------------------------------------------------------------------ Navigation
/**
 * ctx: {
 *   map, dest, loop, graph, planB, planC, simulate,
 *   replanLoop(pos, {extraWalk, exclude}) -> Promise<{loop, graph}>   neue Runde ab Position
 *   onExit()                                                            Navigation beendet
 *   spotAt(pos) -> spot|null                                            nächster Parkplatz (für Hinweis nach dem Parkieren)
 * }
 */
export function startNavigation(ctx) {
  const { map, dest } = ctx;
  const proj = makeProjection(dest.lon, dest.lat);
  const $ = (id) => document.getElementById(id);
  const el = { root: $('nav'), arrow: $('navArrow'), dist: $('navDist'), text: $('navText'), info: $('navInfo'), sheet: $('navSheet') };

  const s = {
    path: null, along: 0, offCount: 0, pos: null, heading: 0, busy: false,
    announced: new Map(), driven: new Set(), extraWalk: 0, mode: 'loop', stopped: false, follow: true,
    muted: readMuted(), watchId: null, simTimer: null, wakeLock: null, loop: ctx.loop, graph: ctx.graph,
  };

  document.body.classList.add('navigating');
  el.root.hidden = false;
  el.sheet.hidden = true;
  el.arrow.dataset.icon = '';
  const renderMute = () => {
    $('navMute').innerHTML = svg(s.muted ? 'volume-x' : 'volume', 22);
    $('navMute').setAttribute('aria-label', s.muted ? 'Sprachansagen an' : 'Sprachansagen aus');
  };
  renderMute();
  $('navParked').innerHTML = `${svg('check', 22)} Parkiert`;
  $('navPlanB').innerHTML = `<span class="pbadge" aria-hidden="true">P</span> Plan B`;
  $('navPlanB').style.display = ctx.garageOnly ? 'none' : ''; // schon unterwegs zum Parkhaus
  layoutBottom();
  $('navStop').innerHTML = svg('x', 24);
  // Nur "Beenden" sichtbar (Anfahrt, noch nicht am Ziel): eine schlanke Zeile "Ziel · Distanz  ✕" statt eines leeren Blocks.
  // Kommen "Parkiert" oder "Plan B" dazu, wächst die Leiste auf zwei Zeilen.
  function layoutBottom() {
    const shown = (id) => $(id).style.display !== 'none';
    const bar = document.querySelector('.nav-bottom');
    bar.classList.toggle('solo', !shown('navParked') && !shown('navPlanB'));
    requestAnimationFrame(() => document.documentElement.style.setProperty('--nav-bottom-h', `${bar.offsetHeight || 124}px`));
  }
  // Testfahrt: Tempo auf dem Handy umschaltbar (1× / 4× / 8×)
  s.simSpeed = ctx.simSpeed || 1;
  $('navSim').hidden = !ctx.simulate;
  const renderSim = () => {
    $('navSim').innerHTML = `${svg('fast-forward', 18)}${s.simSpeed}×`;
    $('navSim').setAttribute('aria-label', `Testfahrt-Tempo ${s.simSpeed}-fach, tippen zum Ändern`);
  };
  renderSim();
  $('navSim').onclick = () => {
    s.simSpeed = s.simSpeed === 1 ? 4 : s.simSpeed === 4 ? 8 : 1;
    renderSim();
  };

  const puckEl = document.createElement('div');
  puckEl.className = 'puck';
  const puck = new maplibregl.Marker({ element: puckEl, rotationAlignment: 'map', pitchAlignment: 'map' });

  // ---------- Kartenebenen (Quellen legt app.js an; ctx.setData überlebt einen Wechsel hell/dunkel)
  function showPath() {
    const approach = s.path.ranges.filter(r => r.kind !== 'loop');
    const feats = approach.map(r => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: slice(r.from, r.to) }, properties: {} }));
    ctx.setData('nav-approach', { type: 'FeatureCollection', features: feats });
    const lr = s.path.ranges.find(r => r.kind === 'loop');
    ctx.setData('route', lr ? { type: 'Feature', geometry: { type: 'LineString', coordinates: slice(lr.from, lr.to) }, properties: {} } : emptyFc());
  }
  function slice(from, to) {
    const { coords, cum } = s.path;
    return coords.filter((_, i) => cum[i] >= from - 0.5 && cum[i] <= to + 0.5);
  }

  // ---------- Route aufbauen
  async function setRoute(parts, mode) {
    s.path = buildPath(parts, proj);
    s.along = 0; s.offCount = 0; s.announced.clear(); s.mode = mode;
    showPath();
    update();
  }

  async function buildInitial(origin) {
    if (ctx.garageOnly) { // Parkhaus direkt als Ziel gewählt (statt Suchrunde)
      status('Berechne Weg zum Parkhaus …');
      const from = origin || { lon: ctx.dest.lon, lat: ctx.dest.lat };
      try {
        const a = await osrmRoute(from, ctx.planB);
        await setRoute([{ kind: 'garage', coords: a.coords, maneuvers: a.maneuvers }], 'garage');
        speak(`Navigation gestartet. Ich führe dich zum Parkhaus ${ctx.planB.name}.`);
      } catch {
        status('Routing nicht erreichbar – bitte später nochmals versuchen', 5000);
        stop();
      }
      return;
    }
    const loopP = loopPart(s.graph, s.loop.route);
    const parts = [];
    const start = loopP.coords[0];
    // Anfahrt = die echte Route Standort → Ziel bis zum Start der Runde. So geht die Runde in derselben
    // Richtung weiter, in der man ohnehin fährt (kein Umweg/Kreis, um den Startpunkt "richtig herum" zu erreichen).
    const ap = ctx.approach;
    if (ap && origin && haversine(origin.lon, origin.lat, ap.coords[0][0], ap.coords[0][1]) < 300) {
      const idx = ap.coords.findIndex(c => haversine(c[0], c[1], start[0], start[1]) < 25);
      if (idx > 0) parts.push({ kind: 'approach', coords: [...ap.coords.slice(0, idx + 1), start], maneuvers: ap.maneuvers.filter(m => m.idx < idx) });
    }
    if (!parts.length && origin && haversine(origin.lon, origin.lat, start[0], start[1]) > 60) {
      status('Berechne Anfahrt …');
      try {
        const a = await osrmRoute(origin, { lon: start[0], lat: start[1] });
        parts.push({ kind: 'approach', coords: a.coords, maneuvers: a.maneuvers });
      } catch {
        status('Anfahrt nicht verfügbar – fahre zum grünen Startpunkt');
      }
    }
    parts.push({ kind: 'loop', coords: loopP.coords, maneuvers: loopP.maneuvers, segs: s.loop.route.map(eid => s.graph.edges[eid].seg) });
    await setRoute(parts, 'loop');
    speak(parts[0].kind === 'approach' ? 'Navigation gestartet. Ich führe dich zur Suchrunde.' : 'Suchrunde gestartet. Augen offen für freie Plätze.');
  }

  // ---------- Position verarbeiten
  function onPosition(pos, headingHint) {
    if (s.stopped || !s.path) return;
    const prev = s.pos;
    s.pos = pos;
    const [px, py] = proj.toXY(pos.lon, pos.lat);
    // auf die Route projizieren, nur nach vorne (mit etwas Toleranz)
    const { xy, cum } = s.path;
    let best = { d: Infinity, along: s.along };
    for (let k = 1; k < xy.length; k++) {
      if (cum[k] < s.along - 40) continue;
      if (cum[k - 1] > s.along + 400) break;
      const r = pointSegDist(px, py, xy[k - 1][0], xy[k - 1][1], xy[k][0], xy[k][1]);
      if (r.d < best.d) best = { d: r.d, along: cum[k - 1] + r.t * (cum[k] - cum[k - 1]) };
    }
    if (best.d > OFF_ROUTE_M) {
      s.offCount++;
      if (s.offCount >= OFF_ROUTE_FIXES) reroute();
    } else {
      s.offCount = 0;
      s.along = Math.max(s.along, best.along);
    }
    // gefahrene Abschnitte merken (für die erweiterte Runde)
    for (const r of s.path.ranges) if (r.kind === 'loop' && r.segs && s.along > r.from) markDriven(r);
    // Richtung
    if (headingHint != null && !Number.isNaN(headingHint)) s.heading = headingHint;
    else if (prev && haversine(prev.lon, prev.lat, pos.lon, pos.lat) > 3) s.heading = bearing([prev.lon, prev.lat], [pos.lon, pos.lat]);
    puck.setLngLat([pos.lon, pos.lat]).setRotation(s.heading).addTo(map);
    if (s.follow) followCam(900);
    update();
  }

  // ---------- Kamera: folgt dem Auto, bis man die Karte selbst verschiebt (dann Knopf "Zentrieren", wie bei Google Maps)
  function followCam(duration) {
    if (!s.pos) return;
    const cam = { center: [s.pos.lon, s.pos.lat], bearing: s.heading, zoom: Math.max(16, Math.min(18, map.getZoom())), pitch: 50, padding: { top: 120, bottom: 260, left: 0, right: 0 } };
    if (reduceMotion.matches || !duration) map.jumpTo(cam); else map.easeTo({ ...cam, duration });
  }
  function setFollow(on) {
    s.follow = on;
    $('navRecenter').hidden = on;
    if (on) followCam(600);
  }
  const onUserMove = (e) => { if (e.originalEvent && !s.stopped) setFollow(false); };
  map.on('dragstart', onUserMove);
  map.on('rotatestart', onUserMove);
  map.on('pitchstart', onUserMove);
  $('navRecenter').innerHTML = `${svg('navigate', 18)} Zentrieren`;
  $('navRecenter').onclick = () => setFollow(true);
  $('navRecenter').hidden = true;

  function markDriven(range) {
    // grob: alle Segmente der Runde, deren Anteil schon passiert ist
    const n = range.segs.length;
    const frac = Math.min(1, (s.along - range.from) / Math.max(1, range.to - range.from));
    for (let i = 0; i < Math.floor(frac * n); i++) s.driven.add(range.segs[i]);
  }

  function update() {
    if (!s.path) return;
    const next = s.path.maneuvers.find(m => m.at > s.along + 8);
    const remaining = s.path.total - s.along;
    if (!next || remaining < 15) { arrived(); return; }
    const d = next.at - s.along;
    if (el.arrow.dataset.icon !== next.icon) { el.arrow.innerHTML = svg(next.icon, 48); el.arrow.dataset.icon = next.icon; }
    el.dist.textContent = fmtNav(d);
    if (el.text.textContent !== next.text) el.text.textContent = next.text; // nur bei Änderung -> VoiceOver liest neue Anweisung vor
    const kind = s.path.ranges.find(r => s.along >= r.from - 1 && s.along <= r.to + 1)?.kind || s.mode;
    el.info.textContent = kind === 'approach' ? `Anfahrt · noch ${fmtNav(s.path.ranges[0].to - s.along)} bis zur Suchrunde`
      : kind === 'garage' ? `Zum Parkhaus ${ctx.planB?.name || ''} · noch ${fmtNav(remaining)}`
      : `Suchrunde · noch ${fmtNav(remaining)}`;
    // "Parkiert" erst zeigen, wenn man parkieren kann: auf der Suchrunde, kurz davor oder kurz vor dem Parkhaus
    if (kind === 'loop' && !s.loopStart) s.loopStart = Date.now(); // ab hier wird gesucht (fürs Lernen)
    const near = kind === 'loop' || (kind === 'approach' && s.path.ranges[0].to - s.along < 150) || (kind === 'garage' && remaining < 250);
    if (near !== s.showParked) {
      s.showParked = near;
      $('navParked').style.display = near ? '' : 'none';
      layoutBottom();
    }
    // Ansagen
    const key = `${next.at}`;
    const done = s.announced.get(key) || 0;
    if (!next.silent) {
      if (done < 1 && d <= ANNOUNCE_FAR && d > ANNOUNCE_NOW + 20) { speak(`In ${roundSpeak(d)} Metern ${lowerFirst(next.text)}`); buzz([60]); s.announced.set(key, 1); }
      else if (done < 2 && d <= ANNOUNCE_NOW) { speak(next.end ? next.text : `Jetzt ${lowerFirst(next.text)}`); buzz([90, 70, 90]); s.announced.set(key, 2); }
    }
  }

  async function reroute() {
    if (s.busy || !s.pos) return;
    s.busy = true; s.offCount = 0;
    try {
      const kind = s.path.ranges.find(r => s.along >= r.from - 1 && s.along <= r.to + 1)?.kind;
      if (kind === 'loop') {
        speak('Neue Suchrunde wird berechnet');
        const r = await ctx.replanLoop(s.pos, { extraWalk: s.extraWalk, exclude: s.driven });
        if (r?.loop?.route.length) { s.loop = r.loop; s.graph = r.graph; await buildFromLoop(); }
      } else {
        const target = s.mode === 'garage' ? ctx.planB : (() => { const lr = s.path.ranges.find(x => x.kind === 'loop'); const c = lr && slice(lr.from, lr.to)[0]; return c && { lon: c[0], lat: c[1] }; })();
        if (target) {
          speak('Route wird neu berechnet');
          const a = await osrmRoute(s.pos, target);
          const parts = [{ kind: s.mode === 'garage' ? 'garage' : 'approach', coords: a.coords, maneuvers: a.maneuvers }];
          if (s.mode !== 'garage') {
            const lp = loopPart(s.graph, s.loop.route);
            parts.push({ kind: 'loop', coords: lp.coords, maneuvers: lp.maneuvers, segs: s.loop.route.map(eid => s.graph.edges[eid].seg) });
          }
          await setRoute(parts, s.mode);
        }
      }
    } catch { /* bei Fehler auf der alten Route bleiben */ }
    s.busy = false;
  }

  async function buildFromLoop() {
    const lp = loopPart(s.graph, s.loop.route);
    await setRoute([{ kind: 'loop', coords: lp.coords, maneuvers: lp.maneuvers, segs: s.loop.route.map(eid => s.graph.edges[eid].seg) }], 'loop');
  }

  // ---------- Ende der Route
  function arrived() {
    if (!el.sheet.hidden) return;
    if (s.mode === 'garage') {
      speak(`Du bist beim Parkhaus ${ctx.planB?.name || ''}`);
      showSheet(`<span class="pbadge" aria-hidden="true">P</span> Parkhaus ${esc(ctx.planB?.name || '')} erreicht`, `<button class="btn primary big" data-act="parked">${svg('check', 22)} Parkiert</button><button class="btn" data-act="stop">Beenden</button>`);
      return;
    }
    // Während der Fahrt möglichst nichts antippen müssen: die erweiterte Runde startet nach kurzer Zeit von selbst.
    speak(`Suchrunde beendet. In ${AUTO_EXTEND_S} Sekunden startet die erweiterte Runde.`);
    showSheet(`${svg('flag', 22)} Runde fertig – kein Platz gefunden?`, `
      <button class="btn primary big" data-act="extend">${svg('refresh', 22)} Erweiterte Runde <span class="countdown" id="navCountdown">${AUTO_EXTEND_S}</span></button>
      ${ctx.planB ? `<button class="btn big" data-act="planB"><span class="pbadge" aria-hidden="true">P</span> Plan B: ${esc(ctx.planB.name)}${ctx.planB.live?.free != null ? ` (${ctx.planB.live.free} frei)` : ''}</button>` : ''}
      <button class="btn" data-act="parked">${svg('check', 20)} Doch parkiert</button>`);
    let left = AUTO_EXTEND_S;
    s.countdown = setInterval(() => {
      left--;
      const c = document.getElementById('navCountdown');
      if (c) c.textContent = left;
      if (left <= 0) { clearCountdown(); extend(); }
    }, 1000);
  }
  function clearCountdown() { clearInterval(s.countdown); s.countdown = null; }

  function showSheet(title, buttons) {
    clearCountdown();
    el.sheet.innerHTML = `<h3>${title}</h3><div class="nav-sheet-actions">${buttons}</div>`;
    el.sheet.hidden = false;
    el.sheet.querySelector('button, a')?.focus({ preventScroll: true });
  }

  // Beenden nur mit Bestätigung (der Knopf liegt neben "Plan B" – Fehlgriff beim Fahren vermeiden)
  function confirmStop() {
    showSheet('Navigation beenden?', `
      <button class="btn big" data-act="stop" style="color:var(--bad)">${svg('x', 22)} Beenden</button>
      <button class="btn primary big" data-act="resume">Weiterfahren</button>`);
  }

  async function extend() {
    clearCountdown();
    el.sheet.hidden = true;
    s.extraWalk += 150;
    s.failedFirst = true; // erste Runde hat nicht gereicht
    status('Berechne erweiterte Runde …');
    try {
      const r = await ctx.replanLoop(s.pos || lastCoord(), { extraWalk: s.extraWalk, exclude: s.driven });
      if (!r?.loop?.route.length) throw new Error('keine weiteren Strassen');
      s.loop = r.loop; s.graph = r.graph;
      await buildFromLoop();
      speak(`Erweiterte Runde mit ${r.loop.spotsPassed} weiteren Plätzen.`);
      status(`Erweiterte Runde: +${r.loop.spotsPassed} Plätze, Fussweg bis ${fmtNav(r.loop.maxWalk)}`, 4000);
    } catch {
      status('Keine weiteren passenden Strassen in der Nähe – nimm das Parkhaus', 5000);
      if (ctx.planB) goPlanB();
    }
  }

  async function goPlanB() {
    if (ctx.loop) s.failedFirst = true;
    clearCountdown();
    el.sheet.hidden = true;
    if (!ctx.planB) return;
    status('Berechne Weg zum Parkhaus …');
    try {
      const from = s.pos || lastCoord();
      const a = await osrmRoute(from, ctx.planB);
      await setRoute([{ kind: 'garage', coords: a.coords, maneuvers: a.maneuvers }], 'garage');
      speak(`Plan B. Ich führe dich zum Parkhaus ${ctx.planB.name}.`);
      status(null);
    } catch {
      status('Routing nicht erreichbar – bitte nochmals versuchen', 4000);
    }
  }

  function parked() {
    const pos = s.pos || lastCoord();
    const walk = Math.round(haversine(pos.lon, pos.lat, dest.lon, dest.lat) * 1.25);
    const spot = s.mode === 'garage' ? null : ctx.spotAt?.(pos);
    let hint = '';
    const dot = (c) => `<span class="dot" style="--c:${c}" aria-hidden="true"></span>`;
    const rec = {
      lon: pos.lon, lat: pos.lat, time: Date.now(), dest,
      mode: s.mode === 'garage' ? 'garage' : 'street', garage: s.mode === 'garage' ? ctx.planB?.name : null,
      cat: spot?.cat ?? null, dauer: spot?.dauer || 0, planned: ctx.duration || 60,
    };
    const dl = deadline(rec);
    if (spot?.cat === 0) hint = `<p class="nav-hint">${dot('#2563eb')}Blaue Zone: Parkscheibe auf ${fmtClock(dl.disc)} stellen – gültig bis ${fmtClock(dl.until)}.</p>`;
    else if (spot?.cat === 2) hint = `<p class="nav-hint">${dot('#ea580c')}Gebührenpflichtig: an der Parkuhr oder per App bezahlen.</p>`;
    else if (spot?.cat === 1) hint = `<p class="nav-hint">${dot('#16a34a')}Weiss gratis${spot.dauer ? ` – max. ${fmtDur(spot.dauer)}` : ''}.</p>`;
    setParked(rec);
    s.didPark = true;
    // Lernen: hat die geplante Runde gereicht? (direkte Fahrt ins Parkhaus zählt nicht)
    if (ctx.loop && !ctx.simulate) ctx.onTrip?.({ found: s.mode !== 'garage' && !s.failedFirst, searchSecs: s.loopStart ? Math.round((Date.now() - s.loopStart) / 1000) : 0 });
    speak('Gut parkiert!');
    buzz([30, 60, 140]); // fühlbare Bestätigung
    const walkHtml = (m) => `<p class="walk-sum">${svg('walk', 20)}<b>${Math.max(1, Math.round(m / 1.3 / 60))} min</b><span>${Math.round(m / 10) * 10} m zu Fuss zum Ziel</span></p>`;
    showSheet(`${svg('check-circle', 24)} Parkiert`, `<div id="walkSum">${walkHtml(walk)}</div>${hint}
      <button class="btn primary big" data-act="stop">Fertig</button>`);
    stopTracking();
    // Oben statt Abbiegehinweis: Fussweg zum Ziel
    el.arrow.innerHTML = svg('walk', 44); el.arrow.dataset.icon = 'walk';
    el.dist.textContent = `${Math.round(walk / 10) * 10} m`; el.text.textContent = 'Zu Fuss zum Ziel';
    // Fussweg in der App zeigen (statt Google Maps): Linie auf der Karte, Karte darauf ausrichten
    footRoute(pos, dest).then(w => {
      if (s.stopped) return;
      // Suchrunde ausblenden – jetzt zählt nur noch der Fussweg
      ctx.setData('route', emptyFc()); ctx.setData('nav-approach', emptyFc()); ctx.setData('routeSpots', emptyFc());
      ctx.setData('walkRoute', { type: 'Feature', geometry: { type: 'LineString', coordinates: w.coords }, properties: {} });
      const sum = document.getElementById('walkSum'); if (sum) sum.innerHTML = walkHtml(w.dist);
      const lons = w.coords.map(c => c[0]), lats = w.coords.map(c => c[1]);
      el.dist.textContent = `${Math.round(w.dist / 10) * 10} m`;
      map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 }); // Navigations-Innenabstand würde sonst dazugezählt
      map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]],
        { padding: { top: (document.querySelector('.nav-top')?.offsetHeight || 110) + 40, bottom: (el.sheet.offsetHeight || 220) + 40, left: 50, right: 50 }, pitch: 0, bearing: 0, duration: 800, maxZoom: 17 });
    }).catch(() => { /* ohne Linie: Distanz steht trotzdem da */ });
  }

  el.sheet.onclick = (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'extend') extend();
    else if (act === 'planB') goPlanB();
    else if (act === 'parked') parked();
    else if (act === 'stop') stop();
    else if (act === 'resume') { el.sheet.hidden = true; update(); }
  };
  $('navParked').onclick = parked;
  $('navPlanB').onclick = () => { if (ctx.planB) goPlanB(); else status('Kein Parkhaus verfügbar', 3000); };
  $('navStop').onclick = confirmStop;
  $('navMute').onclick = () => {
    s.muted = !s.muted;
    renderMute();
    try { localStorage.setItem('parkpro.muted', s.muted ? '1' : '0'); } catch { /* egal */ }
    if (s.muted) speechSynthesis?.cancel();
  };

  // ---------- GPS / Simulation
  function startTracking() {
    if (ctx.simulate) {
      let along = 0;
      s.simTimer = setInterval(() => {
        if (!s.path || !el.sheet.hidden) return;
        const kind = s.path.ranges.find(r => along >= r.from && along <= r.to)?.kind;
        along = Math.min(s.path.total, Math.max(along, s.along) + (kind === 'loop' ? 5 : 9) * s.simSpeed); // m pro Takt (~18 / 32 km/h)
        const p = pointAt(along);
        onPosition({ lon: p[0], lat: p[1] }, p[2]);
      }, 1000);
      return;
    }
    if (!navigator.geolocation) { status('Kein GPS verfügbar', 4000); return; }
    s.watchId = navigator.geolocation.watchPosition(
      (p) => onPosition({ lon: p.coords.longitude, lat: p.coords.latitude }, p.coords.speed > 1.5 ? p.coords.heading : null),
      () => status('GPS-Signal fehlt', 3000),
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 });
  }
  function stopTracking() {
    if (s.watchId != null) navigator.geolocation.clearWatch(s.watchId);
    clearInterval(s.simTimer);
    s.watchId = null; s.simTimer = null;
  }
  function pointAt(along) {
    const { coords, cum } = s.path;
    let k = cum.findIndex(c => c >= along);
    if (k <= 0) k = 1;
    const t = (along - cum[k - 1]) / Math.max(0.01, cum[k] - cum[k - 1]);
    const a = coords[k - 1], b = coords[k];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, bearing(a, b)];
  }
  const lastCoord = () => { const c = s.path?.coords?.[0] || [dest.lon, dest.lat]; return { lon: c[0], lat: c[1] }; };

  // ---------- Bildschirm an lassen
  async function keepAwake() {
    try { s.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* nicht unterstützt */ }
  }
  const onVisible = () => { if (document.visibilityState === 'visible' && !s.stopped) keepAwake(); };
  document.addEventListener('visibilitychange', onVisible);

  // ---------- Sprache
  // Kurz vibrieren vor Abbiegungen: beim Suchen schaut man auf die Strasse, nicht aufs Handy (nicht bei Testfahrten)
  function buzz(pattern) {
    if (ctx.simulate || localStorage.getItem('parkpro.buzz') === '0') return;
    try { navigator.vibrate?.(pattern); } catch { /* nicht unterstützt */ }
  }

  function speak(text) {
    if (s.muted || !('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'de-CH';
    const v = speechSynthesis.getVoices().find(x => x.lang?.startsWith('de'));
    if (v) u.voice = v;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  }

  function stop() {
    s.stopped = true;
    map.off('dragstart', onUserMove); map.off('rotatestart', onUserMove); map.off('pitchstart', onUserMove);
    $('navRecenter').hidden = true;
    stopTracking();
    try { s.wakeLock?.release(); } catch { /* egal */ }
    document.removeEventListener('visibilitychange', onVisible);
    speechSynthesis?.cancel();
    puck.remove();
    clearCountdown();
    ctx.setData('nav-approach', emptyFc());
    ctx.setData('walkRoute', emptyFc());
    el.root.hidden = true;
    el.sheet.hidden = true;
    document.body.classList.remove('navigating');
    // Kamera-Innenabstand der Navigation zurücksetzen – sonst passt danach kein fitBounds mehr (bricht still ab)
    map.easeTo({ pitch: 0, bearing: 0, padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: 0 });
    ctx.onExit?.({ parked: !!s.didPark });
  }

  function status(msg, ms) { ctx.status?.(msg, ms); }

  // ---------- Los
  (async () => {
    keepAwake();
    let origin = null;
    if (ctx.simulate) {
      origin = ctx.simOrigin || null;
    } else {
      status('Bestimme Standort …');
      origin = await new Promise(res => navigator.geolocation
        ? navigator.geolocation.getCurrentPosition(p => res({ lon: p.coords.longitude, lat: p.coords.latitude }), () => res(null), { enableHighAccuracy: true, timeout: 10000 })
        : res(null));
      if (!origin) status('Kein Standort – starte direkt mit der Suchrunde', 3000);
    }
    await buildInitial(origin);
    if (s.stopped || !s.path) return; // z.B. Routing nicht erreichbar
    status(null);
    const first = s.path.coords[0];
    onPosition(origin || { lon: first[0], lat: first[1] });
    startTracking();
  })();

  return { stop, confirmStop };
}

// ------------------------------------------------------------------ Helfer
function emptyFc() { return { type: 'FeatureCollection', features: [] }; }
function fmtNav(m) { return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : m >= 200 ? `${Math.round(m / 50) * 50} m` : `${Math.max(0, Math.round(m / 10) * 10)} m`; }
function roundSpeak(m) { return m >= 100 ? Math.round(m / 50) * 50 : Math.round(m / 10) * 10; }
function lowerFirst(s) { return s.charAt(0).toLowerCase() + s.slice(1); }
function fmtDur(min) { return min < 60 ? `${min} min` : min % 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}` : `${min / 60} h`; }
function readMuted() { try { return localStorage.getItem('parkpro.muted') === '1'; } catch { return false; } }
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
