// lyric-xml.js — liedtekst in MusicXML opzoeken en vervangen (pure functies, geen DOM).
//
// Een lettergreep wordt aangewezen met { partId, staffInPart, measure, ord }:
//   measure = 0-gebaseerde maatindex binnen de partij, staffInPart = balk binnen de partij
//   (1 = eerste), ord = rangnummer van de <lyric> (met tekst) in die maat op die balk, in
//   documentvolgorde. Dat is dezelfde volgorde als de verzen in de gezette pagina.
// Alleen <score-partwise>. De tekst wordt vervangen zonder de rest van het bestand te raken.

const ENT = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export function decodeText(s) {
  return String(s == null ? '' : s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
      if (e[0] === '#') {
        const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        try { return String.fromCodePoint(n); } catch (err) { return all; }
      }
      return Object.prototype.hasOwnProperty.call(ENT, e) ? ENT[e] : all;
    });
}

export function encodeText(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Vergelijkbare vorm van een lettergreep (zonder spaties, streepjes en bindboogjes). */
export function normText(s) {
  return String(s == null ? '' : s).replace(/[\s\u00A0\-_\u2010-\u2015\u203F\u035C]+/g, '').toLowerCase();
}

// [begin, eind) van de inhoud van <part id="partId"> (na </part-list>), of null.
function partRange(xml, partId) {
  const le = xml.indexOf('</part-list>');
  const re = /<part(?=[\s>])([^>]*)>/g;
  re.lastIndex = le >= 0 ? le : 0;
  let m;
  while ((m = re.exec(xml))) {
    const id = /\bid\s*=\s*(["'])(.*?)\1/.exec(m[1]);
    if (!id || decodeText(id[2]) !== String(partId)) continue;
    const start = m.index + m[0].length;
    const end = xml.indexOf('</part>', start);
    return [start, end > start ? end : xml.length];
  }
  return null;
}

// [begin, eind) van maat `index` (0-gebaseerd) binnen [from, to), of null.
function measureRange(xml, from, to, index) {
  const re = /<measure(?=[\s>\/])/g;
  re.lastIndex = from;
  let k = -1;
  let start = -1;
  let m;
  while ((m = re.exec(xml)) && m.index < to) {
    k++;
    if (k === index) start = m.index;
    else if (k === index + 1) return [start, m.index];
  }
  return start >= 0 ? [start, to] : null;
}

/**
 * De lettergrepen van één maat op één balk, in documentvolgorde:
 * [{ ord, text, texts: [{ start, end }] (inhoud van elke <text>), lyricStart, lyricEnd }].
 * `text` = de <text>-delen achter elkaar (bij een samentrekking met een spatie ertussen).
 */
export function lyricsIn(xml, partId, measure, staffInPart) {
  const pr = partRange(xml, partId);
  if (!pr) return [];
  const mr = measureRange(xml, pr[0], pr[1], measure);
  if (!mr) return [];
  const out = [];
  const noteRe = /<note(?=[\s>])[\s\S]*?<\/note>/g;
  noteRe.lastIndex = mr[0];
  let n;
  while ((n = noteRe.exec(xml)) && n.index < mr[1]) {
    const note = n[0];
    if (note.indexOf('<lyric') < 0) continue;
    const st = /<staff>\s*(\d+)\s*<\/staff>/.exec(note);
    if ((st ? parseInt(st[1], 10) : 1) !== staffInPart) continue;
    const lyrRe = /<lyric(?=[\s>])[^>]*>([\s\S]*?)<\/lyric>/g;
    let l;
    while ((l = lyrRe.exec(note))) {
      if (/\/>$/.test(l[0].slice(0, l[0].indexOf('>') + 1))) { lyrRe.lastIndex = l.index + l[0].indexOf('>') + 1; continue; }
      const base = n.index + l.index;
      const texts = [];
      const parts = [];
      const txRe = /<text(?=[\s>])[^>]*>([\s\S]*?)<\/text>/g;
      let t;
      while ((t = txRe.exec(l[0]))) {
        const cs = base + t.index + t[0].indexOf('>') + 1;
        texts.push({ start: cs, end: cs + t[1].length });
        parts.push(decodeText(t[1]));
      }
      if (!texts.length) continue;
      out.push({ ord: out.length, text: parts.join(' '), texts, lyricStart: base, lyricEnd: base + l[0].length });
    }
  }
  return out;
}

/**
 * Past tekstwijzigingen toe. edits: [{ partId, staffInPart, measure, ord, text, orig }].
 * Een wijziging geldt alleen als de tekst in het bestand nog `orig` is (na het vervangen van
 * het bestand door een andere versie kan dat anders zijn). → { xml, applied: [edit, …] }
 */
export function applyLyricEdits(xml, edits) {
  const cuts = [];
  const applied = [];
  const cache = new Map();
  for (const e of edits || []) {
    if (!e || typeof e.text !== 'string' || !e.text.trim()) continue;
    const key = e.partId + '\u0001' + e.measure + '\u0001' + e.staffInPart;
    let list = cache.get(key);
    if (!list) { list = lyricsIn(xml, e.partId, e.measure, e.staffInPart); cache.set(key, list); }
    const l = list[e.ord];
    if (!l || l.used) continue;
    if (normText(l.text) !== normText(e.orig)) continue;
    l.used = true;
    // De nieuwe tekst komt in de eerste <text>; verdere delen van een samentrekking vervallen.
    cuts.push([l.texts[0].start, l.texts[0].end, encodeText(e.text.trim())]);
    if (l.texts.length > 1) {
      const from = xml.indexOf('</text>', l.texts[0].end) + 7;
      const to = xml.indexOf('</text>', l.texts[l.texts.length - 1].end) + 7;
      if (from >= 7 && to > from) cuts.push([from, to, '']);
    }
    applied.push(e);
  }
  if (!cuts.length) return { xml, applied };
  cuts.sort((a, b) => b[0] - a[0]);
  let out = xml;
  for (const [a, b, s] of cuts) out = out.slice(0, a) + s + out.slice(b);
  return { xml: out, applied };
}
