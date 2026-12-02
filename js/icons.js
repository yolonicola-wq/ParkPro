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
};

const FILLED = new Set(['play', 'navigate', 'fast-forward']);

/** SVG-Icon als HTML-String. */
export function icon(name, size = 20, cls = '') {
  const body = P[name] || P.info;
  const fill = FILLED.has(name) ? 'currentColor' : 'none';
  return `<svg class="ic${cls ? ' ' + cls : ''}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="${fill}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
}
