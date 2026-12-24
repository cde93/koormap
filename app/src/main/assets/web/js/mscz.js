// Omzetter MuseScore (.mscz / .mscx) → MusicXML 4.0 (score-partwise), zonder layout.
// Gericht op het 4.x-formaat (museScore version 4.xx); 3.x wordt waar mogelijk ook gelezen.
// Werkwijze: eerst alle maten inlezen tot gebeurtenislijsten per balk en stem,
// daarna per partij de MusicXML schrijven.

import { listZipEntries, readZipEntry } from './zip.js';

const utf8 = new TextDecoder('utf-8');

/* ============================ Ingang ============================ */

/** bytes: Uint8Array van een .mscz (zip) of .mscx (xml). */
export async function msczToMusicXml(bytes, name) {
  if (!bytes) throw new Error('Leeg bestand.');
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  if (!bytes.length) throw new Error('Leeg bestand.');
  let text;
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    text = await extractMscx(bytes);
  } else {
    text = utf8.decode(bytes);
  }
  return mscxToMusicXml(text, name);
}

/** Synchrone omzetting van de tekst van een .mscx-bestand. */
export function mscxToMusicXml(mscxText, name) {
  if (typeof mscxText !== 'string' || !mscxText.trim()) throw new Error('Het MuseScore-bestand is leeg.');
  const text = mscxText.replace(/^\uFEFF/, '');
  let doc = null;
  try { doc = new DOMParser().parseFromString(text, 'application/xml'); } catch (e) { doc = null; }
  if (!doc || doc.getElementsByTagName('parsererror').length) {
    throw new Error('Het MuseScore-bestand bevat geen geldige XML.');
  }
  const root = doc.documentElement;
  if (!root || root.tagName !== 'museScore') throw new Error('Dit is geen MuseScore-bestand.');
  const scoreEl = child(root, 'Score');
  if (!scoreEl) throw new Error('Het MuseScore-bestand bevat geen partituur.');

  const ctx = newContext(root, scoreEl, name);
  try {
    readHeader(ctx);
    readParts(ctx);
    readMeasures(ctx);
    const xml = writeScore(ctx);
    return { xml, warnings: Array.from(ctx.warnings) };
  } catch (e) {
    if (e && e.eigen) throw e;
    throw new Error('Het MuseScore-bestand kon niet omgezet worden: ' + (e && e.message ? e.message : String(e)));
  }
}

// Zoekt het .mscx-bestand in de zip (container.xml, anders eerste .mscx in de root).
async function extractMscx(bytes) {
  let entries;
  try { entries = listZipEntries(bytes); } catch (e) { throw new Error('Het .mscz-bestand is geen geldig zip-bestand.'); }
  const byName = (n) => entries.find((e) => e.name === n);
  let target = null;
  const container = byName('META-INF/container.xml');
  if (container) {
    try {
      const xml = utf8.decode(await readZipEntry(bytes, container));
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      for (const r of Array.from(doc.getElementsByTagName('rootfile'))) {
        const p = r.getAttribute('full-path');
        if (p && /\.mscx$/i.test(p) && !/^Excerpts\//i.test(p) && byName(p)) { target = byName(p); break; }
      }
    } catch (e) { /* terugval hieronder */ }
  }
  if (!target) target = entries.find((e) => /\.mscx$/i.test(e.name) && !e.name.includes('/'));
  if (!target) target = entries.find((e) => /\.mscx$/i.test(e.name) && !/^Excerpts\//i.test(e.name));
  if (!target) throw new Error('Geen MuseScore-partituur (.mscx) gevonden in het .mscz-bestand.');
  let data;
  try { data = await readZipEntry(bytes, target); } catch (e) {
    throw new Error('Het .mscz-bestand kon niet uitgepakt worden: ' + (e && e.message ? e.message : e));
  }
  return utf8.decode(data);
}

function fail(msg) { const e = new Error(msg); e.eigen = true; return e; }

/* ============================ Hulpfuncties ============================ */

// DOM
function kids(el, tag) {
  const r = [];
  if (!el) return r;
  for (const c of el.children) if (!tag || c.tagName === tag) r.push(c);
  return r;
}
function child(el, tag) {
  if (!el) return null;
  for (const c of el.children) if (c.tagName === tag) return c;
  return null;
}
function childText(el, tag) { const c = child(el, tag); return c ? c.textContent.trim() : null; }
function childInt(el, tag, def) {
  const t = childText(el, tag);
  const v = t == null ? NaN : parseInt(t, 10);
  return Number.isFinite(v) ? v : def;
}
function hasDesc(el, tag) { return !!el && el.getElementsByTagName(tag).length > 0; }
function isHidden(el) { return childText(el, 'visible') === '0'; }

// Breuken (in hele noten)
function gcd(a, b) { a = Math.abs(a); b = Math.abs(b); while (b) { const t = a % b; a = b; b = t; } return a || 1; }
function F(n, d) {
  if (d === undefined) d = 1;
  if (d < 0) { n = -n; d = -d; }
  const g = gcd(n, d);
  return { n: n / g, d: d / g };
}
const ZERO = F(0, 1);
function fadd(a, b) { return F(a.n * b.d + b.n * a.d, a.d * b.d); }
function fsub(a, b) { return F(a.n * b.d - b.n * a.d, a.d * b.d); }
function fmul(a, b) { return F(a.n * b.n, a.d * b.d); }
function fdiv(a, b) { return F(a.n * b.d, a.d * b.n); }
function fcmp(a, b) { return a.n * b.d - b.n * a.d; }
function fkey(a) { return a.n + '/' + a.d; }
function parseFrac(s) {
  if (s == null) return null;
  const m = /^\s*(-?\d+)\s*\/\s*(-?\d+)\s*$/.exec(s);
  if (m) { const d = parseInt(m[2], 10); return d ? F(parseInt(m[1], 10), d) : null; }
  const m2 = /^\s*(-?\d+)\s*$/.exec(s);
  return m2 ? F(parseInt(m2[1], 10), 1) : null;
}

// XML-escaping
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Opgemaakte MuseScore-tekst (<font/>, <b>, <sym>…) → gewone tekst
const SYMS = {
  metNoteQuarterUp: '♩', metNoteQuarterDown: '♩', metNote8thUp: '♪', metNote8thDown: '♪',
  metNoteHalfUp: '𝅗𝅥', metNoteHalfDown: '𝅗𝅥', metNoteWhole: '𝅝', metNote16thUp: '𝅘𝅥𝅯',
  metAugmentationDot: '.', segno: '𝄋', coda: '𝄌', dynamicPiano: 'p', dynamicForte: 'f',
  dynamicMezzo: 'm', dynamicSforzando: 's', dynamicZ: 'z', dynamicRinforzando: 'r',
  dynamicNiente: 'n', accidentalFlat: '♭', accidentalSharp: '♯', accidentalNatural: '♮', space: ' ',
};
function textTokens(el, out) {
  out = out || [];
  if (!el) return out;
  for (const n of el.childNodes) {
    if (n.nodeType === 3 || n.nodeType === 4) out.push({ t: n.nodeValue });
    else if (n.nodeType === 1) {
      if (n.tagName === 'sym') out.push({ sym: n.textContent.trim() });
      else if (n.tagName === 'br') out.push({ t: '\n' });
      else textTokens(n, out);
    }
  }
  return out;
}
function tokStr(k) { return k.t != null ? k.t : (SYMS[k.sym] || ''); }
function richText(el) { return textTokens(el).map(tokStr).join(''); }
function elText(el) { return richText(child(el, 'text')).trim(); }
function cleanName(s) { return (s || '').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim(); }

// Nootwaarden
const DUR = {
  long: F(4), breve: F(2), whole: F(1), half: F(1, 2), quarter: F(1, 4), eighth: F(1, 8),
  '16th': F(1, 16), '32nd': F(1, 32), '64th': F(1, 64), '128th': F(1, 128), '256th': F(1, 256),
  '512th': F(1, 512), '1024th': F(1, 1024),
};
const BEAMLVL = { eighth: 1, '16th': 2, '32nd': 3, '64th': 4, '128th': 5, '256th': 6, '512th': 7, '1024th': 8 };
function dotted(base, dots) {
  let d = base, add = base;
  for (let i = 0; i < dots; i++) { add = fmul(add, F(1, 2)); d = fadd(d, add); }
  return d;
}
const GRACE = {
  acciaccatura: ['slash', false], appoggiatura: ['normal', false], grace4: ['normal', false],
  grace16: ['normal', false], grace32: ['normal', false], grace8after: ['normal', true],
  grace16after: ['normal', true], grace32after: ['normal', true],
};
function graceOf(el) {
  for (const c of el.children) { const g = GRACE[c.tagName]; if (g) return { kind: g[0], after: g[1] }; }
  return null;
}

// Toonhoogte: tpc (lijn van kwinten, C = 14) → step/alter
const STEPS = 'FCGDAEB';
const STEP_IDX = { C: 0, D: 1, E: 2, F: 3, G: 4, A: 5, B: 6 };
const STEP_SEMI = [0, 2, 4, 5, 7, 9, 11];
const NAT_TPC = [14, 16, 18, 13, 15, 17, 19];
function tpcInfo(tpc) {
  const step = STEPS[(((tpc + 1) % 7) + 7) % 7];
  const alter = Math.floor((tpc + 1) / 7) - 2;
  return { step, alter };
}
function pitchToTpc(p) { return [14, 21, 16, 11, 18, 13, 20, 15, 10, 17, 12, 19][((p % 12) + 12) % 12]; }
function transposeTpc(tpc, dSteps, dSemis) {
  const { step, alter } = tpcInfo(tpc);
  const s0 = STEP_IDX[step];
  const s1 = (((s0 + dSteps) % 7) + 7) % 7;
  let a = STEP_SEMI[s0] + alter + dSemis - STEP_SEMI[s1];
  a = ((a % 12) + 12) % 12;
  if (a > 6) a -= 12;
  if (a < -2 || a > 2) return tpc;
  return NAT_TPC[s1] + 7 * a;
}
// Geschreven toonsoort voor een transponerend instrument
function writtenKey(k, part) {
  if (!part.dia && !part.chrom) return k;
  if (part.chrom % 12 === 0 && part.dia % 7 === 0) return k;
  let f = transposeTpc(k + 14, -part.dia, -part.chrom) - 14;
  while (f > 7) f -= 12;
  while (f < -7) f += 12;
  return f;
}

// Articulaties, versieringen en technieken
const ARTIC = {
  articStaccato: ['staccato'], articStaccatissimo: ['staccatissimo'], articStaccatissimoWedge: ['staccatissimo'],
  articStaccatissimoStroke: ['staccatissimo'], articAccent: ['accent'], articTenuto: ['tenuto'],
  articMarcato: ['strong-accent'], articTenutoStaccato: ['detached-legato'], articAccentStaccato: ['accent', 'staccato'],
  articMarcatoStaccato: ['strong-accent', 'staccato'], articMarcatoTenuto: ['strong-accent', 'tenuto'],
  articTenutoAccent: ['tenuto', 'accent'], articSoftAccent: ['soft-accent'], articStress: ['stress'],
  articUnstress: ['unstress'],
  // oudere namen (3.x)
  staccato: ['staccato'], staccatissimo: ['staccatissimo'], tenuto: ['tenuto'], accent: ['accent'],
  sforzato: ['accent'], marcato: ['strong-accent'], portato: ['detached-legato'],
};
const ORN = {
  ornamentTrill: '<trill-mark/>', trill: '<trill-mark/>', ornamentShortTrill: '<inverted-mordent/>',
  prall: '<inverted-mordent/>', ornamentMordent: '<mordent/>', mordent: '<mordent/>',
  ornamentTurn: '<turn/>', turn: '<turn/>', ornamentTurnInverted: '<inverted-turn/>',
  ornamentTurnSlash: '<inverted-turn/>', reverseturn: '<inverted-turn/>',
  ornamentTremblement: '<inverted-mordent long="yes"/>', ornamentPrallMordent: '<inverted-mordent long="yes"/>',
};
const TECH = { stringsUpBow: '<up-bow/>', stringsDownBow: '<down-bow/>', upbow: '<up-bow/>', downbow: '<down-bow/>' };

function fermataXml(sub, placement) {
  const s = sub || 'fermataAbove';
  const below = /Below/.test(s) || placement === 'below';
  let shape = '';
  if (/VeryShort/.test(s)) shape = 'double-angled';
  else if (/Short/.test(s)) shape = 'angled';
  else if (/VeryLong/.test(s)) shape = 'double-square';
  else if (/Long/.test(s)) shape = 'square';
  if (/Henze/.test(s)) shape = '';
  const type = below ? 'inverted' : 'upright';
  return shape ? `<fermata type="${type}">${shape}</fermata>` : `<fermata type="${type}"/>`;
}
function breathXml(sym) {
  const s = sym || '';
  if (/^caesura/i.test(s)) {
    const v = /Curved/.test(s) ? 'curved' : /Short/.test(s) ? 'short' : /Thick/.test(s) ? 'thick' : '';
    return v ? `<caesura>${v}</caesura>` : '<caesura/>';
  }
  const v = /Tick/.test(s) ? 'tick' : /Upbow/i.test(s) ? 'upbow' : /Salzedo/.test(s) ? 'salzedo' : /Comma/.test(s) ? 'comma' : '';
  return v ? `<breath-mark>${v}</breath-mark>` : '<breath-mark/>';
}
function applyArtic(cr, sub0) {
  if (!sub0) return;
  if (/^fermata/i.test(sub0)) { cr.fermatas.push(fermataXml(sub0, null)); return; }
  let sub = sub0, place = null;
  const m = /^(.*?)(Above|Below)$/.exec(sub0);
  if (m) { sub = m[1]; place = m[2] === 'Above' ? 'above' : 'below'; }
  const p = place ? ` placement="${place}"` : '';
  const A = ARTIC[sub];
  if (A) {
    for (const a of A) {
      cr.artic.push(a === 'strong-accent' ? `<strong-accent${p} type="${place === 'below' ? 'down' : 'up'}"/>` : `<${a}${p}/>`);
    }
    return;
  }
  if (ORN[sub]) { cr.orn.push(ORN[sub]); return; }
  if (ORN[sub0]) { cr.orn.push(ORN[sub0]); return; }
  if (TECH[sub]) cr.tech.push(TECH[sub]);
  // overige articulaties: stil overslaan
}
function tremoloMarks(sub) {
  const m = /(8|16|32|64)/.exec(sub || '');
  return m ? { 8: 1, 16: 2, 32: 3, 64: 4 }[m[1]] : 0;
}

// Dynamiek
const DYN = new Set(['p', 'pp', 'ppp', 'pppp', 'ppppp', 'pppppp', 'f', 'ff', 'fff', 'ffff', 'fffff', 'ffffff',
  'mp', 'mf', 'sf', 'sfp', 'sfpp', 'fp', 'rf', 'rfz', 'sfz', 'sffz', 'fz', 'n', 'pf', 'sfzp']);

// Maatstrepen
const BAR_STYLE = {
  end: 'light-heavy', double: 'light-light', dashed: 'dashed', dotted: 'dotted', heavy: 'heavy',
  'reverse-end': 'heavy-light', 'double-heavy': 'heavy-heavy', 'heavy-double': 'heavy-heavy',
  tick: 'tick', short: 'short',
};

// Metronoomsymbolen → beat-unit
const MET_UNITS = {
  metNoteDoubleWhole: 'breve', metNoteWhole: 'whole', metNoteHalfUp: 'half', metNoteHalfDown: 'half',
  metNoteQuarterUp: 'quarter', metNoteQuarterDown: 'quarter', metNote8thUp: 'eighth', metNote8thDown: 'eighth',
  metNote16thUp: '16th', metNote16thDown: '16th', metNote32ndUp: '32nd', metNote32ndDown: '32nd',
  metNote64thUp: '64th', metNote64thDown: '64th',
};
const TEMPO_WORDS = {
  ritardando: 'rit.', rallentando: 'rall.', accelerando: 'accel.', allargando: 'allarg.',
  calando: 'calando', lentando: 'lentando', morendo: 'morendo', precipitando: 'precipitando',
  smorzando: 'smorz.', sostenuto: 'sost.', stringendo: 'string.',
};

/* ============================ Context ============================ */

function newContext(root, scoreEl, name) {
  const version = parseFloat(root.getAttribute('version') || '0') || 0;
  return {
    version, scoreEl, name: name || '', warnings: new Set(), meta: {}, titles: {},
    parts: [], staves: [], M: 0, mLen: [], mStart: [], mNum: [], gm: [],
    dens: new Set([1]), divisions: 1, sysSeen: new Set(), flags: {},
  };
}
function warn(ctx, msg) { ctx.warnings.add(msg); }
function noteFrac(ctx, f) { if (f) ctx.dens.add(F(f.n * 4, f.d).d); }

/* ============================ Inlezen: kop ============================ */

function readHeader(ctx) {
  if (ctx.version && ctx.version < 3) warn(ctx, 'Oud MuseScore-formaat (versie ' + ctx.version + '); de omzetting kan onvolledig zijn.');
  for (const mt of kids(ctx.scoreEl, 'metaTag')) {
    const n = mt.getAttribute('name');
    const v = mt.textContent.trim();
    if (n && v) ctx.meta[n] = v;
  }
  // Titelkader: VBox vóór de eerste maat van de eerste balk
  const first = kids(ctx.scoreEl, 'Staff')[0];
  for (const c of kids(first)) {
    if (c.tagName === 'Measure') break;
    if (c.tagName !== 'VBox') continue;
    for (const t of kids(c, 'Text')) {
      const style = childText(t, 'style') || 'frame';
      const txt = elText(t);
      if (txt && !ctx.titles[style]) ctx.titles[style] = txt;
    }
  }
}

/* ============================ Inlezen: partijen ============================ */

function readParts(ctx) {
  for (const p of kids(ctx.scoreEl, 'Part')) {
    const instr = child(p, 'Instrument');
    const part = {
      idx: ctx.parts.length, staves: [], name: '', abbr: '', dia: 0, chrom: 0, isVoice: false,
      hidden: childText(p, 'show') === '0', instrClef: {}, slurs: [], wedges: [], defaultKey: 0,
    };
    if (instr) {
      part.name = cleanName(richText(child(instr, 'longName')));
      part.abbr = cleanName(richText(child(instr, 'shortName')));
      part.dia = childInt(instr, 'transposeDiatonic', 0);
      part.chrom = childInt(instr, 'transposeChromatic', 0);
      const iid = childText(instr, 'instrumentId') || '';
      part.isVoice = /^voice\./.test(iid);
      for (const c of kids(instr)) {
        if (c.tagName !== 'clef' && c.tagName !== 'transposingClef') continue;
        const k = (parseInt(c.getAttribute('staff') || '1', 10) || 1) - 1;
        if (c.tagName === 'transposingClef' || part.instrClef[k] == null) part.instrClef[k] = c.textContent.trim();
      }
    }
    if (!part.name) part.name = cleanName(childText(p, 'trackName') || '');
    part.defaultKey = writtenKey(0, part);
    const sEls = kids(p, 'Staff');
    if (!sEls.length) sEls.push(null);
    for (const s of sEls) {
      const stEl = child(s, 'StaffType');
      const group = stEl ? stEl.getAttribute('group') : null;
      if (group === 'percussion') warn(ctx, 'Slagwerknotatie niet ondersteund; weergegeven als gewone noten.');
      if (group === 'tablature') warn(ctx, 'Tabulatuur weergegeven als gewone notenbalk.');
      const st = {
        part, inPart: part.staves.length, g: ctx.staves.length,
        defClef: s ? (childText(s, 'defaultTransposingClef') || childText(s, 'defaultClef')) : null,
        hidden: part.hidden || (s && childText(s, 'isStaffVisible') === '0'),
        perc: group === 'percussion', brackets: [], content: null, mEls: [], data: [], timeAt: [],
        lastCR: [null, null, null, null], pendClef: null,
      };
      for (const b of kids(s, 'bracket')) {
        st.brackets.push({ type: parseInt(b.getAttribute('type') || '0', 10), span: parseInt(b.getAttribute('span') || '1', 10) });
      }
      part.staves.push(st);
      ctx.staves.push(st);
    }
    ctx.parts.push(part);
  }
  if (!ctx.parts.length) throw fail('Geen partijen gevonden in het MuseScore-bestand.');
  // Inhoud koppelen: <Staff id="N"> direct onder <Score>
  kids(ctx.scoreEl, 'Staff').forEach((c, i) => {
    const id = parseInt(c.getAttribute('id') || '', 10);
    const k = id >= 1 && id <= ctx.staves.length ? id - 1 : i;
    if (k < ctx.staves.length && !ctx.staves[k].content) ctx.staves[k].content = c;
  });
}

/* ============================ Inlezen: maten ============================ */

function readTime(c) {
  const n = childInt(c, 'sigN', 0), d = childInt(c, 'sigD', 0);
  if (n <= 0 || d <= 0) return null;
  return { n, d, sym: childInt(c, 'subtype', 0) };
}
function firstTimeSig(m) {
  for (const v of kids(m, 'voice')) for (const c of kids(v, 'TimeSig')) { const t = readTime(c); if (t) return t; }
  return null;
}
function readKey(c, part) {
  if (child(c, 'custom') || childText(c, 'isAtonal') === '1') return null;
  const ak = childText(c, 'actualKey'), ck = childText(c, 'concertKey'), acc = childText(c, 'accidental');
  let fifths = NaN;
  if (ak != null && (part.chrom || part.dia)) fifths = parseInt(ak, 10);
  else if (ck != null) fifths = writtenKey(parseInt(ck, 10), part);
  else if (acc != null) fifths = parseInt(acc, 10); // 3.x: weergegeven toonsoort
  else fifths = part.defaultKey;
  if (!Number.isFinite(fifths)) return null;
  const mode = childText(c, 'mode');
  return { fifths, mode: mode && /^(major|minor|dorian|phrygian|lydian|mixolydian|aeolian|ionian|locrian)$/.test(mode) ? mode : null };
}

function readMeasures(ctx) {
  // Maten per balk verzamelen; meermaatsrusten (mmRest-kopieën) overslaan
  for (const st of ctx.staves) {
    let seenMeasure = false;
    for (const c of kids(st.content)) {
      if (c.tagName === 'Measure') {
        seenMeasure = true;
        if (childInt(c, 'multiMeasureRest', 0) > 0) continue;
        st.mEls.push(c);
      } else if (/^(VBox|HBox|TBox|FBox)$/.test(c.tagName)) {
        if ((seenMeasure || st.g > 0) && hasDesc(c, 'Text')) warn(ctx, 'Tekstkaders (behalve de titel) overgeslagen.');
      }
    }
  }
  ctx.M = Math.max(0, ...ctx.staves.map((s) => s.mEls.length));
  if (!ctx.M) throw fail('De partituur bevat geen maten.');
  if (ctx.staves.some((s) => s.mEls.length !== ctx.M)) warn(ctx, 'Niet alle balken hebben evenveel maten; ontbrekende maten aangevuld met rusten.');

  // Ronde 1: maatlengtes, maatsoorten, maatnummers
  const M = ctx.M;
  const curTime = ctx.staves.map(() => ({ n: 4, d: 4, sym: 0 }));
  ctx.mStart[0] = ZERO;
  let no = 0, irr = 0;
  for (let mi = 0; mi < M; mi++) {
    let len = null;
    for (const st of ctx.staves) {
      const m = st.mEls[mi];
      if (m) {
        const ts = firstTimeSig(m);
        if (ts) curTime[st.g] = ts;
        if (!len) { const a = parseFrac(m.getAttribute('len')); if (a && a.n > 0) len = a; }
      }
      st.timeAt[mi] = curTime[st.g];
    }
    if (!len) len = F(curTime[0].n, curTime[0].d);
    ctx.mLen[mi] = len;
    ctx.mStart[mi + 1] = fadd(ctx.mStart[mi], len);
    noteFrac(ctx, len);
    const m0 = ctx.staves[0].mEls[mi];
    const irregular = !!m0 && childText(m0, 'irregular') === '1';
    const off = m0 ? childInt(m0, 'noOffset', 0) : 0;
    let label;
    if (irregular) label = mi === 0 ? '0' : 'X' + (++irr);
    else { no += 1 + off; label = String(no); }
    ctx.mNum[mi] = label;
    ctx.gm[mi] = { implicit: irregular, startRepeat: false, endRepeat: 0, barStyle: null, voltaStart: null, voltaStop: null };
  }

  // Ronde 2: inhoud van elke maat
  for (const st of ctx.staves) {
    for (let mi = 0; mi < M; mi++) {
      st.data[mi] = { voices: [] };
      const m = st.mEls[mi];
      if (m) parseMeasure(ctx, st, mi, m);
    }
  }

  // Bogen en crescendovorken nummeren; maatverdeling bepalen
  for (const part of ctx.parts) { numberSpans(part.slurs); numberSpans(part.wedges); }
  let div = 1;
  for (const d of ctx.dens) div = (div / gcd(div, d)) * d;
  if (div > 1000000) { warn(ctx, 'Zeer fijne ritmiek; duren zijn afgerond.'); div = 1000000; }
  ctx.divisions = div;
}

function parseMeasure(ctx, st, mi, m) {
  const g = ctx.gm[mi];
  const data = st.data[mi];
  const late = [];
  let vi = 0;
  for (const c of kids(m)) {
    switch (c.tagName) {
      case 'startRepeat': g.startRepeat = true; break;
      case 'endRepeat': g.endRepeat = Math.max(g.endRepeat, parseInt(c.textContent, 10) || 2); break;
      case 'voice':
        if (vi < 4) data.voices[vi] = parseVoice(ctx, st, mi, vi, c);
        vi++;
        break;
      case 'Jump': case 'Marker': late.push(c); break;
      case 'Image': warn(ctx, 'Afbeeldingen overgeslagen.'); break;
      default: break; // LayoutBreak, vspacer, eid, … genegeerd
    }
  }
  // Sprongen en markeringen op maatniveau → stem 1
  if (late.length) {
    if (!data.voices[0]) data.voices[0] = [];
    for (const c of late) markerDir(ctx, mi, c, data.voices[0]);
    sortEvents(data.voices[0]);
  }
}

/* ---------- Eén stem in één maat ---------- */

function makeCR(pos) {
  return {
    kind: 'cr', pos, isRest: false, type: 'quarter', dots: 0, grace: null, graceAfter: false,
    measureRest: false, dur: ZERO, notes: [], hidden: false, staffMove: 0, stem: null,
    lyrics: [], artic: [], orn: [], tech: [], fermatas: [], breath: null, slurs: [],
    tupStart: [], tupStop: [], timeMod: null, beams: [], beamMode: null,
    tremStart: 0, tremStop: 0, tremSingle: 0, explicitDur: false,
  };
}

function sortEvents(list) {
  // stabiel sorteren op positie (gelijke posities behouden bestandsvolgorde)
  list.sort((a, b) => fcmp(a.pos, b.pos));
}

function parseVoice(ctx, st, mi, vi, vEl) {
  const part = st.part;
  const list = [];
  let pos = ZERO;
  const stack = [];          // tuplets 4.x (Tuplet … endTuplet)
  const byId = {};           // tuplets 3.x/2.x (id-verwijzing)
  const tuplets = [];
  const pendFerm = [];
  const pendOrn = [];
  let lastCR = st.lastCR[vi];
  let tremPending = 0;

  for (const c of kids(vEl)) {
    switch (c.tagName) {
      case 'location': {
        const f = parseFrac(childText(c, 'fractions'));
        if (f) pos = fadd(pos, f);
        break;
      }
      case 'Tuplet': {
        const t = {
          actual: childInt(c, 'actualNotes', 1) || 1, normal: childInt(c, 'normalNotes', 1) || 1,
          bracket: childInt(c, 'bracketType', 0), numType: childInt(c, 'numberType', 0), crs: [], parent: null,
        };
        const id = c.getAttribute('id');
        if (id != null) {
          const pid = childText(c, 'Tuplet');
          t.parent = pid != null ? (byId[pid] || null) : null;
          byId[id] = t;
        } else {
          t.parent = stack.length ? stack[stack.length - 1] : null;
          stack.push(t);
        }
        tuplets.push(t);
        break;
      }
      case 'endTuplet': stack.pop(); break;
      case 'Chord': case 'Rest': {
        let tup = null;
        const ref = childText(c, 'Tuplet');
        if (ref != null && byId[ref]) tup = byId[ref];
        else if (stack.length) tup = stack[stack.length - 1];
        const chain = [];
        for (let t = tup; t; t = t.parent) chain.unshift(t);
        // versieringsnoten die in het akkoord genest zijn (oudere bestanden)
        const inner = c.tagName === 'Chord' ? kids(c, 'Chord').filter((x) => graceOf(x)) : [];
        for (const gEl of inner) if (!graceOf(gEl).after) list.push(parseCR(ctx, st, mi, gEl, pos, []));
        const cr = parseCR(ctx, st, mi, c, pos, chain);
        list.push(cr);
        if (cr.grace) break; // versieringsnoot: geen tijd
        if (pendFerm.length) { cr.fermatas.push(...pendFerm); pendFerm.length = 0; }
        if (pendOrn.length) { cr.orn.push(...pendOrn); pendOrn.length = 0; }
        if (cr.tremStart) tremPending = cr.tremStart;
        else if (tremPending && cr.explicitDur) { cr.tremStop = tremPending; tremPending = 0; }
        for (const t of chain) t.crs.push(cr);
        pos = fadd(pos, cr.dur);
        for (const gEl of inner) if (graceOf(gEl).after) list.push(parseCR(ctx, st, mi, gEl, pos, []));
        lastCR = cr;
        break;
      }
      case 'Clef': {
        // kopsleutels (isHeader) na maat 1 zijn gegenereerd; MuseScore negeert ze
        if (mi > 0 && childText(c, 'isHeader') === '1') break;
        const type = childText(c, 'transposingClefType') || childText(c, 'concertClefType') || childText(c, 'subtype');
        if (type) list.push({ kind: 'attr', what: 'clef', type, pos });
        break;
      }
      case 'KeySig': {
        const k = readKey(c, part);
        if (k) list.push({ kind: 'attr', what: 'key', fifths: k.fifths, mode: k.mode, pos });
        break;
      }
      case 'TimeSig': {
        const t = readTime(c);
        if (t) list.push({ kind: 'attr', what: 'time', n: t.n, d: t.d, sym: t.sym, pos });
        break;
      }
      case 'Dynamic': pushDir(list, dynamicDir(part, c), pos); break;
      case 'Tempo': pushDir(list, tempoDir(c), pos); break;
      case 'StaffText': case 'SystemText': case 'Expression': case 'PlayTechAnnotation':
        pushDir(list, textDir(part, c), pos); break;
      case 'RehearsalMark': {
        const txt = elText(c);
        if (txt && !isHidden(c)) pushDir(list, { kind: 'dir', types: [`<rehearsal>${esc(txt)}</rehearsal>`], placement: 'above', sys: 'reh|' + txt }, pos);
        break;
      }
      case 'Fermata':
        if (!isHidden(c)) pendFerm.push(fermataXml(childText(c, 'subtype'), childText(c, 'placement')));
        break;
      case 'Breath':
        if (lastCR && !isHidden(c)) lastCR.breath = breathXml(childText(c, 'symbol') || childText(c, 'subtype'));
        break;
      case 'BarLine': barLineAt(ctx, mi, pos, childText(c, 'subtype')); break;
      case 'Spanner': voiceSpanner(ctx, st, mi, vi, c, pos, list, pendOrn); break;
      case 'Jump': case 'Marker': markerDir(ctx, mi, c, list); break;
      case 'Harmony': warn(ctx, 'Akkoordsymbolen overgeslagen.'); break;
      case 'FiguredBass': warn(ctx, 'Becijferde bas overgeslagen.'); break;
      case 'Image': warn(ctx, 'Afbeeldingen overgeslagen.'); break;
      default: break; // Beam, Segment, InstrumentChange, … genegeerd
    }
  }
  // fermate aan het eind van de maat: aan de laatste noot hangen
  if (pendFerm.length && lastCR) lastCR.fermatas.push(...pendFerm);
  st.lastCR[vi] = lastCR;

  // antimetrische figuren: begin/eind markeren
  for (const t of tuplets) {
    if (!t.crs.length) continue;
    let level = 1;
    for (let p = t.parent; p; p = p.parent) level++;
    t.crs[0].tupStart.push({ level, bracket: t.bracket, numType: t.numType });
    t.crs[t.crs.length - 1].tupStop.push(level);
  }

  sortEvents(list);
  computeBeams(list, st.timeAt[mi]);
  for (const e of list) { noteFrac(ctx, e.pos); if (e.kind === 'cr') noteFrac(ctx, e.dur); }
  return list;
}

function pushDir(list, d, pos) { if (d) { d.pos = pos; list.push(d); } }

/* ---------- Akkoord of rust ---------- */

function parseCR(ctx, st, mi, el, pos, chain) {
  const cr = makeCR(pos);
  cr.isRest = el.tagName === 'Rest';
  cr.type = childText(el, 'durationType') || 'quarter';
  cr.dots = childInt(el, 'dots', 0);
  const g = cr.isRest ? null : graceOf(el);
  if (g) { cr.grace = g.kind; cr.graceAfter = g.after; }
  cr.hidden = isHidden(el);
  cr.staffMove = childInt(el, 'staffMove', 0);
  cr.beamMode = childText(el, 'BeamMode');
  const sd = childText(el, 'StemDirection');
  if (sd === 'up' || sd === 'down') cr.stem = sd;

  if (cr.type === 'measure') {
    cr.measureRest = true;
    cr.type = null;
    cr.dots = 0;
    cr.dur = parseFrac(childText(el, 'duration')) || ctx.mLen[mi];
    if (cr.dur.n <= 0) cr.dur = ctx.mLen[mi];
  } else {
    let base = DUR[cr.type];
    if (!base) { warn(ctx, 'Onbekende nootwaarde (' + cr.type + ') als kwartnoot gelezen.'); base = DUR.quarter; cr.type = 'quarter'; }
    const nominal = dotted(base, cr.dots);
    if (!cr.grace) {
      let d = nominal, an = 1, nn = 1;
      for (const t of chain) { d = fmul(d, F(t.normal, t.actual)); an *= t.actual; nn *= t.normal; }
      // expliciete duur (bv. tremolo tussen twee akkoorden)
      const ex = parseFrac(childText(el, 'duration'));
      if (ex && ex.n > 0 && fcmp(ex, d) !== 0) {
        const r = fdiv(nominal, ex);
        d = ex; an = r.n; nn = r.d; cr.explicitDur = true;
      }
      cr.dur = d;
      if (an !== nn) cr.timeMod = { actual: an, normal: nn };
    }
  }

  if (!cr.isRest) {
    for (const n of kids(el, 'Note')) { const nn = parseNote(ctx, st, n); if (nn) cr.notes.push(nn); }
    if (!cr.notes.length) { cr.isRest = true; warn(ctx, 'Akkoord zonder noten als rust gelezen.'); }
  }

  // liedtekst (identieke dubbele lettergrepen maar één keer)
  const seen = new Set();
  for (const l of kids(el, 'Lyrics')) {
    if (isHidden(l)) continue;
    const no = Math.max(0, childInt(l, 'no', 0));
    let syl = childText(l, 'syllabic') || 'single';
    if (!/^(single|begin|middle|end)$/.test(syl)) syl = 'single';
    const text = elText(l);
    if (!text) continue;
    const key = no + '|' + syl + '|' + text;
    if (seen.has(key)) continue;
    seen.add(key);
    const tk = childText(l, 'ticks_f') || childText(l, 'ticks');
    const melisma = tk != null && !/^\s*0\s*(\/\s*\d+)?\s*$/.test(tk) && !/^\s*-/.test(tk);
    cr.lyrics.push({ no, syl, text, ext: melisma && (syl === 'single' || syl === 'end') });
  }
  cr.lyrics.sort((a, b) => a.no - b.no);

  // articulaties, versieringen, bogen, tremolo's
  for (const a of kids(el)) {
    switch (a.tagName) {
      case 'Articulation': case 'Ornament':
        if (!isHidden(a)) applyArtic(cr, childText(a, 'subtype') || '');
        break;
      case 'Arpeggio': warn(ctx, "Arpeggio's overgeslagen."); break;
      case 'TremoloTwoChord': cr.tremStart = tremoloMarks(childText(a, 'subtype')); break;
      case 'TremoloSingleChord': cr.tremSingle = tremoloMarks(childText(a, 'subtype')); break;
      case 'Tremolo': {
        const s = childText(a, 'subtype') || '';
        if (/^c/.test(s)) cr.tremStart = tremoloMarks(s); else cr.tremSingle = tremoloMarks(s);
        break;
      }
      case 'Spanner': {
        const type = a.getAttribute('type');
        if (type === 'Slur') slurRec(ctx, st, mi, pos, a, cr);
        else if (type === 'Glissando') warn(ctx, "Glissando's overgeslagen.");
        break;
      }
      default: break;
    }
  }
  return cr;
}

function parseNote(ctx, st, n) {
  const part = st.part;
  const pitch = childInt(n, 'pitch', NaN);
  if (!Number.isFinite(pitch)) return null;
  let tpc = childInt(n, 'tpc', NaN);
  const tpc2 = childInt(n, 'tpc2', NaN);
  if (!Number.isFinite(tpc)) tpc = pitchToTpc(pitch);
  const transp = part.chrom !== 0 || part.dia !== 0;
  let wTpc;
  if (!transp) wTpc = tpc;
  else if (Number.isFinite(tpc2)) wTpc = tpc2;
  else if (part.chrom % 12 === 0 && part.dia % 7 === 0) wTpc = tpc;
  else wTpc = transposeTpc(tpc, -part.dia, -part.chrom);
  const wPitch = pitch - part.chrom;            // geschreven toonhoogte
  const { step, alter } = tpcInfo(wTpc);
  const note = {
    step, alter, octave: Math.floor((wPitch - alter) / 12) - 1,
    tieStart: false, tieStop: false, acc: null, accParen: false, hidden: isHidden(n),
  };
  for (const c of kids(n)) {
    switch (c.tagName) {
      case 'Spanner': {
        const t = c.getAttribute('type');
        if (t === 'Tie') {
          if (child(c, 'next')) note.tieStart = true;
          if (child(c, 'prev')) note.tieStop = true;
        } else if (t === 'Glissando') warn(ctx, "Glissando's overgeslagen.");
        break;
      }
      case 'Tie': note.tieStart = true; break;          // 3.x/2.x
      case 'endSpanner': note.tieStop = true; break;    // 3.x/2.x
      case 'Accidental': {
        const sub = childText(c, 'subtype') || '';
        const acc = ACC[sub];
        if (acc && !isHidden(c)) {
          note.acc = acc;
          const br = childText(c, 'bracket');
          note.accParen = br != null && br !== '0';
        }
        break;
      }
      default: break;
    }
  }
  return note;
}
const ACC = {
  accidentalSharp: 'sharp', accidentalFlat: 'flat', accidentalNatural: 'natural',
  accidentalDoubleSharp: 'double-sharp', accidentalDoubleFlat: 'flat-flat', accidentalSharpSharp: 'sharp-sharp',
  accidentalNaturalFlat: 'natural-flat', accidentalNaturalSharp: 'natural-sharp',
  accidentalTripleSharp: 'triple-sharp', accidentalTripleFlat: 'triple-flat',
  sharp: 'sharp', flat: 'flat', natural: 'natural', sharp2: 'double-sharp', flat2: 'flat-flat',
};

/* ---------- Spanners (bogen, vorken, volta's, lijnen) ---------- */

// Absolute tijd van een <location> (maten + breuk) t.o.v. (maat mi, positie pos)
function locAbs(ctx, mi, pos, loc) {
  const dm = childInt(loc, 'measures', 0);
  const fr = parseFrac(childText(loc, 'fractions')) || ZERO;
  let k = mi + dm;
  if (k < 0) k = 0;
  if (k > ctx.M) k = ctx.M;
  return fadd(fadd(ctx.mStart[k], pos), fr);
}

function slurRec(ctx, st, mi, pos, sp, cr) {
  const nx = child(sp, 'next'), pv = child(sp, 'prev');
  const here = fadd(ctx.mStart[mi], pos);
  let r;
  if (nx) r = { start: true, a: here, b: locAbs(ctx, mi, pos, child(nx, 'location')), number: null };
  else if (pv) r = { start: false, a: locAbs(ctx, mi, pos, child(pv, 'location')), b: here, number: null };
  else return;
  cr.slurs.push(r);
  st.part.slurs.push(r);
}

function voiceSpanner(ctx, st, mi, vi, sp, pos, list, pendOrn) {
  const type = sp.getAttribute('type') || '';
  const nx = child(sp, 'next'), pv = child(sp, 'prev');
  const body = child(sp, type);
  const here = fadd(ctx.mStart[mi], pos);
  const part = st.part;
  switch (type) {
    case 'HairPin': {
      const sub = childInt(body, 'subtype', 0);
      const place = childText(body, 'placement') || (part.isVoice ? 'above' : 'below');
      if (nx) {
        if (body && isHidden(body)) return;
        if (sub === 2 || sub === 3) {
          // crescendo-/diminuendolijn met tekst
          const txt = richText(child(body, 'beginText')).trim() || (sub === 2 ? 'cresc.' : 'dim.');
          list.push({ kind: 'dir', pos, types: [`<words font-style="italic">${esc(txt)}</words>`], placement: place });
          return;
        }
        const r = { start: true, a: here, b: locAbs(ctx, mi, pos, child(nx, 'location')), number: null, wtype: sub === 1 ? 'diminuendo' : 'crescendo' };
        part.wedges.push(r);
        list.push({ kind: 'dir', pos, wedge: r, placement: place });
      } else if (pv) {
        const r = { start: false, a: locAbs(ctx, mi, pos, child(pv, 'location')), b: here, number: null };
        part.wedges.push(r);
        const d = { kind: 'dir', pos, wedge: r, placement: place };
        if (fcmp(pos, ZERO) === 0 && mi > 0) {
          // einde precies op de maatstreep: aan het eind van de vorige maat zetten
          const prev = st.data[mi - 1].voices;
          const tgt = prev[vi] || prev[0] || (prev[0] = []);
          d.pos = ctx.mLen[mi - 1];
          tgt.push(d);
          noteFrac(ctx, d.pos);
        } else list.push(d);
      }
      return;
    }
    case 'Volta': {
      if (!nx || !body) return;
      const g = ctx.gm[mi];
      if (g.voltaStart) return;
      const endAbs = locAbs(ctx, mi, pos, child(nx, 'location'));
      let last = mi;
      while (last + 1 < ctx.M && fcmp(ctx.mStart[last + 1], endAbs) < 0) last++;
      const nums = (childText(body, 'endings') || '1').split(/[\s,]+/).filter(Boolean);
      const number = nums.length ? nums.join(', ') : '1';
      const text = richText(child(body, 'beginText')).trim() || (nums.join('. ') + '.');
      g.voltaStart = { number, text };
      ctx.gm[last].voltaStop = { number, type: childText(body, 'endHookType') === '1' ? 'stop' : 'discontinue' };
      return;
    }
    case 'Pedal': if (nx) warn(ctx, 'Pedaaltekens overgeslagen.'); return;
    case 'Ottava': if (nx) warn(ctx, "Ottava's overgeslagen (noten staan op klinkende hoogte)."); return;
    case 'Trill': if (nx && !(body && isHidden(body))) pendOrn.push('<trill-mark/>'); return;
    case 'TextLine': case 'GradualTempoChange': {
      if (!nx || !body || isHidden(body)) return;
      let txt = richText(child(body, 'beginText')).trim();
      if (!txt && type === 'GradualTempoChange') txt = TEMPO_WORDS[childText(body, 'tempoChangeType') || ''] || '';
      if (!txt) return;
      const d = { kind: 'dir', pos, types: [`<words font-style="italic">${esc(txt)}</words>`], placement: childText(body, 'placement') || 'above' };
      if (type === 'GradualTempoChange') d.sys = 'gtc|' + txt;
      list.push(d);
      return;
    }
    default:
      if (nx && type && type !== 'Slur' && type !== 'Tie') warn(ctx, 'Lijnen van het type ' + type + ' overgeslagen.');
  }
}

/* ---------- Maatstrepen, sprongen, teksten ---------- */

function barLineAt(ctx, mi, pos, sub) {
  const g = ctx.gm[mi];
  const s = sub || 'normal';
  const mlen = ctx.mLen[mi];
  if (fcmp(pos, ZERO) <= 0) { if (s === 'start-repeat') g.startRepeat = true; return; }
  if (fcmp(pos, mlen) < 0) return; // maatstreep midden in de maat: overslaan
  if (s === 'end-repeat') { g.endRepeat = g.endRepeat || 2; return; }
  if (s === 'end-start-repeat') {
    g.endRepeat = g.endRepeat || 2;
    if (mi + 1 < ctx.M) ctx.gm[mi + 1].startRepeat = true;
    return;
  }
  if (s === 'start-repeat') { if (mi + 1 < ctx.M) ctx.gm[mi + 1].startRepeat = true; return; }
  const style = BAR_STYLE[s];
  if (style && !g.barStyle) g.barStyle = style;
}

function markerDir(ctx, mi, c, list) {
  if (isHidden(c)) return;
  const txt = elText(c);
  const sub = (childText(c, 'subtype') || childText(c, 'label') || txt).toLowerCase().replace(/\s+/g, '');
  const end = ctx.mLen[mi];
  const word = (t) => `<words>${esc(t)}</words>`;
  if (c.tagName === 'Jump') {
    const to = (childText(c, 'jumpTo') || '').toLowerCase();
    const dc = to === 'start' || /d\.\s*c\./i.test(txt) || /da capo/i.test(txt);
    list.push({ kind: 'dir', pos: end, types: [word(txt || (dc ? 'D.C.' : 'D.S.'))], placement: 'above', sound: dc ? 'dacapo="yes"' : 'dalsegno="segno"', sys: 'jump|' + txt });
    return;
  }
  if (/tocoda/.test(sub) || /^to coda/i.test(txt)) {
    list.push({ kind: 'dir', pos: end, types: [word(txt || 'To Coda')], placement: 'above', sound: 'tocoda="coda"', sys: 'mark|' + sub + txt });
  } else if (/fine/.test(sub)) {
    list.push({ kind: 'dir', pos: end, types: [word(txt || 'Fine')], placement: 'above', sound: 'fine="yes"', sys: 'mark|' + sub + txt });
  } else if (/segno/.test(sub)) {
    list.unshift({ kind: 'dir', pos: ZERO, types: ['<segno/>'], placement: 'above', sound: 'segno="segno"', sys: 'mark|' + sub });
  } else if (/coda/.test(sub)) {
    list.unshift({ kind: 'dir', pos: ZERO, types: ['<coda/>'], placement: 'above', sound: 'coda="coda"', sys: 'mark|' + sub });
  } else if (txt) {
    list.unshift({ kind: 'dir', pos: ZERO, types: [word(txt)], placement: 'above', sys: 'mark|' + txt });
  }
}

function placementOf(el, def) {
  const p = childText(el, 'placement');
  return p === 'above' || p === 'below' ? p : def;
}

function dynamicDir(part, c) {
  if (isHidden(c)) return null;
  const sub = childText(c, 'subtype') || '';
  const toks = textTokens(child(c, 'text'));
  const plain = toks.filter((k) => k.t != null).map((k) => k.t).join('').replace(/\s+/g, ' ').trim();
  const types = [];
  if (DYN.has(sub)) {
    types.push(`<dynamics><${sub}/></dynamics>`);
    if (plain && plain !== sub) types.push(`<words font-style="italic">${esc(plain)}</words>`);
  } else {
    const txt = plain || toks.map(tokStr).join('').trim();
    if (txt) {
      if (/^[pmfszrn]+$/.test(txt)) types.push(`<dynamics><other-dynamics>${esc(txt)}</other-dynamics></dynamics>`);
      else types.push(`<words font-style="italic">${esc(txt)}</words>`);
    }
  }
  if (!types.length) return null;
  return { kind: 'dir', types, placement: placementOf(c, part.isVoice ? 'above' : 'below') };
}

function textDir(part, c) {
  if (isHidden(c)) return null;
  const txt = elText(c);
  if (!txt) return null;
  const tEl = child(c, 'text');
  const italic = c.tagName === 'Expression' || childText(c, 'italic') === '1' || hasDesc(tEl, 'i');
  const bold = childText(c, 'bold') === '1' || hasDesc(tEl, 'b');
  let attrs = '';
  if (italic) attrs += ' font-style="italic"';
  if (bold) attrs += ' font-weight="bold"';
  const d = { kind: 'dir', types: [`<words${attrs}>${esc(txt)}</words>`], placement: placementOf(c, c.tagName === 'Expression' ? 'below' : 'above') };
  if (c.tagName === 'SystemText') d.sys = 'text|' + txt;
  return d;
}

// Tempo: tekst + metronoomgetal (+ <sound tempo>)
function tempoDir(c) {
  const tps = parseFloat(childText(c, 'tempo') || '');
  const bpm = Number.isFinite(tps) && tps > 0 ? Math.round(tps * 60 * 100) / 100 : null;
  const toks = textTokens(child(c, 'text'));
  const raw = toks.map(tokStr).join('').trim();
  let words = raw, unit = null, dots = 0, perMin = null, paren = false;
  const i = toks.findIndex((k) => k.sym && MET_UNITS[k.sym]);
  if (i >= 0) {
    let j = i + 1;
    while (j < toks.length && (toks[j].sym === 'metAugmentationDot' || toks[j].sym === 'space')) { if (toks[j].sym === 'metAugmentationDot') dots++; j++; }
    const rest = toks.slice(j).map((k) => (k.t != null ? k.t : (k.sym && MET_UNITS[k.sym] ? '\u0001' : ''))).join('');
    const m = /^\s*=\s*(?:c(?:a|irca)?\.?\s*)?(\d+(?:[.,]\d+)?)/.exec(rest);
    if (m) {
      unit = MET_UNITS[toks[i].sym];
      perMin = m[1].replace(',', '.');
      words = toks.slice(0, i).map(tokStr).join('').trim();
      if (/\($/.test(words)) { paren = true; words = words.replace(/\s*\($/, '').trim(); }
    }
  }
  const types = [];
  if (!isHidden(c)) {
    if (words) types.push(`<words font-weight="bold">${esc(words)}</words>`);
    if (unit) types.push(`<metronome parentheses="${paren ? 'yes' : 'no'}"><beat-unit>${unit}</beat-unit>${'<beat-unit-dot/>'.repeat(dots)}<per-minute>${esc(perMin)}</per-minute></metronome>`);
  }
  const sound = bpm ? `tempo="${bpm}"` : null;
  if (!types.length && !sound) return null;
  return { kind: 'dir', types, placement: 'above', sound, sys: 'tempo|' + raw + '|' + bpm };
}

/* ---------- Balken (Verovio balkt MusicXML niet zelf) ---------- */

function beamUnit(ts) {
  const n = ts ? ts.n : 4, d = ts ? ts.d : 4;
  if (d === 8) return n % 3 === 0 ? F(3, 8) : F(1, 4);
  if (d === 16) return n % 3 === 0 ? F(3, 16) : F(1, 8);
  if (d === 2) return F(1, 2);
  if (d === 1) return F(1, 1);
  return F(1, d);
}
function beatIndex(pos, unit) {
  // floor(pos / unit) met gehele getallen
  return Math.floor((pos.n * unit.d) / (pos.d * unit.n));
}
function computeBeams(list, ts) {
  const unit = beamUnit(ts);
  let group = [];
  let prevEnd = null, prevBeat = null;
  const flush = () => { if (group.length > 1) setBeams(group); group = []; };
  for (const e of list) {
    if (e.kind !== 'cr' || e.grace) continue;
    const lvl = e.isRest || !e.type ? 0 : (BEAMLVL[e.type] || 0);
    const mode = e.beamMode || 'auto';
    if (lvl === 0 || mode === 'no') { flush(); prevEnd = fadd(e.pos, e.dur); prevBeat = null; continue; }
    const beat = beatIndex(e.pos, unit);
    const contiguous = prevEnd && fcmp(prevEnd, e.pos) === 0;
    let startNew = !group.length || !contiguous;
    if (!startNew) {
      if (mode === 'begin') startNew = true;
      else if (mode === 'mid' || mode === 'end' || mode === 'begin16' || mode === 'begin32') startNew = false;
      else startNew = beat !== prevBeat;
    }
    if (startNew) flush();
    group.push(e);
    prevEnd = fadd(e.pos, e.dur);
    prevBeat = beat;
    if (mode === 'end') flush();
  }
  flush();
}
function breakLevel(e) { return e.beamMode === 'begin16' ? 2 : e.beamMode === 'begin32' ? 3 : 99; }
function setBeams(g) {
  const lv = g.map((e) => BEAMLVL[e.type] || 1);
  const n = g.length;
  for (let i = 0; i < n; i++) {
    const out = [];
    for (let L = 1; L <= lv[i]; L++) {
      let v;
      if (L === 1) v = i === 0 ? 'begin' : i === n - 1 ? 'end' : 'continue';
      else {
        const prev = i > 0 && lv[i - 1] >= L && L < breakLevel(g[i]);
        const next = i < n - 1 && lv[i + 1] >= L && L < breakLevel(g[i + 1]);
        if (prev && next) v = 'continue';
        else if (next) v = 'begin';
        else if (prev) v = 'end';
        else v = i === 0 ? 'forward hook' : 'backward hook';
      }
      out.push(`<beam number="${L}">${v}</beam>`);
    }
    g[i].beams = out;
  }
}

/* ---------- Nummering van bogen en vorken ---------- */

function numberSpans(recs) {
  const open = new Map();
  for (const s of recs) {
    if (!s.start) continue;
    const k = fkey(s.a) + '|' + fkey(s.b);
    if (!open.has(k)) open.set(k, []);
    open.get(k).push(s);
  }
  const pairs = [];
  for (const e of recs) {
    if (e.start) continue;
    const arr = open.get(fkey(e.a) + '|' + fkey(e.b));
    if (arr && arr.length) pairs.push([arr.shift(), e]);
  }
  pairs.sort((x, y) => fcmp(x[0].a, y[0].a) || fcmp(x[0].b, y[0].b));
  const active = [];
  for (const [s, e] of pairs) {
    for (let i = active.length - 1; i >= 0; i--) if (fcmp(active[i].b, s.a) < 0) active.splice(i, 1);
    const used = new Set(active.map((x) => x.number));
    let num = 1;
    while (used.has(num)) num++;
    s.number = e.number = num;
    active.push({ b: s.b, number: num });
  }
  // losse begin- of eindpunten blijven zonder nummer en worden niet geschreven
}

/* ============================ Schrijven ============================ */

function writeScore(ctx) {
  const o = [];
  o.push('<?xml version="1.0" encoding="UTF-8"?>');
  o.push('<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">');
  o.push('<score-partwise version="4.0">');

  // Titel en makers
  const firstLine = (s) => (s || '').split('\n')[0].trim();
  const title = ctx.meta.workTitle || firstLine(ctx.titles.title) || ctx.name.replace(/\.(mscz|mscx)$/i, '');
  const mvt = ctx.meta.movementTitle || '';
  if (title) o.push(`<work><work-title>${esc(title)}</work-title></work>`);
  const mvtNr = String(ctx.meta.movementNumber || '').trim();
  if (mvtNr) o.push(`<movement-number>${esc(mvtNr)}</movement-number>`);
  if (mvt) o.push(`<movement-title>${esc(mvt)}</movement-title>`);
  o.push('<identification>');
  const composer = ctx.meta.composer || ctx.titles.composer;
  const lyricist = ctx.meta.lyricist || ctx.meta.poet || ctx.titles.poet || ctx.titles.lyricist;
  if (composer) o.push(`<creator type="composer">${esc(composer)}</creator>`);
  if (lyricist) o.push(`<creator type="lyricist">${esc(lyricist)}</creator>`);
  if (ctx.meta.arranger) o.push(`<creator type="arranger">${esc(ctx.meta.arranger)}</creator>`);
  if (ctx.meta.translator) o.push(`<creator type="translator">${esc(ctx.meta.translator)}</creator>`);
  if (ctx.meta.copyright) o.push(`<rights>${esc(ctx.meta.copyright)}</rights>`);
  o.push(`<encoding><software>Koormap mscz.js</software><encoding-date>${new Date().toISOString().slice(0, 10)}</encoding-date></encoding>`);
  o.push('</identification>');

  // Partijenlijst met groepen (akkolades/haken over meerdere partijen)
  const gStart = ctx.parts.map(() => []), gStop = ctx.parts.map(() => []);
  let gnum = 0;
  for (const st of ctx.staves) {
    for (const b of st.brackets) {
      if (b.type < 0) continue;
      const lastStaff = Math.min(ctx.staves.length - 1, st.g + Math.max(1, b.span) - 1);
      const p1 = st.part.idx, p2 = ctx.staves[lastStaff].part.idx;
      if (p1 === p2) continue;
      gnum++;
      const sym = ['bracket', 'brace', 'square', 'line'][b.type] || 'bracket';
      gStart[p1].push(`<part-group type="start" number="${gnum}"><group-symbol>${sym}</group-symbol></part-group>`);
      gStop[p2].unshift(`<part-group type="stop" number="${gnum}"/>`);
    }
  }
  o.push('<part-list>');
  ctx.parts.forEach((part, pi) => {
    for (const x of gStart[pi]) o.push(x);
    o.push(`<score-part id="P${pi + 1}">`);
    o.push(`<part-name>${esc(part.name)}</part-name>`);
    if (part.abbr) o.push(`<part-abbreviation>${esc(part.abbr)}</part-abbreviation>`);
    o.push('</score-part>');
    for (const x of gStop[pi]) o.push(x);
  });
  o.push('</part-list>');

  ctx.parts.forEach((part, pi) => writePart(ctx, part, pi, o));
  o.push('</score-partwise>');
  return o.join('\n');
}

// Sleutel → MusicXML
function clefXml(type, number) {
  const t = type || 'G';
  let sign = 'G', line = 2, oct = 0;
  if (/^PERC/.test(t)) { sign = 'percussion'; line = 0; }
  else if (/^TAB/.test(t)) { sign = 'TAB'; line = 5; }
  else if (t[0] === 'F') { sign = 'F'; line = /^F_B/.test(t) ? 3 : /^F_C/.test(t) ? 5 : 4; }
  else if (t[0] === 'C') { sign = 'C'; const m = /^C(\d)/.exec(t); line = m ? parseInt(m[1], 10) : 3; }
  else { sign = 'G'; line = t === 'G1' ? 1 : 2; }
  if (/15mb/.test(t)) oct = -2;
  else if (/8vb/.test(t)) oct = -1;
  else if (/15ma/.test(t)) oct = 2;
  else if (/8va/.test(t)) oct = 1;
  return `<clef${number ? ` number="${number}"` : ''}><sign>${sign}</sign>${line ? `<line>${line}</line>` : ''}${oct ? `<clef-octave-change>${oct}</clef-octave-change>` : ''}</clef>`;
}
function keyXml(k) { return `<key><fifths>${k.fifths}</fifths>${k.mode ? `<mode>${k.mode}</mode>` : ''}</key>`; }
function timeXml(t) {
  const sym = t.sym === 1 && t.n === 4 && t.d === 4 ? ' symbol="common"' : (t.sym >= 2 && t.sym <= 4 ? ' symbol="cut"' : '');
  return `<time${sym}><beats>${t.n}</beats><beat-type>${t.d}</beat-type></time>`;
}
function transposeXml(part) {
  const oc = Math.trunc(part.chrom / 12);
  return `<transpose><diatonic>${part.dia % 7 || 0}</diatonic><chromatic>${part.chrom % 12 || 0}</chromatic>${oc ? `<octave-change>${oc}</octave-change>` : ''}</transpose>`;
}
// Beginsleutel als de eerste maat geen sleutel bevat
function initialClef(st) {
  if (st.perc) return 'PERC';
  if (st.defClef) return st.defClef;
  let c = st.part.instrClef[st.inPart];
  if (c) {
    // octaverend instrument (bv. tenor −12) met octaverende sleutel: MuseScore exporteert de gewone sleutel
    if (st.part.chrom !== 0 && st.part.chrom % 12 === 0) c = c.replace(/(8vb|8va|15mb|15ma)$/, '');
    return c;
  }
  return st.inPart === 1 ? 'F' : 'G';
}

function toDiv(ctx, f) {
  const v = (f.n * 4 * ctx.divisions) / f.d;
  const r = Math.round(v);
  if (Math.abs(v - r) > 1e-6 && !ctx.flags.round) { ctx.flags.round = true; warn(ctx, 'Sommige duren zijn afgerond.'); }
  return r;
}

function writePart(ctx, part, pi, o) {
  const multi = part.staves.length > 1;
  const ps = { key: null, time: null, clef: part.staves.map(() => null) };
  o.push(`<part id="P${pi + 1}">`);
  for (let mi = 0; mi < ctx.M; mi++) {
    const g = ctx.gm[mi];
    const mlen = ctx.mLen[mi];
    o.push(`<measure number="${esc(ctx.mNum[mi])}"${g.implicit ? ' implicit="yes"' : ''}>`);

    // Linker maatstreep (herhaling, begin volta)
    const left = [];
    if (g.startRepeat) left.push('<bar-style>heavy-light</bar-style>');
    if (pi === 0 && g.voltaStart) left.push(`<ending number="${esc(g.voltaStart.number)}" type="start">${esc(g.voltaStart.text)}</ending>`);
    if (g.startRepeat) left.push('<repeat direction="forward"/>');
    if (left.length) o.push(`<barline location="left">${left.join('')}</barline>`);

    // Attributen aan het begin van de maat
    let keyE = null, timeE = null;
    const clefE = part.staves.map(() => null);
    part.staves.forEach((st, si) => {
      if (st.pendClef) { clefE[si] = st.pendClef; st.pendClef = null; }
      const vs = st.data[mi] ? st.data[mi].voices : [];
      for (const list of vs) {
        if (!list) continue;
        for (const e of list) {
          if (e.kind !== 'attr' || fcmp(e.pos, ZERO) !== 0) continue;
          e.done = true;
          if (e.what === 'key') { if (!keyE) keyE = e; }
          else if (e.what === 'time') { if (!timeE) timeE = e; }
          else if (e.what === 'clef') clefE[si] = e.type;
        }
      }
    });
    if (mi === 0) {
      if (!keyE) keyE = { fifths: part.defaultKey, mode: null };
      if (!timeE) timeE = part.staves[0].timeAt[0];
      part.staves.forEach((st, si) => { if (clefE[si] == null) clefE[si] = initialClef(st); });
    }
    let at = '';
    if (mi === 0) at += `<divisions>${ctx.divisions}</divisions>`;
    if (keyE) { const x = keyXml(keyE); if (x !== ps.key) { at += x; ps.key = x; } }
    // elke maatsoort uit het bestand uitvoeren, ook als die gelijk is aan de geldende (zoals MuseScore)
    if (timeE) { const x = timeXml(timeE); if (x !== ps.time || timeE.what === 'time') { at += x; ps.time = x; } }
    if (mi === 0 && multi) at += `<staves>${part.staves.length}</staves>`;
    clefE.forEach((c, si) => {
      if (c == null) return;
      const x = clefXml(c, multi ? si + 1 : 0);
      if (x !== ps.clef[si]) { at += x; ps.clef[si] = x; }
    });
    if (mi === 0) {
      part.staves.forEach((st, si) => { if (st.hidden) at += `<staff-details${multi ? ` number="${si + 1}"` : ''} print-object="no"/>`; });
      if (part.dia || part.chrom) at += transposeXml(part);
    }
    if (at) o.push(`<attributes>${at}</attributes>`);

    // Stemmen: balk 1 stem 1–4, balk 2 stem 5–8, …
    let cur = ZERO;
    part.staves.forEach((st, si) => {
      const vs = st.data[mi] ? st.data[mi].voices : [];
      for (let vi = 0; vi < 4; vi++) {
        let list = vs[vi];
        if (vi === 0 && !(list && list.some((e) => e.kind === 'cr'))) {
          // stem 1 zonder noten: maatrust toevoegen
          const r = makeCR(ZERO);
          r.isRest = true; r.measureRest = true; r.type = null; r.dur = mlen;
          list = [r].concat(list || []);
          if (st.mEls[mi]) { if (!ctx.flags.empty) { ctx.flags.empty = true; warn(ctx, 'Lege maat aangevuld met een rust (maat ' + ctx.mNum[mi] + ').'); } }
        }
        if (!list || !list.length) continue;
        if (fcmp(cur, ZERO) > 0) { o.push(`<backup><duration>${toDiv(ctx, cur)}</duration></backup>`); cur = ZERO; }
        cur = writeStream(ctx, part, st, si, vi, mi, list, o, ps, multi);
        // controle: klopt de som van de duren met de maatlengte?
        let end = ZERO;
        for (const e of list) if (e.kind === 'cr' && !e.grace) { const x = fadd(e.pos, e.dur); if (fcmp(x, end) > 0) end = x; }
        if (fcmp(end, mlen) > 0) {
          if (!ctx.flags.over) { ctx.flags.over = true; warn(ctx, 'Te veel noten in een stem (eerst in maat ' + ctx.mNum[mi] + ').'); }
        } else if (vi === 0 && fcmp(end, mlen) < 0) {
          if (!ctx.flags.under) { ctx.flags.under = true; warn(ctx, 'Onvolledige stem aangevuld met lege ruimte (eerst in maat ' + ctx.mNum[mi] + ').'); }
          cur = moveTo(ctx, o, cur, mlen, si * 4 + vi + 1, multi ? si + 1 : 0);
        }
      }
    });

    // Rechter maatstreep (herhaling, einde volta, dubbele streep/slotstreep)
    const right = [];
    const style = g.endRepeat ? 'light-heavy' : g.barStyle;
    if (style) right.push(`<bar-style>${style}</bar-style>`);
    if (pi === 0 && g.voltaStop) right.push(`<ending number="${esc(g.voltaStop.number)}" type="${g.voltaStop.type}"/>`);
    if (g.endRepeat) right.push(`<repeat direction="backward"${g.endRepeat > 2 ? ` times="${g.endRepeat}"` : ''}/>`);
    if (right.length) o.push(`<barline location="right">${right.join('')}</barline>`);
    o.push('</measure>');
  }
  o.push('</part>');
}

// Cursor verplaatsen met <forward> of <backup>
function moveTo(ctx, o, cur, pos, voice, staffNo) {
  const c = fcmp(pos, cur);
  if (c > 0) {
    o.push(`<forward><duration>${toDiv(ctx, fsub(pos, cur))}</duration><voice>${voice}</voice>${staffNo ? `<staff>${staffNo}</staff>` : ''}</forward>`);
  } else if (c < 0) {
    o.push(`<backup><duration>${toDiv(ctx, fsub(cur, pos))}</duration></backup>`);
  }
  return pos;
}

function writeStream(ctx, part, st, si, vi, mi, list, o, ps, multi) {
  const voice = si * 4 + vi + 1;
  const staffNo = multi ? si + 1 : 0;
  const mlen = ctx.mLen[mi];
  let cur = ZERO;
  for (const e of list) {
    if (e.kind === 'attr') {
      if (e.done) continue;
      if (e.what === 'clef' && fcmp(e.pos, mlen) >= 0) { st.pendClef = e.type; continue; } // sleutel vóór volgende maat
      let x = '';
      if (e.what === 'clef') { const c = clefXml(e.type, staffNo); if (c !== ps.clef[si]) { ps.clef[si] = c; x = c; } }
      else if (e.what === 'key') { const k = keyXml(e); if (k !== ps.key) { ps.key = k; x = k; } }
      else if (e.what === 'time') { const t = timeXml(e); ps.time = t; x = t; }
      if (x) { cur = moveTo(ctx, o, cur, e.pos, voice, staffNo); o.push(`<attributes>${x}</attributes>`); }
      continue;
    }
    if (e.kind === 'dir') {
      if (e.sys) {
        const k = mi + '|' + fkey(e.pos) + '|' + e.sys;
        if (ctx.sysSeen.has(k)) continue;   // systeemtekst maar één keer
        ctx.sysSeen.add(k);
      }
      const x = dirXml(e, staffNo);
      if (!x) continue;
      cur = moveTo(ctx, o, cur, e.pos, voice, staffNo);
      o.push(x);
      continue;
    }
    if (e.kind === 'cr') {
      cur = moveTo(ctx, o, cur, e.pos, voice, staffNo);
      writeCR(ctx, part, si, voice, e, o, multi);
      if (!e.grace) cur = fadd(cur, e.dur);
    }
  }
  return cur;
}

function dirXml(e, staffNo) {
  let types = e.types || [];
  if (e.wedge) {
    if (e.wedge.number == null) return null;
    types = [`<wedge type="${e.wedge.start ? e.wedge.wtype : 'stop'}" number="${e.wedge.number}"/>`];
  }
  if (!types.length) return e.sound ? `<sound ${e.sound}/>` : null;
  let x = `<direction${e.placement ? ` placement="${e.placement}"` : ''}>`;
  for (const t of types) x += `<direction-type>${t}</direction-type>`;
  if (staffNo) x += `<staff>${staffNo}</staff>`;
  if (e.sound) x += `<sound ${e.sound}/>`;
  return x + '</direction>';
}

function writeCR(ctx, part, si, voice, cr, o, multi) {
  let staffIdx = si + (cr.staffMove || 0);
  if (staffIdx < 0) staffIdx = 0;
  if (staffIdx >= part.staves.length) staffIdx = part.staves.length - 1;
  const dur = cr.grace ? 0 : toDiv(ctx, cr.dur);
  const notes = cr.isRest ? [null] : cr.notes;
  notes.forEach((n, i) => {
    const first = i === 0;
    const hidden = cr.hidden || (n && n.hidden);
    let x = `<note${hidden ? ' print-object="no"' : ''}>`;
    if (cr.grace) x += cr.grace === 'slash' ? '<grace slash="yes"/>' : '<grace/>';
    if (!first) x += '<chord/>';
    if (!n) x += cr.measureRest ? '<rest measure="yes"/>' : '<rest/>';
    else x += `<pitch><step>${n.step}</step>${n.alter ? `<alter>${n.alter}</alter>` : ''}<octave>${n.octave}</octave></pitch>`;
    if (!cr.grace) x += `<duration>${dur}</duration>`;
    if (n && n.tieStop) x += '<tie type="stop"/>';
    if (n && n.tieStart) x += '<tie type="start"/>';
    x += `<voice>${voice}</voice>`;
    if (cr.type) { x += `<type>${cr.type}</type>`; x += '<dot/>'.repeat(cr.dots); }
    if (n && n.acc) x += `<accidental${n.accParen ? ' parentheses="yes"' : ''}>${n.acc}</accidental>`;
    if (cr.timeMod) x += `<time-modification><actual-notes>${cr.timeMod.actual}</actual-notes><normal-notes>${cr.timeMod.normal}</normal-notes></time-modification>`;
    if (n && cr.stem) x += `<stem>${cr.stem}</stem>`;
    if (multi) x += `<staff>${staffIdx + 1}</staff>`;
    if (first) x += cr.beams.join('');

    // notaties
    let nt = '';
    if (n && n.tieStop) nt += '<tied type="stop"/>';
    if (n && n.tieStart) nt += '<tied type="start"/>';
    if (first) {
      for (const s of cr.slurs) if (s.number != null && !s.start) nt += `<slur type="stop" number="${s.number}"/>`;
      for (const s of cr.slurs) if (s.number != null && s.start) nt += `<slur type="start" number="${s.number}"/>`;
      for (const t of cr.tupStart) {
        const br = t.bracket === 1 ? ' bracket="yes"' : t.bracket === 2 ? ' bracket="no"' : '';
        const sn = t.numType === 1 ? ' show-number="both"' : t.numType === 2 ? ' show-number="none"' : '';
        nt += `<tuplet type="start" number="${t.level}"${br}${sn}/>`;
      }
      for (const lvl of cr.tupStop) nt += `<tuplet type="stop" number="${lvl}"/>`;
      let orn = cr.orn.join('');
      if (cr.tremStart) orn += `<tremolo type="start">${cr.tremStart}</tremolo>`;
      if (cr.tremStop) orn += `<tremolo type="stop">${cr.tremStop}</tremolo>`;
      if (cr.tremSingle) orn += `<tremolo type="single">${cr.tremSingle}</tremolo>`;
      if (orn) nt += `<ornaments>${orn}</ornaments>`;
      if (cr.tech.length) nt += `<technical>${cr.tech.join('')}</technical>`;
      const art = cr.artic.join('') + (cr.breath || '');
      if (art) nt += `<articulations>${art}</articulations>`;
      nt += cr.fermatas.join('');
    }
    if (nt) x += `<notations>${nt}</notations>`;

    // liedtekst
    if (first) {
      for (const l of cr.lyrics) {
        x += `<lyric number="${l.no + 1}"><syllabic>${l.syl}</syllabic><text>${esc(l.text)}</text>${l.ext ? '<extend/>' : ''}</lyric>`;
      }
    }
    x += '</note>';
    o.push(x);
  });
}
