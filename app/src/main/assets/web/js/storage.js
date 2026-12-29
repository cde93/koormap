// Opslag voor Koormap. Eén logica, twee bestandssystemen:
//  - Android: window.KoorbladBridge (zie PLAN.md)
//  - Browser: IndexedDB met dezelfde paden (scores/<id>.musicxml enz.)

import { extractMxl } from './zip.js';
import { decodeXml, extractMeta, movementNumber, partTitle } from './musicxml-meta.js';

const BRIDGE = typeof window !== 'undefined' ? window.KoorbladBridge : undefined;

export const DEFAULT_SETTINGS = {
  myVoice: '',
  myVoiceNr: 0, // bij een gesplitste partij (Tenor 1 en 2): 1 of 2, of 0 = geen voorkeur
  zoom: 1,
  fingerDraws: false,
  penCursor: true, // een stip laten zien waar de pen boven het scherm zweeft
  penBlocksPaging: true, // de vinger bladert niet zolang de pen boven het scherm zweeft
  fingerEdits: true, // maten markeren, noten en tekst wijzigen ook met de vinger (uit: alleen met de pen)
  myPartStyle: 'dim', // hoe de eigen partij opvalt: 'dim' (rest vervaagt), 'mark' (gekleurde baan) of 'uit'
  myPartColor: '#c9a2f2', // kleur van die baan
  myPartStrength: 0.4, // dekking van die baan (0,1–0,9)
  penWrites: true, // pen schrijft direct, zonder eerst het pengereedschap te kiezen
  keepScreenOn: true,
  penClick1: 'gum', // knop op de pen: enkele klik
  penClick2: 'tekens', // dubbelklik
  penClickLong: 'werkbalk', // lang indrukken
  theme: 'licht',
  orientation: 'auto', // schermstand in de Android-app: 'auto', 'staand' of 'liggend'
  sortBy: 'title', // extra veld (bibliotheek)
  concertBar: true, // balk met vorig/volgend stuk in de partituur
  toolbarFixed: false, // werkbalk blijft altijd staan en neemt eigen ruimte in
  audio: true, // afspeelknop in de partituur (uit: de speler wordt nooit geladen)
  audioSound: 'echt', // klank bij afspelen: 'echt' (opgenomen piano en koor) of 'toon' (oefentoon)
  audioSoft: 0.3, // volume van een zacht gezette partij bij afspelen (0,05–0,9 van voluit)
  audioOthersSoft: false, // bij afspelen: de andere partijen dan de eigen beginnen op zacht
  audioVowel: 'a', // klinker van de klank "vier stemmen": 'a', 'o', 'oe', 'ie', 'e' of 'tekst' (uit de liedtekst)
  audioDynamics: true, // bij afspelen: p, f, cresc. en vorken laten horen (uit: alles even hard)
  audioDynRange: 1, // verschil tussen zacht en hard bij afspelen (0–2; 1 = gewoon)
  audioPitch: 440, // stemming bij afspelen (a' in Hz) voor stukken zonder eigen keuze: 440 of 415
  pageOverlap: 1, // zoveel maten van het eind van een bladzijde staan ook op de volgende (0 = uit)
  hideEmptyStaves: true, // balken die een hele regel leeg zijn weglaten
};

// ---------- bestandssystemen ----------

const androidFs = {
  async read(path) { return BRIDGE.readText(path) || null; },
  async write(path, text) {
    if (!BRIDGE.writeText(path, text)) throw new Error('Opslaan mislukt: ' + path);
  },
  async remove(path) { BRIDGE.deleteFile(path); },
  // Bestandsnamen (zonder map) in `dir`.
  async list(dir) {
    try {
      const v = JSON.parse(BRIDGE.listFiles(dir) || '[]');
      return Array.isArray(v) ? v.map((x) => String(x).replace(/^.*\//, '')) : [];
    } catch (e) { return []; }
  },
};

let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('koorblad', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('files');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}
function idb(mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction('files', mode);
    const req = fn(t.objectStore('files'));
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}
const browserFs = {
  async read(path) { const v = await idb('readonly', (s) => s.get(path)); return v == null ? null : v; },
  async write(path, text) { await idb('readwrite', (s) => s.put(text, path)); },
  async remove(path) { await idb('readwrite', (s) => s.delete(path)); },
  async list(dir) {
    const prefix = dir.replace(/\/?$/, '/');
    const keys = await idb('readonly', (s) => s.getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff')));
    return (keys || []).map((k) => String(k).slice(prefix.length)).filter((k) => k && !k.includes('/'));
  },
};

const fs = BRIDGE ? androidFs : browserFs;

// ---------- hulpfuncties ----------

let chain = Promise.resolve();
function locked(fn) {
  const run = chain.then(fn);
  chain = run.catch(() => {});
  return run;
}

function newId(existing) {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  for (;;) {
    const r = new Uint8Array(8);
    crypto.getRandomValues(r);
    let id = '';
    for (const x of r) id += abc[x % abc.length];
    if (!existing.some((m) => m.id === id)) return id;
  }
}

function hashString(s) {
  let h1 = 0x811c9dc5, h2 = 0x9747b28c;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
    h2 ^= h2 >>> 13;
  }
  return h1.toString(16) + h2.toString(16) + '-' + s.length;
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Base64 in stukken coderen (pdf's kunnen tientallen MB zijn). Stukgrootte is een
// veelvoud van 3, zodat de delen zonder tussenliggende opvulling aan elkaar passen.
function bytesToBase64(bytes) {
  const CHUNK = 3 * 8192;
  const parts = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const sub = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    // 24576 argumenten per aanroep blijft ruim onder de limiet van JS-engines.
    parts.push(btoa(String.fromCharCode.apply(null, sub)));
  }
  return parts.join('');
}

// Base64 in stukken decoderen; witruimte wordt genegeerd.
function base64ToBytesChunked(b64) {
  const clean = String(b64 || '').replace(/[^A-Za-z0-9+/=]/g, '');
  const CHUNK = 4 * 8192;
  let pad = 0;
  if (clean.endsWith('==')) pad = 2;
  else if (clean.endsWith('=')) pad = 1;
  const total = Math.floor(clean.length / 4) * 3 - pad;
  const out = new Uint8Array(Math.max(0, total));
  let pos = 0;
  for (let i = 0; i < clean.length; i += CHUNK) {
    const bin = atob(clean.slice(i, i + CHUNK));
    for (let j = 0; j < bin.length && pos < out.length; j++) out[pos++] = bin.charCodeAt(j);
  }
  return pos === out.length ? out : out.subarray(0, pos);
}

function hashBytes(bytes) {
  let h1 = 0x811c9dc5, h2 = 0x9747b28c;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
    h2 ^= h2 >>> 13;
  }
  return 'b' + h1.toString(16) + h2.toString(16) + '-' + bytes.length;
}

function isPdfName(name) { return /\.pdf$/i.test(name || ''); }

/** Kijkt of de bytes met %PDF- beginnen (binnen de eerste 1024 bytes, zoals lezers toestaan). */
function looksLikePdf(bytes) {
  if (!bytes || bytes.length < 5) return false;
  const max = Math.min(bytes.length - 5, 1024);
  for (let i = 0; i <= max; i++) {
    if (bytes[i] === 0x25 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x44 &&
        bytes[i + 3] === 0x46 && bytes[i + 4] === 0x2d) return true;
  }
  return false;
}

function titleFromFileName(name) {
  const base = String(name || '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
  const t = base.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t || 'Naamloos';
}

const pdfPath = (id) => 'scores/' + id + '.pdf.b64';

/** Aantal maten van de eerste partij (goedkope controle of twee versies gelijk zijn). */
function countMeasures(xml) {
  const s = String(xml || '');
  const re = /<measure[\s>/]/g;
  // partwise: alleen binnen de eerste <part ...>…</part>
  const m = /<part[\s>]/.exec(s);
  if (m && !/<score-timewise[\s>]/.test(s.slice(0, 4096))) {
    const end = s.indexOf('</part>', m.index);
    const body = s.slice(m.index, end < 0 ? s.length : end);
    return (body.match(re) || []).length;
  }
  // timewise: maten staan op het hoogste niveau
  return (s.match(re) || []).length;
}

/** Herkent een Koormap-backup (extensie, gzip-kop of JSON-kop). */
function isBackupEntry(entry) {
  const name = entry.name || '';
  if (/\.koorblad$/i.test(name)) return true;
  if (/\.(mscz|mscx|musicxml|xml|mxl|pdf)$/i.test(name)) return false;
  const b = entry.bytes;
  if (!b || b.length < 2) return false;
  if (b[0] === 0x1f && b[1] === 0x8b) return true;
  let head = '';
  for (let i = 0; i < Math.min(b.length, 300); i++) head += String.fromCharCode(b[i]);
  return /^\s*\{/.test(head) && head.includes('koorblad-backup');
}

// ---------- wachtlijst: aantekeningen uit een backup zonder bijbehorende partituur ----------

const PENDING_DIR = 'pending';
const pendingPath = (key) => PENDING_DIR + '/' + String(key).replace(/[^A-Za-z0-9._-]/g, '_') + '.json';

async function readPending() {
  if (!fs.list) return [];
  const out = [];
  for (const name of await fs.list(PENDING_DIR)) {
    if (!/\.json$/i.test(name)) continue;
    const path = PENDING_DIR + '/' + name;
    try {
      const v = JSON.parse((await fs.read(path)) || 'null');
      if (v && v.meta && v.annotations) out.push({ path, meta: v.meta, annotations: v.annotations });
    } catch (e) { /* beschadigd: overslaan */ }
  }
  return out;
}

/**
 * Kijkt of er wachtende aantekeningen bij een zojuist geïmporteerd stuk horen; zo ja,
 * dan worden ze (samengevoegd) opgeslagen en uit de wachtlijst gehaald.
 * `cache` is een object waarin de wachtlijst eenmalig per import wordt ingelezen.
 */
async function linkPending(m, cache, report) {
  try {
    if (!cache.list) cache.list = await readPending();
    if (!cache.list.length) return;
    const { findMatch } = await import('./backup.js');
    const { mergeDocs, ensureIds } = await import('./sync.js');
    for (const p of cache.list.slice()) {
      const match = findMatch(p.meta, [m]);
      if (!match) continue;
      let cur = null;
      try { cur = JSON.parse((await fs.read('annotations/' + m.id + '.json')) || 'null'); } catch (e) { cur = null; }
      const ann = cur ? mergeDocs(cur, p.annotations) : (ensureIds(p.annotations), p.annotations);
      await fs.write('annotations/' + m.id + '.json', JSON.stringify(ann));
      await fs.remove(p.path);
      cache.list.splice(cache.list.indexOf(p), 1);
      const warn = match.how === 'naam' && p.meta.measures && m.measures && p.meta.measures !== m.measures;
      (report.linked || (report.linked = [])).push({ title: m.title, warning: !!warn });
    }
  } catch (e) {
    console.error('[storage] wachtlijst koppelen mislukt', e);
  }
}

async function readIndex() {
  const t = await fs.read('index.json');
  if (!t) return [];
  try {
    const v = JSON.parse(t);
    return Array.isArray(v) ? v : [];
  } catch (e) { return []; }
}
const writeIndex = (index) => fs.write('index.json', JSON.stringify(index));

const writeConcerts = (list) => fs.write('concerts.json', JSON.stringify(list));

/** Leest de concerten; verwijderde stukken vallen eruit. Eerste keer: labels omzetten. */
async function readConcerts() {
  const index = await readIndex();
  const t = await fs.read('concerts.json');
  let list = null;
  if (t) { try { const v = JSON.parse(t); if (Array.isArray(v)) list = v; } catch (e) { list = null; } }
  if (!list) {
    list = [];
    const byTitle = index.slice().sort((a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'nl'));
    for (const m of byTitle) {
      const name = String(m.label || '').trim();
      if (!name) continue;
      let c = list.find((x) => x.name === name);
      if (!c) { c = { id: newId(list), name, date: '', items: [] }; list.push(c); }
      c.items.push(m.id);
    }
    if (list.length) await writeConcerts(list);
  }
  const ids = new Set(index.map((m) => m.id));
  return list
    .filter((c) => c && typeof c === 'object' && c.id)
    .map((c) => ({
      id: String(c.id), name: String(c.name || 'Concert'), date: String(c.date || ''),
      items: Array.from(new Set((Array.isArray(c.items) ? c.items : []).filter((id) => ids.has(id)))),
    }));
}

// ---------- werken: losse bestanden die samen één stuk zijn ----------
// works.json = [{ id, name, items: [scoreId, …], play? }]; de volgorde van `items` is de volgorde
// van de delen. Een stuk zit in hooguit één werk. In een concert staan de delen gewoon als
// losse stukken achter elkaar; een rij delen van hetzelfde werk telt daar als één nummer.

const writeWorks = (list) => fs.write('works.json', JSON.stringify(list));

async function readWorks() {
  const index = await readIndex();
  const t = await fs.read('works.json');
  let list = [];
  if (t) { try { const v = JSON.parse(t); if (Array.isArray(v)) list = v; } catch (e) { list = []; } }
  const ids = new Set(index.map((m) => m.id));
  const used = new Set();
  return list
    .filter((w) => w && typeof w === 'object' && w.id)
    .map((w) => ({
      id: String(w.id), name: String(w.name || 'Werk'),
      items: (Array.isArray(w.items) ? w.items : []).filter((id) => ids.has(id) && !used.has(id) && used.add(id)),
      // afspeelinstellingen die voor alle delen gelden (stemming, mijn stem, volumes, klanken)
      play: w.play && typeof w.play === 'object' && !Array.isArray(w.play) ? w.play : undefined,
    }))
    .filter((w) => w.items.length);
}

/** Zet een nieuw deel in de concerten waar al andere delen van het werk staan, op zijn plek. */
function placeInConcerts(concerts, work, id) {
  let changed = false;
  const wi = work.items.indexOf(id);
  for (const c of concerts) {
    if (c.items.includes(id)) continue;
    let at = -1;
    for (let k = wi - 1; k >= 0 && at < 0; k--) { const p = c.items.indexOf(work.items[k]); if (p >= 0) at = p + 1; }
    for (let k = wi + 1; k < work.items.length && at < 0; k++) { const p = c.items.indexOf(work.items[k]); if (p >= 0) at = p; }
    if (at >= 0) { c.items.splice(at, 0, id); changed = true; }
  }
  return changed;
}

/** Voegt een deel toe aan een werk: op deelnummer als dat bekend is, anders achteraan. */
function insertPart(work, m, index) {
  if (work.items.includes(m.id)) return;
  const nrOf = (id) => { const x = index.find((y) => y.id === id); return x && x.mvtNr > 0 ? x.mvtNr : 0; };
  let at = work.items.length;
  if (m.mvtNr > 0) {
    const i = work.items.findIndex((id) => nrOf(id) > m.mvtNr);
    if (i >= 0) at = i;
  }
  work.items.splice(at, 0, m.id);
}

/**
 * Bundelt stukken met dezelfde werktitel vanzelf (bij importeren en eenmalig bij de start).
 * Een bestaand werk met die naam krijgt de delen erbij; anders ontstaat een werk zodra er
 * twee delen zijn. Stukken die de gebruiker zelf uit een werk haalde (noBundle) doen niet mee.
 */
async function autoBundle(index) {
  const works = await readWorks();
  const inWork = new Set(works.flatMap((w) => w.items));
  const key = (s) => String(s || '').trim().toLowerCase();
  const groups = new Map();
  for (const m of index) {
    if (!m || !m.work || m.noBundle || inWork.has(m.id)) continue;
    const k = key(m.work);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(m);
  }
  const added = [];
  for (const [k, list] of groups) {
    let w = works.find((x) => key(x.name) === k);
    if (!w) {
      if (list.length < 2) continue;
      w = { id: 'w' + Date.now().toString(36) + works.length, name: list[0].work, items: [] };
      works.push(w);
    }
    list.sort((a, b) => (a.mvtNr || 999) - (b.mvtNr || 999));
    for (const m of list) { insertPart(w, m, index); added.push([w, m.id]); }
  }
  if (!added.length) return;
  await writeWorks(works);
  const concerts = await readConcerts();
  let changed = false;
  for (const [w, id] of added) if (placeInConcerts(concerts, w, id)) changed = true;
  if (changed) await writeConcerts(concerts);
}

async function entryToXml(entry) {
  const name = entry.name || '';
  if (/\.mxl$/i.test(name)) {
    return decodeXml(await extractMxl(entry.bytes));
  }
  if (/\.(musicxml|xml)$/i.test(name)) return decodeXml(entry.bytes);
  if (/\.(mscz|mscx)$/i.test(name)) {
    // MuseScore-bestand: in de app zelf omzetten naar MusicXML.
    const { msczToMusicXml } = await import('./mscz.js');
    return (await msczToMusicXml(entry.bytes, name)).xml;
  }
  throw new Error('Alleen .mscz, .mscx, .musicxml, .xml, .mxl en .pdf worden ondersteund');
}

/**
 * Bewaart een pdf ongewijzigd (als base64-tekst, want de Android-bridge kent alleen tekst).
 * Voegt de ScoreMeta toe aan `index` en geeft hem terug; null bij een dubbele import.
 */
async function importPdf(entry, index) {
  const bytes = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes || []);
  if (!bytes.length) throw new Error('Het bestand is leeg.');
  if (!looksLikePdf(bytes)) throw new Error('Dit is geen geldig PDF-bestand.');
  const hash = hashBytes(bytes);
  if (index.some((m) => m.fileName === entry.name && m.hash === hash)) return null;
  const id = newId(index);
  await fs.write(pdfPath(id), bytesToBase64(bytes));
  const now = Date.now();
  const m = {
    id, kind: 'pdf', title: titleFromFileName(entry.name), composer: '', parts: [],
    label: '', addedAt: now, lastOpenedAt: 0, fileName: entry.name, hash, srcHash: hash,
  };
  index.push(m);
  return m;
}

// Voortgangsmelding voor backup terugzetten (gezet door de bibliotheek).
let progressCb = null;
function progress(text) {
  if (progressCb) { try { progressCb(text); } catch (e) { /* negeren */ } }
}

/** Voegt bestanden toe (dubbele overslaan). Zet storage.lastImport. */
async function importEntries(entries) {
  const report = { added: [], duplicates: [], failed: [], restores: [], linked: [] };
  // Backups apart afhandelen (restoreBackup neemt zelf het slot).
  const scoreEntries = [];
  for (const entry of entries) {
    let isBackup = false;
    try { isBackup = isBackupEntry(entry); } catch (e) { isBackup = false; }
    if (!isBackup) { scoreEntries.push(entry); continue; }
    try {
      const { restoreBackup } = await import('./backup.js');
      const r = await restoreBackup(entry.bytes, { onProgress: progress });
      r.name = entry.name;
      report.restores.push(r);
      storage.lastRestore = r;
    } catch (e) {
      const reason = (e && e.message) || String(e);
      report.failed.push({ name: entry.name, reason });
      storage.lastRestore = { name: entry.name, error: reason, added: [], merged: [], unchanged: [], unmatched: [], failed: [], warnings: [] };
    }
  }
  if (scoreEntries.length) await locked(async () => {
    const index = await readIndex();
    const pendingCache = {};
    for (const entry of scoreEntries) {
      try {
        // .pdf, of een naam zonder bekende extensie (bijv. via "openen met") met pdf-inhoud.
        if (isPdfName(entry.name) ||
            (!/\.(mscz|mscx|musicxml|xml|mxl)$/i.test(entry.name || '') &&
             entry.bytes && looksLikePdf(entry.bytes))) {
          const m = await importPdf(entry, index);
          if (m) {
            report.added.push(m);
            await linkPending(m, pendingCache, report);
          } else report.duplicates.push(entry.name);
          continue;
        }
        let xml = await entryToXml(entry);
        const meta = extractMeta(xml, entry.name);
        if (meta.error) throw new Error(meta.error);
        const hash = hashString(xml);
        if (index.some((m) => m.fileName === entry.name && m.hash === hash)) {
          report.duplicates.push(entry.name);
          continue;
        }
        // Wij bewaren altijd UTF-8; de declaratie moet dat ook zeggen.
        xml = xml.replace(/^(\s*<\?xml[^>]*?encoding\s*=\s*)(["'])[^"']*\2/i, '$1$2UTF-8$2');
        const id = newId(index);
        await fs.write('scores/' + id + '.musicxml', xml);
        const now = Date.now();
        const m = {
          id, title: meta.title, composer: meta.composer, parts: meta.parts,
          label: '', addedAt: now, lastOpenedAt: 0, fileName: entry.name, hash,
        };
        m.metaV = 1;
        if (meta.work) { m.work = meta.work; m.mvt = meta.mvt; if (meta.mvtNr) m.mvtNr = meta.mvtNr; }
        // Vingerafdruk van het oorspronkelijke bestand en aantal maten (om het stuk
        // later te herkennen bij terugzetten van een backup).
        try { if (entry.bytes && entry.bytes.length) m.srcHash = hashBytes(entry.bytes); } catch (e) { /* niet fataal */ }
        try { const n = countMeasures(xml); if (n) m.measures = n; } catch (e) { /* niet fataal */ }
        index.push(m);
        report.added.push(m);
        // Wachtende aantekeningen uit een eerdere backup koppelen.
        await linkPending(m, pendingCache, report);
      } catch (e) {
        report.failed.push({ name: entry.name, reason: (e && e.message) || String(e) });
      }
    }
    if (report.added.length) {
      await writeIndex(index);
      try { await autoBundle(index); } catch (e) { console.error('[storage] bundelen mislukt', e); }
    }
  });
  storage.lastImport = report;
  return report;
}

// ---------- een stuk vervangen door een nieuwe versie ----------

/**
 * Leest één gekozen bestand als nieuwe versie van stuk `id`, maar schrijft nog niets.
 * → null (niets gekozen) | { error } | { name, same, measures, oldMeasures, commit() }.
 * commit() zet het bestand op de plek van het oude: id, titel, aantekeningen, concerten,
 * werk en instellingen van het stuk blijven zoals ze zijn.
 */
async function prepareReplacement(id, entries) {
  if (!entries || !entries.length) return null;
  if (entries.length > 1) return { error: 'Kies één bestand.' };
  const entry = entries[0];
  const cur = (await readIndex()).find((x) => x.id === id);
  if (!cur) return { error: 'Het stuk is niet gevonden.' };
  try {
    let isBackup = false;
    try { isBackup = isBackupEntry(entry); } catch (e) { isBackup = false; }
    if (isBackup) return { error: 'Dit is een backup, geen bladmuziek.' };
    const pdf = isPdfName(entry.name) ||
      (!/\.(mscz|mscx|musicxml|xml|mxl)$/i.test(entry.name || '') && !!entry.bytes && looksLikePdf(entry.bytes));
    if (pdf !== (cur.kind === 'pdf')) {
      return { error: cur.kind === 'pdf' ? 'Dit stuk is een PDF; kies weer een PDF.'
        : 'Dit stuk is muzieknotatie; kies een MuseScore- of MusicXML-bestand.' };
    }
    let write;
    const patch = { fileName: entry.name };
    if (pdf) {
      const bytes = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes || []);
      if (!bytes.length) throw new Error('Het bestand is leeg.');
      if (!looksLikePdf(bytes)) throw new Error('Dit is geen geldig PDF-bestand.');
      patch.hash = patch.srcHash = hashBytes(bytes);
      write = () => fs.write(pdfPath(id), bytesToBase64(bytes));
    } else {
      let xml = await entryToXml(entry);
      const meta = extractMeta(xml, entry.name);
      if (meta.error) throw new Error(meta.error);
      patch.hash = hashString(xml);
      xml = xml.replace(/^(\s*<\?xml[^>]*?encoding\s*=\s*)(["'])[^"']*\2/i, '$1$2UTF-8$2');
      patch.parts = meta.parts;
      patch.measures = countMeasures(xml);
      patch.srcHash = entry.bytes && entry.bytes.length ? hashBytes(entry.bytes) : '';
      write = () => fs.write('scores/' + id + '.musicxml', xml);
    }
    return {
      name: entry.name,
      same: patch.hash === cur.hash,
      measures: patch.measures || 0,
      oldMeasures: cur.measures || 0,
      commit: () => locked(async () => {
        const index = await readIndex();
        const m = index.find((x) => x.id === id);
        if (!m) throw new Error('Het stuk is niet gevonden.');
        await write();
        Object.assign(m, patch);
        if (!m.srcHash) delete m.srcHash;
        if (!m.measures) delete m.measures;
        await writeIndex(index);
        return m;
      }),
    };
  } catch (e) {
    return { error: (e && e.message) || String(e) };
  }
}

// Wacht op één gekozen bestand dat niet geïmporteerd maar aan `take` gegeven wordt (Android).
let pickTaker = null;

// ---------- deeltitels van eerder geïmporteerde stukken ----------

// Stukken van vóór de deeltitels heten alleen naar het werk ("Magnificat"). Eenmalig per
// stuk: werk en deel uit het opgeslagen bestand lezen en de titel aanvullen, maar alleen
// als de titel nog de oorspronkelijke werktitel is.
let titlesChecked = false;
function fixPartTitles() {
  return locked(async () => {
    const index = await readIndex();
    const todo = index.filter((m) => m && m.kind !== 'pdf' && m.metaV !== 1);
    if (!todo.length) { await autoBundle(index); return; }
    const pick = (head, tag) => {
      const x = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + tag + '>').exec(head);
      return x ? x[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim() : '';
    };
    for (const m of todo) {
      m.metaV = 1;
      let head = '';
      try { head = String(await fs.read('scores/' + m.id + '.musicxml') || '').slice(0, 8000); } catch (e) { head = ''; }
      const work = pick(head, 'work-title');
      const mvt = pick(head, 'movement-title').replace(/[.\s]+$/, '');
      if (!work || !mvt) continue;
      const nr = movementNumber(pick(head, 'movement-number'), m.fileName);
      m.work = work;
      m.mvt = mvt;
      if (nr) m.mvtNr = nr;
      if (m.title === work) m.title = partTitle(work, mvt, nr);
    }
    await writeIndex(index);
    await autoBundle(index);
  });
}

// ---------- instellingen ----------

let settingsCache = null;
async function loadSettings() {
  if (settingsCache) return settingsCache;
  let saved = {};
  try {
    const t = await fs.read('settings.json');
    if (t) saved = JSON.parse(t) || {};
  } catch (e) { saved = {}; }
  settingsCache = { ...DEFAULT_SETTINGS, ...saved };
  return settingsCache;
}

// ---------- importen van buitenaf / kiezer ----------

const listeners = new Set();
let pickResolver = null;

function deliver(report) {
  if (pickResolver) {
    const r = pickResolver;
    pickResolver = null;
    r(report.added);
    return;
  }
  if (report.added.length || report.duplicates.length || report.failed.length ||
      (report.restores && report.restores.length)) {
    for (const cb of Array.from(listeners)) {
      try { cb(report.added); } catch (e) { console.error(e); }
    }
  }
}

if (BRIDGE && typeof window !== 'undefined') {
  window.__koorbladFiles = (json) => {
    (async () => {
      let list = [];
      try { list = JSON.parse(json) || []; } catch (e) { list = []; }
      const entries = [];
      for (const f of list) {
        try { entries.push({ name: String(f.name || ''), bytes: base64ToBytes(f.base64 || '') }); } catch (e) { /* overslaan */ }
      }
      // Gekozen als nieuwe versie van een stuk (kort geleden gevraagd): niet importeren.
      const taker = pickTaker;
      pickTaker = null;
      if (taker && Date.now() - taker.at < 10 * 60 * 1000) { taker.take(entries); return; }
      deliver(await importEntries(entries));
    })().catch((e) => {
      console.error(e);
      if (pickResolver) { const r = pickResolver; pickResolver = null; r([]); }
    });
  };
}

let fileInput = null;
function pickInBrowser() {
  return new Promise((resolve) => {
    if (!fileInput) {
      fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.multiple = true;
      fileInput.accept = '.mscz,.mscx,.musicxml,.xml,.mxl,.pdf,application/pdf,.koorblad';
      fileInput.style.display = 'none';
      document.body.append(fileInput);
    }
    const input = fileInput;
    input.value = '';
    input.onchange = async () => {
      const entries = [];
      for (const f of Array.from(input.files || [])) {
        entries.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
      }
      resolve((await importEntries(entries)).added);
    };
    input.oncancel = () => resolve([]);
    input.click();
  });
}

// ---------- bestand opslaan bij de gebruiker (backup) ----------

let saveWaiter = null;
if (typeof window !== 'undefined') {
  // Android meldt het resultaat van het opslagvenster asynchroon.
  window.__koorbladSaved = (json) => {
    let res;
    try { res = typeof json === 'string' ? JSON.parse(json) : json; } catch (e) { res = null; }
    if (!res || typeof res !== 'object') res = { ok: false, error: 'Onbekend antwoord van Android.' };
    const w = saveWaiter;
    saveWaiter = null;
    if (w) w(res);
  };
}

async function saveFileAndroid(name, bytes, mime) {
  const b = BRIDGE;
  if (!b || typeof b.saveBegin !== 'function' || typeof b.saveChunk !== 'function' || typeof b.saveEnd !== 'function') {
    return { ok: false, error: 'Deze versie van de app kan nog geen bestanden opslaan. Werk Koormap bij.' };
  }
  // Een eventueel nog wachtende opslag afbreken.
  if (saveWaiter) { const w = saveWaiter; saveWaiter = null; w({ ok: false, error: 'Afgebroken.', cancelled: true }); }
  if (!b.saveBegin(String(name), String(mime || 'application/octet-stream'))) {
    return { ok: false, error: 'Opslaan kon niet worden gestart.' };
  }
  // Stukken van hooguit ~512 KB (veelvoud van 3: geen opvulling tussen de stukken).
  const CHUNK = 3 * 174762;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const part = bytesToBase64(bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
    if (!b.saveChunk(part)) {
      try { b.saveEnd(); } catch (e) { /* negeren */ }
      return { ok: false, error: 'Schrijven van het bestand mislukt.' };
    }
  }
  const done = new Promise((resolve) => { saveWaiter = resolve; });
  b.saveEnd();
  return done;
}

function saveFileBrowser(name, bytes, mime) {
  const blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return { ok: true };
}

// Interne hulpmiddelen voor backup.js (geen publieke interface).
export const _internal = {
  get fs() { return fs; },
  locked, readIndex, writeIndex, newId, hashBytes, hashString, looksLikePdf,
  base64ToBytesChunked, bytesToBase64, pdfPath, pendingPath, countMeasures,
  loadSettings, readConcerts, writeConcerts, readWorks, writeWorks,
  setSettingsCache(s) { settingsCache = s; },
};

// ---------- publieke interface ----------

export const storage = {
  lastImport: { added: [], duplicates: [], failed: [] },
  lastRestore: null, // rapport van het laatst teruggezette backupbestand

  /** fn(tekst) krijgt voortgangsmeldingen tijdens backup terugzetten; null om af te melden. */
  setProgress(fn) { progressCb = typeof fn === 'function' ? fn : null; },

  /** Maakt een backupbestand: → { name, bytes, summary }. */
  async createBackup(opts) {
    const { createBackup } = await import('./backup.js');
    return createBackup({ ...(opts || {}), onProgress: (opts && opts.onProgress) || progress });
  },

  /** Zet een backup terug uit bytes: → rapport. */
  async restoreBackup(bytes) {
    const { restoreBackup } = await import('./backup.js');
    const r = await restoreBackup(bytes, { onProgress: progress });
    storage.lastRestore = r;
    return r;
  },

  /** Laat de gebruiker een bestand opslaan. → Promise<{ ok, error?, cancelled? }> */
  async saveFileToUser(name, bytes, mime) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    try {
      return BRIDGE ? await saveFileAndroid(name, data, mime) : saveFileBrowser(name, data, mime);
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  },

  async listScores() {
    if (!titlesChecked) {
      titlesChecked = true;
      try { await fixPartTitles(); } catch (e) { console.error('[storage] deeltitels bijwerken mislukt', e); }
    }
    return readIndex();
  },

  async importFiles() {
    pickTaker = null;
    if (BRIDGE) {
      if (pickResolver) { const r = pickResolver; pickResolver = null; r([]); }
      return new Promise((resolve) => {
        pickResolver = resolve;
        BRIDGE.pickFiles();
      });
    }
    return pickInBrowser();
  },

  /**
   * Laat één bestand kiezen als nieuwe versie van een stuk; schrijft pas bij commit().
   * → null (niets gekozen) | { error } | { name, same, measures, oldMeasures, commit() }
   */
  pickReplacement(id) {
    if (BRIDGE) {
      if (pickResolver) { const r = pickResolver; pickResolver = null; r([]); }
      return new Promise((resolve) => {
        pickTaker = { at: Date.now(), take: (entries) => resolve(prepareReplacement(id, entries)) };
        BRIDGE.pickFiles();
      });
    }
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.mscz,.mscx,.musicxml,.xml,.mxl,.pdf,application/pdf';
      input.style.display = 'none';
      document.body.append(input);
      const done = (v) => { input.remove(); resolve(v); };
      input.onchange = async () => {
        const entries = [];
        for (const f of Array.from(input.files || [])) {
          entries.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
        }
        done(await prepareReplacement(id, entries));
      };
      input.oncancel = () => done(null);
      input.click();
    });
  },

  async getScoreXml(id) {
    const t = await fs.read('scores/' + id + '.musicxml');
    if (t == null) throw new Error('Partituur niet gevonden.');
    return t;
  },

  /** Ruwe bytes van een pdf-stuk. */
  async getScoreData(id) {
    const t = await fs.read(pdfPath(id));
    if (t == null || t === '') throw new Error('PDF niet gevonden.');
    let bytes;
    try {
      bytes = base64ToBytesChunked(t);
    } catch (e) {
      throw new Error('Het opgeslagen PDF-bestand is beschadigd.');
    }
    if (!bytes.length) throw new Error('Het opgeslagen PDF-bestand is leeg.');
    return bytes;
  },

  updateMeta(id, patch) {
    return locked(async () => {
      const index = await readIndex();
      const m = index.find((x) => x.id === id);
      if (!m) throw new Error('Partituur niet gevonden.');
      Object.assign(m, patch, { id });
      await writeIndex(index);
      return m;
    });
  },

  deleteScore(id) { return storage.deleteScores([id]); },

  /** Verwijdert stukken met hun aantekeningen (bijv. alle delen van een werk) in één keer. */
  deleteScores(ids) {
    return locked(async () => {
      const gone = new Set(ids);
      const index = await readIndex();
      await writeIndex(index.filter((x) => !gone.has(x.id)));
      for (const id of gone) {
        const m = index.find((x) => x.id === id);
        if (!m || m.kind !== 'pdf') await fs.remove('scores/' + id + '.musicxml');
        if (!m || m.kind === 'pdf') await fs.remove(pdfPath(id));
        await fs.remove('annotations/' + id + '.json');
      }
    });
  },

  async loadAnnotations(id) {
    const t = await fs.read('annotations/' + id + '.json');
    if (!t) return null;
    try { return JSON.parse(t); } catch (e) { return null; }
  },

  async saveAnnotations(id, data) {
    await fs.write('annotations/' + id + '.json', JSON.stringify(data));
  },

  getSettings() { return loadSettings().then((s) => ({ ...s })); },

  saveSettings(patch) {
    return locked(async () => {
      const cur = await loadSettings();
      const next = { ...cur, ...patch };
      if (!['licht', 'donker', 'sepia'].includes(next.theme)) next.theme = 'licht';
      settingsCache = next;
      await fs.write('settings.json', JSON.stringify(next));
      const out = { ...next };
      window.dispatchEvent(new CustomEvent('koorblad:settings', { detail: out }));
      return out;
    });
  },

  // ----- concerten: [{ id, name, date ('jjjj-mm-dd' of ''), items: [scoreId, …] }] -----
  // De volgorde van `items` is de volgorde van het programma. Een stuk kan in
  // meerdere concerten staan. Bestaande labels worden eenmalig omgezet.

  listConcerts() { return locked(readConcerts); },

  /** fn(concerten, index) past de lijst ter plekke aan; → de nieuwe lijst. */
  updateConcerts(fn) {
    return locked(async () => {
      const list = await readConcerts();
      await fn(list, await readIndex());
      await writeConcerts(list);
      return list;
    });
  },

  // ----- werken (bundels): zie readWorks -----

  listWorks() { return locked(readWorks); },

  /** Bewaart de afspeelinstellingen van een werk (gelden voor al zijn delen). */
  setWorkPlay(workId, play) {
    return locked(async () => {
      const works = await readWorks();
      const w = works.find((x) => x.id === workId);
      if (!w) return null;
      if (play && typeof play === 'object' && Object.keys(play).length) w.play = play; else delete w.play;
      await writeWorks(works);
      return w;
    });
  },

  /**
   * fn(werken, index, concerten) past de werken ter plekke aan. Daarna: delen die nieuw in
   * een werk staan komen ook in de concerten waar dat werk al in staat; stukken die uit een
   * werk verdwenen zijn worden niet meer vanzelf gebundeld. → de nieuwe lijst werken.
   */
  updateWorks(fn) {
    return locked(async () => {
      const index = await readIndex();
      const before = await readWorks();
      const was = new Map(before.flatMap((w) => w.items.map((id) => [id, w.id])));
      const list = before.map((w) => ({ id: w.id, name: w.name, items: w.items.slice(), play: w.play }));
      await fn(list, index);
      await writeWorks(list);
      const works = await readWorks();
      const now = new Map(works.flatMap((w) => w.items.map((id) => [id, w])));
      const concerts = await readConcerts();
      let cChanged = false;
      let iChanged = false;
      for (const m of index) {
        const w = now.get(m.id);
        if (w && was.get(m.id) !== w.id) {
          if (placeInConcerts(concerts, w, m.id)) cChanged = true;
          if (m.noBundle) { delete m.noBundle; iChanged = true; }
        } else if (!w && was.has(m.id) && !m.noBundle) {
          m.noBundle = true;
          iChanged = true;
        }
      }
      // De volgorde van de delen geldt ook in de concerten (op de plekken waar ze al staan).
      for (const w of works) {
        for (const c of concerts) {
          const slots = [];
          c.items.forEach((id, i) => { if (w.items.includes(id)) slots.push(i); });
          const sorted = slots.map((i) => c.items[i]).sort((a, b) => w.items.indexOf(a) - w.items.indexOf(b));
          slots.forEach((i, k) => { if (c.items[i] !== sorted[k]) { c.items[i] = sorted[k]; cChanged = true; } });
        }
      }
      if (cChanged) await writeConcerts(concerts);
      if (iChanged) await writeIndex(index);
      return works;
    });
  },

  /** cb(ScoreMeta[]); geeft een functie terug waarmee je je afmeldt. */
  onImported(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
  },
};
