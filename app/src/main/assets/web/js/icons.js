// icons.js — eenvoudige inline-SVG-iconen voor de werkbalk (24×24, lijn = currentColor).
//
// icon(name) → SVG-tekst (aria-hidden), te gebruiken als innerHTML van een knop.
// De knop zelf draagt de toegankelijke naam (title + aria-label).

const PATHS = {
  back: '<path d="M20 12H5"/><path d="M11 5.5L4.5 12l6.5 6.5"/>',
  prev: '<path d="M15 5l-7 7 7 7"/>',
  next: '<path d="M9 5l7 7-7 7"/>',
  play: '<path d="M8 5.5v13l11-6.5z"/>',
  zoomOut: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.4 15.4L21 21"/><path d="M7.5 10.5h6"/>',
  zoomIn: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.4 15.4L21 21"/><path d="M7.5 10.5h6"/><path d="M10.5 7.5v6"/>',
  // koor: drie hoofden
  part:
    '<circle cx="12" cy="7" r="2.6"/><circle cx="5.5" cy="9.5" r="2.1"/><circle cx="18.5" cy="9.5" r="2.1"/>' +
    '<path d="M7.6 20c0-3.3 2-5.6 4.4-5.6s4.4 2.3 4.4 5.6"/>' +
    '<path d="M1.8 19c.2-2.6 1.7-4.3 3.7-4.3.8 0 1.5.2 2.1.7"/>' +
    '<path d="M22.2 19c-.2-2.6-1.7-4.3-3.7-4.3-.8 0-1.5.2-2.1.7"/>',
  // notenbalk met gekleurde maat
  mark:
    '<rect x="5" y="5.5" width="8" height="13" rx="1" fill="currentColor" fill-opacity=".28" stroke="none"/>' +
    '<path d="M2.5 8h19M2.5 12h19M2.5 16h19"/><path d="M5 6v12M13 6v12M21.5 6v12"/>',
  // "mf" met een kleine vork
  symbols:
    '<text x="0.5" y="15.5" font-family="Times New Roman, Georgia, serif" font-style="italic" font-weight="bold" ' +
    'font-size="13" fill="currentColor" stroke="none">mf</text>' +
    '<path d="M23 15.5l-8.5 3 8.5 3" stroke-width="1.5"/>',
  sun:
    '<circle cx="12" cy="12" r="4"/>' +
    '<path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6"/>',
  moon: '<path d="M20 14.6A8.2 8.2 0 1 1 9.4 4a6.6 6.6 0 0 0 10.6 10.6z"/>',
  // sepia: vel papier
  paper: '<path d="M6 3h8.5L19 7.5V21H6z"/><path d="M14.5 3v4.5H19"/><path d="M9 12h7M9 15.5h7M9 19h4"/>',
  collapse: '<path d="M6 15l6-6 6 6"/>',
  expand: '<path d="M6 9l6 6 6-6"/>',
  more:
    '<circle cx="5" cy="12" r="1.7" fill="currentColor" stroke="none"/>' +
    '<circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/>' +
    '<circle cx="19" cy="12" r="1.7" fill="currentColor" stroke="none"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  goto: '<path d="M4 12h12"/><path d="M12 7l5 5-5 5"/><path d="M20 5v14"/>',
  // pengereedschap (zelfde vormen als voorheen in ink.js)
  read: '<path d="M3 5.5c3-1.2 6-1 9 1 3-2 6-2.2 9-1V19c-3-1-6-.8-9 1-3-1.8-6-2-9-1z"/><path d="M12 6.5V20"/>',
  pen: '<path d="M4 20l1.2-4.2L16 5l3 3L8.2 18.8z"/><path d="M14 7l3 3"/>',
  marker:
    '<path d="M9 14l6.5-9.5 4 3L13 17z"/><path d="M9 14l-1.5 4.5L13 17"/><path d="M3 21h10" stroke-width="3" opacity=".55"/>',
  eraser: '<path d="M8.5 19.5L3.5 14.5 13 5l7 7-7.5 7.5z"/><path d="M8.5 9.5l7 7"/><path d="M12 20h9"/>',
  // noot met pijltjes omhoog/omlaag (noot wijzigen)
  noteEdit:
    '<ellipse cx="8.6" cy="17" rx="3.6" ry="2.6" transform="rotate(-20 8.6 17)" fill="currentColor" stroke="none"/>' +
    '<path d="M11.9 16.2V3.5"/>' +
    '<path d="M19 4v6.5M16.6 6.4L19 4l2.4 2.4"/>' +
    '<path d="M19 13.5V20M16.6 17.6L19 20l2.4-2.4"/>',
  // letter met lettergreepstreepjes eronder (tekst wijzigen)
  lyricEdit: '<path d="M5 5h11M10.5 5v9"/><path d="M4 19h4M10.5 19h4M17 19h3"/>',
  undo: '<path d="M9 5L4 10l5 5"/><path d="M4 10h10a5 5 0 0 1 0 10h-3"/>',
  redo: '<path d="M15 5l5 5-5 5"/><path d="M20 10H10a5 5 0 0 0 0 10h3"/>',
};

export const ICON_NAMES = Object.keys(PATHS);

export function icon(name) {
  const body = PATHS[name] || '';
  return (
    '<svg class="kb-icon" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false" ' +
    'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
    body +
    '</svg>'
  );
}
