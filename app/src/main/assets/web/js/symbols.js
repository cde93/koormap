// symbols.js — standaardtekens op de partituur: dynamiek, vorken, articulatie, tekst.
//
// Opslag in het aantekeningendocument (versie 1, veld `symbols`, optioneel):
//   { id, type: 'dyn'|'mark'|'text', value, color, anchor }
//   { id, type: 'hairpin', value: 'cresc'|'dim', color, from, to }
// Ankers zoals bij de pen-groepen: { measure, staff, fx, fy }; ankerpunt
//   x = m.x + fx * m.w, y = staff.top + fy * staffHeight.
// Een los teken staat met zijn midden op het ankerpunt. Een vork loopt van `from` naar
// `to` (from ligt in de partituur vóór to) op de balk en hoogte van `from`; liggen de
// einden op verschillende systemen, dan wordt hij in stukken getekend.
//
// Weergave: één SVG-laag (pointer-events: none) als broertje van de stage, net als de
// canvassen van ink.js over de stage gelegd en bij 'pagerendered' opnieuw geplaatst.
//
// Invoer: capture-listeners op window, alleen als de tekenmodus aan staat.
//   - pen en muis binnen de stage: overgenomen (plaatsen, slepen, selecteren);
//   - vinger op een teken of handvat: overgenomen (selecteren/slepen);
//   - vinger elders: loopt door naar de bladerlaag (vegen = bladeren); alleen een korte
//     tik zonder veeg wordt bij het loslaten als "plaatsen" opgevat en dan tegengehouden.
// Geschiedenis en gum lopen via haken in ink.js (pushHistory, onHistory, setEraseHook).

import { anchorAt, resolveAnchor, systemsOf, staffInSystem, staffHeightOf, isHiddenStaff, fxAt, upgradeAnchor } from './anchors.js';
import { PEN_COLORS, displayColor } from './ink.js';
import { newId as syncNewId } from './sync.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const SERIF = "'Times New Roman', Georgia, serif";
const DEFAULT_COLOR = '#c62828';
const TAP_DIST = 12;        // px; verder bewogen = veeg, geen tik
const TAP_MS = 600;
const PALM_MS = 500;        // vinger negeren zo kort na de pen
const MOVE_MIN = 3;         // px voordat slepen telt (muis/pen)
const MOVE_MIN_TOUCH = 6;
const HAIRPIN_DEFAULT = 3;  // standaardlengte in balkhoogtes

const CONTROL_SELECTOR =
  'button, a[href], input, select, textarea, label, [role="button"], [role="toolbar"], ' +
  '[contenteditable=""], [contenteditable="true"], dialog, .ink-toolbar, [data-ink-ignore]';

export const SYMBOL_DEFS = [
  { key: 'dyn:pp', type: 'dyn', value: 'pp', label: 'pp', title: 'pianissimo' },
  { key: 'dyn:p', type: 'dyn', value: 'p', label: 'p', title: 'piano' },
  { key: 'dyn:mp', type: 'dyn', value: 'mp', label: 'mp', title: 'mezzopiano' },
  { key: 'dyn:mf', type: 'dyn', value: 'mf', label: 'mf', title: 'mezzoforte' },
  { key: 'dyn:f', type: 'dyn', value: 'f', label: 'f', title: 'forte' },
  { key: 'dyn:ff', type: 'dyn', value: 'ff', label: 'ff', title: 'fortissimo' },
  { key: 'dyn:sf', type: 'dyn', value: 'sf', label: 'sf', title: 'sforzando' },
  { key: 'dyn:fp', type: 'dyn', value: 'fp', label: 'fp', title: 'fortepiano' },
  { key: 'hairpin:cresc', type: 'hairpin', value: 'cresc', icon: 'cresc', title: 'Crescendovork (slepen voor lengte)' },
  { key: 'hairpin:dim', type: 'hairpin', value: 'dim', icon: 'dim', title: 'Decrescendovork (slepen voor lengte)' },
  { key: 'mark:breath', type: 'mark', value: 'breath', icon: 'breath', title: 'Ademteken' },
  { key: 'mark:caesura', type: 'mark', value: 'caesura', icon: 'caesura', title: 'Cesuur' },
  { key: 'mark:accent', type: 'mark', value: 'accent', icon: 'accent', title: 'Accent' },
  { key: 'mark:tenuto', type: 'mark', value: 'tenuto', icon: 'tenuto', title: 'Tenuto' },
  { key: 'mark:fermata', type: 'mark', value: 'fermata', icon: 'fermata', title: 'Fermate' },
  { key: 'mark:watch', type: 'mark', value: 'watch', icon: 'watch', title: 'Brilletje: kijk naar de dirigent' },
  { key: 'text:cresc.', type: 'text', value: 'cresc.', label: 'cresc.', title: 'cresc.' },
  { key: 'text:dim.', type: 'text', value: 'dim.', label: 'dim.', title: 'dim.' },
  { key: 'text:rit.', type: 'text', value: 'rit.', label: 'rit.', title: 'rit.' },
  { key: 'text:a tempo', type: 'text', value: 'a tempo', label: 'a tempo', title: 'a tempo' },
];

const TYPES = new Set(['dyn', 'hairpin', 'mark', 'text']);

const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

function num(v, d = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function round4(v) {
  return Math.round(v * 1e4) / 1e4;
}

function clone(o) {
  return o == null ? o : JSON.parse(JSON.stringify(o));
}

function validAnchor(a) {
  return !!a && typeof a === 'object' && typeof a.measure === 'number' && Number.isFinite(a.measure);
}

function safeColor(c) {
  const s = typeof c === 'string' ? c.trim() : '';
  return /^#[0-9a-f]{3,8}$/i.test(s) ? s : DEFAULT_COLOR;
}

/** Ligt anker b in de partituur vóór anker a? */
function isBefore(b, a) {
  return b.measure < a.measure || (b.measure === a.measure && num(b.fx) < num(a.fx));
}

/**
 * Vork in de juiste volgorde: from vóór to; balk en hoogte (staff, fy) komen van `a`
 * (het punt waar de gebruiker begon of dat hij versleept) en gelden voor beide einden.
 */
function orderHairpin(a, b) {
  const staff = a.staff;
  const fy = num(a.fy);
  const pa = { measure: a.measure, staff, fx: num(a.fx), fy };
  const pb = { measure: b.measure, staff, fx: num(b.fx), fy };
  if (a.n === 1) pa.n = 1; // soort anker (notengebied) hoort bij de fx, zie anchors.js
  if (b.n === 1) pb.n = 1;
  return isBefore(pb, pa) ? { from: pb, to: pa } : { from: pa, to: pb };
}

function svgEl(tag, attrs, parent) {
  const n = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const k of Object.keys(attrs)) {
      const v = attrs[k];
      if (v == null) continue;
      n.setAttribute(k, typeof v === 'number' ? String(Math.round(v * 100) / 100) : String(v));
    }
  }
  if (parent) parent.appendChild(n);
  return n;
}

let measureCtx = null;
function textWidth(text, font, size) {
  try {
    if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
    measureCtx.font = font;
    const w = measureCtx.measureText(text).width;
    if (w > 0) return w;
  } catch (_) { /* terugval hieronder */ }
  return text.length * 0.5 * size;
}

// Wereldwijd unieke id (nodig om aantekeningen van verschillende apparaten samen te voegen).
function newId(list) {
  let id;
  do {
    id = syncNewId('s');
  } while (list.some((s) => s && s.id === id));
  return id;
}

/** Tekent een los teken met zijn midden op (x, y). → omhullende { x0, y0, x1, y1 } of null. */
function drawSingle(g, s, x, y, sh, color) {
  if (s.type === 'dyn' || s.type === 'text') {
    const bold = s.type === 'dyn';
    const fs = bold ? 0.85 * sh : 0.6 * sh;
    const txt = String(s.value == null ? '' : s.value).slice(0, 40);
    if (!txt) return null;
    const font = (bold ? 'italic bold ' : 'italic ') + fs + 'px ' + SERIF;
    const w = textWidth(txt, font, fs);
    const t = svgEl('text', {
      x,
      y: y + 0.28 * fs,
      'text-anchor': 'middle',
      'font-family': SERIF,
      'font-size': fs,
      'font-style': 'italic',
      'font-weight': bold ? 'bold' : 'normal',
      fill: color,
    }, g);
    t.textContent = txt;
    return { x0: x - w / 2, x1: x + w / 2, y0: y - 0.45 * fs, y1: y + 0.4 * fs };
  }
  if (s.type !== 'mark') return null;
  const line = (w) => ({
    fill: 'none',
    stroke: color,
    'stroke-width': Math.max(1.3, w * sh),
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  });
  switch (s.value) {
    case 'breath': {
      const cy = y - 0.1 * sh;
      const r = 0.085 * sh;
      svgEl('circle', { cx: x, cy, r, fill: color }, g);
      svgEl('path', Object.assign({
        d: `M${x + r} ${cy} Q${x + r} ${cy + 0.2 * sh} ${x - 0.08 * sh} ${y + 0.24 * sh}`,
      }, line(0.06)), g);
      return { x0: x - 0.14 * sh, x1: x + 0.14 * sh, y0: y - 0.2 * sh, y1: y + 0.26 * sh };
    }
    case 'caesura': {
      const a = line(0.08);
      for (const k of [-1, 1]) {
        const ox = k * 0.1 * sh;
        svgEl('path', Object.assign({
          d: `M${x + ox - 0.13 * sh} ${y + 0.32 * sh} L${x + ox + 0.13 * sh} ${y - 0.32 * sh}`,
        }, a), g);
      }
      return { x0: x - 0.26 * sh, x1: x + 0.26 * sh, y0: y - 0.34 * sh, y1: y + 0.34 * sh };
    }
    case 'accent':
      svgEl('path', Object.assign({
        d: `M${x - 0.26 * sh} ${y - 0.15 * sh} L${x + 0.26 * sh} ${y} L${x - 0.26 * sh} ${y + 0.15 * sh}`,
      }, line(0.06)), g);
      return { x0: x - 0.28 * sh, x1: x + 0.28 * sh, y0: y - 0.17 * sh, y1: y + 0.17 * sh };
    case 'tenuto':
      svgEl('path', Object.assign({ d: `M${x - 0.24 * sh} ${y} L${x + 0.24 * sh} ${y}` }, line(0.08)), g);
      return { x0: x - 0.26 * sh, x1: x + 0.26 * sh, y0: y - 0.06 * sh, y1: y + 0.06 * sh };
    case 'fermata': {
      const base = y + 0.14 * sh;
      svgEl('path', Object.assign({
        d: `M${x - 0.36 * sh} ${base} A${0.36 * sh} ${0.34 * sh} 0 0 1 ${x + 0.36 * sh} ${base}`,
      }, line(0.07)), g);
      svgEl('circle', { cx: x, cy: base - 0.08 * sh, r: 0.065 * sh, fill: color }, g);
      return { x0: x - 0.38 * sh, x1: x + 0.38 * sh, y0: y - 0.22 * sh, y1: y + 0.18 * sh };
    }
    case 'watch': {
      // brilletje: twee glazen, een brug en twee pootjes
      const r = 0.2 * sh;
      const dx = 0.27 * sh;
      const a = line(0.06);
      svgEl('circle', Object.assign({ cx: x - dx, cy: y + 0.05 * sh, r }, a), g);
      svgEl('circle', Object.assign({ cx: x + dx, cy: y + 0.05 * sh, r }, a), g);
      svgEl('path', Object.assign({
        d: `M${x - dx + r} ${y + 0.02 * sh} Q${x} ${y - 0.08 * sh} ${x + dx - r} ${y + 0.02 * sh}` +
          ` M${x - dx - r} ${y} L${x - dx - r + 0.1 * sh} ${y - 0.3 * sh}` +
          ` M${x + dx + r} ${y} L${x + dx + r - 0.1 * sh} ${y - 0.3 * sh}`,
      }, a), g);
      return { x0: x - dx - r - 0.03 * sh, x1: x + dx + r + 0.03 * sh, y0: y - 0.32 * sh, y1: y + 0.28 * sh };
    }
    default:
      return null;
  }
}

function distToBox(b, x, y) {
  const dx = x < b.x0 ? b.x0 - x : x > b.x1 ? x - b.x1 : 0;
  const dy = y < b.y0 ? b.y0 - y : y > b.y1 ? y - b.y1 : 0;
  return Math.hypot(dx, dy);
}

/** Punt in de omhullende, met marge en een minimale treffergrootte. */
function inBox(b, x, y, pad, minHalf) {
  const cx = (b.x0 + b.x1) / 2;
  const cy = (b.y0 + b.y1) / 2;
  const hw = Math.max((b.x1 - b.x0) / 2 + pad, minHalf);
  const hh = Math.max((b.y1 - b.y0) / 2 + pad, minHalf);
  return Math.abs(x - cx) <= hw && Math.abs(y - cy) <= hh;
}

export function createSymbols({ stage, engine, annotations, ink, onChange, settings } = {}) {
  const cfg = settings || {};
  if (!stage) throw new Error('createSymbols: stage ontbreekt');
  const ann = annotations || {};
  const list = () => {
    if (!Array.isArray(ann.symbols)) ann.symbols = [];
    return ann.symbols;
  };
  for (const s of list()) {
    if (s && typeof s === 'object' && !s.id) s.id = newId(list());
  }

  const host = stage.parentElement || stage;
  const win = typeof window !== 'undefined' ? window : null;

  const layer = document.createElementNS(SVG_NS, 'svg');
  layer.setAttribute('class', 'sym-layer');
  layer.setAttribute('aria-hidden', 'true');
  layer.setAttribute('focusable', 'false');

  function ensureAttached() {
    if (layer.parentNode !== host) host.appendChild(layer);
  }
  ensureAttached();

  // ---------- toestand ----------
  let active = false;
  let current = null;      // definitie uit SYMBOL_DEFS
  let selectedId = null;
  let geometry = null;
  let items = [];          // getekende tekens: { sym, kind, boxes, handles }
  let drag = null;
  let pendingTap = null;   // vingertik die nog een veeg kan worden
  const rejected = new Set();
  let penSeenAt = -Infinity;
  let localColor = DEFAULT_COLOR;
  let renderRaf = 0;
  let resizeRaf = 0;
  let lastDark = null;
  let destroyed = false;
  const subscribers = new Set();

  const isDark = () => !!(stage.closest && stage.closest('.theme-donker'));

  function emitChange() {
    try { if (typeof onChange === 'function') onChange(); } catch (err) { console.error(err); }
  }

  function currentColor() {
    if (ink && typeof ink.getState === 'function') {
      try {
        const st = ink.getState();
        if (st && st.colors && st.colors.pen) return st.colors.pen;
      } catch (_) { /* terugval */ }
    }
    return localColor;
  }

  function getState() {
    return {
      active,
      current: current ? current.key : null,
      currentType: current ? current.type : null,
      hasSelection: !!(selectedId && findSym(selectedId)),
      color: currentColor(),
    };
  }

  function emitState() {
    const st = getState();
    for (const cb of subscribers) {
      try { cb(st); } catch (err) { console.error(err); }
    }
  }

  function findSym(id) {
    return list().find((s) => s && s.id === id) || null;
  }

  // ---------- laag plaatsen ----------
  function syncLayer() {
    let sr;
    try { sr = stage.getBoundingClientRect(); } catch (_) { return; }
    let left = 0;
    let top = 0;
    if (host !== stage) {
      const hr = host.getBoundingClientRect();
      left = sr.left - hr.left - host.clientLeft + host.scrollLeft;
      top = sr.top - hr.top - host.clientTop + host.scrollTop;
    }
    const w = Math.max(1, Math.round(sr.width));
    const h = Math.max(1, Math.round(sr.height));
    layer.style.left = left + 'px';
    layer.style.top = top + 'px';
    layer.style.width = w + 'px';
    layer.style.height = h + 'px';
    layer.setAttribute('width', String(w));
    layer.setAttribute('height', String(h));
  }

  function ensureGeometry() {
    if (geometry) return;
    try {
      if (engine && engine.page && typeof engine.getGeometry === 'function') geometry = engine.getGeometry() || null;
    } catch (_) { geometry = null; }
  }

  function hasGeometry() {
    return !!(geometry && Array.isArray(geometry.measures) && geometry.measures.length);
  }

  // ---------- vorken ----------
  /**
   * Stukken van een vork op deze pagina: [{ x0, x1, y, t0, t1, hasStart, hasEnd }]
   * (t = plaats langs de hele vork, 0..1, voor de opening), plus de handvatten.
   */
  function hairpinGeometry(s) {
    const a = s.from;
    const b = s.to;
    if (!validAnchor(a) || !validAnchor(b)) return null;
    if (isHiddenStaff(geometry, a.staff)) return null; // partij verborgen
    const swapped = isBefore(b, a);
    const A = swapped ? b : a;
    const B = swapped ? a : b;
    const sh = staffHeightOf(geometry);
    const staffN = a.staff;
    const fy = num(a.fy);
    const uA = A.measure + clamp(num(A.fx), 0, 1);
    const uB = B.measure + clamp(num(B.fx), 0, 1);
    const U = uB - uA;
    const frac = (u) => (U > 1e-6 ? clamp((u - uA) / U, 0, 1) : 0);
    const rA = resolveAnchor(geometry, A);
    const rB = resolveAnchor(geometry, B);
    const segs = [];
    for (const sys of systemsOf(geometry)) {
      const fi = sys.first.index;
      const li = sys.last.index;
      const sIn = !!rA && A.measure >= fi && A.measure <= li;
      const eIn = !!rB && B.measure >= fi && B.measure <= li;
      if (!sIn && !eIn && !(A.measure < fi && B.measure > li)) continue;
      const st = staffInSystem(sys, staffN);
      const y = sIn ? rA.y : (st ? st.top : sys.first.y) + fy * sh;
      const x0 = sIn ? rA.x : sys.x0;
      let x1 = eIn ? rB.x : sys.x1;
      if (x1 < x0 + 2) x1 = x0 + 2;
      segs.push({
        x0,
        x1,
        y,
        t0: sIn ? 0 : frac(fi),
        t1: eIn ? 1 : frac(li + 1),
        hasStart: sIn,
        hasEnd: eIn,
      });
    }
    const startSeg = segs.find((g) => g.hasStart);
    const endSeg = segs.find((g) => g.hasEnd);
    const startPt = startSeg ? { x: startSeg.x0, y: startSeg.y } : null;
    const endPt = endSeg ? { x: endSeg.x1, y: endSeg.y } : null;
    const handles = swapped ? { from: endPt, to: startPt } : { from: startPt, to: endPt };
    return { segs, handles };
  }

  function drawHairpin(g, s, sh, color) {
    const hg = hairpinGeometry(s);
    if (!hg || !hg.segs.length) return null;
    const H = 0.63 * sh; // opening aan de wijde kant
    const cresc = s.value !== 'dim';
    const open = (t) => (cresc ? t : 1 - t) * H;
    let d = '';
    const boxes = [];
    for (const seg of hg.segs) {
      const o0 = open(seg.t0) / 2;
      const o1 = open(seg.t1) / 2;
      d += `M${seg.x0} ${seg.y - o0} L${seg.x1} ${seg.y - o1} M${seg.x0} ${seg.y + o0} L${seg.x1} ${seg.y + o1} `;
      boxes.push({ x0: seg.x0, x1: seg.x1, y0: seg.y - H / 2, y1: seg.y + H / 2 });
    }
    svgEl('path', {
      d: d.trim(),
      fill: 'none',
      stroke: color,
      'stroke-width': Math.max(1.2, 0.055 * sh),
      'stroke-linecap': 'round',
    }, g);
    return { kind: 'hairpin', boxes, handles: hg.handles };
  }

  // ---------- tekenen ----------
  function drawSymbol(s, sh, dark, preview) {
    if (!s || typeof s !== 'object' || !TYPES.has(s.type)) return null;
    const g = svgEl('g', { class: preview ? 'sym-item sym-preview' : 'sym-item' }, layer);
    const color = displayColor(safeColor(s.color), dark);
    let item = null;
    try {
      if (s.type === 'hairpin') {
        item = drawHairpin(g, s, sh, color);
      } else if (validAnchor(s.anchor)) {
        const r = resolveAnchor(geometry, s.anchor);
        if (r) {
          const box = drawSingle(g, s, r.x, r.y, sh, color);
          if (box) item = { kind: 'single', boxes: [box], handles: null };
        }
      }
    } catch (err) {
      console.error('[symbols] tekenen mislukt', err);
      item = null;
    }
    if (!item) {
      g.remove();
      return null;
    }
    return item;
  }

  function drawSelection(it, sh) {
    const g = svgEl('g', { class: 'sym-selection' }, layer);
    for (const b of it.boxes) {
      const pad = Math.max(4, 0.12 * sh);
      svgEl('rect', {
        x: b.x0 - pad,
        y: b.y0 - pad,
        width: b.x1 - b.x0 + 2 * pad,
        height: b.y1 - b.y0 + 2 * pad,
        rx: 4,
        fill: 'rgba(30,136,229,0.08)',
        stroke: '#1e88e5',
        'stroke-width': 1.5,
        'stroke-dasharray': '4 3',
      }, g);
    }
    if (it.handles) {
      const r = Math.max(7, 0.2 * sh);
      for (const k of ['from', 'to']) {
        const p = it.handles[k];
        if (!p) continue;
        svgEl('circle', {
          cx: p.x,
          cy: p.y,
          r,
          fill: '#ffffff',
          stroke: '#1e88e5',
          'stroke-width': 2,
        }, g);
      }
    }
  }

  function render() {
    if (renderRaf && win) win.cancelAnimationFrame(renderRaf);
    renderRaf = 0;
    if (destroyed) return;
    while (layer.firstChild) layer.removeChild(layer.firstChild);
    hoverG = null;
    items = [];
    const dark = isDark();
    lastDark = dark;
    if (!hasGeometry()) return;
    const sh = staffHeightOf(geometry);
    const d = drag;
    let upgraded = false;
    for (const sym of list()) {
      if (!sym || typeof sym !== 'object') continue;
      // Oude ankers (deel van de hele maat) omrekenen naar het notengebied, op de plek waar
      // ze nu staan. Voor een vork beide einden, elk zodra zijn maat in beeld is.
      for (const k of ['anchor', 'from', 'to']) {
        if (validAnchor(sym[k]) && upgradeAnchor(geometry, sym[k])) upgraded = true;
      }
      const shown = d && d.sym === sym && d.temp ? d.temp : sym;
      const it = drawSymbol(shown, sh, dark, false);
      if (it) {
        it.sym = sym;
        items.push(it);
      }
    }
    if (upgraded) setTimeout(() => { if (!destroyed && typeof onChange === 'function') onChange(); }, 0);
    if (d && d.mode === 'create' && d.temp) drawSymbol(d.temp, sh, dark, true);
    if (active && selectedId) {
      const it = items.find((i) => i.sym.id === selectedId);
      if (it) drawSelection(it, sh);
    }
  }

  function scheduleRender() {
    if (!win) { render(); return; }
    if (!renderRaf) renderRaf = win.requestAnimationFrame(render);
  }

  // ---------- treffen ----------
  function hitTest(x, y, touch) {
    const pad = touch ? 10 : 6;
    const minHalf = touch ? 22 : 12;
    if (selectedId) {
      const it = items.find((i) => i.sym.id === selectedId);
      if (it && it.handles) {
        const hr = touch ? 26 : 16;
        let best = null;
        let bestD = Infinity;
        for (const k of ['from', 'to']) {
          const p = it.handles[k];
          if (!p) continue;
          const dd = Math.hypot(x - p.x, y - p.y);
          if (dd <= hr && dd < bestD) {
            best = k;
            bestD = dd;
          }
        }
        if (best) return { item: it, handle: best };
      }
    }
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      for (const b of it.boxes) {
        if (inBox(b, x, y, pad, it.kind === 'hairpin' ? Math.min(minHalf, 14) : minHalf)) return { item: it, handle: null };
      }
    }
    return null;
  }

  // ---------- wijzigingen ----------
  function record(id, index, before, after) {
    if (ink && typeof ink.pushHistory === 'function') {
      ink.pushHistory([{ list: 'symbols', id, index, before: clone(before), after: clone(after) }]);
    }
    emitChange();
  }

  function add(sym) {
    const arr = list();
    sym.id = newId(arr);
    arr.push(sym);
    record(sym.id, arr.length - 1, null, sym);
  }

  /** Eindpunt van een vork van standaardlengte die op p0 begint (binnen het systeem). */
  function defaultEnd(a0, p0) {
    const sh = staffHeightOf(geometry);
    let ex = p0.x + HAIRPIN_DEFAULT * sh;
    const sys = systemsOf(geometry).find((s) => s.measures.some((m) => m.index === a0.measure));
    if (sys) {
      if (ex > sys.x1 && sys.x1 - p0.x >= 1.5 * sh) ex = sys.x1;
      let m = sys.first;
      for (const mm of sys.measures) if (mm.x <= ex) m = mm;
      return { measure: m.index, fx: fxAt(m, ex), n: 1 };
    }
    const a = anchorAt(geometry, ex, p0.y);
    return a ? { measure: a.measure, fx: a.fx, n: 1 } : null;
  }

  /** Nieuw teken (nog zonder id) voor een plaats-gebaar. */
  function buildCreate(d) {
    const def = d.def;
    if (!def || !hasGeometry()) return null;
    if (def.type !== 'hairpin') {
      const a = anchorAt(geometry, d.p.x, d.p.y);
      return a ? { type: def.type, value: def.value, color: currentColor(), anchor: a } : null;
    }
    const a0 = d.a0;
    if (!a0) return null;
    let end = null;
    if (Math.hypot(d.p.x - d.p0.x, d.p.y - d.p0.y) < 8) {
      end = defaultEnd(a0, d.p0);
    } else {
      const a = anchorAt(geometry, d.p.x, d.p.y);
      end = a ? { measure: a.measure, fx: a.fx, n: 1 } : null;
    }
    if (!end) return null;
    return Object.assign({ type: 'hairpin', value: def.value, color: currentColor() }, orderHairpin(a0, end));
  }

  function basePoints(sym) {
    if (sym.type === 'hairpin') {
      const f = validAnchor(sym.from) ? resolveAnchor(geometry, sym.from) : null;
      const t = validAnchor(sym.to) ? resolveAnchor(geometry, sym.to) : null;
      return { from: f ? { x: f.x, y: f.y } : null, to: t ? { x: t.x, y: t.y } : null, center: null };
    }
    const c = validAnchor(sym.anchor) ? resolveAnchor(geometry, sym.anchor) : null;
    return { from: null, to: null, center: c ? { x: c.x, y: c.y } : null };
  }

  function movedHairpin(d, dx, dy) {
    const o = d.orig;
    const bf = d.base.from;
    const bt = d.base.to;
    let from;
    let to;
    if (bf) {
      from = anchorAt(geometry, bf.x + dx, bf.y + dy);
      if (!from) return d.temp;
      const at = bt ? anchorAt(geometry, bt.x + dx, bt.y + dy) : null;
      to = at || o.to;
    } else if (bt) {
      // Begin staat op een andere pagina: alleen het eind schuift (horizontaal).
      from = o.from;
      to = anchorAt(geometry, bt.x + dx, bt.y) || o.to;
    } else {
      return d.temp;
    }
    return Object.assign({}, o, orderHairpin(from, to));
  }

  function updateDrag(p) {
    const d = drag;
    if (!d) return;
    d.p = p;
    const dx = p.x - d.p0.x;
    const dy = p.y - d.p0.y;
    if (!d.moved && Math.hypot(dx, dy) >= (d.type === 'touch' ? MOVE_MIN_TOUCH : MOVE_MIN)) d.moved = true;
    if (d.mode === 'move') {
      if (!d.moved) return;
      if (d.orig.type === 'hairpin') {
        d.temp = movedHairpin(d, dx, dy);
      } else if (d.base.center) {
        const a = anchorAt(geometry, d.base.center.x + dx, d.base.center.y + dy);
        if (a) d.temp = Object.assign({}, d.orig, { anchor: a });
      }
    } else if (d.mode === 'handle') {
      if (!d.moved) return;
      const b = d.base[d.handle];
      if (!b) return;
      const a = anchorAt(geometry, b.x + dx, b.y + dy);
      if (!a) return;
      // Het begin bepaalt balk en hoogte; het eind schuift alleen langs de maten.
      const pair = d.handle === 'from'
        ? orderHairpin(a, d.orig.to)
        : orderHairpin(d.orig.from, a);
      d.temp = Object.assign({}, d.orig, pair);
    } else if (d.mode === 'create') {
      d.temp = buildCreate(d);
    } else {
      return;
    }
    scheduleRender();
  }

  function finishDrag() {
    const d = drag;
    drag = null;
    if (!d) return;
    if (d.mode === 'create') {
      const t = buildCreate(d);
      if (t) add(t);
    } else if ((d.mode === 'move' || d.mode === 'handle') && d.moved && d.temp) {
      const sym = d.sym;
      const arr = list();
      const index = arr.indexOf(sym);
      if (index >= 0) {
        const before = clone(sym);
        if (sym.type === 'hairpin') {
          sym.from = clone(d.temp.from);
          sym.to = clone(d.temp.to);
        } else {
          sym.anchor = clone(d.temp.anchor);
        }
        record(sym.id, index, before, sym);
      }
    }
    render();
    emitState();
  }

  function cancelDrag() {
    if (!drag) return;
    drag = null;
    render();
  }

  function placeAt(def, p) {
    if (!def || !hasGeometry()) return;
    const d = { def, p0: p, p, a0: def.type === 'hairpin' ? anchorAt(geometry, p.x, p.y) : null };
    const t = buildCreate(d);
    if (t) add(t);
    render();
    emitState();
  }

  function select(id) {
    if (selectedId === id) return;
    selectedId = id;
    render();
    emitState();
  }

  function deleteSelected() {
    const s = selectedId ? findSym(selectedId) : null;
    if (!s) return false;
    cancelDrag();
    const arr = list();
    const index = arr.indexOf(s);
    arr.splice(index, 1);
    selectedId = null;
    record(s.id, index, s, null);
    render();
    emitState();
    return true;
  }

  // ---------- gum (via ink.js) ----------
  function eraseHook(x, y, r, sess) {
    let hit = false;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (!it.boxes.some((b) => distToBox(b, x, y) <= r)) continue;
      const sym = it.sym;
      const arr = list();
      const idx = arr.indexOf(sym);
      if (idx < 0) continue;
      const key = 'symbols:' + sym.id;
      if (sess && !sess.has(key)) sess.set(key, { list: 'symbols', id: sym.id, index: idx, before: clone(sym) });
      arr.splice(idx, 1);
      if (selectedId === sym.id) selectedId = null;
      hit = true;
    }
    if (hit) render();
    return hit;
  }

  // ---------- invoer ----------
  function stageRect() {
    try { return stage.getBoundingClientRect(); } catch (_) { return null; }
  }

  function toStageXY(cx, cy) {
    const r = stageRect();
    if (!r) return null;
    return { x: cx - r.left, y: cy - r.top };
  }

  function pointInStage(cx, cy) {
    const r = stageRect();
    return !!r && cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom;
  }

  function isControl(target) {
    return !!(target && target.closest && target.closest(CONTROL_SELECTOR));
  }

  function accepts(e) {
    if (!stage.isConnected) return false;
    if (isControl(e.target)) return false;
    return pointInStage(e.clientX, e.clientY);
  }

  function swallow(e) {
    if (e.cancelable) e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
  }

  function capture(e) {
    try { host.setPointerCapture(e.pointerId); } catch (_) { /* niet erg */ }
  }

  function release(e) {
    try { host.releasePointerCapture(e.pointerId); } catch (_) { /* niet erg */ }
  }

  function onPointerDown(e) {
    if (destroyed) return;
    const t = now();
    if (e.pointerType === 'pen') penSeenAt = t;
    if (hoverP || hoverG) clearHover();
    if (!active) return;
    if (!accepts(e)) return;
    if (drag) {
      if (e.pointerId !== drag.id) {
        rejected.add(e.pointerId);
        swallow(e);
      }
      return;
    }
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const touch = e.pointerType === 'touch';
    if (touch && t - penSeenAt < PALM_MS) {
      rejected.add(e.pointerId);
      swallow(e);
      return;
    }
    if (touch && !e.isPrimary) {
      pendingTap = null; // tweede vinger: geen tik
      return;
    }
    if (touch && !cfg.fingerDraws) return; // vingers bladeren alleen; tekens plaatsen met de pen
    ensureGeometry();
    ensureAttached();
    syncLayer();
    if (!hasGeometry()) return;
    const p = toStageXY(e.clientX, e.clientY);
    if (!p) return;

    const hit = hitTest(p.x, p.y, touch);
    if (hit) {
      const sym = hit.item.sym;
      selectedId = sym.id;
      drag = {
        id: e.pointerId,
        type: e.pointerType,
        mode: hit.handle ? 'handle' : 'move',
        handle: hit.handle,
        sym,
        orig: clone(sym),
        base: basePoints(sym),
        p0: p,
        p,
        moved: false,
        temp: null,
      };
      swallow(e);
      capture(e);
      render();
      emitState();
      return;
    }

    if (touch) {
      // Nog niet overnemen: een veeg moet blijven bladeren.
      pendingTap = { id: e.pointerId, x: e.clientX, y: e.clientY, t };
      return;
    }

    // pen of muis
    if (selectedId) {
      selectedId = null;
      drag = { id: e.pointerId, type: e.pointerType, mode: 'none', p0: p, p, moved: false };
      swallow(e);
      capture(e);
      render();
      emitState();
      return;
    }
    if (!current) return; // niets gekozen: gewoon bladeren
    drag = {
      id: e.pointerId,
      type: e.pointerType,
      mode: 'create',
      def: current,
      p0: p,
      p,
      a0: current.type === 'hairpin' ? anchorAt(geometry, p.x, p.y) : null,
      moved: false,
      temp: null,
    };
    drag.temp = buildCreate(drag);
    swallow(e);
    capture(e);
    render();
  }

  // ---------- zweven: de pen boven het scherm toont waar het gekozen teken komt ----------
  // Licht gehouden: hooguit één keer per beeld, en alleen het ene voorbeeldteken wordt getekend.
  let hoverG = null;
  let hoverP = null;
  let hoverRaf = 0;
  let hoverOut = 0;

  function clearHover() {
    hoverP = null;
    if (hoverOut) { clearTimeout(hoverOut); hoverOut = 0; }
    if (hoverG) { if (hoverG.parentNode) hoverG.remove(); hoverG = null; }
  }

  function drawHover() {
    hoverRaf = 0;
    const p = hoverP;
    if (hoverG) { if (hoverG.parentNode) hoverG.remove(); hoverG = null; }
    if (destroyed || !p || !active || drag || !hasGeometry()) return;
    const hit = hitTest(p.x, p.y, false);
    if (hit) {
      // boven een bestaand teken: een tik pakt dat teken (of dat uiteinde van een vork) → vaag aangeven
      const sh = staffHeightOf(geometry);
      const g = svgEl('g', { class: 'sym-hover sym-hover-box' }, layer);
      if (hit.handle && hit.item.handles && hit.item.handles[hit.handle]) {
        const hp = hit.item.handles[hit.handle];
        svgEl('circle', { cx: hp.x, cy: hp.y, r: Math.max(7, 0.2 * sh) + 5, fill: 'rgba(30,136,229,0.18)', stroke: '#1e88e5', 'stroke-width': 1.5 }, g);
      } else if (hit.item.sym.id !== selectedId) {
        const pad = Math.max(4, 0.12 * sh);
        for (const b of hit.item.boxes) {
          svgEl('rect', {
            x: b.x0 - pad, y: b.y0 - pad, width: b.x1 - b.x0 + 2 * pad, height: b.y1 - b.y0 + 2 * pad, rx: 4,
            fill: 'rgba(30,136,229,0.06)', stroke: '#1e88e5', 'stroke-width': 1.2, 'stroke-dasharray': '3 3',
          }, g);
        }
      }
      hoverG = g;
      return;
    }
    if (!current || selectedId) return;
    const t = buildCreate({ def: current, p0: p, p, a0: current.type === 'hairpin' ? anchorAt(geometry, p.x, p.y) : null });
    if (!t) return;
    if (drawSymbol(t, staffHeightOf(geometry), isDark(), true)) {
      hoverG = layer.lastChild;
      if (hoverG) hoverG.setAttribute('class', 'sym-item sym-preview sym-hover');
    }
  }

  function isHover(e) {
    if (e.pointerType === 'pen') return !(e.pressure > 0);
    return e.pointerType === 'mouse' && e.buttons === 0;
  }

  function onHover(e) {
    if (hoverOut) { clearTimeout(hoverOut); hoverOut = 0; }
    if (!active || !accepts(e)) { if (hoverP || hoverG) clearHover(); return; }
    ensureGeometry();
    hoverP = toStageXY(e.clientX, e.clientY);
    if (!hoverRaf && win) hoverRaf = win.requestAnimationFrame(drawHover);
  }

  function onPointerOut(e) {
    if (destroyed || (!hoverP && !hoverG)) return;
    if (e.pointerType !== 'pen' && e.pointerType !== 'mouse') return;
    // de pen is weg (of gaat naar een ander element: dan volgt er meteen weer een beweging)
    if (!hoverOut) hoverOut = setTimeout(() => { hoverOut = 0; clearHover(); }, 90);
  }

  /** Voor de gum-aanwijzing in ink.js: vakken van de tekens die op (x, y) gewist zouden worden. */
  function eraseProbe(x, y, r) {
    const out = [];
    for (const it of items) if (it.boxes.some((b) => distToBox(b, x, y) <= r)) out.push(...it.boxes);
    return out;
  }

  function onPointerMove(e) {
    if (destroyed) return;
    if (e.pointerType === 'pen') penSeenAt = now();
    if (rejected.has(e.pointerId)) { swallow(e); return; }
    if (!drag && !pendingTap && isHover(e)) { onHover(e); return; }
    if (pendingTap && e.pointerId === pendingTap.id) {
      if (Math.hypot(e.clientX - pendingTap.x, e.clientY - pendingTap.y) > TAP_DIST) pendingTap = null;
      return;
    }
    const d = drag;
    if (!d || e.pointerId !== d.id) return;
    swallow(e);
    const p = toStageXY(e.clientX, e.clientY);
    if (p) updateDrag(p);
  }

  function onPointerUp(e) {
    if (destroyed) return;
    if (rejected.delete(e.pointerId)) { swallow(e); return; }
    if (pendingTap && e.pointerId === pendingTap.id) {
      const pt = pendingTap;
      pendingTap = null;
      if (!active) return;
      const moved = Math.hypot(e.clientX - pt.x, e.clientY - pt.y);
      if (moved > TAP_DIST || now() - pt.t > TAP_MS) return; // veeg: bladerlaag handelt het af
      if (selectedId) {
        swallow(e);
        select(null);
        return;
      }
      if (!current) return;
      swallow(e);
      ensureGeometry();
      const p = toStageXY(pt.x, pt.y);
      if (p) placeAt(current, p);
      return;
    }
    const d = drag;
    if (!d || e.pointerId !== d.id) return;
    swallow(e);
    const p = toStageXY(e.clientX, e.clientY);
    if (p && d.mode !== 'none') updateDrag(p);
    finishDrag(); // eerst afronden: lostpointercapture breekt anders het slepen af
    release(e);
  }

  function onPointerCancel(e) {
    if (destroyed) return;
    if (rejected.delete(e.pointerId)) return;
    if (pendingTap && e.pointerId === pendingTap.id) pendingTap = null;
    if (drag && e.pointerId === drag.id) cancelDrag();
  }

  function onLostCapture(e) {
    if (drag && e.pointerId === drag.id) cancelDrag();
  }

  // ---------- engine-koppeling ----------
  function onPageRendered(geo) {
    if (destroyed) return;
    let g = geo;
    if (!g) {
      try { g = engine && engine.getGeometry ? engine.getGeometry() : null; } catch (_) { g = null; }
    }
    geometry = g || null;
    drag = null;
    pendingTap = null;
    ensureAttached();
    syncLayer();
    render();
  }

  function onResize() {
    if (destroyed || resizeRaf || !win) return;
    resizeRaf = win.requestAnimationFrame(() => {
      resizeRaf = 0;
      if (!destroyed) syncLayer();
    });
  }

  function onHistory() {
    if (destroyed) return;
    drag = null;
    if (selectedId && !findSym(selectedId)) selectedId = null;
    render();
    emitState();
  }

  if (win) {
    win.addEventListener('pointerdown', onPointerDown, true);
    win.addEventListener('pointermove', onPointerMove, true);
    win.addEventListener('pointerup', onPointerUp, true);
    win.addEventListener('pointercancel', onPointerCancel, true);
    win.addEventListener('pointerout', onPointerOut, true);
    win.addEventListener('resize', onResize);
  }
  host.addEventListener('lostpointercapture', onLostCapture, true);

  let ro = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(onResize);
    ro.observe(stage);
    if (host !== stage) ro.observe(host);
  }

  let mo = null;
  if (typeof MutationObserver !== 'undefined') {
    mo = new MutationObserver(() => {
      if (!destroyed && isDark() !== lastDark) render();
    });
    for (let el = stage; el && el.nodeType === 1; el = el.parentElement) {
      mo.observe(el, { attributes: true, attributeFilter: ['class'] });
    }
  }

  if (engine && typeof engine.on === 'function') engine.on('pagerendered', onPageRendered);

  let unsubHistory = () => {};
  let unsubInk = () => {};
  if (ink) {
    if (typeof ink.setEraseHook === 'function') ink.setEraseHook(eraseHook);
    if (typeof ink.setEraseProbe === 'function') ink.setEraseProbe(eraseProbe);
    if (typeof ink.onHistory === 'function') unsubHistory = ink.onHistory(onHistory);
    // penkleur gewijzigd: palet bijwerken
    if (typeof ink.subscribe === 'function') unsubInk = ink.subscribe(() => emitState());
  }

  ensureGeometry();
  syncLayer();
  render();

  // ---------- publieke interface ----------
  return {
    get active() { return active; },
    get current() { return current ? current.key : null; },
    get hasSelection() { return !!(selectedId && findSym(selectedId)); },
    get color() { return currentColor(); },
    getState,
    setActive(on) {
      const next = !!on;
      if (next === active) return;
      if (!next) {
        drag = null;
        pendingTap = null;
        selectedId = null;
      }
      active = next;
      host.classList.toggle('sym-active', active);
      render();
      emitState();
    },
    /** key uit SYMBOL_DEFS (bijv. 'dyn:mf') of null. */
    setCurrent(key) {
      current = SYMBOL_DEFS.find((d) => d.key === key) || null;
      emitState();
    },
    /** Kleur voor nieuwe tekens (= penkleur van ink); kleurt ook het geselecteerde teken. */
    setColor(c) {
      if (typeof c !== 'string' || !c) return;
      if (ink && typeof ink.setColor === 'function' && !ink.tool) ink.setColor(c);
      localColor = c;
      const s = selectedId ? findSym(selectedId) : null;
      if (s && s.color !== c) {
        const index = list().indexOf(s);
        const before = clone(s);
        s.color = c;
        record(s.id, index, before, s);
        render();
      }
      emitState();
    },
    deleteSelected,
    /** Escape: slepen afbreken, anders selectie opheffen, anders de modus uit. */
    escape() {
      if (drag) { cancelDrag(); return; }
      if (selectedId) { select(null); return; }
      this.setActive(false);
    },
    subscribe(cb) {
      if (typeof cb !== 'function') return () => {};
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
    redraw() {
      if (destroyed) return;
      syncLayer();
      render();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      drag = null;
      if (win) {
        if (renderRaf) win.cancelAnimationFrame(renderRaf);
        if (resizeRaf) win.cancelAnimationFrame(resizeRaf);
        win.removeEventListener('pointerdown', onPointerDown, true);
        win.removeEventListener('pointermove', onPointerMove, true);
        win.removeEventListener('pointerup', onPointerUp, true);
        win.removeEventListener('pointercancel', onPointerCancel, true);
        win.removeEventListener('pointerout', onPointerOut, true);
        win.removeEventListener('resize', onResize);
      }
      host.removeEventListener('lostpointercapture', onLostCapture, true);
      if (ro) ro.disconnect();
      if (mo) mo.disconnect();
      if (engine && typeof engine.off === 'function') {
        try { engine.off('pagerendered', onPageRendered); } catch (_) { /* negeren */ }
      }
      try {
        if (ink && typeof ink.setEraseHook === 'function') ink.setEraseHook(null);
        unsubHistory();
        unsubInk();
      } catch (_) { /* negeren */ }
      host.classList.remove('sym-active');
      layer.remove();
      subscribers.clear();
      items = [];
    },
  };
}

// ---------- palet ----------

const ICONS = {
  cresc: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 6.5L3 12l18 5.5"/></svg>',
  dim: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6.5L21 12 3 17.5"/></svg>',
  breath: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8.5" r="2.6" fill="currentColor" stroke="none"/><path d="M14.5 8.8c0 3.6-1.6 6.5-4.6 8.4"/></svg>',
  caesura: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 19L11 5M13 19L18 5"/></svg>',
  accent: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 8.5l10 3.5-10 3.5"/></svg>',
  tenuto: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12" stroke-width="2.6"/></svg>',
  watch: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6.5" cy="14" r="3.7"/><circle cx="17.5" cy="14" r="3.7"/><path d="M10.2 13.4c1.1-1 2.5-1 3.6 0M2.8 13.5L4.6 6.5M21.2 13.5l-1.8-7"/></svg>',
  fermata: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 16.5a8 8 0 0 1 16 0"/><circle cx="12" cy="14.5" r="1.7" fill="currentColor" stroke="none"/></svg>',
};

function div(cls) {
  const d = document.createElement('div');
  d.className = cls;
  return d;
}

function button(cls, title, content) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.title = title;
  b.setAttribute('aria-label', title);
  if (content != null) b.textContent = content;
  return b;
}

/**
 * Vult `el` met het tekenpalet (blijft open tijdens het plaatsen).
 * `el` moet binnen de partituurweergave liggen; pointer-events worden hier tegengehouden
 * zodat ze niet als bladergebaar tellen.
 */
export function mountSymbolPalette(el, sym) {
  if (!el || !sym) return { unmount() {} };
  el.classList.add('sym-panel');
  el.setAttribute('data-ink-ignore', '');
  el.setAttribute('role', 'toolbar');
  el.setAttribute('aria-label', 'Tekens');

  const stop = (e) => e.stopPropagation();
  const stopped = ['pointerdown', 'pointerup', 'pointermove', 'pointercancel', 'touchstart', 'touchend'];
  for (const t of stopped) el.addEventListener(t, stop);

  const rowA = div('sym-row');
  const groups = {
    dyn: div('sym-group sym-group-dyn'),
    hairpin: div('sym-group'),
    mark: div('sym-group'),
    text: div('sym-group'),
  };
  const symButtons = SYMBOL_DEFS.map((def) => {
    const b = button('sym-btn sym-' + def.type, def.title, null);
    b.dataset.key = def.key;
    b.setAttribute('aria-pressed', 'false');
    if (def.icon && ICONS[def.icon]) {
      b.innerHTML = ICONS[def.icon];
    } else {
      const s = document.createElement('span');
      s.className = def.type === 'dyn' ? 'sym-glyph-dyn' : 'sym-glyph-text';
      s.textContent = def.label;
      b.appendChild(s);
    }
    b.addEventListener('click', () => sym.setCurrent(sym.current === def.key ? null : def.key));
    groups[def.type].appendChild(b);
    return b;
  });
  rowA.append(groups.dyn, groups.hairpin, groups.mark, groups.text);

  const rowB = div('sym-row sym-row-ctl');
  const hint = document.createElement('span');
  hint.className = 'sym-hint';
  const colors = div('sym-group sym-colors');
  colors.setAttribute('role', 'group');
  colors.setAttribute('aria-label', 'Kleur');
  const swatches = PEN_COLORS.map(([c, name]) => {
    const b = button('ink-btn ink-swatch sym-swatch', 'Kleur ' + name.toLowerCase(), null);
    b.dataset.color = c;
    const dot = document.createElement('span');
    dot.className = 'ink-dot';
    dot.style.background = c;
    b.appendChild(dot);
    b.addEventListener('click', () => sym.setColor(c));
    colors.appendChild(b);
    return b;
  });
  const delBtn = button('sym-btn sym-wide', 'Geselecteerd teken verwijderen', 'Verwijderen');
  delBtn.addEventListener('click', () => sym.deleteSelected());
  const posBtn = button('sym-btn sym-wide', 'Palet boven of onder plaatsen', '⇅');
  posBtn.addEventListener('click', () => el.classList.toggle('sym-top'));
  const doneBtn = button('sym-btn sym-wide sym-done', 'Tekens plaatsen beëindigen', 'Klaar');
  doneBtn.addEventListener('click', () => sym.setActive(false));
  rowB.append(hint, colors, delBtn, posBtn, doneBtn);

  el.append(rowA, rowB);

  function render(st) {
    const s = st || sym.getState();
    for (const b of symButtons) {
      const on = b.dataset.key === s.current;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    const col = String(s.color || '').toLowerCase();
    for (const b of swatches) {
      const on = (b.dataset.color || '').toLowerCase() === col;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    delBtn.disabled = !s.hasSelection;
    if (s.hasSelection) {
      hint.textContent = 'Sleep om te verplaatsen; bij een vork de bolletjes voor begin en eind. Tik ernaast om te deselecteren.';
    } else if (!s.current) {
      hint.textContent = 'Kies een teken. Tik op een geplaatst teken om het te bewerken.';
    } else if (s.currentType === 'hairpin') {
      hint.textContent = 'Sleep van begin naar eind (tik = standaardlengte).';
    } else {
      hint.textContent = 'Tik op de partituur om te plaatsen.';
    }
  }

  const unsub = sym.subscribe(render);
  render();

  return {
    unmount() {
      unsub();
      for (const t of stopped) el.removeEventListener(t, stop);
      el.textContent = '';
      el.classList.remove('sym-panel', 'sym-top');
    },
  };
}
