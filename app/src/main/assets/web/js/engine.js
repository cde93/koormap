// engine.js — Verovio-wrapper voor Koormap [A]
//
// Zie PLAN.md, sectie "engine.js". Coördinaten in de geometrie zijn CSS-pixels ten
// opzichte van de linkerbovenhoek van het `stage`-element.
//
// Verovio draait in een Web Worker (verovio-worker.js, één voor de hele app), zodat de
// interface niet bevriest. Grote stukken worden in twee fasen geladen:
//   1. voorvertoning: alleen een venster van PREVIEW_MEASURES maten (bij openen vanaf het
//      begin, bij herindelen/partijen verbergen vanaf de eerste zichtbare maat);
//   2. op de achtergrond het volledige stuk; dat wordt ingewisseld op een rustig moment
//      (geen pen/vinger actief), waarna 'layout' en 'pagerendered' opnieuw vuren.
// Kan de worker niet starten of crasht hij, dan valt de engine terug op Verovio op de
// hoofdthread (vendor/verovio-toolkit-wasm.js als klassiek script, globale `verovio`),
// in één fase, zoals vroeger.
//
// Toonhoogtewijzigingen (note-edit.js): load(xml, { noteEdits }) en setNoteEdits(list) geven
// de lijst door; ze worden per pagina toegepast vlak voordat die gerenderd wordt (zie
// makeNoteEditor). noteInfo(id), findNote(pos) en getNoteMarks() geven informatie terug.

import { applyLyricEdits, lyricsIn, normText } from './lyric-xml.js';

const MEI_NS = 'http://www.music-encoding.org/ns/mei';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

// Verovio: hoogte van een vijflijnige balk = 8 * unit (standaard 9) = 72 pagina-eenheden;
// bij scale 100 is één pagina-eenheid één CSS-pixel.
const STAFF_UNITS = 72;

// Twee fasen alleen voor grote stukken.
const PREVIEW_MIN_MEASURES = 150;
const PREVIEW_MIN_CHARS = 600000;
const PREVIEW_MEASURES = 40;   // maten in de voorvertoning
const PREVIEW_RENDER = 4;      // zoveel voorvertoningspagina's worden alvast gerenderd
const CACHE_PAGES = 6;         // gerenderde pagina's (SVG-tekst) in het geheugen
const IDLE_MS = 1300;          // rust na pen/vinger vóór het inwisselen (> groepstijd van ink.js)
const IDLE_WAITING_MS = 250;   // idem als de gebruiker op de rest van het stuk wacht
const WORKER_INIT_TIMEOUT = 90000;

// Partituren uit een pdf verbergen lege balken per systeem met
// <staff-details print-object="no"/> bij de eerste maat van dat systeem. Wij delen
// zelf opnieuw in, dus dat valt dan midden in een regel en Verovio laat de hele
// maat weg. Altijd alle balken tonen; verbergen kan in de app per partij.
function showAllStaves(xml) {
  if (xml.indexOf('<staff-details') < 0 || xml.indexOf('print-object') < 0) return xml;
  return xml
    .replace(/<staff-details(?=[\s>\/])[^>]*>/g, (t) => t.replace(/\sprint-object\s*=\s*("[^"]*"|'[^']*')/, ''))
    .replace(/<staff-details\s*\/>\s*/g, '')
    .replace(/<staff-details\s*>\s*<\/staff-details>\s*/g, '');
}

// MuseScore schrijft soms dezelfde lettergreep meerdere keren op één noot
// (identieke <lyric>-elementen). Verovio zet die over elkaar en reserveert er
// ruimte voor, waardoor maten uitrekken. Houd per noot één exemplaar over.
// (Kopie in verovio-worker.js; daar gebeurt het normaal.)
export function cleanMusicXml(xml) {
  xml = showAllStaves(xml);
  if (xml.indexOf('<lyric') < 0) return xml;
  return xml.replace(/<note\b[\s\S]*?<\/note>/g, (note) => {
    if (note.indexOf('<lyric') < 0) return note;
    const seen = new Set();
    return note.replace(/<lyric\b[\s\S]*?<\/lyric>\s*/g, (lyric) => {
      const key = lyric.replace(/\s+/g, ' ').trim();
      if (seen.has(key)) return '';
      seen.add(key);
      return lyric;
    });
  });
}

let toolkitPromise = null;

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function nextFrame() {
  return new Promise((resolve) => {
    let done = false;
    const go = () => { if (!done) { done = true; resolve(); } };
    // dubbele rAF zodat een laadindicator eerst getekend wordt; setTimeout als vangnet
    // (rAF loopt niet in een verborgen tabblad).
    try {
      requestAnimationFrame(() => requestAnimationFrame(go));
    } catch (e) { /* geen rAF */ }
    setTimeout(go, 60);
  });
}

// ---- Verovio op de hoofdthread (terugval) ----------------------------------

function waitForRuntime() {
  return new Promise((resolve, reject) => {
    const v = window.verovio;
    if (!v || !v.module || typeof v.toolkit !== 'function') {
      reject(new Error('Verovio is niet geladen (vendor/verovio-toolkit-wasm.js ontbreekt).'));
      return;
    }
    if (window.__koorbladVerovioReady) { resolve(); return; }
    const mod = v.module;
    let done = false;
    let poll = null;
    let timer = null;
    let heapSeenAt = 0;
    const finish = () => {
      if (done) return;
      done = true;
      window.__koorbladVerovioReady = true;
      clearInterval(poll);
      clearTimeout(timer);
      resolve();
    };
    // Bestaande handler (bijv. van app.js) blijft werken.
    const prev = mod.onRuntimeInitialized;
    mod.onRuntimeInitialized = function () {
      try {
        if (typeof prev === 'function') prev.apply(this, arguments);
      } catch (e) {
        console.error(e);
      }
      finish();
    };
    // Vangnet: als de runtime al klaar was voordat wij de handler zetten (of iemand
    // anders hem daarna overschreef), wordt onRuntimeInitialized niet (meer) aangeroepen.
    // Module.HEAPU8 bestaat zodra de wasm geïnstantieerd is; run() volgt direct daarna.
    if (mod.HEAPU8) {
      setTimeout(finish, 50);
    }
    poll = setInterval(() => {
      if (!mod.HEAPU8) return;
      if (!heapSeenAt) heapSeenAt = Date.now();
      if (Date.now() - heapSeenAt > 1500) finish();
    }, 100);
    timer = setTimeout(() => {
      if (done) return;
      done = true;
      clearInterval(poll);
      reject(new Error('Verovio start niet op (time-out).'));
    }, 90000);
  });
}

function getToolkit() {
  if (!toolkitPromise) {
    toolkitPromise = waitForRuntime().then(() => {
      const v = window.verovio;
      try {
        if (typeof v.enableLog === 'function') v.enableLog(v.LOG_ERROR != null ? v.LOG_ERROR : 1);
      } catch (e) { /* niet kritiek */ }
      return new v.toolkit();
    });
    toolkitPromise.catch(() => { toolkitPromise = null; });
  }
  return toolkitPromise;
}

// ---- workers ----------------------------------------------------------------
// Elk open stuk heeft zijn eigen worker (een worker houdt één stuk vast): het zichtbare
// stuk en eventueel een volgend deel dat alvast is klaargezet. Vrije workers wachten in
// `idleWorkers` op het volgende stuk.

const idleWorkers = [];
const MAX_IDLE_WORKERS = 2;
let workerBroken = null; // fout waardoor workers niet (meer) werken: verder op de hoofdthread
let msgId = 0;
let srcCounter = 0;

function workerAlive(st) {
  return !!(st && !st.dead);
}

function dropIdle(st) {
  const i = idleWorkers.indexOf(st);
  if (i >= 0) idleWorkers.splice(i, 1);
}

function workerFailed(st, err) {
  if (st.dead) return;
  st.dead = true;
  st.error = err;
  workerBroken = err || new Error('Verovio-worker niet beschikbaar');
  dropIdle(st);
  console.warn('[engine] Verovio-worker niet beschikbaar' + (err && err.cmd ? ' (bij opdracht "' + err.cmd + '")' : '') + '; Verovio draait verder op de hoofdthread.', err);
  try { if (st.w) st.w.terminate(); } catch (e) { /* negeren */ }
  const pend = Array.from(st.pending.values());
  st.pending.clear();
  for (const p of pend) {
    const e = new Error('Verovio-worker uitgevallen');
    e.workerDied = true;
    try { p.reject(e); } catch (x) { /* negeren */ }
  }
}

function onWorkerMessage(st, m) {
  if (!m || m.id == null) return;
  const p = st.pending.get(m.id);
  if (!p) return;
  if (m.type === 'preview' || m.type === 'pages') {
    if (p.onProgress) {
      try { p.onProgress(m); } catch (e) { console.error('[engine]', e); }
    }
    return;
  }
  st.pending.delete(m.id);
  if (m.type === 'error') {
    const err = new Error(m.error || 'Onbekende fout in Verovio');
    err.fatal = !!m.fatal;
    err.cmd = p.cmd || '';
    err.filterFailed = !!m.filterFailed;
    p.reject(err);
    // wasm-abort: de worker is onbruikbaar; vanaf nu de hoofdthread
    if (err.fatal) workerFailed(st, err);
  } else {
    p.resolve(m);
  }
}

// Stuurt een opdracht naar worker `st`; → Promise met het laatste antwoord ({ type, data }).
function callWorker(st, cmd, payload, onProgress) {
  if (!st || st.dead) {
    const e = new Error('Verovio-worker niet beschikbaar');
    e.workerDied = true;
    return Promise.reject(e);
  }
  const id = ++msgId;
  return new Promise((resolve, reject) => {
    st.pending.set(id, { resolve, reject, onProgress, cmd });
    try {
      st.w.postMessage(Object.assign({}, payload || {}, { id, cmd }));
    } catch (e) {
      st.pending.delete(id);
      reject(e);
    }
  });
}

// Start een nieuwe worker; st.ready is klaar zodra Verovio erin geladen is.
function newWorker() {
  const st = { w: null, dead: false, error: null, pending: new Map(), ready: null };
  const fail = (e) => {
    st.dead = true;
    st.error = e;
    st.ready = Promise.reject(e);
    st.ready.catch(() => {});
    return st;
  };
  if (workerBroken) return fail(workerBroken);
  try {
    if (typeof Worker !== 'function') throw new Error('Web Workers worden niet ondersteund.');
    st.w = new Worker(new URL('./verovio-worker.js', import.meta.url));
  } catch (e) {
    workerBroken = e;
    console.warn('[engine] Verovio-worker kan niet starten; terugval op de hoofdthread.', e);
    return fail(e);
  }
  st.w.onmessage = (e) => onWorkerMessage(st, e.data);
  st.w.onerror = (e) => {
    try { e.preventDefault(); } catch (x) { /* negeren */ }
    workerFailed(st, new Error('Verovio-worker: ' + (e && e.message ? e.message : 'fout')));
  };
  st.w.onmessageerror = () => workerFailed(st, new Error('Verovio-worker: bericht niet te lezen'));
  st.ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Verovio-worker start niet op (time-out).')), WORKER_INIT_TIMEOUT);
    callWorker(st, 'init', {}).then(
      () => { clearTimeout(timer); resolve(true); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
  st.ready.catch((err) => workerFailed(st, err));
  return st;
}

// Een vrije worker (of een nieuwe) voor een stuk.
function acquireWorker() {
  while (idleWorkers.length) {
    const st = idleWorkers.pop();
    if (!st.dead) return st;
  }
  return newWorker();
}

// Stopt een worker zonder dat dit als storing telt (lopende opdrachten worden afgebroken).
function killWorker(st) {
  if (!st || st.dead) return;
  st.dead = true;
  dropIdle(st);
  try { st.w.terminate(); } catch (e) { /* negeren */ }
  const pend = Array.from(st.pending.values());
  st.pending.clear();
  for (const p of pend) {
    const e = new Error('Afgebroken');
    e.cancelled = true;
    try { p.reject(e); } catch (x) { /* negeren */ }
  }
}

function warmWorker() {
  if (workerBroken || idleWorkers.length) return;
  const st = newWorker();
  if (!st.dead) idleWorkers.push(st);
}

// Een stuk is gesloten. Een lopende loadData in de worker is niet te onderbreken: is de
// worker nog bezig, dan liever een verse (opnieuw compileren duurt korter dan wachten op
// een groot stuk). Anders blijft hij klaarstaan voor het volgende stuk.
function releaseWorker(st, busy) {
  if (!st || st.dead) return;
  if (busy || idleWorkers.length >= MAX_IDLE_WORKERS) {
    killWorker(st);
    warmWorker();
    return;
  }
  if (!idleWorkers.includes(st)) idleWorkers.push(st);
}

// Worker alvast opwarmen (wasm compileren) terwijl de bibliotheek zichtbaar is.
try {
  setTimeout(warmWorker, 1500);
} catch (e) { /* geen timers? dan bij createEngine */ }

// ---- tekst- en DOM-hulpjes -------------------------------------------------

function xmlIdOf(el) {
  return el.getAttributeNS(XML_NS, 'id') || el.getAttribute('xml:id') || el.getAttribute('id') || '';
}

function byTag(doc, name) {
  let list = doc.getElementsByTagNameNS(MEI_NS, name);
  if (!list || list.length === 0) list = doc.getElementsByTagName(name);
  return list;
}

function firstNumber(s) {
  if (s == null) return null;
  const m = String(s).match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}

function cleanText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function childText(el, localName) {
  for (const c of el.children) {
    if (c.localName === localName) return cleanText(c.textContent);
  }
  return '';
}

function decodeEntities(s) {
  if (s == null || s.indexOf('&') < 0) return s;
  return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (m, e) => {
    switch (e) {
      case 'lt': return '<';
      case 'gt': return '>';
      case 'amp': return '&';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const code = e.charAt(1) === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        try { return String.fromCodePoint(code); } catch (err) { return m; }
      }
    }
  });
}

// Waarde van een attribuut in een openingstag (tekst), of null.
function attrOf(tag, name) {
  const re = new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')');
  const m = re.exec(tag);
  return m ? decodeEntities(m[1] != null ? m[1] : m[2]) : null;
}

// Alle <part ...>…</part>-blokken in documentvolgorde: [{ id, bodyStart, end }].
function partBlocks(xml) {
  const out = [];
  const re = /<part(?=[\s>\/])[^>]*>/g;
  let m;
  while ((m = re.exec(xml))) {
    const tag = m[0];
    if (tag.charCodeAt(tag.length - 2) === 47) continue; // <part/>
    const bodyStart = m.index + tag.length;
    const end = xml.indexOf('</part>', bodyStart);
    if (end < 0) break;
    out.push({ id: attrOf(tag, 'id') || '', bodyStart, end });
    re.lastIndex = end + 7;
  }
  return out;
}

// Maatnummers (attribuut number) in partituurvolgorde, uit de eerste partij (partwise)
// of uit de maten op het hoogste niveau (timewise). Goedkoop, op tekstniveau.
function xmlMeasureInfo(xml) {
  const partwise = xml.search(/<score-partwise[\s>]/) >= 0;
  let region = xml;
  if (partwise) {
    const le = xml.indexOf('</part-list>');
    const re = /<part(?=[\s>\/])[^>]*>/g;
    re.lastIndex = le >= 0 ? le : 0;
    const m = re.exec(xml);
    if (m) {
      const start = m.index + m[0].length;
      const end = xml.indexOf('</part>', start);
      region = xml.slice(start, end > start ? end : xml.length);
    }
  }
  const ns = [];
  const mre = /<measure(?=[\s>\/])([^>]*)>/g;
  let mm;
  while ((mm = mre.exec(region))) {
    const n = attrOf(mm[1], 'number');
    ns.push(n != null && cleanText(n) ? cleanText(n) : String(ns.length + 1));
  }
  return { partwise, ns };
}

// ---- partijen ------------------------------------------------------------

function parseXml(xml) {
  let doc;
  try {
    doc = new DOMParser().parseFromString(xml, 'application/xml');
  } catch (e) {
    return null;
  }
  if (!doc || doc.getElementsByTagName('parsererror').length) return null;
  return doc;
}

function directChildren(el, localName) {
  return Array.from(el.children).filter((c) => c.localName === localName);
}

// Partijen uit de lijst <score-part>-elementen plus het aantal balken per part-id.
function buildParts(scoreParts, staveCount) {
  const parts = [];
  const seen = new Set();
  let staff = 1;
  let i = 0;
  for (const sp of scoreParts) {
    i++;
    const id = sp.getAttribute('id') || '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    let name = childText(sp, 'part-name');
    if (!name) name = childText(sp, 'part-abbreviation');
    if (!name) name = 'Partij ' + i;
    const count = Math.max(1, staveCount(id) || 1);
    const staves = [];
    for (let k = 1; k <= count; k++) staves.push(staff++);
    parts.push({ id, name, count, staves });
  }
  return parts.length ? parts : null;
}

// Partijen uit de (volledige) MusicXML, in partituurvolgorde, met hun ORIGINELE
// balknummers (1-gebaseerd over de hele partituur; <staves>2</staves> telt als twee).
// → [{ id, name, count, staves: [n, ...] }] of null als het bestand niet te lezen is.
// (Volledige DOM-versie; terugval voor readScorePartsFast.)
function readScoreParts(xml) {
  const doc = parseXml(xml);
  if (!doc) return null;
  const partList = doc.getElementsByTagName('part-list')[0];
  const scoreParts = partList ? directChildren(partList, 'score-part') : [];
  if (!scoreParts.length) return null;
  const partEls = new Map();
  for (const p of doc.getElementsByTagName('part')) {
    const id = p.getAttribute('id');
    if (id && !partEls.has(id)) partEls.set(id, p);
  }
  return buildParts(scoreParts, (id) => {
    let count = 1;
    const part = partEls.get(id);
    if (part) {
      for (const st of part.getElementsByTagName('staves')) {
        const n = parseInt(st.textContent, 10);
        if (n > count) count = n;
      }
    }
    return count;
  });
}

// Zelfde resultaat, maar zonder het hele (grote) document te parsen: alleen <part-list>
// met DOMParser, het aantal balken op tekstniveau.
function readScorePartsFast(xml) {
  try {
    const ls = xml.search(/<part-list[\s>]/);
    if (ls < 0) return null;
    const le = xml.indexOf('</part-list>', ls);
    if (le < 0) return null;
    const doc = parseXml(xml.slice(ls, le + 12));
    if (!doc) return readScoreParts(xml);
    const scoreParts = directChildren(doc.documentElement, 'score-part');
    if (!scoreParts.length) return null;
    const counts = new Map();
    const stRe = /<staves>\s*(\d+)\s*<\/staves>/g;
    for (const b of partBlocks(xml)) {
      if (!b.id) continue;
      const body = xml.slice(b.bodyStart, b.end);
      let c = counts.get(b.id) || 1;
      let m;
      stRe.lastIndex = 0;
      while ((m = stRe.exec(body))) {
        const n = parseInt(m[1], 10);
        if (n > c) c = n;
      }
      counts.set(b.id, c);
    }
    return buildParts(scoreParts, (id) => counts.get(id) || 1);
  } catch (e) {
    console.warn('[engine] partijen snel lezen mislukt; volledig lezen', e);
    return readScoreParts(xml);
  }
}

// Haalt in <part-list> de <part-group>-paren weg die geen <score-part> meer omsluiten.
function removeEmptyGroups(partList) {
  const open = new Map(); // nummer -> { el, members }
  for (const c of Array.from(partList.children)) {
    if (c.localName === 'score-part') {
      for (const g of open.values()) g.members++;
    } else if (c.localName === 'part-group') {
      const num = c.getAttribute('number') || '1';
      const type = c.getAttribute('type');
      if (type === 'start') {
        const prev = open.get(num);
        if (prev && prev.members === 0 && prev.el.parentNode) prev.el.parentNode.removeChild(prev.el);
        open.set(num, { el: c, members: 0 });
      } else if (type === 'stop') {
        const g = open.get(num);
        if (g) {
          if (g.members === 0) {
            if (g.el.parentNode) g.el.parentNode.removeChild(g.el);
            if (c.parentNode) c.parentNode.removeChild(c);
          }
          open.delete(num);
        }
      }
    }
  }
  for (const g of open.values()) {
    if (g.members === 0 && g.el.parentNode) g.el.parentNode.removeChild(g.el);
  }
}

// Verwijdert de partijen met deze id's (Set) uit de MusicXML: <score-part> in
// <part-list> en de bijbehorende <part>. Lege groepen verdwijnen ook.
// Lukt het niet, dan komt de xml ongewijzigd terug.
// (Gebruikt op de hoofdthread; de worker heeft een eigen tekstversie.)
export function filterMusicXml(xml, hiddenIds) {
  if (!hiddenIds || !hiddenIds.size) return xml;
  const doc = parseXml(xml);
  if (!doc) return xml;
  try {
    const partList = doc.getElementsByTagName('part-list')[0];
    if (partList) {
      for (const sp of directChildren(partList, 'score-part')) {
        if (hiddenIds.has(sp.getAttribute('id'))) partList.removeChild(sp);
      }
      removeEmptyGroups(partList);
    }
    // partwise: <part> onder de wortel; timewise: <part> binnen elke <measure>
    for (const p of Array.from(doc.getElementsByTagName('part'))) {
      if (hiddenIds.has(p.getAttribute('id')) && p.parentNode) p.parentNode.removeChild(p);
    }
    let out = new XMLSerializer().serializeToString(doc);
    if (!/^\s*<\?xml/.test(out)) out = '<?xml version="1.0" encoding="UTF-8"?>\n' + out;
    return out;
  } catch (e) {
    console.warn('[engine] partijen filteren mislukt', e);
    return xml;
  }
}

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function partsFromMei(meiDoc) {
  if (!meiDoc) return [];
  const seen = new Map();
  for (const sd of byTag(meiDoc, 'staffDef')) {
    const n = firstNumber(sd.getAttribute('n'));
    if (n == null || seen.has(n)) continue;
    let label = '';
    for (const c of sd.children) {
      if (c.localName === 'label') { label = cleanText(c.textContent); break; }
    }
    if (!label) label = cleanText(sd.getAttribute('label'));
    if (!label) {
      const grp = sd.parentElement;
      if (grp && grp.localName === 'staffGrp') {
        let gl = '';
        for (const c of grp.children) {
          if (c.localName === 'label') { gl = cleanText(c.textContent); break; }
        }
        if (!gl) gl = cleanText(grp.getAttribute('label'));
        if (gl) {
          const sibs = Array.from(grp.children).filter((c) => c.localName === 'staffDef');
          label = sibs.length > 1 ? gl + ' ' + (sibs.indexOf(sd) + 1) : gl;
        }
      }
    }
    if (!label) {
      for (const c of sd.children) {
        if (c.localName === 'labelAbbr') { label = cleanText(c.textContent); break; }
      }
    }
    seen.set(n, label || 'Balk ' + n);
  }
  return Array.from(seen.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([staff, label]) => ({ staff, label }));
}

// Balken uit de eerste <scoreDef> (tekst uit de worker) plus overige staffDef-nummers.
function stavesFromScoreDef(frag, extraNs) {
  let list = [];
  if (frag) {
    const d = parseXml(frag);
    if (d) list = partsFromMei(d);
  }
  const have = new Set(list.map((s) => s.staff));
  for (const n of extraNs || []) {
    if (n != null && !have.has(n)) {
      have.add(n);
      list.push({ staff: n, label: 'Balk ' + n });
    }
  }
  return list.sort((a, b) => a.staff - b.staff);
}

// ---- toonhoogtewijzigingen ---------------------------------------------------
// KOPIE: dit blok staat letterlijk gelijk in engine.js en verovio-worker.js; houd ze gelijk.
//
// Een wijziging: { measure, staff, layer, index, pname, oct, alter }, met measure = 0-gebaseerde
// maatindex in het hele stuk, staff = ORIGINEEL balknummer, layer = @n van de layer (anders het
// volgnummer binnen de balk), index = rangnummer van de noot binnen die layer in
// documentvolgorde (alleen <note>, ook in akkoorden; rusten tellen niet).
//
// Verovio past een 'set'-bewerking alleen toe op de pagina die het laatst gerenderd is.
// Daarom worden wijzigingen pas toegepast als hun pagina gerenderd wordt:
//   renderToSVG(p) (alleen als p niet al de huidige is) → edit set pname/oct/accid →
//   redoPagePitchPosLayout() → renderToSVG(p).
// Positie → id gaat via de MEI-tekst (alleen de maten die nodig zijn worden ontleed).

const NE_STEPS = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
const NE_SHARPS = 'fcgdaeb';
const NE_FLATS = 'beadgcf';
const NE_TAG = /<(\/?)([A-Za-z][\w.:-]*)([^>]*)>/g;
const neAttrRe = new Map();

// Waarde van een attribuut in een openingstag (tekst), of null.
function neAttr(tag, name) {
  let re = neAttrRe.get(name);
  if (!re) {
    re = new RegExp('\\s' + name.replace(/[.:]/g, '\\$&') + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')');
    neAttrRe.set(name, re);
  }
  const m = re.exec(tag);
  return m ? (m[1] != null ? m[1] : m[2]) : null;
}

function neInt(s) {
  if (s == null) return null;
  const m = String(s).match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}

// "2s" → 2, "3f" → -3, anders 0
function neKeyCount(sig) {
  const m = /^\s*(\d+)\s*([sf])/.exec(String(sig == null ? '' : sig));
  if (!m) return 0;
  const n = Math.min(7, parseInt(m[1], 10) || 0);
  return m[2] === 's' ? n : -n;
}

// Verhoging die de toonsoort voor deze stamtoon voorschrijft (-1, 0 of 1).
function neKeyAlter(sig, pname) {
  const k = neKeyCount(sig);
  if (k > 0) return NE_SHARPS.slice(0, k).indexOf(pname) >= 0 ? 1 : 0;
  if (k < 0) return NE_FLATS.slice(0, -k).indexOf(pname) >= 0 ? -1 : 0;
  return 0;
}

// Zichtbaar teken voor een gewijzigde noot (eenvoudige regel): 's' | 'f' | 'n' | null.
function neSign(sig, pname, alter) {
  if (alter === neKeyAlter(sig, pname)) return null;
  return alter > 0 ? 's' : alter < 0 ? 'f' : 'n';
}

function neAccidAlter(v) {
  switch (String(v == null ? '' : v)) {
    case 's': return 1;
    case 'f': return -1;
    case 'n': return 0;
    case 'ss': case 'x': return 2;
    case 'ff': return -2;
    default: return null;
  }
}

function nePosKey(e) {
  return e.measure + ':' + e.staff + ':' + e.layer + ':' + e.index;
}

// Controleert/normaliseert één wijziging; → object of null.
function neCleanEdit(e) {
  if (!e || typeof e !== 'object') return null;
  const int = (v) => (typeof v === 'number' && isFinite(v) ? Math.round(v) : NaN);
  const out = {
    measure: int(e.measure),
    staff: int(e.staff),
    layer: int(e.layer),
    index: int(e.index),
    pname: String(e.pname || '').toLowerCase(),
    oct: int(e.oct),
    alter: int(e.alter),
  };
  if (!(out.measure >= 0) || !(out.staff >= 1) || !(out.layer >= 0) || !(out.index >= 0)) return null;
  if (!(out.pname in NE_STEPS) || !(out.oct >= 0 && out.oct <= 9)) return null;
  if (!(out.alter >= -1 && out.alter <= 1)) out.alter = 0;
  return out;
}

function makeNoteEditor(getTk) {
  let ready = false;
  let mei = '';
  let offset = 0;
  let count = 0;            // aantal maten in dit document
  let full = false;         // volledig stuk: dan waarschuwen bij onvindbare posities
  let toOrig = null;        // [_, orig1, orig2, ...]: balk van Verovio → originele balk
  let toRaw = null;         // Map originele balk → balk van Verovio
  let pageOf = () => 0;     // lokale maatindex → pagina (0 = onbekend)
  let sc = null;            // scanner over de MEI (maatgrenzen, toonsoorten)
  let meas = new Map();     // lokale maatindex → [noot-records]
  let byId = new Map();     // id → record
  let desired = new Map();  // positiesleutel → wijziging
  let applied = new Map();  // positiesleutel → { rec, e, cur: { pname, oct, accid }, sign }
  let failed = new Set();   // sleutels waarvan de bewerking mislukte (tot de volgende lading)
  let unfixed = new Set();  // pagina's die nog redoPagePitchPosLayout nodig hebben
  let lastRendered = 0;
  const warned = new Set();

  const rawOf = (orig) => (toRaw ? toRaw.get(orig) : orig);
  const origOf = (raw) => {
    if (!toOrig || raw == null) return raw;
    const v = toOrig[raw];
    return v != null && v > 0 ? v : raw;
  };

  // ---- MEI scannen (incrementeel: alleen zo ver als nodig) ----
  function scanTo(stop) {
    if (!sc) {
      sc = { pos: 0, done: false, inM: false, counted: false, depth: 0, starts: [], ends: [], keys: [], defs: [] };
    }
    const s = sc;
    if (s.done || stop(s)) return;
    const re = NE_TAG;
    re.lastIndex = s.pos;
    let m;
    while ((m = re.exec(mei))) {
      const close = m[1] === '/';
      const name = m[2];
      const attrs = m[3];
      const self = attrs.length > 0 && attrs.charCodeAt(attrs.length - 1) === 47;
      if (!s.inM) {
        if (close) {
          if (name === 'scoreDef' || name === 'staffDef') {
            for (let k = s.defs.length - 1; k >= 0; k--) {
              if (s.defs[k].name === name) { s.defs.length = k; break; }
            }
          }
          continue;
        }
        if (name === 'measure') {
          const has = !!neAttr(attrs, 'xml:id');
          if (has) s.starts.push(m.index);
          if (self) {
            if (has) s.ends.push(re.lastIndex);
          } else {
            s.inM = true;
            s.counted = has;
            s.depth = 0;
          }
        } else if (name === 'scoreDef' || name === 'staffDef') {
          const n = name === 'staffDef' ? neInt(neAttr(attrs, 'n')) || 0 : 0;
          const sig = neAttr(attrs, 'keysig') || neAttr(attrs, 'key.sig');
          if (sig != null) s.keys.push({ at: s.starts.length, staff: n, sig });
          if (!self) s.defs.push({ name, n });
        } else if (name === 'keySig') {
          const sig = neAttr(attrs, 'sig') || neAttr(attrs, 'key.sig');
          if (sig != null) {
            const top = s.defs.length ? s.defs[s.defs.length - 1] : null;
            s.keys.push({ at: s.starts.length, staff: top && top.name === 'staffDef' ? top.n : 0, sig });
          }
        }
        continue;
      }
      if (close) {
        if (s.depth === 0) {
          if (name === 'measure') {
            s.inM = false;
            if (s.counted) s.ends.push(re.lastIndex);
            if (stop(s)) { s.pos = re.lastIndex; return; }
          }
        } else {
          s.depth--;
        }
        continue;
      }
      if (!self) s.depth++;
    }
    s.done = true;
    s.pos = mei.length;
  }

  // Toonsoort (bv. "2s") van balk `raw` in lokale maat `local`.
  function keyAt(local, raw) {
    scanTo((s) => s.ends.length > local);
    let sig = '0';
    for (const k of sc.keys) {
      if (k.at > local) break;
      if (k.staff === 0 || k.staff === raw) sig = k.sig;
    }
    return sig;
  }

  // Lokale maatindex van tekstpositie p, of -1.
  function measureAtPos(p) {
    scanTo((s) => s.ends.length && s.ends[s.ends.length - 1] > p);
    const st = sc.starts;
    let lo = 0;
    let hi = Math.min(st.length, sc.ends.length) - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (st[mid] <= p) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found >= 0 && p < sc.ends[found] ? found : -1;
  }

  // Alle noten van lokale maat i als records (gecachet).
  function parseMeasure(i) {
    if (meas.has(i)) return meas.get(i);
    scanTo((s) => s.ends.length > i);
    const recs = [];
    meas.set(i, recs);
    if (i < 0 || i >= sc.ends.length) return recs;
    const text = mei.slice(sc.starts[i], sc.ends[i]);
    const re = new RegExp(NE_TAG.source, 'g');
    let staff = null;
    let layer = null;
    let layersInStaff = 0;
    let note = null;
    const counters = new Map();
    let m;
    while ((m = re.exec(text))) {
      const close = m[1] === '/';
      const name = m[2];
      const attrs = m[3];
      const self = attrs.length > 0 && attrs.charCodeAt(attrs.length - 1) === 47;
      if (close) {
        if (name === 'note') note = null;
        else if (name === 'layer') layer = null;
        else if (name === 'staff') { staff = null; layer = null; }
        continue;
      }
      if (name === 'staff') {
        if (!self) { staff = neInt(neAttr(attrs, 'n')); layersInStaff = 0; }
      } else if (name === 'layer') {
        if (staff != null) {
          layersInStaff++;
          if (!self) {
            const n = neInt(neAttr(attrs, 'n'));
            layer = n != null ? n : layersInStaff;
          }
        }
      } else if (name === 'note') {
        if (staff == null || layer == null) continue;
        const ck = staff + ':' + layer;
        const index = counters.get(ck) || 0;
        counters.set(ck, index + 1);
        const id = neAttr(attrs, 'xml:id');
        const rec = {
          id: id || '',
          local: i,
          measure: offset + i,
          raw: staff,
          staff: origOf(staff),
          layer,
          index,
          pname: String(neAttr(attrs, 'pname') || '').toLowerCase(),
          oct: neInt(neAttr(attrs, 'oct')),
          accid: neAttr(attrs, 'accid') || '',
          accidGes: neAttr(attrs, 'accid.ges') || '',
          accidId: '',
          order: recs.length,
        };
        rec.key = nePosKey(rec);
        recs.push(rec);
        if (id) byId.set(id, rec);
        note = self ? null : rec;
      } else if (name === 'accid' && note) {
        const aid = neAttr(attrs, 'xml:id');
        if (aid && !note.accidId) {
          note.accidId = aid;
          const a = neAttr(attrs, 'accid');
          if (a) note.accid = a;
          const g = neAttr(attrs, 'accid.ges');
          if (g) note.accidGes = g;
        }
      }
    }
    return recs;
  }

  function recById(id) {
    if (!ready || !id) return null;
    let r = byId.get(id);
    if (r) return r;
    const p = mei.indexOf('xml:id="' + id + '"');
    if (p < 0) return null;
    const i = measureAtPos(p);
    if (i < 0) return null;
    parseMeasure(i);
    return byId.get(id) || null;
  }

  // Wijziging/positie → record, of null (met één waarschuwing als hij er zou moeten zijn).
  function resolve(e) {
    const local = e.measure - offset;
    if (local < 0 || local >= count) return null; // buiten het geladen venster
    const raw = rawOf(e.staff);
    if (raw == null) return null;                 // balk verborgen
    const key = nePosKey(e);
    const r = parseMeasure(local).find((x) => x.key === key) || null;
    if (!r && full && !warned.has(key)) {
      warned.add(key);
      console.warn('[noten] wijziging overgeslagen: noot niet gevonden (maat ' + (e.measure + 1) +
        ', balk ' + e.staff + ', layer ' + e.layer + ', noot ' + (e.index + 1) + ')');
    }
    return r && r.id ? r : null;
  }

  function pageOfEdit(e) {
    const local = e.measure - offset;
    if (local < 0 || local >= count) return 0;
    return pageOf(local) | 0;
  }

  function origState(rec) {
    return { pname: rec.pname, oct: rec.oct, accid: rec.accidId ? rec.accid : null };
  }

  function sigOf(rec) {
    return keyAt(rec.local, rec.raw);
  }

  // Doeltoestand van een noot voor wijziging e.
  function target(rec, e) {
    const sign = neSign(sigOf(rec), e.pname, e.alter);
    return { pname: e.pname, oct: e.oct, accid: rec.accidId ? (sign || '') : null, sign };
  }

  function same(a, b) {
    return a.pname === b.pname && a.oct === b.oct && (a.accid || '') === (b.accid || '');
  }

  function set(id, attribute, value) {
    let ok = false;
    try {
      ok = !!getTk().edit({ action: 'set', param: { elementId: id, attribute, value: String(value) } });
    } catch (err) {
      ok = false;
      console.warn('[noten] bewerking mislukt', err);
    }
    return ok;
  }

  // Wat moet er op pagina `page` gebeuren? → [{ key, rec, e (of null = terugzetten) }]
  function workFor(page) {
    const todo = [];
    if (!ready) return todo;
    for (const [key, e] of desired) {
      if (failed.has(key) || pageOfEdit(e) !== page) continue;
      const rec = resolve(e);
      if (!rec) continue;
      const a = applied.get(key);
      const cur = a ? a.cur : origState(rec);
      const tg = target(rec, e);
      // Ook wijzigingen van alleen het voorteken (zelfde nootkop) moeten worden toegepast.
      if (!same(cur, tg) || (a ? a.e.alter !== e.alter : !!tg.sign)) todo.push({ key, rec, e });
    }
    for (const [key, a] of applied) {
      if (desired.has(key) || failed.has(key)) continue;
      if ((pageOf(a.rec.local) | 0) === page) todo.push({ key, rec: a.rec, e: null });
    }
    return todo;
  }

  function applyOne(w) {
    const rec = w.rec;
    const a = applied.get(w.key);
    const cur = a ? a.cur : origState(rec);
    const t = w.e ? target(rec, w.e) : Object.assign(origState(rec), { sign: null });
    let ok = true;
    if (t.pname !== cur.pname) ok = set(rec.id, 'pname', t.pname) && ok;
    if (t.oct !== cur.oct) ok = set(rec.id, 'oct', t.oct) && ok;
    if (rec.accidId && (t.accid || '') !== (cur.accid || '')) ok = set(rec.accidId, 'accid', t.accid || '') && ok;
    if (!ok) {
      failed.add(w.key);
      console.warn('[noten] noot kon niet worden gewijzigd', rec.id);
    }
    const isOrig = same(t, origState(rec));
    if (!w.e || (isOrig && !t.sign)) applied.delete(w.key);
    else applied.set(w.key, { rec, e: w.e, cur: { pname: t.pname, oct: t.oct, accid: t.accid }, sign: t.sign });
  }

  return {
    get ready() { return ready; },
    // Nieuw document geladen (of herladen): nog niet bruikbaar tot reset().
    invalidate() {
      ready = false;
      lastRendered = 0;
    },
    // opts: { mei, offset, count, staffMap, staffDefCount, full, keep, pageOf }
    // keep = zelfde document na redoLayout (id's en toegepaste wijzigingen blijven).
    reset(opts) {
      const o = opts || {};
      pageOf = typeof o.pageOf === 'function' ? o.pageOf : () => 0;
      lastRendered = 0;
      if (o.keep && ready) {
        unfixed = new Set();
        for (const a of applied.values()) {
          const p = pageOf(a.rec.local) | 0;
          if (p > 0) unfixed.add(p);
        }
        return;
      }
      mei = typeof o.mei === 'string' ? o.mei : '';
      offset = Math.max(0, o.offset | 0);
      count = Math.max(0, o.count | 0);
      full = !!o.full;
      let map = Array.isArray(o.staffMap) && o.staffMap.length > 1 ? o.staffMap : null;
      if (map && o.staffDefCount && o.staffDefCount !== map.length - 1) map = null;
      toOrig = map;
      toRaw = null;
      if (map) {
        toRaw = new Map();
        for (let r = 1; r < map.length; r++) toRaw.set(map[r], r);
      }
      sc = null;
      meas = new Map();
      byId = new Map();
      applied = new Map();
      failed = new Set();
      unfixed = new Set();
      ready = true;
    },
    // Nieuwe gewenste lijst. → Set met pagina's (van dit document) die opnieuw moeten.
    setDesired(list) {
      const next = new Map();
      for (const raw of Array.isArray(list) ? list : []) {
        const e = neCleanEdit(raw);
        if (e) next.set(nePosKey(e), e);
      }
      const pages = new Set();
      if (ready) {
        const touch = (e) => { const p = pageOfEdit(e); if (p > 0) pages.add(p); };
        for (const [k, e] of next) {
          const old = desired.get(k);
          if (!old || old.pname !== e.pname || old.oct !== e.oct || old.alter !== e.alter) { failed.delete(k); touch(e); }
        }
        for (const [k, e] of desired) if (!next.has(k)) { failed.delete(k); touch(e); }
      }
      desired = next;
      return pages;
    },
    // Rendert pagina `page`; past eerst de wijzigingen op die pagina toe.
    render(page) {
      const tk = getTk();
      const p = page | 0 || 1;
      const todo = workFor(p);
      if (todo.length || unfixed.has(p)) {
        if (lastRendered !== p) tk.renderToSVG(p, false);
        lastRendered = p;
        for (const w of todo) applyOne(w);
        try {
          tk.redoPagePitchPosLayout();
        } catch (err) {
          console.warn('[noten] redoPagePitchPosLayout mislukt', err);
        }
        unfixed.delete(p);
      }
      const svg = tk.renderToSVG(p, false);
      lastRendered = p;
      return svg;
    },
    // Een ander deel van de code heeft zelf gerenderd of de layout gewijzigd.
    touch() { lastRendered = 0; },
    // Toegepaste wijzigingen: [{ id, measure, staff, layer, index, overlay }]
    // (overlay = 's'|'f'|'n' als er een teken nodig is maar de noot geen accid-kind heeft).
    marks() {
      const out = [];
      for (const a of applied.values()) {
        out.push({
          id: a.rec.id,
          measure: a.rec.measure,
          staff: a.rec.staff,
          layer: a.rec.layer,
          index: a.rec.index,
          overlay: a.rec.accidId ? null : (a.sign || null),
        });
      }
      return out;
    },
    // Gegevens van noot `id` in de huidige toestand, of null.
    info(id) {
      const rec = recById(id);
      if (!rec) return null;
      const keySig = sigOf(rec);
      const a = applied.get(rec.key);
      const base = {
        id: rec.id,
        measure: rec.measure,
        staff: rec.staff,
        layer: rec.layer,
        index: rec.index,
        accid: rec.accid || null,
        accidGes: rec.accidGes || null,
        accidId: rec.accidId || null,
        keySig,
        orig: { pname: rec.pname, oct: rec.oct, alter: 0 },
      };
      // (oorspronkelijke) verhoging van de noot, naar beste kunnen
      let alter = neAccidAlter(rec.accid);
      if (alter == null) alter = neAccidAlter(rec.accidGes);
      if (alter == null) {
        for (const r of parseMeasure(rec.local)) {
          if (r.order >= rec.order) break;
          if (r.raw === rec.raw && r.pname === rec.pname && r.oct === rec.oct) {
            const v = neAccidAlter(r.accid);
            if (v != null) alter = v;
          }
        }
      }
      if (alter == null) alter = neKeyAlter(keySig, rec.pname);
      base.orig.alter = alter;
      if (a) return Object.assign(base, { pname: a.e.pname, oct: a.e.oct, alter: a.e.alter, edited: true });
      return Object.assign(base, { pname: rec.pname, oct: rec.oct, alter, edited: false });
    },
    // Positie → element-id in dit document, of null.
    findId(pos) {
      const e = pos && typeof pos === 'object' ? pos : null;
      if (!ready || !e) return null;
      const q = {
        measure: Math.round(Number(e.measure)),
        staff: Math.round(Number(e.staff)),
        layer: Math.round(Number(e.layer)),
        index: Math.round(Number(e.index)),
      };
      if (![q.measure, q.staff, q.layer, q.index].every(isFinite)) return null;
      const local = q.measure - offset;
      if (local < 0 || local >= count || rawOf(q.staff) == null) return null;
      const key = nePosKey(q);
      const r = parseMeasure(local).find((x) => x.key === key);
      return r && r.id ? r.id : null;
    },
  };
}

// Tekstwijzigingen (lyric-edit.js) → genormaliseerde kopie:
// [{ measure, staff (origineel balknummer), ord, text, orig }].
function cleanLyricEdits(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const measure = Math.round(Number(e.measure));
    const staff = Math.round(Number(e.staff));
    const ord = Math.round(Number(e.ord));
    if (!(measure >= 0) || !(staff >= 1) || !(ord >= 0)) continue;
    const text = typeof e.text === 'string' ? e.text.trim().slice(0, 80) : '';
    if (!text || typeof e.orig !== 'string') continue;
    out.push({ measure, staff, ord, text, orig: e.orig });
  }
  return out;
}

// Lijst wijzigingen uit het aantekeningendocument → genormaliseerde kopie (voor de worker).
function cleanNoteEdits(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const e of list) {
    const c = neCleanEdit(e);
    if (c) out.push(c);
  }
  return out;
}

let mainDocCounter = 0;

// ---- engine --------------------------------------------------------------
//
// Documenttoestand (this._doc):
//   { key, phase: 'preview'|'full', offset, windowEnd, pageCount, usable,
//     measureIds, measureInfo: Map(id -> { index, n }), staffRaw: Map(id -> balk van
//     Verovio), staffOf: Map(id -> originele balk), pageTable: Int32Array|null,
//     meiStaves?, scoreDef, staffDefNs, svgs, noteMarks: [{ id, measure, staff, layer, index, overlay }] }
// In een voorvertoning zijn de maatindexen al die van het volledige stuk (offset + i).

class Engine {
  constructor(stage, mode, tk) {
    this.stage = stage;
    this.tk = tk || null;
    this._mode = mode === 'main' ? 'main' : 'worker';
    this.svg = null;
    this._listeners = new Map();
    this._layout = {
      width: Math.max(200, stage.clientWidth || 800),
      height: Math.max(200, stage.clientHeight || 1000),
      zoom: 1,
    };
    this._loaded = false;
    this._destroyed = false;
    this._page = 1;
    this._geom = null;
    this._anchor = 0;          // index van de eerste maat van de door de gebruiker gekozen pagina
    this._doc = null;          // document waarvan nu pagina's getoond worden
    this._next = null;         // volledig document dat klaarligt om in te wisselen
    this._cache = new Map();   // paginanummer -> SVG-tekst (van this._doc)
    this._inflight = new Set();
    this._gen = 0;             // generatie van (her)laadopdrachten; oudere antwoorden negeren
    this._renderSeq = 0;
    this._intent = null;       // wachtende navigatie tot het volledige stuk er is
    this._fullError = null;    // fase 2 mislukt
    this._pendingFirst = false; // opdracht loopt, nog niets nieuws te tonen
    this._appliedKey = '';     // opties van de laatste opdracht
    this._srcXml = '';         // MusicXML zoals aangeleverd, met de tekstwijzigingen erin
    this._origXml = '';        // MusicXML zoals aangeleverd (zonder tekstwijzigingen)
    this._partwise = false;
    this._lyricEdits = [];     // gewenste tekstwijzigingen (genormaliseerd)
    this._cleanXml = null;     // opgeschoond (alleen hoofdthread)
    this._srcKey = 0;
    this._xmlNs = [];          // maatnummers uit de MusicXML (voor fase 1)
    this._big = false;
    this._domFilter = false;   // tekstfilter in de worker faalde: met DOMParser filteren
    this._allParts = null;     // [{ id, name, count, staves }] uit de MusicXML, of null
    this._partsReliable = false; // balknummering van Verovio klopt met _allParts
    this._meiStaves = [];      // terugval: [{ staff, label }] uit de MEI
    this._hidden = new Set();  // verborgen part-id's
    this._hiddenStaves = [];   // originele balknummers van verborgen partijen
    this._staffMap = null;     // [_, orig1, orig2, ...]: balk van Verovio -> originele balk
    this._mainQueue = Promise.resolve();
    this._noteEdits = [];      // gewenste toonhoogtewijzigingen (genormaliseerd)
    this._ne = null;           // makeNoteEditor op de hoofdthread (alleen bij terugval)

    // Pen/vinger actief? Het volledige stuk wordt pas op een rustig moment ingewisseld.
    this._pointers = new Set();
    this._lastPointer = 0;
    this._swapTimer = null;
    this._swapping = false;
    this._onPtrDown = (e) => { this._pointers.add(e.pointerId); this._lastPointer = Date.now(); };
    this._onPtrMove = (e) => { if (this._pointers.has(e.pointerId)) this._lastPointer = Date.now(); };
    this._onPtrUp = (e) => {
      this._pointers.delete(e.pointerId);
      this._lastPointer = Date.now();
      if (this._next) this._scheduleSwap();
    };
    this._onInkStart = () => { this._lastPointer = Date.now(); };
    window.addEventListener('pointerdown', this._onPtrDown, true);
    window.addEventListener('pointermove', this._onPtrMove, true);
    window.addEventListener('pointerup', this._onPtrUp, true);
    window.addEventListener('pointercancel', this._onPtrUp, true);
    window.addEventListener('koorblad:inkstart', this._onInkStart);

    this.pageEl = document.createElement('div');
    this.pageEl.className = 'score-page';
    stage.appendChild(this.pageEl);
  }

  // true zolang dit stuk in een eigen worker gezet wordt (dan kan er een tweede stuk naast bestaan)
  get threaded() { return this._mode === 'worker' && workerAlive(this._ws); }
  get pageCount() { return this._doc ? this._doc.pageCount : 0; }
  get page() { return this._page; }
  // false zolang alleen de voorvertoning er is
  get complete() { return !(this._doc && this._doc.phase === 'preview'); }
  // false als de paginanummers (nog) niet die van het volledige stuk zijn
  get pageExact() { return !(this._doc && this._doc.phase === 'preview' && this._doc.offset > 0); }
  // er wacht een navigatie op het volledige stuk
  get waiting() { return !!this._intent; }
  // een (her)laadopdracht loopt en er is nog niets nieuws te tonen
  get busy() { return this._pendingFirst; }
  get loadError() { return this._fullError ? (this._fullError.message || String(this._fullError)) : null; }

  on(event, cb) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(cb);
  }

  off(event, cb) {
    const set = this._listeners.get(event);
    if (set) set.delete(cb);
  }

  _emit(event, data) {
    const set = this._listeners.get(event);
    if (!set) return;
    for (const cb of Array.from(set)) {
      try { cb(data); } catch (e) { console.error('[engine] fout in ' + event + '-handler', e); }
    }
  }

  // Doel-balkhoogte in CSS-pixels bij zoom 1: afhankelijk van het scherm.
  _targetStaffPx() {
    const { width, height, zoom } = this._layout;
    const base = clamp(Math.min(width, height) / 22, 22, 46);
    return base * (zoom || 1);
  }

  _options() {
    const { width, height } = this._layout;
    const scale = Math.round(clamp((this._targetStaffPx() / STAFF_UNITS) * 100, 5, 400));
    const f = 100 / scale; // CSS-px -> pagina-eenheden
    const marginPx = 6;
    return {
      scale,
      pageWidth: Math.round(clamp(Math.floor(width) * f, 100, 100000)),
      pageHeight: Math.round(clamp(Math.floor(height) * f, 100, 60000)),
      pageMarginLeft: Math.round(marginPx * f),
      pageMarginRight: Math.round(marginPx * f),
      pageMarginTop: Math.round(marginPx * f),
      pageMarginBottom: Math.round(marginPx * f),
      adjustPageHeight: false,
      breaks: 'auto',
      header: 'none',
      footer: 'none',
      // Lege balken per regel weglaten (instelling). De eerste pagina en tempowissels doen mee,
      // anders verschilt de voorvertoning (een venster van maten) van het volledige stuk.
      condense: this._layout.condense ? 'auto' : 'none',
      condenseFirstPage: true,
      condenseTempoPages: true,
      lyricSize: 5,
      svgRemoveXlink: true,
    };
  }

  // Aantal maten dat een bladzijde met de volgende deelt (0 = uit). Alleen met de worker.
  _overlap() {
    if (this._ovBroken) return 0; // een bladzijde paste niet: dit stuk verder gewoon indelen
    return this._mode === 'worker' ? clamp(Math.round(Number(this._layout.overlap) || 0), 0, 8) : 0;
  }

  // Alles wat de indeling bepaalt, als tekst.
  _layoutSig() {
    return JSON.stringify(this._options()) + '|ov' + this._overlap();
  }

  // Vangnet: de worker meldt dat een bladzijde met overlap niet op het scherm past (kan alleen
  // bij een onthouden indeling). Dit stuk gaat dan verder met de gewone indeling.
  _ovCheck(m) {
    if (!m || !m.data || !m.data.ovBad || this._ovBroken || this._destroyed) return;
    this._ovBroken = true;
    console.warn('[engine] overlappende bladzijden: bladzijde ' + m.data.ovBad + ' past niet; gewone indeling');
    try {
      if (this._cacheId) {
        const name = 'koorblad.indeling.' + this._cacheId;
        const list = JSON.parse(localStorage.getItem(name) || '[]');
        if (Array.isArray(list)) localStorage.setItem(name, JSON.stringify(list.filter((e) => e && !e.o)));
      }
    } catch (e) { /* niet kritiek */ }
    setTimeout(() => {
      if (this._destroyed || !this._loaded || this._mode !== 'worker') return;
      this._runJob({ reason: 'layout', anchor: this._anchor, show: true }).catch((e) => console.error('[engine] opnieuw indelen mislukt', e));
    }, 0);
  }

  // Onthouden bladzijden bij overlappende bladzijden (zelfde lijst als de regelindeling).
  _loadOv(key) {
    if (!this._cacheId) return null;
    try {
      const list = JSON.parse(localStorage.getItem('koorblad.indeling.' + this._cacheId) || '[]');
      const hit = Array.isArray(list) ? list.find((e) => e && e.k === key) : null;
      return hit && hit.o ? hit.o : null;
    } catch (e) {
      return null;
    }
  }

  _saveOv(key, ov) {
    if (!this._cacheId || !ov || !Array.isArray(ov.starts)) return;
    try {
      const name = 'koorblad.indeling.' + this._cacheId;
      let list = [];
      try { list = JSON.parse(localStorage.getItem(name) || '[]'); } catch (e) { list = []; }
      if (!Array.isArray(list)) list = [];
      list = list.filter((e) => e && e.k !== key);
      list.unshift({ k: key, o: ov });
      localStorage.setItem(name, JSON.stringify(list.slice(0, 4)));
    } catch (e) {
      console.warn('[engine] indeling niet te onthouden', e);
    }
  }

  // Onthouden regelindeling (alleen op dit apparaat, niet in de backup): per stuk de
  // laatste paar indelingen, elk voor één combinatie van scherm, zoom en zichtbare partijen.
  _loadBreaks(key) {
    if (!this._cacheId) return null;
    try {
      const list = JSON.parse(localStorage.getItem('koorblad.indeling.' + this._cacheId) || '[]');
      const hit = Array.isArray(list) ? list.find((e) => e && e.k === key) : null;
      return hit && hit.b ? hit.b : null;
    } catch (e) {
      return null;
    }
  }

  _saveBreaks(key, breaks) {
    if (!this._cacheId || !breaks || !Array.isArray(breaks.sys) || !Array.isArray(breaks.pg)) return;
    try {
      const name = 'koorblad.indeling.' + this._cacheId;
      let list = [];
      try { list = JSON.parse(localStorage.getItem(name) || '[]'); } catch (e) { list = []; }
      if (!Array.isArray(list)) list = [];
      list = list.filter((e) => e && e.k !== key);
      list.unshift({ k: key, b: breaks });
      localStorage.setItem(name, JSON.stringify(list.slice(0, 4)));
    } catch (e) {
      console.warn('[engine] indeling niet te onthouden', e);
    }
  }

  _clean() {
    if (this._cleanXml == null) this._cleanXml = cleanMusicXml(this._srcXml);
    return this._cleanXml;
  }

  // ---- documenten ----------------------------------------------------------

  _makeDoc(d, phase) {
    const offset = phase === 'preview' ? Math.max(0, d.offset | 0) : 0;
    const ids = Array.isArray(d.measureIds) ? d.measureIds : [];
    const ns = Array.isArray(d.measureNs) ? d.measureNs : [];
    const info = new Map();
    for (let i = 0; i < ids.length; i++) {
      const index = offset + i;
      const n = ns[i];
      info.set(ids[i], { index, n: n != null && n !== '' ? String(n) : String(index + 1) });
    }
    const raw = new Map();
    const sIds = d.staffIds || [];
    const sNs = d.staffNs || [];
    for (let i = 0; i < sIds.length; i++) raw.set(sIds[i], sNs[i]);
    const pageCount = Math.max(1, d.pageCount | 0);
    return {
      key: d.key,
      phase,
      offset,
      windowEnd: !!d.windowEnd,
      pageCount,
      usable: phase === 'preview' ? clamp(d.usable | 0, 1, pageCount) : pageCount,
      measureIds: ids,
      measureInfo: info,
      staffRaw: raw,
      staffOf: null,
      pageTable: d.pageTable instanceof Int32Array ? d.pageTable : (d.pageTable ? Int32Array.from(d.pageTable) : null),
      meiStaves: null,
      scoreDef: d.scoreDef || '',
      staffDefNs: d.staffDefNs || [],
      svgs: d.svgs || {},
      noteMarks: Array.isArray(d.noteMarks) ? d.noteMarks : [],
      // overlappende bladzijden: { n, total, starts, ends } (maatindexen per bladzijde) of null
      ov: phase === 'full' && d.ov ? d.ov : null,
      ovTimes: d.ovTimes || null,
      heapMB: d.heapMB || (d.ovTimes && d.ovTimes.heapMB) || 0,
    };
  }

  // Balknummering van Verovio (1..N over de zichtbare balken) terugvertalen naar de
  // originele nummers. → false als de telling niet klopt terwijl er partijen verborgen zijn.
  _applyStaves(doc) {
    const meiStaves = doc.meiStaves || stavesFromScoreDef(doc.scoreDef, doc.staffDefNs);
    const all = this._allParts;
    const visible = all ? all.filter((p) => !this._hidden.has(p.id)) : null;
    const visStaves = visible ? [].concat(...visible.map((p) => p.staves)) : null;
    if (all && (meiStaves.length === 0 || meiStaves.length === visStaves.length)) {
      this._partsReliable = true;
      this._staffMap = [0].concat(visStaves);
    } else if (all && this._hidden.size) {
      return false;
    } else {
      this._partsReliable = false;
      this._staffMap = null;
    }
    this._meiStaves = meiStaves;
    this._hiddenStaves = all
      ? [].concat(...all.filter((p) => this._hidden.has(p.id)).map((p) => p.staves))
      : [];
    const of = new Map();
    for (const [id, n] of doc.staffRaw) of.set(id, this._orig(n));
    doc.staffOf = of;
    return true;
  }

  _installDoc(doc) {
    this._doc = doc;
    this._cache = new Map();
    this._inflight.clear();
    this._renderSeq++;
    const svgs = doc.svgs || {};
    for (const k of Object.keys(svgs)) {
      if (svgs[k] != null) this._cache.set(Number(k), svgs[k]);
    }
    doc.svgs = null;
    this._geom = null;
  }

  // Balknummer van Verovio -> origineel balknummer.
  _orig(n) {
    const m = this._staffMap;
    if (!m || n == null) return n;
    const v = m[n];
    return v != null && v > 0 ? v : n;
  }

  // → Set met geldige id's, of null als daarmee niets meer zichtbaar zou zijn.
  _sanitizeHidden(ids) {
    const all = this._allParts;
    if (!all || !all.length) return new Set();
    const valid = new Set(all.map((p) => p.id));
    const out = new Set();
    for (const id of ids || []) if (valid.has(String(id))) out.add(String(id));
    if (out.size >= all.length) return null;
    return out;
  }

  _totalMeasures() {
    const d = this._doc;
    if (d && d.phase === 'full' && d.measureIds.length) return d.measureIds.length;
    return this._xmlNs.length || (d ? d.offset + d.measureIds.length : 0);
  }

  // Pagina van maat `index` in dit document (zonder rekening te houden met `usable`).
  _pageInDoc(doc, index) {
    if (!doc || !doc.measureIds.length) return 1;
    const local = clamp(Math.round((Number(index) || 0) - doc.offset), 0, doc.measureIds.length - 1);
    if (doc.pageTable && doc.pageTable.length > local) {
      const p = doc.pageTable[local];
      return p > 0 ? clamp(p, 1, doc.pageCount) : 1;
    }
    if (this._mode === 'main' && this.tk && doc === this._doc) {
      let p = 0;
      try { p = this.tk.getPageWithElement(doc.measureIds[local]); } catch (e) { p = 0; }
      return p > 0 ? clamp(p, 1, doc.pageCount) : 1;
    }
    return 1;
  }

  _lastMeasureOnPage(doc, page) {
    const t = doc.pageTable;
    if (!t || !t.length) return doc.offset + doc.measureIds.length - 1;
    let last = 0;
    for (let i = 0; i < t.length; i++) {
      if (t[i] <= page) last = i;
      else break;
    }
    return doc.offset + last;
  }

  // ---- laden ---------------------------------------------------------------

  // opts.hiddenParts: part-id's die meteen verborgen worden (zie setHiddenParts).
  async load(xml, opts) {
    if (typeof xml !== 'string' || !xml.trim()) throw new Error('Leeg bestand.');
    this._loaded = false;
    this._ovBroken = false;
    this._geom = null;
    this._doc = null;
    this._next = null;
    this._dropIntent();
    await nextFrame(); // laat de laadindicator eerst tekenen
    if (this._destroyed) return;
    this._srcXml = xml;
    this._cleanXml = null;
    this._allParts = readScorePartsFast(xml);
    let info = { partwise: false, ns: [] };
    try { info = xmlMeasureInfo(xml); } catch (e) { console.warn('[engine] maatnummers lezen mislukt', e); }
    this._xmlNs = info.ns;
    this._big = info.partwise && info.ns.length >= PREVIEW_MIN_MEASURES && xml.length >= PREVIEW_MIN_CHARS;
    const want = opts && Array.isArray(opts.hiddenParts) ? opts.hiddenParts : [];
    this._hidden = this._sanitizeHidden(want) || new Set();
    this._noteEdits = cleanNoteEdits(opts && opts.noteEdits);
    // opts.lyricEdits: tekstwijzigingen; ze gaan het bestand in voordat het gezet wordt.
    this._origXml = xml;
    this._partwise = !!info.partwise;
    this._lyricEdits = cleanLyricEdits(opts && opts.lyricEdits);
    xml = this._withLyrics(xml);
    this._srcXml = xml;
    // opts.cacheId: naam waaronder de regelindeling op dit apparaat onthouden wordt.
    this._cacheId = opts && opts.cacheId ? String(opts.cacheId) : '';
    this._page = 1;
    // opts.startMeasure: maatindex waar het stuk opent (laatst bekeken plek).
    const startAt = Math.max(0, Math.min(Math.max(0, info.ns.length - 1), Math.round(Number(opts && opts.startMeasure) || 0)));
    this._anchor = startAt;

    if (this._mode === 'worker') {
      try {
        this._srcKey = ++srcCounter;
        await callWorker(this._ws, 'source', { xml, srcKey: this._srcKey });
        if (this._destroyed) return;
        try {
          await this._runJob({ reason: 'load', anchor: startAt, show: false });
        } catch (e) {
          if (this._mode !== 'worker' || !this._hidden.size || (e && (e.workerDied || e.fatal))) throw e;
          console.warn('[engine] laden met verborgen partijen mislukt; alles tonen', e);
          this._hidden = new Set();
          await this._runJob({ reason: 'load', anchor: startAt, show: false });
        }
      } catch (e) {
        if (this._destroyed) return;
        if (!(e && (e.workerDied || e.fatal))) throw e;
        await this._fallbackToMain(e);
        this._doc = null;
      }
      if (this._destroyed) return;
    }
    if (this._mode === 'main' && !this._doc) {
      await nextFrame();
      if (this._destroyed) return;
      try {
        this._mainLoad();
      } catch (e) {
        if (!this._hidden.size) throw e;
        console.warn('[engine] laden met verborgen partijen mislukt; alles tonen', e);
        this._hidden = new Set();
        this._mainLoad();
      }
    }
    if (!this._doc) throw new Error('Laden afgebroken.');
    this._page = 1;
    this._anchor = 0;
    this._loaded = true;
  }

  // Start een (her)laadopdracht in de worker. Resolvet (true) zodra er iets te tonen is
  // (voorvertoning of volledig stuk); de volledige versie volgt dan op de achtergrond.
  // false als de opdracht door een nieuwere vervangen werd.
  _runJob(spec) {
    const gen = ++this._gen;
    this._dropIntent();
    this._next = null;
    this._fullError = null;
    clearTimeout(this._swapTimer);
    const options = this._options();
    const overlap = this._overlap();
    this._appliedKey = this._layoutSig();
    const total = this._xmlNs.length;
    const anchor = clamp(Math.round(spec.anchor || 0), 0, Math.max(0, total - 1));
    const preview = this._big ? { start: anchor, count: PREVIEW_MEASURES } : null;
    const hidden = Array.from(this._hidden);
    const baseKey = this._appliedKey + '|' + hidden.map(String).sort().join(',') + '|' + this._srcXml.length;
    const layoutKey = baseKey + '|' + JSON.stringify(this._noteEdits || []).length;
    // Overlappende bladzijden: gewijzigde noten tellen niet mee. De bladzijdewissels liggen vast,
    // dus een andere toonhoogte verplaatst geen maat; en bij het meten doen de wijzigingen niet
    // mee. Wordt een bladzijde er te hoog door, dan vangt de controle bij het tekenen dat op.
    const ovKey = baseKey;
    const payload = {
      breaks: preview && !overlap ? this._loadBreaks(layoutKey) : null,
      overlap,
      ovDebug: !!this._layout.ovDebug, // alleen voor de proefopstelling: vangnet uit
      ovCache: overlap ? this._loadOv(ovKey) : null,
      srcKey: this._srcKey,
      hidden,
      options,
      preview,
      anchor,
      render: PREVIEW_RENDER,
      relayout: spec.reason === 'layout' && !overlap && !this._big && !!this._doc && this._doc.phase === 'full',
      expectParts: this._allParts ? this._allParts.length - this._hidden.size : 0,
      noteEdits: this._noteEdits,
      staffMap: this._predictStaffMap(),
    };
    if (this._domFilter && hidden.length) {
      // terugval: op de hoofdthread met DOMParser filteren
      payload.xml = filterMusicXml(this._srcXml, this._hidden);
      payload.filterKey = hidden.slice().sort().join('\u0001');
      payload.hidden = [];
    }
    this._pendingFirst = true;
    this._emit('progress', { phase: preview ? 'preview' : 'full', done: false });

    return new Promise((resolve, reject) => {
      let first = true;
      const stale = () => gen !== this._gen || this._destroyed;
      const installFirst = (data, phase) => {
        first = false;
        const doc = this._makeDoc(data, phase);
        if (!this._applyStaves(doc)) {
          resolve(this._restartWithoutHidden(spec));
          return;
        }
        this._pendingFirst = false;
        this._installDoc(doc);
        // follow: heeft de gebruiker intussen gebladerd, dan blijft hij waar hij nu is
        if (spec.show) this._showFirst(spec.follow ? this._anchor : anchor);
        this._emit('layout', { pageCount: this.pageCount, page: this._page });
        this._emit('progress', { phase, done: true });
        resolve(true);
      };
      const failFirst = (err) => {
        first = false;
        this._pendingFirst = false;
        this._appliedKey = '';
        this._emit('progress', { phase: 'full', done: true, error: err && err.message ? err.message : String(err) });
        reject(err);
      };

      callWorker(this._ws, 'job', payload, (m) => {
        if (stale()) return;
        if (m.type === 'pages') {
          // extra voorvertoningspagina's
          const d = this._doc;
          if (d && m.data && d.key === m.data.key) {
            const svgs = m.data.svgs || {};
            for (const k of Object.keys(svgs)) if (svgs[k] != null) this._cache.set(Number(k), svgs[k]);
            if (Array.isArray(m.data.noteMarks)) d.noteMarks = m.data.noteMarks;
          }
          return;
        }
        if (m.type !== 'preview' || !first) return;
        try { installFirst(m.data, 'preview'); } catch (e) { failFirst(e); }
      }).then((m) => {
        if (stale() || !m || m.type === 'superseded') {
          if (first) { first = false; if (gen === this._gen) this._pendingFirst = false; resolve(false); }
          return;
        }
        if (this._big) this._saveBreaks(layoutKey, m.data && m.data.breaks);
        if (overlap && m.data && m.data.ov && !(this._loadOv(ovKey))) this._saveOv(ovKey, m.data.ov);
        if (first) {
          try { installFirst(m.data, 'full'); } catch (e) { failFirst(e); }
          return;
        }
        // fase 2 klaar: inwisselen zodra het rustig is
        this._next = { gen, data: m.data, doc: null };
        this._scheduleSwap();
      }, (err) => {
        if (stale()) {
          if (first) { first = false; resolve(false); }
          return;
        }
        if (err && (err.workerDied || err.fatal)) {
          // worker kapot: dezelfde opdracht op de hoofdthread uitvoeren
          const spec2 = Object.assign({}, spec, { show: !!spec.show || !first, anchor: first ? spec.anchor : this._anchor });
          const run = this._fallbackToMain(err).then(() => this._mainRun(spec2));
          if (first) { first = false; this._pendingFirst = false; run.then(resolve, reject); }
          else run.catch((e) => console.error('[engine] terugval mislukt', e));
          return;
        }
        if (first && err && err.filterFailed && !this._domFilter) {
          console.warn('[engine] partijen filteren in de worker mislukt; filteren op de hoofdthread', err);
          this._domFilter = true;
          first = false;
          resolve(this._runJob(spec));
          return;
        }
        if (first) { failFirst(err); return; }
        // fase 2 mislukt: de voorvertoning blijft staan
        console.error('[engine] het volledige stuk laden mislukt', err);
        this._fullError = err;
        this._dropIntent();
        this._emit('progress', { phase: 'full', done: true, background: true, error: err && err.message ? err.message : String(err) });
      });
    });
  }

  _restartWithoutHidden(spec) {
    console.warn('[engine] balktelling MusicXML/MEI verschilt; partijen verbergen uitgeschakeld');
    this._hidden = new Set();
    this._allParts = null;
    if (this._mode === 'worker') return this._runJob(spec);
    return this._mainRun(spec);
  }

  // Eerste weergave na een nieuwe opdracht: de pagina met de ankermaat.
  _showFirst(anchor) {
    const doc = this._doc;
    if (!doc) return Promise.resolve(false);
    let page = this._pageInDoc(doc, anchor);
    if (doc.phase === 'preview' && page > doc.usable) page = doc.usable;
    return this._showPageNow(page);
  }

  // ---- terugval op de hoofdthread ------------------------------------------

  async _fallbackToMain(err) {
    if (this._mode === 'main') return;
    console.warn('[engine] verder zonder worker', err);
    this._mode = 'main';
    this._next = null;
    clearTimeout(this._swapTimer);
    this._dropIntent();
    this._pendingFirst = false;
    this.tk = await getToolkit();
  }

  async _mainRun(spec) {
    ++this._gen;
    this._dropIntent();
    this._fullError = null;
    await nextFrame();
    if (this._destroyed) return false;
    this._mainLoad();
    if (spec && spec.show) this._showPageNow(this.pageOfMeasure(spec.anchor || 0));
    this._emit('layout', { pageCount: this.pageCount, page: this._page });
    this._emit('progress', { phase: 'full', done: true });
    return true;
  }

  // Laadt de MusicXML zonder de verborgen partijen in Verovio (met de huidige opties).
  _mainLoad() {
    const options = this._options();
    this._appliedKey = this._layoutSig();
    this.tk.setOptions(options);
    const xml = this._hidden.size ? filterMusicXml(this._clean(), this._hidden) : this._clean();
    const ne = this._mainNe();
    ne.invalidate(); // oude id's verdwijnen
    let ok = false;
    try {
      ok = this.tk.loadData(xml);
    } catch (e) {
      throw new Error('Verovio kon dit bestand niet lezen: ' + (e && e.message ? e.message : e));
    }
    const count = ok ? this.tk.getPageCount() : 0;
    if (!ok || !count) {
      let log = '';
      try { log = cleanText(this.tk.getLog()); } catch (e) { /* geen log */ }
      throw new Error('Verovio kon dit bestand niet zetten.' + (log ? ' ' + log.slice(0, 300) : ''));
    }
    const doc = this._mainIndex(count);
    if (!this._applyStaves(doc)) {
      console.warn('[engine] balktelling MusicXML/MEI verschilt; partijen verbergen uitgeschakeld');
      this._hidden = new Set();
      this._allParts = null;
      this._mainLoad();
      return;
    }
    // toonhoogtewijzigingen: positie → id via de MEI; toegepast bij het renderen per pagina
    ne.reset({
      mei: doc.meiText || '',
      offset: 0,
      count: doc.measureIds.length,
      staffMap: this._staffMap,
      staffDefCount: 0,
      full: true,
      keep: false,
      pageOf: (i) => this._pageInDoc(doc, i),
    });
    doc.meiText = null;
    ne.setDesired(this._noteEdits);
    this._installDoc(doc);
  }

  _mainNe() {
    if (!this._ne) this._ne = makeNoteEditor(() => this.tk);
    return this._ne;
  }

  // Rendert een pagina op de hoofdthread (met de toonhoogtewijzigingen).
  _mainRender(page) {
    const ne = this._mainNe();
    const str = ne.render(page);
    if (this._doc) this._doc.noteMarks = ne.ready ? ne.marks() : [];
    return str;
  }

  // Bouwt index (documentvolgorde) -> id en balknummers (nummering van Verovio) uit de MEI.
  _mainIndex(pageCount) {
    const doc = this._makeDoc({ key: 'main' + (++mainDocCounter), pageCount }, 'full');
    let mei = null;
    try {
      const s = this.tk.getMEI({ pageNo: 0, scoreBased: true });
      doc.meiText = s; // voor de toonhoogtewijzigingen (zie _mainLoad)
      mei = new DOMParser().parseFromString(s, 'application/xml');
      if (mei.getElementsByTagName('parsererror').length) mei = null;
    } catch (e) {
      console.warn('[engine] getMEI mislukt', e);
      mei = null;
    }
    if (mei) {
      const measures = byTag(mei, 'measure');
      for (let i = 0; i < measures.length; i++) {
        const m = measures[i];
        const id = xmlIdOf(m);
        if (!id) continue;
        const index = doc.measureIds.length;
        doc.measureIds.push(id);
        doc.measureInfo.set(id, { index, n: m.getAttribute('n') || String(index + 1) });
        for (const c of m.children) {
          const cid = xmlIdOf(c);
          if (!cid) continue;
          if (c.localName === 'staff') {
            const n = firstNumber(c.getAttribute('n'));
            if (n != null) doc.staffRaw.set(cid, n);
          } else if (c.hasAttribute('staff')) {
            const n = firstNumber(c.getAttribute('staff'));
            if (n != null) doc.staffRaw.set(cid, n);
          }
        }
      }
    }
    doc.meiStaves = partsFromMei(mei);
    if (!doc.measureIds.length) this._mainIndexFromSvg(doc);
    return doc;
  }

  // Noodroute zonder bruikbare MEI: alle pagina's als tekst renderen en maat-id's verzamelen.
  _mainIndexFromSvg(doc) {
    const re = /<g\b[^>]*>/g;
    for (let p = 1; p <= doc.pageCount; p++) {
      let s = '';
      try { s = this.tk.renderToSVG(p, false); } catch (e) { continue; }
      let m;
      re.lastIndex = 0;
      while ((m = re.exec(s))) {
        const tag = m[0];
        if (!/class="[^"]*\bmeasure\b/.test(tag)) continue;
        const idm = tag.match(/\bid="([^"]+)"/);
        if (!idm || doc.measureInfo.has(idm[1])) continue;
        const index = doc.measureIds.length;
        doc.measureIds.push(idm[1]);
        doc.measureInfo.set(idm[1], { index, n: String(index + 1) });
      }
    }
  }

  // ---- herindelen en partijen ----------------------------------------------

  // Herindelen; behoudt de eerste zichtbare maat. → Promise<boolean>
  setLayout(layout) {
    const l = Object.assign({}, this._layout, layout || {});
    l.width = Math.max(200, Number(l.width) || this._layout.width);
    l.height = Math.max(200, Number(l.height) || this._layout.height);
    l.zoom = clamp(Number(l.zoom) || 1, 0.3, 4);
    this._layout = l;
    if (!this._loaded || this._destroyed || !this._doc) return Promise.resolve(false);
    const key = this._layoutSig();
    if (key === this._appliedKey) return Promise.resolve(false);
    const anchor = this._anchor;
    if (this._mode === 'main') {
      try {
        this._appliedKey = key;
        const doc = this._doc;
        this.tk.setOptions(this._options());
        this.tk.redoLayout();
        doc.pageCount = doc.usable = Math.max(1, this.tk.getPageCount() || 1);
        // zelfde document: toegepaste toonhoogtewijzigingen blijven, pagina's opnieuw nalopen
        if (this._ne) this._ne.reset({ keep: true, pageOf: (i) => this._pageInDoc(doc, i) });
        this._cache.clear();
        this._showPageNow(this.pageOfMeasure(anchor));
        this._anchor = anchor;
        this._emit('layout', { pageCount: this.pageCount, page: this._page });
      } catch (e) {
        return Promise.reject(e);
      }
      return Promise.resolve(true);
    }
    return this._runJob({ reason: 'layout', anchor, show: true }).then((ok) => {
      if (ok) this._anchor = anchor;
      return ok;
    });
  }

  // Verbergt deze partijen (part-id's; de rest wordt getoond) door de MusicXML gefilterd
  // opnieuw te laden. Behoudt de eerste zichtbare maat. → Promise<boolean> (true = gewijzigd);
  // bij een groot stuk resolvet hij zodra de voorvertoning er staat.
  setHiddenParts(partIds) {
    if (!this._loaded || this._destroyed || !this._partsReliable || !this._allParts) return Promise.resolve(false);
    const next = this._sanitizeHidden(Array.isArray(partIds) ? partIds : []);
    if (!next || sameSet(next, this._hidden)) return Promise.resolve(false);
    const prev = this._hidden;
    const anchor = this._anchor;
    if (this._mode === 'main') {
      const run = async () => {
        this._hidden = next;
        await nextFrame();
        if (this._destroyed) return false;
        try {
          this._mainLoad();
        } catch (e) {
          this._hidden = prev;
          try {
            this._mainLoad();
            this._showPageNow(this.pageOfMeasure(anchor));
          } catch (e2) { console.error('[engine] herstellen mislukt', e2); }
          throw e;
        }
        this._showPageNow(this.pageOfMeasure(anchor));
        this._anchor = anchor;
        this._emit('layout', { pageCount: this.pageCount, page: this._page });
        return true;
      };
      this._mainQueue = this._mainQueue.then(run, run);
      return this._mainQueue;
    }
    this._hidden = next;
    return this._runJob({ reason: 'hide', anchor, show: true }).then((ok) => {
      this._anchor = anchor;
      return ok !== false;
    }, async (e) => {
      if (this._destroyed) throw e;
      // terug naar de vorige partijen
      this._hidden = prev;
      try {
        await this._runJob({ reason: 'hide', anchor, show: true });
      } catch (e2) { console.error('[engine] herstellen mislukt', e2); }
      throw e;
    });
  }

  get hiddenParts() { return Array.from(this._hidden); }
  get canHideParts() { return !!(this._partsReliable && this._allParts && this._allParts.length > 1); }

  // ---- maten en pagina's ---------------------------------------------------

  // Tijdens de voorvertoning: binnen het aangeboden bereik (anders de dichtstbijzijnde
  // aangeboden pagina). Gebruik showMeasure() om naar een maat te gaan.
  pageOfMeasure(index) {
    const doc = this._doc;
    if (!doc || !doc.measureIds.length) return 1;
    const p = this._pageInDoc(doc, index);
    return doc.phase === 'preview' ? clamp(p, 1, doc.usable) : p;
  }

  // Maatnummers zoals ze in de partituur staan (`n`), per index.
  _measureNumbers() {
    const doc = this._doc;
    if (doc && doc.phase === 'full' && doc.measureIds.length) {
      return doc.measureIds.map((id, i) => {
        const info = doc.measureInfo.get(id);
        return info && info.n != null ? String(info.n) : String(i + 1);
      });
    }
    if (this._xmlNs.length) return this._xmlNs;
    if (!doc) return [];
    return doc.measureIds.map((id, i) => {
      const info = doc.measureInfo.get(id);
      return info && info.n != null ? String(info.n) : String(doc.offset + i + 1);
    });
  }

  // Extra (buiten contract): aantal maten in het hele stuk.
  get measureCount() {
    try { return this._measureNumbers().length; } catch (e) { return 0; }
  }

  // Extra (buiten contract): bereik van de maatnummers, { first, last } of null.
  measureNumberRange() {
    if (!this._loaded) return null;
    const ns = this._measureNumbers();
    let lo = Infinity;
    let hi = -Infinity;
    for (const n of ns) {
      const v = firstNumber(n);
      if (v == null) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (lo === Infinity) {
      const c = ns.length;
      return c ? { first: 1, last: c } : null;
    }
    return { first: lo, last: hi };
  }

  // Extra (buiten contract): index van de eerste maat met dit nummer; bij een onbekend
  // nummer de dichtstbijzijnde. -1 als er niets te vinden is.
  indexOfMeasureNumber(num) {
    if (!this._loaded) return -1;
    const ns = this._measureNumbers();
    if (!ns.length) return -1;
    const s = cleanText(num);
    if (!s) return -1;
    const exact = ns.indexOf(s);
    if (exact >= 0) return exact;
    const target = firstNumber(s);
    if (target == null) return -1;
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < ns.length; i++) {
      const v = firstNumber(ns[i]);
      if (v == null) continue;
      const d = Math.abs(v - target);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best >= 0 ? best : clamp(target - 1, 0, ns.length - 1);
  }

  // Toont pagina n. → Promise<boolean> (true = getoond). Tijdens de voorvertoning:
  // pagina's buiten het aangeboden bereik worden getoond zodra het volledige stuk er is.
  // n = Infinity: de laatste pagina.
  showPage(n) {
    if (!this._doc || this._destroyed) return Promise.resolve(false);
    const doc = this._doc;
    let num = Number(n);
    if (doc.phase === 'preview') {
      if (num === Infinity) return this._setIntent({ kind: 'end' });
      num = Number.isFinite(num) ? Math.round(num) : 1;
      if (num >= 1 && num <= doc.usable) return this._userShow(num);
      if (num < 1) {
        return doc.offset > 0 ? this._setIntent({ kind: 'measure', index: doc.offset - 1 }) : Promise.resolve(false);
      }
      if (doc.windowEnd && num > doc.pageCount) return Promise.resolve(false);
      if (doc.offset === 0) return this._setIntent({ kind: 'page', page: num });
      return this._setIntent({ kind: 'measure', index: this._lastMeasureOnPage(doc, doc.usable) + 1 });
    }
    if (!Number.isFinite(num)) num = num === Infinity ? doc.pageCount : 1;
    return this._userShow(num);
  }

  // Extra (buiten contract): toont de pagina met maat `index` (0-gebaseerd).
  // → Promise<boolean>; wacht zo nodig op het volledige stuk.
  showMeasure(index) {
    const doc = this._doc;
    if (!doc || this._destroyed) return Promise.resolve(false);
    const total = this._totalMeasures();
    const i = clamp(Math.round(Number(index) || 0), 0, Math.max(0, total - 1));
    if (doc.phase === 'full') {
      const p = this.pageOfMeasure(i);
      if (p === this._page && this.svg) return Promise.resolve(true);
      return this._userShow(p);
    }
    const local = i - doc.offset;
    if (local >= 0 && local < doc.measureIds.length && doc.pageTable) {
      const p = doc.pageTable[local];
      if (p >= 1 && p <= doc.usable) {
        if (p === this._page && this.svg) return Promise.resolve(true);
        return this._userShow(p);
      }
    }
    return this._setIntent({ kind: 'measure', index: i });
  }

  _userShow(n) {
    return this._showPageNow(n).then((ok) => {
      if (ok) {
        const g = this.getGeometry();
        if (g && g.measures.length) this._anchor = g.measures[0].index;
      }
      return ok;
    });
  }

  // Rendert pagina n van het huidige document (uit de cache, of via de worker).
  _showPageNow(n) {
    const doc = this._doc;
    if (!doc || this._destroyed) return Promise.resolve(false);
    const page = clamp(Math.round(Number(n) || 1), 1, doc.pageCount);
    const seq = ++this._renderSeq;
    const hit = this._cache.get(page);
    if (hit != null) {
      this._display(page, hit);
      this._prefetch();
      return Promise.resolve(true);
    }
    if (this._mode === 'main') {
      let str = '';
      try {
        str = this._mainRender(page);
      } catch (e) {
        console.error('[engine] renderToSVG mislukt', e);
        str = '';
      }
      if (str) this._cachePut(page, str);
      this._display(page, str);
      return Promise.resolve(true);
    }
    return callWorker(this._ws, 'render', { key: doc.key, page }).then((m) => {
      if (this._destroyed || this._doc !== doc) return false;
      this._ovCheck(m);
      // een verouderd antwoord kan intussen via 'pages' in de cache staan
      let svg = m && m.data ? m.data.svg : null;
      if (svg != null && Array.isArray(m.data.noteMarks)) doc.noteMarks = m.data.noteMarks;
      if (svg == null) svg = this._cache.get(page);
      if (svg == null) return false;
      this._cachePut(page, svg);
      if (seq !== this._renderSeq) return false;
      this._display(page, svg);
      this._prefetch();
      return true;
    }, (err) => {
      if (this._destroyed) return false;
      if (err && (err.workerDied || err.fatal)) {
        const anchor = this._anchor;
        return this._fallbackToMain(err)
          .then(() => this._mainRun({ anchor, show: true }))
          .then(() => true, (e) => { console.error('[engine] terugval mislukt', e); return false; });
      }
      console.error('[engine] pagina renderen mislukt', err);
      return false;
    });
  }

  _cachePut(page, svg) {
    this._cache.set(page, svg);
    if (this._cache.size <= CACHE_PAGES) return;
    // verst van de huidige pagina eerst weg (voorvertoningspagina's blijven klein in aantal)
    const keys = Array.from(this._cache.keys()).sort((a, b) => Math.abs(b - this._page) - Math.abs(a - this._page));
    for (const k of keys) {
      if (this._cache.size <= CACHE_PAGES) break;
      if (k !== page && k !== this._page) this._cache.delete(k);
    }
  }

  // Buurpagina's alvast renderen (alleen in het volledige stuk, via de worker).
  _prefetch() {
    const doc = this._doc;
    if (this._mode !== 'worker' || !doc || doc.phase !== 'full' || this._next || this._pendingFirst || this._destroyed) return;
    for (const p of [this._page + 1, this._page - 1]) {
      if (p < 1 || p > doc.pageCount || this._cache.has(p)) continue;
      const k = doc.key + ':' + p;
      if (this._inflight.has(k)) continue;
      this._inflight.add(k);
      callWorker(this._ws, 'render', { key: doc.key, page: p }).then((m) => {
        this._inflight.delete(k);
        if (this._doc === doc) this._ovCheck(m);
        const svg = m && m.data ? m.data.svg : null;
        if (svg != null && this._doc === doc && !this._destroyed) {
          this._cachePut(p, svg);
          if (Array.isArray(m.data.noteMarks)) doc.noteMarks = m.data.noteMarks;
        }
      }, () => { this._inflight.delete(k); });
    }
  }

  // ---- wachten op het volledige stuk -----------------------------------------

  _setIntent(intent) {
    if (!this._doc || this._fullError || this._destroyed) return Promise.resolve(false);
    this._dropIntent();
    return new Promise((resolve) => {
      this._intent = Object.assign({ resolve }, intent);
      this._emit('progress', { phase: 'full', done: false, waiting: true });
      if (this._doc.phase === 'full') this._applyIntent();
      else if (this._next) this._scheduleSwap();
    });
  }

  _dropIntent() {
    const it = this._intent;
    this._intent = null;
    if (it) {
      try { it.resolve(false); } catch (e) { /* negeren */ }
    }
  }

  _intentPage(doc, it) {
    if (it.kind === 'end') return doc.pageCount;
    if (it.kind === 'page') return clamp(Math.round(it.page) || 1, 1, doc.pageCount);
    return this._pageInDoc(doc, it.index);
  }

  _applyIntent() {
    const it = this._intent;
    if (!it || !this._doc) return;
    this._intent = null;
    this._userShow(this._intentPage(this._doc, it)).then((ok) => {
      try { it.resolve(ok); } catch (e) { /* negeren */ }
      this._emit('progress', { phase: 'full', done: true });
    });
  }

  // Hoe lang nog wachten tot het rustig is (geen pen/vinger)? 0 = nu.
  _idleWait() {
    const now = Date.now();
    if (this._pointers.size) {
      if (now - this._lastPointer < 10000) return 300;
      this._pointers.clear(); // gemiste pointerup
    }
    const need = this._intent ? IDLE_WAITING_MS : IDLE_MS;
    const idle = now - this._lastPointer;
    return idle >= need ? 0 : need - idle;
  }

  _scheduleSwap() {
    clearTimeout(this._swapTimer);
    this._swapTimer = null;
    if (!this._next || this._destroyed) return;
    const wait = this._idleWait();
    if (wait > 0) {
      this._swapTimer = setTimeout(() => this._scheduleSwap(), wait);
      return;
    }
    this._doSwap().catch((e) => {
      if (this._destroyed || (e && e.cancelled)) return;
      if (e && (e.workerDied || e.fatal)) {
        // worker kapot tijdens het inwisselen: op de hoofdthread verder
        const anchor = this._anchor;
        this._fallbackToMain(e).then(() => this._mainRun({ anchor, show: true }))
          .catch((e2) => console.error('[engine] terugval mislukt', e2));
        return;
      }
      console.error('[engine] inwisselen mislukt', e);
    });
  }

  // Vervangt de voorvertoning door het volledige stuk en rendert de huidige plek opnieuw.
  async _doSwap() {
    if (this._swapping) return;
    const next = this._next;
    if (!next || next.gen !== this._gen || this._destroyed) { this._next = null; return; }
    this._swapping = true;
    let retry = false;
    try {
      if (!next.doc) {
        const d = this._makeDoc(next.data, 'full');
        if (!this._applyStaves(d)) {
          this._next = null;
          this._restartWithoutHidden({ reason: 'hide', anchor: this._anchor, show: true })
            .catch((e) => console.error('[engine]', e));
          return;
        }
        next.doc = d;
      }
      const doc = next.doc;
      // welke pagina: de wachtende actie, anders die met de eerste zichtbare maat
      const it = this._intent;
      let first = this._anchor;
      let g = null;
      try { g = this.svg ? this.getGeometry() : null; } catch (e) { g = null; }
      if (g && g.measures && g.measures.length) first = g.measures[0].index;
      const target = it ? this._intentPage(doc, it) : this._pageInDoc(doc, first);
      let svg = doc.svgs ? doc.svgs[target] : null;
      if (svg == null) {
        const m = await callWorker(this._ws, 'render', { key: doc.key, page: target });
        if (this._destroyed || this._next !== next) return;
        svg = m && m.data ? m.data.svg : null;
        if (svg == null) return; // worker is al met iets nieuwers bezig
        if (Array.isArray(m.data.noteMarks)) doc.noteMarks = m.data.noteMarks;
        doc.svgs = doc.svgs || {};
        doc.svgs[target] = svg;
      }
      if (this._idleWait() > 0) { retry = true; return; }
      if (this._intent !== it) { retry = true; return; } // nieuwe actie: doel opnieuw bepalen
      this._next = null;
      const keepAnchor = this._anchor;
      this._installDoc(doc);
      this._cachePut(target, svg);
      this._display(target, svg);
      if (it) {
        this._intent = null;
        const gg = this.getGeometry();
        if (gg && gg.measures.length) this._anchor = gg.measures[0].index;
        try { it.resolve(true); } catch (e) { /* negeren */ }
      } else {
        this._anchor = keepAnchor;
      }
      this._emit('layout', { pageCount: this.pageCount, page: this._page });
      this._emit('progress', { phase: 'full', done: true });
      this._prefetch();
    } finally {
      this._swapping = false;
      if (retry) this._swapTimer = setTimeout(() => this._scheduleSwap(), 50);
    }
  }

  // ---- weergeven -----------------------------------------------------------

  _display(page, str) {
    if (this._destroyed) return;
    this.pageEl.innerHTML = str || '';
    this.svg = this.pageEl.querySelector('svg');
    this._page = page;
    this._geom = null;
    if (this.svg) {
      const w = this._svgSize('width', 2);
      const h = this._svgSize('height', 3);
      if (w && h) {
        this.svg.style.width = w + 'px';
        this.svg.style.height = h + 'px';
        this.stage.style.width = w + 'px';
        this.stage.style.height = h + 'px';
      }
      this._tagStaves();
    }
    this._emit('pagerendered', this.getGeometry());
  }

  _svgSize(attr, vbIndex) {
    const raw = this.svg.getAttribute(attr);
    let v = raw ? parseFloat(raw) : NaN;
    if (raw && /%$/.test(raw)) v = NaN;
    if (!(v > 0)) {
      const vb = (this.svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
      if (vb.length === 4 && vb[vbIndex] > 0) {
        const scale = this._options().scale;
        v = vb[vbIndex] * (scale / 100);
      }
    }
    return v > 0 ? Math.round(v) : 0;
  }

  _staffOfId(id) {
    const d = this._doc;
    return d && d.staffOf && id ? d.staffOf.get(id) : undefined;
  }

  // Zet data-kb-staff op balken en op control events (dynamiek, bogen, ...) zodat
  // highlight.js de andere partijen kan dimmen.
  _tagStaves() {
    const svg = this.svg;
    for (const gm of svg.querySelectorAll('g.measure')) {
      let k = 0;
      for (const c of gm.children) {
        if (!c.id) {
          if (c.classList && c.classList.contains('staff')) k++;
          continue;
        }
        if (c.classList && c.classList.contains('staff')) {
          k++;
          const n = this._staffOfId(c.id);
          c.setAttribute('data-kb-staff', String(n != null ? n : this._orig(k)));
        } else {
          const n = this._staffOfId(c.id);
          if (n != null) c.setAttribute('data-kb-staff', String(n));
        }
      }
    }
  }

  // Extra (buiten contract, voor highlight.js): balknummer van een SVG-element.
  staffOfElement(el) {
    if (!el) return null;
    const a = el.getAttribute && el.getAttribute('data-kb-staff');
    if (a) return parseInt(a, 10);
    const n = el.id ? this._staffOfId(el.id) : undefined;
    return n != null ? n : null;
  }

  // ALLE partijen (ook verborgen): [{ id, label, staves: [originele balknummers],
  // hidden, staff }] (staff = eerste balk, voor oudere aanroepers). Zonder bruikbare
  // MusicXML-partijlijst: één "partij" per balk uit de MEI, met id null.
  getParts() {
    if (this._partsReliable && this._allParts) {
      return this._allParts.map((p) => ({
        id: p.id,
        label: p.name,
        staves: p.staves.slice(),
        hidden: this._hidden.has(p.id),
        staff: p.staves[0],
      }));
    }
    return this._meiStaves.map((s) => ({ id: null, label: s.label, staves: [s.staff], hidden: false, staff: s.staff }));
  }

  // Alle balken (originele nummers): [{ staff, label, partId, hidden }].
  getStaves() {
    if (this._partsReliable && this._allParts) {
      const out = [];
      for (const p of this._allParts) {
        p.staves.forEach((n, k) => {
          out.push({
            staff: n,
            label: p.count > 1 ? p.name + ' ' + (k + 1) : p.name,
            partId: p.id,
            hidden: this._hidden.has(p.id),
          });
        });
      }
      return out;
    }
    return this._meiStaves.map((s) => ({ staff: s.staff, label: s.label, partId: null, hidden: false }));
  }

  getGeometry() {
    if (this._geom) return this._geom;
    const geom = { page: this._page, staffHeight: 0, measures: [], hiddenStaves: this._hiddenStaves.slice() };
    const svg = this.svg;
    const doc = this._doc;
    if (!svg || !doc) {
      this._geom = geom;
      return geom;
    }
    const sr = this.stage.getBoundingClientRect();
    const heights = [];
    for (const gm of svg.querySelectorAll('g.measure')) {
      const info = doc.measureInfo.get(gm.id);
      if (!info) continue;
      const staves = [];
      let x0 = Infinity;
      let x1 = -Infinity;
      let k = 0;
      for (const gs of gm.children) {
        if (!gs.classList || !gs.classList.contains('staff')) continue;
        k++;
        const lines = staffLineRects(gs);
        if (!lines.length) continue;
        let top = Infinity;
        let bottom = -Infinity;
        for (const r of lines) {
          const y = (r.top + r.bottom) / 2;
          if (y < top) top = y;
          if (y > bottom) bottom = y;
          if (r.left < x0) x0 = r.left;
          if (r.right > x1) x1 = r.right;
        }
        const nAttr = gs.getAttribute('data-kb-staff');
        const n = nAttr ? parseInt(nAttr, 10) : (this._staffOfId(gs.id) || this._orig(k));
        staves.push({ n, top: top - sr.top, bottom: bottom - sr.top });
        if (lines.length > 1 && bottom > top) heights.push(bottom - top);
      }
      if (!staves.length || !(x1 > x0)) continue;
      staves.sort((a, b) => a.top - b.top);
      const y = staves[0].top;
      const yb = Math.max.apply(null, staves.map((s) => s.bottom));
      const nStart = noteAreaStart(gm, x0, x1);
      geom.measures.push({
        index: info.index,
        n: info.n,
        x: x0 - sr.left,
        y,
        w: x1 - x0,
        // Notengebied: de maat zonder sleutel/voortekens/maatsoort vooraan (zie anchors.js).
        nx: nStart - sr.left,
        nw: x1 - nStart,
        h: Math.max(0, yb - y),
        staves,
      });
    }
    geom.measures.sort((a, b) => a.index - b.index);
    if (heights.length) {
      heights.sort((a, b) => a - b);
      geom.staffHeight = heights[Math.floor(heights.length / 2)];
    } else {
      geom.staffHeight = (STAFF_UNITS * this._options().scale) / 100;
    }
    this._geom = geom;
    return geom;
  }

  // Geometrie opnieuw meten (bijv. als de stage verschoven is zonder nieuwe render).
  invalidateGeometry() {
    this._geom = null;
  }

  // ---- toonhoogtewijzigingen -----------------------------------------------

  // Balknummering die _applyStaves straks zal kiezen (voor de worker, vóór het laden).
  _predictStaffMap() {
    const all = this._allParts;
    if (!all) return null;
    const vis = [].concat(...all.filter((p) => !this._hidden.has(p.id)).map((p) => p.staves));
    return vis.length ? [0].concat(vis) : null;
  }

  // Sleutel van het getoonde document (verandert bij elke (her)lading; element-id's horen erbij).
  get docKey() { return this._doc ? this._doc.key : null; }

  // Toegepaste wijzigingen in het getoonde document: [{ id, measure, staff, layer, index, overlay }].
  getNoteMarks() {
    const d = this._doc;
    return d && Array.isArray(d.noteMarks) ? d.noteMarks.slice() : [];
  }

  // Nieuwe lijst toonhoogtewijzigingen (zonder herladen). De huidige pagina wordt opnieuw
  // gerenderd als hij geraakt wordt ('pagerendered' vuurt dan); andere geraakte pagina's
  // verdwijnen uit de cache. → Promise<boolean> (true = huidige pagina opnieuw getoond).
  // ---- liedtekst wijzigen (lyric-edit.js) -------------------------------------

  // Originele balk → { partId, staffInPart } in de MusicXML, of null.
  _lyricPart(staff) {
    if (!this._partwise || !this._allParts) return null;
    for (const p of this._allParts) {
      const k = p.staves.indexOf(staff);
      if (k >= 0 && p.id != null) return { partId: p.id, staffInPart: k + 1 };
    }
    return null;
  }

  // De MusicXML met de gewenste tekstwijzigingen erin (of ongewijzigd).
  _withLyrics(xml) {
    if (!this._lyricEdits.length) return xml;
    try {
      const edits = [];
      for (const e of this._lyricEdits) {
        const p = this._lyricPart(e.staff);
        if (p) edits.push(Object.assign({}, e, p));
      }
      return applyLyricEdits(xml, edits).xml;
    } catch (err) {
      console.error('[engine] tekstwijzigingen toepassen mislukt', err);
      return xml;
    }
  }

  get canEditLyrics() { return !!(this._partwise && this._allParts && this._origXml); }

  /**
   * Gegevens van de lettergreep waar `el` (een element in de pagina) bij hoort:
   * { measure, staff, ord, text, orig, el } of null als ze niet betrouwbaar terug te vinden
   * is in het bestand. text = wat er nu staat, orig = wat het bestand oorspronkelijk zegt.
   */
  lyricInfo(el) {
    const doc = this._doc;
    if (!doc || !el || !el.closest || !this.canEditLyrics) return null;
    const gv = el.closest('g.verse');
    const gs = gv && gv.closest('g.staff');
    const gm = gs && gs.closest('g.measure');
    const info = gm && doc.measureInfo.get(gm.id);
    if (!info) return null;
    let staff = this.staffOfElement(gs);
    if (staff == null) {
      let k = 0;
      for (const c of gm.children) {
        if (!c.classList || !c.classList.contains('staff')) continue;
        k++;
        if (c === gs) break;
      }
      staff = this._orig(k);
    }
    const part = this._lyricPart(staff);
    if (!part) return null;
    const ord = Array.prototype.indexOf.call(gs.querySelectorAll('g.verse'), gv);
    const cur = lyricsIn(this._srcXml, part.partId, info.index, part.staffInPart)[ord];
    const was = lyricsIn(this._origXml, part.partId, info.index, part.staffInPart)[ord];
    if (!cur || !was) return null;
    // Alleen als de pagina en het bestand het over dezelfde lettergreep hebben.
    if (normText(cur.text) !== normText(gv.textContent)) return null;
    return { measure: info.index, staff, ord, text: cur.text, orig: was.text, el: gv };
  }

  /** Het vers-element van een lettergreep op de huidige pagina, of null. */
  lyricEl(pos) {
    const doc = this._doc;
    const svg = this.svg;
    if (!doc || !svg || !pos) return null;
    for (const gm of svg.querySelectorAll('g.measure')) {
      const info = doc.measureInfo.get(gm.id);
      if (!info || info.index !== pos.measure) continue;
      let k = 0;
      for (const gs of gm.children) {
        if (!gs.classList || !gs.classList.contains('staff')) continue;
        k++;
        let staff = this.staffOfElement(gs);
        if (staff == null) staff = this._orig(k);
        if (staff !== pos.staff) continue;
        return gs.querySelectorAll('g.verse')[pos.ord] || null;
      }
    }
    return null;
  }

  /**
   * Welke wijzigingen uit `list` (standaard: de lijst van de engine) passen op het bestand:
   * [{ measure, staff, ord }].
   */
  appliedLyricEdits(list) {
    const edits = list ? cleanLyricEdits(list) : this._lyricEdits;
    if (!edits.length || !this.canEditLyrics) return [];
    const out = [];
    for (const e of edits) {
      const p = this._lyricPart(e.staff);
      if (!p) continue;
      const l = lyricsIn(this._origXml, p.partId, e.measure, p.staffInPart)[e.ord];
      if (l && normText(l.text) === normText(e.orig)) out.push({ measure: e.measure, staff: e.staff, ord: e.ord });
    }
    return out;
  }

  /**
   * Nieuwe lijst tekstwijzigingen: het stuk wordt opnieuw gezet (de pagina blijft staan tot
   * de nieuwe klaar is). → Promise<boolean> (false = er veranderde niets).
   */
  setLyricEdits(list) {
    this._lyricEdits = cleanLyricEdits(list);
    if (!this._loaded || this._destroyed || !this.canEditLyrics) return Promise.resolve(false);
    const next = this._withLyrics(this._origXml);
    if (next === this._srcXml) return Promise.resolve(false);
    const anchor = this._anchor;
    this._srcXml = next;
    this._cleanXml = null;
    if (this._mode === 'main') {
      const run = async () => {
        await nextFrame();
        if (this._destroyed) return false;
        this._mainLoad();
        this._showPageNow(this.pageOfMeasure(anchor));
        this._anchor = anchor;
        this._emit('layout', { pageCount: this.pageCount, page: this._page });
        return true;
      };
      this._mainQueue = this._mainQueue.then(run, run);
      return this._mainQueue;
    }
    const oldKey = this._srcKey;
    this._srcKey = ++srcCounter;
    const key = this._srcKey;
    // lopend werk voor de vorige versie afbreken, dan de nieuwe bron en opnieuw zetten
    callWorker(this._ws, 'cancel', { srcKey: oldKey }).catch(() => {});
    return callWorker(this._ws, 'source', { xml: next, srcKey: key }).then(() => {
      if (this._destroyed || key !== this._srcKey) return false;
      return this._runJob({ reason: 'lyrics', anchor, show: true, follow: true });
    }).then((ok) => ok !== false);
  }

  setNoteEdits(list) {
    this._noteEdits = cleanNoteEdits(list);
    const doc = this._doc;
    if (!doc || this._destroyed) return Promise.resolve(false);
    if (this._mode === 'main') {
      const ne = this._ne;
      if (!ne || !ne.ready) return Promise.resolve(false);
      let changed;
      try {
        changed = ne.setDesired(this._noteEdits);
      } catch (e) {
        return Promise.reject(e);
      }
      for (const p of changed) this._cache.delete(p);
      if (!changed.has(this._page)) {
        doc.noteMarks = ne.marks();
        return Promise.resolve(false);
      }
      const page = this._page;
      let str = '';
      try {
        str = this._mainRender(page);
      } catch (e) {
        console.error('[engine] renderToSVG mislukt', e);
        return Promise.resolve(false);
      }
      this._renderSeq++;
      if (str) this._cachePut(page, str);
      this._display(page, str);
      return Promise.resolve(true);
    }
    const seq = this._renderSeq;
    const page = this._page;
    return callWorker(this._ws, 'notes', { key: doc.key, page, edits: this._noteEdits }).then(
      (m) => this._onNotesReply(m && m.data, seq),
      (err) => {
        if (this._destroyed) return false;
        if (err && (err.workerDied || err.fatal)) {
          const anchor = this._anchor;
          return this._fallbackToMain(err)
            .then(() => this._mainRun({ anchor, show: true }))
            .then(() => true, (e) => { console.error('[engine] terugval mislukt', e); return false; });
        }
        console.error('[engine] toonhoogtewijziging mislukt', err);
        return false;
      },
    );
  }

  _onNotesReply(d, seq) {
    if (!d || this._destroyed) return false;
    const pages = Array.isArray(d.changed) ? d.changed : [];
    const doc = this._doc;
    if (doc && doc.key === d.key) {
      if (Array.isArray(d.noteMarks)) doc.noteMarks = d.noteMarks;
      for (const p of pages) this._cache.delete(p);
      if (d.svg != null && d.page) {
        this._cachePut(d.page, d.svg);
        if (seq === this._renderSeq && this._page === d.page) {
          this._renderSeq++;
          this._display(d.page, d.svg);
          return true;
        }
        return false;
      }
      // huidige pagina geraakt maar niet meegerenderd (ander document gevraagd): opnieuw halen
      if (pages.indexOf(this._page) >= 0 && seq === this._renderSeq) {
        return this._showPageNow(this._page);
      }
      return false;
    }
    // Het antwoord hoort bij het volledige stuk dat nog ingewisseld moet worden.
    const nx = this._next;
    if (nx && nx.data && nx.data.key === d.key) {
      const drop = (svgs) => { if (svgs) for (const p of pages) delete svgs[p]; };
      drop(nx.data.svgs);
      if (nx.doc) drop(nx.doc.svgs);
      if (Array.isArray(d.noteMarks)) {
        nx.data.noteMarks = d.noteMarks;
        if (nx.doc) nx.doc.noteMarks = d.noteMarks;
      }
    }
    return false;
  }

  // Gegevens van een noot (element-id in de getoonde SVG):
  // → Promise<{ id, measure, staff, layer, index, pname, oct, alter, accid, accidGes, accidId,
  //             keySig, edited, orig: { pname, oct, alter } } | null>
  noteInfo(elementId) {
    const doc = this._doc;
    if (!doc || this._destroyed || !elementId) return Promise.resolve(null);
    if (this._mode === 'main') {
      try {
        return Promise.resolve(this._ne && this._ne.ready ? this._ne.info(String(elementId)) : null);
      } catch (e) {
        return Promise.reject(e);
      }
    }
    return callWorker(this._ws, 'noteInfo', { key: doc.key, noteId: String(elementId) }).then((m) => {
      const d = m && m.data;
      if (!d || this._doc !== doc || d.key !== doc.key) return null;
      return d.info || null;
    }, (err) => {
      if (!(err && (err.workerDied || err.fatal))) console.error('[engine] noteInfo mislukt', err);
      return null;
    });
  }

  // Afspeelgegevens (voor player.js), alleen van het volledig geladen stuk:
  // → Promise<{ midi (base64), measures: [{ index, t (ms) }], staves: [{ staff, label, partId }] } | null>
  // De sporen in het MIDI-bestand volgen de zichtbare balken, in volgorde (spoor 1 = eerste balk).
  // opts.all: ook de verborgen partijen laten klinken; `staves` bevat dan alle balken (met `hidden`).
  getAudioData(opts) {
    const doc = this._doc;
    if (!doc || this._destroyed || this._mode === 'main' || this.complete === false) return Promise.resolve(null);
    const all = !!(opts && opts.all) && this._hidden.size > 0 && this._partsReliable && !!this._allParts;
    return callWorker(this._ws, 'audio', { key: doc.key, all }).then((m) => {
      const d = m && m.data;
      if (!d || !d.midi || this._doc !== doc || d.key !== doc.key) return null;
      if (d.all) {
        // maten in volgorde; klopt het aantal niet met wat in beeld staat, dan alleen de zichtbare
        if (!Array.isArray(d.order) || d.count !== this.measureCount) {
          console.warn('[engine] verborgen partijen laten meespelen: ' + (d.count || 0) + ' maten in het geluid, ' + this.measureCount + ' in beeld; alleen de zichtbare klinken');
          return all ? this.getAudioData() : null;
        }
        const dyn = (d.dynamics || []).map((x) => Object.assign({}, x, { index: x.m, index2: x.m2 }));
        return { midi: d.midi, measures: d.order.map(([index, t]) => ({ index, t })), tempos: [], staves: this.getStaves(), dynamics: dyn, lyrics: d.lyrics || [] };
      }
      const measures = [];
      for (const [id, t] of d.measures || []) {
        const info = doc.measureInfo.get(id);
        if (info) measures.push({ index: info.index, t });
      }
      // tempo's die voor het weglaten van lege balken uit het notenbeeld zijn gehaald (zie de worker)
      const tempos = [];
      for (const t of d.tempos || []) {
        const info = doc.measureInfo.get(t.measure);
        if (info) tempos.push({ index: info.index, tstamp: t.tstamp, bpm: t.bpm });
      }
      // dynamiek (tekens en vorken): maat-id → maatindex
      const dynamics = [];
      for (const x of d.dynamics || []) {
        const a = doc.measureInfo.get(x.m);
        const b = x.m2 != null ? doc.measureInfo.get(x.m2) : null;
        if (a && (x.m2 == null || b)) dynamics.push(Object.assign({}, x, { index: a.index, index2: b ? b.index : null }));
      }
      return { midi: d.midi, measures, tempos, staves: this.getStaves().filter((s) => !s.hidden), dynamics, lyrics: d.lyrics || [] };
    }, (err) => {
      if (!(err && (err.workerDied || err.fatal))) console.error('[engine] afspeelgegevens mislukt', err);
      return null;
    });
  }

  // Positie { measure, staff, layer, index } → element-id in het getoonde document, of null.
  findNote(pos) {
    const doc = this._doc;
    if (!doc || this._destroyed || !pos) return Promise.resolve(null);
    const p = { measure: pos.measure, staff: pos.staff, layer: pos.layer, index: pos.index };
    if (this._mode === 'main') {
      try {
        return Promise.resolve(this._ne && this._ne.ready ? this._ne.findId(p) : null);
      } catch (e) {
        return Promise.reject(e);
      }
    }
    return callWorker(this._ws, 'noteId', { key: doc.key, pos: p }).then((m) => {
      const d = m && m.data;
      if (!d || this._doc !== doc || d.key !== doc.key) return null;
      return d.noteId || null;
    }, () => null);
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    ++this._gen;
    this._dropIntent();
    clearTimeout(this._swapTimer);
    this._next = null;
    window.removeEventListener('pointerdown', this._onPtrDown, true);
    window.removeEventListener('pointermove', this._onPtrMove, true);
    window.removeEventListener('pointerup', this._onPtrUp, true);
    window.removeEventListener('pointercancel', this._onPtrUp, true);
    window.removeEventListener('koorblad:inkstart', this._onInkStart);
    this._listeners.clear();
    this._cache.clear();
    if (this.pageEl && this.pageEl.parentNode) this.pageEl.parentNode.removeChild(this.pageEl);
    this.svg = null;
    // lopend werk in de worker voor dit stuk afbreken en de bron vrijgeven
    const ws = this._ws; // blijft staan: late antwoorden gedragen zich als bij de gedeelde worker van vroeger
    if (workerAlive(ws)) {
      const loaded = this._mode === 'worker' && !!this._srcKey;
      const busy = loaded && (this._pendingFirst || (this._doc && this._doc.phase === 'preview') || !this._doc);
      if (loaded && !busy) callWorker(ws, 'cancel', { srcKey: this._srcKey, release: true }).catch(() => {});
      releaseWorker(ws, !!busy);
    }
  }
}

// Notenbalklijnen: in Verovio-SVG de directe <path>-kinderen van g.staff.
/**
 * Waar het notengebied van een maat begint (client-x): rechts van de sleutel, voortekens en
 * maatsoort die vóór de eerste noot staan; zonder zulke tekens het begin van de maat (x0).
 * Aantekeningen worden hieraan verankerd, zodat ze bij dezelfde noot blijven als de maat
 * bij een andere indeling aan het begin van een regel komt te staan (of juist niet meer).
 */
function noteAreaStart(gm, x0, x1) {
  const pre = gm.querySelectorAll('g.clef, g.keySig, g.meterSig');
  if (!pre.length) return x0;
  let first = Infinity; // linkerkant van de eerste noot of rust
  for (const el of gm.querySelectorAll('g.note, g.rest')) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.left < first) first = r.left;
  }
  const mid = (x0 + x1) / 2;
  let start = x0;
  for (const el of pre) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0) continue;
    // Alleen wat vooraan staat: niet een sleutelwissel midden in of aan het eind van de maat.
    if (r.right > first + 1 || r.left > mid) continue;
    if (r.right > start) start = r.right;
  }
  // Houd altijd een redelijk notengebied over.
  return Math.min(start, x0 + (x1 - x0) * 0.8);
}

function staffLineRects(gs) {
  let paths = [];
  for (const c of gs.children) {
    if (c.localName === 'path') paths.push(c);
  }
  if (!paths.length) {
    // vangnet voor andere SVG-structuren: paden in een niet-laag-groep
    for (const c of gs.children) {
      if (c.localName !== 'g') continue;
      const cls = c.getAttribute('class') || '';
      if (/\b(layer|ledger|clef|keySig|meterSig|label)/i.test(cls)) continue;
      for (const p of c.children) if (p.localName === 'path') paths.push(p);
    }
  }
  const rects = [];
  for (const p of paths) {
    const r = p.getBoundingClientRect();
    if (r.width <= 0) continue;
    if (r.height > 3) continue; // geen horizontale lijn
    rects.push(r);
  }
  return rects;
}

export async function createEngine(stage) {
  if (!stage) throw new Error('createEngine: geen stage-element');
  let mode = 'worker';
  let ws = null;
  try {
    ws = acquireWorker();
    await ws.ready;
  } catch (e) {
    mode = 'main';
    ws = null;
  }
  let tk = null;
  if (mode === 'main') tk = await getToolkit();
  const engine = new Engine(stage, mode, tk);
  engine._ws = ws;
  return engine;
}
