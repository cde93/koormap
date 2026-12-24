// works.js — hulpfuncties voor werken (bundels van delen) in overzicht en partituur.

/** scoreId → werk. */
export function workMap(works) {
  const map = new Map();
  for (const w of works || []) for (const id of w.items) map.set(id, w);
  return map;
}

/**
 * Programma van een concert: opeenvolgende delen van hetzelfde werk zijn samen één nummer.
 * → [{ nr, work | null, ids: [scoreId, …] }]
 */
export function programme(items, map) {
  const out = [];
  for (const id of items || []) {
    const w = map.get(id) || null;
    const last = out[out.length - 1];
    if (w && last && last.work === w) last.ids.push(id);
    else out.push({ nr: 0, work: w, ids: [id] });
  }
  out.forEach((g, i) => { g.nr = i + 1; if (g.ids.length < 2) g.work = null; });
  return out;
}

/** Korte naam van een deel binnen zijn werk: "2. Et Exultavit". */
export function partName(m) {
  if (!m) return 'Naamloos';
  if (m.mvt) return (m.mvtNr ? m.mvtNr + '. ' : '') + m.mvt;
  return m.title || 'Naamloos';
}
