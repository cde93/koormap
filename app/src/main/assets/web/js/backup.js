// backup.js — backupbestand (.koorblad) maken en terugzetten.
//
// Formaat: JSON, met gzip samengeperst (CompressionStream). Bij lezen wordt gzip herkend
// aan de kop 1f 8b; ongecomprimeerde JSON wordt ook geaccepteerd.
// { format: 'koorblad-backup', version: 1, createdAt, app: 'Koorblad', settings: {...},
//   scores: [ { meta: {...}, annotations: {...}|null, data?: '<MusicXML of pdf-base64>' } ] }
//
// Terugzetten gooit nooit lokaal werk weg: aantekeningen worden samengevoegd (sync.js).

import { storage, _internal as I, DEFAULT_SETTINGS } from './storage.js';
import { ensureIds, mergeDocs, docKey, stableStringify } from './sync.js';

const FORMAT = 'koorblad-backup';
const META_KEYS = ['title', 'composer', 'parts', 'label', 'fileName', 'hash', 'srcHash',
  'measures', 'kind', 'addedAt', 'lastOpenedAt'];

// ---------- herkennen van hetzelfde stuk ----------

const norm = (s) => String(s == null ? '' : s).trim().toLowerCase();
const kindOf = (m) => (m && m.kind === 'pdf' ? 'pdf' : 'musicxml');

/**
 * Zoekt het lokale stuk dat bij `meta` (uit een backup) hoort.
 * → { score, how: 'exact'|'naam', by: 'hash'|'srcHash'|'fileName'|'titel' } of null.
 */
export function findMatch(meta, list) {
  if (!meta || !Array.isArray(list) || !list.length) return null;
  if (meta.hash) {
    const s = list.find((x) => x && x.hash && x.hash === meta.hash);
    if (s) return { score: s, how: 'exact', by: 'hash' };
  }
  if (meta.srcHash) {
    const s = list.find((x) => x && x.srcHash && x.srcHash === meta.srcHash);
    if (s) return { score: s, how: 'exact', by: 'srcHash' };
  }
  const fn = norm(meta.fileName);
  if (fn) {
    const s = list.find((x) => x && norm(x.fileName) === fn && kindOf(x) === kindOf(meta));
    if (s) return { score: s, how: 'naam', by: 'fileName' };
  }
  const title = norm(meta.title);
  if (title) {
    const comp = norm(meta.composer);
    const s = list.find((x) => x && norm(x.title) === title && norm(x.composer) === comp && kindOf(x) === kindOf(meta));
    if (s) return { score: s, how: 'naam', by: 'titel' };
  }
  return null;
}

// ---------- hulpfuncties ----------

function pickMeta(m) {
  const out = {};
  for (const k of META_KEYS) if (m && m[k] !== undefined) out[k] = m[k];
  out.kind = kindOf(m);
  return out;
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function parseJson(t) {
  if (!t) return null;
  try { return JSON.parse(t); } catch (e) { return null; }
}

/** Schrijft naar gzip (of, zonder CompressionStream, ongecomprimeerd). */
function makeSink() {
  const enc = new TextEncoder();
  let write, finish;
  if (typeof CompressionStream === 'function') {
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    const out = new Response(cs.readable).arrayBuffer();
    out.catch(() => {}); // fout komt via finish/write
    write = (u8) => writer.write(u8);
    finish = async () => { await writer.close(); return new Uint8Array(await out); };
  } else {
    const parts = [];
    let len = 0;
    write = async (u8) => { parts.push(u8); len += u8.length; };
    finish = async () => {
      const all = new Uint8Array(len);
      let o = 0;
      for (const p of parts) { all.set(p, o); o += p.length; }
      return all;
    };
  }
  // Tekst in stukken coderen (grote MusicXML/pdf-base64), zonder surrogaatparen te splitsen.
  const text = async (s) => {
    const STEP = 1 << 20;
    for (let i = 0; i < s.length;) {
      let end = Math.min(i + STEP, s.length);
      if (end < s.length) {
        const c = s.charCodeAt(end - 1);
        if (c >= 0xd800 && c <= 0xdbff) end--;
      }
      await write(enc.encode(s.slice(i, end)));
      i = end;
    }
  };
  return { text, finish };
}

/** Leest een backupbestand (gzip of platte JSON) → object. */
async function parseBackup(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (!u8.length) throw new Error('Het backupbestand is leeg.');
  let text;
  if (u8[0] === 0x1f && u8[1] === 0x8b) {
    if (typeof DecompressionStream !== 'function') throw new Error('Dit apparaat kan het backupbestand niet uitpakken.');
    try {
      const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'));
      text = await new Response(stream).text();
    } catch (e) {
      throw new Error('Het backupbestand is beschadigd (uitpakken mislukt).');
    }
  } else {
    text = new TextDecoder('utf-8').decode(u8);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let doc;
  try { doc = JSON.parse(text); } catch (e) { doc = null; }
  if (!doc || doc.format !== FORMAT || !Array.isArray(doc.scores)) {
    throw new Error('Dit is geen geldig Koormap-backupbestand.');
  }
  if (Number(doc.version) > 1) {
    throw new Error('Deze backup is gemaakt met een nieuwere versie van Koormap. Werk de app bij.');
  }
  return doc;
}

// ---------- backup maken ----------

/**
 * Maakt een backup. → { name, bytes: Uint8Array, summary }
 * summary: { scores, withData, withAnnotations, pending, missing: [titels], bytes, compressed }
 */
export async function createBackup({ includeScores = true, onProgress } = {}) {
  const say = (t) => { if (onProgress) { try { onProgress(t); } catch (e) { /* negeren */ } } };
  const fs = I.fs;
  say('Backup voorbereiden…');
  return I.locked(async () => {
    const index = await I.readIndex();
    const settings = { ...(await I.loadSettings()) };
    const sink = makeSink();
    const summary = { scores: index.length, withData: 0, withAnnotations: 0, pending: 0, missing: [], bytes: 0,
      compressed: typeof CompressionStream === 'function' };

    // Concerten: de stukken als volgnummer in `scores` (id's verschillen per apparaat).
    let concerts = [];
    try {
      concerts = (await I.readConcerts()).map((c) => ({
        id: c.id, name: c.name, date: c.date,
        items: c.items.map((id) => index.findIndex((m) => m.id === id)).filter((i) => i >= 0),
      }));
    } catch (e) { console.error('[backup] concerten', e); }
    summary.concerts = concerts.length;
    // Werken (bundels van delen), op dezelfde manier.
    let works = [];
    try {
      works = (await I.readWorks()).map((w) => ({
        id: w.id, name: w.name,
        items: w.items.map((id) => index.findIndex((m) => m.id === id)).filter((i) => i >= 0),
      }));
    } catch (e) { console.error('[backup] werken', e); }
    const head = { format: FORMAT, version: 1, createdAt: Date.now(), app: 'Koorblad', settings, concerts, works };
    // Kop zonder de afsluitende accolade; daarna de stukken één voor één.
    await sink.text(JSON.stringify(head).slice(0, -1) + ',"scores":[');
    let first = true;
    const writeScore = async (meta, annotations, data) => {
      const entry = { meta, annotations: annotations || null };
      let json = JSON.stringify(entry);
      await sink.text((first ? '' : ',') + json.slice(0, -1));
      first = false;
      json = null;
      if (typeof data === 'string') {
        await sink.text(',"data":');
        await sink.text(JSON.stringify(data));
      }
      await sink.text('}');
    };

    for (let i = 0; i < index.length; i++) {
      const m = index[i];
      say('Stuk ' + (i + 1) + ' van ' + index.length + ': ' + (m.title || 'Naamloos'));
      // Aantekeningen: migreren naar unieke id's (en lokaal terugschrijven, zodat volgende
      // backups dezelfde id's bevatten).
      const annPath = 'annotations/' + m.id + '.json';
      let ann = parseJson(await fs.read(annPath));
      if (ann && typeof ann === 'object') {
        if (ensureIds(ann)) {
          try { await fs.write(annPath, JSON.stringify(ann)); } catch (e) { console.error('[backup] migratie opslaan', e); }
        }
        summary.withAnnotations++;
      } else {
        ann = null;
      }
      let data;
      if (includeScores) {
        try {
          const t = await fs.read(m.kind === 'pdf' ? I.pdfPath(m.id) : 'scores/' + m.id + '.musicxml');
          if (t) { data = t; summary.withData++; } else summary.missing.push(m.title || 'Naamloos');
        } catch (e) {
          summary.missing.push(m.title || 'Naamloos');
        }
      }
      await writeScore(pickMeta(m), ann, data);
      data = null;
    }

    // Wachtende aantekeningen (nog zonder partituur) gaan ook mee.
    if (fs.list) {
      for (const name of await fs.list('pending')) {
        if (!/\.json$/i.test(name)) continue;
        const p = parseJson(await fs.read('pending/' + name));
        if (!p || !p.meta || !p.annotations) continue;
        ensureIds(p.annotations);
        await writeScore(pickMeta(p.meta), p.annotations, undefined);
        summary.pending++;
      }
    }

    await sink.text(']}');
    say('Backup inpakken…');
    const bytes = await sink.finish();
    summary.bytes = bytes.length;
    return { name: 'koorblad-backup-' + today() + '.koorblad', bytes, summary };
  });
}

// ---------- backup terugzetten ----------

/**
 * Zet een backup terug. → rapport
 * { added, merged, unchanged, unmatched: [titels], failed: [{ title, reason }],
 *   warnings: [{ title, text }], settings: [sleutels], createdAt }
 */
export async function restoreBackup(bytes, { onProgress } = {}) {
  const say = (t) => { if (onProgress) { try { onProgress(t); } catch (e) { /* negeren */ } } };
  const fs = I.fs;
  say('Backup lezen…');
  const doc = await parseBackup(bytes);
  const report = { added: [], merged: [], unchanged: [], unmatched: [], failed: [], warnings: [], settings: [], concerts: [],
    createdAt: Number(doc.createdAt) || 0 };
  const scores = doc.scores;

  await I.locked(async () => {
    const index = await I.readIndex();
    let indexChanged = false;
    const used = new Set(); // lokale stukken die al aan een backupstuk gekoppeld zijn
    const localOf = new Map(); // volgnummer in de backup → id van het stuk op dit apparaat

    for (let i = 0; i < scores.length; i++) {
      const s = scores[i] || {};
      const meta = s.meta && typeof s.meta === 'object' ? s.meta : {};
      const title = meta.title || meta.fileName || 'Naamloos';
      say('Stuk ' + (i + 1) + ' van ' + scores.length + ': ' + title);
      try {
        const ann = s.annotations && typeof s.annotations === 'object' ? s.annotations : null;
        const match = findMatch(meta, index.filter((x) => !used.has(x.id)));

        if (match) {
          const local = match.score;
          used.add(local.id);
          localOf.set(i, local.id);
          // Koppeling op naam: aantal maten vergelijken.
          if (match.how === 'naam' && kindOf(local) === 'musicxml' && meta.measures) {
            let n = local.measures;
            if (!n) {
              try {
                n = I.countMeasures(await fs.read('scores/' + local.id + '.musicxml'));
                if (n) { local.measures = n; indexChanged = true; }
              } catch (e) { n = 0; }
            }
            if (n && n !== meta.measures) {
              report.warnings.push({ title: local.title || title,
                text: 'Partituur lijkt gewijzigd (' + meta.measures + ' maten in de backup, ' + n +
                  ' hier); controleer of aantekeningen bij de juiste maat staan.' });
            }
          }
          if (!ann) { report.unchanged.push(local.title || title); continue; }
          const path = 'annotations/' + local.id + '.json';
          const cur = parseJson(await fs.read(path));
          if (!cur || typeof cur !== 'object') {
            const a = JSON.parse(JSON.stringify(ann));
            ensureIds(a);
            await fs.write(path, JSON.stringify(a));
            report.merged.push(local.title || title);
          } else {
            const merged = mergeDocs(cur, ann);
            if (stableStringify(merged) === docKey(cur)) {
              report.unchanged.push(local.title || title);
            } else {
              await fs.write(path, JSON.stringify(merged));
              report.merged.push(local.title || title);
            }
          }
          continue;
        }

        if (typeof s.data === 'string' && s.data.length) {
          // Nieuw stuk uit de backup toevoegen.
          const isPdf = kindOf(meta) === 'pdf';
          const id = I.newId(index);
          let hash = meta.hash;
          if (isPdf) {
            const headBytes = I.base64ToBytesChunked(s.data.slice(0, 1368));
            if (!I.looksLikePdf(headBytes)) throw new Error('De PDF in de backup is beschadigd.');
            if (!hash) hash = I.hashBytes(I.base64ToBytesChunked(s.data));
            await fs.write(I.pdfPath(id), s.data);
          } else {
            if (!/<score-(partwise|timewise)[\s>]/.test(s.data.slice(0, 200000))) {
              throw new Error('De MusicXML in de backup is beschadigd.');
            }
            if (!hash) hash = I.hashString(s.data);
            await fs.write('scores/' + id + '.musicxml', s.data);
          }
          const now = Date.now();
          const m = {
            id, title: meta.title || 'Naamloos', composer: meta.composer || '',
            parts: Array.isArray(meta.parts) ? meta.parts : [], label: meta.label || '',
            addedAt: Number(meta.addedAt) || now, lastOpenedAt: Number(meta.lastOpenedAt) || 0,
            fileName: meta.fileName || '', hash,
          };
          if (isPdf) m.kind = 'pdf';
          if (meta.srcHash) m.srcHash = meta.srcHash;
          if (meta.measures) m.measures = meta.measures;
          if (ann) {
            const a = JSON.parse(JSON.stringify(ann));
            ensureIds(a);
            await fs.write('annotations/' + id + '.json', JSON.stringify(a));
          }
          index.push(m);
          used.add(id);
          localOf.set(i, id);
          indexChanged = true;
          report.added.push(m.title);
          continue;
        }

        if (!ann) continue; // niets terug te zetten

        // Geen partituur: aantekeningen in de wachtlijst tot het stuk geïmporteerd wordt.
        const key = meta.hash || meta.srcHash ||
          ('n' + I.hashString(norm(meta.fileName) + '|' + norm(meta.title) + '|' + norm(meta.composer)));
        const ppath = I.pendingPath(key);
        const prev = parseJson(await fs.read(ppath));
        const a = prev && prev.annotations ? mergeDocs(prev.annotations, ann) : JSON.parse(JSON.stringify(ann));
        ensureIds(a);
        await fs.write(ppath, JSON.stringify({ meta: pickMeta(meta), annotations: a, savedAt: Date.now() }));
        report.unmatched.push(title);
      } catch (e) {
        console.error('[backup] terugzetten', title, e);
        report.failed.push({ title, reason: (e && e.message) || String(e) });
      }
    }
    if (indexChanged) await I.writeIndex(index);

    // Concerten samenvoegen: de volgorde op dit apparaat blijft staan; stukken die alleen
    // in de backup in het concert staan, komen direct na hun voorganger uit de backup.
    try {
      const bc = Array.isArray(doc.concerts) ? doc.concerts.filter((c) => c && typeof c === 'object') : [];
      if (bc.length) {
        // Nog geen concerten hier: niet eerst de oude labels omzetten, de backup is leidend.
        if ((await fs.read('concerts.json')) == null) await I.writeConcerts([]);
        const list = await I.readConcerts();
        const key = (s) => String(s || '').trim().toLowerCase();
        for (const c of bc) {
          const name = String(c.name || '').trim() || 'Concert';
          const ids = (Array.isArray(c.items) ? c.items : []).map((n) => localOf.get(n)).filter(Boolean);
          let loc = list.find((x) => x.id === c.id) || list.find((x) => key(x.name) === key(name));
          let changed = false;
          if (!loc) {
            loc = { id: String(c.id || ('c' + Date.now().toString(36) + list.length)), name, date: '', items: [] };
            list.push(loc);
            changed = true;
          }
          if (!loc.date && c.date) { loc.date = String(c.date); changed = true; }
          let prev = null;
          for (const id of ids) {
            if (!loc.items.includes(id)) {
              const at = prev ? loc.items.indexOf(prev) + 1 : 0;
              loc.items.splice(at, 0, id);
              changed = true;
            }
            prev = id;
          }
          if (changed) report.concerts.push(loc.name);
        }
        if (report.concerts.length) await I.writeConcerts(list);
      }
    } catch (e) {
      console.error('[backup] concerten terugzetten', e);
    }

    // Werken samenvoegen: de volgorde hier blijft staan; delen die alleen in de backup in het
    // werk zitten (en hier nog los zijn) komen direct na hun voorganger uit de backup.
    try {
      const bw = Array.isArray(doc.works) ? doc.works.filter((w) => w && typeof w === 'object') : [];
      if (bw.length) {
        const list = await I.readWorks();
        const key = (s) => String(s || '').trim().toLowerCase();
        let any = false;
        for (const w of bw) {
          const name = String(w.name || '').trim() || 'Werk';
          const ids = (Array.isArray(w.items) ? w.items : []).map((n) => localOf.get(n)).filter(Boolean);
          let loc = list.find((x) => x.id === w.id) || list.find((x) => key(x.name) === key(name));
          if (!loc) {
            if (!ids.length) continue;
            loc = { id: String(w.id || ('w' + Date.now().toString(36) + list.length)), name, items: [] };
            list.push(loc);
          }
          let prev = null;
          for (const id of ids) {
            if (!list.some((x) => x.items.includes(id))) {
              loc.items.splice(prev ? loc.items.indexOf(prev) + 1 : 0, 0, id);
              any = true;
            }
            if (loc.items.includes(id)) prev = id;
          }
        }
        if (any) await I.writeWorks(list.filter((x) => x.items.length));
      }
    } catch (e) {
      console.error('[backup] werken terugzetten', e);
    }
  });

  // Instellingen: alleen overnemen waar lokaal nog de standaardwaarde staat.
  try {
    const bs = doc.settings && typeof doc.settings === 'object' ? doc.settings : null;
    if (bs) {
      const cur = await storage.getSettings();
      const patch = {};
      for (const k of Object.keys(bs)) {
        if (k === 'lastBackupAt' || bs[k] === undefined) continue;
        if (Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, k)) {
          const isDefault = stableStringify(cur[k]) === stableStringify(DEFAULT_SETTINGS[k]);
          if (isDefault && stableStringify(bs[k]) !== stableStringify(cur[k])) patch[k] = bs[k];
        } else if (!(k in cur)) {
          patch[k] = bs[k];
        }
      }
      if (Object.keys(patch).length) {
        await storage.saveSettings(patch);
        report.settings = Object.keys(patch);
      }
    }
  } catch (e) {
    console.error('[backup] instellingen', e);
  }
  say('');
  return report;
}
