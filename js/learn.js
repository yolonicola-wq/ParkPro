// Lernen aus eigenen Fahrten: Nach jedem "Parkiert" wird festgehalten, ob die Suchrunde gereicht hat.
// Daraus wird der Parkdruck pro Quartier und Tageszeit angepasst – die Chance wird mit der Zeit persönlicher.
// Alles bleibt auf dem Gerät (localStorage).

const KEY = 'parkpro.learn.v1';
const MAX_TRIPS = 300;
const PRIOR = 2;            // so viele "virtuelle" Fahrten stützen die Schätzung, bis eigene Daten da sind
const MIN_M = 0.5, MAX_M = 2;

function load() {
  try { return JSON.parse(localStorage.getItem(KEY) || 'null') || { trips: [] }; } catch { return { trips: [] }; }
}
function save(d) { try { localStorage.setItem(KEY, JSON.stringify(d)); } catch { /* Speicher voll/gesperrt */ } }

/** Tageszeit-Band: Werktag tagsüber, Abend/Nacht, Wochenende. */
export function band(date) {
  const h = date.getHours(), d = date.getDay();
  if (d === 0 || d === 6) return 'we';
  if (h >= 8 && h < 18) return 'tag';
  return 'abend';
}
export const BAND_TEXT = { tag: 'werktags tagsüber', abend: 'abends/nachts', we: 'am Wochenende' };

/**
 * Eine Fahrt speichern.
 * @param {{q:number, time:number, predicted:number, found:boolean, searchSecs:number}} trip
 *   q = Quartier-Index, predicted = vorhergesagte Chance der Runde (0..1), found = auf der ersten Runde parkiert
 */
export function recordTrip(trip) {
  if (!(trip.q >= 0) || !(trip.predicted > 0)) return;
  const d = load();
  d.trips.push({ ...trip, b: band(new Date(trip.time)) });
  if (d.trips.length > MAX_TRIPS) d.trips.splice(0, d.trips.length - MAX_TRIPS);
  save(d);
}
export function tripCount() { return load().trips.length; }
export function resetLearning() { try { localStorage.removeItem(KEY); } catch { /* egal */ } }

/**
 * Korrekturfaktor aus Fahrten: (gefunden + PRIOR) / (erwartet + PRIOR).
 * > 1: du findest öfter etwas als vorhergesagt (Parkdruck tiefer), < 1: seltener.
 */
function multiplier(trips) {
  let obs = 0, exp = 0;
  for (const t of trips) { obs += t.found ? 1 : 0; exp += t.predicted; }
  return Math.max(MIN_M, Math.min(MAX_M, (obs + PRIOR) / (exp + PRIOR)));
}

/**
 * Faktoren pro Quartier mit dem Gelernten verrechnen (für das Tageszeit-Band von date).
 * Zuerst Fahrten im selben Quartier und Band, sonst im Quartier überhaupt (halb gewichtet), sonst stadtweit (schwach).
 * @returns {{factors:number[]|null, info:Map<number,{n:number, m:number}>}}
 */
export function applyLearning(factors, date, trips = load().trips) {
  const info = new Map();
  if (!factors || !trips.length) return { factors, info };
  const b = band(date);
  const all = multiplier(trips);
  const out = factors.map((f, q) => {
    const inQ = trips.filter(t => t.q === q);
    const inQB = inQ.filter(t => t.b === b);
    let m;
    if (inQB.length) m = multiplier(inQB);
    else if (inQ.length) m = Math.sqrt(multiplier(inQ));
    else m = Math.pow(all, 0.25);
    if (inQ.length) info.set(q, { n: inQB.length || inQ.length, m, sameBand: inQB.length > 0 });
    return Math.max(0.3, Math.min(3, f * m));
  });
  return { factors: out, info };
}
