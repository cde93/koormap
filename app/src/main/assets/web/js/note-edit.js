// note-edit.js — toonhoogte van een noot wijzigen (zetfouten corrigeren).
//
// Opslag in het aantekeningendocument (veld `noteEdits`, optioneel):
//   { id, t, measure, staff, layer, index, pname, oct, alter, orig: { pname, oct, alter } }
// measure = 0-gebaseerde maatindex, staff = ORIGINEEL balknummer, layer = @n van de layer,
// index = rangnummer van de noot in die layer (alleen noten, documentvolgorde). De id volgt
// uit de positie (noteEditId in sync.js), zodat twee apparaten dezelfde noot samenvoegen.
// Een wijziging die weer gelijk is aan het origineel verdwijnt uit de lijst.
//
// Verovio (engine.js) past de lijst toe bij het renderen; deze module:
//   - kleurt gewijzigde noten (klasse kb-note-edited) en tekent zo nodig zelf een
//     voorteken (♯ ♭ ♮) links van de nootkop, na elke 'pagerendered';
//   - in de modus "Noot wijzigen": tik op/bij een noot selecteert hem en toont een klein
//     paneeltje met ▲ ▼ ♯ ♭ ♮ en "Origineel".
// Geschiedenis via ink.pushHistory/onHistory (list: 'noteEdits'), opslaan via onChange.

import { noteEditId } from './sync.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const TAP_DIST = 12;   // px; verder bewogen = veeg (bladeren), geen tik
const TAP_MS = 700;
const STEPS = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
const LETTERS = ['c', 'd', 'e', 'f', 'g', 'a', 'b'];
const SHARPS = 'fcgdaeb';
const FLATS = 'beadgcf';
// SMuFL-codes en (ongeveer) de breedte van het teken in balkruimtes
const GLYPH = { s: 'E262', f: 'E260', n: 'E261' };
const GLYPH_W = { s: 1.0, f: 0.9, n: 0.68 };
const GLYPH_CHAR = { s: '\u266F', f: '\u266D', n: '\u266E' };

const CONTROL_SELECTOR =
  'button, a[href], input, select, textarea, label, [role="button"], [role="toolbar"], ' +
  '[contenteditable=""], [contenteditable="true"], dialog, .ink-toolbar, [data-ink-ignore]';

const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

function clone(o) {
  return o == null ? o : JSON.parse(JSON.stringify(o));
}

function clampAlter(a) {
  const v = Math.round(Number(a) || 0);
  return v > 1 ? 1 : v < -1 ? -1 : v;
}

// ---- muziektheorie (klein) ---------------------------------------------------

/** "2s" → 2, "3f" → -3, anders 0. */
export function keyCount(sig) {
  const m = /^\s*(\d+)\s*([sf])/.exec(String(sig == null ? '' : sig));
  if (!m) return 0;
  const n = Math.min(7, parseInt(m[1], 10) || 0);
  return m[2] === 's' ? n : -n;
}

/** Verhoging die de toonsoort voor stamtoon `pname` voorschrijft (-1, 0, 1). */
export function keyAlter(sig, pname) {
  const k = keyCount(sig);
  if (k > 0) return SHARPS.slice(0, k).indexOf(pname) >= 0 ? 1 : 0;
  if (k < 0) return FLATS.slice(0, -k).indexOf(pname) >= 0 ? -1 : 0;
  return 0;
}

export function midiOf(p) {
  return 12 * (p.oct + 1) + STEPS[p.pname] + p.alter;
}

/** Nederlandse nootnaam: fis4, bes3, es5, as2, c4. */
export function dutchName(p) {
  if (!p || !(p.pname in STEPS)) return '–';
  let s = p.pname;
  if (p.alter > 0) s += 'is';
  else if (p.alter < 0) s = p.pname === 'e' ? 'es' : p.pname === 'a' ? 'as' : p.pname === 'b' ? 'bes' : s + 'es';
  return s + (p.oct != null ? p.oct : '');
}

/**
 * Schrijfwijze van MIDI-hoogte `midi` in toonsoort `sig`; dir = +1 (omhoog) of -1 (omlaag).
 * Voorkeur: wat de toonsoort zelf voorschrijft; anders onverhoogd; anders kruisen in een
 * kruistoonsoort (en in C omhoog), mollen in een moltoonsoort (en in C omlaag).
 */
export function spell(midi, sig, dir) {
  const pc = ((midi % 12) + 12) % 12;
  const k = keyCount(sig);
  const wantSharp = k > 0 || (k === 0 && dir > 0);
  let best = null;
  let bestScore = Infinity;
  for (const L of LETTERS) {
    for (const a of [-1, 0, 1]) {
      if ((STEPS[L] + a + 12) % 12 !== pc) continue;
      let score;
      if (a === keyAlter(sig, L)) score = 0;
      else if (a === 0) score = 1;
      else if ((L === 'e' || L === 'b') && a === 1) score = 4;   // eis/bis alleen als de toonsoort het wil
      else if ((L === 'f' || L === 'c') && a === -1) score = 4;  // fes/ces idem
      else score = (a > 0) === wantSharp ? 2 : 3;
      if (score < bestScore) {
        bestScore = score;
        best = { pname: L, alter: a };
      }
    }
  }
  if (!best) return null;
  const oct = Math.round((midi - STEPS[best.pname] - best.alter) / 12) - 1;
  if (oct < 0 || oct > 9) return null;
  return { pname: best.pname, oct, alter: best.alter };
}

function samePitch(a, b) {
  return !!a && !!b && a.pname === b.pname && a.oct === b.oct && clampAlter(a.alter) === clampAlter(b.alter);
}

// ---- module ----------------------------------------------------------------

export function createNoteEdit({ stage, engine, annotations, ink, onChange, settings } = {}) {
  if (!stage) throw new Error('createNoteEdit: stage ontbreekt');
  if (!engine || typeof engine.setNoteEdits !== 'function') throw new Error('createNoteEdit: engine ondersteunt geen nootwijzigingen');
  const ann = annotations || {};
  const host = stage.parentElement || stage;
  const win = typeof window !== 'undefined' ? window : null;
  const list = () => {
    if (!Array.isArray(ann.noteEdits)) ann.noteEdits = [];
    return ann.noteEdits;
  };

  let active = false;
  let destroyed = false;
  let sel = null;        // { id, docKey, pos, info, ready: Promise }
  let pending = null;    // tik die nog een veeg kan worden
  let queue = Promise.resolve();
  let relocating = 0;
  const subscribers = new Set();

  // ---- DOM: selectiekader (in de stage) en paneeltje (in het paginagebied) ----
  const marker = document.createElement('div');
  marker.className = 'ne-sel';
  marker.hidden = true;
  marker.setAttribute('aria-hidden', 'true');

  const panel = document.createElement('div');
  panel.className = 'ne-panel';
  panel.hidden = true;
  panel.setAttribute('data-ink-ignore', '');
  panel.setAttribute('role', 'toolbar');
  panel.setAttribute('aria-label', 'Noot wijzigen');
  const nameEl = document.createElement('span');
  nameEl.className = 'ne-name';
  nameEl.setAttribute('aria-live', 'polite');

  function pbtn(cls, label, title, fn) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ne-btn ' + cls;
    b.textContent = label;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('click', (e) => {
      e.preventDefault();
      fn();
    });
    return b;
  }
  const upBtn = pbtn('ne-up', '\u25B2', 'Halve toon omhoog', () => step(1));
  const downBtn = pbtn('ne-down', '\u25BC', 'Halve toon omlaag', () => step(-1));
  const sharpBtn = pbtn('ne-acc', GLYPH_CHAR.s, 'Kruis (verhoogd)', () => setAlter(1));
  const flatBtn = pbtn('ne-acc', GLYPH_CHAR.f, 'Mol (verlaagd)', () => setAlter(-1));
  const natBtn = pbtn('ne-acc', GLYPH_CHAR.n, 'Herstellingsteken (onverhoogd)', () => setAlter(0));
  const origBtn = pbtn('ne-orig', 'Origineel', 'Terug naar de oorspronkelijke noot', () => resetOriginal());
  const closeBtn = pbtn('ne-close', '\u2715', 'Sluiten', () => deselect());
  panel.append(nameEl, upBtn, downBtn, sharpBtn, flatBtn, natBtn, origBtn, closeBtn);

  // Tikken op het paneeltje niet doorgeven aan de bladerlaag eronder.
  const stop = (e) => e.stopPropagation();
  const stopped = ['pointerdown', 'pointerup', 'pointermove', 'pointercancel', 'touchstart', 'touchend'];
  for (const t of stopped) panel.addEventListener(t, stop);

  function ensureAttached() {
    if (marker.parentNode !== stage) stage.appendChild(marker);
    if (panel.parentNode !== host) host.appendChild(panel);
  }

  function emitState() {
    const st = { active, hasSelection: !!sel };
    for (const cb of subscribers) {
      try { cb(st); } catch (err) { console.error(err); }
    }
  }

  function emitChange() {
    try { if (typeof onChange === 'function') onChange(); } catch (err) { console.error(err); }
  }

  // ---- elementen in de SVG ----
  function svgRoot() {
    return engine && engine.svg ? engine.svg : null;
  }

  function findEl(id) {
    const svg = svgRoot();
    if (!svg || !id) return null;
    const el = document.getElementById(id);
    return el && svg.contains(el) ? el : null;
  }

  function headOf(noteEl) {
    return (noteEl && noteEl.querySelector('.notehead')) || noteEl;
  }

  // ---- markeringen van gewijzigde noten ----
  function clearMarks() {
    const svg = svgRoot();
    if (!svg) return;
    for (const el of Array.from(svg.querySelectorAll('.kb-note-edited'))) el.classList.remove('kb-note-edited');
    for (const el of Array.from(svg.querySelectorAll('.kb-edit-acc'))) el.remove();
  }

  function applyMarks() {
    const svg = svgRoot();
    if (!svg) return;
    clearMarks();
    let marks = [];
    try { marks = engine.getNoteMarks ? engine.getNoteMarks() : []; } catch (e) { marks = []; }
    for (const m of marks) {
      const el = findEl(m.id);
      if (!el) continue;
      el.classList.add('kb-note-edited');
      if (m.overlay && GLYPH[m.overlay]) {
        try { drawAccidental(svg, el, m.overlay); } catch (err) { console.warn('[noten] voorteken tekenen mislukt', err); }
      }
    }
  }

  // Tekent een voorteken direct links van de nootkop, in de SVG van de noot zelf (zelfde
  // coördinaten en kleur). Bij voorkeur de SMuFL-glyph uit de pagina, anders tekst.
  function drawAccidental(svg, noteEl, sign) {
    const nh = noteEl.querySelector('.notehead');
    const head = nh || noteEl;
    const use = nh ? nh.querySelector('use') : null;
    let bb = null;
    try { bb = head.getBBox(); } catch (e) { bb = null; }
    let space = 0;
    if (use) {
      const hgt = parseFloat(use.getAttribute('height'));
      if (hgt > 0) space = hgt / 4; // SMuFL: 1 em = 4 balkruimtes
    }
    if (!(space > 0) && bb && bb.height > 0) space = bb.height;
    if (!(space > 0)) return;
    const sym = svg.querySelector('symbol[id^="' + GLYPH[sign] + '"]');
    if (use && sym && sym.id) {
      // kopie van de nootkop-<use> met de glyph van het voorteken, naar links geschoven
      const u = use.cloneNode(false);
      u.removeAttribute('id');
      u.setAttribute('href', '#' + sym.id);
      if (u.hasAttributeNS(XLINK_NS, 'href') || use.getAttribute('xlink:href') != null) {
        u.setAttributeNS(XLINK_NS, 'xlink:href', '#' + sym.id);
      }
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('class', 'kb-edit-acc');
      const dx = -(GLYPH_W[sign] + 0.3) * space;
      g.setAttribute('transform', 'translate(' + Math.round(dx * 100) / 100 + ' 0)');
      g.appendChild(u);
      noteEl.appendChild(g);
      return;
    }
    if (!bb) return;
    const t = document.createElementNS(SVG_NS, 'text');
    t.setAttribute('class', 'kb-edit-acc');
    t.setAttribute('x', String(bb.x - 0.25 * space));
    t.setAttribute('y', String(bb.y + bb.height / 2));
    t.setAttribute('text-anchor', 'end');
    t.setAttribute('dominant-baseline', 'central');
    t.setAttribute('font-size', String(2.4 * space));
    t.setAttribute('font-family', "'Bravura Text', 'Segoe UI Symbol', 'Noto Music', serif");
    t.setAttribute('fill', 'currentColor');
    t.textContent = GLYPH_CHAR[sign];
    noteEl.appendChild(t);
  }

  // ---- selectie ----
  function entryOf(pos) {
    if (!pos) return null;
    const id = noteEditId(pos);
    return list().find((e) => e && e.id === id) || null;
  }

  // Huidige toestand van de geselecteerde noot: { cur, orig, keySig, edited } of null.
  function stateOf(s) {
    if (!s || !s.info || !s.pos) return null;
    const info = s.info;
    const orig = {
      pname: info.orig && info.orig.pname ? info.orig.pname : info.pname,
      oct: info.orig && info.orig.oct != null ? info.orig.oct : info.oct,
      alter: clampAlter(info.orig && info.orig.alter != null ? info.orig.alter : info.alter),
    };
    const e = entryOf(s.pos);
    if (e && e.pname in STEPS) {
      const o = e.orig && e.orig.pname in STEPS ? { pname: e.orig.pname, oct: e.orig.oct, alter: clampAlter(e.orig.alter) } : orig;
      return { cur: { pname: e.pname, oct: e.oct, alter: clampAlter(e.alter) }, orig: o, keySig: info.keySig, edited: true };
    }
    // geen wijziging in de lijst: de noot is (weer) zoals in de partituur
    return { cur: Object.assign({}, orig), orig, keySig: info.keySig, edited: false };
  }

  function updatePanel() {
    const st = stateOf(sel);
    const ok = !!st;
    nameEl.textContent = ok ? dutchName(st.cur) : '…';
    for (const b of [upBtn, downBtn, sharpBtn, flatBtn, natBtn]) b.disabled = !ok;
    origBtn.disabled = !ok || !st.edited;
    const mark = (b, on) => {
      b.classList.toggle('is-active', !!on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    };
    mark(sharpBtn, ok && st.cur.alter === 1);
    mark(flatBtn, ok && st.cur.alter === -1);
    mark(natBtn, ok && st.cur.alter === 0);
    panel.classList.toggle('ne-edited', ok && st.edited);
  }

  function hideUi() {
    marker.hidden = true;
    panel.hidden = true;
  }

  // Kader om de nootkop en paneeltje boven of onder de noot (binnen het paginagebied).
  function placeUi() {
    const el = sel ? findEl(sel.id) : null;
    if (!el) { hideUi(); return false; }
    ensureAttached();
    const head = headOf(el);
    const r = head.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    const pad = 5;
    marker.style.left = (r.left - sr.left - pad) + 'px';
    marker.style.top = (r.top - sr.top - pad) + 'px';
    marker.style.width = (r.width + 2 * pad) + 'px';
    marker.style.height = (r.height + 2 * pad) + 'px';
    marker.hidden = false;

    panel.hidden = false;
    const hr = host.getBoundingClientRect();
    const pw = panel.offsetWidth || 360;
    const ph = panel.offsetHeight || 56;
    const gap = 14;
    // hele noot (met steel) niet bedekken: omhullende van de g.note
    const nr = el.getBoundingClientRect();
    const top = Math.min(r.top, nr.top);
    const bottom = Math.max(r.bottom, nr.bottom);
    let y = top - hr.top - gap - ph;
    if (y < 4) {
      y = bottom - hr.top + gap;
      if (y + ph > hr.height - 4) y = Math.max(4, top - hr.top - gap - ph);
    }
    let x = (r.left + r.right) / 2 - hr.left - pw / 2;
    x = Math.max(4, Math.min(x, hr.width - pw - 4));
    panel.style.left = Math.round(x + host.scrollLeft) + 'px';
    panel.style.top = Math.round(y + host.scrollTop) + 'px';
    return true;
  }

  function deselect() {
    if (!sel) return;
    sel = null;
    hideUi();
    emitState();
  }

  function select(id) {
    if (!id) { deselect(); return; }
    if (sel && sel.id === id && sel.docKey === engine.docKey) { placeUi(); return; }
    const s = { id, docKey: engine.docKey, pos: null, info: null, ready: null };
    sel = s;
    s.ready = loadInfo(s);
    updatePanel();
    placeUi();
    emitState();
  }

  function loadInfo(s) {
    return Promise.resolve()
      .then(() => engine.noteInfo(s.id))
      .then((info) => {
        if (destroyed) return;
        if (info && info.pname in STEPS) {
          s.info = info;
          s.pos = { measure: info.measure, staff: info.staff, layer: info.layer, index: info.index };
        }
        if (sel === s) {
          if (!s.info) { deselect(); return; }
          updatePanel();
          placeUi();
        }
      }, (err) => {
        console.error('[noten] noot opvragen mislukt', err);
        if (sel === s) deselect();
      });
  }

  // Na een nieuwe lading (andere id's): de geselecteerde noot op positie terugzoeken.
  function relocate() {
    const s = sel;
    if (!s) return;
    if (s.docKey === engine.docKey) {
      if (!placeUi()) deselect(); // niet (meer) op deze pagina
      return;
    }
    if (!s.pos) { deselect(); return; }
    hideUi();
    const token = ++relocating;
    const key = engine.docKey;
    engine.findNote(s.pos).then((id) => {
      if (destroyed || sel !== s || token !== relocating) return;
      if (!id || engine.docKey !== key || !findEl(id)) { deselect(); return; }
      s.id = id;
      s.docKey = key;
      s.ready = loadInfo(s);
      placeUi();
    }, () => { if (sel === s) deselect(); });
  }

  // ---- wijzigen (in volgorde, één tegelijk) ----
  function enqueue(fn) {
    queue = queue.then(fn).catch((err) => console.error('[noten]', err));
    return queue;
  }

  // Zet de geselecteerde noot op `next` ({ pname, oct, alter }); f(state) → next.
  function change(compute) {
    const s = sel;
    if (!s) return;
    enqueue(async () => {
      if (s.ready) await s.ready;
      if (destroyed) return;
      const st = stateOf(s);
      if (!st) return;
      const next = compute(st);
      if (!next || !(next.pname in STEPS) || samePitch(next, st.cur)) return;
      if (!commit(s.pos, next, st.orig)) return;
      if (sel === s) updatePanel();
      await engine.setNoteEdits(list());
    });
  }

  // Werkt de lijst bij en zet één stap in de gedeelde geschiedenis. → true als er iets veranderde.
  function commit(pos, next, orig) {
    const arr = list();
    const id = noteEditId(pos);
    const idx = arr.findIndex((e) => e && e.id === id);
    const before = idx >= 0 ? clone(arr[idx]) : null;
    const o = before && before.orig && before.orig.pname in STEPS ? before.orig : orig;
    let after = null;
    let index = idx;
    if (samePitch(next, o)) {
      if (idx < 0) return false;
      arr.splice(idx, 1);
    } else {
      const entry = {
        id,
        measure: pos.measure,
        staff: pos.staff,
        layer: pos.layer,
        index: pos.index,
        pname: next.pname,
        oct: next.oct,
        alter: clampAlter(next.alter),
        orig: { pname: o.pname, oct: o.oct, alter: clampAlter(o.alter) },
      };
      if (idx >= 0) arr[idx] = entry;
      else { arr.push(entry); index = arr.length - 1; }
      after = clone(entry);
    }
    if (ink && typeof ink.pushHistory === 'function') {
      ink.pushHistory([{ list: 'noteEdits', id, index, before, after }]);
    }
    emitChange();
    return true;
  }

  function step(dir) {
    change((st) => {
      const midi = midiOf(st.cur) + (dir > 0 ? 1 : -1);
      return spell(midi, st.keySig, dir);
    });
  }

  function setAlter(a) {
    change((st) => ({ pname: st.cur.pname, oct: st.cur.oct, alter: a }));
  }

  function resetOriginal() {
    change((st) => (st.edited ? Object.assign({}, st.orig) : null));
  }

  // ---- invoer (alleen in de modus "Noot wijzigen") ----
  function isControl(t) {
    return !!(t && t.closest && t.closest(CONTROL_SELECTOR));
  }

  function inHost(cx, cy) {
    const r = host.getBoundingClientRect();
    return cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom;
  }

  function swallow(e) {
    if (e.cancelable) e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
  }

  // Dichtstbijzijnde nootkop binnen een ruime straal rond (cx, cy), of null.
  function noteAt(cx, cy) {
    const svg = svgRoot();
    if (!svg) return null;
    let sh = 0;
    try { sh = engine.getGeometry().staffHeight || 0; } catch (e) { sh = 0; }
    const radius = Math.max(22, 0.55 * sh);
    let best = null;
    let bestD = Infinity;
    for (const g of svg.querySelectorAll('g.note')) {
      if (!g.id) continue;
      const r = headOf(g).getBoundingClientRect();
      if (!(r.width > 0 || r.height > 0)) continue;
      const dx = cx < r.left ? r.left - cx : cx > r.right ? cx - r.right : 0;
      const dy = cy < r.top ? r.top - cy : cy > r.bottom ? cy - r.bottom : 0;
      const d = Math.hypot(dx, dy);
      if (d > radius) continue;
      // bij overlap (akkoorden) telt de afstand tot het midden mee
      const dc = Math.hypot(cx - (r.left + r.right) / 2, cy - (r.top + r.bottom) / 2);
      const score = d + 0.05 * dc;
      if (score < bestD) {
        bestD = score;
        best = g;
      }
    }
    return best;
  }

  function onPointerDown(e) {
    if (!active || destroyed) return;
    if (isControl(e.target)) return;
    if (!inHost(e.clientX, e.clientY)) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.pointerType === 'touch' && settings && settings.fingerEdits === false) return; // alleen met de pen; de vinger bladert
    if (!e.isPrimary) { pending = null; return; }
    pending = { id: e.pointerId, x: e.clientX, y: e.clientY, t: now() };
  }

  function onPointerMove(e) {
    if (!pending || e.pointerId !== pending.id) return;
    if (Math.hypot(e.clientX - pending.x, e.clientY - pending.y) > TAP_DIST) pending = null;
  }

  function onPointerUp(e) {
    if (!pending || e.pointerId !== pending.id) return;
    const p = pending;
    pending = null;
    if (!active) return;
    if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > TAP_DIST || now() - p.t > TAP_MS) return; // veeg
    swallow(e); // geen bladeren of werkbalk tonen/verbergen
    const g = noteAt(p.x, p.y);
    if (g) select(g.id);
    else deselect();
  }

  function onPointerCancel(e) {
    if (pending && e.pointerId === pending.id) pending = null;
  }

  // ---- engine en geschiedenis ----
  function onPageRendered() {
    if (destroyed) return;
    ensureAttached();
    applyMarks();
    if (sel) relocate();
  }

  function onHistory(changes) {
    if (destroyed || !Array.isArray(changes) || !changes.some((c) => c && c.list === 'noteEdits')) return;
    if (sel) updatePanel();
    enqueue(() => engine.setNoteEdits(list()));
  }

  function onResize() {
    if (sel && !destroyed) placeUi();
  }

  if (win) {
    win.addEventListener('pointerdown', onPointerDown, true);
    win.addEventListener('pointermove', onPointerMove, true);
    win.addEventListener('pointerup', onPointerUp, true);
    win.addEventListener('pointercancel', onPointerCancel, true);
    win.addEventListener('resize', onResize);
  }
  engine.on('pagerendered', onPageRendered);
  let unsubHistory = () => {};
  if (ink && typeof ink.onHistory === 'function') unsubHistory = ink.onHistory(onHistory);

  ensureAttached();
  if (svgRoot()) applyMarks();

  return {
    get active() { return active; },
    get hasSelection() { return !!sel; },
    setActive(on) {
      const next = !!on;
      if (next === active) return;
      active = next;
      pending = null;
      if (!active) deselect();
      host.classList.toggle('ne-active', active);
      emitState();
    },
    /** Halve toon omhoog (1) of omlaag (-1) voor de geselecteerde noot. */
    step,
    /** Escape: selectie opheffen, anders de modus uit. */
    escape() {
      if (sel) { deselect(); return; }
      this.setActive(false);
    },
    subscribe(cb) {
      if (typeof cb !== 'function') return () => {};
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
    /** Lijst opnieuw doorgeven aan de engine (bijv. na het vervangen van annotations.noteEdits). */
    refresh() {
      if (destroyed) return Promise.resolve();
      if (sel) updatePanel();
      return enqueue(() => engine.setNoteEdits(list()));
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      sel = null;
      if (win) {
        win.removeEventListener('pointerdown', onPointerDown, true);
        win.removeEventListener('pointermove', onPointerMove, true);
        win.removeEventListener('pointerup', onPointerUp, true);
        win.removeEventListener('pointercancel', onPointerCancel, true);
        win.removeEventListener('resize', onResize);
      }
      try { engine.off('pagerendered', onPageRendered); } catch (e) { /* negeren */ }
      try { unsubHistory(); } catch (e) { /* negeren */ }
      host.classList.remove('ne-active');
      marker.remove();
      panel.remove();
      subscribers.clear();
    },
  };
}
