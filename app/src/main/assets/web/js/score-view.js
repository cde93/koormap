// score-view.js — partituurscherm [A]
//
// export function mountScoreView(root, { scoreId, onBack }) → { unmount() }
//
// Twee soorten stukken:
//   - MusicXML (standaard): Verovio-engine (engine.js), met partijen, markeren, enz.
//   - PDF (meta.kind === 'pdf'): pdf-engine.js (dynamisch geladen), zelfde interface;
//     één "maat" per pagina, geen partijen en geen maatmarkering.

import { storage } from './storage.js';
import { createEngine } from './engine.js';
import { createHighlight, MARK_COLORS, guessPart, myPartStyle } from './highlight.js';
import { createInk, mountInkToolbar } from './ink.js';
import { createSymbols, mountSymbolPalette } from './symbols.js';
import { createNoteEdit } from './note-edit.js';
import { createLyricEdit } from './lyric-edit.js';
import { icon } from './icons.js';
import { ensureIds, stampChanges } from './sync.js';
import { workMap, programme, partName } from './works.js';

// 40%–150% in stapjes van 5%, daarboven grover (160–200 per 10, dan per 25 tot 300).
const ZOOM_STEPS = [
  ...Array.from({ length: 23 }, (_, i) => (40 + i * 5) / 100),
  1.6, 1.7, 1.8, 1.9, 2, 2.25, 2.5, 2.75, 3,
];
const THEMES = ['licht', 'sepia', 'donker'];
const THEME_LABEL = { licht: 'Licht', sepia: 'Sepia', donker: 'Donker' };
const THEME_ICON = { licht: 'sun', sepia: 'paper', donker: 'moon' };
const SAVE_DELAY = 1500;
const RESIZE_DELAY = 250;
const ZOOM_DELAY = 200;
// Instelling: zoveel maten van het eind van een bladzijde staan ook bovenaan de volgende.
function overlapOf(s) {
  const n = Math.round(Number(s && s.pageOverlap));
  return Number.isFinite(n) ? Math.max(0, Math.min(4, n)) : 1;
}
// Wisselen van stuk: stond de afspeelbalk open, dan gaat die in het volgende stuk weer open.
let carryPlayer = false;

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return el;
}

function btn(label, title, onClick, cls) {
  return h('button', {
    type: 'button',
    class: 'sv-btn' + (cls ? ' ' + cls : ''),
    title,
    'aria-label': title,
    onclick: onClick,
  }, label);
}

// Knop met alleen een icoon (Nederlandse title + aria-label).
function ibtn(name, title, onClick, cls) {
  const b = btn(null, title, onClick, 'sv-icon' + (cls ? ' ' + cls : ''));
  b.innerHTML = icon(name);
  return b;
}

function setTitle(el, title) {
  el.title = title;
  el.setAttribute('aria-label', title);
}

function nearestZoomIndex(z) {
  let best = 0;
  for (let i = 1; i < ZOOM_STEPS.length; i++) {
    if (Math.abs(ZOOM_STEPS[i] - z) < Math.abs(ZOOM_STEPS[best] - z)) best = i;
  }
  return best;
}

function isTypingTarget(t) {
  if (!t) return false;
  const tag = (t.tagName || '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable;
}

// ---- zangstem of instrument? ----------------------------------------------

function normName(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const INSTRUMENT_PARTS = [
  'viol', 'vlno', 'cello', 'contrab', 'kontrab', 'double bass', 'string bass', 'bassoon', 'fagot',
  'continuo', 'organ', 'orgel', 'orgue', 'piano', 'klavier', 'keyboard', 'cembalo', 'harpsi',
  'clavecin', 'trumpet', 'trompet', 'tromba', 'trombe', 'trombon', 'posaun', 'horn', 'hoorn',
  'corno', 'cornet', 'oboe', 'oboi', 'hobo', 'flute', 'fluit', 'flaut', 'flote', 'clarinet',
  'klarinet', 'clarinett', 'sax', 'tuba', 'timpan', 'pauk', 'harp', 'guitar', 'gitaar', 'gitarre',
  'strings', 'strijk', 'percussi', 'drum', 'celesta', 'glock', 'xylo', 'marimba', 'vibraph',
  'recorder', 'blokfluit', 'basgitaar', 'synth', 'accordion', 'accordeon', 'banjo', 'mandolin',
  'ukulele', 'lute', 'luit', 'theorb', 'gamba', 'violone', 'instrument',
];
const INSTRUMENT_TOKENS = new Set([
  'vl', 'vln', 'vla', 'vc', 'vcl', 'cb', 'bc', 'ob', 'fl', 'fg', 'fag', 'tr', 'trp', 'tpt', 'tbn',
  'trb', 'hn', 'cor', 'cl', 'clar', 'timp', 'pno', 'pf', 'org', 'kb', 'gtr', 'perc', 'str', 'cemb', 'hpd',
]);
const VOCAL_PREFIXES = [
  'sopr', 'contralt', 'tenor', 'bariton', 'mezzo', 'voice', 'voc', 'zang', 'koor', 'choir',
  'chor', 'coro', 'solo', 'cantus', 'canto', 'discant', 'alto', 'alti', 'altus', 'basso', 'bassi',
];
const VOCAL_TOKENS = new Set([
  'alt', 'alts', 'ten', 'bas', 'bass', 'bar', 'stem', 's', 'a', 't', 'b', 'sa', 'tb', 'satb', 'ssa',
  'ttb', 'ssaa', 'ttbb', 'sat', 'atb', 'mz', 'ms',
]);

// → 'vocal' | 'instrument' | 'unknown'
export function classifyPart(name) {
  const n = normName(name);
  if (!n) return 'unknown';
  const toks = n.split(' ');
  if (/\bb c\b/.test(n)) return 'instrument'; // B.c.
  if (INSTRUMENT_PARTS.some((w) => n.includes(w))) return 'instrument';
  if (toks.some((t) => INSTRUMENT_TOKENS.has(t))) return 'instrument';
  const vocal = toks.some((t) =>
    VOCAL_TOKENS.has(t) ||
    /^[satb]\d+$/.test(t) ||
    /^(sopr|alt|ten|bas|bar)\d+$/.test(t) ||
    VOCAL_PREFIXES.some((p) => t.startsWith(p)));
  return vocal ? 'vocal' : 'unknown';
}

// Korte aanduiding voor de partijknop: "Sopraan 1" → "S1", "Alt" → "A".
function shortLabel(label) {
  const n = normName(label);
  if (!n) return '';
  const toks = n.split(' ');
  const first = toks.find((t) => /[a-z]/.test(t)) || toks[0];
  const num = toks.find((t) => /^\d+$/.test(t)) || (first.match(/\d+$/) || [''])[0];
  const roman = toks.find((t) => /^(i|ii|iii|iv)$/.test(t));
  const digits = num || (roman ? String(['i', 'ii', 'iii', 'iv'].indexOf(roman) + 1) : '');
  return (first.charAt(0).toUpperCase() + digits).slice(0, 3);
}

// background: het scherm wordt onzichtbaar klaargezet (volgend deel van een werk) en doet
//   pas mee na activate(). onPrepare(id, concertId): dit scherm is bijna aan het eind van
//   een deel; de app mag het volgende deel alvast klaarzetten.
export function mountScoreView(root, { scoreId, concertId, startAt, onBack, onSwitch, onPrepare, background }) {
  let destroyed = false;
  let active = !background; // false: klaargezet op de achtergrond, nog niet in beeld
  let failed = false;       // klaarzetten mislukt: de app opent het stuk dan gewoon
  let askedPrepare = '';
  let activatedAt = 0;      // toetsaanslagen van voor het in beeld komen gelden niet voor dit scherm
  let engine = null;
  let isPdf = false;
  let highlight = null;
  let ink = null;
  let symbols = null;
  let noteEdit = null; // toonhoogte van noten wijzigen (note-edit.js)
  let lyricEdit = null; // liedtekst wijzigen (lyric-edit.js)
  let flashEl = null;
  let flashTimer = null;
  let flashIndex = -1;
  let flashUntil = 0;
  let settings = { myVoice: '', zoom: 1, fingerDraws: false, keepScreenOn: false, theme: 'licht' };
  let doc = null;
  let dirty = false;
  let saveTimer = null;
  let saving = Promise.resolve();
  let lastSaved = null; // momentopname van het laatst opgeslagen document (voor tijdstempels)
  let resizeTimer = null;
  let zoomTimer = null;
  let partsDlg = null; // open venster "Partijen tonen/verbergen" ({ el, busy, close })
  let gotoSeq = 0;
  let noteTimer = null;
  let lastSize = { w: 0, h: 0 };
  let lastPage = 0;
  // Laatst bekeken plek (maatindex; bij PDF pagina - 1), per apparaat bewaard in de meta.
  let trackPos = false;
  let savedPos = -1;
  let posTimer = null;
  function currentPos() {
    try {
      const g = engine && engine.getGeometry ? engine.getGeometry() : null;
      if (g && g.measures && g.measures.length) return g.measures[0].index;
    } catch (e) { /* negeren */ }
    return -1;
  }
  function savePos() {
    clearTimeout(posTimer);
    if (!trackPos) return;
    // Tijdens de snelle voorvertoning van een groot stuk begint de pagina precies bij de
    // gevraagde maat; in de volledige indeling begint ze elders. Alleen de volledige
    // indeling bewaren, anders verspringt de openingsmaat bij elke keer openen.
    if (isPartial()) return;
    const p = currentPos();
    if (p < 0 || p === savedPos) return;
    savedPos = p;
    // Ook het maatnummer (bij PDF de pagina) en het totaal, voor het overzicht.
    const patch = { lastMeasure: p };
    try {
      const g = engine.getGeometry();
      const n = g && g.measures && g.measures[0] ? g.measures[0].n : null;
      patch.lastN = n != null && String(n).trim() ? String(n) : String(p + 1);
      // totaal: aantal maten (maatnummers kunnen per deel opnieuw beginnen), bij PDF pagina's
      patch.lastTotal = (isPdf ? engine.pageCount : engine.measureCount) || null;
    } catch (e) { /* alleen de index bewaren */ }
    storage.updateMeta(scoreId, patch).catch((e) => console.error('[score-view] plek bewaren mislukt', e));
  }
  let zoom = 1;
  // Zit het stuk in een bundel (werk met meer delen), dan gelden de afspeelinstellingen voor alle
  // delen: work.play = { pitch, myVoice, playHidden, levels: { partijnaam: 0|1|2 },
  // sounds: { partijnaam: klank of '' } }. Wat daar nog niet in staat, komt uit het stuk zelf.
  let work = null;        // { id, name, play } of null (los stuk)
  let workLoading = null;
  let scorePitch = 0;     // stemming bij afspelen voor dit stuk (0 = de standaard uit de instellingen)
  let theme = 'licht';
  let ready = false;
  let gesture = null;
  let moreZoomLabel = null;

  // ---- DOM ---------------------------------------------------------------

  // Binnen een werk met delen is de naam een knop: naar een ander deel springen.
  const titleEl = h('div', {
    class: 'sv-title', text: '',
    onclick: () => { if (titleEl.classList.contains('is-link')) toggleSwitch(titleEl, true); },
    onkeydown: (e) => {
      if (!titleEl.classList.contains('is-link') || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      toggleSwitch(titleEl, true);
    },
  });
  let titleTip = '';
  function setTitleTip(t) {
    if (t != null) titleTip = t;
    const link = titleEl.classList.contains('is-link');
    titleEl.title = link ? [titleTip, 'naar een ander deel'].filter(Boolean).join(' — ') : titleTip;
  }
  // Concert waarin dit stuk geopend is: nummer in de balk + balk met vorig/volgend stuk.
  let concert = null; // { id, name, items: [ScoreMeta], pos }
  const nrBtn = h('button', {
    type: 'button', class: 'sv-nr', hidden: true, 'aria-haspopup': 'menu',
    onclick: () => toggleSwitch(nrBtn),
  });
  const cPrev = h('button', { type: 'button', class: 'sv-cnav sv-cprev', onclick: () => switchTo(-1) });
  const cNext = h('button', { type: 'button', class: 'sv-cnav sv-cnext', onclick: () => switchTo(1) });
  const cChip = h('button', { type: 'button', class: 'sv-cchip', 'aria-haspopup': 'menu', onclick: () => toggleSwitch(cChip) });
  const concertBar = h('nav', { class: 'sv-concertbar', 'aria-label': 'Programma van het concert', hidden: true }, cPrev, cChip, cNext);
  const pageLabel = h('button', {
    type: 'button',
    class: 'sv-pagelabel sv-pagebtn',
    title: 'Ga naar maat (G)',
    'aria-label': 'Ga naar maat',
    onclick: () => toggleGoto(),
  }, '–');
  const symBtn = ibtn('symbols', 'Tekens plaatsen: dynamiek, vorken, adem, …', () => setSymbolMode(!(symbols && symbols.active)), 'sv-sym');
  symBtn.setAttribute('aria-pressed', 'false');
  symBtn.disabled = true;
  const symPanel = h('div', { class: 'sym-panel', hidden: true });
  const noteBtn = ibtn('noteEdit', 'Noot wijzigen', () => setNoteMode(!(noteEdit && noteEdit.active)), 'sv-note');
  noteBtn.setAttribute('aria-pressed', 'false');
  noteBtn.disabled = true;
  const lyricBtn = ibtn('lyricEdit', 'Tekst wijzigen', () => setLyricMode(!(lyricEdit && lyricEdit.active)), 'sv-lyric');
  lyricBtn.setAttribute('aria-pressed', 'false');
  lyricBtn.disabled = true;
  const lyricbar = h('div', { class: 'sv-markbar sv-lyricbar', hidden: true });
  const zoomLabel = h('span', { class: 'sv-zoomlabel', text: '100%' });
  const inkTools = h('div', { class: 'ink-tools' });
  const inkOpts = h('div', { class: 'sv-inkopts', hidden: true });
  const partBtn = ibtn('part', 'Partijen', () => togglePartMenu(), 'sv-part');
  partBtn.setAttribute('aria-haspopup', 'menu');
  const partBadge = h('span', { class: 'sv-badge', 'aria-hidden': 'true', hidden: true });
  partBtn.appendChild(partBadge);
  // Afspelen (player.js wordt pas geladen bij de eerste tik; instelling "audio" verbergt de knop).
  const playBtn = ibtn('play', 'Afspelen', () => togglePlayer(), 'sv-playbtn');
  playBtn.setAttribute('aria-pressed', 'false');
  playBtn.hidden = true;
  const playbar = h('div', { class: 'sv-playbar', hidden: true });
  let player = null;
  let playerLoading = false;
  let holdTimer = null;
  const markBtn = ibtn('mark', 'Maten markeren', () => setMarkMode(!(highlight && highlight.markMode)), 'sv-mark');
  markBtn.setAttribute('aria-pressed', 'false');
  const themeBtn = ibtn('sun', 'Thema wisselen', () => cycleTheme(), 'sv-theme sv-wide');
  const moreBtn = ibtn('more', 'Meer: zoom en thema', () => toggleMoreMenu(), 'sv-more sv-narrow');
  moreBtn.setAttribute('aria-haspopup', 'menu');
  // Kort tikken: vorige pagina. Lang drukken: terug naar bladzijde 1.
  let prevHeld = false;
  let prevTimer = null;
  const prevBtn = ibtn('prev', 'Vorige pagina (lang drukken: naar bladzijde 1)', () => {
    if (prevHeld) { prevHeld = false; return; }
    turn(-1);
  });
  prevBtn.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    prevHeld = false;
    clearTimeout(prevTimer);
    prevTimer = setTimeout(() => {
      if (destroyed || !engine || !ready || engine.page <= 1) return;
      prevHeld = true; // het loslaten telt daarna niet meer als tik
      gotoPage(1);
      penHint('Bladzijde 1');
    }, 550);
  });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) {
    prevBtn.addEventListener(ev, () => { clearTimeout(prevTimer); if (ev !== 'pointerup') prevHeld = false; });
  }
  prevBtn.addEventListener('contextmenu', (e) => e.preventDefault());
  const nextBtn = ibtn('next', 'Volgende pagina', () => turn(1));
  const zoomOutBtn = ibtn('zoomOut', 'Kleiner', () => stepZoom(-1));
  const zoomInBtn = ibtn('zoomIn', 'Groter', () => stepZoom(1));

  const markbar = h('div', { class: 'sv-markbar', hidden: true });
  const staffOnlyBtn = btn('Alleen één balk', 'Alleen de balk markeren waarop je tikt', () => {
    if (!highlight) return;
    highlight.setStaffOnly(!highlight.staffOnly);
    updateMarkbar();
  }, 'sv-toggle');
  const swatches = MARK_COLORS.map((c) => {
    const b = btn('', 'Kleur ' + c, () => {
      if (!highlight) return;
      highlight.setMarkColor(c);
      updateMarkbar();
    }, 'sv-swatch');
    b.style.setProperty('--swatch', c);
    b.dataset.color = c;
    return b;
  });
  markbar.append(
    h('span', { class: 'sv-hint', text: 'Tik of sleep over maten. Nogmaals tikken haalt de markering weg.' }),
    ...swatches,
    staffOnlyBtn,
    btn('Alles wissen', 'Alle maatmarkeringen wissen', () => {
      if (!highlight || !highlight.hasMarks) return;
      if (window.confirm('Alle maatmarkeringen in dit stuk wissen?')) highlight.clearMarks();
    }),
    btn('Klaar', 'Markeren beëindigen', () => setMarkMode(false), 'sv-primary'),
  );

  const toolbar = h('header', { class: 'sv-toolbar' },
    h('div', { class: 'sv-row' },
      ibtn('back', 'Terug naar het overzicht', () => goBack(), 'sv-back'),
      nrBtn,
      titleEl,
      h('div', { class: 'sv-group' }, prevBtn, pageLabel, nextBtn),
      h('span', { class: 'sv-sep', 'aria-hidden': 'true' }),
      partBtn,
      markBtn,
      symBtn,
      noteBtn,
      lyricBtn,
      playBtn,
      inkTools,
      h('div', { class: 'sv-group sv-wide' }, zoomOutBtn, zoomLabel, zoomInBtn),
      themeBtn,
      moreBtn,
      ibtn('collapse', 'Werkbalk verbergen', () => setToolbar(false), 'sv-collapse'),
    ),
    inkOpts,
    markbar,
    lyricbar,
    playbar,
  );

  const stage = h('div', { class: 'score-stage' });
  // Kleine, niet-blokkerende melding: de rest van een groot stuk wordt nog geladen.
  const bgNote = h('div', { class: 'sv-bgnote', role: 'status', 'aria-live': 'polite', hidden: true });
  const main = h('main', { class: 'sv-main' }, stage, symPanel, bgNote);
  const expandBtn = ibtn('expand', 'Werkbalk tonen', () => setToolbar(true), 'sv-expand');
  const status = h('div', { class: 'sv-status' });
  const popover = h('div', { class: 'sv-popover', hidden: true, role: 'menu' });

  const el = h('div', { class: 'score-view', 'data-theme': theme },
    toolbar, main, concertBar, expandBtn, popover, status);
  root.appendChild(el);

  // ---- status ------------------------------------------------------------

  function showLoading(text) {
    status.textContent = '';
    status.append(h('div', { class: 'sv-spinner' }), h('div', { class: 'sv-status-text', text }));
    status.hidden = false;
    el.classList.add('is-loading');
  }

  function hideStatus() {
    status.hidden = true;
    status.textContent = '';
    el.classList.remove('is-loading');
  }

  function showError(err, title, explain) {
    console.error('[score-view]', err);
    const msg = err && err.message ? err.message : String(err || 'Onbekende fout');
    status.textContent = '';
    status.append(h('div', { class: 'sv-error' },
      h('h2', { text: title || 'Dit stuk kan niet worden weergegeven' }),
      h('p', {
        text: explain || (isPdf
          ? 'Het bestand is mogelijk geen geldige PDF of is beveiligd.'
          : 'Het bestand is mogelijk geen geldige MusicXML of bevat iets wat de zetmachine niet aankan.'),
      }),
      h('p', { class: 'sv-error-detail', text: msg }),
      btn('← Terug naar de bibliotheek', 'Terug', () => goBack(), 'sv-primary'),
    ));
    status.hidden = false;
    el.classList.remove('is-loading');
    el.classList.add('has-error');
  }

  // ---- opslaan -----------------------------------------------------------

  function markDirty() {
    dirty = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, SAVE_DELAY);
  }

  function flush() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!dirty || !doc) return saving;
    dirty = false;
    // Tijdstempels en grafstenen zetten t.o.v. de vorige opslag (nodig voor samenvoegen).
    try { stampChanges(lastSaved, doc, Date.now()); } catch (e) { console.error('[score-view] stampChanges', e); }
    const snapshot = JSON.parse(JSON.stringify(doc));
    lastSaved = JSON.parse(JSON.stringify(doc));
    saving = saving
      .then(() => storage.saveAnnotations(scoreId, snapshot))
      // Laat de app weten dat er iets is opgeslagen (synchronisatie werkt het bestand dan bij).
      .then(() => { try { window.dispatchEvent(new Event('koorblad:saved')); } catch (e) { /* negeren */ } })
      .catch((e) => {
        console.error('[score-view] opslaan mislukt', e);
        dirty = true;
      });
    return saving;
  }

  function onVisibility() {
    if (document.visibilityState === 'hidden') flush();
  }
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', flush);

  // ---- weergave ----------------------------------------------------------

  function applyTheme(t) {
    theme = THEMES.includes(t) ? t : 'licht';
    el.setAttribute('data-theme', theme);
    // ink.js herkent het donkere thema aan de klasse theme-donker op een voorouder
    for (const t2 of THEMES) el.classList.toggle('theme-' + t2, t2 === theme);
    const next = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
    themeBtn.innerHTML = icon(THEME_ICON[theme]);
    setTitle(themeBtn, 'Thema: ' + THEME_LABEL[theme] + ' (tik voor ' + THEME_LABEL[next] + ')');
  }

  function setTheme(t) {
    applyTheme(t);
    settings.theme = theme;
    storage.saveSettings({ theme }).catch((e) => console.error(e));
  }

  function cycleTheme() {
    setTheme(THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length]);
  }

  // Alleen de voorvertoning van een groot stuk is er (de rest laadt op de achtergrond)?
  function isPartial() {
    return !!(engine && !isPdf && engine.complete === false);
  }

  function updatePager() {
    if (!engine || !ready) {
      pageLabel.textContent = '–';
      return;
    }
    if (isPartial()) {
      const exact = engine.pageExact !== false;
      pageLabel.textContent = (exact ? engine.page : '…') + ' / …';
      prevBtn.disabled = exact && engine.page <= 1 && !hasPart(-1);
      nextBtn.disabled = false;
      return;
    }
    pageLabel.textContent = engine.page + ' / ' + engine.pageCount;
    prevBtn.disabled = engine.page <= 1 && !hasPart(-1);
    nextBtn.disabled = engine.page >= engine.pageCount && !hasPart(1);
  }

  // Melding onderin het paginagebied (engine-event 'progress').
  function updateBgNote(ev) {
    if (!engine || isPdf || destroyed) return;
    clearTimeout(noteTimer);
    noteTimer = null;
    let text = '';
    let spin = false;
    if (ev && ev.error && ev.background) {
      text = 'De rest van het stuk kon niet worden geladen.';
      noteTimer = setTimeout(() => { bgNote.hidden = true; }, 5000);
    } else if (engine.waiting) {
      text = 'Rest van het stuk wordt geladen…';
      spin = true;
    } else if (engine.busy && ready && !partsDlg) {
      text = 'Bijwerken…';
      spin = true;
    }
    bgNote.textContent = '';
    if (!text) {
      bgNote.hidden = true;
      return;
    }
    if (spin) bgNote.append(h('span', { class: 'sv-bgnote-spin', 'aria-hidden': 'true' }));
    bgNote.append(h('span', { text }));
    bgNote.hidden = false;
  }

  function onProgress(ev) {
    updateBgNote(ev);
    updatePager();
    maybePrepare();
  }

  function updateZoomLabel() {
    const txt = Math.round(zoom * 100) + '%';
    zoomLabel.textContent = txt;
    if (moreZoomLabel) moreZoomLabel.textContent = txt;
    const atMin = zoom <= ZOOM_STEPS[0];
    const atMax = zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1];
    zoomOutBtn.disabled = atMin;
    zoomInBtn.disabled = atMax;
    setTitle(zoomOutBtn, 'Kleiner (nu ' + txt + ')');
    setTitle(zoomInBtn, 'Groter (nu ' + txt + ')');
    for (const b of popover.querySelectorAll('[data-zoom]')) {
      b.disabled = b.dataset.zoom === '-1' ? atMin : atMax;
    }
  }

  function getParts() {
    if (!engine || isPdf) return [];
    try { return engine.getParts() || []; } catch (e) { return []; }
  }

  function getStaves() {
    if (!engine || isPdf) return [];
    try {
      if (typeof engine.getStaves === 'function') return engine.getStaves() || [];
      return getParts().filter((p) => p.staff != null).map((p) => ({ staff: p.staff, label: p.label, partId: p.id || null, hidden: !!p.hidden }));
    } catch (e) {
      return [];
    }
  }

  function currentHidden() {
    return new Set(engine && Array.isArray(engine.hiddenParts) ? engine.hiddenParts : []);
  }

  function updatePartBtn() {
    if (!engine || isPdf) return;
    const my = highlight ? highlight.myPart : null;
    const st = my == null ? null : getStaves().find((s) => s.staff === my && !s.hidden);
    const hiddenN = currentHidden().size;
    partBadge.textContent = st ? shortLabel(st.label) : '';
    partBadge.hidden = !st;
    partBtn.classList.toggle('is-active', !!st && !!highlight && highlight.dimOthers && myPartStyle(settings) !== 'uit');
    partBtn.classList.toggle('has-hidden', hiddenN > 0);
    let t = 'Partijen';
    if (st) t += ' — mijn partij: ' + st.label;
    if (hiddenN) t += ' — ' + hiddenN + ' verborgen';
    setTitle(partBtn, t);
  }

  function updateMarkbar() {
    const on = !!(highlight && highlight.markMode);
    markbar.hidden = !on;
    markBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    markBtn.classList.toggle('is-active', on);
    el.classList.toggle('is-marking', on);
    refreshPenAuto();
    if (!highlight) return;
    for (const s of swatches) s.classList.toggle('is-active', s.dataset.color === highlight.markColor);
    staffOnlyBtn.classList.toggle('is-active', highlight.staffOnly);
    staffOnlyBtn.setAttribute('aria-pressed', highlight.staffOnly ? 'true' : 'false');
  }

  // De pen schrijft direct, behalve als een andere stand de pen nodig heeft om te tikken.
  function refreshPenAuto() {
    if (!ink || typeof ink.setPenAuto !== 'function') return;
    const busy = (highlight && highlight.markMode) || (symbols && symbols.active) || (noteEdit && noteEdit.active) ||
      (lyricEdit && lyricEdit.active);
    ink.setPenAuto(settings.penWrites !== false && !busy);
  }

  // Knop op de pen (de Android-app meldt een klik): wisselen tussen gum en wat je daarvoor had.
  // Wat enkele klik, dubbelklik en lang indrukken doen staat in de instellingen (penClick1/2/Long).
  const PEN_ACTIONS = ['gum', 'pen', 'tekens', 'ongedaan', 'markeren', 'werkbalk', 'niets'];
  let beforeErase = null;
  let hintEl = null;
  let hintTimer = 0;
  function penHint(text) {
    if (!hintEl) {
      hintEl = document.createElement('div');
      hintEl.className = 'sv-penhint';
      el.appendChild(hintEl);
    }
    hintEl.textContent = text;
    hintEl.classList.add('show');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => { if (hintEl) hintEl.classList.remove('show'); }, 1200);
  }
  function onPenClick(kind) {
    if (destroyed || !ink) return;
    const def = { enkel: 'gum', dubbel: 'tekens', lang: 'werkbalk' };
    const key = { enkel: 'penClick1', dubbel: 'penClick2', lang: 'penClickLong' }[kind];
    if (!key) return;
    const act = PEN_ACTIONS.includes(settings[key]) ? settings[key] : def[kind];
    if (act === 'niets') return;
    if (act === 'werkbalk') {
      setToolbar(el.classList.contains('toolbar-hidden'));
      return;
    }
    if (act === 'pen') {
      // Het pengereedschap naar voren: kleur en dikte kiezen. Nog een keer: weer weg.
      if (ink.tool === 'pen') { ink.setTool(null); return; }
      if (symbols && symbols.active) setSymbolMode(false);
      if (highlight && highlight.markMode) setMarkMode(false);
      if (noteEdit && noteEdit.active) setNoteMode(false);
      if (lyricEdit && lyricEdit.active) setLyricMode(false);
      if (el.classList.contains('toolbar-hidden')) setToolbar(true);
      beforeErase = null;
      ink.setTool('pen');
      return;
    }
    if (act === 'tekens') {
      if (!symbols) return;
      const on = !symbols.active;
      if (on && el.classList.contains('toolbar-hidden')) setToolbar(true);
      setSymbolMode(on);
      return;
    }
    if (act === 'ongedaan') {
      try { ink.undo(); penHint('Ongedaan gemaakt'); } catch (e) { console.error(e); }
      return;
    }
    if (act === 'markeren') {
      if (!highlight) return;
      const on = !highlight.markMode;
      if (on && el.classList.contains('toolbar-hidden')) setToolbar(true);
      setMarkMode(on);
      return;
    }
    // 'gum': wisselen tussen gum en pen
    // Staat de tekenbalk, Markeren of Noot wijzigen open, dan sluit de klik die (gummen kan
    // daar toch niet) en schrijft de pen weer.
    const inSym = !!(symbols && symbols.active);
    const inMark = !!(highlight && highlight.markMode);
    const inNote = !!(noteEdit && noteEdit.active);
    const inLyric = !!(lyricEdit && lyricEdit.active);
    if (inLyric) setLyricMode(false);
    if (inSym || inMark || inNote || inLyric) {
      if (inSym) setSymbolMode(false);
      if (inMark) setMarkMode(false);
      if (inNote) setNoteMode(false);
      penHint('Pen');
      return;
    }
    try {
      if (ink.tool === 'eraser') {
        ink.setTool(beforeErase);
        penHint(beforeErase === 'marker' ? 'Markeerstift' : 'Pen');
      } else {
        beforeErase = ink.tool || null;
        ink.setTool('eraser');
        penHint('Gum');
      }
    } catch (e) { console.error(e); }
  }
  if (active) window.__koorbladPenClick = onPenClick;

  function loadWork() {
    if (isPdf || typeof storage.listWorks !== 'function') return Promise.resolve();
    const p = storage.listWorks().then((works) => {
      if (destroyed || workLoading !== p) return;
      const w = (works || []).find((x) => x.items.includes(scoreId) && x.items.length > 1);
      work = w ? { id: w.id, name: w.name, play: w.play || {} } : null;
    }).catch((e) => { console.error('[score-view] bundel lezen mislukt', e); });
    workLoading = p;
    return p;
  }
  function saveWorkPlay(patch) {
    if (!work) return;
    const play = Object.assign({}, work.play, patch);
    for (const k of Object.keys(play)) if (play[k] === undefined) delete play[k];
    work.play = play;
    if (typeof storage.setWorkPlay === 'function') storage.setWorkPlay(work.id, play).catch((e) => console.error('[score-view] bundelinstelling bewaren mislukt', e));
  }
  // "Ik zing" van de bundel op dit deel toepassen (op naam; komt de stem hier niet voor, dan niets).
  function applyWorkVoice() {
    if (!work || !highlight || typeof work.play.myVoice !== 'string') return;
    const v = work.play.myVoice;
    const staves = getStaves().filter((s) => !s.hidden);
    const exact = v ? staves.find((s) => s.label === v) : null;
    const n = !v ? null : (exact ? exact.staff : guessPart(staves, v, Number(settings.myVoiceNr)));
    if (v && n == null) return;
    if (highlight.myPart === n) return;
    highlight.setMyPart(n);
    if (n != null && !highlight.dimOthers) highlight.setDimOthers(true);
    updatePartBtn();
  }
  // Bij het kiezen van "Ik zing": ook voor de andere delen onthouden; de volumes beginnen opnieuw.
  function shareMyPart(n) {
    if (!work) return;
    const st = n == null ? null : getStaves().find((s) => s.staff === n);
    saveWorkPlay({ myVoice: st ? st.label : '', levels: undefined });
  }

  // Afspeelbalk tonen of sluiten. De speler zelf komt pas bij de eerste keer in het geheugen.
  const canOrient = !!(window.KoorbladBridge && window.KoorbladBridge.setOrientation);
  if (canOrient) el.classList.add('can-orient'); // menu "meer" dan ook op brede schermen

  async function togglePlayer() {
    if (isPdf || !engine || !ready || playerLoading) return;
    closePopover();
    if (!player) {
      playerLoading = true;
      try {
        const mod = await import('./player.js');
        if (destroyed) return;
        player = mod.createPlayer({
          engine,
          stage,
          bar: playbar,
          myStaff: () => (doc && doc.myPart != null ? doc.myPart : null),
          hint: penHint,
          sound: () => (['toon', 'satb', 'vier'].includes(settings.audioSound) ? settings.audioSound : 'echt'),
          softLevel: () => Math.min(0.9, Math.max(0.05, Number(settings.audioSoft) || 0.3)),
          partSounds,
          shared: () => (work ? work.play : null),
          onLevel: (label, level) => { if (work) saveWorkPlay({ levels: Object.assign({}, work.play.levels, { [label]: level }) }); },
          othersSoft: () => settings.audioOthersSoft === true,
          vowel: () => settings.audioVowel || 'a',
          dynamics: () => settings.audioDynamics !== false,
          dynRange: () => (settings.audioDynRange == null ? 1 : Number(settings.audioDynRange)),
          playHidden,
          openMixer,
          tempos: () => (doc && doc.tempos) || {},
          setTempo: (index, bpm) => {
            if (!doc) return;
            const t = Object.assign({}, doc.tempos || {});
            if (bpm > 0) t[index] = bpm; else delete t[index];
            if (Object.keys(t).length) doc.tempos = t; else delete doc.tempos;
            markDirty();
          },
          askTempo: openTempoPad,
          pitch: () => (work && Number(work.play.pitch)) || scorePitch || Number(settings.audioPitch) || 440,
          onPitch: (hz) => {
            scorePitch = hz;
            saveWorkPlay({ pitch: hz });
            storage.updateMeta(scoreId, { pitch: hz }).catch((e) => console.error(e));
          },
          onState: () => {
            const on = !!(player && player.isOpen);
            playBtn.classList.toggle('is-active', on);
            playBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
          },
        });
      } catch (e) {
        console.error('[score-view] speler laden mislukt', e);
        penHint('Afspelen is niet beschikbaar');
        return;
      } finally {
        playerLoading = false;
      }
    }
    if (player.isOpen) player.close();
    else player.open();
  }
  function onLayoutForPlayer() {
    if (player) player.stale();
  }

  // ---- venster "Partijen en klank" (knop in de afspeelbalk) ----------------
  //
  // Per partij: hoe hard en met welke klank (de herkenning op naam is de standaard, een eigen
  // keuze gaat voor en wordt bij het stuk bewaard). Daaronder de eigen partij en de algemene
  // klankinstellingen. Alles werkt meteen; er is geen "Toepassen".

  const KIND_NAMES = {
    vrouwen: 'Vrouwenstem', mannen: 'Mannenstem', piano: 'Piano',
    viool: 'Viool', altviool: 'Altviool', cello: 'Cello', contrabas: 'Contrabas',
    fluit: 'Fluit', hobo: 'Hobo', klarinet: 'Klarinet', fagot: 'Fagot',
    hoorn: 'Hoorn', trompet: 'Trompet', trombone: 'Trombone', tuba: 'Tuba',
    pauken: 'Pauken', harp: 'Harp', orgel: 'Orgel',
  };
  const KIND_AUTO = { vrouwen: 'vrouwenstem', mannen: 'mannenstem' };

  function partSounds() {
    return (doc && doc.partSounds) || {};
  }

  // Verborgen partijen (niet in beeld) toch laten meespelen: per stuk, standaard uit.
  function playHidden() {
    if (work && typeof work.play.playHidden === 'boolean') return work.play.playHidden;
    return !!(doc && doc.playHidden);
  }

  function setPartSound(key, kind, label) {
    if (!doc) return;
    if (work && label) saveWorkPlay({ sounds: Object.assign({}, work.play.sounds, { [label]: kind || '' }) });
    const m = Object.assign({}, doc.partSounds || {});
    if (kind) m[key] = kind; else delete m[key];
    if (Object.keys(m).length) doc.partSounds = m; else delete doc.partSounds;
    markDirty();
  }

  async function openMixer() {
    closePopover();
    if (!player || !engine || isPdf || !ready) return;
    closePartsDialog();
    const returnFocus = document.activeElement;
    try { await player.ready(); } catch (e) { /* de lijst blijft dan leeg */ }
    if (destroyed || !player || partsDlg) return;
    if (workLoading) await workLoading;
    if (destroyed || !player || partsDlg) return;

    const saveSetting = (patch) => {
      Object.assign(settings, patch);
      storage.saveSettings(patch).catch((e) => console.error('[score-view] instelling bewaren mislukt', e));
    };
    const apply = (reset) => { Promise.resolve(player.update(reset)).catch((e) => console.error(e)).then(() => { if (partsDlg === dlg) drawParts(); }); };
    const titleId = 'sv-dlg-title-' + Math.random().toString(36).slice(2, 8);
    const partsBox = h('div', { class: 'sv-mix-parts' });
    const body = h('div', { class: 'sv-dlg-list sv-mix' });

    function seg(label, options, current, onPick) {
      return h('div', { class: 'sv-mix-seg', role: 'group', 'aria-label': label }, options.map(([value, text, title]) => {
        const b = btn(text, title || text, () => onPick(value));
        b.setAttribute('aria-pressed', value === current ? 'true' : 'false');
        return b;
      }));
    }

    function drawParts() {
      const parts = player ? player.parts : [];
      partsBox.textContent = '';
      if (!parts.length) {
        partsBox.append(h('p', { class: 'sv-mix-note', text: 'Het stuk wordt nog voorbereid. Sluit dit venster en probeer het zo nog eens.' }));
        return;
      }
      for (const p of parts) {
        const sel = h('select', { class: 'sv-select', 'aria-label': 'Klank van ' + p.label, title: 'Klank van ' + p.label });
        sel.append(h('option', { value: '', text: 'Automatisch: ' + (KIND_AUTO[p.auto] || (KIND_NAMES[p.auto] || 'stem').toLowerCase()) }));
        for (const k of Object.keys(KIND_NAMES)) sel.append(h('option', { value: k, text: KIND_NAMES[k] }));
        sel.value = p.kind || '';
        sel.addEventListener('change', () => { setPartSound(p.key, sel.value, p.label); apply(false); });
        partsBox.append(h('div', { class: 'sv-mix-part' + (p.mine ? ' is-mine' : '') },
          h('div', { class: 'sv-mix-name' }, p.label, p.mine ? h('span', { class: 'sv-mix-tag', text: 'mijn partij' }) : null, p.hidden ? h('span', { class: 'sv-mix-tag', text: 'niet in beeld' }) : null),
          seg('Volume van ' + p.label, [[0, 'Voluit'], [1, 'Zacht'], [2, 'Uit']], p.level, (v) => { player.setLevel(p.key, v); drawParts(); }),
          sel));
      }
      drawHiddenToggle();
    }

    // Vinkje: verborgen partijen wel of niet laten meespelen (alleen als er verborgen partijen zijn).
    let hiddenBusy = false;
    function drawHiddenToggle() {
      const n = currentHidden().size;
      if (!n) return;
      const on = playHidden();
      const row = h('button', { type: 'button', class: 'sv-dlg-row sv-mix-hidden', role: 'checkbox', 'aria-checked': on ? 'true' : 'false' },
        h('span', { class: 'sv-checkbox' + (on ? ' is-on' : ''), html: on ? icon('check') : '' }),
        h('span', { class: 'sv-pop-label', text: (n === 1 ? 'De verborgen partij speelt mee' : 'De ' + n + ' verborgen partijen spelen mee') + (hiddenBusy ? ' (bezig…)' : '') }));
      row.disabled = hiddenBusy;
      row.addEventListener('click', async () => {
        if (hiddenBusy || !doc || !player) return;
        if (on) delete doc.playHidden; else doc.playHidden = true;
        markDirty();
        saveWorkPlay({ playHidden: !on });
        hiddenBusy = true;
        drawParts();
        try { player.stale(); await player.ready(); } catch (e) { console.error(e); }
        hiddenBusy = false;
        if (partsDlg === dlg) apply(false);
      });
      partsBox.append(row);
    }

    function drawRest() {
      const rest = [];
      // eigen partij
      if (highlight) {
        const staves = getStaves().filter((s) => !s.hidden);
        const my = highlight.myPart;
        const mine = h('select', { class: 'sv-select', id: titleId + '-mine' });
        mine.append(h('option', { value: '', text: 'Geen' }));
        for (const s of staves) mine.append(h('option', { value: String(s.staff), text: s.label }));
        mine.value = my != null && staves.some((s) => s.staff === my) ? String(my) : '';
        mine.addEventListener('change', () => {
          const n = mine.value === '' ? null : Number(mine.value);
          highlight.setMyPart(n);
          shareMyPart(n);
          const st = staves.find((s) => s.staff === n);
          if (st) {
            if (!highlight.dimOthers) highlight.setDimOthers(true);
          }
          updatePartBtn();
          apply(true);
        });
        const soft = settings.audioOthersSoft === true;
        const softRow = h('button', { type: 'button', class: 'sv-dlg-row', role: 'checkbox', 'aria-checked': soft ? 'true' : 'false' },
          h('span', { class: 'sv-checkbox' + (soft ? ' is-on' : ''), html: soft ? icon('check') : '' }),
          h('span', { class: 'sv-pop-label', text: 'Andere partijen zacht, mijn partij voluit' }));
        softRow.addEventListener('click', () => { saveSetting({ audioOthersSoft: !soft }); saveWorkPlay({ levels: undefined }); apply(true); redrawRest(); });
        rest.push(
          h('div', { class: 'sv-mix-head', text: 'Mijn partij' }),
          h('label', { class: 'sv-mix-row', for: titleId + '-mine' }, h('span', { text: 'Ik zing' }), mine),
          softRow);
      }
      // klank
      const pct = Math.round(Math.min(0.9, Math.max(0.05, Number(settings.audioSoft) || 0.3)) * 100);
      const out = h('span', { class: 'sv-mix-value', text: pct + '%' });
      const range = h('input', { type: 'range', min: '5', max: '90', step: '5', value: String(pct), class: 'sv-mix-range', id: titleId + '-soft' });
      let timer = null;
      range.addEventListener('input', () => {
        out.textContent = range.value + '%';
        settings.audioSoft = Number(range.value) / 100;
        if (player) player.update(false);
        clearTimeout(timer);
        timer = setTimeout(() => saveSetting({ audioSoft: Number(range.value) / 100 }), 300);
      });
      const snd = ['toon', 'satb', 'vier'].includes(settings.audioSound) ? settings.audioSound : 'echt';
      rest.push(
        h('div', { class: 'sv-mix-head', text: 'Klank' }),
        h('label', { class: 'sv-mix-row', for: titleId + '-soft' }, h('span', {}, 'Volume van “zacht” ', out), range),
        h('div', { class: 'sv-mix-row' }, h('span', { text: 'Zangstemmen' }),
          seg('Klank van de zangstemmen', [
            ['echt', 'Koor', 'Alle zangstemmen als één koor'],
            ['satb', 'Vrouwen en mannen', 'Vrouwen- en mannenstemmen met een eigen koorklank'],
            ['vier', 'Vier stemmen', 'Proef: sopraan, alt, tenor en bas elk met een eigen klank, zacht en hard gezongen'],
            ['toon', 'Toon', 'Alles als eenvoudige oefentoon'],
          ], snd, (v) => { saveSetting({ audioSound: v }); apply(false); redrawRest(); })));
      if (snd === 'vier') {
        rest.push(h('div', { class: 'sv-mix-row' }, h('span', { text: 'Klinker' }),
          seg('Klinker die de vier stemmen zingen', [
            ['a', 'a'], ['o', 'o'], ['oe', 'oe'], ['ie', 'ie'], ['e', 'e'],
            ['tekst', 'Uit de tekst', 'De klinker van elke lettergreep in de liedtekst'],
          ], settings.audioVowel || 'a', (v) => { saveSetting({ audioVowel: v }); apply(false); redrawRest(); })));
      }
      return rest;
    }

    const restBox = h('div', { class: 'sv-mix-rest' });
    function redrawRest() { restBox.replaceChildren(...drawRest()); }

    if (work) body.append(h('p', { class: 'sv-mix-note', text: 'Deze instellingen gelden voor alle delen van “' + work.name + '”.' }));
    body.append(h('div', { class: 'sv-mix-head', text: 'Partijen' }), partsBox, restBox);
    const panel = h('div', { class: 'sv-dialog sv-dialog-wide', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
      h('div', { class: 'sv-dlg-head' }, h('h2', { class: 'sv-dlg-title', id: titleId, text: 'Partijen en klank' })),
      body,
      h('div', { class: 'sv-dlg-foot' }, btn('Sluiten', 'Venster sluiten', () => closePartsDialog(), 'sv-primary')));
    const backdrop = h('div', { class: 'sv-dialog-backdrop', 'data-ink-ignore': '' }, panel);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closePartsDialog(); });
    backdrop.addEventListener('pointerdown', (e) => e.stopPropagation());
    const dlg = { el: backdrop, busy: false, cancel: () => closePartsDialog(), returnFocus };
    partsDlg = dlg;
    el.appendChild(backdrop);
    drawParts();
    redrawRest();
  }

  function setMarkMode(on) {
    if (!highlight) return;
    closePopover();
    if (on && ink) {
      try { ink.setTool(null); } catch (e) { console.error(e); }
    }
    if (on && symbols) symbols.setActive(false);
    if (on && noteEdit) noteEdit.setActive(false);
    if (on && lyricEdit) lyricEdit.setActive(false);
    highlight.setMarkMode(on);
    updateMarkbar();
  }

  // Tekenmodus (symbols.js): sluit pen-gereedschap en Markeren uit.
  function setSymbolMode(on) {
    if (!symbols) return;
    closePopover();
    if (on) {
      if (highlight && highlight.markMode) setMarkMode(false);
      if (noteEdit) noteEdit.setActive(false);
      if (lyricEdit) lyricEdit.setActive(false);
      if (ink) {
        try { ink.setTool(null); } catch (e) { console.error(e); }
      }
    }
    symbols.setActive(on);
  }

  // Modus "Noot wijzigen" (note-edit.js): sluit pen, tekens en Markeren uit.
  function setNoteMode(on) {
    if (!noteEdit) return;
    closePopover();
    if (on) {
      if (highlight && highlight.markMode) setMarkMode(false);
      if (symbols && symbols.active) symbols.setActive(false);
      if (ink) {
        try { ink.setTool(null); } catch (e) { console.error(e); }
      }
    }
    if (on && lyricEdit) lyricEdit.setActive(false);
    noteEdit.setActive(on);
  }

  // Tekst wijzigen (lyric-edit.js): sluit pen-gereedschap, Markeren, Tekens en Noot wijzigen uit.
  function setLyricMode(on) {
    if (!lyricEdit) return;
    closePopover();
    if (on) {
      if (highlight && highlight.markMode) setMarkMode(false);
      if (symbols && symbols.active) symbols.setActive(false);
      if (noteEdit) noteEdit.setActive(false);
      if (ink) {
        try { ink.setTool(null); } catch (e) { console.error(e); }
      }
      if (el.classList.contains('toolbar-hidden')) setToolbar(true);
    }
    lyricEdit.setActive(on);
  }

  function updateLyricBtn(st) {
    const on = !!(st && st.active);
    lyricBtn.classList.toggle('is-active', on);
    lyricBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    lyricbar.hidden = !on;
    el.classList.toggle('is-lyricedit', on);
    refreshPenAuto();
  }

  function updateNoteBtn(st) {
    const on = !!(st && st.active);
    noteBtn.classList.toggle('is-active', on);
    noteBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    el.classList.toggle('is-noteedit', on);
    refreshPenAuto();
  }

  function updateSymBtn(st) {
    const on = !!(st && st.active);
    symBtn.classList.toggle('is-active', on);
    symBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    symPanel.hidden = !on;
    el.classList.toggle('is-symbols', on);
    refreshPenAuto();
    if (on && noteEdit && noteEdit.active) noteEdit.setActive(false);
  }

  // ---- naar een maat (of pagina) springen ---------------------------------

  function clearFlash() {
    clearTimeout(flashTimer);
    flashTimer = null;
    if (flashEl && flashEl.parentNode) flashEl.parentNode.removeChild(flashEl);
    flashEl = null;
  }

  // Laat de maat (alle balken) ongeveer een seconde oplichten.
  function flashMeasure(index, duration) {
    clearFlash();
    if (isPdf) return;
    const ms = duration > 0 ? duration : 1400;
    flashIndex = index;
    flashUntil = Date.now() + ms;
    if (!engine) return;
    let g = null;
    try { g = engine.getGeometry(); } catch (e) { g = null; }
    const m = g && Array.isArray(g.measures) ? g.measures.find((x) => x.index === index) : null;
    if (!m) return;
    const sh = g.staffHeight || 20;
    const pad = sh * 0.6;
    const d = h('div', { class: 'sv-flash' });
    d.style.left = (m.x - 4) + 'px';
    d.style.top = (m.y - pad) + 'px';
    d.style.width = (m.w + 8) + 'px';
    d.style.height = (m.h + 2 * pad) + 'px';
    const pe = engine.pageEl;
    if (pe && pe.parentNode === stage) stage.insertBefore(d, pe);
    else stage.appendChild(d);
    if (ms < 1400) d.style.animationDelay = -(1400 - ms) + 'ms';
    flashEl = d;
    flashTimer = setTimeout(clearFlash, ms);
  }

  function gotoMeasure(value) {
    if (!engine || !ready || typeof engine.indexOfMeasureNumber !== 'function') return;
    const idx = engine.indexOfMeasureNumber(value);
    if (idx < 0) return;
    if (typeof engine.showMeasure === 'function') {
      // Kan wachten tot een groot stuk helemaal geladen is; daarna pas oplichten.
      const token = ++gotoSeq;
      if (highlight) highlight.cancelMark();
      clearFlash();
      Promise.resolve(engine.showMeasure(idx)).then((ok) => {
        if (destroyed || token !== gotoSeq) return;
        updatePager();
        if (ok) flashMeasure(idx);
      }, (e) => console.error('[score-view]', e));
      updatePager();
      return;
    }
    const p = engine.pageOfMeasure(idx);
    if (p !== engine.page) gotoPage(p);
    flashMeasure(idx);
  }

  function toggleGoto() {
    if (!popover.hidden && popover.dataset.kind === 'goto') {
      closePopover();
      return;
    }
    openGoto();
  }

  function openGoto() {
    if (!engine || !ready) return;
    closePopover();
    const word = isPdf ? 'pagina' : 'maat';
    const Word = isPdf ? 'Pagina' : 'Maat';
    let range = null;
    try {
      range = typeof engine.measureNumberRange === 'function' ? engine.measureNumberRange() : null;
    } catch (e) { range = null; }
    if (!range && isPdf && engine.pageCount) range = { first: 1, last: engine.pageCount };
    popover.dataset.kind = 'goto';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', 'Ga naar ' + word);
    // Eigen cijferkiezer in plaats van een invoerveld: zo komt het schermtoetsenbord niet op.
    let value = '';
    const display = h('div', {
      class: 'sv-goto-display',
      tabindex: '0',
      role: 'status',
      'aria-label': Word + 'nummer',
    });
    const show = () => {
      display.textContent = value || (range ? String(range.first) : '');
      display.classList.toggle('is-empty', !value);
    };
    const go = () => {
      if (!value) return;
      closePopover();
      gotoMeasure(value);
    };
    const press = (k) => {
      if (k === 'go') { go(); return; }
      if (k === 'back') value = value.slice(0, -1);
      else if (value.length < 4 && !(value === '' && k === '0')) value += k;
      show();
    };
    const key = (label, k, title, extra) => {
      const b = h('button', {
        type: 'button',
        class: 'sv-goto-key' + (extra ? ' ' + extra : ''),
        'aria-label': title || label,
        onclick: () => press(k),
      }, label);
      return b;
    };
    display.addEventListener('keydown', (e) => {
      let k = null;
      if (/^[0-9]$/.test(e.key)) k = e.key;
      else if (e.key === 'Enter') k = 'go';
      else if (e.key === 'Backspace') k = 'back';
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePopover(); return; }
      if (!k) return;
      e.preventDefault();
      e.stopPropagation();
      press(k);
    });
    show();
    popover.append(
      h('div', { class: 'sv-pop-title', text: 'Ga naar ' + word }),
      display,
      h('div', { class: 'sv-goto-pad' },
        ...['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => key(d, d)),
        key('⌫', 'back', 'Laatste cijfer wissen', 'sv-goto-back'),
        key('0', '0'),
        key('›', 'go', 'Naar deze ' + word, 'sv-goto-go')),
      range ? h('div', { class: 'sv-goto-range', text: Word + ' ' + range.first + '–' + range.last }) : null,
    );
    placePopover(pageLabel, 232);
    try { display.focus({ preventScroll: true }); } catch (e) { /* niet kritiek */ }
  }

  // Cijferblok voor een eigen tempo vanaf een maat (afspeelbalk). o: { anchor, measure, current, own, unit, set }
  function openTempoPad(o) {
    closePopover();
    popover.dataset.kind = 'tempo';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', 'Tempo vanaf maat ' + o.measure);
    let value = '';
    const display = h('div', { class: 'sv-goto-display', tabindex: '0', role: 'status', 'aria-label': 'Tempo' });
    const show = () => {
      display.textContent = o.unit + ' = ' + (value || String(o.current));
      display.classList.toggle('is-empty', !value);
    };
    const go = () => {
      const n = Number(value || o.current);
      if (!(n >= 20 && n <= 300)) { penHint('Kies een tempo tussen 20 en 300'); return; }
      closePopover();
      o.set(n);
    };
    const press = (k) => {
      if (k === 'go') { go(); return; }
      if (k === 'back') value = value.slice(0, -1);
      else if (value.length < 3 && !(value === '' && k === '0')) value += k;
      show();
    };
    const key = (label, k, title, extra) => h('button', {
      type: 'button', class: 'sv-goto-key' + (extra ? ' ' + extra : ''), 'aria-label': title || label, onclick: () => press(k),
    }, label);
    const nudge = (d) => h('button', {
      type: 'button', class: 'sv-btn', onclick: () => {
        const n = Math.min(300, Math.max(20, Number(value || o.current) + d));
        value = String(n);
        show();
      },
    }, (d > 0 ? '+' : '−') + Math.abs(d));
    display.addEventListener('keydown', (e) => {
      let k = null;
      if (/^[0-9]$/.test(e.key)) k = e.key;
      else if (e.key === 'Enter') k = 'go';
      else if (e.key === 'Backspace') k = 'back';
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePopover(); return; }
      if (!k) return;
      e.preventDefault();
      e.stopPropagation();
      press(k);
    });
    show();
    popover.append(
      h('div', { class: 'sv-pop-title', text: 'Tempo vanaf maat ' + o.measure }),
      display,
      h('div', { class: 'sv-tempo-nudge' }, nudge(-10), nudge(-2), nudge(2), nudge(10)),
      h('div', { class: 'sv-goto-pad' },
        ...['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => key(d, d)),
        key('⌫', 'back', 'Laatste cijfer wissen', 'sv-goto-back'),
        key('0', '0'),
        key('›', 'go', 'Dit tempo gebruiken', 'sv-goto-go')),
      h('div', { class: 'sv-goto-range', text: o.own ? 'Eigen tempo, geldt tot de volgende tempowisseling'
        : (o.governed ? 'Nu jouw tempo van een eerdere maat' : (o.noFileTempo ? 'Het bestand geeft geen tempo: standaard 120' : 'Nu het tempo uit het bestand')) }),
    );
    if (o.own) popover.append(h('button', { type: 'button', class: 'sv-btn sv-tempo-clear', onclick: () => { closePopover(); o.set(0); } }, 'Eigen tempo weghalen'));
    placePopover(o.anchor, 232);
    try { display.focus({ preventScroll: true }); } catch (e) { /* niet kritiek */ }
  }

  // Vaste werkbalk (instelling): de balk blijft staan en het partituurvlak begint eronder.
  // 'Verbergen' haalt dan alleen de concertbalk weg.
  let fixedH = -1;
  function measureFixed() {
    if (!el.classList.contains('toolbar-fixed')) return;
    const row = toolbar.querySelector('.sv-row');
    const r = row.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    if (!r.height) return;
    const need = Math.ceil((el.classList.contains('toolbar-bottom') ? er.bottom - r.top : r.bottom - er.top) + 8);
    if (need === fixedH) return;
    fixedH = need;
    el.style.setProperty('--sv-fixed', need + 'px');
  }
  const fixedRo = typeof ResizeObserver === 'function' ? new ResizeObserver(() => measureFixed()) : null;
  function setFixed(on) {
    el.classList.toggle('toolbar-fixed', !!on);
    if (!on) { fixedH = -1; el.style.removeProperty('--sv-fixed'); if (fixedRo) fixedRo.disconnect(); return; }
    measureFixed();
    if (fixedRo) fixedRo.observe(toolbar.querySelector('.sv-row'));
  }

  function setToolbar(show) {
    el.classList.toggle('toolbar-hidden', !show);
    if (!show) closePopover();
    // de balk is een overlay: het partituurvlak verandert niet van grootte
  }

  function availableSize() {
    const cs = getComputedStyle(main);
    const w = main.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    const hgt = main.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
    return { w: Math.max(200, Math.floor(w)), h: Math.max(200, Math.floor(hgt)) };
  }

  function callEngine(fn) {
    try {
      const r = fn();
      if (r && typeof r.catch === 'function') r.catch((e) => console.error('[score-view]', e));
    } catch (e) {
      console.error('[score-view]', e);
    }
  }

  function relayout(force) {
    if (!engine || destroyed) return;
    const s = availableSize();
    if (!force && Math.abs(s.w - lastSize.w) < 3 && Math.abs(s.h - lastSize.h) < 3) return;
    lastSize = s;
    callEngine(() => engine.setLayout({ width: s.w, height: s.h, zoom }));
    updatePager();
  }

  const ro = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
      if (!ready) return;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => relayout(false), RESIZE_DELAY);
    })
    : null;
  if (ro) ro.observe(main);
  function onWinResize() {
    if (!ready || ro) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => relayout(false), RESIZE_DELAY);
  }
  window.addEventListener('resize', onWinResize);

  function stepZoom(dir) {
    const i = nearestZoomIndex(zoom);
    const j = Math.min(ZOOM_STEPS.length - 1, Math.max(0, i + dir));
    if (ZOOM_STEPS[j] === zoom) return;
    zoom = ZOOM_STEPS[j];
    updateZoomLabel();
    clearTimeout(zoomTimer);
    zoomTimer = setTimeout(() => {
      relayout(true);
      // Zoom hoort bij het stuk; de algemene instelling blijft de beginwaarde voor
      // stukken die nog geen eigen zoom hebben.
      storage.updateMeta(scoreId, { zoom }).catch((e) => console.error(e));
    }, ZOOM_DELAY);
  }

  function turn(dir) {
    if (!engine || !ready) return;
    const n = engine.page + dir;
    if (isPartial()) {
      // Voorvertoning: verder bladeren wacht zo nodig op de rest van het stuk (engine).
      if (n < 1 && engine.pageExact !== false) {
        if (otherPart(-1)) return;
        main.classList.remove('sv-bump');
        void main.offsetWidth;
        main.classList.add('sv-bump');
        return;
      }
      gotoPage(n);
      return;
    }
    if (n < 1 || n > engine.pageCount) {
      if (otherPart(n < 1 ? -1 : 1)) return;
      main.classList.remove('sv-bump');
      void main.offsetWidth;
      main.classList.add('sv-bump');
      return;
    }
    gotoPage(n);
  }

  function gotoPage(n) {
    if (!engine || !ready) return;
    closePopover();
    gotoSeq++;
    if (highlight) highlight.cancelMark();
    callEngine(() => engine.showPage(n));
    updatePager();
  }

  // PDF met zoom: het paginagebied mag scrollen. Vinger mag dan schuiven (pan);
  // anders blijft touch-action: none (vegen = bladeren).
  function updateScrollable() {
    if (!isPdf) return;
    const can = main.scrollWidth > main.clientWidth + 2 || main.scrollHeight > main.clientHeight + 2;
    main.classList.toggle('sv-pan', can);
  }

  // ---- popovers ----------------------------------------------------------

  function closePopover() {
    popover.hidden = true;
    popover.textContent = '';
    delete popover.dataset.kind;
    popover.setAttribute('role', 'menu');
    popover.removeAttribute('aria-label');
    moreZoomLabel = null;
  }

  function placePopover(anchor, fallbackW) {
    const r = anchor.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    popover.hidden = false;
    const pw = popover.offsetWidth || fallbackW || 240;
    const inConcertBar = concertBar.contains(anchor);
    // in de concertbalk: gecentreerd boven/onder de knop
    const left = inConcertBar ? r.left - er.left + (r.width - pw) / 2 : r.left - er.left;
    popover.style.left = Math.max(8, Math.min(left, er.width - pw - 8)) + 'px';
    // de concertbalk staat aan de andere kant dan de werkbalk
    if (el.classList.contains('toolbar-bottom') !== inConcertBar) {
      // balk onderaan: het menu klapt naar boven uit
      const ph = popover.offsetHeight || 200;
      popover.style.top = Math.max(8, r.top - er.top - ph - 4) + 'px';
    } else {
      popover.style.top = (r.bottom - er.top + 4) + 'px';
    }
  }

  function popItem(label, opts) {
    const o = opts || {};
    const b = h('button', {
      type: 'button',
      class: 'sv-pop-item' + (o.active ? ' is-active' : '') + (o.check != null ? ' sv-pop-check' : ''),
      role: o.role || 'menuitem',
      'aria-checked': o.role === 'menuitemradio' || o.role === 'menuitemcheckbox'
        ? (o.active || o.check ? 'true' : 'false') : null,
      disabled: o.disabled ? true : null,
      title: o.title || null,
      onclick: o.onclick,
    });
    if (o.check != null) {
      b.appendChild(h('span', { class: 'sv-checkbox' + (o.check ? ' is-on' : ''), html: o.check ? icon('check') : '' }));
    } else if (o.icon) {
      b.appendChild(h('span', { class: 'sv-pop-icon', html: icon(o.icon) }));
    }
    b.appendChild(h('span', { class: 'sv-pop-label', text: label }));
    return b;
  }

  // ---- concert: vorig/volgend stuk en snel wisselen -----------------------

  // Reeks waar je doorheen wisselt: het concert, of (los geopend) de delen van het werk.
  // Opeenvolgende delen van één werk tellen in een concert als één nummer ("4", deel 2 van 9).
  async function setupConcert() {
    if (typeof storage.listConcerts !== 'function') return;
    let list, index, works;
    try {
      [list, index, works] = await Promise.all([
        concertId ? storage.listConcerts() : [],
        storage.listScores(),
        typeof storage.listWorks === 'function' ? storage.listWorks() : [],
      ]);
    } catch (e) { return; }
    if (destroyed) return;
    const wm = workMap(works);
    const myWork = wm.get(scoreId) || null;
    const c = concertId ? (list || []).find((x) => x.id === concertId && x.items.includes(scoreId)) || null : null;
    let name;
    let ids;
    if (c) { name = c.name; ids = c.items; }
    else if (myWork && myWork.items.length > 1) { name = myWork.name; ids = myWork.items; }
    else return;
    const items = ids.map((id) => (index || []).find((m) => m.id === id)).filter(Boolean);
    const pos = items.findIndex((m) => m.id === scoreId);
    if (pos < 0) return;
    const prog = programme(items.map((m) => m.id), wm);
    const info = items.map((m, i) => {
      const g = prog.find((x) => x.ids.includes(m.id));
      const k = g.ids.indexOf(m.id);
      // los geopend werk: het volgnummer staat er al voor, dus de naam zonder eigen nummer
      if (!c) return { g, k, nr: String(i + 1), title: partName(m).replace(/^\d+\.\s*/, ''), short: partName(m) };
      return g.work ? { g, k, nr: g.nr + '.' + (k + 1), title: g.work.name + ' – ' + partName(m), short: partName(m) }
        : { g, k, nr: String(g.nr), title: m.title || 'Naamloos' };
    });
    const me = info[pos];
    const inRun = !c || !!me.g.work;
    concert = { id: c ? c.id : null, name, items, pos, info, sameWork: (i) => inRun && !!info[i] && info[i].g === me.g };
    const total = c ? prog.length : items.length;
    const curNr = c ? me.g.nr : pos + 1;
    const partBit = c && me.g.work ? ' · deel ' + (me.k + 1) + ' van ' + me.g.ids.length : '';
    const what = c ? 'stuk ' : 'deel ';
    nrBtn.textContent = String(curNr);
    setTitle(nrBtn, name + ': ' + what + curNr + ' van ' + total + partBit + ' — snel wisselen');
    nrBtn.hidden = false;
    // de naam: springen binnen het eigen werk (de delen van de bundel)
    const parts = inRun ? info.filter((x) => x.g === me.g).length : 0;
    concert.workName = !c ? name : (me.g.work ? me.g.work.name : '');
    titleEl.classList.toggle('is-link', parts > 1);
    if (parts > 1) {
      titleEl.setAttribute('role', 'button');
      titleEl.setAttribute('tabindex', '0');
      titleEl.setAttribute('aria-haspopup', 'menu');
    }
    setTitleTip(null);
    const fill = (b, i, isPrev) => {
      const m = items[i];
      b.textContent = '';
      b.disabled = !m;
      if (!m) return;
      const parts = [
        h('span', { class: 'sv-cnav-arrow', html: icon(isPrev ? 'prev' : 'next') }),
        h('span', { class: 'sv-cnav-nr', text: info[i].nr }),
        h('span', { class: 'sv-cnav-title', text: info[i].title }),
      ];
      b.append(...(isPrev ? parts : parts.reverse()));
      setTitle(b, (isPrev ? 'Vorige: ' : 'Volgende: ') + info[i].nr + '. ' + info[i].title);
    };
    fill(cPrev, pos - 1, true);
    fill(cNext, pos + 1, false);
    cChip.textContent = '';
    cChip.append(
      h('span', { class: 'sv-cchip-text' },
        h('span', { class: 'sv-cchip-name', text: name + ' · ' + (c ? '' : 'deel ') + curNr + ' van ' + total + partBit }),
        h('span', { class: 'sv-cdots', 'aria-hidden': 'true' },
          ...Array.from({ length: total }, (x, i) => h('span', { class: i === curNr - 1 ? 'is-cur' : (i < curNr - 1 ? 'is-done' : '') })))),
      h('span', { class: 'sv-cchip-arrow', html: icon('collapse') }));
    setTitle(cChip, 'Snel wisselen binnen ' + name);
    concertBar.hidden = settings.concertBar === false;
    el.classList.toggle('has-concertbar', !concertBar.hidden);
    updatePager();
    maybePrepare();
  }

  // Voorbij het eind (of begin) van een deel bladeren: door naar het volgende (vorige) deel
  // van hetzelfde werk. → true als er gewisseld wordt.
  function hasPart(dir) { return !!concert && concert.sameWork(concert.pos + dir); }
  // Bijna aan het eind van een deel (laatste twee pagina's): de app het volgende deel alvast
  // laten klaarzetten, zodat doorbladeren zonder wachten gaat.
  function maybePrepare() {
    if (!active || !ready || destroyed || typeof onPrepare !== 'function' || !engine) return;
    if (!hasPart(1) || isPartial()) return;
    if (!isPdf && engine.threaded === false) return; // zonder worker kan er geen tweede stuk naast
    if (engine.pageCount - engine.page > 1) return;
    const next = concert.items[concert.pos + 1];
    if (!next || next.id === askedPrepare) return;
    askedPrepare = next.id;
    try { onPrepare(next.id, concert.id); } catch (e) { console.error('[score-view] klaarzetten', e); }
  }

  function otherPart(dir) {
    if (!hasPart(dir)) return false;
    openOther(concert.items[concert.pos + dir].id, dir > 0 ? 'begin' : 'end');
    return true;
  }

  function switchTo(delta) {
    if (!concert) return;
    const m = concert.items[concert.pos + delta];
    if (m) openOther(m.id);
  }

  function openOther(id, at) {
    if (id === scoreId || typeof onSwitch !== 'function') { closePopover(); return; }
    savePos();
    flush();
    carryPlayer = !!(player && player.isOpen);
    onSwitch(id, concert ? concert.id : null, at || '');
  }

  // onlyWork: alleen de delen van het eigen werk (tik op de naam)
  function toggleSwitch(anchor, onlyWork) {
    const kind = onlyWork ? 'parts' : 'switch';
    if (!popover.hidden) {
      const was = popover.dataset.kind === kind;
      closePopover();
      if (was) return;
    }
    if (!concert) return;
    popover.dataset.kind = kind;
    popover.setAttribute('aria-label', 'Snel wisselen binnen ' + (onlyWork ? concert.workName : concert.name));
    // Een werk met delen staat als één regel in de lijst; tikken klapt de delen uit.
    const open = new Set();
    let curEl = null;
    const item = (i, nr, label, part) => {
      const m = concert.items[i];
      const cur = i === concert.pos;
      const b = h('button', {
        type: 'button', role: 'menuitemradio', 'aria-checked': cur ? 'true' : 'false',
        class: 'sv-pop-item sv-switch-item' + (part ? ' is-part' : '') + (cur ? ' is-active' : ''),
        onclick: () => openOther(m.id),
      },
      h('span', { class: 'sv-switch-nr', text: nr }),
      h('span', { class: 'sv-pop-label', text: label }),
      m.kind === 'pdf' ? h('span', { class: 'sv-switch-kind', text: 'PDF' }) : null);
      if (cur) curEl = b;
      return b;
    };
    const fill = () => {
      popover.textContent = '';
      curEl = null;
      if (onlyWork) {
        const mineG = concert.info[concert.pos].g;
        popover.append(h('div', { class: 'sv-pop-title sv-switch-title', text: concert.workName }));
        concert.items.forEach((x, j) => {
          const inf = concert.info[j];
          if (inf.g !== mineG) return;
          popover.append(item(j, String(inf.k + 1), (inf.short || inf.title).replace(/^\d+\.\s*/, ''), false));
        });
        return;
      }
      popover.append(h('div', { class: 'sv-pop-title sv-switch-title', text: concert.name }));
      const seen = new Set();
      concert.items.forEach((m, i) => {
        const inf = concert.info[i];
        const g = inf.g;
        if (!concert.id || !g.work) { popover.append(item(i, inf.nr, inf.title, false)); return; }
        if (seen.has(g)) return;
        seen.add(g);
        const mine = concert.info[concert.pos].g === g;
        const isOpen = open.has(g);
        const head = h('button', {
          type: 'button', 'aria-expanded': String(isOpen),
          class: 'sv-pop-item sv-switch-item sv-switch-work' + (isOpen ? ' is-open' : '') + (mine && !isOpen ? ' is-active' : ''),
          onclick: () => { if (isOpen) open.delete(g); else open.add(g); fill(); placePopover(anchor, 360); },
        },
        h('span', { class: 'sv-switch-nr', text: String(g.nr) }),
        h('span', { class: 'sv-pop-label', text: g.work.name }),
        h('span', { class: 'sv-switch-kind', text: mine ? 'deel ' + (concert.info[concert.pos].k + 1) + ' van ' + g.ids.length : g.ids.length + ' delen' }),
        h('span', { class: 'sv-switch-fold', html: icon('next') }));
        if (mine && !isOpen) curEl = head;
        popover.append(head);
        if (isOpen) {
          concert.items.forEach((x, j) => {
            if (concert.info[j].g === g) popover.append(item(j, String(concert.info[j].k + 1), concert.info[j].short.replace(/^\d+\.\s*/, ''), true));
          });
        }
      });
    };
    fill();
    placePopover(anchor, 360);
    if (curEl) { try { curEl.scrollIntoView({ block: 'center' }); curEl.focus(); } catch (e) { /* niet kritiek */ } }
  }

  // ---- partijmenu --------------------------------------------------------

  function togglePartMenu() {
    if (!popover.hidden) {
      const wasPart = popover.dataset.kind === 'part';
      closePopover();
      if (wasPart) return;
    }
    if (!highlight || !engine || isPdf) return;
    popover.dataset.kind = 'part';
    renderPartMenu();
    placePopover(partBtn, 260);
  }

  function renderPartMenu() {
    if (!highlight || !engine) return;
    const scrollTop = popover.scrollTop;
    popover.textContent = '';
    const parts = getParts();
    const hidden = currentHidden();
    const staves = getStaves().filter((s) => !(s.partId && hidden.has(s.partId)));
    const my = highlight.myPart;

    popover.append(h('div', { class: 'sv-pop-title', text: 'Mijn partij' }));
    const pick = (n) => {
      highlight.setMyPart(n);
      shareMyPart(n);
      if (player) Promise.resolve(player.update(true)).catch((e) => console.error(e));
      if (n != null && !highlight.dimOthers) highlight.setDimOthers(true);
      updatePartBtn();
      closePopover();
    };
    for (const s of staves) {
      popover.append(popItem(s.label, {
        role: 'menuitemradio',
        active: s.staff === my,
        onclick: () => pick(s.staff),
      }));
    }
    popover.append(popItem('Geen (alles gelijk)', {
      role: 'menuitemradio',
      active: my == null,
      onclick: () => pick(null),
    }));
    popover.append(h('hr'));
    // Hoe de eigen partij opvalt: uit geldt voor dit stuk, dimmen of markeren voor alle stukken.
    popover.append(h('div', { class: 'sv-pop-title', text: 'Laten opvallen' }));
    const style = highlight.dimOthers ? myPartStyle(settings) : 'uit';
    const setStyle = (v) => {
      if (v === 'uit') highlight.setDimOthers(false);
      else {
        if (settings.myPartStyle !== v) {
          settings.myPartStyle = v;
          storage.saveSettings({ myPartStyle: v }).catch((e) => console.error(e));
        }
        if (highlight.dimOthers) highlight.render(); else highlight.setDimOthers(true);
      }
      updatePartBtn();
      renderPartMenu();
    };
    for (const [v, text] of [['uit', 'Niet'], ['dim', 'Andere partijen dimmen'], ['mark', 'Mijn partij markeren']]) {
      popover.append(popItem(text, { role: 'menuitemradio', active: style === v, onclick: () => setStyle(v) }));
    }
    const cur = staves.find((s) => s.staff === my);
    if (cur && cur.label !== settings.myVoice) {
      popover.append(popItem('“' + cur.label + '” onthouden als mijn stem', {
        onclick: () => {
          settings.myVoice = cur.label;
          storage.saveSettings({ myVoice: cur.label }).catch((e) => console.error(e));
          closePopover();
        },
      }));
    }

    if (engine.canHideParts && parts.length > 1) {
      popover.append(h('hr'));
      const n = hidden.size;
      popover.append(popItem('Partijen tonen/verbergen…' + (n ? ' (' + n + ' verborgen)' : ''), {
        icon: 'part',
        title: 'Kies welke partijen in de partituur staan',
        onclick: () => openPartsDialog(),
      }));
    }
    popover.scrollTop = scrollTop;
  }

  // ---- venster "Partijen tonen/verbergen" ---------------------------------
  //
  // Vinkjes zetten doet niets; pas "Toepassen" laadt het stuk één keer opnieuw.
  // Annuleren, Escape of tikken naast het venster gooit de keuze weg.

  function closePartsDialog() {
    if (!partsDlg) return;
    const d = partsDlg;
    partsDlg = null;
    if (d.el.parentNode) d.el.parentNode.removeChild(d.el);
    try { if (d.returnFocus && d.returnFocus.isConnected) d.returnFocus.focus(); } catch (e) { /* niet kritiek */ }
    updateBgNote();
  }

  function openPartsDialog() {
    closePopover();
    if (!engine || isPdf || !ready || !engine.canHideParts) return;
    closePartsDialog();
    const parts = getParts().filter((p) => p.id);
    if (parts.length < 2) return;
    const initial = currentHidden();
    let hidden = new Set(initial);
    let busy = false;

    const titleId = 'sv-dlg-title-' + Math.random().toString(36).slice(2, 8);
    const title = h('h2', { class: 'sv-dlg-title', id: titleId, text: 'Partijen tonen' });
    const count = h('span', { class: 'sv-dlg-count' });
    const msg = h('div', { class: 'sv-dlg-msg', role: 'status', 'aria-live': 'polite', hidden: true });
    const list = h('div', { class: 'sv-dlg-list', role: 'group', 'aria-labelledby': titleId });

    const rows = parts.map((p) => {
      const box = h('span', { class: 'sv-checkbox' });
      const row = h('button', {
        type: 'button',
        class: 'sv-dlg-row',
        role: 'checkbox',
        'aria-checked': 'true',
      }, box, h('span', { class: 'sv-pop-label', text: p.label }));
      row.addEventListener('click', () => {
        if (busy) return;
        if (hidden.has(p.id)) hidden.delete(p.id);
        else hidden.add(p.id);
        setMsg('');
        refresh();
      });
      list.appendChild(row);
      return { p, row, box };
    });

    const allBtn = btn('Alles', 'Alle partijen aanvinken', () => {
      if (busy) return;
      hidden = new Set();
      setMsg('');
      refresh();
    }, 'sv-pop-btn');
    const choirBtn = btn('Alleen koor', 'Alleen de zangstemmen aanvinken (instrumenten uit)', () => {
      if (busy) return;
      const hide = new Set(parts.filter((p) => classifyPart(p.label) === 'instrument').map((p) => p.id));
      if (hide.size >= parts.length) {
        setMsg('Er zijn geen zangstemmen herkend; de vinkjes blijven zoals ze waren.', 'error');
        return;
      }
      hidden = hide;
      setMsg('');
      refresh();
    }, 'sv-pop-btn');
    const cancelBtn = btn('Annuleren', 'Sluiten zonder iets te wijzigen', () => cancel());
    const applyBtn = btn('Toepassen', 'Deze partijen tonen', () => apply(), 'sv-primary');

    const panel = h('div', {
      class: 'sv-dialog',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': titleId,
    },
      h('div', { class: 'sv-dlg-head' }, title, count),
      h('div', { class: 'sv-dlg-quick' }, allBtn, choirBtn),
      list,
      msg,
      h('div', { class: 'sv-dlg-foot' }, cancelBtn, applyBtn),
    );
    const backdrop = h('div', { class: 'sv-dialog-backdrop', 'data-ink-ignore': '' }, panel);
    // tik naast het venster = annuleren
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) cancel();
    });
    // niet doorgeven aan de bladergebaren eronder
    backdrop.addEventListener('pointerdown', (e) => e.stopPropagation());

    function setMsg(text, kind) {
      msg.textContent = '';
      msg.classList.toggle('is-error', kind === 'error');
      msg.classList.toggle('is-busy', kind === 'busy');
      if (!text) { msg.hidden = true; return; }
      if (kind === 'busy') msg.append(h('span', { class: 'sv-bgnote-spin', 'aria-hidden': 'true' }));
      msg.append(h('span', { text }));
      msg.hidden = false;
    }

    function changed() {
      return !sameIds(hidden, initial);
    }

    function refresh() {
      const shown = parts.length - hidden.size;
      for (const r of rows) {
        const on = !hidden.has(r.p.id);
        r.box.classList.toggle('is-on', on);
        r.box.innerHTML = on ? icon('check') : '';
        r.row.setAttribute('aria-checked', on ? 'true' : 'false');
        r.row.disabled = busy;
        setTitle(r.row, on ? r.p.label + ' verbergen' : r.p.label + ' tonen');
      }
      count.textContent = shown + ' van ' + parts.length;
      allBtn.disabled = busy || hidden.size === 0;
      choirBtn.disabled = busy;
      cancelBtn.disabled = busy;
      applyBtn.disabled = busy || shown < 1 || !changed();
      if (!busy && shown < 1) setMsg('Vink minstens één partij aan.');
      else if (!busy && msg.textContent === 'Vink minstens één partij aan.') setMsg('');
    }

    function cancel() {
      if (busy) return;
      closePartsDialog();
    }

    async function apply() {
      if (busy || !changed() || hidden.size >= parts.length) return;
      const want = new Set(hidden);
      busy = true;
      refresh();
      setMsg('Partijen bijwerken…', 'busy');
      if (highlight) highlight.cancelMark();
      try {
        await engine.setHiddenParts(Array.from(want));
      } catch (e) {
        console.error('[score-view] partijen verbergen mislukt', e);
        if (destroyed || partsDlg !== dlg) return;
        busy = false;
        refresh();
        setMsg('De partijen konden niet worden bijgewerkt. ' + (e && e.message ? e.message : ''), 'error');
        return;
      }
      if (destroyed) return;
      afterHiddenChange();
      busy = false;
      if (partsDlg === dlg) closePartsDialog();
    }

    const dlg = {
      el: backdrop,
      get busy() { return busy; },
      cancel,
      returnFocus: document.activeElement,
    };
    partsDlg = dlg;
    el.appendChild(backdrop);
    refresh();
    try { (rows[0] ? rows[0].row : applyBtn).focus(); } catch (e) { /* niet kritiek */ }
  }

  function sameIds(a, b) {
    if (a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
  }

  // Na het wijzigen van de zichtbare partijen: mijn partij, opslaan, werkbalk.
  function afterHiddenChange() {
    const now = Array.isArray(engine.hiddenParts) ? engine.hiddenParts : [];
    // Mijn partij is verborgen: dan geen eigen partij meer (bestaand gedrag).
    if (highlight && doc && doc.myPart != null) {
      const st = getStaves().find((s) => s.staff === doc.myPart);
      if (st && st.hidden) highlight.setMyPart(null);
    }
    if (doc) {
      const before = JSON.stringify(doc.hiddenParts || []);
      if (now.length) doc.hiddenParts = now.slice();
      else delete doc.hiddenParts;
      if (JSON.stringify(doc.hiddenParts || []) !== before) markDirty();
    }
    updatePager();
    updatePartBtn();
  }

  // ---- menu "meer" (smalle schermen: zoom en thema) -----------------------

  function toggleMoreMenu() {
    if (!popover.hidden) {
      const was = popover.dataset.kind === 'more';
      closePopover();
      if (was) return;
    }
    popover.dataset.kind = 'more';
    renderMoreMenu();
    placePopover(moreBtn, 230);
  }

  function renderMoreMenu() {
    popover.textContent = '';
    popover.append(h('div', { class: 'sv-pop-title', text: 'Zoom' }));
    const zOut = ibtn('zoomOut', 'Kleiner', () => stepZoom(-1));
    zOut.dataset.zoom = '-1';
    const zIn = ibtn('zoomIn', 'Groter', () => stepZoom(1));
    zIn.dataset.zoom = '1';
    moreZoomLabel = h('span', { class: 'sv-zoomlabel', text: Math.round(zoom * 100) + '%' });
    popover.append(h('div', { class: 'sv-pop-row sv-pop-zoom' }, zOut, moreZoomLabel, zIn));
    popover.append(h('hr'));
    popover.append(h('div', { class: 'sv-pop-title', text: 'Thema' }));
    for (const t of THEMES) {
      popover.append(popItem(THEME_LABEL[t], {
        role: 'menuitemradio',
        active: t === theme,
        icon: THEME_ICON[t],
        onclick: () => {
          setTheme(t);
          renderMoreMenu();
        },
      }));
    }
    // Schermstand (alleen in de Android-app)
    if (canOrient) {
      const cur = settings.orientation === 'staand' || settings.orientation === 'liggend' ? settings.orientation : 'auto';
      popover.append(h('hr'));
      popover.append(h('div', { class: 'sv-pop-title', text: 'Schermstand' }));
      for (const [v, label] of [['staand', 'Staand'], ['liggend', 'Liggend'], ['auto', 'Automatisch']]) {
        popover.append(popItem(label, {
          role: 'menuitemradio',
          active: v === cur,
          onclick: () => {
            settings.orientation = v;
            try { window.KoorbladBridge.setOrientation(v); } catch (e) { console.error(e); }
            storage.saveSettings({ orientation: v }).catch((e) => console.error(e));
            closePopover();
          },
        }));
      }
    }
    updateZoomLabel();
  }

  function onDocPointerDown(e) {
    if (popover.hidden) return;
    if (popover.contains(e.target) || partBtn.contains(e.target) || pageLabel.contains(e.target) ||
        moreBtn.contains(e.target) || nrBtn.contains(e.target) || cChip.contains(e.target) || titleEl.contains(e.target)) return;
    closePopover();
  }
  document.addEventListener('pointerdown', onDocPointerDown, true);

  // Kiest de gebruiker een tekengereedschap, dan stopt het markeren.
  // Een gereedschapsknop beëindigt ook de tekenmodus; ongedaan maken niet.
  inkTools.addEventListener('click', (e) => {
    if (highlight && highlight.markMode) setMarkMode(false);
    if (symbols && symbols.active && e.target && e.target.closest && e.target.closest('.ink-tool')) {
      symbols.setActive(false);
    }
    closePopover();
  }, true);

  // ---- gebaren -----------------------------------------------------------

  main.addEventListener('pointerdown', (e) => {
    if (!ready || e.defaultPrevented) return;
    if (!e.isPrimary) {
      // tweede vinger: lopend gebaar afbreken
      if (gesture && gesture.kind === 'mark' && highlight) highlight.cancelMark();
      gesture = null;
      return;
    }
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    closePopover();
    // Markeren met de vinger uitgezet: de vinger bladert dan gewoon.
    const fingerOff = e.pointerType === 'touch' && settings.fingerEdits === false;
    if (highlight && highlight.markMode && !fingerOff && highlight.beginMark(e.clientX, e.clientY)) {
      gesture = { kind: 'mark', id: e.pointerId };
      try { main.setPointerCapture(e.pointerId); } catch (err) { /* niet kritiek */ }
      e.preventDefault();
      return;
    }
    // De pen is op de muziek nooit een vinger: niet bladeren en de balk niet tonen/verbergen.
    // (Schrijven, gummen, tekens en markeren lopen via hun eigen lagen; knoppen in de balk
    // reageren wel gewoon op de pen.)
    if (e.pointerType === 'pen') {
      gesture = null;
      return;
    }
    // De pen zweeft boven het scherm: een aanraking is dan de hand, niet bladeren.
    if (e.pointerType === 'touch' && ink && ink.penNear) {
      gesture = null;
      return;
    }
    gesture = {
      kind: 'nav',
      id: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      t0: performance.now(),
      sx: main.scrollLeft,
      sy: main.scrollTop,
    };
    // Afspeelbalk open: lang drukken op een maat springt daarheen (kort tikken blijft bladeren).
    clearTimeout(holdTimer);
    if (player && player.isOpen) {
      const g = gesture;
      holdTimer = setTimeout(() => {
        if (gesture !== g || !player || !player.isOpen) return;
        if (Math.abs(main.scrollLeft - g.sx) > 2 || Math.abs(main.scrollTop - g.sy) > 2) return;
        if (player.seekAt(g.x0, g.y0)) gesture = null; // loslaten doet daarna niets meer
      }, 450);
    }
  });

  main.addEventListener('pointermove', (e) => {
    if (!gesture || e.pointerId !== gesture.id) return;
    if (gesture.kind === 'mark' && highlight) {
      highlight.moveMark(e.clientX, e.clientY);
      e.preventDefault();
    } else if (gesture.kind === 'nav' && (Math.abs(e.clientX - gesture.x0) > 12 || Math.abs(e.clientY - gesture.y0) > 12)) {
      clearTimeout(holdTimer); // vegen: geen lang drukken
    }
  });

  function endGesture(e, cancelled) {
    clearTimeout(holdTimer);
    if (!gesture || e.pointerId !== gesture.id) return;
    const g = gesture;
    gesture = null;
    if (g.kind === 'mark') {
      if (!highlight) return;
      if (cancelled) highlight.cancelMark();
      else highlight.endMark();
      return;
    }
    if (cancelled || e.defaultPrevented) return;
    // Er is gescrold (ingezoomde PDF): geen bladergebaar.
    if (Math.abs(main.scrollLeft - g.sx) > 2 || Math.abs(main.scrollTop - g.sy) > 2) return;
    const dx = e.clientX - g.x0;
    const dy = e.clientY - g.y0;
    const dt = performance.now() - g.t0;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);
    const panning = main.classList.contains('sv-pan');
    if (!panning && adx > 50 && adx > ady * 1.5 && dt < 1000) {
      turn(dx < 0 ? 1 : -1);
      return;
    }
    if (adx < 12 && ady < 12 && dt < 600) {
      const r = main.getBoundingClientRect();
      const fx = (e.clientX - r.left) / Math.max(1, r.width);
      if (fx < 0.3) turn(-1);
      else if (fx > 0.7) turn(1);
      else setToolbar(el.classList.contains('toolbar-hidden'));
    }
  }
  main.addEventListener('pointerup', (e) => endGesture(e, false));
  main.addEventListener('pointercancel', (e) => endGesture(e, true));
  main.addEventListener('contextmenu', (e) => e.preventDefault());

  function onKey(e) {
    if (!ready || destroyed || !active) return;
    // De toets waarmee naar dit (klaargezette) deel gebladerd werd, bladert hier niet nog eens.
    if (activatedAt && e.timeStamp && e.timeStamp <= activatedAt) return;
    if (partsDlg) {
      // venster open: alleen Escape (annuleren); de rest is voor de knoppen in het venster
      if (e.key === 'Escape') {
        e.preventDefault();
        partsDlg.cancel();
      }
      return;
    }
    if (isTypingTarget(e.target)) return;
    if (e.key === ' ' && e.target && (e.target.tagName || '').toLowerCase() === 'button') return;
    if (e.ctrlKey || e.metaKey) {
      const k = e.key.toLowerCase();
      if (ink && k === 'z' && !e.shiftKey) { ink.undo(); e.preventDefault(); }
      else if (ink && (k === 'y' || (k === 'z' && e.shiftKey))) { ink.redo(); e.preventDefault(); }
      else if (k === 'g' && !e.altKey) { openGoto(); e.preventDefault(); }
      return;
    }
    switch (e.key) {
      case 'g':
      case 'G':
        if (e.altKey) return;
        openGoto();
        break;
      case 'Delete':
      case 'Backspace':
        if (symbols && symbols.active && symbols.hasSelection) symbols.deleteSelected();
        else return;
        break;
      case 'ArrowUp':
      case 'ArrowDown':
        // geselecteerde noot: halve toon omhoog/omlaag; anders bladeren
        if (noteEdit && noteEdit.active && noteEdit.hasSelection) {
          noteEdit.step(e.key === 'ArrowUp' ? 1 : -1);
          break;
        }
        turn(e.key === 'ArrowUp' ? -1 : 1);
        break;
      case 'ArrowRight':
      case 'PageDown':
      case ' ':
        turn(1);
        break;
      case 'ArrowLeft':
      case 'PageUp':
        turn(-1);
        break;
      case 'Home':
        if (isPartial() && typeof engine.showMeasure === 'function') {
          gotoSeq++;
          callEngine(() => engine.showMeasure(0));
          updatePager();
        } else {
          gotoPage(1);
        }
        break;
      case 'End':
        // tijdens de voorvertoning: laatste pagina zodra het hele stuk er is
        gotoPage(isPartial() ? Infinity : engine.pageCount);
        break;
      case 'Escape':
        if (!popover.hidden) closePopover();
        else if (highlight && highlight.markMode) setMarkMode(false);
        else if (symbols && symbols.active) symbols.escape();
        else if (noteEdit && noteEdit.active) noteEdit.escape();
        else if (lyricEdit && lyricEdit.active) lyricEdit.escape();
        else if (ink && ink.tool) ink.setTool(null);
        else return;
        break;
      default:
        return;
    }
    e.preventDefault();
  }
  document.addEventListener('keydown', onKey);

  // ---- terug / opruimen --------------------------------------------------

  // De afspeelbalk van het vorige stuk overnemen (zie carryPlayer).
  function openCarriedPlayer() {
    if (!carryPlayer) return;
    carryPlayer = false;
    if (isPdf || playBtn.hidden || playerLoading || (player && player.isOpen)) return;
    togglePlayer();
  }

  function goBack() {
    carryPlayer = false;
    flush();
    if (typeof onBack === 'function') onBack();
  }

  function onPageRendered() {
    if (player) player.onPageRendered();
    // Oplichtende maat na herindelen (bijv. toetsenbord verdwijnt) opnieuw plaatsen.
    if (flashEl) {
      const left = flashUntil - Date.now();
      if (left > 150) flashMeasure(flashIndex, left);
      else clearFlash();
    }
    if (isPdf && engine) {
      if (engine.page !== lastPage) {
        main.scrollTop = 0;
        main.scrollLeft = 0;
      }
      lastPage = engine.page;
      updateScrollable();
    }
    updatePager();
    maybePrepare();
    if (trackPos) {
      clearTimeout(posTimer);
      posTimer = setTimeout(savePos, 800);
    }
  }

  // ---- laden -------------------------------------------------------------

  async function findMeta() {
    try {
      const list = await storage.listScores();
      return Array.isArray(list) ? list.find((m) => m && m.id === scoreId) || null : null;
    } catch (e) {
      console.error('[score-view] lijst niet te lezen', e);
      return null;
    }
  }

  async function makePdfEngine() {
    let mod;
    try {
      mod = await import('./pdf-engine.js');
    } catch (e) {
      const err = new Error('PDF-weergave is nog niet beschikbaar in deze versie van de app. (' +
        (e && e.message ? e.message : e) + ')');
      err.pdfMissing = true;
      throw err;
    }
    if (!mod || typeof mod.createPdfEngine !== 'function') {
      const err = new Error('PDF-weergave is nog niet beschikbaar (createPdfEngine ontbreekt).');
      err.pdfMissing = true;
      throw err;
    }
    return mod.createPdfEngine(stage);
  }

  // "Laatst geopend" bijwerken (en de titel uit de verse meta overnemen).
  function touchMeta() {
    storage.updateMeta(scoreId, concertId ? { lastOpenedAt: Date.now(), lastConcert: concertId } : { lastOpenedAt: Date.now() })
      .then((m) => {
        if (!destroyed && m) {
          titleEl.textContent = m.title || '';
          setTitleTip([m.title, m.composer].filter(Boolean).join(' — '));
        }
      })
      .catch((e) => console.error('[score-view] updateMeta mislukt', e));
  }

  showLoading('Partituur laden…');

  (async () => {
    try {
      const meta = await findMeta();
      if (destroyed) return;
      isPdf = !!(meta && meta.kind === 'pdf');
      if (meta) {
        titleEl.textContent = meta.title || '';
        setTitleTip([meta.title, meta.composer].filter(Boolean).join(' — '));
      }
      if (isPdf) {
        el.classList.add('sv-pdf');
        partBtn.hidden = true;
        markBtn.hidden = true;
        noteBtn.hidden = true;
        lyricBtn.hidden = true;
        setTitle(pageLabel, 'Ga naar pagina (G)');
      }

      let dataP;
      if (isPdf) {
        dataP = typeof storage.getScoreData === 'function'
          ? storage.getScoreData(scoreId)
          : Promise.reject(new Error('Deze versie van de opslag kan geen PDF lezen.'));
      } else {
        dataP = storage.getScoreXml(scoreId);
      }
      const [data, ann, st] = await Promise.all([
        dataP,
        storage.loadAnnotations(scoreId).catch((e) => {
          console.error('[score-view] aantekeningen niet te laden', e);
          return null;
        }),
        storage.getSettings().catch(() => null),
      ]);
      if (destroyed) return;
      if (st) settings = Object.assign(settings, st);
      applyTheme(settings.theme);
      // Instellingen: sterkte van het dimmen (dekking) en plek van de werkbalk.
      const dimLevel = Number(settings.dimLevel);
      if (dimLevel >= 0.2 && dimLevel <= 1) el.style.setProperty('--sv-dim', String(dimLevel));
      el.classList.toggle('toolbar-bottom', settings.toolbarPos === 'onder');
      setFixed(settings.toolbarFixed === true);
      playBtn.hidden = isPdf || settings.audio === false;
      // PDF heeft een eigen zoom: 100% = hele pagina passend.
      // Elk stuk onthoudt zijn eigen zoom; anders de algemene beginwaarde.
      zoom = ZOOM_STEPS[nearestZoomIndex(Number(meta && meta.zoom) || Number(isPdf ? settings.pdfZoom : settings.zoom) || 1)];
      scorePitch = Number(meta && meta.pitch) || 0;
      loadWork();
      updateZoomLabel();

      setupConcert();
      if (active) touchMeta(); // een klaargezet stuk telt pas als geopend bij activate()

      if (!data || (isPdf ? !(data.length || data.byteLength) : !String(data).trim())) {
        throw new Error('Het bestand is leeg of niet gevonden.');
      }

      // Laatst bekeken plek van dit stuk (0 = begin).
      // Doorgebladerd vanuit een ander deel van hetzelfde werk: aan het begin of het eind openen.
      const startPos = startAt === 'begin' ? 0
        : startAt === 'end' ? Math.max(0, (Number(meta && meta.measures) || 1) - 1)
        : Math.max(0, Math.round(Number(meta && meta.lastMeasure) || 0));
      savedPos = startPos;

      doc = ann && typeof ann === 'object' ? ann : {};
      if (doc.version == null) doc.version = 1;
      if (!Array.isArray(doc.groups)) doc.groups = [];
      if (!Array.isArray(doc.measureMarks)) doc.measureMarks = [];
      if (typeof doc.dimOthers !== 'boolean') doc.dimOthers = true;
      if (!ann) doc.myPart = undefined; // highlight kiest dan op basis van settings.myVoice
      // Eenmalige migratie naar unieke id's + tijdstempels; daarna momentopname bewaren.
      let migrated = false;
      try { migrated = ensureIds(doc); } catch (e) { console.error('[score-view] ensureIds', e); }
      lastSaved = JSON.parse(JSON.stringify(doc));
      if (migrated && ann) markDirty();
      const savedHidden = Array.isArray(doc.hiddenParts) ? doc.hiddenParts.filter((x) => typeof x === 'string') : [];

      if (isPdf) {
        showLoading('PDF openen…');
        engine = await makePdfEngine();
      } else {
        showLoading('Zetmachine starten…');
        engine = await createEngine(stage);
      }
      if (destroyed) { try { engine.destroy(); } catch (e) { /* negeren */ } return; }
      if (!active && !isPdf && engine.threaded === false) throw new Error('Klaarzetten kan niet zonder worker.');
      lastSize = availableSize();
      callEngine(() => engine.setLayout({ width: lastSize.w, height: lastSize.h, zoom, condense: settings.hideEmptyStaves !== false, overlap: overlapOf(settings) }));

      showLoading(isPdf ? 'Pagina’s voorbereiden…' : 'Partituur zetten…');
      if (isPdf) await engine.load(data);
      else {
        await engine.load(data, {
          hiddenParts: savedHidden,
          noteEdits: Array.isArray(doc.noteEdits) ? doc.noteEdits : [],
          lyricEdits: Array.isArray(doc.lyricEdits) ? doc.lyricEdits : [],
          startMeasure: startPos,
          cacheId: scoreId,
        });
      }
      if (destroyed) return;

      if (!isPdf) {
        // Wat de engine echt verbergt (onbekende id's vallen weg).
        const real = Array.isArray(engine.hiddenParts) ? engine.hiddenParts : [];
        if (real.length) doc.hiddenParts = real.slice();
        else if (doc.hiddenParts) delete doc.hiddenParts;
        highlight = createHighlight({ engine, stage, annotations: doc, settings, onChange: markDirty });
        // Mijn partij mag niet verborgen zijn.
        if (doc.myPart != null && getStaves().some((s) => s.staff === doc.myPart && s.hidden)) {
          highlight.setMyPart(null);
        }
        if (workLoading) { await workLoading; if (destroyed) return; }
        applyWorkVoice();
      }
      try {
        ink = createInk({ stage, engine, annotations: doc, settings, onChange: markDirty });
        refreshPenAuto();
        mountInkToolbar(inkTools, ink, { compact: true, optionsEl: inkOpts });
      } catch (e) {
        console.error('[score-view] penlaag niet beschikbaar', e);
        ink = null;
      }
      try {
        if (!Array.isArray(doc.symbols)) doc.symbols = [];
        symbols = createSymbols({ stage, engine, annotations: doc, ink, onChange: markDirty, settings });
        mountSymbolPalette(symPanel, symbols);
        symbols.subscribe(updateSymBtn);
        symBtn.disabled = false;
        // Kiest de gebruiker een pengereedschap, dan stopt de tekenmodus.
        if (ink) {
          ink.subscribe((s) => {
            if (s && s.tool && symbols && symbols.active) symbols.setActive(false);
          });
        }
      } catch (e) {
        console.error('[score-view] tekenlaag niet beschikbaar', e);
        symbols = null;
        symBtn.hidden = true;
      }
      if (!isPdf) {
        try {
          noteEdit = createNoteEdit({ stage, engine, annotations: doc, ink, onChange: markDirty, settings });
          noteEdit.subscribe(updateNoteBtn);
          noteBtn.disabled = false;
          // Kiest de gebruiker een pengereedschap, dan stopt het wijzigen van noten.
          if (ink) {
            ink.subscribe((s) => {
              if (s && s.tool && noteEdit && noteEdit.active) noteEdit.setActive(false);
            });
          }
        } catch (e) {
          console.error('[score-view] noot wijzigen niet beschikbaar', e);
          noteEdit = null;
          noteBtn.hidden = true;
        }
      }
      if (!isPdf) {
        try {
          lyricEdit = createLyricEdit({ stage, engine, annotations: doc, ink, onChange: markDirty, settings, bar: lyricbar, onDone: () => setLyricMode(false) });
          lyricEdit.subscribe(updateLyricBtn);
          // Alleen als de tekst in het bestand terug te vinden is (MusicXML per partij).
          lyricBtn.hidden = !lyricEdit.available;
          lyricBtn.disabled = false;
          if (ink) {
            ink.subscribe((s) => {
              if (s && s.tool && lyricEdit && lyricEdit.active) lyricEdit.setActive(false);
            });
          }
        } catch (e) {
          console.error('[score-view] tekst wijzigen niet beschikbaar', e);
          lyricEdit = null;
          lyricBtn.hidden = true;
        }
      }
      engine.on('pagerendered', onPageRendered);
      engine.on('layout', onPageRendered);
      if (!isPdf) engine.on('layout', onLayoutForPlayer);
      if (!isPdf) engine.on('progress', onProgress);

      ready = true;
      hideStatus();
      // maat kan na het verbergen van de status nog verschoven zijn
      const s = availableSize();
      if (Math.abs(s.w - lastSize.w) >= 3 || Math.abs(s.h - lastSize.h) >= 3) {
        lastSize = s;
        callEngine(() => engine.setLayout({ width: s.w, height: s.h, zoom }));
      }
      if (active) openCarriedPlayer();
      // Openen op de laatst bekeken plek; daarna pas de plek gaan bijhouden.
      try {
        if (isPdf && startAt === 'end') await engine.showPage(engine.pageCount || 1);
        else if (startPos > 0 && isPdf) await engine.showPage(Math.min(engine.pageCount || 1, startPos + 1));
        else if (startPos > 0 && typeof engine.showMeasure === 'function') await engine.showMeasure(startPos);
        else await engine.showPage(1);
      } catch (e) {
        console.error('[score-view] laatste plek niet te tonen', e);
        callEngine(() => engine.showPage(1));
      }
      if (destroyed) return;
      trackPos = active;
      updatePager();
      updatePartBtn();
      updateMarkbar();
      maybePrepare();
    } catch (e) {
      if (destroyed) return;
      if (!active) { failed = true; console.warn('[score-view] klaarzetten mislukt', e); return; }
      if (e && e.pdfMissing) showError(e, 'PDF kan nog niet worden weergegeven', 'Deze versie van Koormap kan PDF-bestanden nog niet tonen.');
      else showError(e);
    }
  })();

  return {
    scoreId,
    /** Slaat openstaande aantekeningen op; de belofte is klaar als ze op schijf staan. */
    flush() { return destroyed ? saving : flush(); },
    /**
     * Een klaargezet scherm in beeld brengen. → false als het niet bruikbaar is (de app
     * opent het stuk dan op de gewone manier).
     */
    activate() {
      if (destroyed || failed) return false;
      if (!isPdf && engine && engine.threaded === false) return false;
      if (active) return true;
      active = true;
      activatedAt = performance.now();
      window.__koorbladPenClick = onPenClick;
      touchMeta();
      // De bundelinstellingen kunnen in het vorige deel veranderd zijn.
      loadWork().then(() => { if (!destroyed) { applyWorkVoice(); if (player) Promise.resolve(player.update(false)).catch((e) => console.error(e)); } });
      // Het thema kan intussen gewisseld zijn.
      storage.getSettings().then((s) => { if (!destroyed && s && s.theme !== theme) applyTheme(s.theme); }).catch(() => {});
      if (ready) {
        trackPos = true;
        updatePager();
        maybePrepare();
        openCarriedPlayer();
      }
      return true;
    },
    unmount() {
      if (destroyed) return;
      savePos();
      trackPos = false;
      flush();
      destroyed = true;
      if (window.__koorbladPenClick === onPenClick) window.__koorbladPenClick = null;
      clearTimeout(hintTimer);
      ready = false;
      clearTimeout(resizeTimer);
      clearTimeout(zoomTimer);
      clearTimeout(noteTimer);
      if (partsDlg) {
        const d = partsDlg;
        partsDlg = null;
        if (d.el.parentNode) d.el.parentNode.removeChild(d.el);
      }
      if (ro) ro.disconnect();
      if (fixedRo) fixedRo.disconnect();
      window.removeEventListener('resize', onWinResize);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      document.removeEventListener('keydown', onKey);
      clearFlash();
      try { if (player) player.destroy(); } catch (e) { console.error(e); }
      player = null;
      try { if (noteEdit) noteEdit.destroy(); } catch (e) { console.error(e); }
      try { if (lyricEdit) lyricEdit.destroy(); } catch (e) { console.error(e); }
      try { if (symbols) symbols.destroy(); } catch (e) { console.error(e); }
      try { if (ink) ink.destroy(); } catch (e) { console.error(e); }
      try { if (highlight) highlight.destroy(); } catch (e) { console.error(e); }
      try {
        if (engine) {
          engine.off('pagerendered', onPageRendered);
          engine.off('layout', onPageRendered);
          engine.off('layout', onLayoutForPlayer);
          engine.off('progress', onProgress);
          engine.destroy();
        }
      } catch (e) { console.error(e); }
      if (el.parentNode) el.parentNode.removeChild(el);
    },
  };
}
