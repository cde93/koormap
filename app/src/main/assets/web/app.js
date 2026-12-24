import { storage } from './js/storage.js';
import { mountLibrary } from './js/library.js';
import { driveSync } from './js/drive-sync.js';
import { initPenTips } from './js/pen-tips.js';

const root = document.getElementById('app');
const THEMES = ['licht', 'donker', 'sepia'];
let current = null; // { unmount() }
let lastKeepOn = null;

function applyTheme(theme) {
  const html = document.documentElement;
  const t = THEMES.includes(theme) ? theme : 'licht';
  for (const n of THEMES) html.classList.toggle('theme-' + n, n === t);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    const bg = getComputedStyle(html).getPropertyValue('--bg').trim();
    if (bg) meta.setAttribute('content', bg);
  }
}

let lastOrient = null;
function applySettings(s) {
  applyTheme(s.theme);
  const orient = s.orientation === 'staand' || s.orientation === 'liggend' ? s.orientation : 'auto';
  if (orient !== lastOrient) {
    lastOrient = orient;
    try {
      if (window.KoorbladBridge && window.KoorbladBridge.setOrientation) window.KoorbladBridge.setOrientation(orient);
    } catch (e) { console.error(e); }
  }
  const on = !!s.keepScreenOn;
  if (on !== lastKeepOn) {
    lastKeepOn = on;
    try {
      if (window.KoorbladBridge) window.KoorbladBridge.setKeepScreenOn(on);
    } catch (e) { console.error(e); }
  }
}

// ---------- automatisch synchroniseren (js/drive-sync.js) ----------
// Loopt op app-niveau, ook terwijl een partituur openstaat: na elke opgeslagen aantekening,
// bij het wisselen van scherm, als de app naar voren of naar achteren gaat, en elke 45 s.

let pendingSave = Promise.resolve(); // laatste opslag van een partituurscherm dat net sloot
let syncTimer = null;
let wantReload = false; // het open stuk heeft nieuwe aantekeningen gekregen: opnieuw laden
let lastTouch = 0;
const noteTouch = () => { lastTouch = Date.now(); };
document.addEventListener('pointerdown', noteTouch, true);
document.addEventListener('pointermove', noteTouch, true);

function scheduleSync(ms) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => { doSync(); }, ms);
}

async function annText(id) {
  try { return JSON.stringify(await storage.loadAnnotations(id)); } catch (e) { return ''; }
}

async function doSync(opts) {
  clearTimeout(syncTimer);
  try {
    if (!driveSync.available) return;
    // Eerst alles van het open (of net gesloten) stuk op schijf, anders mist het bestand het.
    try { await pendingSave; } catch (e) { /* al gemeld */ }
    const view = current;
    const openId = view && view.scoreId;
    if (view && view.flush) { try { await view.flush(); } catch (e) { /* al gemeld */ } }
    const before = openId ? await annText(openId) : '';
    const r = await driveSync.run(opts);
    if (!r || r.skipped) return;
    if (r.changed) dropPrepared(); // het klaargezette deel kan verouderde aantekeningen hebben
    if (current !== view) { if (r.changed) scheduleSync(500); return; } // intussen ander scherm
    if (openId) {
      if (r.changed && (await annText(openId)) !== before) { wantReload = true; applyReload(); }
    } else if (view && view.synced) {
      view.synced(r);
    }
  } catch (e) {
    console.error('[sync]', e);
  }
}

// Het open stuk opnieuw laden zodra de gebruiker even niets doet (niet midden in een haal).
function applyReload() {
  if (!wantReload) return;
  const view = current;
  if (!view || !view.scoreId) { wantReload = false; return; }
  if (Date.now() - lastTouch < 4000) { setTimeout(applyReload, 1500); return; }
  wantReload = false;
  (async () => {
    // In de tussentijd kan het scherm zijn oude versie hebben opgeslagen: nog eens samenvoegen.
    try { if (view.flush) await view.flush(); } catch (e) { /* al gemeld */ }
    try { await driveSync.run({ forceRead: true }); } catch (e) { console.error('[sync]', e); }
    const st = history.state;
    if (current === view && st && st.view === 'score' && st.id === view.scoreId) showScore(st.id, st.concertId);
  })();
}

window.addEventListener('koorblad:saved', () => scheduleSync(4000));
document.addEventListener('visibilitychange', () => { doSync(); });
setInterval(() => { if (document.visibilityState === 'visible') doSync(); }, 45000);

// Volgend deel van een werk, onzichtbaar klaargezet: { id, concertId, el, view } of null.
let prepared = null;

function dropPrepared() {
  const p = prepared;
  prepared = null;
  if (!p) return;
  try { if (p.view) p.view.unmount(); } catch (e) { console.error(e); }
  p.el.remove();
}

// Gevraagd door het open stuk zodra het bijna aan het eind van een deel is.
async function prepareScore(id, concertId) {
  const cid = concertId || null;
  if (prepared && prepared.id === id && prepared.concertId === cid) return;
  dropPrepared();
  const el = document.createElement('div');
  el.className = 'view view-score view-prepared';
  el.setAttribute('aria-hidden', 'true');
  const p = prepared = { id, concertId: cid, el, view: null };
  root.append(el);
  try {
    const mod = await import('./js/score-view.js');
    if (prepared !== p) return;
    p.view = mod.mountScoreView(el, { scoreId: id, concertId: cid, startAt: 'begin', background: true, onBack: goBack, onSwitch: switchScore, onPrepare: prepareScore });
  } catch (e) {
    console.error('[app] klaarzetten mislukt', e);
    if (prepared === p) dropPrepared();
  }
}

// Het klaargezette deel in beeld brengen; → false als dat niet kan.
function usePrepared(id, concertId, startAt) {
  const p = prepared;
  if (!p || !p.view || p.id !== id || p.concertId !== (concertId || null) || startAt !== 'begin') return false;
  prepared = null;
  let ok = false;
  try { ok = p.view.activate(); } catch (e) { console.error(e); }
  if (!ok) {
    try { p.view.unmount(); } catch (e) { console.error(e); }
    p.el.remove();
    return false;
  }
  clearView(p.el);
  p.el.classList.remove('view-prepared');
  p.el.removeAttribute('aria-hidden');
  current = p.view;
  return true;
}

function clearView(keep) {
  if (current) {
    if (current.flush) { try { pendingSave = Promise.resolve(current.flush()); } catch (e) { /* negeren */ } }
    try { current.unmount(); } catch (e) { console.error(e); }
    current = null;
  }
  if (keep) {
    // Het deel dat in beeld komt kan zelf alweer het deel erna hebben laten klaarzetten
    // (bij een deel van één of twee pagina's): dat blijft staan.
    for (const c of Array.from(root.children)) if (c !== keep && !(prepared && c === prepared.el)) c.remove();
  } else {
    dropPrepared();
    root.replaceChildren();
  }
}

function showLibrary() {
  clearView();
  const el = document.createElement('div');
  el.className = 'view view-library';
  root.append(el);
  current = mountLibrary(el, { onOpen: openScore });
  scheduleSync(400);
}

async function showScore(id, concertId, startAt) {
  clearView();
  const el = document.createElement('div');
  el.className = 'view view-score';
  root.append(el);
  try {
    const mod = await import('./js/score-view.js');
    if (!el.isConnected) return; // intussen weggenavigeerd
    current = mod.mountScoreView(el, { scoreId: id, concertId: concertId || null, startAt: startAt || '', onBack: goBack, onSwitch: switchScore, onPrepare: prepareScore });
  } catch (e) {
    console.error(e);
    el.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'fatal';
    const p = document.createElement('p');
    p.textContent = 'De partituur kon niet geopend worden: ' + ((e && e.message) || e);
    const b = document.createElement('button');
    b.className = 'btn';
    b.textContent = 'Terug';
    b.addEventListener('click', goBack);
    box.append(p, b);
    el.append(box);
  }
}

function openScore(id, concertId) {
  history.pushState({ view: 'score', id, concertId: concertId || null }, '');
  showScore(id, concertId);
}

// Ander stuk binnen hetzelfde concert: geen extra stap in de geschiedenis (terug = overzicht).
// startAt: 'begin' of 'end' bij doorbladeren naar een volgend of vorig deel van een werk.
function switchScore(id, concertId, startAt) {
  history.replaceState({ view: 'score', id, concertId: concertId || null }, '');
  if (usePrepared(id, concertId, startAt)) return;
  showScore(id, concertId, startAt);
}

function goBack() {
  if (history.state && history.state.view === 'score') history.back();
  else showLibrary();
}

window.addEventListener('popstate', (e) => {
  const st = e.state;
  if (st && st.view === 'score' && st.id) showScore(st.id, st.concertId);
  else showLibrary();
});

window.addEventListener('koorblad:settings', (e) => applySettings(e.detail));

// Voorkom dat de pagina zelf zoomt (pinch, dubbeltik, ctrl+scroll).
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('wheel', (e) => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
document.addEventListener('contextmenu', (e) => {
  if (!(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) e.preventDefault();
});

async function boot() {
  try {
    applySettings(await storage.getSettings());
  } catch (e) { console.error(e); }

  const st = history.state;
  if (st && st.view === 'score' && st.id) {
    // Pagina herladen midden in een partituur: eerst een bibliotheek-ingang eronder.
    history.replaceState({ view: 'library' }, '');
    history.pushState(st, '');
    showScore(st.id, st.concertId);
  } else {
    history.replaceState({ view: 'library' }, '');
    showLibrary();
  }

  try {
    if (window.KoorbladBridge) window.KoorbladBridge.ready();
  } catch (e) { console.error(e); }
}

boot();

initPenTips();
