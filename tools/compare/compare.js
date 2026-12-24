// Vergelijkt de uitvoer van js/mscz.js met de MusicXML-export van MuseScore zelf.
// Wordt alleen bij het ontwikkelen gebruikt (tools/compare), niet in de app.

// Zet een MusicXML-document om naar: [ { id, measures: [ [eventstring, ...], ... ] } ]
export function normalize(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('XML niet te lezen');
  const parts = [];
  for (const part of doc.querySelectorAll('score-partwise > part')) {
    let divisions = 1;
    const measures = [];
    for (const m of part.children) {
      if (m.tagName !== 'measure') continue;
      let t = 0; let lastOnset = 0;
      const ev = [];
      for (const el of m.children) {
        if (el.tagName === 'attributes') {
          const d = el.querySelector('divisions');
          if (d) divisions = Number(d.textContent) || 1;
          const k = el.querySelector('key > fifths'); if (k) ev.push(`@key ${k.textContent.trim()}`);
          const ti = el.querySelector('time');
          if (ti) ev.push(`@time ${ti.querySelector('beats')?.textContent.trim()}/${ti.querySelector('beat-type')?.textContent.trim()}`);
          for (const c of el.querySelectorAll('clef')) {
            ev.push(`@clef${c.getAttribute('number') || 1} ${c.querySelector('sign')?.textContent.trim()}${c.querySelector('line')?.textContent.trim() || ''}${c.querySelector('clef-octave-change')?.textContent.trim() || ''}`);
          }
        } else if (el.tagName === 'backup') {
          t -= Number(el.querySelector('duration')?.textContent || 0) / divisions;
        } else if (el.tagName === 'forward') {
          t += Number(el.querySelector('duration')?.textContent || 0) / divisions;
        } else if (el.tagName === 'note') {
          const grace = !!el.querySelector(':scope > grace');
          const chord = !!el.querySelector(':scope > chord');
          const dur = grace ? 0 : Number(el.querySelector(':scope > duration')?.textContent || 0) / divisions;
          const onset = chord ? lastOnset : t;
          const voice = el.querySelector(':scope > voice')?.textContent.trim() || '1';
          const staff = el.querySelector(':scope > staff')?.textContent.trim() || '1';
          let what;
          const p = el.querySelector(':scope > pitch');
          if (p) {
            what = `${p.querySelector('step')?.textContent.trim()}${p.querySelector('alter')?.textContent.trim() || 0}/${p.querySelector('octave')?.textContent.trim()}`;
          } else if (el.querySelector(':scope > rest')) {
            what = 'R';
          } else what = '?';
          const ties = [...el.querySelectorAll(':scope > tie')].map((x) => x.getAttribute('type')).sort().join('+');
          const lyr = [...el.querySelectorAll(':scope > lyric')].map((l) =>
            `${l.getAttribute('number') || 1}:${l.querySelector('syllabic')?.textContent.trim() || ''}:${[...l.querySelectorAll('text')].map((x) => x.textContent).join('')}`);
          const invisible = el.getAttribute('print-object') === 'no';
          ev.push({ staff, voice, onset: Math.round(onset * 10000) / 10000, what,
            s: `s${staff}v${voice} t${fmt(onset)} ${grace ? 'g' : ''}${what} d${fmt(dur)}${ties ? ' tie:' + ties : ''}${lyr.length ? ' [' + [...new Set(lyr)].join('|') + ']' : ''}${invisible ? ' (onzichtbaar)' : ''}` });
          if (!chord) { lastOnset = t; t += dur; }
        }
      }
      const head = ev.filter((e) => typeof e === 'string');
      const notes = ev.filter((e) => typeof e !== 'string')
        .sort((a, b) => a.staff.localeCompare(b.staff) || a.voice.localeCompare(b.voice) || a.onset - b.onset || a.what.localeCompare(b.what))
        .map((e) => e.s);
      measures.push({ n: m.getAttribute('number'), implicit: m.getAttribute('implicit') === 'yes', head, notes });
    }
    parts.push({ id: part.getAttribute('id'), measures });
  }
  const names = [...doc.querySelectorAll('part-list > score-part > part-name')].map((n) => n.textContent.trim());
  return { parts, names };
}

function fmt(x) { return String(Math.round(x * 10000) / 10000); }

// Vergelijkt twee genormaliseerde documenten. → { ok, summary, diffs: string[] }
export function compare(ours, ref, maxDiffs = 6) {
  const diffs = [];
  let bad = 0; let total = 0; let headBad = 0;
  if (ours.parts.length !== ref.parts.length) {
    diffs.push(`aantal partijen: wij ${ours.parts.length}, MuseScore ${ref.parts.length}`);
  }
  const np = Math.min(ours.parts.length, ref.parts.length);
  for (let p = 0; p < np; p++) {
    const a = ours.parts[p].measures; const b = ref.parts[p].measures;
    if (a.length !== b.length) diffs.push(`partij ${p + 1}: aantal maten wij ${a.length}, MuseScore ${b.length}`);
    const nm = Math.min(a.length, b.length);
    for (let i = 0; i < nm; i++) {
      total++;
      const sa = a[i].notes.join('\n'); const sb = b[i].notes.join('\n');
      if (sa !== sb) {
        bad++;
        if (diffs.length < maxDiffs) {
          const onlyA = a[i].notes.filter((x) => !b[i].notes.includes(x));
          const onlyB = b[i].notes.filter((x) => !a[i].notes.includes(x));
          diffs.push(`partij ${p + 1} maat ${b[i].n}:\n   wij:       ${onlyA.slice(0, 4).join(' ; ') || '(niets extra)'}\n   MuseScore: ${onlyB.slice(0, 4).join(' ; ') || '(niets extra)'}`);
        }
      }
      const ha = a[i].head.join(' '); const hb = b[i].head.join(' ');
      if (ha !== hb) {
        headBad++;
        if (diffs.length < maxDiffs) diffs.push(`partij ${p + 1} maat ${b[i].n} attributen: wij "${ha}" / MuseScore "${hb}"`);
      }
    }
  }
  return { ok: bad === 0 && headBad === 0 && diffs.length === 0, total, bad, headBad, diffs };
}
