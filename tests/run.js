// ParkPro – Tests der Kernlogik. Öffnen: http://localhost:8080/test.html (läuft im Browser, kein Node nötig).
import { streetPrice, garagePrice, loadTariffZones, isHighTariff, loadParking, loadQuartiere, quartierFactors, spotsWithin } from '../js/data.js';
import { discTime, blueZoneUntil, deadline } from '../js/car.js';
import { loadStreetGraph, snapSpots, nearestNode } from '../js/streets.js';
import { evaluateSegments, planSearchLoop, PRESSURE, findEntry } from '../js/planner.js';
import { osrmRoute } from '../js/nav.js';
import { haversine } from '../js/geo.js';

const out = document.getElementById('out');
let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  ok ? pass++ : fail++;
  const li = document.createElement('li');
  li.className = ok ? 'ok' : 'bad';
  li.textContent = `${ok ? '✓' : '✗'} ${name}${!ok && detail ? ' — ' + detail : ''}`;
  out.appendChild(li);
}
const eq = (name, got, want) => check(name, Object.is(got, want) || got === want, `erwartet ${want}, erhalten ${got}`);
const section = (t) => { const h = document.createElement('h2'); h.textContent = t; out.appendChild(h); };
// Lokale Zeit: Montag 7.12.2026 (der 6.12.2026 ist ein Sonntag)
const at = (day, h, m = 0) => new Date(2026, 11, day, h, m);
const hm = (d) => `${d.getDate()}. ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

section('Strassengebühr (AS 551.330)');
eq('Hochtarif 30 min = 1.–', streetPrice(30, true), 1);
eq('Hochtarif 1 h = 3.–', streetPrice(60, true), 3);
eq('Hochtarif 2 h = 7.50', streetPrice(120, true), 7.5);
eq('Hochtarif 3 h = 9.50 (Kontrollgebühr läuft weiter)', streetPrice(180, true), 9.5);
eq('Normaltarif 1 h = 0.50', streetPrice(60, false), 0.5);
eq('Normaltarif 90 min = 1.–', streetPrice(90, false), 1);

section('Parkscheibe / Blaue Zone');
eq('Ankunft 10:05 → Scheibe 10:30', hm(discTime(at(7, 10, 5))), '7. 10:30');
eq('Ankunft 10:30 → Scheibe 10:30', hm(discTime(at(7, 10, 30))), '7. 10:30');
eq('Ankunft 10:45 → Scheibe 11:00', hm(discTime(at(7, 10, 45))), '7. 11:00');
const bz = (a) => hm(blueZoneUntil(a, discTime(a), 60));
eq('Mo 10:05 → bis 11:30', bz(at(7, 10, 5)), '7. 11:30');
eq('Mo 11:40 (Scheibe 12:00) → bis 14:30', bz(at(7, 11, 40)), '7. 14:30');
eq('Mo 13:10 (Scheibe 13:30) → bis 14:30', bz(at(7, 13, 10)), '7. 14:30');
eq('Mo 19:00 → Di 09:00', bz(at(7, 19)), '8. 09:00');
eq('Mo 06:00 → Mo 09:00', bz(at(7, 6)), '7. 09:00');
eq('Sa 19:00 → Mo 09:00 (Sonntag frei)', bz(at(12, 19)), '14. 09:00');
eq('So 10:00 → Mo 09:00', bz(at(6, 10)), '7. 09:00');
const dl = deadline({ cat: 2, time: at(7, 10).getTime(), planned: 120, dauer: 60 });
eq('Gebührenplatz: kürzere von geplant/erlaubt', hm(dl.until), '7. 11:00');

section('Parkhaus-Preise');
const info = { tarife: [[1, 3], [2, 6]], stundenpreis: 3, tagespauschale: 20 };
eq('1 h = Stufe 1', garagePrice(info, 60), 3);
eq('90 min = Stufe 2 h', garagePrice(info, 90), 6);
eq('3 h = letzte Stufe + 1 h', garagePrice(info, 180), 9);
eq('24 h = Tagespauschale', garagePrice(info, 1440), 20);
eq('ohne Tagespauschale, 14 h → unbekannt', garagePrice({ tarife: [[1, 3]], stundenpreis: 3 }, 840), null);
eq('ohne Angaben → unbekannt', garagePrice(null, 60), null);

await loadTariffZones();
section('Hochtarifzone');
eq('Paradeplatz = Hochtarif', isHighTariff(8.5390, 47.3697), true);
eq('Witikon = Normaltarif', isHighTariff(8.5940, 47.3580), false);

const spots = await loadParking();
await loadQuartiere(spots);
section('Parkdruck pro Quartier');
const qf = quartierFactors(at(7, 10));
check('Faktoren für alle Quartiere im Bereich 0.45–2.2', qf.length > 30 && qf.every(f => f >= 0.45 && f <= 2.2), `n=${qf.length}`);
check('Fast alle Parkplätze einem Quartier zugeordnet', spots.filter(s => s.q >= 0).length / spots.length > 0.98);

section('Suchrunde (echte Daten)');
// Ziele: Selnau (Flössergasse-Abbiegeverbote in overrides.json), Seefeld, Oerlikon
for (const [name, lon, lat] of [['Selnau', 8.5317, 47.3713], ['Seefeld', 8.5525, 47.3570], ['Oerlikon', 8.5440, 47.4110]]) {
  const dest = { lon, lat };
  const graph = await loadStreetGraph(lon, lat, 700);
  snapSpots(graph, spotsWithin(spots, lon, lat, 750));
  const opts = { cats: [0, 1, 2], duration: 60, maxWalk: 300, allowGarage: false, preferFree: false, pressure: 'hoch', garagePenalty: 0, qFactors: qf, streetPrice };
  const n = evaluateSegments(graph, dest, opts);
  check(`${name}: Parkplätze in Gehdistanz gefunden`, n > 0, `n=${n}`);
  const r = planSearchLoop(graph, nearestNode(graph, lon, lat), opts, null);
  const E = graph.edges;
  let cont = true, turns = true;
  for (let i = 1; i < r.route.length; i++) {
    if (E[r.route[i - 1]].to !== E[r.route[i]].from) cont = false;
    if (!graph.turnAllowed(r.route[i - 1], r.route[i])) turns = false;
  }
  check(`${name}: Runde hat Strecke`, r.route.length > 0 && r.dist > 0, `Kanten=${r.route.length}`);
  check(`${name}: Runde lückenlos`, cont);
  check(`${name}: keine verbotenen Abbiegungen`, turns);
  check(`${name}: Einbahnen respektiert`, r.route.every(eid => { const e = E[eid], s = graph.segs[e.seg]; return e.reverse ? s.oneway <= 0 : s.oneway >= 0; }));
  // Doppelt fahren ist erlaubt (lieber nochmals durch eine Strasse als weit laufen), aber nicht im Kreis
  check(`${name}: höchstens 30 % doppelt gefahren`, r.reused <= 0.3 * r.route.length, `doppelt=${r.reused} von ${r.route.length}`);
  check(`${name}: Wenden nur in Sackgassen`, r.route.every((eid, i) => !i || E[eid].seg !== E[r.route[i - 1]].seg
    || graph.out[E[eid].from].filter(x => graph.turnAllowed(r.route[i - 1], x) && E[x].seg !== E[eid].seg).length === 0));
  check(`${name}: Fussweg ≤ Maximum`, r.maxWalk <= opts.maxWalk, `${Math.round(r.maxWalk)} m`);
  check(`${name}: Chance plausibel`, r.pFound > 0 && r.pFound < 1, r.pFound.toFixed(2));
}
section('Start der Suchrunde (Anfahrt vom HB)');
try {
  const dest = { lon: 8.5317, lat: 47.3713 }; // Selnau
  const graph = await loadStreetGraph(dest.lon, dest.lat, 750);
  graph.radius = 750;
  snapSpots(graph, spotsWithin(spots, dest.lon, dest.lat, 800));
  const opts = { cats: [0, 1, 2], duration: 60, maxWalk: 300, allowGarage: false, preferFree: false, pressure: 'hoch', garagePenalty: 0, qFactors: qf, streetPrice };
  evaluateSegments(graph, dest, opts);
  const appr = await osrmRoute({ lon: 8.5402, lat: 47.3779 }, dest);
  const e = findEntry(graph, appr.coords, dest, opts);
  check('Einstiegspunkt auf der Anfahrt gefunden', !!e, '');
  if (e) {
    const n = graph.nodes[e.node];
    const minToRoute = Math.min(...appr.coords.map(c => haversine(c[0], c[1], n.lon, n.lat)));
    check(`Start liegt an der Anfahrt (${Math.round(minToRoute)} m daneben, ${e.reason}${e.name ? ', ' + e.name : ''})`, minToRoute < 40);
    check('Start nicht weiter vom Ziel als nötig (≤ Netz-Radius)', e.distToDest <= 750);
    const r = planSearchLoop(graph, e.node, { ...opts, startEdge: e.edge >= 0 ? e.edge : undefined }, null);
    check('Runde ab Einstieg geplant', r.route.length > 0);
    if (e.edge >= 0 && r.route.length) {
      check('Erste Abbiegung ab Anfahrt erlaubt', graph.turnAllowed(e.edge, r.route[0]));
      check('Kein Wenden direkt beim Einstieg', graph.edges[r.route[0]].seg !== graph.edges[e.edge].seg);
    }
    check('Plätze pro Art gezählt', Object.values(r.byCat).reduce((a, b) => a + b, 0) === r.spotsPassed);
  }
  // Mehr Fussweg erlaubt -> Chance darf nicht sinken (Start bleibt nahe am Ziel, keine Mini-Runden)
  const chances = [];
  for (const mw of [200, 300, 500, 700]) {
    const o = { ...opts, maxWalk: mw };
    evaluateSegments(graph, dest, o);
    const en = findEntry(graph, appr.coords, dest, o);
    const rr = planSearchLoop(graph, en ? en.node : nearestNode(graph, dest.lon, dest.lat), { ...o, startEdge: en?.edge >= 0 ? en.edge : undefined }, null);
    chances.push(Math.round(rr.pFound * 100));
  }
  check(`Mehr Fussweg → nicht weniger Chance (${chances.join(' / ')} %)`, chances.every((c, i) => !i || c >= chances[i - 1] - 4));
  check('Keine Mini-Runde mit kaum Chance', chances.every(c => c >= 15));
} catch (err) { check('Anfahrt (OSRM) erreichbar', false, err.message); }

section('Fahrverbote');
{
  // Stiglenstrasse (Seebach): Mittelstück "Fahrverbot, Zubringerdienst gestattet" – keine Durchfahrt für die Suchrunde
  const dest = { lon: 8.54966, lat: 47.42628 }; // Kolbenacker 24
  const graph = await loadStreetGraph(dest.lon, dest.lat, 750);
  snapSpots(graph, spotsWithin(spots, dest.lon, dest.lat, 800));
  const nt = graph.segs.filter(s => s.noThrough);
  check(`Zubringer-Strassen erkannt (${nt.length})`, nt.length > 0);
  check('Zubringer-Strassen weit vom Ziel ohne Fahrtrichtung', nt.every(s => graph.edges.every(e => e.seg !== s.id)
    || Math.min(...s.coords.map(c => haversine(c[0], c[1], dest.lon, dest.lat))) <= 130));
  const opts = { cats: [0, 1, 2], duration: 60, maxWalk: 400, allowGarage: false, preferFree: false, pressure: 'hoch', garagePenalty: 0, qFactors: qf, streetPrice };
  evaluateSegments(graph, dest, opts);
  const r = planSearchLoop(graph, nearestNode(graph, dest.lon, dest.lat), opts, null);
  check('Suchrunde fährt nicht durch Zubringer-Strassen', r.route.every(id => !graph.segs[graph.edges[id].seg].noThrough));
}

check('Drucktabelle vollständig', ['tief', 'mittel', 'hoch'].every(k => PRESSURE[k]));

const sum = document.getElementById('sum');
sum.textContent = `${pass} bestanden, ${fail} fehlgeschlagen`;
sum.className = fail ? 'bad' : 'ok';
document.title = `${fail ? '✗' : '✓'} ParkPro Tests`;
window.testResult = { pass, fail };
