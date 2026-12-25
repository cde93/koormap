// sync.js — samenvoegbare aantekeningendocumenten (pure functies, geen DOM, geen opslag).
//
// Elk pen-groepje (`groups`), elk teken (`symbols`) en elke nootwijziging (`noteEdits`,
// id afgeleid van de positie van de noot) heeft een wereldwijd unieke `id` en
// een tijdstempel `t` (ms) van de laatste inhoudelijke wijziging. Verwijderde items laten
// een grafsteen achter in `deleted: [{ id, t }]`. Maatmarkeringen worden als één geheel
// behandeld (`marksT`), net als de voorkeuren myPart/dimOthers/hiddenParts (`prefsT`).
// `mergeDocs` voegt twee versies samen: commutatief en idempotent, nieuwste wint per item.

// noteEdits (toonhoogtewijzigingen, note-edit.js) hebben een id die uit de positie van de
// noot volgt (zie noteEditId), zodat twee apparaten die dezelfde noot wijzigen samenvallen.
// lyricEdits (tekstwijzigingen, lyric-edit.js) idem: id uit de positie van de lettergreep.
const LISTS = ['groups', 'symbols', 'noteEdits', 'lyricEdits'];
const PREF_KEYS = ['myPart', 'dimOthers', 'hiddenParts', 'tempos', 'partSounds', 'playHidden'];
// Velden die mergeDocs zelf bepaalt; alle andere velden worden ongewijzigd meegenomen.
const KNOWN = new Set(['version', 'groups', 'symbols', 'noteEdits', 'lyricEdits', 'deleted', 'measureMarks', 'marksT',
  'prefsT', 'modifiedAt', ...PREF_KEYS]);
const TOMBSTONE_MAX_AGE = 180 * 24 * 3600 * 1000;
const OLD_T = 1; // tijdstempel voor items van vóór de synchronisatie

// ---------- hulpfuncties ----------

/** JSON met gesorteerde sleutels, zodat gelijke inhoud altijd dezelfde tekst geeft. */
export function stableStringify(v) {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') {
    const s = JSON.stringify(v);
    return s === undefined ? 'null' : s;
  }
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).filter((k) => v[k] !== undefined && typeof v[k] !== 'function').sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

/** Inhoud van een item zonder tijdstempel (voor vergelijken). */
function contentKey(item) {
  if (!item || typeof item !== 'object') return stableStringify(item);
  const { t, ...rest } = item; // eslint-disable-line no-unused-vars
  return stableStringify(rest);
}

function num(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }

function hash32(s, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
    h ^= h >>> 15;
  }
  return h >>> 0;
}

const ID_RE = /^[a-z0-9]{10,64}$/;

function randomPart(n) {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  try {
    const r = new Uint8Array(n);
    crypto.getRandomValues(r);
    for (const x of r) out += abc[x % 36];
    return out;
  } catch (e) {
    for (let i = 0; i < n; i++) out += abc[Math.floor(Math.random() * 36)];
    return out;
  }
}

// ---------- id's ----------

/**
 * Deterministische id van een nootwijziging uit haar positie
 * (maatindex, originele balk, layer, rangnummer van de noot): alleen [a-z0-9], minstens 10 tekens.
 */
export function noteEditId(e) {
  const p = (v) => Math.max(0, Math.round(num(v)));
  const o = e && typeof e === 'object' ? e : {};
  return ('n' + p(o.measure) + 'x' + p(o.staff) + 'x' + p(o.layer) + 'x' + p(o.index)).padEnd(10, 'z');
}

/**
 * Deterministische id van een tekstwijziging uit haar positie
 * (maatindex, originele balk, rangnummer van de lettergreep).
 */
export function lyricEditId(e) {
  const p = (v) => Math.max(0, Math.round(num(v)));
  const o = e && typeof e === 'object' ? e : {};
  return ('l' + p(o.measure) + 'x' + p(o.staff) + 'x' + p(o.ord)).padEnd(10, 'z');
}

// Lijsten waarvan de id uit de positie volgt.
const POS_ID = { noteEdits: noteEditId, lyricEdits: lyricEditId };

function idPrefix(list) {
  return list === 'groups' ? 'g' : 's';
}

// noteEdits: id's nooit vervangen (alleen een ontbrekende/ongeldige id uit de positie
// afleiden); twee items met dezelfde id → het nieuwste blijft (deterministisch).
function ensureNoteEditIds(arr, idOf = noteEditId) {
  let changed = false;
  const best = new Map();
  for (const it of arr) {
    if (!it || typeof it !== 'object') continue;
    if (typeof it.id !== 'string' || !ID_RE.test(it.id)) { it.id = idOf(it); changed = true; }
    if (typeof it.t !== 'number' || !isFinite(it.t)) { it.t = OLD_T; changed = true; }
    const cur = best.get(it.id);
    if (!cur || pick(num(cur.t), stableStringify(cur), num(it.t), stableStringify(it)) === 'b') best.set(it.id, it);
  }
  for (let i = arr.length - 1; i >= 0; i--) {
    const it = arr[i];
    if (it && typeof it === 'object' && best.get(it.id) !== it) { arr.splice(i, 1); changed = true; }
  }
  return changed;
}

/** Wereldwijd unieke id: prefix + tijd + willekeurig, alleen [a-z0-9]. */
export function newId(prefix) {
  const p = String(prefix || 'x').toLowerCase().replace(/[^a-z0-9]/g, '') || 'x';
  return p + Date.now().toString(36) + randomPart(8);
}

/**
 * Eenmalige migratie: items zonder (geldige, unieke) id krijgen er een, items zonder
 * tijdstempel krijgen t = OLD_T. De nieuwe id is afgeleid van de inhoud, zodat twee
 * apparaten die hetzelfde oude document migreren dezelfde id's krijgen.
 * Muteert `doc`; geeft true terug als er iets veranderd is.
 */
export function ensureIds(doc) {
  if (!doc || typeof doc !== 'object') return false;
  let changed = false;
  for (const list of LISTS) {
    const arr = doc[list];
    if (!Array.isArray(arr)) continue;
    if (POS_ID[list]) {
      if (ensureNoteEditIds(arr, POS_ID[list])) changed = true;
      continue;
    }
    const prefix = idPrefix(list);
    const seen = new Set();
    for (const it of arr) if (it && typeof it === 'object' && ID_RE.test(it.id)) seen.add(it.id);
    const used = new Set();
    for (const it of arr) {
      if (!it || typeof it !== 'object') continue;
      let ok = typeof it.id === 'string' && ID_RE.test(it.id) && !used.has(it.id);
      if (!ok) {
        // Afgeleid van de inhoud (+ volgnummer bij botsingen).
        const { id: _i, t: _t, ...rest } = it; // eslint-disable-line no-unused-vars
        const s = stableStringify(rest);
        const base = prefix + 'm' + hash32(s, 0x811c9dc5).toString(36).padStart(7, '0') +
          hash32(s, 0x9747b28c).toString(36).padStart(7, '0');
        let id = base;
        for (let k = 1; used.has(id) || (seen.has(id) && id !== it.id); k++) id = base + 'n' + k;
        it.id = id;
        changed = true;
      }
      used.add(it.id);
      if (typeof it.t !== 'number' || !isFinite(it.t)) { it.t = OLD_T; changed = true; }
    }
  }
  if (doc.deleted != null && !Array.isArray(doc.deleted)) { doc.deleted = []; changed = true; }
  return changed;
}

// ---------- tijdstempels bij opslaan ----------

/**
 * Vergelijkt `doc` met de laatst opgeslagen momentopname `prev` en zet tijdstempels.
 * Muteert `doc` (alleen `t` op items, `deleted`, `marksT`, `prefsT`, `modifiedAt`).
 * Geeft true terug als er iets veranderd is.
 */
export function stampChanges(prev, doc, now) {
  if (!doc || typeof doc !== 'object') return false;
  now = num(now) || Date.now();
  let changed = false;
  const deleted = Array.isArray(doc.deleted) ? doc.deleted.filter((d) => d && typeof d.id === 'string') : [];
  const tomb = new Map(deleted.map((d) => [d.id, d]));
  let tombChanged = deleted.length !== (Array.isArray(doc.deleted) ? doc.deleted.length : 0);

  for (const list of LISTS) {
    const cur = Array.isArray(doc[list]) ? doc[list] : [];
    const before = new Map();
    if (prev && Array.isArray(prev[list])) {
      for (const it of prev[list]) if (it && typeof it.id === 'string') before.set(it.id, it);
    }
    const present = new Set();
    for (const it of cur) {
      if (!it || typeof it !== 'object') continue;
      if (typeof it.id !== 'string' || !it.id) it.id = POS_ID[list] ? POS_ID[list](it) : newId(idPrefix(list));
      present.add(it.id);
      const old = before.get(it.id);
      if (tomb.has(it.id)) {
        // Teruggekomen (ongedaan maken / opnieuw): grafsteen weg, nieuw tijdstempel.
        tomb.delete(it.id);
        tombChanged = true;
        it.t = now;
        changed = true;
      } else if (!old) {
        // Zonder momentopname weten we niet wat nieuw is: alleen ontbrekende t aanvullen.
        if (prev || typeof it.t !== 'number' || !isFinite(it.t)) {
          it.t = now;
          changed = true;
        }
      } else if (contentKey(it) !== contentKey(old)) {
        it.t = now;
        changed = true;
      } else if (typeof it.t !== 'number' || !isFinite(it.t)) {
        // Inhoud gelijk, alleen het tijdstempel ontbrak (bijv. een kloon uit de geschiedenis).
        it.t = typeof old.t === 'number' ? old.t : OLD_T;
      } else if (typeof old.t === 'number' && it.t !== old.t) {
        // Kloon met een ander (ouder) tijdstempel maar dezelfde inhoud: houd het opgeslagen.
        it.t = old.t;
      }
    }
    // Verdwenen items krijgen een grafsteen.
    for (const id of before.keys()) {
      if (!present.has(id) && !tomb.has(id)) {
        tomb.set(id, { id, t: now });
        tombChanged = true;
        changed = true;
      }
    }
  }

  // Oude grafstenen opruimen.
  for (const [id, d] of Array.from(tomb)) {
    if (num(d.t) && now - num(d.t) > TOMBSTONE_MAX_AGE) { tomb.delete(id); tombChanged = true; }
  }
  if (tombChanged || doc.deleted !== undefined) {
    if (tomb.size || doc.deleted !== undefined) {
      doc.deleted = Array.from(tomb.values()).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
  }

  // Maatmarkeringen als één geheel.
  const prevMarks = stableStringify(prev ? prev.measureMarks || [] : []);
  if (prev && stableStringify(doc.measureMarks || []) !== prevMarks) {
    doc.marksT = now;
    changed = true;
  }
  // Voorkeuren als één geheel.
  if (prev) {
    const pk = (d) => stableStringify(PREF_KEYS.map((k) => (d[k] === undefined ? null : d[k])));
    if (pk(doc) !== pk(prev)) {
      doc.prefsT = now;
      changed = true;
    }
  }
  if (changed) doc.modifiedAt = now;
  return changed;
}

// ---------- samenvoegen ----------

/** Kiest deterministisch tussen twee kandidaten met tijdstempel: hoogste t, anders grootste tekst. */
function pick(ta, ka, tb, kb) {
  if (ta !== tb) return ta > tb ? 'a' : 'b';
  return ka >= kb ? 'a' : 'b';
}

function byTThenId(x, y) {
  const d = num(x.t) - num(y.t);
  if (d) return d;
  return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
}

/**
 * Voegt twee aantekeningendocumenten samen tot een nieuw document.
 * Muteert de invoer niet. merge(a,b) ≡ merge(b,a) en merge(a,a) ≡ a.
 */
export function mergeDocs(a, b) {
  a = a && typeof a === 'object' ? clone(a) : {};
  b = b && typeof b === 'object' ? clone(b) : {};
  ensureIds(a);
  ensureIds(b);

  // Basis voor onbekende velden: het nieuwste document (gelijkspel: grootste tekst).
  const keyOf = (d) => stableStringify(d);
  const newer = pick(num(a.modifiedAt), keyOf(a), num(b.modifiedAt), keyOf(b)) === 'a' ? a : b;
  const older = newer === a ? b : a;
  const out = {};
  for (const src of [older, newer]) {
    for (const k of Object.keys(src)) if (!KNOWN.has(k) && src[k] !== undefined) out[k] = clone(src[k]);
  }
  out.version = Math.max(num(a.version), num(b.version)) || 1;

  // Grafstenen: per id de hoogste t.
  const tomb = new Map();
  for (const d of [...(a.deleted || []), ...(b.deleted || [])]) {
    if (!d || typeof d.id !== 'string') continue;
    const cur = tomb.get(d.id);
    if (!cur || num(d.t) > num(cur.t)) tomb.set(d.id, { id: d.id, t: num(d.t) });
  }

  // Items: vereniging op id, hoogste t wint; grafsteen wint bij t ≥ item.t.
  const surviving = new Set();
  for (const list of LISTS) {
    const map = new Map();
    for (const src of [a, b]) {
      for (const it of Array.isArray(src[list]) ? src[list] : []) {
        if (!it || typeof it !== 'object' || typeof it.id !== 'string') continue;
        const cur = map.get(it.id);
        if (!cur) { map.set(it.id, it); continue; }
        const w = pick(num(cur.t), stableStringify(cur), num(it.t), stableStringify(it));
        if (w === 'b') map.set(it.id, it);
      }
    }
    const items = [];
    for (const it of map.values()) {
      const d = tomb.get(it.id);
      if (d && num(d.t) >= num(it.t)) continue; // verwijderd
      surviving.add(it.id);
      items.push(it);
    }
    items.sort(byTThenId);
    if (items.length || Array.isArray(a[list]) || Array.isArray(b[list])) out[list] = items;
  }
  // Grafstenen van items die het gewonnen hebben vervallen.
  const deleted = Array.from(tomb.values()).filter((d) => !surviving.has(d.id))
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  if (deleted.length || a.deleted !== undefined || b.deleted !== undefined) out.deleted = deleted;

  // Maatmarkeringen: lijst met de hoogste marksT.
  {
    const ka = stableStringify(a.measureMarks || []), kb = stableStringify(b.measureMarks || []);
    const src = pick(num(a.marksT), ka, num(b.marksT), kb) === 'a' ? a : b;
    out.measureMarks = Array.isArray(src.measureMarks) ? clone(src.measureMarks) : [];
    const mt = Math.max(num(a.marksT), num(b.marksT));
    if (mt) out.marksT = mt;
  }
  // Voorkeuren: set met de hoogste prefsT.
  {
    const pk = (d) => stableStringify(PREF_KEYS.map((k) => (d[k] === undefined ? null : d[k])));
    const src = pick(num(a.prefsT), pk(a), num(b.prefsT), pk(b)) === 'a' ? a : b;
    for (const k of PREF_KEYS) if (src[k] !== undefined) out[k] = clone(src[k]);
    const pt = Math.max(num(a.prefsT), num(b.prefsT));
    if (pt) out.prefsT = pt;
  }
  const mod = Math.max(num(a.modifiedAt), num(b.modifiedAt));
  if (mod) out.modifiedAt = mod;
  return out;
}

/** Canonieke tekst van een document (om te zien of samenvoegen iets veranderde). */
export function docKey(doc) {
  return stableStringify(mergeDocs(doc, doc));
}
