// highlight.js — "mijn partij" en maatmarkering [A]
//
// Beheert in het aantekeningendocument: myPart (balknummer of null), dimOthers (boolean)
// en measureMarks ([{ from, to, staff, color }], from/to = maat-index, staff = balk of null).
//
// Tekent markeringen in een eigen laag (.hl-layer) als eerste kind van `stage`, dus
// achter de SVG van de pagina. Dimmen gebeurt met een klasse op SVG-elementen die
// engine.js van data-kb-staff voorzien heeft.

import { isInstrument } from './instruments.js';

export const MARK_COLORS = ['#ffd54a', '#8bd17c', '#7cc4f2', '#f59ab5'];
// Kleuren voor "mijn partij markeren": bewust andere dan die van de maatmarkeringen.
export const MY_COLORS = ['#c9a2f2', '#ffb36b', '#5fd3c4', '#b8bcc4'];
// Hoe de eigen partij opvalt (instelling myPartStyle): 'dim' = de rest vervaagt, 'mark' = een
// gekleurde baan achter de eigen balk, 'uit' = niets. Per stuk aan of uit met doc.dimOthers.
export function myPartStyle(settings) {
  const v = settings && settings.myPartStyle;
  return v === 'mark' || v === 'uit' ? v : 'dim';
}

const VOICE_GROUPS = [
  ['sopraan', 'soprano', 'sopr', 'sop', 's', 'canto', 'cantus', 'discant', 'sopran', 'soprani', 'sopranen', 'sopranos'],
  ['alt', 'alto', 'a', 'contralto', 'mezzo', 'alti', 'alten', 'altos', 'contralti'],
  ['tenor', 'ten', 't', 'tenore', 'tenori', 'tenoren', 'tenors'],
  ['bariton', 'baritone', 'bar', 'baritons'],
  ['bas', 'bass', 'basso', 'b', 'bajo', 'bassi', 'bassen', 'basse', 'basses'],
];

function norm(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function tokens(s) {
  return norm(s).split(' ').filter(Boolean);
}

function groupOf(word) {
  for (let i = 0; i < VOICE_GROUPS.length; i++) if (VOICE_GROUPS[i].includes(word)) return i;
  return -1;
}

// "Tenor 2", "Tenor II": het nummer van een gesplitste stem ('1', '2', …) uit de woorden.
const ROMAN = { i: '1', ii: '2', iii: '3', iv: '4' };
function numsOf(words) {
  return words.map((w) => (/^\d+$/.test(w) ? w : (ROMAN[w] || null))).filter(Boolean);
}

// Kiest de partij die past bij settings.myVoice ("Alt", "Tenor 2", "S", ...). → balknummer of null
// - instrumenten doen niet mee ("Bas" is geen "Basso continuo" of "Bassoon");
// - een solopartij alleen als de stem zelf "solo" noemt: een koorzanger zingt de koorpartij;
// - is de partij gesplitst en noemt de stem geen nummer, dan telt de voorkeur `prefNr` (1 of 2);
// - past er niets, dan null (liever geen partij dan een gok).
export function guessPart(parts, myVoice, prefNr) {
  if (!parts || !parts.length || !myVoice) return null;
  const want = tokens(myVoice);
  if (!want.length) return null;
  const wantNum = numsOf(want)[0] || (prefNr > 0 ? String(prefNr) : null);
  const wantSolo = want.includes('solo') || want.includes('soli');
  const wantGroups = want.map(groupOf).filter((g) => g >= 0);
  const wantText = norm(myVoice);
  let best = null;
  let bestScore = 0;
  for (const p of parts) {
    const lt = tokens(p.label);
    const labelText = norm(p.label);
    const exact = labelText === wantText;
    if (!exact && isInstrument(p.label)) continue;
    if (!exact && !wantSolo && (lt.includes('solo') || lt.includes('soli'))) continue;
    let score = 0;
    if (exact) score += 100;
    else if (labelText.startsWith(wantText) || (wantText.length > 2 && labelText.includes(wantText))) score += 50;
    const lg = lt.map(groupOf).filter((g) => g >= 0);
    if (wantGroups.length && lg.some((g) => wantGroups.includes(g))) {
      // "Sopraan Alt" op één balk telt minder dan alleen "Sopraan"
      score += lg.length === 1 ? 30 : 15;
    }
    if (score > 0 && wantNum) {
      const nums = numsOf(lt);
      if (nums.includes(wantNum)) score += 10;
      else if (nums.length) score -= 5;
    }
    if (score > bestScore) {
      bestScore = score;
      best = p.staff;
    }
  }
  return bestScore > 0 ? best : null;
}

// Alle balken van de engine: [{ staff, label, hidden }] (originele balknummers).
function stavesOf(engine) {
  try {
    if (typeof engine.getStaves === 'function') return engine.getStaves() || [];
    return (engine.getParts() || [])
      .filter((p) => p && p.staff != null)
      .map((p) => ({ staff: p.staff, label: p.label, hidden: !!p.hidden }));
  } catch (e) {
    return [];
  }
}

export function createHighlight({ engine, stage, annotations, settings, onChange }) {
  const doc = annotations;
  if (!Array.isArray(doc.measureMarks)) doc.measureMarks = [];
  if (typeof doc.dimOthers !== 'boolean') doc.dimOthers = true;
  if (doc.myPart === undefined) {
    doc.myPart = guessPart(stavesOf(engine).filter((s) => !s.hidden), settings && settings.myVoice, settings && Number(settings.myVoiceNr));
  }
  doc.measureMarks = doc.measureMarks.filter(validMark).map(normMark);

  const layer = document.createElement('div');
  layer.className = 'hl-layer';
  stage.insertBefore(layer, stage.firstChild);

  let markMode = false;
  let markColor = MARK_COLORS[0];
  let staffOnly = false;
  let drag = null; // { start, end, staff, mode: 'add'|'remove' }

  const changed = () => {
    try { if (onChange) onChange(); } catch (e) { console.error(e); }
  };

  function validMark(m) {
    return m && Number.isFinite(Number(m.from)) && Number.isFinite(Number(m.to));
  }
  function normMark(m) {
    const a = Math.round(Number(m.from));
    const b = Math.round(Number(m.to));
    return {
      from: Math.min(a, b),
      to: Math.max(a, b),
      staff: m.staff == null ? null : Number(m.staff),
      color: typeof m.color === 'string' && m.color ? m.color : MARK_COLORS[0],
    };
  }

  // Bestaat balk n en wordt hij getoond?
  function partExists(n) {
    return n != null && stavesOf(engine).some((p) => p.staff === n && !p.hidden);
  }

  function hiddenStaves() {
    try {
      const g = engine.getGeometry();
      return g && Array.isArray(g.hiddenStaves) ? g.hiddenStaves : [];
    } catch (e) {
      return [];
    }
  }

  // Markering op een verborgen balk: niet zichtbaar, dus ook niet aanraken.
  function onHiddenStaff(mk) {
    return mk.staff != null && hiddenStaves().indexOf(mk.staff) >= 0;
  }

  function applyDim() {
    const svg = engine.svg;
    if (!svg) return;
    const my = doc.myPart;
    const dim = !!doc.dimOthers && myPartStyle(settings) === 'dim' && partExists(my);
    for (const el of svg.querySelectorAll('[data-kb-staff]')) {
      const n = parseInt(el.getAttribute('data-kb-staff'), 10);
      el.classList.toggle('kb-dim', dim && n !== my);
    }
    svg.classList.toggle('kb-dimming', dim);
  }

  function rect(x, y, w, h, cls, color) {
    const d = document.createElement('div');
    d.className = cls;
    d.style.left = x + 'px';
    d.style.top = y + 'px';
    d.style.width = Math.max(0, w) + 'px';
    d.style.height = Math.max(0, h) + 'px';
    if (color) d.style.backgroundColor = color;
    layer.appendChild(d);
    return d;
  }

  function markRect(m, staffN, sh) {
    const pad = sh * 0.55;
    if (staffN != null) {
      const s = m.staves.find((st) => st.n === staffN);
      if (!s) return null;
      return { x: m.x, y: s.top - pad, w: m.w, h: s.bottom - s.top + 2 * pad };
    }
    return { x: m.x, y: m.y - pad, w: m.w, h: m.h + 2 * pad };
  }

  function covers(mark, index, staffN) {
    if (index < mark.from || index > mark.to) return false;
    if (staffN === undefined) return true;
    return mark.staff == null || mark.staff === staffN;
  }

  function render() {
    layer.textContent = '';
    applyDim();
    const g = engine.getGeometry();
    if (!g || !g.measures.length) return;
    const sh = g.staffHeight || 20;
    const first = g.measures[0].index;
    const last = g.measures[g.measures.length - 1].index;

    // Eigen partij markeren: een baan achter de eigen balk, per systeem aaneengesloten. Waar een
    // maatmarkering over die balk ligt, wijkt de baan: twee kleuren over elkaar worden modderig.
    if (doc.dimOthers && myPartStyle(settings) === 'mark' && partExists(doc.myPart)) {
      const mine = doc.myPart;
      const col = settings && /^#[0-9a-f]{6}$/i.test(settings.myPartColor || '') ? settings.myPartColor : MY_COLORS[0];
      const op = Math.min(0.9, Math.max(0.1, Number(settings && settings.myPartStrength) || 0.4));
      const pad = sh * 0.4;
      let run = null;
      const flush = () => { if (run) { rect(run.x, run.y, run.w, run.h, 'hl-mine', col).style.opacity = String(op); run = null; } };
      for (const m of g.measures) {
        const st = m.staves.find((x) => x.n === mine);
        const taken = doc.measureMarks.some((mk) => !onHiddenStaff(mk) && covers(mk, m.index, mine));
        if (!st || taken) { flush(); continue; }
        const y = st.top - pad;
        if (run && Math.abs(run.y - y) < 1 && Math.abs(run.x + run.w - m.x) < 2) run.w = m.x + m.w - run.x;
        else { flush(); run = { x: m.x, y, w: m.w, h: st.bottom - st.top + 2 * pad }; }
      }
      flush();
    }

    // Markeringen
    for (const mark of doc.measureMarks) {
      if (mark.to < first || mark.from > last) continue;
      for (const m of g.measures) {
        if (m.index < mark.from || m.index > mark.to) continue;
        const r = markRect(m, mark.staff, sh);
        if (r) rect(r.x, r.y, r.w, r.h, 'hl-mark', mark.color);
      }
    }

    // Voorbeeld tijdens slepen
    if (drag) {
      const a = Math.min(drag.start, drag.end);
      const b = Math.max(drag.start, drag.end);
      for (const m of g.measures) {
        if (m.index < a || m.index > b) continue;
        const r = markRect(m, drag.staff, sh);
        if (!r) continue;
        if (drag.mode === 'add') rect(r.x, r.y, r.w, r.h, 'hl-mark hl-preview', markColor);
        else rect(r.x, r.y, r.w, r.h, 'hl-mark hl-remove');
      }
    }

    // Streep links van de eigen partij aan het begin van elk systeem
    const my = doc.myPart;
    if (partExists(my)) {
      let prevY = null;
      for (const m of g.measures) {
        const s = m.staves.find((st) => st.n === my);
        const newSystem = prevY === null || Math.abs(m.y - prevY) > sh * 0.5;
        prevY = m.y;
        if (!s || !newSystem) continue;
        const bw = Math.max(3, sh * 0.12);
        rect(Math.max(0, m.x - bw - 3), s.top - sh * 0.15, bw, s.bottom - s.top + sh * 0.3, 'hl-mypart');
      }
    }
  }

  function onRendered() {
    drag = null;
    render();
  }
  engine.on('pagerendered', onRendered);

  // ---- treffen -----------------------------------------------------------

  function hitTest(clientX, clientY) {
    const g = engine.getGeometry();
    if (!g || !g.measures.length) return null;
    const sr = stage.getBoundingClientRect();
    const px = clientX - sr.left;
    const py = clientY - sr.top;
    const sh = g.staffHeight || 20;
    let best = null;
    let bestD = Infinity;
    for (const m of g.measures) {
      if (px < m.x || px > m.x + m.w) continue;
      const top = m.y - sh * 1.2;
      const bottom = m.y + m.h + sh * 2.2; // ruimte voor liedtekst onder de onderste balk
      if (py < top || py > bottom) continue;
      const d = py < m.y ? m.y - py : py > m.y + m.h ? py - (m.y + m.h) : 0;
      if (d < bestD) {
        bestD = d;
        best = m;
      }
    }
    if (!best) return null;
    let staff = null;
    let sd = Infinity;
    for (const s of best.staves) {
      const d = py < s.top ? s.top - py : py > s.bottom ? py - s.bottom : 0;
      // liedtekst staat onder de balk: lichte voorkeur voor de balk erboven
      const dd = py > s.bottom ? d * 0.7 : d;
      if (dd < sd) {
        sd = dd;
        staff = s.n;
      }
    }
    return { index: best.index, staff };
  }

  // ---- markeren ----------------------------------------------------------

  function subtract(a, b, staffN) {
    const out = [];
    for (const mk of doc.measureMarks) {
      const scoped = staffN === undefined || mk.staff == null || mk.staff === staffN;
      if (!scoped || mk.to < a || mk.from > b || onHiddenStaff(mk)) {
        out.push(mk);
        continue;
      }
      if (mk.from < a) out.push({ ...mk, to: a - 1 });
      if (mk.to > b) out.push({ ...mk, from: b + 1 });
    }
    doc.measureMarks = out;
  }

  function addRange(a, b, staffN, color) {
    // overlap met dezelfde reikwijdte eerst weghalen, dan samenvoegen met aangrenzende
    const same = (mk) => (mk.staff == null ? null : mk.staff) === staffN;
    const rest = doc.measureMarks.filter((mk) => !same(mk));
    const mine = doc.measureMarks.filter(same);
    const tmp = [];
    for (const mk of mine) {
      if (mk.to < a || mk.from > b) { tmp.push(mk); continue; }
      if (mk.from < a) tmp.push({ ...mk, to: a - 1 });
      if (mk.to > b) tmp.push({ ...mk, from: b + 1 });
    }
    tmp.push({ from: a, to: b, staff: staffN, color });
    tmp.sort((x, y) => x.from - y.from);
    const merged = [];
    for (const mk of tmp) {
      const prev = merged[merged.length - 1];
      if (prev && prev.color === mk.color && prev.to + 1 >= mk.from) prev.to = Math.max(prev.to, mk.to);
      else merged.push({ ...mk });
    }
    doc.measureMarks = rest.concat(merged);
  }

  function beginMark(clientX, clientY) {
    if (!markMode) return false;
    const hit = hitTest(clientX, clientY);
    if (!hit) return false;
    const staffN = staffOnly ? hit.staff : null;
    const isMarked = doc.measureMarks.some((mk) =>
      !onHiddenStaff(mk) && covers(mk, hit.index, staffOnly ? staffN : undefined));
    drag = { start: hit.index, end: hit.index, staff: staffN, mode: isMarked ? 'remove' : 'add' };
    render();
    return true;
  }

  function moveMark(clientX, clientY) {
    if (!drag) return;
    const hit = hitTest(clientX, clientY);
    if (!hit || hit.index === drag.end) return;
    drag.end = hit.index;
    render();
  }

  function endMark() {
    if (!drag) return;
    const a = Math.min(drag.start, drag.end);
    const b = Math.max(drag.start, drag.end);
    if (drag.mode === 'add') addRange(a, b, drag.staff, markColor);
    else subtract(a, b, staffOnly ? drag.staff : undefined);
    drag = null;
    render();
    changed();
  }

  function cancelMark() {
    if (!drag) return;
    drag = null;
    render();
  }

  return {
    get myPart() { return partExists(doc.myPart) ? doc.myPart : null; },
    get dimOthers() { return !!doc.dimOthers; },
    get markMode() { return markMode; },
    get markColor() { return markColor; },
    get staffOnly() { return staffOnly; },
    get marking() { return !!drag; },
    get hasMarks() { return doc.measureMarks.length > 0; },
    setMyPart(n) {
      doc.myPart = n == null ? null : Number(n);
      render();
      changed();
    },
    setDimOthers(on) {
      doc.dimOthers = !!on;
      render();
      changed();
    },
    setMarkMode(on) {
      markMode = !!on;
      if (!markMode) cancelMark();
    },
    setMarkColor(c) { if (c) markColor = c; },
    setStaffOnly(on) { staffOnly = !!on; },
    clearMarks() {
      if (!doc.measureMarks.length) return;
      doc.measureMarks = [];
      render();
      changed();
    },
    hitTest,
    beginMark,
    moveMark,
    endMark,
    cancelMark,
    render,
    destroy() {
      engine.off('pagerendered', onRendered);
      if (layer.parentNode) layer.parentNode.removeChild(layer);
    },
  };
}
