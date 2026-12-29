// ink.js — penlaag voor aantekeningen, verankerd aan maten (zie PLAN.md).
//
// Opbouw: twee doorzichtige canvassen (vaste halen + haal in uitvoering) als broertjes
// van `stage` in stage.parentElement, precies over de stage gelegd. De canvassen hebben
// altijd `pointer-events: none`; invoer wordt opgevangen met listeners in de
// capture-fase op `window`. Pen/muis-events binnen de stage worden overgenomen
// (preventDefault + stopPropagation) als er een tekengereedschap actief is; vinger-events
// worden niet aangeraakt (tenzij settings.fingerDraws of handpalmonderdrukking), zodat ze
// gewoon bij de bladerlaag aankomen.

import { toAnchored, fromAnchored, staffHeightOf, upgradeAnchor } from './anchors.js';
import { icon } from './icons.js';
import { newId as syncNewId } from './sync.js';

export const PEN_COLORS = [
  ['#c62828', 'Rood'],
  ['#1565c0', 'Blauw'],
  ['#2e7d32', 'Groen'],
  ['#212121', 'Zwart'],
];
export const MARKER_COLORS = [
  ['#ffeb3b', 'Geel'],
  ['#76ff03', 'Groen'],
  ['#ff4fa3', 'Roze'],
];
// Diktes in eenheden van balkhoogte (zelfde eenheid als `width` in het opslagformaat).
export const PEN_WIDTHS = [
  [0.05, 'Dun'],
  [0.09, 'Middel'],
  [0.15, 'Dik'],
];
export const MARKER_WIDTHS = [
  [0.5, 'Smal'],
  [0.8, 'Middel'],
  [1.1, 'Breed'],
];

const TOOLS = ['pen', 'marker', 'eraser'];
const GROUP_TIME_MS = 1200;      // max. pauze tussen halen van één groep
const GROUP_DIST_STAFF = 1.5;    // max. afstand tot de vorige groep, in balkhoogtes
const PALM_MS = 500;             // aanrakingen negeren na een pen-haal
const PEN_HOVER_MS = 300;        // aanrakingen negeren terwijl de pen boven het scherm zweeft
const PEN_NEAR_MAX_MS = 4000;    // zo lang telt een pen die zich niet meer meldt nog als "boven het scherm"
const PEN_IDLE_MS = 1500;        // hetzelfde, als niemand het weggaan van de pen meldt (browser)
const PEN_GONE_MS = 400;         // en zo lang nadat hij weg is
const CLICK_SUPPRESS_MS = 500;
const HISTORY_MAX = 100;
const MIN_POINT_DIST = 0.6;      // px; dichter opeenvolgende punten overslaan
const MAX_CANVAS_AREA = 16e6;    // apparaatpixels per canvas

// Weergavekleuren in het donkere thema (opgeslagen kleur blijft ongewijzigd).
const DARK_MAP = {
  '#212121': '#ececec',
  '#000000': '#ececec',
  '#000': '#ececec',
  '#c62828': '#ff7070',
  '#1565c0': '#6cb6ff',
  '#2e7d32': '#7ed67e',
};

const CONTROL_SELECTOR =
  'button, a[href], input, select, textarea, label, [role="button"], [role="toolbar"], ' +
  '[contenteditable=""], [contenteditable="true"], dialog, .ink-toolbar, [data-ink-ignore]';

const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

function clone(o) {
  return o == null ? o : JSON.parse(JSON.stringify(o));
}

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function pressureFactor(p) {
  const q = p > 0 && p <= 1 ? p : 0.5;
  return 0.35 + 1.3 * q; // 0.5 → 1.0
}

function luminance(hex) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const r = parseInt(h.slice(0, 2), 16) / 255;
  const g = parseInt(h.slice(2, 4), 16) / 255;
  const b = parseInt(h.slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function displayColor(color, dark) {
  const c = typeof color === 'string' ? color.trim().toLowerCase() : '#212121';
  if (!dark) return c;
  if (DARK_MAP[c]) return DARK_MAP[c];
  const l = luminance(c);
  if (l !== null && l < 0.2) return '#ececec';
  return c;
}

function boundsOf(strokes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of strokes || []) {
    const hw = (s.width || 0) / 2;
    for (const p of s.points || []) {
      if (p[0] - hw < x0) x0 = p[0] - hw;
      if (p[1] - hw < y0) y0 = p[1] - hw;
      if (p[0] + hw > x1) x1 = p[0] + hw;
      if (p[1] + hw > y1) y1 = p[1] + hw;
    }
  }
  if (x0 === Infinity) return null;
  return { x0, y0, x1, y1 };
}

function rectDistance(a, b) {
  if (!a || !b) return Infinity;
  const dx = Math.max(0, a.x0 - b.x1, b.x0 - a.x1);
  const dy = Math.max(0, a.y0 - b.y1, b.y0 - a.y1);
  return Math.hypot(dx, dy);
}

function distToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay;
  const len2 = vx * vx + vy * vy;
  let t = len2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function strokeHit(s, x, y, r) {
  const pts = s.points || [];
  if (!pts.length) return false;
  if (pts.length === 1) return Math.hypot(pts[0][0] - x, pts[0][1] - y) <= r;
  for (let i = 1; i < pts.length; i++) {
    if (distToSegment(x, y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= r) return true;
  }
  return false;
}

/** Tekent één haal (in px) met kwadratische curves door de middelpunten. */
function drawStroke(ctx, s, dark) {
  const pts = s && s.points;
  if (!pts || !pts.length) return;
  const color = displayColor(s.color, dark);
  const w = Math.max(0.5, s.width || 2);
  const n = pts.length;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = color;
  ctx.fillStyle = color;

  if (s.tool === 'marker') {
    // Constante dikte, halfdoorzichtig, als één pad zodat overlap niet donkerder wordt.
    ctx.globalAlpha = dark ? 0.42 : 0.35;
    if (n === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0], pts[0][1], w / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.lineWidth = w;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < n - 1; i++) {
        ctx.quadraticCurveTo(pts[i][0], pts[i][1], (pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2);
      }
      ctx.lineTo(pts[n - 1][0], pts[n - 1][1]);
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  if (n === 1) {
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], (w * pressureFactor(pts[0][2])) / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  let constant = true;
  for (let i = 1; i < n; i++) {
    if (pts[i][2] !== pts[0][2]) { constant = false; break; }
  }

  if (constant) {
    ctx.lineWidth = w * pressureFactor(pts[0][2]);
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < n - 1; i++) {
      ctx.quadraticCurveTo(pts[i][0], pts[i][1], (pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2);
    }
    ctx.lineTo(pts[n - 1][0], pts[n - 1][1]);
    ctx.stroke();
  } else {
    // Wisselende dikte: elk stuk apart, met ronde uiteinden sluiten ze naadloos aan.
    let sx = pts[0][0], sy = pts[0][1];
    for (let i = 1; i < n; i++) {
      const p = pts[i];
      let ex, ey;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      if (i < n - 1) {
        const q = pts[i + 1];
        ex = (p[0] + q[0]) / 2;
        ey = (p[1] + q[1]) / 2;
        ctx.quadraticCurveTo(p[0], p[1], ex, ey);
      } else {
        ex = p[0];
        ey = p[1];
        ctx.lineTo(ex, ey);
      }
      ctx.lineWidth = w * pressureFactor((pts[i - 1][2] + p[2]) / 2);
      ctx.stroke();
      sx = ex;
      sy = ey;
    }
  }
  ctx.restore();
}

// Wereldwijd unieke id (nodig om aantekeningen van verschillende apparaten samen te voegen).
function newId(groups) {
  let id;
  do {
    id = syncNewId('g');
  } while (groups.some((g) => g && g.id === id));
  return id;
}

export function createInk({ stage, engine, annotations, settings, onChange } = {}) {
  if (!stage) throw new Error('createInk: stage ontbreekt');
  const ann = annotations || {};
  const cfg = settings || {};
  let penAuto = false;
  let penButtonDown = false; // knop op de pen ingedrukt (gemeld door de Android-app)
  const groups = () => {
    if (!Array.isArray(ann.groups)) ann.groups = [];
    return ann.groups;
  };
  groups();
  // Geschiedenis kan ook stappen van andere lagen bevatten (bijv. symbols.js):
  // een wijziging met `list: 'symbols'` werkt op annotations.symbols.
  const listOf = (name) => {
    if (!name || name === 'groups') return groups();
    if (!Array.isArray(ann[name])) ann[name] = [];
    return ann[name];
  };
  let eraseHook = null;            // (x, y, r, sessie) → true als er iets geraakt is
  const historyListeners = new Set();

  const host = stage.parentElement || stage;
  const win = typeof window !== 'undefined' ? window : null;

  // Zorg dat de host een positioneringscontext is voor de absolute canvassen.
  let restoreHostPosition = null;
  try {
    if (host !== stage && getComputedStyle(host).position === 'static') {
      restoreHostPosition = host.style.position;
      host.style.position = 'relative';
    }
  } catch (_) { /* negeren */ }

  const mainCanvas = document.createElement('canvas');
  mainCanvas.className = 'ink-layer ink-layer-main';
  mainCanvas.setAttribute('aria-hidden', 'true');
  const liveCanvas = document.createElement('canvas');
  liveCanvas.className = 'ink-layer ink-layer-live';
  liveCanvas.setAttribute('aria-hidden', 'true');
  const mainCtx = mainCanvas.getContext('2d');
  const liveCtx = liveCanvas.getContext('2d');

  function ensureAttached() {
    if (mainCanvas.parentNode !== host) host.appendChild(mainCanvas);
    if (liveCanvas.parentNode !== host) host.appendChild(liveCanvas);
    // Altijd als laatste kinderen, zodat ze boven de SVG liggen.
    if (host.lastChild !== liveCanvas) {
      host.appendChild(mainCanvas);
      host.appendChild(liveCanvas);
    }
  }
  ensureAttached();

  // ---------- toestand ----------
  let tool = null;
  const colors = { pen: PEN_COLORS[0][0], marker: MARKER_COLORS[0][0] };
  const widths = { pen: PEN_WIDTHS[1][0], marker: MARKER_WIDTHS[1][0] };
  let geometry = null;
  let dpr = 1;
  let cssW = 0, cssH = 0;
  let rendered = [];       // [{ group, px: [stroke in px], bbox }]
  let active = null;       // haal in uitvoering
  let openGroup = null;    // { id, px, bbox, endTime, geometry }
  const undoStack = [];
  const redoStack = [];
  let palmUntil = 0;
  let penSeenAt = -Infinity;
  let suppressClickUntil = 0;
  const rejected = new Set();
  let liveRaf = 0;
  let resizeRaf = 0;
  let destroyed = false;
  let lastDark = null;
  let restoreTouchAction = null;
  const subscribers = new Set();

  const sh = () => staffHeightOf(geometry);
  const isDark = () => !!(stage.closest && stage.closest('.theme-donker'));
  const toolKey = () => (tool === 'marker' ? 'marker' : 'pen');

  function emitChange() {
    try { if (typeof onChange === 'function') onChange(); } catch (err) { console.error(err); }
  }

  function getState() {
    const k = toolKey();
    return {
      tool,
      color: colors[k],
      width: widths[k],
      colors: { ...colors },
      widths: { ...widths },
      canUndo: undoStack.length > 0,
      canRedo: redoStack.length > 0,
    };
  }

  function emitState() {
    const st = getState();
    for (const cb of subscribers) {
      try { cb(st); } catch (err) { console.error(err); }
    }
  }

  // ---------- canvas & tekenen ----------
  function syncCanvas() {
    let sr;
    try { sr = stage.getBoundingClientRect(); } catch (_) { return false; }
    let left = 0, top = 0;
    if (host !== stage) {
      const hr = host.getBoundingClientRect();
      left = sr.left - hr.left - host.clientLeft + host.scrollLeft;
      top = sr.top - hr.top - host.clientTop + host.scrollTop;
    }
    const w = Math.max(1, Math.round(sr.width));
    const h = Math.max(1, Math.round(sr.height));
    for (const c of [mainCanvas, liveCanvas]) {
      c.style.left = left + 'px';
      c.style.top = top + 'px';
      c.style.width = w + 'px';
      c.style.height = h + 'px';
    }
    let ratio = (win && win.devicePixelRatio) || 1;
    if (w * h * ratio * ratio > MAX_CANVAS_AREA) ratio = Math.sqrt(MAX_CANVAS_AREA / (w * h));
    const pw = Math.max(1, Math.round(w * ratio));
    const ph = Math.max(1, Math.round(h * ratio));
    if (pw === mainCanvas.width && ph === mainCanvas.height && ratio === dpr && w === cssW && h === cssH) {
      return false;
    }
    dpr = ratio;
    cssW = w;
    cssH = h;
    for (const c of [mainCanvas, liveCanvas]) {
      c.width = pw;
      c.height = ph;
    }
    return true;
  }

  function clearCtx(ctx, canvas) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /** Herberekent de px-posities van alle groepen op deze pagina en tekent ze. */
  function rebuild() {
    rendered = [];
    if (geometry && Array.isArray(geometry.measures) && geometry.measures.length) {
      let upgraded = false;
      for (const g of groups()) {
        if (!g || !g.anchor) continue;
        // Oud anker (deel van de hele maat) omrekenen naar het notengebied, zie anchors.js.
        if (upgradeAnchor(geometry, g.anchor)) upgraded = true;
        let px = null;
        try { px = fromAnchored(geometry, g); } catch (err) { console.error(err); }
        if (!px) continue;
        rendered.push({ group: g, px, bbox: boundsOf(px) });
      }
      if (upgraded) setTimeout(() => { try { if (typeof onChange === 'function') onChange(); } catch (err) { console.error(err); } }, 0);
    }
    paint();
  }

  /** Tekent de gecachete groepen opnieuw (markeerstift eerst, pen erboven). */
  function paint() {
    clearCtx(mainCtx, mainCanvas);
    const dark = isDark();
    lastDark = dark;
    for (const pass of ['marker', 'pen']) {
      for (const e of rendered) {
        for (const s of e.px) {
          if ((s.tool === 'marker') === (pass === 'marker')) drawStroke(mainCtx, s, dark);
        }
      }
    }
  }

  function scheduleLive() {
    if (!liveRaf && win) liveRaf = win.requestAnimationFrame(drawLive);
  }

  function drawLive() {
    liveRaf = 0;
    clearCtx(liveCtx, liveCanvas);
    const a = active;
    if (!a) { if (hover) drawHover(); return; }
    if (a.tool === 'eraser') {
      if (a.cursor) {
        liveCtx.save();
        liveCtx.beginPath();
        liveCtx.arc(a.cursor[0], a.cursor[1], eraserRadius(), 0, Math.PI * 2);
        liveCtx.lineWidth = 1.5;
        liveCtx.strokeStyle = isDark() ? 'rgba(255,255,255,0.7)' : 'rgba(0,0,0,0.55)';
        liveCtx.setLineDash([4, 3]);
        liveCtx.stroke();
        liveCtx.restore();
      }
      return;
    }
    drawStroke(liveCtx, { tool: a.tool, color: a.color, width: a.width * sh(), points: a.points }, isDark());
  }

  function clearLive() {
    if (liveRaf && win) win.cancelAnimationFrame(liveRaf);
    liveRaf = 0;
    clearCtx(liveCtx, liveCanvas);
  }

  // ---------- groepen & geschiedenis ----------
  function findGroup(id) {
    return groups().find((g) => g && g.id === id) || null;
  }

  function closeOpenGroup() {
    openGroup = null;
  }

  function pushOp(changes) {
    if (!changes.length) return;
    undoStack.push(changes);
    if (undoStack.length > HISTORY_MAX) undoStack.shift();
    redoStack.length = 0;
  }

  function notifyHistory(changes) {
    for (const cb of historyListeners) {
      try { cb(changes); } catch (err) { console.error(err); }
    }
  }

  // change: { id, index, before: group|null, after: group|null, list?: 'symbols' }
  function applyChanges(changes, key) {
    const list = key === 'before' ? changes.slice().reverse() : changes;
    for (const c of list) {
      const gs = listOf(c.list);
      const i = gs.findIndex((g) => g && g.id === c.id);
      if (i >= 0) gs.splice(i, 1);
      const state = c[key];
      if (state) {
        const idx = Math.max(0, Math.min(isFiniteNum(c.index) ? c.index : gs.length, gs.length));
        gs.splice(idx, 0, clone(state));
      }
    }
  }

  function undo() {
    if (active) return;
    const ch = undoStack.pop();
    if (!ch) return;
    closeOpenGroup();
    applyChanges(ch, 'before');
    redoStack.push(ch);
    rebuild();
    notifyHistory(ch);
    emitChange();
    emitState();
  }

  function redo() {
    if (active) return;
    const ch = redoStack.pop();
    if (!ch) return;
    closeOpenGroup();
    applyChanges(ch, 'after');
    undoStack.push(ch);
    rebuild();
    notifyHistory(ch);
    emitChange();
    emitState();
  }

  function commitStroke(a) {
    if (!geometry || !Array.isArray(geometry.measures) || !geometry.measures.length) return;
    const s = sh();
    const pxStroke = { tool: a.tool, color: a.color, width: a.width * s, points: a.points };
    const strokeBox = boundsOf([pxStroke]);
    const gs = groups();
    let g = null;
    let change = null;

    if (
      openGroup &&
      openGroup.geometry === geometry &&
      a.startTime - openGroup.endTime <= GROUP_TIME_MS &&
      rectDistance(openGroup.bbox, strokeBox) <= GROUP_DIST_STAFF * s
    ) {
      const existing = findGroup(openGroup.id);
      if (existing) {
        const pxs = openGroup.px.concat([pxStroke]);
        const anch = toAnchored(geometry, pxs);
        if (anch) {
          const before = clone(existing);
          const index = gs.indexOf(existing);
          existing.anchor = anch.anchor;
          existing.strokes = anch.strokes;
          openGroup.px = pxs;
          g = existing;
          change = { id: g.id, index, before, after: clone(g) };
        }
      }
    }

    if (!g) {
      const anch = toAnchored(geometry, [pxStroke]);
      if (!anch) return;
      g = { id: newId(gs), anchor: anch.anchor, strokes: anch.strokes };
      gs.push(g);
      openGroup = { id: g.id, px: [pxStroke], geometry };
      change = { id: g.id, index: gs.length - 1, before: null, after: clone(g) };
    }

    openGroup.bbox = boundsOf(openGroup.px);
    openGroup.endTime = now();
    pushOp([change]);

    const entry = { group: g, px: openGroup.px.slice(), bbox: openGroup.bbox };
    const ri = rendered.findIndex((e) => e.group === g);
    if (ri >= 0) rendered[ri] = entry;
    else rendered.push(entry);

    if (pxStroke.tool === 'marker') paint(); // markeerstift hoort onder de penhalen
    else drawStroke(mainCtx, pxStroke, isDark());

    emitChange();
    emitState();
  }

  // ---------- gum ----------
  function eraserRadius() {
    return Math.max(10, 0.35 * sh());
  }

  function eraseAt(x, y, sess) {
    const r = eraserRadius();
    let hit = false;
    for (let gi = rendered.length - 1; gi >= 0; gi--) {
      const e = rendered[gi];
      const b = e.bbox;
      if (!b || x < b.x0 - r || x > b.x1 + r || y < b.y0 - r || y > b.y1 + r) continue;
      const g = e.group;
      for (let si = e.px.length - 1; si >= 0; si--) {
        const s = e.px[si];
        if (!strokeHit(s, x, y, r + (s.width || 0) / 2)) continue;
        if (!sess.has(g.id)) sess.set(g.id, { id: g.id, index: groups().indexOf(g), before: clone(g) });
        if (Array.isArray(g.strokes)) g.strokes.splice(si, 1);
        e.px.splice(si, 1);
        hit = true;
      }
      if (!Array.isArray(g.strokes) || !g.strokes.length) {
        const gs = groups();
        const i = gs.indexOf(g);
        if (i >= 0) gs.splice(i, 1);
        rendered.splice(gi, 1);
      } else {
        e.bbox = boundsOf(e.px);
      }
    }
    if (eraseHook) {
      // Andere lagen (tekens) wissen zelf en noteren hun wijzigingen in dezelfde sessie.
      try { eraseHook(x, y, r, sess); } catch (err) { console.error(err); }
    }
    if (hit) paint();
  }

  function finishErase(a) {
    const sess = a.erase;
    if (!sess || !sess.size) return;
    const changes = [];
    for (const c of sess.values()) {
      const g = c.list
        ? listOf(c.list).find((x) => x && x.id === c.id) || null
        : findGroup(c.id);
      changes.push({ list: c.list, id: c.id, index: c.index, before: c.before, after: g ? clone(g) : null });
    }
    pushOp(changes);
    emitChange();
    emitState();
  }

  // ---------- invoer ----------
  function stageRect() {
    try { return stage.getBoundingClientRect(); } catch (_) { return null; }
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

  function coalesced(e) {
    let list = null;
    try { list = e.getCoalescedEvents ? e.getCoalescedEvents() : null; } catch (_) { list = null; }
    return list && list.length ? list : [e];
  }

  function addPoint(a, ev) {
    const x = ev.clientX - a.ox;
    const y = ev.clientY - a.oy;
    if (!isFiniteNum(x) || !isFiniteNum(y)) return;
    let p = 0.5;
    if (a.type === 'pen') {
      p = ev.pressure;
      if (!(p > 0)) p = a.lastP; // druk 0 (bijv. bij loslaten): vorige waarde houden
      p = Math.min(1, p);
      a.lastP = p;
    }
    const last = a.points[a.points.length - 1];
    if (last && Math.hypot(x - last[0], y - last[1]) < MIN_POINT_DIST) {
      last[2] = (last[2] + p) / 2;
      return;
    }
    a.points.push([x, y, p]);
  }

  // De pen zweeft boven het scherm: tussen het binnenkomen (pointerover) en het weggaan
  // (pointerout). Een stilgehouden pen meldt zich niet, dus alleen op de laatste beweging letten
  // is niet genoeg. Uit te zetten met de instelling penBlocksPaging.
  let penIn = false;
  let penInAt = -Infinity;
  let penOutAt = -Infinity;
  let nativeHover = false; // de Android-app meldt het komen en gaan van de pen
  let penOutNative = false; // …en zegt dat de pen nu weg is
  // Na "pen weg" komen er soms nog bewegingen van de pen na: die tellen niet meer.
  const penAway = () => nativeHover && penOutNative;
  function penSeen(t) { if (penAway()) return; penIn = true; penInAt = t; }
  function penNear(t) {
    if (cfg.penBlocksPaging === false) return false;
    return (penIn && t - penInAt < (nativeHover ? PEN_NEAR_MAX_MS : PEN_IDLE_MS)) || t - penOutAt < PEN_GONE_MS;
  }
  function setPenHover(on) {
    if (destroyed) return;
    nativeHover = true;
    penOutNative = !on;
    if (on) { penSeen(now()); return; }
    penIn = false;
    penOutAt = now();
    endHover(); // de aanwijzer van pen of gum weg
  }
  function onPenOver(e) { if (!destroyed && e.pointerType === 'pen') penSeen(now()); }
  function onPenOut(e) {
    if (destroyed || e.pointerType !== 'pen') return;
    // van het ene element naar het andere volgt meteen weer een pointerover
    penIn = false;
    penOutAt = now();
  }

  function palmActive(t) {
    return (active && active.type !== 'touch') || t < palmUntil || t - penSeenAt < PEN_HOVER_MS || penNear(t);
  }

  function beginStroke(e, effTool) {
    hover = null;
    // Laat de werkbalk weten dat er getekend wordt (optiepaneel klapt dan weg).
    try { window.dispatchEvent(new Event('koorblad:inkstart')); } catch (_) { /* negeren */ }
    if (syncCanvas()) rebuild();
    const r = stageRect() || { left: 0, top: 0 };
    const k = effTool === 'marker' ? 'marker' : 'pen';
    active = {
      id: e.pointerId,
      type: e.pointerType,
      tool: effTool,
      ox: r.left,
      oy: r.top,
      points: [],
      lastP: 0.5,
      color: colors[k],
      width: widths[k],
      startTime: now(),
      cursor: null,
    };
    if (effTool === 'eraser') {
      closeOpenGroup();
      active.erase = new Map();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      active.cursor = [x, y];
      eraseAt(x, y, active.erase);
    } else {
      addPoint(active, e);
    }
    scheduleLive();
  }

  function endStroke(commit) {
    const a = active;
    active = null;
    clearLive();
    if (!a) return;
    const t = now();
    if (a.type === 'pen') palmUntil = t + PALM_MS;
    suppressClickUntil = t + CLICK_SUPPRESS_MS;
    if (a.tool === 'eraser') {
      finishErase(a);
      return;
    }
    if (commit && a.points.length) commitStroke(a);
  }

  function onPointerDown(e) {
    if (destroyed) return;
    const t = now();
    if (e.pointerType === 'pen') { penOutNative = false; penSeenAt = t; penSeen(t); }
    // Zonder gekozen gereedschap schrijft de pen toch (penAuto); vingers bladeren dan gewoon.
    const auto = !tool && penAuto;
    if (!tool && !auto) return;
    if (!accepts(e)) return;
    // Android meldt de pen met ingedrukte knop soms als muis: dan is het toch de pen (gummen).
    const viaButton = penButtonDown && e.pointerType === 'mouse';
    if (viaButton) {
      if (active) { swallow(e); return; }
      swallow(e);
      try { host.setPointerCapture(e.pointerId); } catch (_) { /* niet erg */ }
      beginStroke(e, 'eraser');
      return;
    }
    if (auto && e.pointerType !== 'pen' && !(e.pointerType === 'touch' && palmActive(t))) return;

    if (e.pointerType === 'touch') {
      if (palmActive(t)) {
        // Handpalm: niet tekenen en ook niet laten bladeren.
        rejected.add(e.pointerId);
        swallow(e);
        return;
      }
      if (!cfg.fingerDraws) return; // valt door naar de bladerlaag
      if (active) { rejected.add(e.pointerId); swallow(e); return; }
    } else if (e.pointerType === 'mouse') {
      if (e.button !== 0) return;
    } else if (e.pointerType !== 'pen') {
      return;
    }
    if (active) { swallow(e); return; }

    // Gum-uiteinde van de pen, of de knop op de pen ingedrukt: gummen zolang de haal duurt.
    const penButton = e.pointerType === 'pen' && (penButtonDown || (e.buttons & 2) || e.button === 2);
    const eff = (e.buttons & 32) || e.button === 5 || penButton ? 'eraser' : (tool || 'pen');
    swallow(e);
    try { host.setPointerCapture(e.pointerId); } catch (_) { /* niet erg */ }
    beginStroke(e, eff);
  }

  // ---------- zweven: de pen boven het scherm toont wat de gum zou wissen ----------
  // Alleen de bovenste (live) laag wordt getekend, hooguit één keer per beeld.
  let hover = null;        // { x, y, kind: 'gum' | 'pen' | 'marker' } in het partituurvlak
  let hoverOut = 0;
  let hoverIdle = 0;       // de pen meldt zich niet meer: de aanwijzer weg
  let eraseProbe = null;   // (x, y, r) → vakken van andere lagen (tekens) die gewist zouden worden

  function endHover() {
    if (hoverOut) { clearTimeout(hoverOut); hoverOut = 0; }
    if (hoverIdle) { clearTimeout(hoverIdle); hoverIdle = 0; }
    if (!hover) return;
    hover = null;
    if (!active) clearLive();
  }

  // Aanwijzer van de pen: een stip in de kleur en dikte waarmee geschreven wordt, met een dunne
  // rand zodat hij ook op de noten te zien is.
  function drawPenHover() {
    const { x, y, kind } = hover;
    const dark = isDark();
    const r = Math.max(2.5, ((widths[kind] || 0) * sh()) / 2);
    liveCtx.save();
    liveCtx.beginPath();
    liveCtx.arc(x, y, r, 0, Math.PI * 2);
    liveCtx.globalAlpha = kind === 'marker' ? 0.45 : 0.85;
    liveCtx.fillStyle = displayColor(colors[kind], dark);
    liveCtx.fill();
    liveCtx.globalAlpha = 1;
    liveCtx.beginPath();
    liveCtx.arc(x, y, r + 2.5, 0, Math.PI * 2);
    liveCtx.lineWidth = 1;
    liveCtx.strokeStyle = dark ? 'rgba(255,255,255,0.6)' : 'rgba(0,0,0,0.4)';
    liveCtx.stroke();
    liveCtx.restore();
  }

  function drawHover() {
    if (hover.kind !== 'gum') { drawPenHover(); return; }
    const { x, y } = hover;
    const r = eraserRadius();
    const dark = isDark();
    liveCtx.save();
    liveCtx.globalAlpha = 0.5;
    for (const e of rendered) {
      const b = e.bbox;
      if (!b || x < b.x0 - r || x > b.x1 + r || y < b.y0 - r || y > b.y1 + r) continue;
      for (const s of e.px) {
        if (!strokeHit(s, x, y, r + (s.width || 0) / 2)) continue;
        drawStroke(liveCtx, { tool: 'pen', color: '#e53935', width: (s.width || 2) + 5, points: s.points }, false);
      }
    }
    if (eraseProbe) {
      let boxes = null;
      try { boxes = eraseProbe(x, y, r); } catch (_) { boxes = null; }
      liveCtx.fillStyle = '#e53935';
      for (const b of boxes || []) liveCtx.fillRect(b.x0 - 3, b.y0 - 3, b.x1 - b.x0 + 6, b.y1 - b.y0 + 6);
    }
    liveCtx.restore();
    liveCtx.save();
    liveCtx.beginPath();
    liveCtx.arc(x, y, r, 0, Math.PI * 2);
    liveCtx.lineWidth = 1.5;
    liveCtx.strokeStyle = dark ? 'rgba(255,255,255,0.7)' : 'rgba(0,0,0,0.55)';
    liveCtx.setLineDash([4, 3]);
    liveCtx.stroke();
    liveCtx.restore();
  }

  function onHover(e) {
    if (hoverOut) { clearTimeout(hoverOut); hoverOut = 0; }
    const pen = e.pointerType === 'pen';
    const erasing = tool === 'eraser' || penButtonDown || (pen && (e.buttons & 34));
    // de pen zelf: alleen de echte pen (de muis heeft al een cursor), als die hier zou schrijven
    const writing = !erasing && pen && cfg.penCursor !== false && (tool === 'pen' || tool === 'marker' || (!tool && penAuto));
    if ((!erasing && !writing) || (!tool && !penAuto) || !accepts(e) || (pen && penAway())) { if (hover) endHover(); return; }
    const r = stageRect();
    if (!r) return;
    hover = { x: e.clientX - r.left, y: e.clientY - r.top, kind: erasing ? 'gum' : (tool === 'marker' ? 'marker' : 'pen') };
    // Meldt niemand dat de pen weggaat, dan verdwijnt de aanwijzer als de pen zich niet meer meldt.
    if (hoverIdle) { clearTimeout(hoverIdle); hoverIdle = 0; }
    // (ook met de melding van de Android-app als vangnet, dan wat langer)
    hoverIdle = setTimeout(() => { hoverIdle = 0; endHover(); }, nativeHover ? PEN_NEAR_MAX_MS : PEN_IDLE_MS);
    scheduleLive();
  }

  function onPointerOut(e) {
    if (destroyed || !hover) return;
    if (e.pointerType !== 'pen' && e.pointerType !== 'mouse') return;
    if (!hoverOut) hoverOut = setTimeout(() => { hoverOut = 0; endHover(); }, 90);
  }

  function onPointerMove(e) {
    if (destroyed) return;
    if (e.pointerType === 'pen' && !penAway()) { penSeenAt = now(); penSeen(penSeenAt); }
    if (rejected.has(e.pointerId)) { swallow(e); return; }
    if (!active && (e.pointerType === 'pen' ? !(e.pressure > 0) : (e.pointerType === 'mouse' && e.buttons === 0))) { onHover(e); return; }
    const a = active;
    if (!a || e.pointerId !== a.id) return;
    swallow(e);
    if (a.tool === 'eraser') {
      for (const ev of coalesced(e)) {
        const x = ev.clientX - a.ox, y = ev.clientY - a.oy;
        a.cursor = [x, y];
        eraseAt(x, y, a.erase);
      }
    } else {
      for (const ev of coalesced(e)) addPoint(a, ev);
    }
    scheduleLive();
  }

  function onPointerUp(e) {
    if (destroyed) return;
    if (rejected.delete(e.pointerId)) { swallow(e); return; }
    const a = active;
    if (!a || e.pointerId !== a.id) return;
    swallow(e);
    if (a.tool !== 'eraser') addPoint(a, e);
    try { host.releasePointerCapture(e.pointerId); } catch (_) { /* niet erg */ }
    endStroke(true);
  }

  function onPointerCancel(e) {
    if (destroyed) return;
    if (rejected.delete(e.pointerId)) return;
    const a = active;
    if (!a || e.pointerId !== a.id) return;
    // Een geannuleerde vingerhaal (browser begon te scrollen) niet bewaren.
    endStroke(a.type !== 'touch');
  }

  function onLostCapture(e) {
    if (active && e.pointerId === active.id) endStroke(active.type !== 'touch');
  }

  function onTouch(e) {
    if (destroyed || (!tool && !penAuto)) return;
    const t = now();
    let stylus = false;
    let inside = false;
    for (const tt of Array.from(e.changedTouches || [])) {
      if (tt.touchType === 'stylus') stylus = true;
      if (pointInStage(tt.clientX, tt.clientY)) inside = true;
    }
    if (!inside && !active) return;
    if (isControl(e.target) && !active) return;
    if (!tool && !stylus && !active && !palmActive(t)) return; // penAuto: vingers gewoon laten bladeren
    // Touch-events van de pen, van een tekenende vinger of van een handpalm
    // tegenhouden: geen scrollen, geen vegen naar de volgende pagina.
    if (stylus || active || palmActive(t)) {
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
    }
  }

  function onClick(e) {
    if (destroyed) return;
    if (now() < suppressClickUntil && pointInStage(e.clientX, e.clientY) && !isControl(e.target)) {
      swallow(e);
    }
  }

  function onContextMenu(e) {
    if (destroyed || (!tool && !penAuto)) return;
    if ((active || now() < suppressClickUntil) && pointInStage(e.clientX, e.clientY)) swallow(e);
  }

  function onKeyDown(e) {
    // defaultPrevented: score-view.js heeft de sneltoets al afgehandeld (anders dubbel).
    if (destroyed || e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''))) return;
    const k = (e.key || '').toLowerCase();
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redo(); }
  }

  function updateHostState() {
    host.classList.toggle('ink-active', !!tool);
    for (const t of TOOLS) host.classList.toggle('ink-tool-' + t, tool === t);
    const wantNone = !!tool && !!cfg.fingerDraws;
    if (wantNone && restoreTouchAction === null) {
      restoreTouchAction = host.style.touchAction || '';
      host.style.touchAction = 'none';
    } else if (!wantNone && restoreTouchAction !== null) {
      host.style.touchAction = restoreTouchAction;
      restoreTouchAction = null;
    }
  }

  // ---------- engine-koppeling ----------
  function onPageRendered(geo) {
    if (destroyed) return;
    let g = geo;
    if (!g) {
      try { g = engine && engine.getGeometry ? engine.getGeometry() : null; } catch (_) { g = null; }
    }
    geometry = g || null;
    closeOpenGroup();
    if (active) { active = null; clearLive(); }
    ensureAttached();
    syncCanvas();
    rebuild();
  }

  function onLayout() {
    closeOpenGroup();
  }

  function onResize() {
    if (destroyed || resizeRaf || !win) return;
    resizeRaf = win.requestAnimationFrame(() => {
      resizeRaf = 0;
      if (destroyed) return;
      if (syncCanvas()) rebuild();
    });
  }

  const passiveFalse = { capture: true, passive: false };
  if (win) {
    win.addEventListener('pointerdown', onPointerDown, true);
    win.addEventListener('pointermove', onPointerMove, true);
    win.addEventListener('pointerup', onPointerUp, true);
    win.addEventListener('pointercancel', onPointerCancel, true);
    win.addEventListener('pointerout', onPointerOut, true);
    win.addEventListener('pointerover', onPenOver, true);
    win.addEventListener('pointerout', onPenOut, true);
    win.addEventListener('touchstart', onTouch, passiveFalse);
    win.addEventListener('touchmove', onTouch, passiveFalse);
    win.addEventListener('touchend', onTouch, passiveFalse);
    win.addEventListener('click', onClick, true);
    win.addEventListener('contextmenu', onContextMenu, true);
    win.addEventListener('keydown', onKeyDown);
    win.addEventListener('resize', onResize);
  }
  host.addEventListener('lostpointercapture', onLostCapture, true);

  let ro = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(onResize);
    ro.observe(stage);
    if (host !== stage) ro.observe(host);
  }

  // Themawissel (klasse op een voorouder): opnieuw tekenen met aangepaste kleuren.
  let mo = null;
  if (typeof MutationObserver !== 'undefined') {
    mo = new MutationObserver(() => {
      if (destroyed) return;
      if (isDark() !== lastDark) paint();
    });
    for (let el = stage; el && el.nodeType === 1; el = el.parentElement) {
      mo.observe(el, { attributes: true, attributeFilter: ['class'] });
    }
  }

  if (engine && typeof engine.on === 'function') {
    engine.on('pagerendered', onPageRendered);
    engine.on('layout', onLayout);
  }

  // Als de engine al een pagina toont: meteen tekenen.
  try {
    if (engine && engine.page && typeof engine.getGeometry === 'function') geometry = engine.getGeometry() || null;
  } catch (_) { geometry = null; }
  syncCanvas();
  rebuild();
  if (win) {
    win.requestAnimationFrame(() => {
      if (!destroyed && syncCanvas()) rebuild();
    });
  }

  // ---------- publieke interface ----------
  // De Android-app leest de knop op de pen zelf uit en meldt hem hier (de webweergave geeft
  // hem niet altijd door). Komt de melding net na het begin van een haal, dan wordt die haal
  // alsnog een gumhaal.
  function setPenButton(on) {
    penButtonDown = !!on;
    const a = active;
    if (!penButtonDown || !a || a.tool === 'eraser' || a.type === 'touch') return;
    closeOpenGroup();
    a.tool = 'eraser';
    a.erase = new Map();
    for (const p of a.points) eraseAt(p[0], p[1], a.erase);
    const last = a.points[a.points.length - 1];
    a.cursor = last ? [last[0], last[1]] : null;
    a.points = [];
    scheduleLive();
  }
  if (win) win.__koorbladPenButton = setPenButton;
  if (win) win.__koorbladPenHover = setPenHover;

  const ink = {
    /** Pen schrijft ook zonder gekozen gereedschap (uit tijdens markeren, tekens, noot wijzigen). */
    setPenAuto(on) {
      penAuto = !!on;
      if (!penAuto && !tool && active) endStroke(true);
    },
    setTool(t) {
      const next = TOOLS.includes(t) ? t : null;
      if (next === tool) return;
      if (active) endStroke(true);
      if (next === null || next === 'eraser') closeOpenGroup();
      tool = next;
      updateHostState();
      emitState();
    },
    /** Kleur voor het huidige gereedschap (pen of markeerstift). */
    setColor(css) {
      if (typeof css !== 'string' || !css) return;
      colors[toolKey()] = css;
      emitState();
    },
    /** Dikte in eenheden van balkhoogte (bijv. 0.09 voor de pen), voor het huidige gereedschap. */
    setWidth(n) {
      const v = Number(n);
      if (!(v > 0)) return;
      widths[toolKey()] = v;
      emitState();
    },
    /** Andere lagen melden hiermee wat de gum op een plek zou raken (voor de aanwijzing bij zweven). */
    setEraseProbe(fn) { eraseProbe = typeof fn === 'function' ? fn : null; },
    undo,
    redo,
    get tool() { return tool; },
    /** Zweeft de pen boven het scherm (of schrijft hij)? Dan niet bladeren met de vinger. */
    get penNear() { return penNear(now()); },
    get canUndo() { return undoStack.length > 0; },
    get canRedo() { return redoStack.length > 0; },
    getState,
    /** cb(state) bij elke wijziging van gereedschap/kleur/dikte/geschiedenis. → afmelden */
    subscribe(cb) {
      if (typeof cb !== 'function') return () => {};
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
    /**
     * Haak voor andere lagen: één stap in de gezamenlijke geschiedenis.
     * changes: [{ list: 'symbols', id, index, before: object|null, after: object|null }]
     * (before/after als losse kopieën).
     */
    pushHistory(changes) {
      if (destroyed || !Array.isArray(changes) || !changes.length) return;
      closeOpenGroup();
      pushOp(changes.slice());
      emitState();
    },
    /** cb(changes) na elke ongedaan-maken/opnieuw-stap. → afmelden */
    onHistory(cb) {
      if (typeof cb !== 'function') return () => {};
      historyListeners.add(cb);
      return () => historyListeners.delete(cb);
    },
    /**
     * fn(x, y, r, sessie) wordt bij elke gumbeweging aangeroepen (stage-pixels).
     * Wat fn weghaalt, noteert hij in sessie (Map) onder een eigen sleutel als
     * { list, id, index, before }; ink.js maakt er bij het loslaten één stap van.
     */
    setEraseHook(fn) {
      eraseHook = typeof fn === 'function' ? fn : null;
    },
    /** Opnieuw plaatsen en tekenen (bijv. na het vervangen van annotations.groups). */
    redraw() {
      if (destroyed) return;
      closeOpenGroup();
      syncCanvas();
      rebuild();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      active = null;
      if (win && win.__koorbladPenButton === setPenButton) win.__koorbladPenButton = null;
      if (win && win.__koorbladPenHover === setPenHover) win.__koorbladPenHover = null;
      if (win) {
        if (liveRaf) win.cancelAnimationFrame(liveRaf);
        if (resizeRaf) win.cancelAnimationFrame(resizeRaf);
        win.removeEventListener('pointerdown', onPointerDown, true);
        win.removeEventListener('pointermove', onPointerMove, true);
        win.removeEventListener('pointerup', onPointerUp, true);
        win.removeEventListener('pointercancel', onPointerCancel, true);
        win.removeEventListener('pointerout', onPointerOut, true);
        win.removeEventListener('touchstart', onTouch, passiveFalse);
        win.removeEventListener('touchmove', onTouch, passiveFalse);
        win.removeEventListener('touchend', onTouch, passiveFalse);
        win.removeEventListener('click', onClick, true);
        win.removeEventListener('contextmenu', onContextMenu, true);
        win.removeEventListener('keydown', onKeyDown);
        win.removeEventListener('resize', onResize);
      }
      host.removeEventListener('lostpointercapture', onLostCapture, true);
      if (ro) ro.disconnect();
      if (mo) mo.disconnect();
      if (engine && typeof engine.off === 'function') {
        try {
          engine.off('pagerendered', onPageRendered);
          engine.off('layout', onLayout);
        } catch (_) { /* negeren */ }
      }
      tool = null;
      updateHostState();
      host.classList.remove('ink-active');
      if (restoreHostPosition !== null) host.style.position = restoreHostPosition;
      mainCanvas.remove();
      liveCanvas.remove();
      subscribers.clear();
      historyListeners.clear();
      eraseHook = null;
      rendered = [];
    },
  };
  return ink;
}

// ---------- werkbalk ----------

const ICONS = {
  read: icon('read'),
  pen: icon('pen'),
  marker: icon('marker'),
  eraser: icon('eraser'),
  undo: icon('undo'),
  redo: icon('redo'),
};

function makeButton(cls, label, html) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'ink-btn ' + cls;
  b.setAttribute('aria-label', label);
  b.title = label;
  b.innerHTML = html;
  return b;
}

/**
 * Werkbalkknoppen voor de penlaag.
 * opts.compact: geen aparte knop "Lezen"; nogmaals tikken op het actieve gereedschap
 *   zet het uit.
 * opts.optionsEl: element waarin kleur- en diktekeuze komen (bijv. een uitklapper onder de
 *   werkbalk); het wordt verborgen (hidden) als er geen pen/markeerstift actief is.
 */
export function mountInkToolbar(el, ink, opts) {
  if (!el || !ink) return { unmount() {} };
  const o = opts || {};
  const compact = !!o.compact;
  const optionsEl = o.optionsEl || null;
  el.classList.add('ink-toolbar');

  const bar = document.createElement('div');
  bar.className = 'ink-bar';
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', 'Aantekeningen');

  // Gereedschap
  const toolGroup = document.createElement('div');
  toolGroup.className = 'ink-group ink-tools-group';
  const toolDefs = compact
    ? [
      ['pen', 'Pen (nogmaals tikken: lezen en bladeren)', ICONS.pen],
      ['marker', 'Markeerstift (nogmaals tikken: lezen en bladeren)', ICONS.marker],
      ['eraser', 'Gum (nogmaals tikken: lezen en bladeren)', ICONS.eraser],
    ]
    : [
      [null, 'Lezen en bladeren', ICONS.read],
      ['pen', 'Pen', ICONS.pen],
      ['marker', 'Markeerstift', ICONS.marker],
      ['eraser', 'Gum', ICONS.eraser],
    ];
  let optsDismissed = false;
  const toolButtons = toolDefs.map(([t, label, svg]) => {
    const b = makeButton('ink-tool', label, svg);
    b.dataset.tool = t || 'read';
    b.addEventListener('click', () => {
      if (compact && t && ink.tool === t) {
        // Opties waren weggeklapt tijdens het tekenen: eerste tik toont ze weer.
        if (optsDismissed && (t === 'pen' || t === 'marker')) { optsDismissed = false; render(); }
        else ink.setTool(null);
      } else {
        optsDismissed = false;
        ink.setTool(t);
      }
    });
    toolGroup.appendChild(b);
    return { t, b };
  });

  // Een bolletje in de huidige penkleur op de knop van de pen: zo zie je waarmee je schrijft
  // (de pen schrijft meestal direct, zonder dat het gereedschap gekozen is).
  const penBtn = (toolButtons.find((x) => x.t === 'pen') || {}).b || null;
  let penDot = null;
  if (penBtn) {
    penDot = document.createElement('span');
    penDot.className = 'ink-pendot';
    penDot.setAttribute('aria-hidden', 'true');
    penBtn.classList.add('ink-has-dot');
    penBtn.appendChild(penDot);
  }
  let lastTool; // om te zien dat het gereedschap wisselde

  // Kleuren
  const colorGroup = document.createElement('div');
  colorGroup.className = 'ink-group ink-colors';
  colorGroup.setAttribute('role', 'group');
  colorGroup.setAttribute('aria-label', 'Kleur');

  // Diktes
  const widthGroup = document.createElement('div');
  widthGroup.className = 'ink-group ink-widths';
  widthGroup.setAttribute('role', 'group');
  widthGroup.setAttribute('aria-label', 'Dikte');

  // Geschiedenis
  const histGroup = document.createElement('div');
  histGroup.className = 'ink-group ink-history';
  const undoBtn = makeButton('ink-undo', 'Ongedaan maken', ICONS.undo);
  const redoBtn = makeButton('ink-redo', 'Opnieuw', ICONS.redo);
  undoBtn.addEventListener('click', () => ink.undo());
  redoBtn.addEventListener('click', () => ink.redo());
  histGroup.append(undoBtn, redoBtn);

  const sep = () => {
    const s = document.createElement('span');
    s.className = 'ink-sep';
    s.setAttribute('aria-hidden', 'true');
    return s;
  };
  const sep1 = sep();
  const sep2 = sep();
  let optBar = null;
  if (optionsEl) {
    optBar = document.createElement('div');
    optBar.className = 'ink-bar ink-options-bar';
    optBar.setAttribute('role', 'group');
    optBar.setAttribute('aria-label', 'Kleur en dikte');
    optBar.append(colorGroup, sep1, widthGroup);
    optionsEl.classList.add('ink-toolbar');
    optionsEl.appendChild(optBar);
    optionsEl.hidden = true;
    bar.append(toolGroup, sep2, histGroup);
  } else {
    bar.append(toolGroup, sep1, colorGroup, widthGroup, sep2, histGroup);
  }
  el.appendChild(bar);

  let shownKind = null;

  function buildOptions(kind) {
    shownKind = kind;
    colorGroup.textContent = '';
    widthGroup.textContent = '';
    if (!kind) return;
    const cols = kind === 'marker' ? MARKER_COLORS : PEN_COLORS;
    for (const [c, name] of cols) {
      const b = makeButton('ink-swatch', 'Kleur ' + name.toLowerCase(), '');
      b.dataset.color = c;
      if (kind === 'marker') b.classList.add('ink-swatch-marker');
      const dot = document.createElement('span');
      dot.className = 'ink-dot';
      dot.style.background = c;
      b.appendChild(dot);
      b.addEventListener('click', () => ink.setColor(c));
      colorGroup.appendChild(b);
    }
    const ws = kind === 'marker' ? MARKER_WIDTHS : PEN_WIDTHS;
    const sizes = [6, 11, 17];
    ws.forEach(([w, name], i) => {
      const b = makeButton('ink-width', 'Dikte ' + name.toLowerCase(), '');
      b.dataset.width = String(w);
      const dot = document.createElement('span');
      dot.className = 'ink-dot';
      dot.style.width = dot.style.height = sizes[i] + 'px';
      b.appendChild(dot);
      b.addEventListener('click', () => ink.setWidth(w));
      widthGroup.appendChild(b);
    });
  }

  function render(st) {
    const s = st || ink.getState();
    for (const { t, b } of toolButtons) {
      const on = (s.tool || null) === t;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.classList.toggle('is-active', on);
    }
    // Gereedschap gewisseld (ook van buitenaf, bijv. de knop op de pen): opties weer tonen.
    if ((s.tool || null) !== lastTool) {
      if (lastTool !== undefined) optsDismissed = false;
      lastTool = s.tool || null;
    }
    const kind = s.tool === 'pen' || s.tool === 'marker' ? s.tool : null;
    if (penDot) {
      const pc = String((s.colors && s.colors.pen) || PEN_COLORS[0][0]).toLowerCase();
      penBtn.dataset.color = pc;
      penDot.style.background = pc;
    }
    if (kind !== shownKind) buildOptions(kind);
    const showOpts = !!kind;
    colorGroup.classList.toggle('ink-hidden', !showOpts);
    widthGroup.classList.toggle('ink-hidden', !showOpts);
    sep1.classList.toggle('ink-hidden', !showOpts);
    if (optionsEl) optionsEl.hidden = !showOpts || optsDismissed;
    if (kind) {
      const color = (s.colors && s.colors[kind]) || s.color;
      const width = (s.widths && s.widths[kind]) || s.width;
      for (const b of colorGroup.children) {
        const on = (b.dataset.color || '').toLowerCase() === String(color).toLowerCase();
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.classList.toggle('is-active', on);
      }
      for (const b of widthGroup.children) {
        const on = Math.abs(Number(b.dataset.width) - Number(width)) < 1e-6;
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.classList.toggle('is-active', on);
        const dot = b.firstChild;
        if (dot) dot.style.background = kind === 'marker' ? color : '';
      }
    }
    undoBtn.disabled = !s.canUndo;
    redoBtn.disabled = !s.canRedo;
  }

  const unsub = typeof ink.subscribe === 'function' ? ink.subscribe(render) : () => {};
  render();

  // Het zwevende optiepaneel ligt over de partituur: klap het weg zodra er
  // buiten de werkbalk wordt aangeraakt (dus bij het tekenen).
  function onDocDown(e) {
    if (!optionsEl || optionsEl.hidden || optsDismissed) return;
    const tgt = e.target;
    if (tgt && tgt.closest && (optionsEl.contains(tgt) || el.contains(tgt))) return;
    optsDismissed = true;
    optionsEl.hidden = true;
  }
  function onInkStart() {
    if (!optionsEl || optionsEl.hidden) return;
    optsDismissed = true;
    optionsEl.hidden = true;
  }
  if (optionsEl) {
    window.addEventListener('pointerdown', onDocDown, true);
    window.addEventListener('koorblad:inkstart', onInkStart);
  }

  return {
    unmount() {
      window.removeEventListener('pointerdown', onDocDown, true);
      window.removeEventListener('koorblad:inkstart', onInkStart);
      unsub();
      bar.remove();
      if (optBar) optBar.remove();
      if (optionsEl) {
        optionsEl.classList.remove('ink-toolbar');
        optionsEl.hidden = true;
      }
      el.classList.remove('ink-toolbar');
    },
  };
}
