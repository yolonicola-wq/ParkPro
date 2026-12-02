// "Wo steht mein Auto?" – gespeicherter Parkort, Ablaufzeit und Kalender-Erinnerung.
// Alles lokal auf dem Gerät (localStorage), nichts wird verschickt.

const KEY = 'parkpro.parked';
const MAX_AGE = 36 * 3600 * 1000; // ältere Einträge ignorieren

export function getParked() {
  try {
    const r = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (!r || !r.time || Date.now() - r.time > MAX_AGE) return null;
    return r;
  } catch { return null; }
}
export function setParked(rec) { try { localStorage.setItem(KEY, JSON.stringify(rec)); } catch { /* Speicher nicht verfügbar */ } }
export function clearParked() { try { localStorage.removeItem(KEY); } catch { /* egal */ } }

/**
 * Blaue Zone (Schweiz): Die Parkscheibe wird auf den nächsten Strich nach der Ankunft gestellt
 * (nächste volle oder halbe Stunde). Ab dort gilt die erlaubte Parkzeit.
 */
export function discTime(arrival) {
  const d = new Date(arrival);
  const m = d.getMinutes();
  d.setSeconds(0, 0);
  if (m === 0 || m === 30) return d;
  d.setMinutes(m < 30 ? 30 : 60);
  return d;
}

/**
 * Ende der Parkzeit in der Blauen Zone (Mo–Sa; Sonn-/Feiertage ohne Beschränkung, sofern nicht signalisiert):
 * - Ankunft 18.00–07.59 → bis 09.00 Uhr am nächsten Morgen (Sonntag dazwischen → Montag 09.00)
 * - Parkscheibe 11.30–13.30 → bis 14.30 Uhr
 * - sonst Parkscheibe + erlaubte Dauer (meist 1 h)
 * Feiertage sind nicht berücksichtigt; örtliche Signale gehen vor.
 */
export function blueZoneUntil(arrival, disc, minutes) {
  const a = new Date(arrival);
  const at9 = (d) => { const x = new Date(d); x.setHours(9, 0, 0, 0); if (x.getDay() === 0) x.setDate(x.getDate() + 1); return x; };
  if (a.getDay() === 0) { const n = new Date(a); n.setDate(n.getDate() + 1); return at9(n); } // Sonntag
  const h = a.getHours() + a.getMinutes() / 60;
  if (h >= 18) { const n = new Date(a); n.setDate(n.getDate() + 1); return at9(n); }
  if (h < 8) return at9(a);
  const dh = disc.getHours() + disc.getMinutes() / 60;
  if (dh >= 11.5 && dh <= 13.5) { const x = new Date(disc); x.setHours(14, 30, 0, 0); return x; }
  return new Date(disc.getTime() + minutes * 60000);
}

/** Bis wann darf das Auto stehen? { until: Date|null, label, disc: Date|null } */
export function deadline(rec) {
  if (rec.mode === 'garage') return { until: null, label: 'Parkhaus – Ticket beim Ausfahren bezahlen', disc: null };
  if (rec.cat === 0) {
    const disc = discTime(rec.time);
    return { until: blueZoneUntil(rec.time, disc, rec.dauer || 60), label: 'Blaue Zone (Parkscheibe)', disc };
  }
  if (rec.cat === 2) {
    const min = Math.min(rec.planned || 60, rec.dauer || Infinity);
    return { until: new Date(rec.time + min * 60000), label: `gebührenpflichtig – bezahlt für ${fmtMin(min)}?`, disc: null };
  }
  if (rec.cat === 1 && rec.dauer) return { until: new Date(rec.time + rec.dauer * 60000), label: `weiss gratis, max. ${fmtMin(rec.dauer)}`, disc: null };
  return { until: null, label: rec.cat === 1 ? 'weiss gratis' : 'Strassenparkplatz', disc: null };
}

export const fmtClock = (d) => d.toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit' });
function fmtMin(min) { return min >= 60 ? `${+(min / 60).toFixed(1)} h` : `${min} min`; }

/** Kalendereintrag mit Alarm 10 min vor Ablauf (.ics – iPhone/Android öffnen ihn im Kalender). */
export function icsFor(rec, until) {
  const z = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const maps = `https://maps.apple.com/?daddr=${rec.lat},${rec.lon}&dirflg=w`;
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ParkPro//DE', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:parkpro-${rec.time}@parkpro`,
    `DTSTAMP:${z(new Date())}`,
    `DTSTART:${z(new Date(until.getTime() - 10 * 60000))}`,
    `DTEND:${z(until)}`,
    'SUMMARY:Parkzeit läuft ab – zum Auto',
    `DESCRIPTION:Parkzeit endet um ${fmtClock(until)}. Weg zum Auto: ${maps}`,
    `URL:${maps}`,
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Parkzeit läuft in 10 Minuten ab', 'TRIGGER:PT0M', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR',
  ];
  return new Blob([lines.join('\r\n')], { type: 'text/calendar' });
}
