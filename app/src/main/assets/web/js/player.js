// player.js — afspelen van de partituur (zoals in MuseScore), voor het instuderen.
//
// Wordt pas geladen als iemand op Afspelen drukt (dynamische import in score-view.js);
// zolang er niet afgespeeld wordt, kost dit niets. Staat de instelling uit, dan komt deze
// module nooit in het geheugen.
//
// Gegevens: engine.getAudioData() → het MIDI-bestand dat Verovio van het geladen stuk maakt
// (één spoor per balk) plus het begintijdstip van elke maat. Klank: Web Audio, een eenvoudige
// ingebouwde klank per noot (aangehouden toon voor stemmen, wegstervende toon voor
// toetsinstrumenten). Geen geluidsbestanden, dus niets te downloaden.
//
// API: createPlayer({ engine, stage, bar, myStaff, onState, hint, … }) →
//   { open(), close(), toggle(), stale(), onPageRendered(), destroy(), isOpen, isPlaying,
//     ready(), parts, setLevel(key, level), update(resetLevels) }
// Klank per partij: opts.partSounds() → { partijsleutel: 'vrouwen' | 'mannen' | 'piano' } gaat
// voor de herkenning op naam; opts.othersSoft() zet de andere partijen dan de eigen op zacht.

const LOOKAHEAD = 0.25;    // s vooruit inplannen
const TICK_MS = 40;
const RATES = [0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.5];
const LEVELS = [1, 0.3, 0];   // per partij: voluit, zacht, uit
const LEVEL_NAMES = ['voluit', 'zacht', 'uit'];
// Orkestinstrumenten met een eigen klank, herkend aan de naam van de partij (Nederlands, Engels,
// Duits, Italiaans, Frans en gangbare afkortingen). De volgorde telt: "violoncello" is geen viool.
export const INSTRUMENTS = ['viool', 'altviool', 'cello', 'contrabas', 'fluit', 'hobo', 'klarinet', 'fagot', 'hoorn', 'trompet', 'trombone', 'tuba', 'pauken', 'harp', 'orgel'];
const INST_RE = [
  ['', /harpsi|klavecimbel|cembalo|clavecin|clavicembalo/],               // blijft piano
  ['hobo', /engelse? hoorn|english horn|cor anglais|corno inglese|englisch ?horn/],
  ['cello', /cell|violonc|\b(vc|vlc)\b/],
  ['contrabas', /contrabas|kontrabass|double ?bass|contrabbass|contrebasse|violone|\b(cb|kb|db)\b/],
  ['altviool', /altviool|altviolen|viola|\bviole\b|bratsche|\balto(s)? ?\(?viol|\b(vla|vle|va)\b/],
  ['viool', /viool|violen|violin|violon|geige|\b(vl|vln|vn)\b|strijk|strings|streicher|archi/],
  ['fluit', /fluit|flute|flot|floete|flaut|piccolo|recorder|traverso|\bfl\b/],
  ['hobo', /hobo|oboe|oboi|hautbois|\b(ob|hb)\b/],
  ['klarinet', /klarinet|clarinet|\b(cl|kl|klar)\b/],
  ['fagot', /fagot|bassoon|basson|\b(fg|fag|bsn)\b/],
  ['trombone', /trombon|bazuin|posaune|\b(tbn|trb|pos)\b/],
  ['trompet', /trompet|trumpet|tromba|trombe|clarino|clarini|\b(tpt|trp|trba|trpt)\b/],
  ['tuba', /tuba/],
  ['hoorn', /hoorn|horn|corno|corni|\b(cor|hn)\b/],
  ['pauken', /pauk|timp/],
  ['harp', /\bharp\b|harfe|harpe|\barpa\b/],
  ['orgel', /orgel|organ|orgue|continuo|generalbas|\bbc\b/],
];
export function instOf(label) {
  const l = String(label || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z]+/g, ' ').trim();
  for (const [name, re] of INST_RE) if (re.test(l)) return name;
  return '';
}
const DECAY_RE = /piano|klavier|cembalo|harps|clavecin|orgel|organ|harp|gitaar|guitar|luit|lute|pizz/i;

function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2).toLowerCase(), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid);
  return e;
}

const SVG = (d) => '<svg class="kb-icon" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" ' +
  'fill="currentColor" stroke="none">' + d + '</svg>';
const IC = {
  play: SVG('<path d="M8 5.5v13l11-6.5z"/>'),
  pause: SVG('<path d="M7 5h3.6v14H7zM13.4 5H17v14h-3.6z"/>'),
  restart: SVG('<path d="M6 5h2.4v14H6zM19 5.5v13L9.5 12z"/>'),
  loop: SVG('<path d="M7 7h10v3l4-4-4-4v3H5v6h2zM17 17H7v-3l-4 4 4 4v-3h12v-6h-2z"/>'),
  mixer: SVG('<path d="M5 3.5h2v6.2H5zM5 14.3h2v6.2H5zM11 3.5h2v2.2h-2zM11 10.3h2v10.2h-2zM17 3.5h2v9.2h-2zM17 17.3h2v3.2h-2z"/><rect x="3.5" y="10.2" width="5" height="3.6" rx="1"/><rect x="9.5" y="6.2" width="5" height="3.6" rx="1"/><rect x="15.5" y="13.2" width="5" height="3.6" rx="1"/>'),
};

// ---- MIDI lezen ---------------------------------------------------------------

function b64Bytes(b64) {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

// → { notes: [{ t, d, p, v, tr }] (seconden, op tijd gesorteerd), tracks: aantal sporen met noten }
export function parseMidi(u) {
  const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
  if (u.length < 14 || dv.getUint32(0) !== 0x4d546864) throw new Error('Geen MIDI-bestand');
  const ntr = dv.getUint16(10);
  const div = dv.getUint16(12) || 120;
  let p = 8 + dv.getUint32(4);
  const tempos = [];          // { tick, us }
  const sigs = [];            // { tick, num, den } maatsoorten
  const raw = [];             // { tick, dur (ticks), p, v, tr }
  for (let k = 0; k < ntr && p + 8 <= u.length; k++) {
    const len = dv.getUint32(p + 4);
    let q = p + 8;
    const end = Math.min(u.length, q + len);
    let tick = 0;
    let run = 0;
    const open = new Map();   // toonhoogte → [index in raw]
    while (q < end) {
      let d = 0;
      let b;
      do { b = u[q++]; d = (d << 7) | (b & 127); } while (b & 128);
      tick += d;
      let st = u[q];
      if (st & 128) { q++; if (st < 0xf0) run = st; } else st = run;
      if (st === 0xff) {
        const ty = u[q++];
        let n = 0;
        do { b = u[q++]; n = (n << 7) | (b & 127); } while (b & 128);
        if (ty === 0x51 && n >= 3) tempos.push({ tick, us: (u[q] << 16) | (u[q + 1] << 8) | u[q + 2] });
        else if (ty === 0x58 && n >= 2) sigs.push({ tick, num: u[q], den: 1 << u[q + 1] });
        q += n;
      } else if (st === 0xf0 || st === 0xf7) {
        let n = 0;
        do { b = u[q++]; n = (n << 7) | (b & 127); } while (b & 128);
        q += n;
      } else {
        const hi = st & 0xf0;
        if (hi === 0x90 || hi === 0x80) {
          const pitch = u[q];
          const vel = u[q + 1];
          q += 2;
          if (hi === 0x90 && vel > 0) {
            const i = raw.length;
            raw.push({ tick, dur: 0, p: pitch, v: vel, tr: k });
            if (!open.has(pitch)) open.set(pitch, []);
            open.get(pitch).push(i);
          } else {
            const list = open.get(pitch);
            if (list && list.length) {
              const i = list.shift();
              raw[i].dur = tick - raw[i].tick;
            }
          }
        } else if (hi === 0xc0 || hi === 0xd0) q += 1;
        else q += 2;
      }
    }
    for (const list of open.values()) for (const i of list) raw[i].dur = Math.max(1, tick - raw[i].tick);
    p = end;
  }
  // ticks → seconden via de tempowissels
  tempos.sort((a, b) => a.tick - b.tick);
  if (!tempos.length || tempos[0].tick > 0) tempos.unshift({ tick: 0, us: 500000 });
  let acc = 0;
  for (let i = 0; i < tempos.length; i++) {
    tempos[i].at = acc;
    if (i + 1 < tempos.length) acc += ((tempos[i + 1].tick - tempos[i].tick) / div) * (tempos[i].us / 1e6);
  }
  const sec = (tick) => {
    let lo = 0;
    let hi = tempos.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (tempos[mid].tick <= tick) lo = mid; else hi = mid - 1;
    }
    const tp = tempos[lo];
    return tp.at + ((tick - tp.tick) / div) * (tp.us / 1e6);
  };
  const used = Array.from(new Set(raw.map((n) => n.tr))).sort((a, b) => a - b);
  const notes = raw.filter((n) => n.dur > 0).map((n) => {
    const t = sec(n.tick);
    return { t, d: Math.max(0.03, sec(n.tick + n.dur) - t), p: n.p, v: n.v, tr: n.tr };
  });
  notes.sort((a, b) => a.t - b.t);
  raw.sort((a, b) => a.tick - b.tick);
  sigs.sort((a, b) => a.tick - b.tick);
  return { notes, ntr, firstTrack: used.length ? used[0] : 1, raw: raw.filter((n) => n.dur > 0), tempos, sigs, div };
}

// ---- de speler ------------------------------------------------------------------

export function createPlayer(opts) {
  const { engine, stage, bar } = opts;
  const hint = typeof opts.hint === 'function' ? opts.hint : () => {};
  const onState = typeof opts.onState === 'function' ? opts.onState : () => {};

  let open = false;
  let destroyed = false;
  let data = null;        // { notes, measures: [{ index, t (s) }], parts: [{ label, tracks:Set, decay, level }], end }
  let dataStale = true;
  let loading = null;
  let ctx = null;
  let master = null;
  let partGains = [];
  let trackPart = new Map(); // spoor → index in data.parts
  const live = new Set();    // klinkende oscillatoren
  let playing = false;
  let rate = 1;
  let pos = 0;            // plek in het stuk (s, in partituurtijd)
  let anchorCtx = 0;      // ctx.currentTime waarop `anchorPos` klonk
  let anchorPos = 0;
  let nextNote = 0;
  let timer = null;
  let raf = 0;
  let curMeasure = -1;    // maatindex onder de cursor
  let cursorEl = null;
  let turning = false;
  let prevAnchor = null;  // { ctx, pos }: het anker van vóór een sprong terug (herhalen), tot die sprong klinkt
  let loop = null;        // herhalen: { a, b, an, bn } (maatindex en -naam; b == null: einde nog niet gezet)
  let useSamples = false;
  const PITCHES = [440, 415];
  let pitch = 440;        // stemming: a' in Hz (per stuk onthouden door score-view)
  const readPitch = () => { const v = typeof opts.pitch === 'function' ? Number(opts.pitch()) : 440; pitch = PITCHES.includes(v) ? v : 440; };
  readPitch();
  const gainOf = (level) => (level === 1 && typeof opts.softLevel === 'function' ? opts.softLevel() : LEVELS[level]);
  const levels = new Map(); // partij-sleutel → niveau-index (blijft bij opnieuw laden)

  // ---- balk ----
  const playBtn = h('button', { type: 'button', class: 'sv-btn sv-icon sv-play-main', onclick: () => toggle() });
  const restartBtn = h('button', {
    type: 'button', class: 'sv-btn sv-icon',
    onclick: () => restart(),
  });
  restartBtn.innerHTML = IC.restart;
  const loopText = h('span', { class: 'sv-play-looptext' });
  const loopBtn = h('button', { type: 'button', class: 'sv-btn sv-play-loop', onclick: () => stepLoop() });
  loopBtn.innerHTML = IC.loop;
  loopBtn.append(loopText);
  const rateLabel = h('span', { class: 'sv-play-rate', text: '100%' });
  const slower = h('button', { type: 'button', class: 'sv-btn', title: 'Langzamer', 'aria-label': 'Langzamer', onclick: () => stepRate(-1) }, '−');
  const faster = h('button', { type: 'button', class: 'sv-btn', title: 'Sneller', 'aria-label': 'Sneller', onclick: () => stepRate(1) }, '+');
  const partsEl = h('div', { class: 'sv-play-parts', role: 'group', 'aria-label': 'Partijen: tik voor voluit, zacht of uit' });
  const tempoBtn = h('button', { type: 'button', class: 'sv-btn sv-play-bpm', onclick: () => editTempo() }, '♩');
  const pitchBtn = h('button', { type: 'button', class: 'sv-btn sv-play-pitch', onclick: () => togglePitch() });
  const posEl = h('span', { class: 'sv-play-pos', text: '' });
  const mixerBtn = h('button', {
    type: 'button', class: 'sv-btn sv-icon sv-play-mixer', title: 'Partijen en klank instellen', 'aria-label': 'Partijen en klank instellen',
    onclick: () => { if (typeof opts.openMixer === 'function') opts.openMixer(mixerBtn); },
  });
  mixerBtn.innerHTML = IC.mixer;
  mixerBtn.hidden = typeof opts.openMixer !== 'function';
  const closeBtn = h('button', { type: 'button', class: 'sv-btn sv-primary sv-play-close', title: 'Afspelen sluiten', onclick: () => close() }, 'Klaar');
  bar.replaceChildren(
    playBtn, restartBtn, loopBtn,
    h('div', { class: 'sv-play-tempo' }, slower, rateLabel, faster),
    partsEl, tempoBtn, pitchBtn, posEl, mixerBtn, closeBtn);

  function drawButtons() {
    playBtn.innerHTML = playing ? IC.pause : IC.play;
    const t = playing ? 'Pauzeren' : 'Afspelen';
    playBtn.title = t;
    playBtn.setAttribute('aria-label', t);
    playBtn.classList.toggle('is-active', playing);
    rateLabel.textContent = Math.round(rate * 100) + '%';
    slower.disabled = rate <= RATES[0];
    faster.disabled = rate >= RATES[RATES.length - 1];
    pitchBtn.textContent = 'a=' + pitch;
    pitchBtn.classList.toggle('is-active', pitch !== 440);
    pitchBtn.title = 'Stemming van dit stuk: a = ' + pitch + ' Hz' + (pitch === 415 ? ' (barok, een halve toon lager)' : '') + '. Tik om te wisselen.';
    const on = !!(loop && loop.b != null);
    const rt = on ? 'Terug naar het begin van de herhaling' : 'Terug naar het begin van het stuk';
    restartBtn.title = rt;
    restartBtn.setAttribute('aria-label', rt);
    loopText.textContent = !loop ? '' : (on ? (loop.an === loop.bn ? loop.an : loop.an + '–' + loop.bn) : 'van ' + loop.an + ' …');
    loopBtn.classList.toggle('is-active', !!loop);
    const lt = !loop ? 'Een stuk herhalen: tik om het begin te zetten bij de aangewezen maat (anders de eerste maat in beeld)'
      : (on ? 'Herhaalt maat ' + loop.an + ' tot en met ' + loop.bn + '. Tik om het herhalen uit te zetten.'
        : 'Begin bij maat ' + loop.an + '. Wijs de laatste maat aan (lang drukken, bladeren mag) en tik nog eens.');
    loopBtn.title = lt;
    loopBtn.setAttribute('aria-label', lt);
  }

  function drawParts() {
    if (!data) { partsEl.replaceChildren(); return; }
    partsEl.replaceChildren(...data.parts.map((part, i) => {
      const b = h('button', {
        type: 'button', class: 'sv-btn sv-play-part', 'data-level': String(part.level),
        title: part.label + ': ' + LEVEL_NAMES[part.level] + ' (tik om te wisselen)',
        onclick: () => {
          part.level = (part.level + 1) % LEVELS.length;
          levels.set(part.key, part.level);
          if (typeof opts.onLevel === 'function') opts.onLevel(part.label, part.level);
          applyLevel(i);
          drawParts();
        },
      }, part.label);
      if (part.mine) b.classList.add('is-mine');
      if (part.hidden) { b.classList.add('is-hiddenpart'); b.title = part.label + ' (niet in beeld): ' + LEVEL_NAMES[part.level] + ' (tik om te wisselen)'; }
      return b;
    }));
  }

  function applyLevel(i) {
    const g = partGains[i];
    if (!g || !ctx) return;
    const v = gainOf(data.parts[i].level);
    try { g.gain.setTargetAtTime(v, ctx.currentTime, 0.02); } catch (e) { g.gain.value = v; }
  }

  // ---- gegevens ----
  async function load() {
    if (loading) return loading;
    loading = (async () => {
      let d = null;
      const all = typeof opts.playHidden === 'function' && !!opts.playHidden();
      try { d = await engine.getAudioData({ all }); } catch (e) { d = null; }
      if (destroyed) return false;
      if (!d) return false;
      const midi = parseMidi(b64Bytes(d.midi));
      const staves = d.staves || [];
      // partijen: balken met dezelfde partId horen bij elkaar (piano = twee balken, één knop)
      const parts = [];
      const tp = new Map();
      // Eén spoor per balk, na het tempospoor. Niet afgaan op het eerste spoor mét noten: een
      // balk die in dit deel zwijgt (solostem) heeft een leeg spoor, en dan schoof alles op.
      const lead = midi.ntr - staves.length;
      const firstTrack = lead === 0 || lead === 1 ? lead : midi.firstTrack;
      staves.forEach((s, k) => {
        const track = firstTrack + k;
        const key = s.partId != null ? 'p' + s.partId : 's' + s.staff;
        let i = parts.findIndex((x) => x.key === key);
        if (i < 0) {
          const label = String(s.label || ('Balk ' + s.staff)).replace(/\s+\d+$/, (m0) => (s.partId != null ? '' : m0)).trim();
          i = parts.length;
          parts.push({ key, label: label || 'Partij', autoInst: instOf(label), autoDecay: DECAY_RE.test(label), decay: false, staves: [], level: 0, mine: false, hidden: !!s.hidden });
        }
        if (!s.hidden) parts[i].hidden = false;
        parts[i].staves.push(s.staff);
        tp.set(track, i);
      });
      // stemsoort per zangpartij: eerst de naam, anders de gemiddelde toonhoogte
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const l = part.label.toLowerCase();
        if (/^(s|a|s\d|a\d)$|sop|alt|mez|cant|disc|vrouw|women|treble/.test(l)) part.autoVoice = 'vrouwen';
        else if (/^(t|b|t\d|b\d)$|ten|bas|bar|man|men/.test(l)) part.autoVoice = 'mannen';
        let sum = 0;
        let cnt = 0;
        for (const n of midi.notes) if (tp.get(n.tr) === i) { sum += n.p; cnt++; }
        part.avg = cnt ? sum / cnt : 60; // gemiddelde toonhoogte
        if (!part.autoVoice) part.autoVoice = part.avg < 61 ? 'mannen' : 'vrouwen';
      }
      // maten in tikken (via het tempo uit het bestand), zodat eigen tempo's alles kunnen omrekenen
      const ft = midi.tempos;
      const fileTick = (s) => {
        let k = 0;
        for (let i = 1; i < ft.length; i++) if (ft[i].at <= s + 1e-6) k = i; else break;
        return Math.round(ft[k].tick + ((s - ft[k].at) / (ft[k].us / 1e6)) * midi.div);
      };
      const measures = (d.measures || []).map((m) => ({ index: m.index, t: m.t / 1000, tick: fileTick(m.t / 1000) })).sort((a, b) => a.t - b.t);
      // tempo's uit het stuk die niet in de MIDI zitten (zie verovio-worker: relaxForCondense)
      let allTempos = ft;
      if (d.tempos && d.tempos.length) {
        allTempos = ft.map((x) => ({ tick: x.tick, us: x.us }));
        for (const t of d.tempos) {
          const mm = measures.find((x) => x.index === t.index);
          if (!mm || !(t.bpm > 0)) continue;
          let den = 4;
          for (const sg of midi.sigs) if (sg.tick <= mm.tick + 2) den = sg.den; else break;
          const tick = Math.round(mm.tick + Math.max(0, t.tstamp - 1) * (4 / den) * midi.div);
          allTempos = allTempos.filter((x) => Math.abs(x.tick - tick) > 2);
          allTempos.push({ tick, us: 60e6 / t.bpm });
        }
        allTempos.sort((a, b) => a.tick - b.tick);
      }
      const keepTick = data && data.tickOf ? data.tickOf(pos) : null;
      data = { raw: midi.raw, fileTempos: allTempos, sigs: midi.sigs, div: midi.div, notes: midi.notes, measures, parts, end: 0 };
      data.tp = tp;
      data.dyn = dynCurves(d.dynamics || [], measures, midi, firstTrack, tp, parts.length);
      // klinker per noot uit de liedtekst; een noot zonder lettergreep houdt de vorige aan
      {
        const per = new Map(); // spoor → [{ tick, vw }]
        for (const [k, ms, text] of d.lyrics || []) {
          const vw = vowelOf(text);
          if (!vw) continue;
          const tr = firstTrack + k;
          if (!per.has(tr)) per.set(tr, []);
          per.get(tr).push({ tick: fileTick(ms / 1000), vw });
        }
        for (const list of per.values()) list.sort((a, b) => a.tick - b.tick);
        const at = new Map();
        const tol = midi.div / 16;
        for (const n of midi.raw) { // midi.raw staat op tijd
          const list = per.get(n.tr);
          if (!list) { n.vw = null; continue; }
          let i = at.get(n.tr) || 0;
          while (i + 1 < list.length && list[i + 1].tick <= n.tick + tol) i++;
          at.set(n.tr, i);
          n.vw = list[i].tick <= n.tick + tol ? list[i].vw : null;
        }
        data.sung = per.size;
      }
      applyDyn();
      setupParts();
      retime();
      if (keepTick != null && !playing) pos = data.secOf(keepTick);
      trackPart = tp;
      dataStale = false;
      if (ctx) buildGains();
      drawParts();
      drawTempo();
      drawMarks();
      return true;
    })();
    try { return await loading; } finally { loading = null; }
  }

  // Klinker van een lettergreep → 'a' | 'o' | 'oe' | 'ie' | 'e' (de opgenomen klinkers), of null.
  // Vuistregels die voor Latijn kloppen en voor Nederlands, Duits en Italiaans redelijk; voor
  // Engels en Frans is het een benadering.
  function vowelOf(text) {
    const t = String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/qu/g, 'q').replace(/[^a-z]/g, '');
    const m = /[aeiouy]+/.exec(t);
    if (!m) return null;
    const g = m[0];
    if (/^(ae|ee|ei|ey|ij|eu|ui|uy|e)/.test(g)) return 'e';
    if (/^(oe|ou|u)/.test(g)) return 'oe';
    if (/^(ie|i|y)/.test(g)) return 'ie';
    if (/^o/.test(g)) return 'o';
    return 'a';
  }

  // ---- dynamiek: p, f, cresc., vorken → een volume per noot ----
  // Verovio zet alle noten even hard in het MIDI-bestand; de tekens komen apart mee (d.dynamics).
  // Per partij een lijn van sterkte (1 = ppp … 8 = fff, 5 = mf) tegen de tijd in tikken.
  // → { curves: [per partij: [{ tick, lv }] of null], accents: [per partij: [tick]] }
  function dynCurves(list, measures, midi, firstTrack, tp, nParts) {
    const LV = { pppp: 1, ppp: 1, pp: 2, p: 3, mp: 4, mf: 5, f: 6, ff: 7, fff: 8, ffff: 8 };
    const whole = midi.div * 4;
    // Een maat die door een herhalingsteken vaker klinkt, staat vaker in de lijst: elk teken
    // geldt bij elke keer. → de tikken van (maat, tel), oplopend.
    const ticksAt = (index, ts) => measures.filter((x) => x.index === index).map((mm) => {
      let den = 4;
      for (const sg of midi.sigs) if (sg.tick <= mm.tick + 2) den = sg.den; else break;
      return Math.round(mm.tick + Math.max(0, ts - 1) * (4 / den) * midi.div);
    }).sort((a, b) => a - b);
    const ev = Array.from({ length: nParts }, () => []);
    const accents = Array.from({ length: nParts }, () => []);
    for (const x of list) for (const tick of ticksAt(x.index, x.ts)) {
      const pi = tp.get(firstTrack + x.k);
      if (pi == null) continue;
      if (x.form) {
        const end = ticksAt(x.index2, x.ts2).find((t) => t > tick); // het einde in dezelfde doorgang
        if (end != null) ev[pi].push({ tick, end, dir: x.form === 'cres' ? 1 : -1 });
        continue;
      }
      const w = String(x.text).toLowerCase().replace(/[^a-z ]/g, '').trim();
      if (LV[w]) ev[pi].push({ tick, lv: LV[w] });
      else if (/^(sf|sfz|sffz|fz|rf|rfz|sfp|fp|sfpp)$/.test(w)) {
        accents[pi].push(tick);
        if (/p$/.test(w)) ev[pi].push({ tick: tick + Math.round(midi.div / 8), lv: /pp$/.test(w) ? 2 : 3 });
      } else if (/cresc/.test(w)) ev[pi].push({ tick, end: null, dir: 1 });
      else if (/dim|decresc|morendo|smorz/.test(w)) ev[pi].push({ tick, end: null, dir: -1 });
    }
    const curves = ev.map((list0) => {
      if (!list0.length) return null;
      const evs = list0.slice().sort((a, b) => a.tick - b.tick || (a.lv ? 0 : 1) - (b.lv ? 0 : 1));
      const pts = [{ tick: 0, lv: 5 }];
      let cur = 5;
      for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        if (e.lv) {
          pts.push({ tick: e.tick, lv: cur }, { tick: e.tick, lv: e.lv });
          cur = e.lv;
          continue;
        }
        // geleidelijk: tot het einde van de vork (een woord: tot het volgende teken, hooguit een
        // paar maten), en niet verder dan het volgende teken of de volgende vork
        const later = evs.slice(i + 1).filter((x) => x.tick > e.tick);
        const nextAny = later.length ? later[0].tick : Infinity;
        const reach = e.end != null ? e.end + whole : e.tick + 8 * whole;
        const mark = later.find((x) => x.lv && x.tick <= reach);
        const fits = !!mark && (mark.lv - cur) * e.dir > 0 && mark.tick <= nextAny + 2;
        let end = e.end != null ? e.end : (fits ? mark.tick : e.tick + 2 * whole);
        if (fits && mark.tick < end) end = mark.tick;
        end = Math.min(end, nextAny);
        if (!(end > e.tick)) continue;
        const target = fits ? mark.lv : Math.min(8, Math.max(1, cur + e.dir));
        pts.push({ tick: e.tick, lv: cur }, { tick: end, lv: target });
        cur = target;
      }
      return pts;
    });
    return { curves, accents };
  }
  const DYN_DB = [-12, -12, -9, -6, -3, 0, 2.5, 4.5, 6]; // per sterkte (index 1…8), in dB
  // Zet op elke noot (data.raw) de versterking `g` volgens de dynamiek, of 1 als die uit staat.
  function applyDyn() {
    if (!data) return;
    const on = !!data.dyn && !(typeof opts.dynamics === 'function' && opts.dynamics() === false);
    const curves = on ? data.dyn.curves : [];
    // verschil tussen zacht en hard: 1 = de tabel, 0 = alles even hard, 2 = twee keer zo groot
    let range = typeof opts.dynRange === 'function' ? Number(opts.dynRange()) : 1;
    range = isFinite(range) ? Math.min(2, Math.max(0, range)) : 1;
    // een partij zonder eigen tekens volgt de eerste partij die ze wel heeft
    const fallback = curves.find((c) => !!c) || null;
    const level = (pts, tick) => {
      let lo = 0;
      let hi = pts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (pts[mid].tick <= tick) lo = mid; else hi = mid - 1; }
      const a = pts[lo];
      const b = pts[lo + 1];
      if (!b || b.tick <= a.tick) return a.lv;
      return a.lv + (b.lv - a.lv) * ((tick - a.tick) / (b.tick - a.tick));
    };
    for (const n of data.raw) {
      const pi = data.tp.get(n.tr);
      const pts = on && pi != null ? (curves[pi] || fallback) : null;
      n.lv = null;
      if (!pts) { n.g = 1; continue; }
      const lv = Math.min(8, Math.max(1, level(pts, n.tick)));
      const i = Math.floor(lv);
      const db = DYN_DB[i] + (DYN_DB[Math.min(8, i + 1)] - DYN_DB[i]) * (lv - i);
      let g = Math.pow(10, Math.min(8, db * range) / 20); // boven +8 dB knijpt de begrenzer toch af
      const acc = data.dyn.accents[pi];
      if (acc && acc.some((t) => Math.abs(t - n.tick) <= data.div / 16)) g *= Math.pow(1.45, Math.min(1.5, range));
      n.g = g;
      n.lv = 5 + (lv - 5) * Math.min(1, range); // voor de keuze van de opname (zacht, midden, hard)
    }
  }

  // Eigen partij, klank per partij (eigen keuze gaat voor de herkenning) en beginvolume.
  function setupParts() {
    if (!data) return;
    const mine = typeof opts.myStaff === 'function' ? opts.myStaff() : null;
    const over = (typeof opts.partSounds === 'function' ? opts.partSounds() : null) || {};
    // instellingen die voor de hele bundel gelden, op naam van de partij (gaan voor die van het stuk)
    const sh = (typeof opts.shared === 'function' ? opts.shared() : null) || {};
    const shSounds = sh.sounds || {};
    const shLevels = sh.levels || {};
    const shLevel = (part) => { const v = shLevels[part.label]; return v === 0 || v === 1 || v === 2 ? v : null; };
    for (const part of data.parts) {
      part.mine = mine != null && part.staves.includes(mine);
      const k = shSounds[part.label] !== undefined ? shSounds[part.label] : over[part.key];
      part.kind = k === 'piano' || k === 'vrouwen' || k === 'mannen' || INSTRUMENTS.includes(k) ? k : '';
      // instrument met een eigen klank: de eigen keuze, anders wat de naam zegt
      part.inst = part.kind ? (INSTRUMENTS.includes(part.kind) ? part.kind : '') : part.autoInst;
      part.auto = part.autoInst || (part.autoDecay ? 'piano' : part.autoVoice);
      part.decay = part.inst ? !!SOUNDS[part.inst].decay : (part.kind ? part.kind === 'piano' : part.autoDecay);
      part.voice = part.kind && part.kind !== 'piano' ? part.kind : part.autoVoice;
      // voor de klank "vier stemmen": eerst de naam, anders (of als die niet bij de gekozen
      // stemsoort past) de gemiddelde toonhoogte
      const l = part.label.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      let v4 = /sop|cant|disc|treble|^s\d?$/.test(l) ? 'sopraan' : (/alt|mez|^a\d?$/.test(l) ? 'alt' : (/ten|^t\d?$/.test(l) ? 'tenor' : (/bas|bar|^b\d?$/.test(l) ? 'bas' : '')));
      const female = part.voice === 'vrouwen';
      if (!v4 || female !== (v4 === 'sopraan' || v4 === 'alt')) v4 = female ? (part.avg >= 67 ? 'sopraan' : 'alt') : (part.avg >= 55 ? 'tenor' : 'bas');
      part.voice4 = v4;
    }
    const soft = typeof opts.othersSoft === 'function' && !!opts.othersSoft() && data.parts.some((p) => p.mine);
    for (const part of data.parts) part.level = shLevel(part) != null ? shLevel(part) : (levels.has(part.key) ? levels.get(part.key) : (soft && !part.mine ? 1 : 0));
  }
  // Na een wijziging in het instelvenster: klank, eigen partij en volumes opnieuw toepassen.
  async function update(resetLevels) {
    if (resetLevels) levels.clear();
    soundMode = typeof opts.sound === 'function' ? opts.sound() : 'echt';
    useSamples = soundMode !== 'toon';
    readVowel();
    if (!data) return;
    setupParts();
    applyDyn();
    retime();
    if (ctx) buildGains();
    drawParts();
    if (ctx && useSamples) {
      await loadSamples();
      if (data && neededFiles().length) await loadSamples();
    }
  }

  // ---- tempo: het bestand is de basis; een eigen tempo geldt vanaf zijn maat tot de volgende wisseling ----
  function beatQ(tick) { // lengte van een tel in kwartnoten (6/8 e.d.: gepunteerde kwart)
    let s = null;
    for (const x of data.sigs) if (x.tick <= tick + 2) s = x; else break;
    if (s && s.den >= 8 && s.num >= 6 && s.num % 3 === 0) return 3 * (4 / s.den);
    return 1;
  }
  function ownTempos() {
    const o = typeof opts.tempos === 'function' ? opts.tempos() : null;
    return o && typeof o === 'object' ? o : {};
  }
  function retime() {
    const own = ownTempos();
    let list = data.fileTempos.map((x) => ({ tick: x.tick, us: x.us }));
    for (const m of data.measures) {
      const bpm = Number(own[m.index]);
      if (!(bpm >= 10 && bpm <= 400)) continue;
      list = list.filter((x) => Math.abs(x.tick - m.tick) > 2);
      list.push({ tick: m.tick, us: 60e6 / (bpm * beatQ(m.tick)), own: true, bpm });
    }
    list.sort((a, b) => a.tick - b.tick);
    if (!list.length || list[0].tick > 0) list.unshift({ tick: 0, us: 500000 });
    let acc = 0;
    for (let i = 0; i < list.length; i++) {
      list[i].at = acc;
      if (i + 1 < list.length) acc += ((list[i + 1].tick - list[i].tick) / data.div) * (list[i].us / 1e6);
    }
    const entry = (tick) => {
      let lo = 0;
      let hi = list.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (list[mid].tick <= tick) lo = mid; else hi = mid - 1; }
      return list[lo];
    };
    const secOf = (tick) => { const tp = entry(tick); return tp.at + ((tick - tp.tick) / data.div) * (tp.us / 1e6); };
    data.secOf = secOf;
    data.tickOf = (s) => {
      let k = 0;
      for (let i = 1; i < list.length; i++) if (list[i].at <= s + 1e-6) k = i; else break;
      return list[k].tick + ((s - list[k].at) / (list[k].us / 1e6)) * data.div;
    };
    // één tempo van 120 aan het begin = het bestand geeft zelf geen tempo (standaardwaarde)
    data.noFileTempo = data.fileTempos.length === 1 && data.fileTempos[0].us === 500000;
    data.tempoAt = (tick) => { const tp = entry(tick + 2); const q = beatQ(tick); return { bpm: tp.own ? tp.bpm : 60e6 / tp.us / q, own: !!tp.own, dotted: q !== 1 }; };
    data.notes = data.raw.map((n) => { const t = secOf(n.tick); return { t, d: Math.max(0.03, secOf(n.tick + n.dur) - t), p: n.p, v: n.v, tr: n.tr, g: n.g == null ? 1 : n.g, lv: n.lv == null ? null : n.lv, vw: n.vw || null }; });
    data.notes.sort((a, b) => a.t - b.t);
    let end = 0;
    for (const n of data.notes) if (n.t + n.d > end) end = n.t + n.d;
    data.end = end;
    for (const m of data.measures) m.t = secOf(m.tick);
    data.measures.sort((a, b) => a.t - b.t);
  }
  const tempoText = (x) => (x.dotted ? '♩.' : '♩') + '=' + Math.round(x.bpm);
  function targetMeasure() {
    if (!data) return null;
    const idx = curMeasure >= 0 ? curMeasure : pageFirstMeasure();
    return data.measures.find((m) => m.index === idx) || null;
  }
  function measureName(index) {
    let g = null;
    try { g = engine.getGeometry(); } catch (e) { g = null; }
    const m = g && g.measures ? g.measures.find((x) => x.index === index) : null;
    return m && m.n != null && String(m.n).trim() ? String(m.n) : String(index + 1);
  }
  function drawTempo() {
    const m = targetMeasure();
    if (!m || !data.tempoAt) { tempoBtn.textContent = '♩'; tempoBtn.disabled = true; return; }
    const x = data.tempoAt(m.tick);
    tempoBtn.disabled = false;
    tempoBtn.textContent = tempoText(x);
    tempoBtn.classList.toggle('is-active', x.own);
    tempoBtn.title = 'Tempo vanaf maat ' + measureName(m.index) + (x.own ? ' (eigen tempo)' : (data.noFileTempo ? ' (het bestand geeft geen tempo: standaard 120)' : ' (uit het bestand)')) + '. Tik om aan te passen.';
  }
  let markEls = [];
  function clearMarks() { for (const e of markEls) if (e.parentNode) e.parentNode.removeChild(e); markEls = []; }
  function drawMarks() { // eigen tempo's boven hun maat tonen
    clearMarks();
    if (!open || !data) return;
    const own = ownTempos();
    let g = null;
    try { g = engine.getGeometry(); } catch (e) { g = null; }
    if (!g || !g.measures) return;
    for (const m of g.measures) {
      const dm = data.measures.find((x) => x.index === m.index);
      if (!dm || !(Number(own[m.index]) > 0)) continue;
      const e = h('div', { class: 'sv-playtempo', text: tempoText(data.tempoAt(dm.tick)) });
      e.style.left = m.x + 'px';
      e.style.top = (m.y - (g.staffHeight || 20) * 0.5 - 20) + 'px';
      stage.appendChild(e);
      markEls.push(e);
    }
    if (loop) { // begin en einde van de herhaling: een vlag links van de eerste en rechts van de laatste maat
      const pad = (g.staffHeight || 20) * 0.5;
      const flag = (index, end) => {
        const m = g.measures.find((x) => x.index === index);
        if (!m) return;
        const e = h('div', { class: 'sv-playloop ' + (end ? 'is-end' : 'is-begin') });
        e.style.left = ((end ? m.x + m.w : m.x) - 1.5) + 'px';
        e.style.top = (m.y - pad - 14) + 'px';
        e.style.height = (m.h + 2 * pad + 14) + 'px';
        stage.appendChild(e);
        markEls.push(e);
      };
      flag(loop.a, false);
      if (loop.b != null) flag(loop.b, true);
    }
  }

  // ---- herhalen tussen twee maten ----
  // → { A, B (s), first (maatindex) } of null als er geen (bruikbare) herhaling is
  function loopSpan() {
    if (!data || !loop || loop.b == null) return null;
    const ms = data.measures;
    const ia = ms.findIndex((m) => m.index === loop.a);
    const ib = ms.findIndex((m) => m.index === loop.b);
    if (ia < 0 || ib < 0 || ib < ia) return null;
    const A = ms[ia].t;
    const B = ib + 1 < ms.length ? ms[ib + 1].t : data.end;
    return B - A > 0.15 ? { A, B, first: ms[ia].index } : null;
  }
  // De knop: eerste tik = begin, tweede tik = einde (en herhalen aan), derde tik = uit. De maat
  // is de aangewezen maat (cursor in beeld), anders de eerste (begin) of laatste (einde) in beeld.
  function stepLoop() {
    if (!data || dataStale) { hint('Afspelen wordt nog voorbereid'); return; }
    if (loop && loop.b != null) {
      loop = null;
      hint('Herhalen uit');
    } else {
      let g = null;
      try { g = engine.getGeometry(); } catch (e) { g = null; }
      const list = g && g.measures ? g.measures : [];
      let idx = curMeasure >= 0 && list.some((m) => m.index === curMeasure) ? curMeasure : -1;
      if (idx < 0 && list.length) {
        idx = list[0].index;
        if (loop) {
          // de laatste maat van deze bladzijde; niet de maat die lichter onderaan staat en
          // eigenlijk bij de volgende bladzijde hoort (overlappende bladzijden)
          let k = list.length - 1;
          try { while (k > 0 && engine.complete && engine.pageOfMeasure(list[k].index) > engine.page) k--; } catch (e) { /* negeren */ }
          idx = list[k].index;
        }
      }
      const at = data.measures.findIndex((m) => m.index === idx);
      if (at < 0) { hint('Hier is geen maat om te herhalen'); return; }
      const name = measureName(idx);
      if (!loop) {
        loop = { a: idx, b: null, an: name, bn: '' };
        hint('Herhalen begint bij maat ' + name + '. Wijs de laatste maat aan en tik nog eens.');
      } else {
        if (at < data.measures.findIndex((m) => m.index === loop.a)) loop = { a: idx, b: loop.a, an: name, bn: loop.an };
        else { loop.b = idx; loop.bn = name; }
        hint(loop.an === loop.bn ? 'Herhaalt maat ' + loop.an : 'Herhaalt maat ' + loop.an + ' tot en met ' + loop.bn);
      }
    }
    drawButtons();
    drawMarks();
  }
  function editTempo() {
    const m = targetMeasure();
    if (!m || typeof opts.askTempo !== 'function') return;
    const x = data.tempoAt(m.tick);
    opts.askTempo({
      anchor: tempoBtn, measure: measureName(m.index), current: Math.round(x.bpm), own: Number(ownTempos()[m.index]) > 0,
      unit: x.dotted ? '♩.' : '♩', governed: x.own, noFileTempo: data.noFileTempo,
      set: (bpm) => { // bpm 0 = eigen tempo weghalen
        const was = playing;
        if (was) pause();
        const tick = data.tickOf(pos);
        if (typeof opts.setTempo === 'function') opts.setTempo(m.index, bpm);
        retime();
        pos = data.secOf(tick);
        drawTempo();
        drawMarks();
        if (was) start();
      },
    });
  }

  function buildGains() {

    for (const g of partGains) { try { g.disconnect(); } catch (e) { /* negeren */ } }
    // stemmen van links (hoogste) naar rechts (laagste), toetsinstrument in het midden
    const sung = (p) => !p.decay && !p.inst; // alleen zangstemmen over links en rechts verdelen
    const nv = data.parts.filter(sung).length;
    let j = 0;
    partGains = data.parts.map((part) => {
      const g = ctx.createGain();
      g.gain.value = gainOf(part.level);
      let out = master;
      if (sung(part) && nv > 1 && ctx.createStereoPanner) {
        const pan = ctx.createStereoPanner();
        pan.pan.value = -0.6 + 1.2 * (j / (nv - 1));
        pan.connect(master);
        out = pan;
      }
      if (sung(part)) j++;
      g.connect(out);
      return g;
    });
  }

  function ensureCtx() {
    if (ctx) return true;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    ctx = new AC({ latencyHint: 'interactive' });
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18;
    comp.ratio.value = 6;
    master = ctx.createGain();
    master.gain.value = 0.9;
    master.connect(comp);
    comp.connect(ctx.destination);
    if (data) buildGains();
    return true;
  }

  // ---- opgenomen klanken (sounds/piano, sounds/koor: elke derde toon, de rest wordt bijgestemd) ----
  const range = (lo, hi) => { const a = []; for (let m = lo; m <= hi; m += 3) a.push(m); return a; };
  // notes: opgenomen tonen (MIDI); tune: afwijking van de opname in cent; len: lengte in s
  const range2 = (lo, hi) => { const a = []; for (let m = lo; m <= hi; m += 2) a.push(m); return a; };
  const SOUNDS = {
    piano: { notes: range(21, 108), ext: 'mp3', vol: 1.7, len: 3.1 },
    koor: { notes: range(36, 84), ext: 'mp3', vol: 2.4, len: 3.1 },
    vrouwen: { notes: range(67, 82), ext: 'wav', vol: 0.5, len: 3.25, attack: 0.07, tune: { 67: 16, 70: 1, 73: -7, 76: 7, 79: 11, 82: 11 } },
    mannen: { notes: range(43, 64), ext: 'wav', vol: 0.5, len: 3.25, attack: 0.07, tune: { 43: 1, 46: 15, 49: -15, 52: 2, 55: 11, 58: 6, 61: -3, 64: 8 } },
    // vier stemmen (epic-choir): elke tweede toon, per toon drie opnames: zacht (p), midden (m), hard (f)
    // en dat voor vijf klinkers (mappen a, o, oe, ie, e)
    sopraan: { notes: range2(60, 78), ext: 'mp3', vol: 0.6, len: 5.45, attack: 0.015, layers: true },
    alt: { notes: range2(58, 76), ext: 'mp3', vol: 0.6, len: 5.45, attack: 0.015, layers: true },
    tenor: { notes: range2(48, 66), ext: 'mp3', vol: 0.6, len: 5.45, attack: 0.015, layers: true },
    bas: { notes: range2(46, 64), ext: 'mp3', vol: 0.6, len: 5.45, attack: 0.015, layers: true },
    // orkestinstrumenten (VSCO 2 Community Edition): per opgenomen toon één opname; tabel uit tools/vsco2.pl
    viool: { notes: [55, 57, 59, 62, 66, 69, 72, 76, 79, 83, 86], ext: 'mp3', vol: 0.6, len: 4.95, attack: 0.015 },
    altviool: { notes: [48, 50, 52, 55, 59, 62, 65, 69, 72, 76, 79, 83, 86], ext: 'mp3', vol: 0.6, len: 4.95, attack: 0.015 },
    cello: { notes: [36, 40, 43, 47, 50, 53, 57, 60, 64, 67, 71, 74, 77], ext: 'mp3', vol: 0.6, len: 4.95, attack: 0.015 },
    contrabas: { notes: [30, 31, 34, 36, 38, 40, 42, 44, 45, 49, 52, 56, 59], ext: 'mp3', vol: 0.6, len: 4.95, attack: 0.015 },
    fluit: { notes: [60, 64, 69, 72, 76, 81, 84, 88, 93, 96], ext: 'mp3', vol: 0.6, len: 3.73, attack: 0.015 },
    hobo: { notes: [58, 62, 65, 70, 74, 77, 82, 86, 89], ext: 'mp3', vol: 0.6, len: 4.95, attack: 0.015 },
    klarinet: { notes: [50, 53, 58, 62, 65, 70, 74, 77, 82, 86, 89], ext: 'mp3', vol: 0.6, len: 4.95, attack: 0.015 },
    fagot: { notes: [34, 37, 41, 45, 46, 48, 55, 60, 63, 68, 69, 72, 75], ext: 'mp3', vol: 0.6, len: 4.95, attack: 0.015 },
    hoorn: { notes: [33, 36, 39, 43, 46, 50, 53, 57, 60, 74, 77], ext: 'mp3', vol: 0.6, len: 3.00, attack: 0.015 },
    trompet: { notes: [53, 57, 60, 63, 67, 70, 74, 77, 81, 84], ext: 'mp3', vol: 0.6, len: 4.59, attack: 0.015 },
    trombone: { notes: [34, 37, 39, 41, 46, 50, 53, 60, 61, 63, 65], ext: 'mp3', vol: 0.6, len: 3.20, attack: 0.015 },
    tuba: { notes: [29, 34, 39, 41, 46, 50, 53, 58, 62], ext: 'mp3', vol: 0.6, len: 2.28, attack: 0.015 },
    pauken: { notes: [42, 46, 49, 52, 54], ext: 'mp3', vol: 1.2, len: 3.95, decay: true },
    harp: { notes: [28, 31, 35, 38, 41, 45, 48, 52, 55, 59, 62, 65, 69, 72, 76, 79, 83, 86, 89, 93, 95, 98, 101], ext: 'mp3', vol: 1.2, len: 1.83, decay: true },
    orgel: { notes: [36, 39, 42, 45, 48, 51, 54, 57, 60, 63, 66, 69, 72, 75, 78, 81, 84, 87, 90, 93, 96], ext: 'mp3', vol: 0.6, len: 4.95, attack: 0.015 },
  };
  let soundMode = 'echt'; // 'echt' (piano + koor), 'satb' (vrouwen- en mannenkoor), 'vier' (sopraan, alt, tenor, bas), 'toon'
  const samples = {};     // soort → Map(naam van de opname → AudioBuffer)
  const VOWELS = ['a', 'o', 'oe', 'ie', 'e'];
  let vowelMode = 'a';    // klinker van de vier stemmen: een vaste, of 'tekst' (uit de liedtekst)
  const readVowel = () => { const v = typeof opts.vowel === 'function' ? opts.vowel() : 'a'; vowelMode = v === 'tekst' || VOWELS.includes(v) ? v : 'a'; };
  let samplesLoading = null;
  const failed = new Set(); // opnames die niet te laden waren: niet steeds opnieuw proberen
  function kindOf(part) {
    if (part.inst) return part.inst;
    if (part.decay) return 'piano';
    if (soundMode === 'satb' && part.voice) return part.voice;
    if (soundMode === 'vier' && part.voice4) return part.voice4;
    return 'koor';
  }
  // Naam van de opname voor een noot: de dichtstbijzijnde opgenomen toon, en bij klanken met
  // drie sterktes ook welke daarvan (volgt de dynamiek; zonder dynamiek de middelste).
  function baseOf(def, p) {
    let base = def.notes[0];
    for (const m of def.notes) if (Math.abs(m - p) < Math.abs(base - p)) base = m;
    return base;
  }
  function sampleKey(def, n, base) {
    if (!def.layers) return String(base);
    const vw = vowelMode === 'tekst' ? (n.vw || 'a') : vowelMode;
    return vw + '/' + base + (n.lv == null ? 'm' : (n.lv < 3.75 ? 'p' : (n.lv > 5.5 ? 'f' : 'm')));
  }
  // Opnames die dit stuk nodig heeft en die nog niet geladen zijn → [{ kind, key }]. Van klanken
  // met drie sterktes alleen wat de noten echt gebruiken (elke opname kost geheugen).
  function neededFiles() {
    const out = new Map();
    const add = (kind, key) => { if (!(samples[kind] && samples[kind].has(key)) && !failed.has(kind + "/" + key)) out.set(kind + '/' + key, { kind, key }); };
    const layered = new Map();
    data.parts.forEach((part, i) => {
      const kind = kindOf(part);
      if (SOUNDS[kind].layers) layered.set(i, kind);
      else for (const m of SOUNDS[kind].notes) add(kind, String(m));
    });
    if (layered.size) {
      for (const n of data.notes) {
        const kind = layered.get(data.tp.get(n.tr));
        if (kind) add(kind, sampleKey(SOUNDS[kind], n, baseOf(SOUNDS[kind], n.p)));
      }
    }
    return Array.from(out.values());
  }
  // De koorstemmen zijn op 32 kHz opgeslagen; zo uitpakken (niet op de 48 kHz van het apparaat)
  // scheelt een derde geheugen. Afspelen rekent het vanzelf om.
  let lowCtx = null;
  function decodeFor(kind) {
    if (!SOUNDS[kind].layers) return ctx;
    try {
      if (!lowCtx) lowCtx = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 1, 32000);
      return lowCtx;
    } catch (e) { return ctx; }
  }
  async function loadSamples() {
    if (samplesLoading) return samplesLoading;
    const files = neededFiles();
    if (!files.length) return true;
    samplesLoading = (async () => {
      const t0 = performance.now();
      await Promise.all(files.map(({ kind, key }) => fetch(new URL('../sounds/' + kind + '/' + key + '.' + SOUNDS[kind].ext, import.meta.url))
        .then((r) => { if (!r.ok) throw new Error('klank ' + kind + ' ' + key + ': ' + r.status); return r.arrayBuffer(); })
        .then((ab) => decodeFor(kind).decodeAudioData(ab))
        .then((buf) => { (samples[kind] || (samples[kind] = new Map())).set(key, buf); })
        // één mislukte opname houdt de rest niet tegen (die noot klinkt dan als oefentoon)
        .catch((e) => { failed.add(kind + "/" + key); console.error("[player] klank " + kind + "/" + key + " niet geladen", e); })));
      const kinds = Array.from(new Set(files.map((x) => x.kind)));
      console.info('[player] klanken geladen (' + kinds.join(', ') + ': ' + files.length + ' opnames) na ' + Math.round(performance.now() - t0) + ' ms');
      return true;
    })().catch((e) => { console.error('[player] klanken laden mislukt; oefentoon gebruikt', e); return false; });
    try { return await samplesLoading; } finally { samplesLoading = null; }
  }

  function track(src, g) {
    live.add(src);
    src.onended = () => { live.delete(src); try { g.disconnect(); } catch (e) { /* negeren */ } };
  }

  function sampleVoice(n, when, part, pi, dur) {
    const kind = kindOf(part);
    const def = SOUNDS[kind];
    const map = samples[kind];
    const base = baseOf(def, n.p);
    const buf = map.get(sampleKey(def, n, base));
    if (!buf) return false;
    const pr = Math.pow(2, (n.p - base) / 12 - ((def.tune && def.tune[base]) || 0) / 1200) * (pitch / 440);
    const vol = (0.35 + 0.65 * (n.v / 127)) * def.vol * n.g;
    const end = when + dur;
    const mk = (at, offset) => {
      const src = ctx.createBufferSource();
      const g = ctx.createGain();
      src.buffer = buf;
      src.playbackRate.value = pr;
      src.connect(g);
      g.connect(partGains[pi]);
      src.start(at, offset);
      track(src, g);
      return { src, g };
    };
    if (def.decay) { // harp, pauken: de toon sterft vanzelf weg en klinkt door na het loslaten
      const v = mk(when, 0);
      v.g.gain.setValueAtTime(vol, when);
      return true;
    }
    if (kind === 'piano') {
      const v = mk(when, 0);
      v.g.gain.setValueAtTime(vol, when);
      v.g.gain.setValueAtTime(vol, end);
      v.g.gain.setTargetAtTime(0.0001, end, 0.07); // demper
      v.src.stop(end + 0.45);
      return true;
    }
    // koor: een lange noot is langer dan de opname → opnames overlappend aan elkaar zetten
    const X = 0.35;
    let t = when;
    let first = true;
    for (let guard = 0; guard < 40; guard++) {
      const offset = first ? 0 : 0.7;
      const avail = (def.len - offset) / pr - 0.05;
      const v = mk(t, offset);
      const fadeIn = first ? (def.attack || 0) : X;
      if (!fadeIn) v.g.gain.setValueAtTime(vol, t);
      else { v.g.gain.setValueAtTime(0.0001, t); v.g.gain.linearRampToValueAtTime(vol, t + fadeIn); }
      if (end - t <= avail) {
        const rel = Math.min(0.12, dur * 0.4);
        v.g.gain.setValueAtTime(vol, Math.max(t + fadeIn, end - rel));
        v.g.gain.linearRampToValueAtTime(0.0001, end + 0.03);
        v.src.stop(end + 0.06);
        break;
      }
      v.g.gain.setValueAtTime(vol, t + avail - X);
      v.g.gain.linearRampToValueAtTime(0.0001, t + avail);
      v.src.stop(t + avail + 0.02);
      t += avail - X;
      first = false;
    }
    return true;
  }

  // ---- klank ----
  function voice(n, when) {
    const pi = trackPart.get(n.tr);
    if (pi == null) return;
    const part = data.parts[pi];
    if (LEVELS[part.level] === 0) return; // uit: niets aanmaken
    const dur = n.d / rate;
    if (useSamples && samples[kindOf(part)] && sampleVoice(n, when, part, pi, dur)) return;
    const f = pitch * Math.pow(2, (n.p - 69) / 12);
    // hoge tonen zachter, lage iets luider: klinkt gelijkmatiger
    const amp = (n.v / 127) * 0.2 * Math.min(1.4, Math.max(0.45, Math.pow(261.6 / f, 0.35))) * n.g;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.frequency.value = f;
    let stopAt;
    if (part.decay) {
      osc.type = 'triangle';
      const tail = Math.min(2.2, Math.max(0.25, dur + 0.15));
      g.gain.setValueAtTime(0.0001, when);
      g.gain.exponentialRampToValueAtTime(amp * 1.3, when + 0.006);
      g.gain.exponentialRampToValueAtTime(amp * 0.35, when + Math.min(tail, 0.35));
      g.gain.exponentialRampToValueAtTime(0.0001, when + tail);
      stopAt = when + tail + 0.02;
    } else {
      osc.type = f < 180 ? 'triangle' : 'sine';
      const a = Math.min(0.04, dur * 0.3);
      const rel = Math.min(0.09, dur * 0.4);
      g.gain.setValueAtTime(0.0001, when);
      g.gain.linearRampToValueAtTime(amp, when + a);
      g.gain.setValueAtTime(amp, when + Math.max(a, dur - rel));
      g.gain.linearRampToValueAtTime(0.0001, when + dur);
      stopAt = when + dur + 0.02;
      if (osc.type === 'sine') {
        // een beetje boventoon, anders is een sinus op een tabletluidspreker te dun
        const o2 = ctx.createOscillator();
        const g2 = ctx.createGain();
        o2.type = 'sine';
        o2.frequency.value = f * 2;
        g2.gain.value = 0.22;
        o2.connect(g2);
        g2.connect(g);
        o2.start(when);
        o2.stop(stopAt);
      }
    }
    osc.connect(g);
    g.connect(partGains[pi]);
    osc.start(when);
    osc.stop(stopAt);
    live.add(osc);
    osc.onended = () => { live.delete(osc); try { g.disconnect(); } catch (e) { /* negeren */ } };
  }

  function nowPos() {
    if (!(playing && ctx)) return pos;
    const dt = ctx.currentTime - anchorCtx;
    if (dt >= 0) return anchorPos + dt * rate;
    // het nieuwe anker klinkt nog niet: vlak na de start, of vlak voor een sprong terug
    return prevAnchor ? prevAnchor.pos + (ctx.currentTime - prevAnchor.ctx) * rate : anchorPos;
  }
  function firstNoteFrom(t) {
    const notes = data.notes;
    let lo = 0;
    let hi = notes.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (notes[mid].t < t - 0.0005) lo = mid + 1; else hi = mid; }
    return lo;
  }

  function schedule() {
    if (!playing || !data) return;
    const notes = data.notes;
    const span = loopSpan();
    for (let guard = 0; guard < 6; guard++) {
      const until = anchorPos + (ctx.currentTime - anchorCtx) * rate + LOOKAHEAD * rate;
      // herhalen: alleen als we vóór het einde zitten (verder dan het einde begonnen = doorspelen)
      const wrap = !!span && anchorPos < span.B - 0.001;
      const lim = wrap ? Math.min(until, span.B) : until;
      while (nextNote < notes.length && notes[nextNote].t < lim) {
        let n = notes[nextNote++];
        const when = anchorCtx + (n.t - anchorPos) / rate;
        if (when > ctx.currentTime - 0.05) {
          // een noot die over het einde heen klinkt, stopt daar
          if (wrap && n.t + n.d > span.B) n = Object.assign({}, n, { d: Math.max(0.03, span.B - n.t) });
          voice(n, Math.max(when, ctx.currentTime));
        }
      }
      if (!wrap || until < span.B) break;
      // het einde komt binnen bereik: naadloos verder plannen vanaf het begin
      prevAnchor = { ctx: anchorCtx, pos: anchorPos };
      anchorCtx += (span.B - anchorPos) / rate;
      anchorPos = span.A;
      nextNote = firstNoteFrom(span.A);
    }
    if (nowPos() > data.end + 0.3) { pause(); pos = 0; curMeasure = -1; clearCursor(); hint('Einde van het stuk'); }
  }

  function silence() {
    for (const o of Array.from(live)) { try { o.onended = null; o.stop(); o.disconnect(); } catch (e) { /* negeren */ } }
    live.clear();
  }

  // ---- plek ----
  function measureAt(t) {
    const ms = data.measures;
    let lo = 0;
    let hi = ms.length - 1;
    if (hi < 0) return -1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ms[mid].t <= t + 0.001) lo = mid; else hi = mid - 1;
    }
    return ms[lo].index;
  }
  function timeOfMeasure(index) {
    const m = data.measures.find((x) => x.index === index);
    return m ? m.t : null;
  }
  function pageFirstMeasure() {
    try {
      const g = engine.getGeometry();
      return g && g.measures && g.measures.length ? g.measures[0].index : -1;
    } catch (e) { return -1; }
  }
  function onPage(index) {
    try {
      const g = engine.getGeometry();
      return !!(g && g.measures && g.measures.some((m) => m.index === index));
    } catch (e) { return false; }
  }

  // Maat `idx` in beeld brengen (zo nodig bladeren) en de cursor daar zetten.
  function showMeasure(idx) {
    if (idx < 0 || onPage(idx) || turning) { drawCursor(); return; }
    turning = true;
    clearCursor();
    let pr;
    try { pr = engine.showPage(engine.pageOfMeasure(idx)); } catch (e) { pr = null; }
    Promise.resolve(pr).catch(() => {}).then(() => { turning = false; drawCursor(); });
  }

  function clearCursor() {
    if (cursorEl && cursorEl.parentNode) cursorEl.parentNode.removeChild(cursorEl);
    cursorEl = null;
  }

  function drawCursor() {
    if (!open || curMeasure < 0) { clearCursor(); return; }
    let g = null;
    try { g = engine.getGeometry(); } catch (e) { g = null; }
    const m = g && g.measures ? g.measures.find((x) => x.index === curMeasure) : null;
    if (!m) { clearCursor(); return; }
    const pad = (g.staffHeight || 20) * 0.5;
    if (!cursorEl) cursorEl = h('div', { class: 'sv-playcursor' });
    cursorEl.style.left = (m.x - 3) + 'px';
    cursorEl.style.top = (m.y - pad) + 'px';
    cursorEl.style.width = (m.w + 6) + 'px';
    cursorEl.style.height = (m.h + 2 * pad) + 'px';
    if (cursorEl.parentNode !== stage) {
      const pe = engine.pageEl;
      if (pe && pe.parentNode === stage) stage.insertBefore(cursorEl, pe);
      else stage.appendChild(cursorEl);
    }
    const nr = m.n != null && String(m.n).trim() ? String(m.n) : String(m.index + 1);
    posEl.textContent = 'maat ' + nr;
    drawTempo();
  }

  function frame() {
    raf = 0;
    if (!playing || !data) return;
    const idx = measureAt(nowPos());
    if (idx !== curMeasure) {
      curMeasure = idx;
      // Ook omslaan bij een maat die lichter onderaan staat en bovenaan de volgende bladzijde
      // terugkomt (overlappende bladzijden): dan lees je hem al op de nieuwe bladzijde.
      let repeat = false;
      try { repeat = idx >= 0 && onPage(idx) && engine.complete && engine.pageOfMeasure(idx) === engine.page + 1; } catch (e) { repeat = false; }
      if (idx >= 0 && (!onPage(idx) || repeat) && !turning) {
        // de pagina meebladeren; de cursor komt bij 'pagerendered'
        turning = true;
        clearCursor();
        let pr;
        try { pr = engine.showPage(engine.pageOfMeasure(idx)); } catch (e) { pr = null; }
        Promise.resolve(pr).catch(() => {}).then(() => { turning = false; drawCursor(); });
      } else {
        drawCursor();
      }
    }
    raf = requestAnimationFrame(frame);
  }

  // ---- bediening ----
  async function play() {
    if (playing || destroyed) return;
    if (!ensureCtx()) { hint('Dit apparaat kan geen geluid maken in de app'); return; }
    try { if (ctx.state === 'suspended') await ctx.resume(); } catch (e) { /* negeren */ }
    if (!data || dataStale) {
      hint('Afspelen voorbereiden…');
      const ok = await load();
      if (!ok) { hint('Het stuk wordt nog geladen; probeer het zo nog eens'); return; }
    }
    soundMode = typeof opts.sound === 'function' ? opts.sound() : 'echt';
    useSamples = soundMode !== 'toon';
    readVowel();
    if (useSamples) {
      if (neededFiles().length) hint('Klanken laden…');
      await loadSamples();
    }
    if (destroyed || !open || playing) return;
    if (curMeasure >= 0 && !onPage(curMeasure)) curMeasure = -1;
    // verder waar de cursor staat als die maat in beeld is; anders vanaf het begin van de
    // herhaling, of zonder herhaling vanaf het begin van de pagina
    const span = loopSpan();
    if (span && (curMeasure < 0 || !onPage(curMeasure))) {
      pos = span.A;
      curMeasure = span.first;
      showMeasure(curMeasure);
    } else if (curMeasure < 0 || !onPage(curMeasure)) {
      const first = pageFirstMeasure();
      const t = first >= 0 ? timeOfMeasure(first) : null;
      pos = t != null ? t : 0;
      curMeasure = -1;
    }
    start();
  }

  function start() {
    silence();
    anchorCtx = ctx.currentTime + 0.06;
    anchorPos = pos;
    prevAnchor = null;
    nextNote = firstNoteFrom(pos);
    playing = true;
    clearInterval(timer);
    timer = setInterval(schedule, TICK_MS);
    schedule();
    if (!raf) raf = requestAnimationFrame(frame);
    drawButtons();
    onState();
  }

  function pause() {
    if (!playing) return;
    pos = nowPos();
    playing = false;
    clearInterval(timer);
    timer = null;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    silence();
    drawButtons();
    onState();
  }

  function toggle() { if (playing) pause(); else play(); }

  // Lang drukken op een maat (schermcoördinaten): daar beginnen, of er tijdens het spelen heen springen.
  function seekAt(clientX, clientY) {
    if (!open || destroyed) return false;
    if (!data || dataStale) { hint('Afspelen wordt nog voorbereid'); return false; }
    let g = null;
    try { g = engine.getGeometry(); } catch (e) { g = null; }
    if (!g || !g.measures || !g.measures.length) return false;
    const r = stage.getBoundingClientRect();
    const x = clientX - r.left;
    const y = clientY - r.top;
    // dichtstbijzijnde maat: eerst het systeem (hoogte), dan de maat daarin (breedte)
    let best = null;
    let bestD = Infinity;
    for (const m of g.measures) {
      const dy = y < m.y ? m.y - y : (y > m.y + m.h ? y - (m.y + m.h) : 0);
      const dx = x < m.x ? m.x - x : (x > m.x + m.w ? x - (m.x + m.w) : 0);
      const d = dy * 1000 + dx;
      if (d < bestD) { bestD = d; best = m; }
    }
    if (!best) return false;
    const t = timeOfMeasure(best.index);
    if (t == null) return false;
    const was = playing;
    if (was) pause();
    pos = t;
    curMeasure = best.index;
    drawCursor();
    try { if (navigator.vibrate) navigator.vibrate(12); } catch (e) { /* negeren */ }
    if (was) start();
    return true;
  }

  function restart() {
    const was = playing;
    if (was) pause();
    if (!data) return;
    // naar het begin van de herhaling, of zonder herhaling naar het begin van het stuk
    const span = loopSpan();
    pos = span ? span.A : 0;
    curMeasure = span ? span.first : (data.measures.length ? data.measures[0].index : -1);
    showMeasure(curMeasure);
    if (was) start();
  }

  function stepRate(dir) {
    let i = RATES.indexOf(rate);
    if (i < 0) i = RATES.indexOf(1);
    i = Math.min(RATES.length - 1, Math.max(0, i + dir));
    if (RATES[i] === rate) return;
    const was = playing;
    if (was) pause();
    rate = RATES[i];
    drawButtons();
    if (was) start();
  }

  function togglePitch() {
    const was = playing;
    if (was) pause();
    pitch = PITCHES[(PITCHES.indexOf(pitch) + 1) % PITCHES.length];
    if (typeof opts.onPitch === 'function') opts.onPitch(pitch);
    drawButtons();
    hint('Stemming van dit stuk: a = ' + pitch + ' Hz');
    if (was) start();
  }

  function close() {
    if (!open) return;
    pause();
    open = false;
    // geluidskanaal vrijgeven zolang de balk dicht is (accu)
    try { if (ctx && ctx.state === 'running') ctx.suspend(); } catch (e) { /* negeren */ }
    bar.hidden = true;
    clearCursor();
    clearMarks();
    curMeasure = -1;
    posEl.textContent = '';
    onState();
  }

  drawButtons();

  return {
    get isOpen() { return open; },
    get isPlaying() { return playing; },
    open() {
      if (destroyed || open) return;
      open = true;
      bar.hidden = false;
      drawButtons();
      drawTempo();
      drawMarks();
      onState();
      // gegevens alvast klaarzetten; het afspelen zelf wacht op de knop (geluid mag pas na een tik)
      if (!data || dataStale) load();
    },
    close,
    toggle,
    seekAt,
    /** Gegevens van het stuk klaar (partijen bekend)? → Promise<boolean> */
    ready() { return !data || dataStale ? load() : Promise.resolve(true); },
    /** Partijen voor het instelvenster: [{ key, label, auto, kind, level, mine }]. */
    get parts() { return data ? data.parts.map((p) => ({ key: p.key, label: p.label, auto: p.auto, kind: p.kind, level: p.level, mine: p.mine, hidden: !!p.hidden })) : []; },
    setLevel(key, level) {
      if (!data) return;
      const i = data.parts.findIndex((p) => p.key === key);
      if (i < 0 || !(level >= 0 && level < LEVELS.length)) return;
      data.parts[i].level = level;
      levels.set(key, level);
      if (typeof opts.onLevel === 'function') opts.onLevel(data.parts[i].label, level);
      applyLevel(i);
      drawParts();
    },
    update,
    /** Het geladen document is veranderd (indeling, partijen, noten): gegevens opnieuw ophalen. */
    stale() {
      dataStale = true;
      if (playing) pause();
      if (open) load();
    },
    onPageRendered() { if (open) { drawCursor(); drawTempo(); drawMarks(); } },
    destroy() {
      if (destroyed) return;
      close();
      destroyed = true;
      silence();
      try { if (ctx) ctx.close(); } catch (e) { /* negeren */ }
      ctx = null;
      data = null;
      bar.replaceChildren();
    },
  };
}
