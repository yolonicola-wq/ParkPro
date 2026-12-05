// ParkPro – Planer-Sweep: viele Ziele × Anfahrten × Einstellungen. Öffnen: http://localhost:8080/sweep.html
// Prüft Plausibilität (mehr Fussweg -> nicht weniger Chance, Runde lückenlos, Fussweg ≤ Maximum, ...) und listet Auffälligkeiten.
import { streetPrice, garagePrice, loadTariffZones, isHighTariff, loadParking, loadQuartiere, quartierFactors, spotsWithin, loadGarages, loadGarageInfo, loadManualGarageInfo } from '../js/data.js';
import { loadStreetGraph, snapSpots, nearestNode } from '../js/streets.js';
import { evaluateSegments, planSearchLoop, rankGarages, findEntry, worstCase } from '../js/planner.js';
import { osrmRoute } from '../js/nav.js';

const out = document.getElementById('out');
const log = (t, cls = '') => { const li = document.createElement('li'); li.textContent = t; if (cls) li.className = cls; out.append(li); };
const issues = [];
const issue = (t) => { issues.push(t); log('✗ ' + t, 'bad'); };

const DESTS = [
  ['Hofwiesenstr. 378 (Oerlikon)', 8.5440, 47.4085], ['Freiestrasse (Hochschulen)', 8.5530, 47.3730],
  ['General-Guisan-Quai 22', 8.5363, 47.3647], ['Kanzleistrasse 214', 8.5205, 47.3800],
  ['Selnau', 8.5317, 47.3713], ['Seefeld', 8.5525, 47.3570], ['Wiedikon', 8.5180, 47.3700], ['Altstetten', 8.4880, 47.3910],
];
const ORIGINS = [['HB', 8.5402, 47.3779], ['Witikon', 8.5940, 47.3580], ['Höngg', 8.4990, 47.4030]];
const WALKS = [200, 300, 400, 500, 650, 800];

await loadTariffZones();
const [spots, garages, info, manual] = await Promise.all([loadParking(), loadGarages(), loadGarageInfo().catch(() => ({})), loadManualGarageInfo()]);
for (const s of spots) if (s.cat === 2) s.high = isHighTariff(s.lon, s.lat);
await loadQuartiere(spots);
for (const g of garages) { const p = g.pls ? info[g.pls] : null; g.info = p && (p.tarife?.length || p.stundenpreis) ? p : (manual[g.name] ? { ...(p || {}), ...manual[g.name] } : p || null); }
const qf = quartierFactors(new Date(2026, 11, 7, 10));

for (const [dname, lon, lat] of DESTS) {
  const dest = { lon, lat };
  const graph = await loadStreetGraph(lon, lat, 1250); graph.radius = 1250;
  snapSpots(graph, spotsWithin(spots, lon, lat, 1300));
  const h = document.createElement('h2'); h.textContent = dname; out.append(h);
  for (const [oname, olon, olat] of ORIGINS) {
    let appr = null;
    try { appr = await osrmRoute({ lon: olon, lat: olat }, dest); } catch { issue(`${dname} ab ${oname}: keine Anfahrt (OSRM)`); }
    for (const garage of [true, false]) for (const sure of [false, true]) {
      if (sure && garage) continue;
      for (const duration of [30, 60, 180]) {
        const row = [];
        let prev = null;
        for (const mw of WALKS) {
          const opts = { cats: [0, 1, 2], duration, maxWalk: sure ? Math.max(mw, 700) : mw, allowGarage: garage && !sure, sure, preferFree: false, pressure: 'hoch',
            garagePenalty: 420, qFactors: qf, streetPrice, priceOf: (g) => garagePrice(g.info, duration) };
          const n = evaluateSegments(graph, dest, opts);
          const planB = opts.allowGarage ? rankGarages(garages, null, dest, opts).filter(g => !g.full)[0] : null;
          const entry = appr ? findEntry(graph, appr.coords, dest, opts) : null;
          const start = entry ? entry.node : nearestNode(graph, lon, lat);
          if (!n) { row.push(`${mw}: –`); continue; }
          const r = planSearchLoop(graph, start, { ...opts, startEdge: entry?.edge >= 0 ? entry.edge : undefined }, planB);
          r.start = start;
          const tag = `${dname} ab ${oname}, ${duration} min, ${garage ? 'mit' : 'ohne'} Parkhaus${sure ? ', sicher' : ''}, Fussweg ${mw}`;
          const E = graph.edges;
          for (let i = 1; i < r.route.length; i++) {
            if (E[r.route[i - 1]].to !== E[r.route[i]].from) { issue(`${tag}: Runde nicht lückenlos`); break; }
            if (!graph.turnAllowed(r.route[i - 1], r.route[i])) { issue(`${tag}: verbotene Abbiegung`); break; }
          }
          if (r.maxWalk > opts.maxWalk + 1) issue(`${tag}: Fussweg ${Math.round(r.maxWalk)} > ${opts.maxWalk}`);
          if (entry && entry.distToDest > Math.min(opts.maxWalk, 300) + 80 && entry.reason === 'walk') issue(`${tag}: Start ${Math.round(entry.distToDest)} m vom Ziel`);
          if (r.route.length && r.dist < 150 && r.pFound < 0.2) issue(`${tag}: Mini-Runde ${Math.round(r.dist)} m, ${Math.round(r.pFound * 100)} %`);
          if (!Number.isFinite(r.expectedTotal) || !Number.isFinite(r.expFree)) issue(`${tag}: Werte nicht endlich`);
          const wc = worstCase(graph, r, planB, start);
          if (wc && (!Number.isFinite(wc.secs) || wc.secs <= 0)) issue(`${tag}: Worst-Case ungültig`);
          if (!sure && prev && r.pFound < prev.pFound - 0.04) issue(`${tag}: Chance sinkt ${Math.round(prev.pFound * 100)} → ${Math.round(r.pFound * 100)} % (Runde ${Math.round(prev.dist)} → ${Math.round(r.dist)} m)`);
          prev = r;
          row.push(`${mw}: ${Math.round(r.pFound * 100)}% ${Math.round(r.dist)}m`);
          if (sure) break;
        }
        log(`${oname} · ${duration} min · ${garage ? 'P' : '–'}${sure ? ' sicher' : ''} | ${row.join(' | ')}`);
      }
    }
  }
}
document.getElementById('sum').textContent = `${issues.length} Auffälligkeiten`;
window.sweepResult = issues;
