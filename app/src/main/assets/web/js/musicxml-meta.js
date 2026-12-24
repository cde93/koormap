// Metadata uit MusicXML en tekstdecodering.

/** Bytes → string. Let op BOM, UTF-16 en de encoding in de XML-declaratie. */
export function decodeXml(bytes) {
  const b = bytes;
  let label = 'utf-8';
  let start = 0;
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
    start = 3;
  } else if (b[0] === 0xff && b[1] === 0xfe) {
    label = 'utf-16le'; start = 2;
  } else if (b[0] === 0xfe && b[1] === 0xff) {
    label = 'utf-16be'; start = 2;
  } else if (b[0] === 0x3c && b[1] === 0x00) {
    label = 'utf-16le';
  } else if (b[0] === 0x00 && b[1] === 0x3c) {
    label = 'utf-16be';
  } else {
    let head = '';
    const n = Math.min(b.length, 200);
    for (let i = 0; i < n; i++) head += String.fromCharCode(b[i]);
    const m = /^\s*<\?xml[^>]*encoding\s*=\s*["']([^"']+)["']/i.exec(head);
    if (m) {
      const enc = m[1].toLowerCase();
      if (!/^(utf-?8|us-ascii|ascii|utf-?16.*)$/.test(enc)) label = enc;
    }
  }
  let dec;
  try { dec = new TextDecoder(label); } catch (e) { dec = new TextDecoder('utf-8'); }
  return dec.decode(b.subarray(start));
}

function text(el) {
  return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
}

/**
 * → { title, composer, parts: string[], error?: string }
 * Zonder titel wordt de bestandsnaam zonder extensie gebruikt.
 */
export function extractMeta(xml, fileName) {
  const fallbackTitle = String(fileName || 'Naamloos').replace(/\.(musicxml|xml|mxl)$/i, '');
  let doc;
  try {
    doc = new DOMParser().parseFromString(xml, 'application/xml');
  } catch (e) {
    return { title: fallbackTitle, composer: '', parts: [], error: 'Geen geldige XML.' };
  }
  const root = doc.documentElement;
  if (!root || doc.getElementsByTagName('parsererror').length) {
    return { title: fallbackTitle, composer: '', parts: [], error: 'Geen geldige XML.' };
  }
  if (root.nodeName !== 'score-partwise' && root.nodeName !== 'score-timewise') {
    return { title: fallbackTitle, composer: '', parts: [], error: 'Geen MusicXML-partituur.' };
  }

  // Deel van een groter werk (bijv. "Magnificat" met de delen als losse bestanden): de titel
  // wordt "Werk – 2. Deel", zodat de delen in de lijst uit elkaar te houden zijn.
  const work = text(doc.querySelector('work > work-title'));
  const mvt = text(doc.querySelector('movement-title')).replace(/[.\s]+$/, '');
  const mvtNr = movementNumber(text(doc.querySelector('movement-number')), work && mvt ? fileName : '');
  let title = partTitle(work, mvt, mvtNr);
  if (!title) {
    for (const c of Array.from(doc.getElementsByTagName('credit-words'))) {
      const t = text(c);
      if (t) { title = t; break; }
    }
  }
  if (!title) title = fallbackTitle;

  let composer = '';
  for (const c of Array.from(doc.getElementsByTagName('creator'))) {
    if ((c.getAttribute('type') || '').toLowerCase() === 'composer') {
      composer = text(c);
      if (composer) break;
    }
  }

  const parts = Array.from(doc.getElementsByTagName('score-part')).map((sp, i) => {
    const name = text(sp.querySelector('part-name')) || text(sp.querySelector('part-abbreviation'));
    return name || 'Partij ' + (i + 1);
  });

  const out = { title, composer, parts };
  if (work && mvt) { out.work = work; out.mvt = mvt; if (mvtNr) out.mvtNr = mvtNr; }
  return out;
}

/** Nummer van het deel: uit het bestand, anders een los getal van 1–2 cijfers in de bestandsnaam. */
export function movementNumber(given, fileName) {
  const g = /\d+/.exec(String(given || ''));
  if (g) return Number(g[0]);
  const base = String(fileName || '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
  const m = /(?:^|[-_ .])(\d{1,2})(?=[-_ .]|$)/.exec(base);
  return m ? Number(m[1]) : 0;
}

/** "Werk – 2. Deel"; zonder deel gewoon de werktitel (of de deeltitel). */
export function partTitle(work, mvt, nr) {
  if (!work) return mvt || '';
  if (!mvt) return work;
  if (!nr && mvt.toLowerCase() === work.toLowerCase()) return work;
  return work + ' – ' + (nr ? nr + '. ' : '') + mvt;
}
