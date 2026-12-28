// lyric-edit.js — liedtekst wijzigen (een bestaande lettergreep een andere tekst geven).
//
// Opslag in het aantekeningendocument (veld `lyricEdits`, optioneel):
//   { id, t, measure, staff, ord, text, orig }
// measure = 0-gebaseerde maatindex, staff = ORIGINEEL balknummer, ord = rangnummer van de
// lettergreep in die maat op die balk, text = de nieuwe tekst, orig = de tekst uit het
// bestand. De id volgt uit de positie (lyricEditId in sync.js). Een wijziging die weer
// gelijk is aan het origineel verdwijnt uit de lijst.
//
// De engine zet de wijzigingen in het bestand voordat het gezet wordt (engine.setLyricEdits).
// Deze module:
//   - kleurt gewijzigde lettergrepen (klasse kb-lyric-edited) na elke 'pagerendered';
//   - in de modus "Tekst wijzigen": tik op een lettergreep selecteert haar; in de balk
//     (`bar`, een element in de werkbalk) typ je de nieuwe tekst. De nieuwe tekst staat
//     meteen op de pagina; het opnieuw zetten (ruimte tussen de noten) volgt op de achtergrond.
// Geschiedenis via ink.pushHistory/onHistory (list: 'lyricEdits'), opslaan via onChange.

import { lyricEditId } from './sync.js';

const TAP_DIST = 12;   // px; verder bewogen = veeg (bladeren), geen tik
const TAP_MS = 700;
const MAX_LEN = 60;
const CONTROL_SELECTOR =
  'button, a[href], input, select, textarea, label, [role="button"], [role="toolbar"], ' +
  '[contenteditable=""], [contenteditable="true"], dialog, .ink-toolbar, [data-ink-ignore]';

const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
const clone = (o) => (o == null ? o : JSON.parse(JSON.stringify(o)));

export function createLyricEdit({ stage, engine, annotations, ink, onChange, bar, onDone, settings } = {}) {
  if (!stage) throw new Error('createLyricEdit: stage ontbreekt');
  if (!engine || typeof engine.setLyricEdits !== 'function') throw new Error('createLyricEdit: engine ondersteunt geen tekstwijzigingen');
  if (!bar) throw new Error('createLyricEdit: balk ontbreekt');
  const ann = annotations || {};
  const host = stage.parentElement || stage;
  const win = typeof window !== 'undefined' ? window : null;
  const list = () => {
    if (!Array.isArray(ann.lyricEdits)) ann.lyricEdits = [];
    return ann.lyricEdits;
  };

  let active = false;
  let destroyed = false;
  let sel = null;       // { pos: { measure, staff, ord }, orig }
  let pending = null;   // tik die nog een veeg kan worden
  let queue = Promise.resolve();
  const subscribers = new Set();

  // ---- balk in de werkbalk ----
  const mk = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const hint = mk('span', 'sv-hint', '');
  const input = mk('input', 'le-input');
  input.type = 'text';
  input.maxLength = MAX_LEN;
  input.autocomplete = 'off';
  input.autocapitalize = 'off';
  input.spellcheck = false;
  input.setAttribute('aria-label', 'Nieuwe tekst van de lettergreep');
  input.setAttribute('enterkeyhint', 'done');
  const btn = (label, title, fn, cls) => {
    const b = mk('button', 'sv-btn' + (cls ? ' ' + cls : ''), label);
    b.type = 'button';
    b.title = title;
    b.addEventListener('click', (e) => { e.preventDefault(); fn(); });
    return b;
  };
  const saveBtn = btn('Opslaan', 'Deze tekst opslaan (Enter)', () => save(), 'sv-primary');
  const origBtn = btn('Origineel', 'Terug naar de tekst uit het bestand', () => resetOriginal());
  const doneBtn = btn('Klaar', 'Tekst wijzigen beëindigen', () => { if (typeof onDone === 'function') onDone(); });
  bar.append(hint, input, saveBtn, origBtn, doneBtn);
  bar.setAttribute('data-ink-ignore', '');
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); save(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); deselect(); }
  });

  function emitState() {
    const st = { active, hasSelection: !!sel };
    for (const cb of subscribers) {
      try { cb(st); } catch (err) { console.error(err); }
    }
  }

  function emitChange() {
    try { if (typeof onChange === 'function') onChange(); } catch (err) { console.error(err); }
  }

  const entryOf = (pos) => list().find((e) => e && e.id === lyricEditId(pos)) || null;

  function updateBar() {
    const s = sel;
    input.hidden = saveBtn.hidden = !s;
    origBtn.hidden = !s || !entryOf(s.pos);
    if (!s) hint.textContent = 'Tik op een lettergreep om de tekst te wijzigen.';
    else hint.textContent = 'Was: ' + s.orig;
    bar.classList.toggle('le-has-sel', !!s);
  }

  // ---- markeringen op de pagina ----
  function applyMarks() {
    const svg = engine.svg;
    if (!svg) return;
    for (const g of svg.querySelectorAll('g.kb-lyric-edited, g.kb-lyric-sel')) g.classList.remove('kb-lyric-edited', 'kb-lyric-sel');
    let done = [];
    try { done = engine.appliedLyricEdits(list()); } catch (e) { done = []; }
    for (const pos of done) {
      const g = engine.lyricEl(pos);
      if (g) g.classList.add('kb-lyric-edited');
    }
    if (sel) {
      const g = engine.lyricEl(sel.pos);
      if (g) g.classList.add('kb-lyric-sel');
    }
  }

  // De nieuwe tekst alvast op de pagina zetten (het opnieuw zetten volgt).
  function showText(pos, text) {
    const g = engine.lyricEl(pos);
    if (!g) return;
    const leaves = Array.from(g.querySelectorAll('tspan, text')).filter((t) => !t.children.length && t.textContent.trim());
    if (!leaves.length) return;
    leaves[0].textContent = text;
    for (const t of leaves.slice(1)) t.textContent = '';
  }

  function deselect() {
    if (!sel) return;
    sel = null;
    try { input.blur(); } catch (e) { /* negeren */ }
    updateBar();
    applyMarks();
    emitState();
  }

  function select(info) {
    sel = { pos: { measure: info.measure, staff: info.staff, ord: info.ord }, orig: info.orig };
    input.value = info.text;
    updateBar();
    applyMarks();
    emitState();
    try { input.focus(); input.select(); } catch (e) { /* negeren */ }
  }

  // ---- wijzigen (in volgorde, één tegelijk) ----
  function enqueue(fn) {
    queue = queue.then(fn).catch((err) => console.error('[tekst]', err));
    return queue;
  }

  // Werkt de lijst bij en zet één stap in de gedeelde geschiedenis. → true als er iets veranderde.
  function commit(pos, text, orig) {
    const arr = list();
    const id = lyricEditId(pos);
    const idx = arr.findIndex((e) => e && e.id === id);
    const before = idx >= 0 ? clone(arr[idx]) : null;
    const o = before && typeof before.orig === 'string' ? before.orig : orig;
    let after = null;
    let index = idx;
    if (text === o) {
      if (idx < 0) return false;
      arr.splice(idx, 1);
    } else {
      if (before && before.text === text) return false;
      const entry = { id, measure: pos.measure, staff: pos.staff, ord: pos.ord, text, orig: o };
      if (idx >= 0) arr[idx] = entry;
      else { arr.push(entry); index = arr.length - 1; }
      after = clone(entry);
    }
    if (ink && typeof ink.pushHistory === 'function') {
      ink.pushHistory([{ list: 'lyricEdits', id, index, before, after }]);
    }
    emitChange();
    return true;
  }

  function apply(pos, text, orig) {
    if (!commit(pos, text, orig)) return false;
    showText(pos, text);
    updateBar();
    applyMarks();
    enqueue(() => engine.setLyricEdits(list()));
    return true;
  }

  function save() {
    const s = sel;
    if (!s) return;
    const text = input.value.replace(/\s+/g, ' ').trim().slice(0, MAX_LEN);
    if (!text) { input.value = (entryOf(s.pos) || { text: s.orig }).text; input.select(); return; }
    apply(s.pos, text, s.orig);
    deselect();
  }

  function resetOriginal() {
    const s = sel;
    if (!s) return;
    apply(s.pos, s.orig, s.orig);
    deselect();
  }

  // ---- invoer (alleen in de modus "Tekst wijzigen") ----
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

  // Dichtstbijzijnde lettergreep binnen een kleine marge rond (cx, cy), of null.
  function verseAt(cx, cy) {
    const svg = engine.svg;
    if (!svg) return null;
    let best = null;
    let bestD = Infinity;
    for (const g of svg.querySelectorAll('g.verse')) {
      const r = g.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;
      const dx = cx < r.left ? r.left - cx : cx > r.right ? cx - r.right : 0;
      const dy = cy < r.top ? r.top - cy : cy > r.bottom ? cy - r.bottom : 0;
      const d = Math.hypot(dx, dy);
      if (d > 14) continue;
      const score = d + 0.05 * Math.hypot(cx - (r.left + r.right) / 2, cy - (r.top + r.bottom) / 2);
      if (score < bestD) { bestD = score; best = g; }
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
    const g = verseAt(p.x, p.y);
    if (!g) { deselect(); return; }
    let info = null;
    try { info = engine.lyricInfo(g); } catch (err) { console.error('[tekst]', err); }
    if (!info) {
      deselect();
      hint.textContent = 'Deze lettergreep kan niet gewijzigd worden.';
      return;
    }
    select(info);
  }

  function onPointerCancel(e) {
    if (pending && e.pointerId === pending.id) pending = null;
  }

  function onPageRendered() {
    if (!destroyed) applyMarks();
  }

  function onHistory(changes) {
    if (destroyed || !Array.isArray(changes) || !changes.some((c) => c && c.list === 'lyricEdits')) return;
    if (sel) updateBar();
    enqueue(() => engine.setLyricEdits(list()));
  }

  if (win) {
    win.addEventListener('pointerdown', onPointerDown, true);
    win.addEventListener('pointermove', onPointerMove, true);
    win.addEventListener('pointerup', onPointerUp, true);
    win.addEventListener('pointercancel', onPointerCancel, true);
  }
  engine.on('pagerendered', onPageRendered);
  let unsubHistory = () => {};
  if (ink && typeof ink.onHistory === 'function') unsubHistory = ink.onHistory(onHistory);

  updateBar();
  if (engine.svg) applyMarks();

  return {
    get active() { return active; },
    get hasSelection() { return !!sel; },
    get available() { return !!engine.canEditLyrics; },
    setActive(on) {
      const next = !!on;
      if (next === active) return;
      active = next;
      pending = null;
      if (!active) deselect();
      updateBar();
      host.classList.toggle('le-active', active);
      emitState();
    },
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
    destroy() {
      if (destroyed) return;
      destroyed = true;
      sel = null;
      if (win) {
        win.removeEventListener('pointerdown', onPointerDown, true);
        win.removeEventListener('pointermove', onPointerMove, true);
        win.removeEventListener('pointerup', onPointerUp, true);
        win.removeEventListener('pointercancel', onPointerCancel, true);
      }
      try { engine.off('pagerendered', onPageRendered); } catch (e) { /* negeren */ }
      try { unsubHistory(); } catch (e) { /* negeren */ }
      host.classList.remove('le-active');
      bar.textContent = '';
      subscribers.clear();
    },
  };
}
