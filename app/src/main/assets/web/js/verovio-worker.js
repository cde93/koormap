// verovio-worker.js — Verovio (WASM) in een Web Worker voor Koormap [A]
//
// Klassieke worker (geen module): laadt vendor/verovio-toolkit-wasm.js met importScripts
// (de wasm zit daarin ingebed) en doet alle zware Verovio-stappen, zodat de hoofdthread
// (pen, bladeren) niet bevriest. Eén langlevende worker voor de hele app (zie engine.js).
//
// Berichten van de hoofdthread: { id, cmd, ... }
//   init                                  → done
//   source { xml, srcKey }                → done      (opschonen en bewaren)
//   job { srcKey, hidden, xml?, filterKey?, options, preview?, anchor, render,
//         relayout, expectParts }         → [preview] [pages] → done | superseded | error
//   render { key, page }                  → done { svg }  (svg null bij verouderde key)
//   cancel { srcKey, release }            → done
//   notes { key, page, edits }            → done { key, changed, page, svg, noteMarks }
//   noteInfo { key, noteId }              → done { key, info }
//   noteId { key, pos }                   → done { key, noteId }
// job kan ook { noteEdits, staffMap } meekrijgen (toonhoogtewijzigingen, zie makeNoteEditor).
// Antwoorden: { id, type, data?, error?, fatal?, filterFailed? }
//
// In een worker is er geen DOMParser: MusicXML en MEI worden hier op tekstniveau
// (reguliere expressies, kleine tokenizer) verwerkt.

'use strict';

const VENDOR_URL = '../vendor/verovio-toolkit-wasm.js';

let tk = null;
let initPromise = null;
let src = null;          // opgeschoonde MusicXML van het huidige stuk
let srcKey = 0;
let filtered = { key: null, xml: null };
let latestJob = 0;       // id van de nieuwste opdracht; oudere breken af bij een rustpunt
let docKey = 0;
let cur = { key: 0 };    // wat er nu in Verovio geladen is
const queue = [];
let running = false;
let desiredEdits = [];   // gewenste toonhoogtewijzigingen (laatst ontvangen lijst)

// ---- hulpjes ----------------------------------------------------------------

function post(msg, transfer) {
  try {
    self.postMessage(msg, transfer || []);
  } catch (e) {
    // bijv. als overdragen mislukt: zonder transfer nogmaals
    try { self.postMessage(msg); } catch (e2) { /* niets meer aan te doen */ }
  }
}

function errText(e) {
  if (!e) return 'Onbekende fout';
  return e.message ? String(e.message) : String(e);
}

// Een wasm-abort (geheugen, interne fout) maakt de module onbruikbaar.
let fatalSeen = false;
function isFatal(e) {
  if (!e) return false;
  const fatal = !!e.fatal ||
    (typeof WebAssembly !== 'undefined' && WebAssembly.RuntimeError && e instanceof WebAssembly.RuntimeError) ||
    /Aborted\(|out of memory|RuntimeError/i.test(errText(e));
  if (fatal && !fatalSeen) {
    // één keer vastleggen waar het misging: daarna is de module onbruikbaar
    fatalSeen = true;
    try { console.warn('[verovio-worker] fatale fout: ' + errText(e) + '\n' + (e.stack || '') + '\nwaar: ' + (new Error('hier').stack || '')); } catch (x) { /* negeren */ }
  }
  return fatal;
}

function pause() {
  return new Promise((resolve) => setTimeout(resolve, 4));
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function firstNumber(s) {
  if (s == null) return null;
  const m = String(s).match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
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
const attrReCache = new Map();
function attrVal(tag, name) {
  let re = attrReCache.get(name);
  if (!re) {
    re = new RegExp('\\s' + name.replace(/[.:]/g, '\\$&') + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')');
    attrReCache.set(name, re);
  }
  const m = re.exec(tag);
  if (!m) return null;
  return decodeEntities(m[1] != null ? m[1] : m[2]);
}

// ---- MusicXML (tekst) ---------------------------------------------------------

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

// Zelfde als cleanMusicXml in engine.js: dubbele <lyric>-elementen op één noot weghalen.
function cleanMusicXml(xml) {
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

// ---- tempo's meenemen bij het verbergen van partijen ----
// MusicXML zet een tempo (<sound tempo> of metronoomcijfer) in één partij, meestal de bovenste.
// Wordt die verborgen, dan zou het tempo uit beeld én uit het afspelen verdwijnen. Daarom gaan
// die aanduidingen naar de eerste partij die blijft, op dezelfde tel in dezelfde maat.
const RE_TEMPO_DIR = /<sound\b[^>]*\btempo=|<metronome\b/;
const RE_MEASURE_ITEM = /<(note|backup|forward|direction)\b[\s\S]*?<\/\1>/g;

function durationOf(s) {
  const m = /<duration>\s*([\d.]+)\s*<\/duration>/.exec(s);
  return m ? Number(m[1]) || 0 : 0;
}

// Maten van één <part>-blok: [{ s, e }] (tekstposities van <measure …> t/m </measure>).
function measureSpans(part) {
  const spans = [];
  let p = 0;
  for (;;) {
    const s = part.indexOf('<measure', p);
    if (s < 0) break;
    const e = part.indexOf('</measure>', s);
    if (e < 0) break;
    spans.push({ s, e: e + 10 });
    p = e + 10;
  }
  return spans;
}

// → Map(maatnummer vanaf 0 → [{ q: plaats in kwartnoten vanaf het begin van de maat, xml }]) of null
function tempoDirections(part) {
  if (!RE_TEMPO_DIR.test(part)) return null;
  const map = new Map();
  let div = 1;
  measureSpans(part).forEach((sp, k) => {
    const txt = part.slice(sp.s, sp.e);
    const dv = /<divisions>\s*([\d.]+)\s*<\/divisions>/.exec(txt);
    if (dv && Number(dv[1]) > 0) div = Number(dv[1]);
    if (!RE_TEMPO_DIR.test(txt)) return;
    let t = 0;
    let m;
    RE_MEASURE_ITEM.lastIndex = 0;
    while ((m = RE_MEASURE_ITEM.exec(txt))) {
      const it = m[0];
      if (m[1] === 'direction') {
        if (!RE_TEMPO_DIR.test(it)) continue;
        if (!map.has(k)) map.set(k, []);
        map.get(k).push({ q: t / div, xml: it.replace(/<staff>[\s\S]*?<\/staff>|<voice>[\s\S]*?<\/voice>/g, '') });
      } else if (m[1] === 'backup') t -= durationOf(it);
      else if (m[1] === 'forward') t += durationOf(it);
      else if (it.indexOf('<chord') < 0 && it.indexOf('<grace') < 0) t += durationOf(it);
    }
  });
  return map;
}

// Zet de meegenomen tempo's in de eerste <part> van body.
function injectTempos(body, carry) {
  const ps = body.search(/<part(?=[\s>])[^>]*>/);
  const pe = ps >= 0 ? body.indexOf('</part>', ps) : -1;
  if (ps < 0 || pe < 0) return body;
  const part = body.slice(ps, pe);
  const out = [];
  let pos = 0;
  let div = 1;
  measureSpans(part).forEach((sp, k) => {
    const txt = part.slice(sp.s, sp.e);
    const dv = /<divisions>\s*([\d.]+)\s*<\/divisions>/.exec(txt);
    if (dv && Number(dv[1]) > 0) div = Number(dv[1]);
    const list = carry.get(k);
    if (!list) return;
    // invoegplekken: begin van elke noot/sprong van de eerste stem, met de tijd tot daar
    const slots = [];
    let t = 0;
    let m;
    RE_MEASURE_ITEM.lastIndex = 0;
    while ((m = RE_MEASURE_ITEM.exec(txt))) {
      const it = m[0];
      if (m[1] === 'backup') break; // alleen de eerste stem
      if (m[1] === 'direction') continue;
      if (m[1] === 'note' && (it.indexOf('<chord') >= 0 || it.indexOf('<grace') >= 0)) continue;
      slots.push({ at: m.index, q: t / div });
      t += durationOf(it);
    }
    const endAt = txt.lastIndexOf('</measure>');
    const ins = new Map(); // tekstpositie → xml
    for (const d of list) {
      let at = endAt;
      for (const s of slots) if (s.q >= d.q - 1e-6) { at = s.at; break; }
      ins.set(at, (ins.get(at) || '') + d.xml);
    }
    const keys = Array.from(ins.keys()).sort((a, b) => a - b);
    let mp = 0;
    let res = '';
    for (const at of keys) { res += txt.slice(mp, at) + ins.get(at); mp = at; }
    res += txt.slice(mp);
    out.push(part.slice(pos, sp.s), res);
    pos = sp.e;
  });
  if (!out.length) return body;
  out.push(part.slice(pos));
  return body.slice(0, ps) + out.join('') + body.slice(pe);
}

function filterError(msg) {
  const e = new Error('Partijen filteren (tekst) mislukt: ' + msg);
  e.filterFailed = true;
  return e;
}

// Verwijdert de partijen met deze id's: <score-part> in <part-list> (plus lege
// <part-group>-paren, zoals removeEmptyGroups in engine.js) en de <part>-blokken.
function filterText(xml, hidden, expectParts) {
  const ls = xml.search(/<part-list[\s>]/);
  const le = ls >= 0 ? xml.indexOf('</part-list>', ls) : -1;
  if (ls < 0 || le < 0) throw filterError('geen <part-list>');
  const list = xml.slice(ls, le);
  const itemRe = /<score-part(?=[\s>])[^>]*>[\s\S]*?<\/score-part>|<part-group(?=[\s>\/])[^>]*?\/>|<part-group(?=[\s>])[^>]*>[\s\S]*?<\/part-group>/g;
  const items = [];
  let m;
  while ((m = itemRe.exec(list))) {
    const t = m[0];
    const open = t.slice(0, t.indexOf('>') + 1);
    const it = { s: m.index, e: m.index + t.length };
    if (t.lastIndexOf('<score-part', 0) === 0) {
      it.kind = 'sp';
      it.id = attrVal(open, 'id') || '';
    } else {
      it.kind = 'pg';
      it.type = attrVal(open, 'type');
      it.num = attrVal(open, 'number') || '1';
    }
    items.push(it);
  }
  const del = [];
  const groups = new Map(); // nummer -> { it, members }
  let kept = 0;
  for (const it of items) {
    if (it.kind === 'sp') {
      if (hidden.has(it.id)) { del.push(it); continue; }
      kept++;
      for (const g of groups.values()) g.members++;
    } else if (it.type === 'start') {
      const prev = groups.get(it.num);
      if (prev && prev.members === 0) del.push(prev.it);
      groups.set(it.num, { it, members: 0 });
    } else if (it.type === 'stop') {
      const g = groups.get(it.num);
      if (g) {
        if (g.members === 0) { del.push(g.it); del.push(it); }
        groups.delete(it.num);
      }
    }
  }
  for (const g of groups.values()) if (g.members === 0) del.push(g.it);
  if (!kept) throw filterError('geen partij over');
  if (expectParts && kept !== expectParts) throw filterError('aantal partijen klopt niet (' + kept + ' ≠ ' + expectParts + ')');
  del.sort((a, b) => a.s - b.s);
  let newList = '';
  let p = 0;
  for (const d of del) {
    if (d.s < p) continue;
    newList += list.slice(p, d.s);
    p = d.e;
  }
  newList += list.slice(p);

  // <part>-blokken (partwise onder de wortel, timewise binnen elke <measure>)
  const rest = xml.slice(le);
  const partRe = /<part(?=[\s>\/])[^>]*>/g;
  const out = [];
  let pos = 0;
  let removed = 0;
  let carry = null; // tempo's uit de eerste verborgen partij die ze heeft: Map(maatnr → [{ q, xml }])
  while ((m = partRe.exec(rest))) {
    const tag = m[0];
    const selfClose = tag.charCodeAt(tag.length - 2) === 47;
    let end = m.index + tag.length;
    if (!selfClose) {
      const close = rest.indexOf('</part>', end);
      if (close < 0) throw filterError('</part> ontbreekt');
      end = close + 7;
    }
    if (hidden.has(attrVal(tag, 'id') || '')) {
      // tempo-aanduidingen staan meestal alleen in de bovenste partij: meenemen als die verdwijnt
      if (!carry && !selfClose) carry = tempoDirections(rest.slice(m.index, end));
      out.push(rest.slice(pos, m.index));
      pos = end;
      removed++;
    }
    partRe.lastIndex = end;
  }
  if (!removed) throw filterError('geen <part> verwijderd');
  out.push(rest.slice(pos));
  let body = out.join('');
  if (carry && carry.size && !RE_TEMPO_DIR.test(body)) body = injectTempos(body, carry);
  return xml.slice(0, ls) + newList + body;
}

// Laatste match van een (globale) regex in s, of ''.
function lastMatch(s, re) {
  let last = '';
  let m;
  re.lastIndex = 0;
  while ((m = re.exec(s))) last = m[0];
  return last;
}

function collectByNumber(s, re, map, def) {
  let m;
  re.lastIndex = 0;
  while ((m = re.exec(s))) {
    const t = m[0];
    const open = t.slice(0, t.indexOf('>') + 1);
    const n = attrVal(open, 'number');
    map.set(n == null ? def : n, t);
  }
}

// Stand van sleutel, maat, sleutels per balk enz. aan het eind van deze maten, als één
// <attributes>-element (voor een voorvertoning die midden in het stuk begint).
function carryAttributes(text) {
  const attrRe = /<attributes(?=[\s>])[^>]*>([\s\S]*?)<\/attributes>/g;
  let divisions = '';
  let staves = '';
  const keys = new Map();
  const times = new Map();
  const clefs = new Map();
  const details = new Map();
  const transp = new Map();
  let any = false;
  let m;
  while ((m = attrRe.exec(text))) {
    const s = m[1];
    any = true;
    let x = lastMatch(s, /<divisions>[\s\S]*?<\/divisions>/g);
    if (x) divisions = x;
    x = lastMatch(s, /<staves>[\s\S]*?<\/staves>/g);
    if (x) staves = x;
    collectByNumber(s, /<key(?=[\s>])[^>]*>[\s\S]*?<\/key>/g, keys, '');
    collectByNumber(s, /<time(?=[\s>])[^>]*>[\s\S]*?<\/time>/g, times, '');
    collectByNumber(s, /<clef(?=[\s>])[^>]*>[\s\S]*?<\/clef>/g, clefs, '1');
    collectByNumber(s, /<staff-details(?=[\s>\/])[^>]*?(?:\/>|>[\s\S]*?<\/staff-details>)/g, details, '1');
    collectByNumber(s, /<transpose(?=[\s>])[^>]*>[\s\S]*?<\/transpose>/g, transp, '');
  }
  if (!any) return '';
  const vals = (map) => Array.from(map.values()).join('');
  // volgorde volgens het MusicXML-schema
  // De maatsoort geldt al langer en staat in de volledige indeling dus niet aan het begin
  // van deze regel: onzichtbaar meegeven, anders kost ze breedte en verspringt de indeling.
  const hiddenTimes = vals(times).replace(/<time(?=[\s>])([^>]*)>/g, (t, rest) =>
    '<time' + rest.replace(/\sprint-object\s*=\s*("[^"]*"|'[^']*')/, '') + ' print-object="no">');
  return '<attributes>' + divisions + vals(keys) + hiddenTimes + staves + vals(clefs) +
    vals(details) + vals(transp) + '</attributes>';
}

// Knipt per <part> alles buiten de maten [start, start+count) weg (alleen partwise).
// → { xml, total, start, end } of null.
function sliceMusicXml(xml, start, count, breaks) {
  if (xml.search(/<score-partwise[\s>]/) < 0) return null;
  const partRe = /<part(?=[\s>\/])[^>]*>/g;
  const mRe = /<measure(?=[\s>\/])/g;
  const out = [];
  let pos = 0;
  let total = -1;
  let a0 = -1;
  let b0 = -1;
  // Onthouden indeling: alleen bruikbaar als het venster op een paginabegin start.
  let sysSet = null;
  let pgSet = null;
  if (breaks && Array.isArray(breaks.sys) && Array.isArray(breaks.pg)) {
    pgSet = new Set(breaks.pg);
    sysSet = new Set(breaks.sys);
  }
  let forced = false;
  let inserted = 0;
  let firstPart = true;
  let m;
  while ((m = partRe.exec(xml))) {
    const tag = m[0];
    if (tag.charCodeAt(tag.length - 2) === 47) continue; // <part/>
    const bodyStart = m.index + tag.length;
    const end = xml.indexOf('</part>', bodyStart);
    if (end < 0) return null;
    const body = xml.slice(bodyStart, end);
    const starts = [];
    mRe.lastIndex = 0;
    let mm;
    while ((mm = mRe.exec(body))) starts.push(mm.index);
    if (!starts.length) return null;
    if (total < 0) total = starts.length;
    const a = clamp(start | 0, 0, starts.length - 1);
    const b = Math.min(a + Math.max(1, count | 0), starts.length);
    if (a0 < 0) { a0 = a; b0 = b; }
    let win;
    if (pgSet && (a === 0 || pgSet.has(a)) && breaks.total === starts.length) {
      // per maat: wissels uit de bron weg, in de eerste partij de onthouden wissels erin
      const bits = [];
      for (let k = a; k < b; k++) {
        let bit = dropSourceBreaks(body.slice(starts[k], k + 1 < starts.length ? starts[k + 1] : body.length));
        if (firstPart && k > a && sysSet.has(k)) {
          const gt = bit.indexOf('>');
          if (gt > 0 && bit.charAt(gt - 1) !== '/') {
            bit = bit.slice(0, gt + 1) + (pgSet.has(k) ? '<print new-page="yes"/>' : '<print new-system="yes"/>') + bit.slice(gt + 1);
            inserted++;
          }
        }
        bits.push(bit);
      }
      win = bits.join('');
      forced = true;
    } else {
      pgSet = null;
      forced = false;
      win = dropSourceBreaks(body.slice(starts[a], b < starts.length ? starts[b] : body.length));
    }
    firstPart = false;
    if (a > 0) {
      const carry = carryAttributes(body.slice(starts[0], starts[a]));
      const gt = win.indexOf('>');
      if (carry && gt > 0 && win.charAt(gt - 1) !== '/') win = win.slice(0, gt + 1) + carry + win.slice(gt + 1);
    }
    out.push(xml.slice(pos, bodyStart), body.slice(0, starts[0]), win);
    pos = end;
    partRe.lastIndex = end + 7;
  }
  if (total < 0) return null;
  out.push(xml.slice(pos));
  let res = out.join('');
  if (a0 > 0) res = shortPartNames(res);
  return { xml: res, total, start: a0, end: b0, forced, inserted };
}

// Voorvertoning die midden in het stuk begint: de eerste regel krijgt de afgekorte
// partijnamen ("S." in plaats van "Soprani"), net als die regel in de volledige indeling.
// Anders passen er minder maten op de eerste regel en verspringt de indeling zodra het
// hele stuk klaar is.
function shortPartNames(xml) {
  const ls = xml.search(/<part-list[\s>]/);
  const le = ls >= 0 ? xml.indexOf('</part-list>', ls) : -1;
  if (ls < 0 || le < 0) return xml;
  const swap = (block, name, abbr) => {
    const am = new RegExp('<' + abbr + '(?=[\\s>])[^>]*>([\\s\\S]*?)</' + abbr + '>').exec(block);
    // geen afkorting: Verovio zet dan op vervolgregels geen naam, dus hier ook niet
    const short = am ? am[1] : '';
    return block
      .replace(new RegExp('<' + name + '-display(?=[\\s>])[^>]*>[\\s\\S]*?</' + name + '-display>', 'g'), '')
      .replace(new RegExp('(<' + name + '(?=[\\s>])[^>]*>)[\\s\\S]*?(</' + name + '>)'), '$1' + short.replace(/\$/g, '$$$$') + '$2')
      .replace(new RegExp('<' + name + '(?=[\\s>/])[^>]*/>'), '<' + name + '>' + short.replace(/\$/g, '$$$$') + '</' + name + '>');
  };
  const list = xml.slice(ls, le)
    .replace(/<score-part(?=[\s>])[^>]*>[\s\S]*?<\/score-part>/g, (b) => swap(b, 'part-name', 'part-abbreviation'))
    .replace(/<part-group(?=[\s>])[^>]*>[\s\S]*?<\/part-group>/g, (b) => swap(b, 'group-name', 'group-abbreviation'));
  return xml.slice(0, ls) + list + xml.slice(le);
}

function getFiltered(job, hk) {
  const key = srcKey + '|' + hk;
  if (filtered.key === key) return filtered.xml;
  let xml;
  if (typeof job.xml === 'string') xml = cleanMusicXml(job.xml); // op de hoofdthread gefilterd (terugval)
  else if (!job.hidden || !job.hidden.length) xml = src;
  else xml = filterText(src, new Set(job.hidden.map(String)), job.expectParts | 0);
  filtered = { key, xml };
  return xml;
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
  let baked = false;        // de wijzigingen zitten in de ingelezen tekst (zie bake)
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

  let bakeTo = null; // Map id → { attribuut: waarde } tijdens bake()
  function set(id, attribute, value) {
    if (bakeTo) {
      let o = bakeTo.get(id);
      if (!o) bakeTo.set(id, (o = {}));
      o[attribute] = String(value);
      return true;
    }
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
      if (failed.has(key) || (page > 0 && pageOfEdit(e) !== page)) continue;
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
      if (page <= 0 || (pageOf(a.rec.local) | 0) === page) todo.push({ key, rec: a.rec, e: null });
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
        if (baked) return;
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
      baked = false;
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
      if (baked || (cur && cur.ov)) {
        // alles zit al in de ingelezen tekst (bake), zie plainBake en ovReload
        const out = tk.renderToSVG(p, false);
        lastRendered = p;
        return out;
      }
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
    // De MEI-tekst van dit document (zonder wijzigingen).
    text() { return ready ? mei : ''; },
    // Zijn er gewenste wijzigingen die in dit document vallen?
    wants() {
      if (!ready) return false;
      for (const e of desired.values()) { const l = e.measure - offset; if (l >= 0 && l < count) return true; }
      return false;
    },
    get baked() { return baked; },
    // Het document is weer zonder wijzigingen ingelezen: terug naar bewerken per bladzijde.
    unbake() {
      applied = new Map();
      failed = new Set();
      unfixed = new Set();
      baked = false;
      lastRendered = 0;
    },
    // Zet alle gewenste wijzigingen van het hele document in de MEI-tekst zelf (toonhoogte,
    // octaaf, voorteken) en geeft die tekst terug om in te lezen. Verovio's eigen
    // bewerkfunctie (tk.edit) blijft dan buiten spel: daarna loopt Verovio vast zodra de
    // bladzijden in willekeurige volgorde gezet worden.
    // Dit document is daarna 'vers ingelezen met alles toegepast'.
    bake(text) {
      applied = new Map();
      failed = new Set();
      unfixed = new Set();
      lastRendered = 0;
      if (!ready) return text;
      baked = true;
      const patch = new Map();
      bakeTo = patch;
      try {
        for (const w of workFor(0)) applyOne(w);
      } finally {
        bakeTo = null;
      }
      if (!patch.size) return text;
      let hit = 0;
      const out = text.replace(/<(?:note|accid)\b[^>]*>/g, (tag) => {
        const o = patch.get(neAttr(tag, 'xml:id'));
        if (!o) return tag;
        hit++;
        let t = tag;
        for (const name of Object.keys(o)) {
          const val = o[name];
          const re = new RegExp('\\s' + name + '\\s*=\\s*(?:"[^"]*"|\'[^\']*\')');
          if (re.test(t)) t = val === '' ? t.replace(re, '') : t.replace(re, ' ' + name + '="' + val + '"');
          else if (val !== '') t = t.replace(/\s*(\/?)>$/, ' ' + name + '="' + val + '"$1>');
        }
        return t;
      });
      if (hit !== patch.size) console.warn('[noten] ' + (patch.size - hit) + ' van ' + patch.size + ' gewijzigde noten niet gevonden in de tekst');
      return out;
    },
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

// ---- Verovio --------------------------------------------------------------------

function init() {
  if (initPromise) return initPromise;
  initPromise = new Promise((resolve, reject) => {
    try {
      importScripts(VENDOR_URL);
    } catch (e) {
      reject(new Error('Verovio kon niet geladen worden in de worker: ' + errText(e)));
      return;
    }
    const v = self.verovio;
    if (!v || !v.module || typeof v.toolkit !== 'function') {
      reject(new Error('Verovio is niet geladen in de worker.'));
      return;
    }
    const mod = v.module;
    let done = false;
    let poll = null;
    let timer = null;
    let heapSeenAt = 0;
    const finish = () => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      try {
        try {
          if (typeof v.enableLog === 'function') v.enableLog(v.LOG_ERROR != null ? v.LOG_ERROR : 1);
        } catch (e) { /* niet kritiek */ }
        tk = new v.toolkit();
        resolve();
      } catch (e) {
        reject(e);
      }
    };
    const prev = mod.onRuntimeInitialized;
    mod.onRuntimeInitialized = function () {
      try {
        if (typeof prev === 'function') prev.apply(this, arguments);
      } catch (e) { /* negeren */ }
      finish();
    };
    // vangnet (zie engine.js): runtime was al klaar of de handler werd overschreven
    poll = setInterval(() => {
      if (!mod.HEAPU8) return;
      if (!heapSeenAt) heapSeenAt = Date.now();
      if (Date.now() - heapSeenAt > 1500) finish();
    }, 100);
    timer = setTimeout(() => {
      if (done) return;
      done = true;
      clearInterval(poll);
      reject(new Error('Verovio start niet op in de worker (time-out).'));
    }, 85000);
  });
  initPromise.catch(() => { /* foutmelding gaat via het antwoord */ });
  return initPromise;
}

// Toonhoogtewijzigingen op het geladen document (zie makeNoteEditor).
let ne = makeNoteEditor(() => tk);

// Lege balken per regel weglaten. Verovio doet dat alleen als de <scoreDef> optimize="true"
// heeft, en dat is vanuit MusicXML niet te zetten. Daarom: het geladen stuk als MEI
// teruglezen, dat kenmerk toevoegen en de MEI laden (id's en regelwissels blijven gelijk).
// Lukt dat niet, dan blijft het stuk zonder weglaten geladen.
// Verovio laat in een regel met een fermate of een tempo-aanduiding alle balken staan, ook de
// lege. Daarom worden die twee vóór het laden anders genoteerd (als <dir>): het beeld blijft
// gelijk, maar ze houden het weglaten niet meer tegen.
//  - fermate → <dir> met het fermateteken op dezelfde noot;
//  - tempo → <dir> met dezelfde tekst, op de oorspronkelijke balk én op de bovenste balk die in
//    die maat noten heeft (is de oorspronkelijke balk weggelaten, dan staat het tempo daar);
//    bij het tekenen blijft alleen de bovenste over (dedupeTempo). Het tempo voor het afspelen
//    gaat apart mee (loadedTempos → doAudio), want een <dir> heeft geen tempo.
// Eén keer door de tekst lopen; kost enkele milliseconden.
let loadedTempos = [];   // [{ measure: id, tstamp, bpm }] van het nu geladen stuk
function relaxForCondense(mei) {
  const tempos = [];
  const out = [];
  const re = /<(fermata|tempo)\b/g;
  let pos = 0;
  let m;
  while ((m = re.exec(mei))) {
    const i = m.index;
    const gt = mei.indexOf('>', i);
    if (gt < 0) break;
    const attrs = mei.slice(i + m[1].length + 1, mei[gt - 1] === '/' ? gt - 1 : gt);
    if (m[1] === 'fermata') {
      if (mei[gt - 1] !== '/' || /\sshape=/.test(attrs)) continue; // bijzondere vorm: laten staan
      const below = /\splace="below"/.test(attrs) || /\sform="inv"/.test(attrs);
      const keep = attrs.replace(/\s(form|place|shape|glyph\.[a-z]+)="[^"]*"/g, '');
      out.push(mei.slice(pos, i), '<dir type="kbfermata"', keep, ' place="', below ? 'below' : 'above',
        '"><rend glyph.auth="smufl" halign="center" fontsize="125%">', below ? '\uE4C1' : '\uE4C0', '</rend></dir>');
      pos = gt + 1;
      continue;
    }
    // tempo
    const selfClosing = mei[gt - 1] === '/';
    const close = selfClosing ? gt + 1 : mei.indexOf('</tempo>', gt);
    if (close < 0) break;
    const body = selfClosing ? '' : mei.slice(gt + 1, close);
    const end = selfClosing ? gt + 1 : close + 8;
    const ms = mei.lastIndexOf('<measure', i);
    const me = mei.indexOf('</measure>', i);
    if (ms < 0 || me < 0) continue;
    const mid = /\sxml:id="([^"]+)"/.exec(mei.slice(ms, mei.indexOf('>', ms)));
    const bpm = /\smidi\.bpm="([^"]+)"/.exec(attrs);
    if (bpm && mid && Number(bpm[1]) > 0) {
      const ts = /\ststamp="([^"]+)"/.exec(attrs);
      tempos.push({ measure: mid[1], tstamp: ts ? Number(ts[1]) || 1 : 1, bpm: Number(bpm[1]) });
    }
    // bovenste balk met noten in deze maat
    const own = (/\sstaff="([^"]*)"/.exec(attrs) || [])[1] || '';
    const seen = [];
    let top = '';
    const sre = /<staff\b[^>]*\sn="(\d+)"[^>]*>([\s\S]*?)<\/staff>/g;
    const mtxt = mei.slice(ms, me);
    let s;
    while ((s = sre.exec(mtxt))) {
      seen.push(s[1]);
      if (!top && /<(note|chord|rest)\b/.test(s[2])) top = s[1];
    }
    // alle balken vanaf de oorspronkelijke tot en met de bovenste met noten: de bovenste daarvan
    // die in de regel zichtbaar is, krijgt het tempo (dedupeTempo haalt de rest weg)
    const want = own.split(/\s+/).filter(Boolean);
    const first = want.length ? Math.min(...want.map(Number)) : 1;
    for (const n of seen) {
      const k = Number(n);
      if (k >= first && (!top || k <= Number(top)) && !want.includes(n)) want.push(n);
    }
    want.sort((a, b) => a - b);
    const keep = attrs.replace(/\s(midi\.bpm|mm|mm\.unit|mm\.dots|staff)="[^"]*"/g, '');
    // het tempo staat ook in het kenmerk zelf, zodat het terug te vinden is als deze MEI opnieuw
    // geladen wordt (scanTempos)
    out.push(mei.slice(pos, i), '<dir type="kbtempo', bpm && Number(bpm[1]) > 0 ? ' bpm' + bpm[1] : '', '"', keep, ' staff="', want.join(' '), '">',
      body ? '<rend fontweight="bold" fontstyle="normal">' + body + '</rend>' : '', '</dir>');
    pos = end;
    re.lastIndex = end;
  }
  if (!out.length) return { mei, tempos };
  out.push(mei.slice(pos));
  return { mei: out.join(''), tempos };
}

// Tempo's terugvinden in een MEI die al omgezet is (het stuk wordt soms opnieuw geladen vanuit MEI).
function scanTempos(mei) {
  const tempos = [];
  const re = /<dir\b[^>]*\stype="kbtempo bpm([\d.]+)"[^>]*>/g;
  let m;
  while ((m = re.exec(mei))) {
    const ms = mei.lastIndexOf('<measure', m.index);
    if (ms < 0) continue;
    const mid = /\sxml:id="([^"]+)"/.exec(mei.slice(ms, mei.indexOf('>', ms)));
    const ts = /\ststamp="([^"]+)"/.exec(m[0]);
    if (mid && Number(m[1]) > 0) tempos.push({ measure: mid[1], tstamp: ts ? Number(ts[1]) || 1 : 1, bpm: Number(m[1]) });
  }
  return tempos;
}

// Een omgezet tempo dat op meer balken staat: alleen de bovenste tekst laten staan.
function dedupeTempo(svg) {
  if (!svg || svg.indexOf('kbtempo') < 0) return svg;
  return svg.replace(/(<g\b[^>]*class="[^"]*\bkbtempo\b[^"]*"[^>]*>\s*<text\b[\s\S]*?<\/text>)((?:\s*<text\b[\s\S]*?<\/text>)+)/g, '$1');
}

function condenseLoaded(xml) {
  let mei = '';
  try {
    mei = tk.getMEI({ scoreBased: true });
  } catch (e) {
    if (isFatal(e)) throw e;
    return true;
  }
  const at = mei ? mei.indexOf('<scoreDef') : -1;
  if (at < 0) return true;
  const end = mei.indexOf('>', at);
  if (/\soptimize\s*=/.test(mei.slice(at, end))) return true;
  let ok = false;
  try {
    const t0 = Date.now();
    const rx = relaxForCondense(mei.slice(0, at + 9) + ' optimize="true"' + mei.slice(at + 9));
    const dt = Date.now() - t0;
    if (dt > 20) console.info('[verovio-worker] fermates/tempo omzetten: ' + dt + ' ms');
    ok = tk.loadData(rx.mei);
    if (ok) loadedTempos = rx.tempos;
  } catch (e) {
    if (isFatal(e)) throw e;
    ok = false;
  }
  if (ok && tk.getPageCount()) return true;
  console.warn('[verovio-worker] lege balken weglaten mislukt; stuk zonder weglaten geladen');
  loadedTempos = [];
  try { return tk.loadData(xml); } catch (e) { if (isFatal(e)) throw e; return false; }
}

function loadInto(xml, options) {
  ne.invalidate(); // oude id's verdwijnen; pas na scanDoc weer bruikbaar
  loadedTempos = typeof xml === 'string' && xml.indexOf('"kbtempo') >= 0 ? scanTempos(xml) : [];
  tk.setOptions(options);
  let ok = false;
  try {
    ok = tk.loadData(xml);
  } catch (e) {
    if (isFatal(e)) throw e;
    throw new Error('Verovio kon dit bestand niet lezen: ' + errText(e));
  }
  if (ok && options && options.condense && options.condense !== 'none') ok = condenseLoaded(xml);
  const count = ok ? tk.getPageCount() : 0;
  if (!ok || !count) {
    let log = '';
    try { log = String(tk.getLog() || '').replace(/\s+/g, ' ').trim(); } catch (e) { /* geen log */ }
    throw new Error('Verovio kon dit bestand niet zetten.' + (log ? ' ' + log.slice(0, 300) : ''));
  }
  return count;
}

const RE_TAG = /<(\/?)([A-Za-z][\w.:-]*)([^>]*)>/g;

// Loopt in documentvolgorde door de MEI: maat-id's + n, balk-info van de directe kinderen
// van elke maat (zoals _indexMei in engine.js), het aantal <pb> vóór elke maat, de eerste
// <scoreDef> als tekst (voor partijnamen) en alle staffDef-nummers.
function scanMei(mei) {
  const out = { ids: [], ns: [], pb: [], pbTotal: 0, staffIds: [], staffNs: [], scoreDef: '', staffDefNs: [] };
  if (!mei) return out;
  const sd = mei.indexOf('<scoreDef');
  if (sd >= 0) {
    const se = mei.indexOf('</scoreDef>', sd);
    if (se > sd) out.scoreDef = mei.slice(sd, se + 11);
  }
  const seenDef = new Set();
  let inMeasure = false;
  let depth = 0;
  let pbCount = 0;
  let m;
  RE_TAG.lastIndex = 0;
  while ((m = RE_TAG.exec(mei))) {
    const close = m[1] === '/';
    const name = m[2];
    const attrs = m[3];
    const selfClose = attrs.length > 0 && attrs.charCodeAt(attrs.length - 1) === 47;
    if (!inMeasure) {
      if (close) continue;
      if (name === 'measure') {
        const id = attrVal(attrs, 'xml:id');
        if (id) {
          out.ids.push(id);
          const n = attrVal(attrs, 'n');
          out.ns.push(n == null ? '' : n);
          out.pb.push(pbCount);
        }
        if (!selfClose) { inMeasure = true; depth = 0; }
      } else if (name === 'pb') {
        pbCount++;
      } else if (name === 'staffDef') {
        const n = firstNumber(attrVal(attrs, 'n'));
        if (n != null && !seenDef.has(n)) { seenDef.add(n); out.staffDefNs.push(n); }
      }
      continue;
    }
    if (close) {
      if (depth === 0) {
        if (name === 'measure') inMeasure = false;
      } else {
        depth--;
      }
      continue;
    }
    if (depth === 0) {
      // direct kind van de maat: <staff n> of een control event met @staff
      const cid = attrVal(attrs, 'xml:id');
      if (cid) {
        if (name === 'staff') {
          const n = firstNumber(attrVal(attrs, 'n'));
          if (n != null) { out.staffIds.push(cid); out.staffNs.push(n); }
        } else {
          const s = attrVal(attrs, 'staff');
          const n = s == null ? null : firstNumber(s);
          if (n != null) { out.staffIds.push(cid); out.staffNs.push(n); }
        }
      }
    }
    if (!selfClose) depth++;
  }
  out.pbTotal = pbCount;
  return out;
}

function pageOfId(id) {
  let p = 0;
  try { p = tk.getPageWithElement(id) | 0; } catch (e) { p = 0; }
  return p;
}

// Paginatabel uit de <pb>-elementen in de MEI; gecontroleerd met een paar steekproeven.
function pagesFromPb(r, pageCount) {
  const n = r.ids.length;
  if (!n) return null;
  const t = new Int32Array(n);
  if (pageCount <= 1) { t.fill(1); return t; }
  if (!r.pbTotal) return null;
  const base = r.pb[0];
  for (let i = 0; i < n; i++) t[i] = r.pb[i] - base + 1;
  if (t[0] !== 1 || t[n - 1] !== pageCount) return null;
  // steekproeven (ook om door MusicXML-<print> ingevoerde <pb>'s uit te sluiten)
  for (let k = 1; k <= 8; k++) {
    const i = Math.min(n - 1, Math.floor((k * (n - 1)) / 8));
    const p = pageOfId(r.ids[i]);
    if (p > 0 && p !== t[i]) return null;
    // ook de maat net na een paginagrens
    if (i > 0 && t[i - 1] !== t[i]) {
      const p2 = pageOfId(r.ids[i - 1]);
      if (p2 > 0 && p2 !== t[i - 1]) return null;
    }
  }
  return t;
}

// Terugval: paginatabel met getPageWithElement, door de monotonie met bisectie.
function pagesBySearch(ids, pageCount) {
  const n = ids.length;
  const t = new Int32Array(n);
  if (!n) return t;
  if (pageCount <= 1) { t.fill(1); return t; }
  const q = (i) => pageOfId(ids[i]);
  const p0 = q(0) || 1;
  const pn = q(n - 1) || pageCount;
  const fill = (lo, hi, plo, phi) => {
    t[lo] = plo;
    t[hi] = phi;
    if (plo >= phi) {
      for (let k = lo; k <= hi; k++) t[k] = plo;
      return;
    }
    if (hi - lo <= 1) return;
    const mid = (lo + hi) >> 1;
    let pm = q(mid);
    if (!pm || pm < plo || pm > phi) pm = plo;
    fill(lo, mid, plo, pm);
    fill(mid, hi, pm, phi);
  };
  fill(0, n - 1, p0, Math.max(p0, pn));
  return t;
}

// Noodroute zonder bruikbare MEI: alle pagina's renderen en maat-id's verzamelen.
function indexFromSvg(pageCount) {
  const ids = [];
  const pages = [];
  const seen = new Set();
  const re = /<g\b[^>]*>/g;
  for (let p = 1; p <= pageCount; p++) {
    let s = '';
    try { s = tk.renderToSVG(p, false); } catch (e) { if (isFatal(e)) throw e; continue; }
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(s))) {
      const tag = m[0];
      if (!/class="[^"]*\bmeasure\b/.test(tag)) continue;
      const idm = tag.match(/\bid="([^"]+)"/);
      if (!idm || seen.has(idm[1])) continue;
      seen.add(idm[1]);
      ids.push(idm[1]);
      pages.push(p);
    }
  }
  return { ids, pages: Int32Array.from(pages) };
}

// Regel- en paginabegin van de volledige indeling als maatindexen: { sys, pg, total } of null.
// Wordt op het apparaat onthouden en de volgende keer aan de voorvertoning opgelegd.
// De regels staan alleen in de paginagewijze MEI (<page>/<system>), niet in de gewone.
function layoutBreaks(n, table) {
  if (!table || table.length !== n) return null;
  let mei = '';
  try {
    mei = tk.getMEI({ scoreBased: false });
  } catch (e) {
    if (isFatal(e)) throw e;
    return null;
  }
  const re = /<(system|page|measure)(?=[\s>\/])/g;
  const sys = [];
  const pg = [];
  let i = 0;
  let newSys = false;
  let newPage = false;
  let m;
  while ((m = re.exec(mei))) {
    if (m[1] === 'system') newSys = true;
    else if (m[1] === 'page') newPage = true;
    else {
      if (i > 0 && i < n) {
        const pageStart = table[i] !== table[i - 1];
        if (pageStart !== newPage || (pageStart && !newSys)) return null; // telling klopt niet
        if (pageStart) pg.push(i);
        if (newSys) sys.push(i);
      }
      newSys = false;
      newPage = false;
      i++;
    }
  }
  return i === n ? { sys, pg, total: n } : null;
}

// Regel- en paginawissels uit het bronbestand tellen niet mee: de app deelt zelf in.
function dropSourceBreaks(xml) {
  if (xml.indexOf('new-system') < 0 && xml.indexOf('new-page') < 0) return xml;
  return xml.replace(/\snew-(?:system|page)\s*=\s*(?:"[^"]*"|'[^']*')/g, '');
}

// Tabellen van het geladen document (compact, voor de hoofdthread).
// ctx: { offset, full, keep, staffMap } voor de toonhoogtewijzigingen.
function scanDoc(pageCount, ctx) {
  const c = ctx || {};
  let mei = '';
  if (typeof c.mei === 'string') mei = c.mei;
  else {
    try {
      mei = tk.getMEI({ pageNo: 0, scoreBased: true });
    } catch (e) {
      if (isFatal(e)) throw e;
      mei = '';
    }
  }
  const r = scanMei(mei);
  let table = null;
  if (c.table) table = c.table;
  else if (r.ids.length) {
    table = pagesFromPb(r, pageCount);
    if (!table) {
      const t0 = Date.now();
      table = pagesBySearch(r.ids, pageCount);
      console.info('[verovio-worker] paginatabel via zoeken (geen bruikbare <pb>): ' + (Date.now() - t0) + ' ms');
    }
  } else {
    const s = indexFromSvg(pageCount);
    r.ids = s.ids;
    r.ns = s.ids.map(() => '');
    table = s.pages;
  }
  // De MEI blijft bewaard voor positie → id (alleen de benodigde maten worden ontleed).
  // Kopie van de paginatabel: het origineel wordt naar de hoofdthread overgedragen.
  const pages = table ? Int32Array.from(table) : null;
  ne.reset({
    mei,
    offset: c.offset | 0,
    count: r.ids.length,
    staffMap: c.staffMap || null,
    staffDefCount: r.staffDefNs.length,
    full: !!c.full,
    keep: !!c.keep,
    pageOf: c.pageOf || ((i) => (pages && i >= 0 && i < pages.length ? pages[i] : 0)),
  });
  ne.setDesired(desiredEdits);
  mei = null;
  if (!cur.ov && !c.table) {
    // voor plainBake: de indeling van dit document (text = MEI met die wissels, zodra nodig)
    cur.plain = { pages, n: r.ids.length, pageCount, options: null, text: '' };
  }
  return {
    pageCount,
    measureIds: r.ids,
    measureNs: r.ns,
    staffIds: r.staffIds,
    staffNs: r.staffNs,
    scoreDef: r.scoreDef,
    staffDefNs: r.staffDefNs,
    pageTable: table,
  };
}

function pageOfLocal(data, index) {
  const t = data.pageTable;
  if (!t || !t.length) return 1;
  const i = clamp(Math.round((Number(index) || 0) - (data.offset || 0)), 0, t.length - 1);
  return clamp(t[i] || 1, 1, data.pageCount);
}

// Rendert een pagina; toonhoogtewijzigingen op die pagina worden eerst toegepast.
function render(page) {
  const o = cur.ov;
  if (!o) return dedupeTempo(ne.render(page));
  const k = clamp(page | 0 || 1, 1, o.P);
  if (o.dirty[o.unit[k]]) ovReload(o.unit[k]);
  const svg = dedupeTempo((o.unit[k] ? neB : neA).render(o.native[k]));
  if (!o.seen.has(k)) {
    o.seen.add(k);
    const over = ovExcess(svg);
    if (over > OV_TOLERANCE && !o.debug && !o.tall[k] && cur.phase === 'full') {
      o.bad = k;
      console.warn('[verovio-worker] overlap: bladzijde ' + k + ' komt ' + over + ' eenheden onder de rand');
    }
  }
  return ovDim(svg, o, k);
}

// Gewone indeling: het geladen document opnieuw inlezen met alle toonhoogtewijzigingen in de
// tekst, met dezelfde regel- en bladzijdewissels als nu (opgelegd), zodat er niets verschuift.
// → true als het document nu 'gebakken' is; false = wijzigingen per bladzijde (oude weg).
function plainBake(options) {
  const st = cur.plain;
  if (!st || cur.ov || !ne.ready) return false;
  if (options) st.options = options;
  if (!st.options) return false;
  if (!ne.baked && !ne.wants()) return false;
  if (!st.text) {
    const lay = st.pageCount > 0 ? layoutBreaks(st.n, st.pages) : null;
    if (!lay) { console.warn('[noten] indeling niet te lezen; wijzigingen per bladzijde'); return false; }
    const base = ne.text().replace(/<(?:pb|sb)\b[^>]*\/>/g, '');
    const marks = [];
    const reM = /<measure(?=[\s>\/])/g;
    for (let m = reM.exec(base); m; m = reM.exec(base)) marks.push(m.index);
    if (marks.length !== st.n) { console.warn('[noten] maten niet te tellen; wijzigingen per bladzijde'); return false; }
    const tok = new Uint8Array(st.n);
    for (const i of lay.sys) tok[i] = 1;
    for (const i of lay.pg) tok[i] = 2;
    const out = [];
    let pos = 0;
    for (let i = 1; i < st.n; i++) {
      if (!tok[i]) continue;
      out.push(base.slice(pos, marks[i]), tok[i] === 2 ? '<pb/>' : '<sb/>');
      pos = marks[i];
    }
    out.push(base.slice(pos));
    st.text = out.join('');
    // zonder één wissel zou 'encoded' toch zelf gaan indelen
    st.breaks = out.length > 1 ? 'encoded' : 'none';
  }
  const t0 = Date.now();
  let good = false;
  tk.setOptions(Object.assign({}, st.options, { breaks: st.breaks }));
  try { good = tk.loadData(ne.bake(st.text)); } catch (e) { if (isFatal(e)) throw e; good = false; }
  if (good && (tk.getPageCount() | 0) === st.pageCount) {
    const dt = Date.now() - t0;
    if (dt > 150) console.info('[noten] stuk opnieuw ingelezen met gewijzigde noten: ' + dt + ' ms');
    return true;
  }
  // mislukt: het document zonder wijzigingen terugzetten en per bladzijde bijwerken
  console.warn('[noten] opnieuw inlezen met gewijzigde noten mislukt; wijzigingen per bladzijde');
  ne.unbake();
  try { good = tk.loadData(st.text); } catch (e) { if (isFatal(e)) throw e; good = false; }
  if (!good || (tk.getPageCount() | 0) !== st.pageCount) throw new Error('Stuk opnieuw inlezen mislukt.');
  return false;
}

// Een deel (0 = A, 1 = B) opnieuw inlezen met alle toonhoogtewijzigingen in de tekst. Nodig na
// een nieuwe wijziging: bijwerken van een al gezet document verdraagt Verovio hier niet.
function ovReload(u) {
  const o = cur.ov;
  const t = u ? tkB : tk;
  const ed = u ? neB : neA;
  let good = false;
  try { good = t.loadData(ed.bake(o.mei[u])); } catch (e) { if (isFatal(e)) throw e; good = false; }
  if (!good) throw new Error('overlap: opnieuw inlezen mislukt');
  o.dirty[u] = false;
}

// Toegepaste toonhoogtewijzigingen (bij overlappende bladzijden: van beide delen).
function allMarks() {
  if (!ne.ready) return [];
  const a = ne.marks();
  if (!cur.ov || !neB.ready) return a;
  const seen = new Set(a.map((x) => x.id));
  for (const x of neB.marks()) if (!seen.has(x.id)) a.push(x);
  return a;
}

function postData(type, id, data) {
  data.noteMarks = allMarks();
  const tr = data.pageTable && data.pageTable.buffer ? [data.pageTable.buffer] : [];
  post({ id, type, data }, tr);
}

// ---- overlappende bladzijden ("om het hoekje kijken") ----------------------------
// De laatste maat(en) van een bladzijde staan ook bovenaan de volgende. Het stuk zelf blijft
// ongewijzigd: het wordt twee keer geladen (A = oneven bladzijden, B = even), elk met eigen
// opgelegde regel- en bladzijdewissels. Zo zet Verovio elke bladzijde gewoon uit het hele stuk
// (overbindingen, sleutels en voortekens kloppen vanzelf) en zijn de id's in beide gelijk.
// Wat er op een bladzijde past, wordt per bladzijde gemeten met een venster van maten in een
// derde toolkit (zelfde weg als de voorvertoning). Lukt of klopt er iets niet, dan valt de
// opdracht terug op de gewone indeling.
let tkB = null;
let tkS = null;
const ovProf = { slice: 0, load: 0, n: 0 };
let ovDbg = [];
const neA = ne;
const neB = makeNoteEditor(() => tkB);
const neS = makeNoteEditor(() => tkS);

function withUnit(t, editor, fn) {
  const keepTk = tk;
  const keepNe = ne;
  const keepTempos = loadedTempos;
  tk = t;
  ne = editor;
  try {
    return fn();
  } finally {
    tk = keepTk;
    ne = keepNe;
    loadedTempos = keepTempos;
  }
}

function ovDrop() {
  for (const t of [tkB, tkS]) {
    try { if (t && typeof t.destroy === 'function') t.destroy(); } catch (e) { /* negeren */ }
  }
  tkB = null;
  tkS = null;
}

// Venster van maten zetten in de meet-toolkit. Zelfde uitkomst als loadInto, maar de eerste
// keer inlezen gebeurt zonder indelen (alleen nodig om lege balken te kunnen weglaten).
function ovLoadWindow(xml, options) {
  const condense = !!(options && options.condense && options.condense !== 'none');
  try {
    if (!condense) {
      tkS.setOptions(options);
      return tkS.loadData(xml) ? tkS.getPageCount() | 0 : 0;
    }
    tkS.setOptions(Object.assign({}, options, { breaks: 'none' }));
    if (!tkS.loadData(xml)) return 0;
    let mei = tkS.getMEI({ scoreBased: true }) || '';
    const at = mei.indexOf('<scoreDef');
    if (at >= 0 && !/\soptimize\s*=/.test(mei.slice(at, mei.indexOf('>', at)))) {
      mei = relaxForCondense(mei.slice(0, at + 9) + ' optimize="true"' + mei.slice(at + 9)).mei;
    }
    tkS.setOptions(options);
    return tkS.loadData(mei) ? tkS.getPageCount() | 0 : 0;
  } catch (e) {
    if (isFatal(e)) throw e;
    return 0;
  }
}

// Eerste bladzijde van het stuk vanaf maat `a`: { n1: aantal maten, sys: [regelbegin t.o.v. a] }.
function ovProbe(xml, a, total, options, guess) {
  let w = Math.max(8, guess | 0);
  for (let tries = 0; tries < 6; tries++) {
    const ta = Date.now();
    const sl = sliceMusicXml(xml, a, w, null);
    if (!sl || sl.total !== total) return null;
    const tb = Date.now();
    const count = ovLoadWindow(sl.xml, options);
    if (!count) return null;
    ovProf.slice += tb - ta; ovProf.load += Date.now() - tb; ovProf.n++;
    const atEnd = sl.end >= sl.total;
    if (count < 2 && !atEnd) { w *= 2; continue; }
    let mei = '';
    try { mei = tkS.getMEI({ scoreBased: false }); } catch (e) { if (isFatal(e)) throw e; return null; }
    const re = /<(system|page|measure)(?=[\s>\/])/g;
    const sys = [];
    let pages = 0;
    let i = 0;
    let newSys = false;
    let m;
    while ((m = re.exec(mei))) {
      if (m[1] === 'page') { if (++pages > 1) break; }
      else if (m[1] === 'system') newSys = true;
      else {
        if (newSys && i > 0) sys.push(i);
        newSys = false;
        i++;
      }
    }
    if (i < 1 || i > sl.end - sl.start) return null;
    // één bladzijde in het venster terwijl het stuk verder gaat: kan niet (zie hierboven)
    if (count < 2 && i !== sl.end - sl.start) return null;
    let over = 0;
    let dbg = '';
    try { const sv = tkS.renderToSVG(1, false); over = ovExcess(sv); dbg = ovShape(sv) + ' over ' + over; } catch (e) { if (isFatal(e)) throw e; return null; }
    return { n1: i, sys, over, dbg, window: sl.end - sl.start };
  }
  return null;
}

// Bladzijden bepalen: { n, total, starts, ends, sys, tall } of null (één bladzijde, of niet te
// meten). tall[k]: de bladzijde past ook bij het meten niet op het scherm (een regel die op
// zichzelf te hoog is; in de gewone indeling net zo).
async function ovMeasure(job, xml, total, N, superseded) {
  const starts = [];
  const ends = [];
  const sys = [];
  const tall = [];
  let a = 0;
  let guess = 24;
  for (let guard = 0; guard < 4000; guard++) {
    let pr = ovProbe(xml, a, total, job.options, guess);
    if (!pr) return null;
    const prevEnd = ends.length ? ends[ends.length - 1] : -1;
    if (a <= prevEnd && (a + pr.n1 - 1 <= prevEnd || pr.over > OV_TOLERANCE)) {
      // Met de herhaalde maat(en) past er niets nieuws bij, of de bladzijde wordt te hoog: dan
      // deze bladzijde zonder herhaling. Is hij zonder herhaling ook te hoog, dan ligt het niet
      // aan de herhaling en blijft die staan.
      const alt = ovProbe(xml, prevEnd + 1, total, job.options, guess);
      if (!alt) return null;
      if (a + pr.n1 - 1 <= prevEnd || alt.over <= OV_TOLERANCE) {
        a = prevEnd + 1;
        pr = alt;
      }
    }
    const e = a + pr.n1 - 1;
    starts.push(a);
    ends.push(e);
    sys.push(pr.sys.map((s) => a + s));
    tall.push(pr.over > OV_TOLERANCE ? 1 : 0);
    ovDbg.push(pr.dbg);
    if (e >= total - 1) break;
    guess = Math.ceil(pr.n1 * 1.5) + 2;
    const k = starts.length - 1;
    // Hooguit een kwart van de bladzijde herhalen (op een bladzijde met drie maten dus niets:
    // anders verdubbelt het aantal bladzijden bijna). Verder: minstens één nieuwe maat per
    // bladzijde, en nooit drie bladzijden met dezelfde maat.
    const rep = Math.min(N, Math.floor(pr.n1 / OV_SHARE));
    a = Math.max(a + 1, e - rep + 1, k >= 1 ? ends[k - 1] + 1 : 0);
    if (guard % 2 === 1) {
      await pause();
      if (superseded()) return 'superseded';
    }
  }
  if (starts.length < 2 || ends[ends.length - 1] !== total - 1) return null;
  return { n: N, total, starts, ends, sys, tall };
}

function ovValid(c, total, N) {
  if (!c || c.n !== N || c.total !== total) return false;
  const { starts, ends, sys, tall } = c;
  if (!Array.isArray(starts) || !Array.isArray(ends) || !Array.isArray(sys) || !Array.isArray(tall)) return false;
  const P = starts.length;
  if (P < 2 || ends.length !== P || sys.length !== P || tall.length !== P || starts[0] !== 0 || ends[P - 1] !== total - 1) return false;
  for (let k = 0; k < P; k++) {
    if (!(ends[k] >= starts[k])) return false;
    if (k > 0 && !(starts[k] > starts[k - 1] && starts[k] <= ends[k - 1] + 1 && ends[k] > ends[k - 1])) return false;
    if (k > 1 && !(starts[k] > ends[k - 2])) return false;
    if (!Array.isArray(sys[k])) return false;
    let prev = starts[k];
    for (const s of sys[k]) { if (!(s > prev && s <= ends[k])) return false; prev = s; }
  }
  return true;
}

// MEI met opgelegde wissels voor toolkit `unit` (0 = A: bladzijden 1, 3, …; 1 = B: 2, 4, …).
// → { mei, nat: Int32Array (maat → bladzijde in die toolkit), pages }
function ovDoc(mei, marks, layout, unit) {
  const n = layout.total;
  const tok = new Uint8Array(n); // 1 = regel, 2 = bladzijde
  const P = layout.starts.length;
  for (let k = unit; k < P; k += 2) {
    if (layout.starts[k] > 0) tok[layout.starts[k]] = 2;
    for (const s of layout.sys[k]) if (!tok[s]) tok[s] = 1;
    const f = layout.ends[k] + 1;
    if (f < n) tok[f] = 2; // tussenstuk (wordt nooit getoond)
  }
  const nat = new Int32Array(n);
  const out = [];
  let pos = 0;
  let page = 1;
  for (let i = 0; i < n; i++) {
    if (tok[i]) {
      out.push(mei.slice(pos, marks[i]), tok[i] === 2 ? '<pb/>' : '<sb/>');
      pos = marks[i];
      if (tok[i] === 2) page++;
    }
    nat[i] = page;
  }
  out.push(mei.slice(pos));
  return { mei: out.join(''), nat, pages: page };
}

// Laadt het stuk met overlappende bladzijden. → gegevens voor 'done', 'superseded', of null
// (gewone indeling gebruiken).
async function ovBuild(job, xml, hk, superseded) {
  const N = clamp(job.overlap | 0, 1, 8);
  const t0 = Date.now();
  const head = sliceMusicXml(xml, 0, 1, null);
  if (!head || head.total < 2) return null;
  const total = head.total;
  if (!tkS) tkS = new self.verovio.toolkit();
  if (!tkB) tkB = new self.verovio.toolkit();
  ovProf.slice = ovProf.load = ovProf.n = 0;
  ovDbg = [];
  let layout = ovValid(job.ovCache, total, N) ? job.ovCache : null;
  const cached = !!layout;
  if (!layout) {
    layout = await ovMeasure(job, xml, total, N, superseded);
    if (layout === 'superseded') return layout;
    if (!layout) return null;
  }
  const t1 = Date.now();
  // het hele stuk één keer inlezen (zonder indelen) voor de MEI met vaste id's
  cur = { key: ++docKey, phase: 'ovbuild', srcKey, hk };
  ne = neA;
  ne.invalidate();
  neB.invalidate();
  tk.setOptions(Object.assign({}, job.options, { breaks: 'none' }));
  let ok = false;
  try { ok = tk.loadData(dropSourceBreaks(xml)); } catch (e) { if (isFatal(e)) throw e; ok = false; }
  if (!ok) return null;
  let mei = tk.getMEI({ scoreBased: true }) || '';
  mei = mei.replace(/<(?:pb|sb)\b[^>]*\/>/g, '');
  let tempos = [];
  if (job.options && job.options.condense && job.options.condense !== 'none') {
    const at = mei.indexOf('<scoreDef');
    if (at >= 0 && !/\soptimize\s*=/.test(mei.slice(at, mei.indexOf('>', at)))) {
      const rx = relaxForCondense(mei.slice(0, at + 9) + ' optimize="true"' + mei.slice(at + 9));
      mei = rx.mei;
      tempos = rx.tempos;
    }
  }
  const marks = [];
  const reM = /<measure(?=[\s>\/])/g;
  for (let m = reM.exec(mei); m; m = reM.exec(mei)) marks.push(m.index);
  if (marks.length !== total) {
    console.warn('[verovio-worker] overlap: ' + marks.length + ' maten in de MEI, ' + total + ' in het bestand');
    return null;
  }
  await pause();
  if (superseded()) return 'superseded';
  const t2 = Date.now();
  const enc = Object.assign({}, job.options, { breaks: 'encoded' });
  const units = [tk, tkB];
  let tSet = 0;
  let tCheck = 0;
  let rounds = 0;
  let data = null;
  let first = {};
  for (;;) {
    if (!ovValid(layout, total, N)) { console.warn('[verovio-worker] overlap: gemeten indeling klopt niet'); return null; }
    const ts = Date.now();
    const P = layout.starts.length;
    const docs = [ovDoc(mei, marks, layout, 0), ovDoc(mei, marks, layout, 1)];
    for (let u = 0; u < 2; u++) {
      units[u].setOptions(enc);
      let good = false;
      try { good = units[u].loadData(docs[u].mei); } catch (e) { if (isFatal(e)) throw e; good = false; }
      if (!good || (units[u].getPageCount() | 0) !== docs[u].pages) {
        console.warn('[verovio-worker] overlap: laden van deel ' + (u ? 'B' : 'A') + ' gaf een andere bladzijdetelling');
        return null;
      }
      await pause();
      if (superseded()) return 'superseded';
    }
    loadedTempos = tempos;
    // tabellen: het document van A, met de getoonde bladzijden als paginatabel
    const table = new Int32Array(total);
    const unit = [0];
    const native = [0];
    const disp = [new Map(), new Map()];
    for (let k = 0; k < P; k++) {
      const u = k % 2;
      const np = docs[u].nat[layout.starts[k]];
      unit.push(u);
      native.push(np);
      disp[u].set(np, k + 1);
      const to = k + 1 < P ? layout.starts[k + 1] : total;
      for (let i = layout.starts[k]; i < to; i++) table[i] = k + 1;
    }
    const natA = docs[0].nat;
    const natB = docs[1].nat;
    ne = neA;
    ne.invalidate();
    neB.invalidate();
    data = scanDoc(P, { offset: 0, full: true, staffMap: job.staffMap, mei: docs[0].mei, table, pageOf: (i) => (i >= 0 && i < total ? natA[i] : 0) });
    if (data.measureIds.length !== total) return null;
    // controle: elke getoonde bladzijde bevat in zijn toolkit precies de bedoelde maten
    for (let k = 0; k < P; k++) {
      const t = units[k % 2];
      const want = native[k + 1];
      const a = layout.starts[k];
      const e = layout.ends[k];
      const pa = t.getPageWithElement(data.measureIds[a]) | 0;
      const pe = t.getPageWithElement(data.measureIds[e]) | 0;
      const pb = a > 0 ? t.getPageWithElement(data.measureIds[a - 1]) | 0 : 0;
      const pn = e + 1 < total ? t.getPageWithElement(data.measureIds[e + 1]) | 0 : 0;
      if (pa !== want || pe !== want || pb === want || pn === want) {
        console.warn('[verovio-worker] overlap: bladzijde ' + (k + 1) + ' bevat niet de bedoelde maten');
        return null;
      }
    }
    neB.reset({
      mei: docs[1].mei,
      offset: 0,
      count: total,
      staffMap: job.staffMap || null,
      staffDefCount: data.staffDefNs.length,
      full: true,
      keep: false,
      pageOf: (i) => (i >= 0 && i < total ? natB[i] : 0),
    });
    neB.setDesired(desiredEdits);
    // Toonhoogtewijzigingen: in de tekst zelf zetten en die inlezen (zie bake).
    for (let u = 0; u < 2; u++) {
      const baked = (u ? neB : neA).bake(docs[u].mei);
      if (baked === docs[u].mei) continue;
      let good = false;
      try { good = units[u].loadData(baked); } catch (e) { if (isFatal(e)) throw e; good = false; }
      if (!good || (units[u].getPageCount() | 0) !== docs[u].pages) {
        console.warn('[verovio-worker] overlap: stuk met gewijzigde noten niet te lezen');
        return null;
      }
    }
    const tall = [false];
    for (let k = 0; k < P; k++) tall.push(!!layout.tall[k]);
    cur = {
      key: cur.key, phase: 'ovbuild', srcKey, hk,
      ov: { n: N, P, starts: layout.starts, ends: layout.ends, unit, native, disp, ids: data.measureIds, tall, debug: !!job.ovDebug, seen: new Set(), mei: [docs[0].mei, docs[1].mei], dirty: [false, false] },
    };
    tSet += Date.now() - ts;
    if (cached) break;
    // Nieuw gemeten indeling: elke bladzijde één keer zetten en nakijken of alles erop past.
    // Bij het meten paste hij (anders staat hij als 'te hoog' genoteerd, en dat is in de gewone
    // indeling net zo); past hij in het hele stuk niet, dan klopt de meting niet: gewone indeling.
    const tc = Date.now();
    first = {};
    const bad = [];
    for (let k = 1; k <= P; k++) {
      const svg = render(k);
      const over = ovExcess(svg);
      if (over > OV_TOLERANCE && !tall[k] && !job.ovDebug) {
        bad.push(k);
        if (bad.length <= 3) console.info('[verovio-worker] overlap: blz ' + k + ' (maten ' + (layout.starts[k - 1] + 1) + '–' + (layout.ends[k - 1] + 1) + ') valt in het hele stuk ' + over + ' eenheden te hoog uit (gemeten ' + ovDbg[k - 1] + ', gezet ' + ovShape(svg) + ')');
      } else if (k <= 2) first[k] = svg;
      if (k % 3 === 0) {
        await pause();
        if (superseded()) return 'superseded';
      }
    }
    tCheck += Date.now() - tc;
    if (!bad.length) break;
    cur = { key: cur.key, phase: 'ovbuild', srcKey, hk };
    if (++rounds > 3) {
      console.warn('[verovio-worker] overlap: bladzijden blijven te hoog; gewone indeling');
      return null;
    }
    layout = ovSplit(layout, bad);
    ovDbg = [];
  }
  mei = null;
  cur = Object.assign({}, cur, { phase: 'full' });
  data.key = cur.key;
  data.ov = { n: N, total, starts: layout.starts, ends: layout.ends, sys: layout.sys, tall: layout.tall };
  const p = pageOfLocal(data, job.anchor);
  data.svgs = { [p]: first[p] || render(p) };
  const heap = Math.round(self.verovio.module.HEAPU8.length / 1048576);
  data.ovTimes = { measure: t1 - t0, read: t2 - t1, set: tSet, check: tCheck, total: Date.now() - t0, cached, heapMB: heap, probes: ovProf.n, rounds };
  console.info('[verovio-worker] overlap ' + N + ' (' + total + ' maten, ' + layout.starts.length + ' bladzijden' + (cached ? ', indeling onthouden' : ', ' + ovProf.n + ' metingen') +
    '): meten ' + (t1 - t0) + ' ms, inlezen ' + (t2 - t1) + ' ms, twee keer zetten ' + tSet + ' ms' + (cached ? '' : ', nakijken ' + tCheck + ' ms') +
    ', totaal ' + (Date.now() - t0) + ' ms; geheugen ' + heap + ' MB');
  return data;
}

// Bladzijden die in het hele stuk hoger uitvallen dan bij het meten (Verovio houdt over het
// hele stuk rekening met o.a. tekstregels): de laatste regel van zo'n bladzijde gaat eraf. Die
// regel komt op een eigen bladzijde, tenzij de volgende bladzijde hem al helemaal bevat. De
// bladzijden erna blijven zoals ze waren, dus er hoeft niet opnieuw gemeten te worden.
function ovSplit(layout, bad) {
  const set = new Set(bad);
  const out = { n: layout.n, total: layout.total, starts: [], ends: [], sys: [], tall: [] };
  const P = layout.starts.length;
  // een bladzijde die niets nieuws meer toevoegt (alles staat al op de vorige) vervalt
  const push = (a, e, sys, tall) => {
    if (out.ends.length && e <= out.ends[out.ends.length - 1]) return;
    out.starts.push(a); out.ends.push(e); out.sys.push(sys); out.tall.push(tall);
  };
  for (let i = 0; i < P; i++) {
    const a = layout.starts[i];
    const e = layout.ends[i];
    const sys = layout.sys[i];
    if (!set.has(i + 1)) { push(a, e, sys, layout.tall[i]); continue; }
    if (!sys.length) { push(a, e, sys, 1); continue; } // één regel: valt niet te verkleinen
    const s = sys[sys.length - 1];
    push(a, s - 1, sys.slice(0, -1), 0);
    const next = i + 1 < P ? layout.starts[i + 1] : Infinity;
    if (next > s) push(s, e, [], 1);
  }
  return out;
}

// (proef) Vorm van een gezette bladzijde: per regel het aantal maten en balken.
function ovShape(svg) {
  const parts = svg.split('class="system"').slice(1);
  return parts.map((p) => {
    const m = p.split('class="measure').length - 1;
    const st = p.split('class="staff"').length - 1;
    return m + 'm/' + (m ? Math.round(st / m) : 0) + 'st';
  }).join(' ');
}

// Vangnet: hoe ver de inhoud van een gezette bladzijde onder de onderrand uitkomt (in pagina-
// eenheden; ≤ 0 = past). Bij opgelegde wissels deelt Verovio niet zelf in, dus een bladzijde die
// in het hele stuk net hoger uitvalt dan in de meting zou onderaan wegvallen. Gekeken wordt naar
// alle rechte lijnen (balklijnen, maatstrepen, stokken) en teksten.
function ovExcess(svg) {
  const vb = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  const mg = /class="page-margin" transform="translate\((-?[\d.]+),\s*(-?[\d.]+)\)"/.exec(svg);
  if (!vb || !mg) return 0;
  const my = Number(mg[2]) || 0;
  const limit = Number(vb[2]) - 2 * my;
  let max = 0;
  const from = Math.max(0, mg.index);
  // lijnen en bogen: alle punten van elk pad (x y x y …)
  const reD = /\sd="M([^"]*)"/g;
  reD.lastIndex = from;
  const reN = /-?\d+(?:\.\d+)?/g;
  for (let m = reD.exec(svg); m; m = reD.exec(svg)) {
    const nums = m[1].match(reN);
    if (!nums) continue;
    for (let i = 1; i < nums.length; i += 2) { const y = +nums[i]; if (y > max) max = y; }
  }
  // tekens (noten, dynamiek) en teksten
  const reU = /transform="translate\(-?[\d.]+,\s*(-?[\d.]+)\)/g;
  reU.lastIndex = from + 30;
  for (let m = reU.exec(svg); m; m = reU.exec(svg)) { const a = +m[1]; if (a > max) max = a; }
  const reT = /<text x="-?[\d.]+" y="(-?[\d.]+)"/g;
  reT.lastIndex = from;
  for (let m = reT.exec(svg); m; m = reT.exec(svg)) { const a = +m[1]; if (a > max) max = a; }
  return Math.round(max - limit);
}
const OV_SHARE = 4;      // een herhaalde maat per zoveel maten op de bladzijde
const OV_TOLERANCE = 90; // een halve notenbalkafstand (180 eenheden per balkafstand)

// Maten die ook op de volgende bladzijde staan, krijgen de klasse kb-ov (lichter getekend).
function ovDim(svg, o, k) {
  if (k >= o.P) return svg;
  const from = o.starts[k];
  const to = o.ends[k - 1];
  for (let i = from; i <= to; i++) {
    const at = svg.indexOf('id="' + o.ids[i] + '"');
    if (at < 0) continue;
    const gt = svg.indexOf('>', at);
    const cl = svg.indexOf('class="', at);
    if (cl > 0 && cl < gt) svg = svg.slice(0, cl + 7) + 'kb-ov ' + svg.slice(cl + 7);
  }
  return svg;
}

// ---- opdrachten -----------------------------------------------------------------

async function runJob(job) {
  const superseded = () => job.id !== latestJob;
  if (!tk) await init();
  if (src == null || job.srcKey !== srcKey) throw new Error('Geen bronbestand in de worker.');
  const hk = typeof job.xml === 'string'
    ? 'dom:' + (job.filterKey || '')
    : (job.hidden || []).map(String).sort().join('\u0001');
  const xml = getFiltered(job, hk);
  const R = Math.max(1, (job.render | 0) || 4);

  // Klein stuk, zelfde partijen: alleen herindelen (snelste weg, id's blijven gelijk).
  if (job.relayout && !job.overlap && !cur.ov && cur.key && cur.phase === 'full' && cur.srcKey === srcKey && cur.hk === hk) {
    tk.setOptions(job.options);
    tk.redoLayout();
    const count = Math.max(1, tk.getPageCount() | 0);
    cur = { key: ++docKey, phase: 'full', srcKey, hk };
    // zelfde document: toegepaste toonhoogtewijzigingen blijven staan (keep)
    const data = scanDoc(count, { offset: 0, full: true, keep: true, staffMap: job.staffMap });
    if (cur.plain) cur.plain.options = job.options;
    data.key = cur.key;
    const p = pageOfLocal(data, job.anchor);
    data.svgs = { [p]: render(p) };
    postData('done', job.id, data);
    return;
  }

  // Fase 1: voorvertoning met alleen een venster van maten.
  const t0 = Date.now();
  if (job.preview) {
    const sl = sliceMusicXml(xml, job.preview.start, job.preview.count, job.breaks);
    if (sl && !(sl.start === 0 && sl.end >= sl.total)) {
      const count = loadInto(sl.xml, !sl.forced ? job.options
        // zonder één wissel in het venster zou 'encoded' toch zelf gaan indelen
        : Object.assign({}, job.options, { breaks: sl.inserted ? 'encoded' : 'none' }));
      cur = { key: ++docKey, phase: 'preview', srcKey, hk };
      const data = scanDoc(count, { offset: sl.start, full: false, staffMap: job.staffMap });
      data.key = cur.key;
      data.offset = sl.start;
      data.total = sl.total;
      data.windowEnd = sl.end >= sl.total;
      // de laatste pagina van de voorvertoning niet aanbieden (kan anders afbreken)
      data.usable = Math.max(1, Math.min(R, data.windowEnd ? count : count - 1));
      plainBake(job.options);
      data.svgs = { 1: render(1) };
      const usable = data.usable;
      const key = cur.key;
      postData('preview', job.id, data);
      console.info('[verovio-worker] voorvertoning (maten ' + (sl.start + 1) + '–' + sl.end + ' van ' + sl.total +
        ', ' + count + ' pagina\'s) klaar na ' + (Date.now() - t0) + ' ms');
      if (usable > 1) {
        const more = {};
        for (let p = 2; p <= usable; p++) more[p] = render(p);
        post({ id: job.id, type: 'pages', data: { key, svgs: more, noteMarks: allMarks() } });
      }
      await pause(); // ruimte voor render-verzoeken en nieuwere opdrachten
      if (superseded()) { post({ id: job.id, type: 'superseded' }); return; }
    }
  }

  // Overlappende bladzijden (instelling): eigen laadweg; lukt die niet, dan de gewone.
  if (job.overlap > 0) {
    let ovData = null;
    try {
      ovData = await ovBuild(job, xml, hk, superseded);
    } catch (e) {
      if (isFatal(e)) throw e;
      console.warn('[verovio-worker] overlap mislukt; gewone indeling', e);
      ovData = null;
    }
    if (ovData === 'superseded') { post({ id: job.id, type: 'superseded' }); return; }
    if (ovData) { postData('done', job.id, ovData); return; }
    ne = neA;
    await pause();
    if (superseded()) { post({ id: job.id, type: 'superseded' }); return; }
  } else if (tkB || tkS) {
    ovDrop();
  }

  // Fase 2 (of de enige fase): het volledige stuk.
  const t1 = Date.now();
  const count = loadInto(dropSourceBreaks(xml), job.options);
  cur = { key: ++docKey, phase: 'full', srcKey, hk };
  const t2 = Date.now();
  await pause();
  if (superseded()) { post({ id: job.id, type: 'superseded' }); return; }
  const t3 = Date.now();
  const data = scanDoc(count, { offset: 0, full: true, staffMap: job.staffMap });
  data.key = cur.key;
  const p = pageOfLocal(data, job.anchor);
  // nog geen onthouden indeling voor dit scherm: nu vastleggen (kost even, daarom alleen dan)
  if (job.preview && !job.breaks) data.breaks = layoutBreaks(data.measureIds.length, data.pageTable);
  plainBake(job.options);
  data.svgs = { [p]: render(p) };
  postData('done', job.id, data);
  data.heapMB = Math.round(self.verovio.module.HEAPU8.length / 1048576);
  console.info('[verovio-worker] volledig stuk (' + data.measureIds.length + ' maten, ' + count + ' pagina\'s): laden ' +
    (t2 - t1) + ' ms, MEI/tabellen ' + (Date.now() - t3) + ' ms, totaal ' + (Date.now() - t0) + ' ms');
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      // alleen de nieuwste opdracht uitvoeren; tussenliggende overslaan
      const job = queue.pop();
      while (queue.length) post({ id: queue.shift().id, type: 'superseded' });
      if (job.id !== latestJob) { post({ id: job.id, type: 'superseded' }); continue; }
      try {
        await runJob(job);
      } catch (e) {
        post({ id: job.id, type: 'error', error: errText(e), fatal: isFatal(e), filterFailed: !!(e && e.filterFailed) });
      }
    }
  } finally {
    running = false;
  }
}

function doRender(m) {
  if (!tk || m.key !== cur.key) {
    post({ id: m.id, type: 'done', data: { svg: null, page: m.page } });
    return;
  }
  try {
    const svg = render(m.page | 0 || 1);
    post({ id: m.id, type: 'done', data: { svg, page: m.page, noteMarks: allMarks(), ovBad: cur.ov && cur.ov.bad ? cur.ov.bad : 0 } });
  } catch (e) {
    post({ id: m.id, type: 'error', error: errText(e), fatal: isFatal(e) });
  }
}

// Nieuwe lijst toonhoogtewijzigingen. Werkt altijd op het document dat nu geladen is
// (de hoofdthread herkent het aan `key`); de gevraagde pagina wordt alleen opnieuw
// gerenderd als hij bij dat document hoort en door de wijziging geraakt is.
function doNotes(m) {
  desiredEdits = Array.isArray(m.edits) ? m.edits : [];
  if (!tk || !ne.ready) {
    ne.setDesired(desiredEdits);
    post({ id: m.id, type: 'done', data: { key: cur.key || 0, changed: [], page: 0, svg: null, noteMarks: [] } });
    return;
  }
  try {
    let changed = ne.setDesired(desiredEdits);
    if (cur.ov) {
      // bladzijden van de twee delen → getoonde bladzijden
      const shown = new Set();
      for (const p of changed) { const d = cur.ov.disp[0].get(p); if (d) shown.add(d); }
      const chB = neB.setDesired(desiredEdits);
      for (const p of chB) { const d = cur.ov.disp[1].get(p); if (d) shown.add(d); }
      if (changed.size || chB.size) { cur.ov.dirty[0] = true; cur.ov.dirty[1] = true; }
      changed = shown;
    }
    // gewone indeling: de wijzigingen in de tekst zetten en opnieuw inlezen (zelfde indeling)
    if (!cur.ov && changed.size) plainBake(null);
    const page = m.page | 0;
    let svg = null;
    if (page > 0 && m.key === cur.key && changed.has(page)) svg = render(page);
    post({
      id: m.id,
      type: 'done',
      data: { key: cur.key, changed: Array.from(changed), page, svg, noteMarks: allMarks() },
    });
  } catch (e) {
    post({ id: m.id, type: 'error', error: errText(e), fatal: isFatal(e) });
  }
}

// noteInfo: gegevens van een noot (id); noteId: positie → id. Alleen voor het huidige document.
function doNoteQuery(m) {
  const ok = !!tk && ne.ready && m.key === cur.key;
  try {
    if (m.cmd === 'noteInfo') {
      post({ id: m.id, type: 'done', data: { key: cur.key, info: ok ? ne.info(String(m.noteId || '')) : null } });
    } else {
      post({ id: m.id, type: 'done', data: { key: cur.key, noteId: ok ? ne.findId(m.pos) : null } });
    }
  } catch (e) {
    post({ id: m.id, type: 'error', error: errText(e), fatal: isFatal(e) });
  }
}

// Dynamiek voor het afspelen (Verovio zet die niet in het MIDI-bestand): tekens (p, f, …),
// woorden (cresc., dim.) en vorken uit de MEI. → [{ m, k, ts, text } | { m, k, ts, form, m2, ts2 }]
// m: rangnummer van de maat in het document (byId: het id van de maat), k: plek van de balk in
// de balkvolgorde (= volgorde van de sporen), ts: tel in de maat.
function audioMei(t) {
  try { return t.getMEI({ scoreBased: true }) || ''; } catch (e) { if (isFatal(e)) throw e; return ''; }
}
// Balknummer (n) → plek in de balkvolgorde (= volgorde van de sporen in het MIDI-bestand).
function staffOrder(mei) {
  const order = new Map();
  const reSd = /<staffDef\b[^>]*>/g;
  for (let s = reSd.exec(mei); s; s = reSd.exec(mei)) {
    const n = /\sn="(\d+)"/.exec(s[0]);
    if (n && !order.has(n[1])) order.set(n[1], order.size);
  }
  return order;
}
// Liedtekst voor het afspelen (de klinker die het koor zingt): per noot met een lettergreep
// [plek van de balk, begintijd in ms, tekst]. Alleen het eerste couplet. `map`: de tijdlijn van
// Verovio (renderToTimemap), waarin per tijdstip de noten staan die dan beginnen.
function audioLyrics(mei, map) {
  const out = [];
  if (!mei || mei.indexOf('<syl') < 0) return out;
  const order = staffOrder(mei);
  const syl = new Map(); // noot-id → [plek van de balk, tekst]
  const re = /<(\/?)(staff|chord|note|verse|syl)\b([^>]*)>([^<]*)/g;
  let k = null;        // plek van de huidige balk
  let note = null;     // id van de open noot
  let chord = null;    // id's van de noten in het open akkoord
  let verse = false;   // in het eerste couplet van deze noot of dit akkoord?
  let seen = false;    // heeft deze noot / dit akkoord al een couplet gehad?
  for (let m = re.exec(mei); m; m = re.exec(mei)) {
    const close = m[1] === '/';
    const tag = m[2];
    const selfClosing = /\/\s*$/.test(m[3]);
    if (tag === 'staff') {
      if (!close) { const n = /\sn="(\d+)"/.exec(m[3]); k = n && order.has(n[1]) ? order.get(n[1]) : null; }
    } else if (tag === 'chord') {
      if (close) chord = null; else if (!selfClosing) { chord = []; seen = false; }
    } else if (tag === 'note') {
      if (close) note = null;
      else {
        const id = /\sxml:id="([^"]+)"/.exec(m[3]);
        if (chord && id) chord.push(id[1]);
        if (!selfClosing) { note = id ? id[1] : null; if (!chord) seen = false; }
      }
    } else if (tag === 'verse') {
      if (close) verse = false; else if (!selfClosing) { verse = !seen; seen = true; }
    } else if (tag === 'syl' && !close && verse && k != null) {
      const text = m[4].replace(/&[a-z]+;|&#\d+;/g, '').trim();
      if (!text) continue;
      for (const id of (note ? [note] : (chord || []))) if (!syl.has(id)) syl.set(id, [k, text]);
    }
  }
  if (!syl.size) return out;
  for (const ev of map || []) {
    if (!ev || !Array.isArray(ev.on)) continue;
    for (const id of ev.on) {
      const x = syl.get(String(id).replace(/-rend\d+$/, "")); // ook de kopie van een herhaling
      if (x) out.push([x[0], Number(ev.tstamp) || 0, x[1]]);
    }
  }
  return out;
}
function audioDynamics(mei, byId) {
  const out = [];
  if (!mei) return out;
  const order = staffOrder(mei);
  const attr = (tag, name) => { const a = new RegExp('\\s' + name + '="([^"]*)"').exec(tag); return a ? a[1] : null; };
  const ids = [];
  const bodies = [];
  const reM = /<measure\b([^>]*)>([\s\S]*?)<\/measure>/g;
  for (let mm = reM.exec(mei); mm; mm = reM.exec(mei)) {
    ids.push(attr(mm[1], 'xml:id') || '');
    bodies.push(mm[2]);
  }
  const ref = (i) => (byId ? ids[i] : i);
  const staves = (tag) => String(attr(tag, 'staff') || '').split(/\s+/).map((n) => order.get(n)).filter((k) => k != null);
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    if (body.indexOf('<dynam') < 0 && body.indexOf('<hairpin') < 0 && body.indexOf('<dir') < 0) continue;
    const reD = /<(dynam|dir)\b([^>]*)>([\s\S]*?)<\/\1>/g;
    for (let d = reD.exec(body); d; d = reD.exec(body)) {
      const ts = Number(attr(d[2], 'tstamp'));
      const text = d[3].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
      if (!isFinite(ts) || !text || text.length > 40) continue;
      if (d[1] === 'dir' && !/cresc|dim|morendo|smorz/i.test(text)) continue;
      for (const k of staves(d[2])) out.push({ m: ref(i), k, ts, text });
    }
    const reH = /<hairpin\b([^>]*?)\/?>/g;
    for (let hp = reH.exec(body); hp; hp = reH.exec(body)) {
      const ts = Number(attr(hp[1], 'tstamp'));
      const form = attr(hp[1], 'form');
      const t2 = /^(?:(\d+)m\s*\+\s*)?([\d.]+)$/.exec(attr(hp[1], 'tstamp2') || '');
      if (!isFinite(ts) || !t2 || (form !== 'cres' && form !== 'dim')) continue;
      const j = Math.min(bodies.length - 1, i + (Number(t2[1]) || 0));
      for (const k of staves(hp[1])) out.push({ m: ref(i), k, ts, form, m2: ref(j), ts2: Number(t2[2]) });
    }
  }
  return out;
}

// Bij herhalingstekens speelt Verovio de herhaalde maten als kopieën met een eigen id
// ("<id>-rend2"). → het id van de genoteerde maat of noot waar de kopie bij hoort.
function notatedId(t, id) {
  const s = String(id);
  if (!/-rend\d+$/.test(s)) return s;
  try {
    const all = typeof t.getExpansionIdsForElement === 'function' ? t.getExpansionIdsForElement(s) : null;
    if (Array.isArray(all) && all.length && all[0]) return String(all[0]);
  } catch (e) { /* dan op naam */ }
  return s.replace(/-rend\d+$/, '');
}

// Afspeelgegevens van het volledig geladen stuk: het MIDI-bestand van Verovio (base64; één
// spoor per balk, in balkvolgorde) en per maat het begintijdstip in ms. Alleen op verzoek
// (afspelen); kost niets zolang er niet afgespeeld wordt.
function doAudio(m) {
  if (!tk || m.key !== cur.key || cur.phase !== 'full') {
    post({ id: m.id, type: 'done', data: { key: cur.key || 0, midi: null } });
    return;
  }
  // Verborgen partijen laten meespelen: het hele bestand (met alle partijen) apart inlezen, alleen
  // voor het geluid. Wat in beeld staat blijft ongemoeid. De maten gaan in volgorde terug
  // (`order`: [rangnummer van de maat in het stuk, tijd]), want de id's van dit tweede document zijn
  // andere dan die in beeld. Het rangnummer komt uit de volgorde van de maten in dit document.
  // Bij herhalingen speelt Verovio kopieën met nieuwe id's: die horen bij de genoteerde maat.
  if (m.all && cur.hk && cur.hk !== 'dom:' && src != null && cur.srcKey === srcKey) {
    let tk2 = null;
    try {
      const t0 = Date.now();
      tk2 = new self.verovio.toolkit();
      tk2.setOptions({ breaks: 'none', pageWidth: 60000, pageHeight: 60000, adjustPageHeight: false, footer: 'none', header: 'none' });
      if (!tk2.loadData(src)) throw new Error('niet te lezen');
      const rank = new Map();
      const reId = /<measure\b[^>]*?\sxml:id="([^"]+)"/g;
      const mei2 = tk2.getMEI({ scoreBased: true }) || '';
      for (let mm = reId.exec(mei2); mm; mm = reId.exec(mei2)) if (!rank.has(mm[1])) rank.set(mm[1], rank.size);
      const midi = tk2.renderToMIDI();
      const map = tk2.renderToTimemap({ includeMeasures: true, includeRests: false }) || [];
      const order = [];
      for (const ev of map) {
        if (!ev || !ev.measureOn) continue;
        const r = rank.get(notatedId(tk2, ev.measureOn));
        if (r != null) order.push([r, Number(ev.tstamp) || 0]);
      }
      console.info('[verovio-worker] afspeelgegevens met verborgen partijen klaar na ' + (Date.now() - t0) + ' ms');
      const dynamics = audioDynamics(mei2, false);
      const lyrics = audioLyrics(mei2, map);
      post({ id: m.id, type: 'done', data: { key: cur.key, midi, order, count: rank.size, all: true, dynamics, lyrics } });
      return;
    } catch (e) {
      if (isFatal(e)) { post({ id: m.id, type: 'error', error: errText(e), fatal: true }); return; }
      console.warn('[verovio-worker] verborgen partijen laten meespelen mislukt; alleen de zichtbare klinken', e);
    } finally {
      try { if (tk2 && typeof tk2.destroy === 'function') tk2.destroy(); } catch (e) { /* negeren */ }
    }
  }
  try {
    const t0 = Date.now();
    const midi = tk.renderToMIDI();
    const map = tk.renderToTimemap({ includeMeasures: true, includeRests: false }) || [];
    const measures = [];
    for (const ev of map) if (ev && ev.measureOn) measures.push([notatedId(tk, ev.measureOn), Number(ev.tstamp) || 0]);
    console.info('[verovio-worker] afspeelgegevens klaar na ' + (Date.now() - t0) + ' ms');
    const mei = audioMei(tk);
    const dynamics = audioDynamics(mei, true);
    const lyrics = audioLyrics(mei, map);
    console.info('[verovio-worker] dynamiek: ' + dynamics.length + ' tekens en vorken, ' + lyrics.length + ' lettergrepen (' + (Date.now() - t0) + ' ms in totaal)');
    post({ id: m.id, type: 'done', data: { key: cur.key, midi, measures, tempos: loadedTempos, dynamics, lyrics } });
  } catch (e) {
    post({ id: m.id, type: 'error', error: errText(e), fatal: isFatal(e) });
  }
}

self.onmessage = (e) => {
  const m = e.data || {};
  const id = m.id;
  switch (m.cmd) {
    case 'init':
      init().then(
        () => post({ id, type: 'done', data: {} }),
        (err) => post({ id, type: 'error', error: errText(err), fatal: true }),
      );
      break;
    case 'source':
      try {
        src = cleanMusicXml(String(m.xml || ''));
        srcKey = m.srcKey;
        filtered = { key: null, xml: null };
        desiredEdits = [];
        post({ id, type: 'done', data: {} });
      } catch (err) {
        post({ id, type: 'error', error: errText(err) });
      }
      break;
    case 'job':
      // gewenste toonhoogtewijzigingen gelden direct (ook voor latere fasen van deze opdracht)
      if (Array.isArray(m.noteEdits)) desiredEdits = m.noteEdits;
      latestJob = id;
      queue.push(m);
      pump();
      break;
    case 'cancel':
      // alleen als het om het huidige stuk gaat (een nieuw stuk kan al gestart zijn)
      if (m.srcKey === srcKey) {
        latestJob = id;
        while (queue.length) post({ id: queue.shift().id, type: 'superseded' });
        if (m.release) {
          src = null;
          filtered = { key: null, xml: null };
        }
      }
      post({ id, type: 'done', data: {} });
      break;
    case 'render':
      doRender(m);
      break;
    case 'notes':
      doNotes(m);
      break;
    case 'noteInfo':
    case 'noteId':
      doNoteQuery(m);
      break;
    case 'audio':
      doAudio(m);
      break;
    default:
      post({ id, type: 'error', error: 'Onbekende opdracht: ' + m.cmd });
  }
};
