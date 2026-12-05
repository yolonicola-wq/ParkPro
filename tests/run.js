// ParkPro – Tests der Kernlogik. Öffnen: http://localhost:8080/test.html (läuft im Browser, kein Node nötig).
import { streetPrice, garagePrice, loadTariffZones, isHighTariff, loadParking, loadQuartiere, quartierFactors, spotsWithin } from '../js/data.js';
import { discTime, blueZoneUntil, deadline } from '../js/car.js';
import { loadStreetGraph, snapSpots, nearestNode, graphAt, addUserBlock, clearUserBlocks } from '../js/streets.js';
import { conditionActive, conditionalValue, isHoliday } from '../js/conditional.js';
import { applyLearning, band } from '../js/learn.js';
import { activeEvents } from '../js/data.js';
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

section('Zeitliche Fahrverbote');
{
  // 7.12.2026 = Montag, 6.12. = Sonntag; 25.12. = Weihnachten (Freitag)
  eq('Nacht 22–03: 23:00 aktiv', conditionActive('(22:00-03:00)', at(7, 23)), true);
  eq('Nacht 22–03: 02:30 aktiv', conditionActive('(22:00-03:00)', at(8, 2, 30)), true);
  eq('Nacht 22–03: 12:00 frei', conditionActive('(22:00-03:00)', at(7, 12)), false);
  eq('Mo-Fr 07:00-09:00 am Montag 8 Uhr', conditionActive('Mo-Fr 07:00-09:00', at(7, 8)), true);
  eq('Mo-Fr 07:00-09:00 am Sonntag 8 Uhr', conditionActive('Mo-Fr 07:00-09:00', at(6, 8)), false);
  eq('Su,PH am Sonntag', conditionActive('(Su,PH)', at(6, 12)), true);
  eq('Su,PH an Weihnachten (Freitag)', conditionActive('(Su,PH)', at(25, 12)), true);
  eq('Su,PH am Montag', conditionActive('(Su,PH)', at(7, 12)), false);
  eq('Sa-Su; PH am Samstag', conditionActive('(Sa-Su; PH)', at(5, 12)), true);
  eq('Ostermontag 2027 ist Feiertag', isHoliday(new Date(2027, 2, 29)), true);
  eq('Auffahrt 2027 ist Feiertag', isHoliday(new Date(2027, 4, 6)), true);
  // Über Mitternacht mit Wochentag: "Fr 21:30-06:30" gilt Samstag 05:00 noch, Freitag 05:00 nicht
  const night = '(Su-Th 21:30-05:30, Fr 21:30-06:30, Sa 21:30-07:30; PH 00:00-07:30,21:30-24:00)';
  eq('Nachtregel: Sa 06:00 (vom Freitagabend)', conditionActive(night, at(12, 6)), true);
  eq('Nachtregel: Mo 06:00 frei', conditionActive(night, at(7, 6)), false);
  eq('Nachtregel: Mo 22:00 aktiv', conditionActive(night, at(7, 22)), true);
  eq('Datumsbereich: 2025 May 05-2025 Dec 20 ist vorbei', conditionActive('(2025 May 05-2025 Dec 20)', at(7, 12)), false);
  eq('Datumsbereich: 2025 Dec 14-2026 Dec 31 läuft', conditionActive('(2025 Dec 14-2026 Dec 31)', at(7, 12)), true);
  eq('ISO-Bereich 2025-03-01 to 2026-08-01 vorbei', conditionActive('(2025-03-01 to 2026-08-01)', at(7, 12)), false);
  eq('Jährlich Feb 01-Apr 30 18:00-07:00 im Dezember frei', conditionActive('Feb 01-Apr 30 18:00-07:00', at(7, 20)), false);
  eq('Jährlich Feb 01-Apr 30 18:00-07:00 im März abends', conditionActive('Feb 01-Apr 30 18:00-07:00', new Date(2027, 2, 3, 20)), true);
  eq('Unbekannte Bedingung (delivery) greift nie', conditionActive('delivery', at(7, 12)), false);
  eq('Mehrere Werte: letzter passender gewinnt', conditionalValue('no @ (Mo-Fr); destination @ (Su)', at(6, 12)), 'destination');

  // Echte Strasse mit Nachtfahrverbot (motorcar:conditional = no @ 22:00-03:00) aus den Daten
  const d = await (await fetch('data/streets.json')).json();
  const hit = d.access.find(([, a]) => a['motorcar:conditional'] === 'no @ (22:00-03:00)');
  check('Nachtfahrverbot in den Strassendaten', !!hit);
  if (hit) {
    const n0 = d.ways[hit[0]][3], lon = d.nodes[2 * n0], lat = d.nodes[2 * n0 + 1];
    const day = await loadStreetGraph(lon, lat, 400, at(7, 12));
    const segIds = day.segs.filter(s => s.way === hit[0]).map(s => s.id);
    const driveable = (g) => g.edges.some(e => segIds.includes(e.seg));
    check('Nachtfahrverbot-Strasse am Mittag befahrbar', driveable(day));
    const nightG = graphAt(day, at(7, 23));
    check('…um 23 Uhr gesperrt', !driveable(nightG));
    check('…und als zeitliches Verbot gemeldet', nightG.timedNames.length > 0);
    check('Gleiche Regeln → gleicher Graph (kein Neuaufbau)', graphAt(day, at(7, 13)) === day);
  }
  const tr = d.restrictions.filter(r => typeof r[4] === 'string');
  check(`Zeitliche Abbiegeverbote übernommen (${tr.length})`, tr.length >= 2);
}

section('Lernen aus eigenen Fahrten');
{
  const base = [1, 1, 1];
  const mk = (q, found, predicted, day, h) => ({ q, found, predicted, time: at(day, h).getTime(), b: band(at(day, h)) });
  eq('ohne Fahrten unverändert', applyLearning(base, at(7, 12), []).factors, base);
  // Quartier 0: 5× am Werktag tagsüber gefunden, obwohl nur 40 % vorhergesagt → leichter
  const easy = Array.from({ length: 5 }, () => mk(0, true, 0.4, 7, 10));
  const r1 = applyLearning(base, at(8, 11), easy);
  check('oft gefunden → Faktor steigt', r1.factors[0] > 1.5, String(r1.factors[0]));
  check('anderes Quartier kaum betroffen', Math.abs(r1.factors[1] - 1) < 0.3, String(r1.factors[1]));
  eq('Info: 5 Fahrten im Quartier', r1.info.get(0)?.n, 5);
  // Quartier 1: abends 4× nicht gefunden bei 80 % → schwieriger
  const hard = Array.from({ length: 4 }, () => mk(1, false, 0.8, 7, 21));
  const r2 = applyLearning(base, at(8, 21), hard);
  check('nie gefunden → Faktor sinkt', r2.factors[1] < 0.7, String(r2.factors[1]));
  const r3 = applyLearning(base, at(8, 11), hard);
  check('anderes Tageszeit-Band: nur halb so stark', r3.factors[1] > r2.factors[1] && r3.factors[1] < 1, String(r3.factors[1]));
  check('Faktor begrenzt (eine Fahrt kippt nichts)', applyLearning(base, at(8, 11), [mk(2, false, 0.99, 7, 10)]).factors[2] > 0.6);
}

section('Grossanlässe');
{
  const data = { venues: { h: { name: 'Hallenstadion', lon: 8.5513, lat: 47.4116, radius: 1200, factor: 0.35 } },
    events: [{ venue: 'h', name: 'Konzert', start: '2026-12-07T20:00' }] };
  eq('während des Anlasses in der Nähe', activeEvents(8.552, 47.412, at(7, 21), data).length, 1);
  eq('2 h vorher schon', activeEvents(8.552, 47.412, at(7, 18, 30), data).length, 1);
  eq('am Nachmittag nicht', activeEvents(8.552, 47.412, at(7, 15), data).length, 0);
  eq('weit weg nicht', activeEvents(8.54, 47.37, at(7, 21), data).length, 0);
  // Automatisch geholte Termine (tools/build-events.ps1): gültig und einem bekannten Ort zugeordnet
  const real = await (await fetch('data/events.json', { cache: 'no-store' })).json();
  check('events.json: alle Termine mit Ort und gültiger Startzeit', (real.events || []).every(e => real.venues[e.venue] && !isNaN(new Date(e.start)) && e.name));
}

section('Gemeldete Fahrverbote');
{
  const dest = { lon: 8.5329, lat: 47.3701 };
  localStorage.removeItem('parkpro.blocked.v1');
  const g0 = await loadStreetGraph(dest.lon, dest.lat, 500, at(7, 12));
  const seg = g0.segs.find(s => s.name && g0.edges.some(e => e.seg === s.id) && s.coords.length >= 2);
  const mid = seg.coords[Math.floor(seg.coords.length / 2)];
  addUserBlock({ name: seg.name, lon: mid[0], lat: mid[1] });
  const g1 = graphAt(g0, at(7, 12), true);
  check(`${seg.name}: nach Meldung nicht mehr befahrbar`, !g1.edges.some(e => e.seg === seg.id) && g1.segs[seg.id].reported);
  check('andere Strassen bleiben befahrbar', g1.edges.length > g0.edges.length * 0.9);
  clearUserBlocks();
  check('zurücksetzen gibt die Strasse frei', graphAt(g1, at(7, 12), true).edges.some(e => e.seg === seg.id));
}

check('Drucktabelle vollständig', ['tief', 'mittel', 'hoch'].every(k => PRESSURE[k]));

const sum = document.getElementById('sum');
sum.textContent = `${pass} bestanden, ${fail} fehlgeschlagen`;
sum.className = fail ? 'bad' : 'ok';
document.title = `${fail ? '✗' : '✓'} ParkPro Tests`;
window.testResult = { pass, fail };
