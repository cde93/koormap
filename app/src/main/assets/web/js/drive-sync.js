// drive-sync.js — automatisch bijwerken via één vast bestand (bv. in Google Drive).
//
// De gebruiker wijst één keer een bestand aan (Android-opslagvenster; de app houdt blijvend
// toegang). Synchroniseren is: het bestand lezen en samenvoegen (restoreBackup, gooit nooit
// lokaal werk weg), daarna — als er hier iets veranderd is — een volledige backup terugschrijven.
// Het bestand heeft hetzelfde formaat als een gewone backup (.koorblad).
//
// Android-kant (KoorbladBridge): syncInfo() → JSON { set, name, modified, size },
// syncPick('new'|'open'), syncForget(), lezen via https://<host>/sync/file, schrijven via
// saveBegin/saveChunk + syncWriteEnd(). Antwoorden komen via window.__koorbladSync(json).

import { storage, _internal as I } from './storage.js';

const STATE_KEY = 'koorblad.sync';
const BRIDGE = typeof window !== 'undefined' ? window.KoorbladBridge : null;

let waiter = null; // wacht op een antwoord van Android (kiezen of schrijven)
if (typeof window !== 'undefined') {
  window.__koorbladSync = (json) => {
    let res;
    try { res = typeof json === 'string' ? JSON.parse(json) : json; } catch (e) { res = null; }
    if (!res || typeof res !== 'object') res = { ok: false, error: 'Onbekend antwoord van Android.' };
    const w = waiter;
    waiter = null;
    if (w) w(res);
  };
}

function ask(start) {
  if (waiter) { const w = waiter; waiter = null; w({ ok: false, cancelled: true, error: 'Afgebroken.' }); }
  return new Promise((resolve) => {
    waiter = resolve;
    try { start(); } catch (e) { waiter = null; resolve({ ok: false, error: (e && e.message) || String(e) }); }
  });
}

// Echte verbinding met Android. Tests kunnen een andere meegeven (_setTransport).
const androidTransport = BRIDGE && typeof BRIDGE.syncInfo === 'function' ? {
  info() {
    try { return JSON.parse(BRIDGE.syncInfo()) || { set: false }; } catch (e) { return { set: false }; }
  },
  pick(mode) { return ask(() => BRIDGE.syncPick(mode === 'open' ? 'open' : 'new')); },
  forget() { BRIDGE.syncForget(); },
  async read() {
    const res = await fetch('/sync/file?t=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) throw new Error('Het synchronisatiebestand kon niet gelezen worden.');
    return new Uint8Array(await res.arrayBuffer());
  },
  async write(bytes) {
    if (!BRIDGE.saveBegin('koorblad-sync.koorblad', 'application/octet-stream')) {
      throw new Error('Schrijven kon niet worden gestart.');
    }
    const CHUNK = 3 * 174762;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      if (!BRIDGE.saveChunk(I.bytesToBase64(bytes.subarray(i, Math.min(i + CHUNK, bytes.length))))) {
        throw new Error('Schrijven van het bestand mislukt.');
      }
    }
    const r = await ask(() => BRIDGE.syncWriteEnd());
    if (!r.ok) throw new Error(r.error || 'Schrijven naar het synchronisatiebestand mislukt.');
  },
} : null;

let transport = androidTransport;

function loadState() {
  try { return JSON.parse(localStorage.getItem(STATE_KEY)) || {}; } catch (e) { return {}; }
}
function saveState(patch) {
  const s = { ...loadState(), ...patch };
  try { localStorage.setItem(STATE_KEY, JSON.stringify(s)); } catch (e) { /* niet fataal */ }
  return s;
}

/** Vingerafdruk van alles wat in het bestand hoort: verandert die, dan moet er geschreven worden. */
async function localKey() {
  const fs = I.fs;
  const index = await I.readIndex();
  const parts = [];
  for (const m of index) {
    let ann = '';
    try { ann = (await fs.read('annotations/' + m.id + '.json')) || ''; } catch (e) { ann = ''; }
    parts.push([m.id, m.title, m.composer, m.label, m.fileName, m.hash, m.kind, I.hashString(ann)].join('|'));
  }
  if (fs.list) {
    try {
      for (const name of await fs.list('pending')) {
        parts.push('p|' + name + '|' + I.hashString((await fs.read('pending/' + name)) || ''));
      }
    } catch (e) { /* geen wachtlijst */ }
  }
  let extra = '';
  try { extra = JSON.stringify(await I.readConcerts()) + JSON.stringify(await I.readWorks()); } catch (e) { extra = ''; }
  return I.hashString(parts.join('\n') + '\n' + extra);
}

const stampOf = (info) => (info && info.set ? String(info.modified || 0) + ':' + String(info.size || 0) : '');

let running = null;
const listeners = new Set();
function emit(status) {
  for (const cb of listeners) { try { cb(status); } catch (e) { console.error(e); } }
}

// force: lezen én schrijven afdwingen; forceRead: alleen het lezen afdwingen.
async function runOnce({ force, forceRead } = {}) {
  const t = transport;
  if (!t) return { ok: false, skipped: true };
  let info = t.info();
  if (!info || !info.set) return { ok: false, skipped: true };
  if (info.lost) {
    const error = 'De toegang tot het synchronisatiebestand is vervallen. Kies het bestand opnieuw.';
    saveState({ error });
    return { ok: false, error };
  }
  const state = loadState();
  const out = { ok: true, read: false, written: false, changed: false, report: null };
  emit({ busy: true, text: 'Synchroniseren…' });
  const log = (...a) => { try { console.info('[sync]', ...a); } catch (e) { /* negeren */ } };

  // 1. Lezen en samenvoegen. Altijd het bestand zelf lezen en op inhoud vergelijken: de
  // opslag-app (Drive) meldt grootte en wijzigingstijd niet betrouwbaar opnieuw.
  let remoteHash = state.remoteHash || '';
  let remoteEmpty = false;
  {
    emit({ busy: true, text: 'Synchronisatiebestand lezen…' });
    const bytes = await t.read();
    remoteEmpty = !bytes.length;
    const hash = bytes.length ? bytes.length + ':' + I.hashBytes(bytes) : '';
    if (bytes.length && (force || forceRead || hash !== state.remoteHash)) {
      log('lezen: bestand ' + hash + ' (' + stampOf(info) + '), vorige keer ' + (state.remoteHash || '-'));
      const { restoreBackup } = await import('./backup.js');
      const r = await restoreBackup(bytes, { onProgress: (x) => { if (x) emit({ busy: true, text: x }); } });
      out.read = true;
      out.report = r;
      out.changed = !!(r.added.length || r.merged.length || r.concerts.length || r.unmatched.length);
      log('gelezen ' + bytes.length + ' bytes: toegevoegd ' + r.added.length + ', samengevoegd ' + r.merged.length +
        ', ongewijzigd ' + r.unchanged.length + ', mislukt ' + r.failed.length);
    }
    remoteHash = hash;
  }

  // 2. Terugschrijven, als er hier iets is dat het bestand nog niet heeft.
  let key = await localKey();
  if (force || remoteEmpty || key !== state.localKey) {
    emit({ busy: true, text: 'Synchronisatiebestand bijwerken…' });
    const { createBackup } = await import('./backup.js');
    const res = await createBackup({ includeScores: true });
    await t.write(res.bytes);
    out.written = true;
    out.bytes = res.bytes.length;
    key = await localKey(); // createBackup kan id's aanvullen in oude aantekeningen
    remoteHash = res.bytes.length + ':' + I.hashBytes(res.bytes);
    log('geschreven ' + remoteHash);
  }
  saveState({ remoteHash, localKey: key, lastAt: Date.now(), error: '' });
  return out;
}

export const driveSync = {
  /** Kan dit apparaat synchroniseren? (alleen de Android-app) */
  get available() { return !!transport; },

  /** { set, name, modified, size, lastAt, error } */
  status() {
    const info = transport ? transport.info() : { set: false };
    const st = loadState();
    return { set: !!(info && info.set), name: (info && info.name) || '', lost: !!(info && info.lost),
      modified: Number(info && info.modified) || 0, size: Number(info && info.size) || 0,
      lastAt: Number(st.lastAt) || 0, error: st.error || '' };
  },

  /** Bestand aanwijzen: 'new' (nieuw bestand maken) of 'open' (bestaand bestand). → { ok, name?, cancelled?, error? } */
  async pick(mode) {
    if (!transport) return { ok: false, error: 'Synchroniseren kan alleen in de Android-app.' };
    const r = await transport.pick(mode);
    if (r && r.ok) saveState({ remoteHash: '', localKey: '', lastAt: 0, error: '' });
    return r;
  },

  forget() {
    if (transport) transport.forget();
    try { localStorage.removeItem(STATE_KEY); } catch (e) { /* niet fataal */ }
  },

  /** Synchroniseert nu. Eén tegelijk; een tweede aanroep wacht op de lopende. */
  run(opts) {
    if (running) return running;
    running = (async () => {
      try {
        const r = await runOnce(opts || {});
        if (!r.skipped) emit({ busy: false, text: '', result: r });
        return r;
      } catch (e) {
        const error = (e && e.message) || String(e);
        console.error('[sync]', e);
        saveState({ error });
        const r = { ok: false, error };
        emit({ busy: false, text: '', result: r });
        return r;
      } finally {
        running = null;
      }
    })();
    return running;
  },

  /** cb({ busy, text, result? }) bij voortgang; geeft een afmeldfunctie terug. */
  subscribe(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
  },

  // Alleen voor tests: een andere verbinding ({ info, pick, forget, read, write }).
  _setTransport(t) { transport = t || androidTransport; },
};
