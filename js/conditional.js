// Zeitabhängige OSM-Regeln ("motor_vehicle:conditional = no @ (Mo-Fr 07:00-09:00)").
// Unterstützt die in Zürich vorkommenden Formen: Wochentage (Mo-Fr, Su,PH), Uhrzeiten (auch über Mitternacht),
// Datumsbereiche (2025 May 05-2025 Dec 20, 2025-03-01 to 2026-08-01, Feb 01-Apr 30) und Feiertage (PH).
// Unbekannte Bedingungen (z.B. "delivery", "weight>3.5") gelten als nicht erfüllt.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

/** Ostersonntag (gregorianisch). */
function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(y, month - 1, day);
}
const holidayCache = new Map();
/** Gesetzliche Feiertage im Kanton Zürich. */
export function isHoliday(d) {
  const y = d.getFullYear();
  if (!holidayCache.has(y)) {
    const e = easter(y), plus = (n) => { const x = new Date(e); x.setDate(x.getDate() + n); return `${x.getMonth() + 1}-${x.getDate()}`; };
    holidayCache.set(y, new Set(['1-1', '1-2', '5-1', '8-1', '12-25', '12-26', plus(-2), plus(1), plus(39), plus(50)]));
  }
  return holidayCache.get(y).has(`${d.getMonth() + 1}-${d.getDate()}`);
}

const TOKENS = [
  ['date', /^(\d{4})-(\d{2})-(\d{2})/, m => ({ y: +m[1], m: +m[2], d: +m[3] })],
  ['time', /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})(\+)?/, m => ({ s: +m[1] * 60 + +m[2], e: +m[3] * 60 + +m[4] })],
  ['date', new RegExp(`^(\\d{4})\\s+(${MONTHS.join('|')})(?:\\s+(\\d{1,2})(?![\\d:]))?`), m => ({ y: +m[1], m: MONTHS.indexOf(m[2]) + 1, d: m[3] ? +m[3] : null })],
  ['date', new RegExp(`^(${MONTHS.join('|')})(?:\\s+(\\d{1,2})(?![\\d:]))?`), m => ({ y: null, m: MONTHS.indexOf(m[1]) + 1, d: m[2] ? +m[2] : null })],
  ['year', /^(\d{4})(?!\d)/, m => ({ y: +m[1] })],
  ['wd', new RegExp(`^(${DAYS.join('|')}|PH)(?:\\s*-\\s*(${DAYS.join('|')}))?`), m => ({ a: m[1], b: m[2] || null })],
  ['to', /^(-|to\b)/, () => ({})],
  ['sep', /^[;,]/, m => ({ c: m[0] })],
  ['skip', /^[\s()]+/, () => ({})],
];

function tokenize(s) {
  const out = [];
  let rest = s.trim();
  while (rest) {
    let hit = false;
    for (const [type, re, f] of TOKENS) {
      const m = rest.match(re);
      if (!m) continue;
      if (type !== 'skip') out.push({ type, ...f(m) });
      rest = rest.slice(m[0].length);
      hit = true;
      break;
    }
    if (!hit) return null; // unbekannte Bedingung
  }
  return out;
}

/** Ein Datum (y/m/d evtl. ohne Jahr oder Tag) als vergleichbare Zahl. */
const dnum = (y, m, d) => y * 10000 + m * 100 + d;
function dateRangeMatch(r, day) {
  const y = day.getFullYear(), m = day.getMonth() + 1, d = day.getDate();
  const a = r.from, b = r.to || r.from;
  const ad = a.d ?? 1, bd = b.d ?? 31;
  if (a.y != null) {
    const by = b.y ?? a.y;
    return dnum(y, m, d) >= dnum(a.y, a.m, ad) && dnum(y, m, d) <= dnum(by, b.m, bd);
  }
  // jährlich wiederkehrend, evtl. über den Jahreswechsel (Nov-Feb)
  const cur = m * 100 + d, s = a.m * 100 + ad, e = b.m * 100 + bd;
  return s <= e ? cur >= s && cur <= e : cur >= s || cur <= e;
}
function wdMatch(w, day) {
  if (w.a === 'PH') return isHoliday(day);
  const i = DAYS.indexOf(w.a), j = w.b ? DAYS.indexOf(w.b) : i, k = day.getDay();
  return i <= j ? k >= i && k <= j : k >= i || k <= j;
}

/** Zerlegt "(Su-Th 21:30-05:30, Fr 21:30-06:30; PH)" in Regeln {dates, years, wds, times}. */
function parseRules(cond) {
  const toks = tokenize(cond);
  if (!toks) return null;
  const rules = [];
  let r = null;
  const fresh = () => { r = { dates: [], years: [], wds: [], times: [] }; rules.push(r); };
  fresh();
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === 'sep') {
      // ";" trennt Regeln; "," auch, ausser es folgt ein weiterer Wochentag/Zeit derselben Art (Su,PH  /  07:00-09:00,16:00-18:00)
      const nx = toks[i + 1];
      if (t.c === ';' || !nx || !((nx.type === 'wd' && r.wds.length && !r.times.length) || (nx.type === 'time' && r.times.length))) fresh();
      continue;
    }
    if (t.type === 'wd') { if (r.times.length) fresh(); r.wds.push(t); continue; }
    if (t.type === 'time') { r.times.push(t); continue; }
    if (t.type === 'date' || t.type === 'year') {
      if (r.wds.length || r.times.length) fresh();
      const range = { from: t, to: null };
      if (toks[i + 1]?.type === 'to' && (toks[i + 2]?.type === t.type || (t.type === 'date' && toks[i + 2]?.type === 'date'))) {
        range.to = toks[i + 2]; i += 2;
      } else if (t.type === 'date' && toks[i + 1]?.type === 'to' && toks[i + 2]?.type === 'year') {
        return null;
      }
      if (t.type === 'year') r.years.push(range); else r.dates.push(range);
      continue;
    }
    return null; // "-" an unerwarteter Stelle
  }
  return rules.filter(x => x.dates.length || x.years.length || x.wds.length || x.times.length);
}

function dayMatch(r, day) {
  if (r.years.length && !r.years.some(({ from, to }) => day.getFullYear() >= from.y && day.getFullYear() <= (to || from).y)) return false;
  if (r.dates.length && !r.dates.some(x => dateRangeMatch(x, day))) return false;
  if (r.wds.length && !r.wds.some(w => wdMatch(w, day))) return false;
  return true;
}
function ruleMatch(r, when) {
  if (!r.times.length) return dayMatch(r, when);
  const t = when.getHours() * 60 + when.getMinutes();
  const prev = new Date(when); prev.setDate(prev.getDate() - 1);
  return r.times.some(({ s, e }) => {
    if (e > s) return t >= s && t < e && dayMatch(r, when);
    // über Mitternacht: Beginn am Vorabend zählt zum Vortag
    return (t >= s && dayMatch(r, when)) || (t < e && dayMatch(r, prev));
  });
}

const cache = new Map();
/** Trifft die Bedingung (Teil nach "@") zum Zeitpunkt when zu? */
export function conditionActive(cond, when) {
  if (!cache.has(cond)) cache.set(cond, parseRules(cond));
  const rules = cache.get(cond);
  return !!rules && rules.length > 0 && rules.some(r => ruleMatch(r, when));
}

/** Teilt "no @ (Sa); destination @ (Su)" in [{value, cond}] (Semikolons in Klammern bleiben). */
export function splitConditional(v) {
  const parts = [];
  let depth = 0, cur = '';
  for (const ch of v) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ';' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  parts.push(cur);
  const out = [];
  for (const p of parts) {
    const at = p.indexOf('@');
    if (at < 0) { if (out.length) out[out.length - 1].cond += ';' + p; continue; } // ";" ohne Klammern innerhalb der Bedingung
    out.push({ value: p.slice(0, at).trim(), cond: p.slice(at + 1).trim() });
  }
  return out;
}

/** Wert eines ":conditional"-Tags zum Zeitpunkt when, oder undefined wenn keine Bedingung zutrifft. Letzte passende gewinnt. */
export function conditionalValue(v, when) {
  if (!v) return undefined;
  let res;
  for (const { value, cond } of splitConditional(v)) if (conditionActive(cond, when)) res = value;
  return res;
}
