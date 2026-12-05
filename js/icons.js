// Einheitliche Linien-Icons (24×24, Strichstärke 2, Farbe = currentColor) statt Emojis.
// Eigene, einfache Pfade – sehen auf allen Geräten gleich aus.

const P = {
  // Abbiegehinweise
  straight: '<path d="M12 20V5"/><path d="M6 11l6-6 6 6"/>',
  right: '<path d="M6 20v-7a4 4 0 0 1 4-4h9"/><path d="M15 5l4 4-4 4"/>',
  left: '<path d="M18 20v-7a4 4 0 0 0-4-4H5"/><path d="M9 5L5 9l4 4"/>',
  'slight-right': '<path d="M8 20v-6l8-8"/><path d="M10 6h6v6"/>',
  'slight-left': '<path d="M16 20v-6L8 6"/><path d="M14 6H8v6"/>',
  'sharp-right': '<path d="M8 4v10l8 6"/><path d="M16 14v6h-6"/>',
  'sharp-left': '<path d="M16 4v10l-8 6"/><path d="M8 14v6h6"/>',
  uturn: '<path d="M8 20V9a5 5 0 0 1 10 0v7"/><path d="M14 13l4 4 4-4"/>',
  roundabout: '<circle cx="12" cy="9" r="4"/><path d="M12 13v8"/><path d="M15 6l4-3"/><path d="M16 3h3v3"/>',
  flag: '<path d="M5 21V4"/><path d="M5 4h12l-2.5 4L17 12H5"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.3-4.3"/>',
  // Allgemein
  pin: '<path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/>',
  walk: '<circle cx="13" cy="4.5" r="1.8"/><path d="M9.5 21l2.2-6.2 2.8 2.7V21"/><path d="M7 12.5l2.8-4.2 4 1.3 2.2 3"/><path d="M11.7 14.8l1-5.8"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  star: '<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/>',
  navigate: '<path d="M3.5 11L20.5 3.5 13 20.5l-1.8-7.7z"/>',
  play: '<path d="M7 4.5v15l12-7.5z"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  'check-circle': '<circle cx="12" cy="12" r="9"/><path d="M7.5 12.5l3 3 6-6.5"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.7"/><path d="M20 4v5h-5"/>',
  'fast-forward': '<path d="M3 6.5l8 5.5-8 5.5z"/><path d="M13 6.5l8 5.5-8 5.5z"/>',
  volume: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M16 9a4.5 4.5 0 0 1 0 6"/><path d="M18.5 6.5a8 8 0 0 1 0 11"/>',
  'volume-x': '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M16.5 9.5l5 5"/><path d="M21.5 9.5l-5 5"/>',
  x: '<path d="M6 6l12 12"/><path d="M18 6L6 18"/>',
  parking: '<rect x="3.5" y="3.5" width="17" height="17" rx="4"/><path d="M10 17V7h3.2a3 3 0 0 1 0 6H10"/>',
  map: '<path d="M9 4.5L3.5 7v12.5L9 17l6 2.5 5.5-2.5V4.5L15 7z"/><path d="M9 4.5V17"/><path d="M15 7v12.5"/>',
  satellite: '<rect x="3.5" y="3.5" width="17" height="17" rx="3"/><path d="M3.5 14l5-5 4 4 2.5-2.5 5.5 5.5"/><circle cx="15.5" cy="8" r="1.6"/>',
  sliders: '<path d="M4 7h10"/><path d="M18 7h2"/><circle cx="16" cy="7" r="2"/><path d="M4 17h4"/><path d="M12 17h8"/><circle cx="10" cy="17" r="2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><path d="M12 7.6v.1"/>',
  car: '<path d="M5 16.5V12l2-5h10l2 5v4.5"/><path d="M3.5 12h17"/><circle cx="7.5" cy="16.5" r="1.8"/><circle cx="16.5" cy="16.5" r="1.8"/>',
  // Tarife & Parkhaus-Ausstattung
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6L6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4L6 18M18 6l1.4-1.4"/>',
  moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  camera: '<path d="M3.5 8.5h11v8h-11z"/><path d="M14.5 11l6-3v8l-6-3"/>',
  shield: '<path d="M12 3l7.5 3v5.5c0 4.6-3.2 8.2-7.5 9.5-4.3-1.3-7.5-4.9-7.5-9.5V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
  wc: '<circle cx="7.5" cy="5" r="1.6"/><circle cx="16.5" cy="5" r="1.6"/><path d="M5.5 21v-6H4.5l1.5-6.5h3l1.5 6.5H9.5v6"/><path d="M14.5 21V8.5h4V21M14.5 14.5h4"/>',
  elevator: '<rect x="4.5" y="3.5" width="15" height="17" rx="2"/><path d="M9 10l2-2.5 2 2.5M9 14l2 2.5 2-2.5"/><path d="M16 8v8"/>',
  accessible: '<circle cx="11" cy="4.5" r="1.8"/><path d="M11 7.5v6h6l2 5"/><path d="M11 10.5h5"/><path d="M8 11a5.5 5.5 0 1 0 7.5 6.5"/>',
  bolt: '<path d="M13 2.5L5 13.5h6l-1 8 8-11h-6z"/>',
  fuel: '<path d="M5 21V5a1.5 1.5 0 0 1 1.5-1.5h6A1.5 1.5 0 0 1 14 5v16"/><path d="M3.5 21h12"/><path d="M5 10h9"/><path d="M14 8.5l3 2.5v6.5a1.5 1.5 0 0 0 3 0V8l-2.5-2.5"/>',
  drop: '<path d="M12 3.5s-6 6.5-6 11a6 6 0 0 0 12 0c0-4.5-6-11-6-11z"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8.5-8.5M16.5 6.5l2.5 2.5M14 9l2 2"/>',
  signal: '<path d="M4 20v-3M9 20v-6M14 20v-9M19 20V5"/>',
  umbrella: '<path d="M3 12a9 9 0 0 1 18 0z"/><path d="M12 12v6.5a2 2 0 0 1-4 0"/><path d="M12 3v0"/>',
  headset: '<path d="M4.5 14v-2a7.5 7.5 0 0 1 15 0v2"/><rect x="3.5" y="13" width="4" height="6" rx="1.5"/><rect x="16.5" y="13" width="4" height="6" rx="1.5"/><path d="M18.5 19c0 1.5-2 2.5-5 2.5"/>',
  package: '<path d="M3.5 7.5L12 3l8.5 4.5v9L12 21l-8.5-4.5z"/><path d="M3.5 7.5L12 12l8.5-4.5M12 12v9"/>',
  card: '<rect x="3" y="5.5" width="18" height="13" rx="2.5"/><path d="M3 10h18M7 15h3"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  ticket: '<path d="M3.5 7.5h17v3a1.5 1.5 0 0 0 0 3v3h-17v-3a1.5 1.5 0 0 0 0-3z"/><path d="M14 7.5v9" stroke-dasharray="2 2"/>',
  person: '<circle cx="12" cy="5" r="2"/><path d="M12 8.5c-2 0-3 1.5-3.5 4l2 .5V21h3v-8l2-.5c-.5-2.5-1.5-4-3.5-4z"/>',
  chevron: '<path d="M9 5.5l6.5 6.5L9 18.5"/>',
  layers: '<path d="M12 3.5l8.5 4.5-8.5 4.5L3.5 8z"/><path d="M3.5 12.5L12 17l8.5-4.5"/><path d="M3.5 16.5L12 21l8.5-4.5"/>',
};

const FILLED = new Set(['play', 'navigate', 'fast-forward']);

/** SVG-Icon als HTML-String. */
export function icon(name, size = 20, cls = '') {
  const body = P[name] || P.info;
  const fill = FILLED.has(name) ? 'currentColor' : 'none';
  return `<svg class="ic${cls ? ' ' + cls : ''}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="${fill}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
}
