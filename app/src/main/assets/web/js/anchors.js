// anchors.js — pure functies voor het verankeren van aantekeningen aan maten.
// Geen DOM-gebruik, zodat dit los te testen is.
//
// Geometry (zie PLAN.md):
//   { page, staffHeight, measures: [{ index, n, x, y, w, h, staves: [{ n, top, bottom }] }] }
// Groep (opslagformaat versie 1):
//   { id, anchor: { measure, staff, fx, fy },
//     strokes: [{ tool, color, width, points: [[dx, dy, druk], ...] }] }
//   Ankerpunt: y = staff.top + fy * staffHeight; x hangt af van het soort anker:
//   - anchor.n === 1 (nieuw): x = m.nx + fx * m.nw — het notengebied van de maat, dus zonder
//     sleutel/voortekens/maatsoort aan het begin van een regel. Zo valt een aantekening bij
//     dezelfde noot, ook als de maat op een ander scherm aan het begin van een regel staat.
//   - zonder n (oud): x = m.x + fx * m.w — de hele maat; wordt omgerekend zodra de maat in
//     beeld is (upgradeAnchor).
//   dx, dy en width zijn in eenheden van staffHeight.
// Halen in px: { tool, color, width (px), points: [[x, y, druk], ...] } in stage-pixels.

export const FALLBACK_STAFF_HEIGHT = 40;

function num(v, d = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}

function round(v, digits) {
  const f = Math.pow(10, digits);
  return Math.round(v * f) / f;
}

/** Balkhoogte in px uit de geometrie, met een redelijke terugval. */
export function staffHeightOf(geometry) {
  const sh = geometry && num(geometry.staffHeight, 0);
  return sh > 0 ? sh : FALLBACK_STAFF_HEIGHT;
}

function measuresOf(geometry) {
  return geometry && Array.isArray(geometry.measures) ? geometry.measures : [];
}

/**
 * De maat waarvan de omhullende het punt bevat, of anders de dichtstbijzijnde.
 * Bij gelijke afstand (bijv. overlappende omhullenden) wint het dichtstbijzijnde midden.
 * @returns measure-object of null als er geen maten zijn.
 */
export function nearestMeasure(geometry, x, y) {
  let best = null;
  let bestD = Infinity;
  let bestC = Infinity;
  for (const m of measuresOf(geometry)) {
    if (!m) continue;
    const mx = num(m.x, NaN);
    const my = num(m.y, NaN);
    if (!Number.isFinite(mx) || !Number.isFinite(my)) continue;
    const w = Math.max(0, num(m.w));
    const h = Math.max(0, num(m.h));
    const dx = x < mx ? mx - x : x > mx + w ? x - (mx + w) : 0;
    const dy = y < my ? my - y : y > my + h ? y - (my + h) : 0;
    const d = dx * dx + dy * dy;
    const cx = mx + w / 2 - x;
    const cy = my + h / 2 - y;
    const c = cx * cx + cy * cy;
    if (d < bestD - 1e-9 || (Math.abs(d - bestD) <= 1e-9 && c < bestC)) {
      best = m;
      bestD = d;
      bestC = c;
    }
  }
  return best;
}

/**
 * De balk binnen de maat waarop y ligt, of anders de dichtstbijzijnde.
 * @returns staff-object ({ n, top, bottom }) of null.
 */
export function nearestStaff(measure, y) {
  const staves = measure && Array.isArray(measure.staves) ? measure.staves : [];
  let best = null;
  let bestD = Infinity;
  for (const s of staves) {
    if (!s) continue;
    const top = num(s.top, NaN);
    if (!Number.isFinite(top)) continue;
    const bottom = Math.max(top, num(s.bottom, top));
    const d = y < top ? top - y : y > bottom ? y - bottom : 0;
    if (d < bestD) {
      best = s;
      bestD = d;
    }
  }
  return best;
}

/**
 * Is balk n verborgen (partij uitgeschakeld)? De geometrie kan `hiddenStaves` bevatten:
 * originele balknummers die wel bestaan maar nu niet getekend worden. Aantekeningen op
 * zo'n balk worden overgeslagen (niet naar een andere balk verplaatst).
 */
export function isHiddenStaff(geometry, n) {
  const hs = geometry && geometry.hiddenStaves;
  if (!hs || n == null) return false;
  if (Array.isArray(hs)) return hs.indexOf(n) >= 0;
  if (typeof hs.has === 'function') return hs.has(n);
  return false;
}

function findMeasure(geometry, index) {
  for (const m of measuresOf(geometry)) {
    if (m && m.index === index) return m;
  }
  return null;
}

function findStaff(measure, n) {
  const staves = measure && Array.isArray(measure.staves) ? measure.staves : [];
  for (const s of staves) {
    if (s && s.n === n && Number.isFinite(s.top)) return s;
  }
  return null;
}

/** De balk met nummer n in de maat, anders de eerste balk (of null). */
function staffOrFirst(measure, n) {
  const st = findStaff(measure, n);
  if (st) return st;
  const staves = measure && Array.isArray(measure.staves) ? measure.staves : [];
  return staves.find((s) => s && Number.isFinite(s.top)) || null;
}

/** Begin en breedte van het notengebied van een maat (terugval: de hele maat). */
export function noteArea(m) {
  const x = num(m && m.x);
  const w = num(m && m.w);
  const nx = m && Number.isFinite(m.nx) ? m.nx : x;
  const nw = m && Number.isFinite(m.nw) && m.nw > 0 ? m.nw : Math.max(0, x + w - nx);
  return { x: nx, w: nw };
}

/** fx (nieuw soort) voor een x binnen maat m. */
export function fxAt(m, x) {
  const a = noteArea(m);
  return a.w > 0 ? round((x - a.x) / a.w, 4) : 0;
}

/** x in px van een anker binnen maat m (oud of nieuw soort). */
export function anchorX(m, anchor) {
  if (anchor && anchor.n === 1) {
    const a = noteArea(m);
    return a.x + num(anchor.fx) * a.w;
  }
  return num(m.x) + num(anchor && anchor.fx) * num(m.w);
}

/**
 * Rekent een oud anker om naar het notengebied, op de plek waar het nu getekend wordt.
 * Kan alleen als de maat op deze pagina staat. @returns true als het anker veranderd is.
 */
export function upgradeAnchor(geometry, anchor) {
  if (!anchor || typeof anchor !== 'object' || anchor.n === 1) return false;
  const m = findMeasure(geometry, anchor.measure);
  if (!m) return false;
  anchor.fx = fxAt(m, anchorX(m, anchor));
  anchor.n = 1;
  return true;
}

/**
 * Anker ({ measure, staff, fx, fy, n: 1 }) voor één punt in stage-pixels: maat en balk het
 * dichtst bij het punt. null als er geen maten zijn.
 */
export function anchorAt(geometry, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const m = nearestMeasure(geometry, x, y);
  if (!m) return null;
  const sh = staffHeightOf(geometry);
  const st = nearestStaff(m, y);
  const top = st ? num(st.top) : num(m.y);
  return {
    measure: m.index,
    staff: st ? st.n : 1,
    fx: fxAt(m, x),
    fy: round((y - top) / sh, 4),
    n: 1,
  };
}

/**
 * Ankerpunt op de huidige pagina: { x, y, measure, staff }, of null als de maat niet
 * op deze pagina staat. Ontbreekt de balk, dan telt de eerste balk van de maat.
 */
export function resolveAnchor(geometry, anchor) {
  if (!anchor || typeof anchor !== 'object') return null;
  if (isHiddenStaff(geometry, anchor.staff)) return null;
  const m = findMeasure(geometry, anchor.measure);
  if (!m) return null;
  const st = staffOrFirst(m, anchor.staff);
  const sh = staffHeightOf(geometry);
  const top = st ? num(st.top) : num(m.y);
  return {
    x: anchorX(m, anchor),
    y: top + num(anchor.fy) * sh,
    measure: m,
    staff: st,
  };
}

/**
 * De systemen (regels) van de pagina, in volgorde: [{ measures, first, last, x0, x1 }].
 * Een nieuw systeem begint als de maat duidelijk lager staat of weer links begint.
 */
export function systemsOf(geometry) {
  const ms = measuresOf(geometry)
    .filter((m) => m && Number.isFinite(m.x) && Number.isFinite(m.y) && Number.isFinite(m.index))
    .slice()
    .sort((a, b) => a.index - b.index);
  const sh = staffHeightOf(geometry);
  const out = [];
  let cur = null;
  let prev = null;
  for (const m of ms) {
    if (!cur || Math.abs(m.y - prev.y) > sh * 0.5 || m.x + 1 < prev.x) {
      cur = { measures: [] };
      out.push(cur);
    }
    cur.measures.push(m);
    prev = m;
  }
  for (const s of out) {
    s.first = s.measures[0];
    s.last = s.measures[s.measures.length - 1];
    s.x0 = Math.min.apply(null, s.measures.map((m) => m.x));
    s.x1 = Math.max.apply(null, s.measures.map((m) => m.x + Math.max(0, num(m.w))));
  }
  return out;
}

/** De balk met nummer n in het systeem (eerste maat), anders de eerste balk. */
export function staffInSystem(system, n) {
  if (!system || !system.first) return null;
  return staffOrFirst(system.first, n);
}

/** Omhullende van halen in px (zonder lijndikte). null als er geen punten zijn. */
export function boundsOfPoints(strokes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of strokes || []) {
    for (const p of (s && s.points) || []) {
      const x = num(p[0], NaN), y = num(p[1], NaN);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
  }
  if (x0 === Infinity) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Zet halen in px om naar een verankerde groep (zonder id).
 * De maat en balk worden gekozen bij het midden van de omhullende van alle punten;
 * dat midden is ook het ankerpunt.
 * @returns { anchor, strokes } of null (geen geometrie / geen punten).
 */
export function toAnchored(geometry, strokesInPx) {
  const box = boundsOfPoints(strokesInPx);
  if (!box) return null;
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const m = nearestMeasure(geometry, cx, cy);
  if (!m) return null;
  const sh = staffHeightOf(geometry);
  const st = nearestStaff(m, cy);
  const top = st ? st.top : num(m.y);
  const fx = fxAt(m, cx);
  const fy = round((cy - top) / sh, 4);
  // Gebruik het afgeronde ankerpunt als oorsprong, zodat terugrekenen exact klopt.
  const ax = anchorX(m, { fx, n: 1 });
  const ay = top + fy * sh;

  const strokes = [];
  for (const s of strokesInPx || []) {
    if (!s || !Array.isArray(s.points) || !s.points.length) continue;
    const points = [];
    for (const p of s.points) {
      const x = num(p[0], NaN), y = num(p[1], NaN);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      points.push([round((x - ax) / sh, 3), round((y - ay) / sh, 3), round(num(p[2], 0.5), 2)]);
    }
    if (!points.length) continue;
    strokes.push({
      tool: s.tool === 'marker' ? 'marker' : 'pen',
      color: typeof s.color === 'string' ? s.color : '#212121',
      width: round(Math.max(0, num(s.width, 2)) / sh, 3),
      points,
    });
  }
  if (!strokes.length) return null;
  return {
    anchor: { measure: m.index, staff: st ? st.n : 1, fx, fy, n: 1 },
    strokes,
  };
}

/**
 * Plaatst een verankerde groep op de huidige pagina.
 * @returns array van halen in px (zelfde volgorde als group.strokes),
 *          of null als de maat niet op deze pagina staat.
 */
export function fromAnchored(geometry, group) {
  const a = group && group.anchor;
  if (!a) return null;
  if (isHiddenStaff(geometry, a.staff)) return null; // partij verborgen: niet tekenen
  const m = findMeasure(geometry, a.measure);
  if (!m) return null;
  const sh = staffHeightOf(geometry);
  let st = findStaff(m, a.staff);
  if (!st) {
    // Balk niet (meer) aanwezig: neem de eerste balk van de maat.
    const staves = Array.isArray(m.staves) ? m.staves.filter((s) => s && Number.isFinite(s.top)) : [];
    st = staves[0] || null;
  }
  const top = st ? st.top : num(m.y);
  const ax = anchorX(m, a);
  const ay = top + num(a.fy) * sh;

  const out = [];
  for (const s of Array.isArray(group.strokes) ? group.strokes : []) {
    const pts = [];
    for (const p of (s && Array.isArray(s.points)) ? s.points : []) {
      if (!Array.isArray(p)) continue;
      pts.push([ax + num(p[0]) * sh, ay + num(p[1]) * sh, num(p[2], 0.5)]);
    }
    out.push({
      tool: s && s.tool === 'marker' ? 'marker' : 'pen',
      color: s && typeof s.color === 'string' ? s.color : '#212121',
      width: Math.max(0, num(s && s.width, 0.09)) * sh,
      points: pts,
    });
  }
  return out;
}
