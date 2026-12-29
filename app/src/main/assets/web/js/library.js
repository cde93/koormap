import { storage } from './storage.js';
import { MY_COLORS, myPartStyle } from './highlight.js';
import { driveSync } from './drive-sync.js';
import { workMap, programme, partName } from './works.js';

const VOICES = ['Sopraan', 'Alt', 'Tenor', 'Bas'];
const THEMES = [['licht', 'Licht'], ['donker', 'Donker'], ['sepia', 'Sepia']];
const SORTS = [['title', 'Titel'], ['composer', 'Componist'], ['recent', 'Laatst geopend']];
const collator = new Intl.Collator('nl', { sensitivity: 'base', numeric: true });

function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in e && k !== 'list') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return e;
}

const ICON = {
  logo: '<svg aria-hidden="true" width="40" height="32" viewBox="0 0 40 32" fill="none"><path class="lg-lines" d="M0 4h40M0 10h40M0 16h40M0 22h40M0 28h40" stroke-width="1.2"/><ellipse class="lg-note" cx="17" cy="22" rx="5.2" ry="3.8" transform="rotate(-20 17 22)"/><path class="lg-stem" d="M21.6 20.6V3" stroke-width="1.8"/></svg>',
  notes: '<svg aria-hidden="true" width="30" height="26" viewBox="0 0 30 26" fill="none"><path d="M0 3h30M0 8h30M0 13h30M0 18h30M0 23h30" stroke="currentColor" stroke-opacity="0.45" stroke-width="1"/><ellipse cx="12" cy="18" rx="4.4" ry="3.2" transform="rotate(-20 12 18)" fill="currentColor"/><path d="M15.9 16.8V2" stroke="currentColor" stroke-width="1.5"/></svg>',
  pdf: '<svg aria-hidden="true" width="24" height="28" viewBox="0 0 24 28" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 1.5h11l7 7V26.5H3z"/><path d="M14 1.5v7h7"/><path d="M7 15h10M7 19h10M7 23h6" stroke-width="1.2"/></svg>',
  more: '<svg aria-hidden="true" width="4" height="18" viewBox="0 0 4 18" fill="currentColor"><circle cx="2" cy="2" r="2"/><circle cx="2" cy="9" r="2"/><circle cx="2" cy="16" r="2"/></svg>',
  stack: '<svg aria-hidden="true" width="28" height="26" viewBox="0 0 28 26" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="7" y="7" width="18" height="17" rx="2" fill="var(--surface, #fff)"/><path d="M4 20V5.5a2 2 0 0 1 2-2H20" stroke-opacity="0.55"/><path d="M11 12h10M11 16h10M11 20h6" stroke-width="1.2"/></svg>',
  trash: '<svg aria-hidden="true" width="18" height="20" viewBox="0 0 18 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 4.5h15M6.5 4.5V2.5h5v2M3.5 4.5l1 13h9l1-13M7.2 8v6.5M10.8 8v6.5"/></svg>',
  grip: '<svg aria-hidden="true" width="16" height="18" viewBox="0 0 16 18" fill="currentColor"><circle cx="4" cy="3" r="2"/><circle cx="12" cy="3" r="2"/><circle cx="4" cy="9" r="2"/><circle cx="12" cy="9" r="2"/><circle cx="4" cy="15" r="2"/><circle cx="12" cy="15" r="2"/></svg>',
};
const KINDS = [['', 'Alles'], ['notes', 'Muzieknotatie'], ['pdf', 'PDF']];

// Het laatst gekozen overzicht blijft staan zolang de app open is (ook na een partituur).
let lastView = { type: 'all', id: '' };

function fmtConcertDate(d) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '')) return '';
  try {
    return new Date(d + 'T12:00:00').toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).replace(/\./g, '');
  } catch (e) { return d; }
}

export function mountLibrary(root, { onOpen }) {
  let scores = [];
  let concerts = [];
  let works = [];           // bundels: [{ id, name, items }]
  let wm = new Map();       // scoreId → werk
  const openWorks = new Set(); // opengeklapte werken
  let view = lastView;
  let query = '';
  let sortBy = 'title';
  let kindFilter = '';
  let settings = null;
  let destroyed = false;
  let toastTimer = null;
  let dragging = false;
  let loaded = false;
  let backupPanel = null; // { showReport(r) } zolang de instellingen open zijn
  const closers = new Set();

  // ----- skelet -----
  const search = h('input', { type: 'search', class: 'field lib-search', placeholder: 'Zoek titel of componist', 'aria-label': 'Zoeken' });
  const sortSel = h('select', { class: 'field lib-sort', 'aria-label': 'Sorteren' },
    SORTS.map(([v, t]) => h('option', { value: v }, 'Sorteren: ' + t.toLowerCase())));
  const kindBtns = KINDS.map(([v, t]) => h('button', {
    class: 'lib-seg-btn', 'aria-pressed': 'false',
    onClick: () => { kindFilter = v; render(); },
  }, t));
  const side = h('nav', { class: 'lib-side', 'aria-label': 'Bibliotheek en concerten' });
  const titleBox = h('div', { class: 'lib-titlebox' });
  const actions = h('div', { class: 'lib-actions' });
  const head = h('div', { class: 'lib-head' }, titleBox, search, actions);
  const tools = h('div', { class: 'lib-tools' },
    h('div', { class: 'lib-seg', role: 'group', 'aria-label': 'Soort' }, kindBtns), h('span', { class: 'lib-grow' }), sortSel);
  const resume = h('section', { class: 'lib-resume', 'aria-label': 'Verder waar je was', hidden: true });
  const list = h('ol', { class: 'lib-list' });
  const toastEl = h('div', { class: 'toast', role: 'status' });
  const wrap = h('div', { class: 'lib' }, side, h('main', { class: 'lib-main' }, head, tools, resume, list), toastEl);
  root.replaceChildren(wrap);

  search.addEventListener('input', () => { query = search.value; renderList(); });
  sortSel.addEventListener('change', () => {
    sortBy = sortSel.value;
    render();
    storage.saveSettings({ sortBy }).catch(() => {});
  });

  // ----- hulpjes -----
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 5000);
  }

  function openModal(build) {
    return new Promise((resolve) => {
      const overlay = h('div', { class: 'modal-overlay' });
      const box = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' });
      overlay.append(box);
      let done = false;
      const close = (v) => {
        if (done) return;
        done = true;
        closers.delete(cancel);
        document.removeEventListener('keydown', onKey);
        overlay.remove();
        resolve(v);
      };
      const cancel = () => close(null);
      const onKey = (e) => { if (e.key === 'Escape') cancel(); };
      overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay) cancel(); });
      document.addEventListener('keydown', onKey);
      closers.add(cancel);
      build(box, close);
      wrap.append(overlay);
    });
  }

  function confirmDialog({ title, text, confirm, danger }) {
    return openModal((box, close) => {
      box.append(h('h2', {}, title), h('p', {}, text),
        h('div', { class: 'modal-actions' },
          h('button', { class: 'btn', onClick: () => close(false) }, 'Annuleren'),
          h('button', { class: 'btn ' + (danger ? 'btn-danger' : 'btn-primary'), onClick: () => close(true) }, confirm)));
    }).then((v) => v === true);
  }

  const setView = (v) => { view = lastView = v; query = ''; search.value = ''; render(); };
  const curConcert = () => (view.type === 'concert' ? concerts.find((c) => c.id === view.id) || null : null);
  const byId = (id) => scores.find((m) => m.id === id) || null;
  // Concerten waar een stuk in staat: [{ c, nr }]
  // Programma van een concert: delen van één werk achter elkaar tellen als één nummer.
  const progOf = (c) => programme(c.items, wm);
  const nrIn = (c, id) => (progOf(c).find((g) => g.ids.includes(id)) || { nr: 0 }).nr;
  const placesOf = (m) => concerts.filter((c) => c.items.includes(m.id)).map((c) => ({ c, nr: nrIn(c, m.id) }));
  const kindWord = (m) => (m.kind === 'pdf' ? 'PDF' : 'Muzieknotatie');

  // Waar je de vorige keer was.
  // Waar je was in een werk: de deelnaam mag inkorten, de maat blijft altijd leesbaar.
  function workWhere(part) {
    if (!part) return h('span', { class: 'lib-where' }, h('span', {}, 'nog niet geopend'));
    const name = partName(part);
    return h('span', { class: 'lib-where is-work', title: name },
      h('span', { class: 'lib-where-line' },
        h('span', { class: 'lib-where-part' }, name),
        h('span', { class: 'lib-where-pos' }, ' · ' + whereText(part))));
  }

  function whereText(m) {
    if (!(m.lastMeasure > 0)) return m.lastOpenedAt ? 'aan het begin' : 'nog niet geopend';
    const n = m.lastN != null && String(m.lastN) ? String(m.lastN) : String(m.lastMeasure + 1);
    if (m.kind === 'pdf') return 'pagina ' + n + (m.lastTotal ? ' van ' + m.lastTotal : '');
    return 'maat ' + n;
  }
  function percent(m) {
    if (!(m.lastMeasure > 0) || !(m.lastTotal > 1)) return 0;
    return Math.max(1, Math.min(100, Math.round((m.lastMeasure / (m.lastTotal - 1)) * 100)));
  }
  const kindIcon = (m) => h('span', {
    class: 'lib-kind ' + (m.kind === 'pdf' ? 'is-pdf' : 'is-notes'), title: kindWord(m), innerHTML: m.kind === 'pdf' ? ICON.pdf : ICON.notes,
  });
  const bar = (pct) => h('span', { class: 'lib-bar', 'aria-hidden': 'true' }, h('span', { style: 'width:' + pct + '%' }));

  // ----- zijkolom -----
  function navBtn({ label, sub, count, active, onClick }) {
    return h('button', { class: 'lib-nav' + (sub ? ' has-sub' : ''), 'aria-current': active ? 'page' : null, onClick },
      h('span', { class: 'lib-nav-text' }, h('span', { class: 'lib-nav-label' }, label), sub ? h('span', { class: 'lib-nav-sub' }, sub) : null),
      h('span', { class: 'lib-nav-count' }, String(count)));
  }

  function renderSide() {
    const inAny = new Set(concerts.flatMap((c) => c.items));
    const sorted = concerts.slice().sort((a, b) =>
      (a.date ? 0 : 1) - (b.date ? 0 : 1) || a.date.localeCompare(b.date) || collator.compare(a.name, b.name));
    side.replaceChildren(
      h('div', { class: 'lib-brand' }, h('span', { innerHTML: ICON.logo }), h('span', { class: 'lib-brand-name' }, 'Koormap')),
      h('div', { class: 'lib-nav-group' },
        h('div', { class: 'lib-nav-title' }, 'Bibliotheek'),
        navBtn({ label: 'Alle stukken', count: scores.length, active: view.type === 'all', onClick: () => setView({ type: 'all', id: '' }) }),
        navBtn({ label: 'Zonder concert', count: scores.filter((m) => !inAny.has(m.id)).length, active: view.type === 'none', onClick: () => setView({ type: 'none', id: '' }) })),
      h('div', { class: 'lib-nav-group lib-nav-concerts' },
        h('div', { class: 'lib-nav-title' }, 'Concerten'),
        sorted.map((c) => navBtn({
          label: c.name, sub: fmtConcertDate(c.date), count: progOf(c).length,
          active: view.type === 'concert' && view.id === c.id, onClick: () => setView({ type: 'concert', id: c.id }),
        })),
        h('button', { class: 'lib-nav lib-nav-new', onClick: newConcert }, '+ Nieuw concert')),
      h('div', { class: 'lib-nav-group lib-nav-foot' },
        h('button', { class: 'lib-nav', onClick: openSettings }, 'Instellingen en backup')));
  }

  // ----- kop -----
  function renderHead() {
    const c = curConcert();
    kindBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(KINDS[i][0] === kindFilter)));
    tools.hidden = !!c || !scores.length;
    search.hidden = !!c || !scores.length;
    if (!c) {
      titleBox.replaceChildren(h('h1', {}, view.type === 'none' ? 'Zonder concert' : 'Alle stukken'));
      actions.replaceChildren(h('button', { class: 'btn btn-primary', onClick: doImport }, 'Importeren'));
      return;
    }
    const items = c.items.map(byId).filter(Boolean);
    const pdfs = items.filter((m) => m.kind === 'pdf').length;
    const count = progOf(c).length;
    const bits = [fmtConcertDate(c.date), count + (count === 1 ? ' stuk' : ' stukken')];
    if (items.length && pdfs) bits.push(pdfs + ' PDF');
    titleBox.replaceChildren(
      h('div', { class: 'lib-kicker' }, 'Concert'),
      h('h1', {}, c.name),
      h('div', { class: 'lib-sub' }, bits.filter(Boolean).join(' · ')));
    // Verder bij het stuk dat je in dit concert het laatst open had; anders bij het begin.
    let last = null;
    for (const m of items) if (m.lastOpenedAt && (!last || m.lastOpenedAt > last.lastOpenedAt)) last = m;
    const go = last || items[0];
    actions.replaceChildren(...[
      h('button', { class: 'btn', onClick: () => addPieces(c) }, 'Stuk toevoegen'),
      go ? h('button', { class: 'btn btn-ink', onClick: () => open(go, c.id) },
        (last ? 'Verder bij nr. ' : 'Begin bij nr. ') + nrIn(c, go.id)) : null,
      h('button', { class: 'btn btn-icon', 'aria-label': 'Meer voor dit concert', innerHTML: ICON.more, onClick: () => concertMenu(c) })].filter(Boolean));
  }

  // ----- lijst -----
  function visible() {
    const q = query.trim().toLowerCase();
    let items = scores;
    if (view.type === 'none') {
      const inAny = new Set(concerts.flatMap((c) => c.items));
      items = items.filter((m) => !inAny.has(m.id));
    }
    if (kindFilter) items = items.filter((m) => (m.kind === 'pdf') === (kindFilter === 'pdf'));
    if (q) {
      items = items.filter((m) => [m.title, m.composer, ...placesOf(m).map((p) => p.c.name)]
        .some((s) => (s || '').toLowerCase().includes(q)));
    }
    items = items.slice();
    const byTitle = (a, b) => collator.compare(a.title || '', b.title || '');
    if (sortBy === 'composer') {
      items.sort((a, b) => collator.compare(a.composer || '', b.composer || '') || byTitle(a, b));
    } else if (sortBy === 'recent') {
      items.sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0) || byTitle(a, b));
    } else {
      items.sort(byTitle);
    }
    return items;
  }

  function emptyState() {
    return h('li', { class: 'lib-empty' },
      h('h2', {}, 'Nog geen partituren'),
      h('p', {}, 'Koormap opent MuseScore-bestanden (.mscz), MusicXML (.musicxml, .xml of .mxl) en PDF.'),
      h('ol', {},
        h('li', {}, 'Zet je partituren op deze tablet.'),
        h('li', {}, 'Tik op Importeren en kies een of meer bestanden.')),
      h('p', {}, 'MuseScore-bestanden worden bij het importeren omgezet. Ziet een stuk er niet goed uit, exporteer het dan vanuit MuseScore als MusicXML (Bestand → Exporteren) en importeer dat.'),
      h('p', {}, 'Bij een PDF werken herindelen, partijen en maatnummers niet (je bladert per pagina), maar aantekeningen en tekens wel.'),
      h('button', { class: 'btn btn-primary', onClick: doImport }, 'Importeren'));
  }

  function row(m, part) {
    const places = placesOf(m);
    const pct = percent(m);
    const place = places.length
      ? places[0].c.name + ' · nr. ' + places[0].nr + (places.length > 1 ? ' (+' + (places.length - 1) + ')' : '')
      : '';
    return h('li', { class: 'lib-row' + (part ? ' is-part' : '') },
      h('button', { class: 'lib-open', onClick: () => open(m, null) },
        kindIcon(m),
        h('span', { class: 'lib-text' },
          h('span', { class: 'lib-title' }, part ? partName(m) : (m.title || 'Naamloos')),
          h('span', { class: 'lib-meta' }, [m.composer, kindWord(m)].filter(Boolean).join(' · '))),
        h('span', { class: 'lib-place', title: places.map((p) => p.c.name + ' · nr. ' + p.nr).join('\n') }, place),
        h('span', { class: 'lib-where' }, h('span', {}, whereText(m)), pct ? bar(pct) : null)),
      h('button', { class: 'lib-menu-btn', 'aria-label': 'Meer voor ' + (m.title || 'stuk'), innerHTML: ICON.more, onClick: () => pieceMenu(m) }));
  }

  // Werk (bundel) in het overzicht: één regel die openklapt tot de delen.
  function workRows(w, shown) {
    const all = w.items.map(byId).filter(Boolean);
    const openNow = openWorks.has(w.id) || !!query.trim();
    let last = null;
    for (const m of all) if (m.lastOpenedAt && (!last || m.lastOpenedAt > last.lastOpenedAt)) last = m;
    const places = all.length ? placesOf(all[0]) : [];
    const head = h('li', { class: 'lib-row lib-work' + (openNow ? ' is-open' : '') },
      h('button', {
        class: 'lib-open', 'aria-expanded': String(openNow),
        onClick: () => { if (openWorks.has(w.id)) openWorks.delete(w.id); else openWorks.add(w.id); renderList(); },
      },
      h('span', { class: 'lib-kind is-work', title: 'Werk met delen', innerHTML: ICON.stack }),
      h('span', { class: 'lib-text' },
        h('span', { class: 'lib-title' }, w.name),
        h('span', { class: 'lib-meta' }, [all[0] && all[0].composer, all.length + (all.length === 1 ? ' deel' : ' delen')].filter(Boolean).join(' · '))),
      h('span', { class: 'lib-place' }, places.length ? places[0].c.name + ' · nr. ' + places[0].nr : ''),
      workWhere(last)),
      h('button', { class: 'lib-menu-btn', 'aria-label': 'Meer voor ' + w.name, innerHTML: ICON.more, onClick: () => workMenu(w) }));
    return openNow ? [head, ...shown.map((m) => row(m, true))] : [head];
  }

  // Stukken in de lijst, met de delen van een werk samen op de plek van het eerste deel.
  function grouped(items) {
    const out = [];
    const seen = new Map();
    for (const m of items) {
      const w = wm.get(m.id);
      if (!w) { out.push({ m }); continue; }
      let e = seen.get(w.id);
      if (!e) { e = { w, parts: [] }; seen.set(w.id, e); out.push(e); }
      e.parts.push(m);
    }
    for (const e of out) if (e.w) e.parts.sort((a, b) => e.w.items.indexOf(a.id) - e.w.items.indexOf(b.id));
    return out;
  }

  // Greep om een nummer (stuk of heel werk) in het concert te verplaatsen.
  function gripFor(li, c, firstId) {
    const grip = h('button', {
      class: 'lib-grip', 'aria-label': 'Verslepen om de volgorde te wijzigen (of pijl omhoog/omlaag)', innerHTML: ICON.grip,
    });
    grip.addEventListener('pointerdown', (e) => startDrag(e, li, c));
    grip.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      const prog = progOf(c);
      const from = prog.findIndex((g) => g.ids.includes(firstId));
      const to = from + (e.key === 'ArrowUp' ? -1 : 1);
      if (from < 0 || to < 0 || to >= prog.length) return;
      prog.splice(to, 0, prog.splice(from, 1)[0]);
      saveOrder(c, prog.flatMap((g) => g.ids)).then(() => {
        const again = list.querySelector('[data-id="' + firstId + '"] .lib-grip');
        if (again) again.focus();
      });
    });
    return grip;
  }

  // Werk in een concert: één nummer; openklappen toont de delen.
  function concertWorkRow(g, c, last) {
    const w = g.work;
    const parts = g.ids.map(byId).filter(Boolean);
    const cur = parts.includes(last);
    const openNow = openWorks.has(w.id);
    const li = h('li', { class: 'lib-row lib-crow lib-cwork' + (cur ? ' is-current' : '') + (openNow ? ' is-open' : ''), 'data-id': g.ids[0], 'data-ids': g.ids.join(',') });
    let lastPart = null;
    for (const m of parts) if (m.lastOpenedAt && (!lastPart || m.lastOpenedAt > lastPart.lastOpenedAt)) lastPart = m;
    li.append(
      h('button', {
        class: 'lib-open', 'aria-expanded': String(openNow),
        onClick: () => { if (openWorks.has(w.id)) openWorks.delete(w.id); else openWorks.add(w.id); renderList(); },
      },
      h('span', { class: 'lib-nr' }, String(g.nr)),
      h('span', { class: 'lib-kind is-work', title: 'Werk met delen', innerHTML: ICON.stack }),
      h('span', { class: 'lib-title' }, w.name),
      h('span', { class: 'lib-composer' }, (parts[0] && parts[0].composer) || ''),
      h('span', { class: 'lib-kindword' }, parts.length + ' delen'),
      workWhere(lastPart)),
      h('button', { class: 'lib-menu-btn', 'aria-label': 'Meer voor ' + w.name, innerHTML: ICON.more, onClick: () => workMenu(w, c) }),
      gripFor(li, c, g.ids[0]));
    if (openNow) {
      li.append(h('ol', { class: 'lib-parts' }, parts.map((m) => h('li', {},
        h('button', { class: 'lib-part' + (m === last ? ' is-current' : ''), onClick: () => open(m, c.id) },
          kindIcon(m),
          h('span', { class: 'lib-title' }, partName(m)),
          h('span', { class: 'lib-where' }, whereText(m)))))));
    }
    return li;
  }

  // Rij in een concert: nummer, soort, titel, componist, plek, greep om te verslepen.
  function concertRow(m, i, c, current) {
    const li = h('li', { class: 'lib-row lib-crow' + (current ? ' is-current' : ''), 'data-id': m.id, 'data-ids': m.id });
    const grip = gripFor(li, c, m.id);
    li.append(
      h('button', { class: 'lib-open', onClick: () => open(m, c.id) },
        h('span', { class: 'lib-nr' }, String(i + 1)),
        kindIcon(m),
        h('span', { class: 'lib-title' }, m.title || 'Naamloos'),
        h('span', { class: 'lib-composer' }, m.composer || ''),
        h('span', { class: 'lib-kindword' }, kindWord(m)),
        h('span', { class: 'lib-where' }, whereText(m))),
      h('button', { class: 'lib-menu-btn', 'aria-label': 'Meer voor ' + (m.title || 'stuk'), innerHTML: ICON.more, onClick: () => pieceMenu(m, c) }),
      grip);
    return li;
  }

  async function saveOrder(c, ids) {
    try {
      concerts = await storage.updateConcerts((all) => {
        const x = all.find((y) => y.id === c.id);
        if (x) x.items = ids.filter((id) => x.items.includes(id));
      });
    } catch (e) { toast('Volgorde opslaan mislukt.'); }
    render();
  }

  // Slepen aan de greep: de rij schuift mee tussen de andere rijen; loslaten bewaart.
  function startDrag(e, li, c) {
    if (e.button || dragging) return;
    e.preventDefault();
    dragging = true;
    li.classList.add('is-dragging');
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      const lr = list.getBoundingClientRect();
      if (ev.clientY < lr.top + 40) list.scrollTop -= 14;
      else if (ev.clientY > lr.bottom - 40) list.scrollTop += 14;
      let before = null;
      for (const r of list.children) {
        if (r === li) continue;
        const b = r.getBoundingClientRect();
        if (ev.clientY < b.top + b.height / 2) { before = r; break; }
      }
      if (before !== li.nextElementSibling) list.insertBefore(li, before);
      Array.from(list.children).forEach((r, i) => {
        const nr = r.querySelector('.lib-nr');
        if (nr) nr.textContent = String(i + 1);
      });
    };
    const end = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', end);
      document.removeEventListener('pointercancel', end);
      dragging = false;
      li.classList.remove('is-dragging');
      saveOrder(c, Array.from(list.children).flatMap((r) => (r.dataset.ids || '').split(',')).filter(Boolean));
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
  }

  function renderResume() {
    resume.hidden = true;
    if (view.type !== 'all' || query.trim()) return;
    let m = null;
    for (const x of scores) if (x.lastOpenedAt && (!m || x.lastOpenedAt > m.lastOpenedAt)) m = x;
    if (!m) return;
    const places = placesOf(m);
    const p = places.find((x) => x.c.id === m.lastConcert) || null;
    const pct = percent(m);
    resume.replaceChildren(...[
      h('div', { class: 'lib-resume-text' },
        h('div', { class: 'lib-kicker' }, 'Verder waar je was'),
        h('div', { class: 'lib-resume-title' }, m.title || 'Naamloos'),
        h('div', { class: 'lib-sub' }, [m.composer, p ? p.c.name + ', nr. ' + p.nr : '', whereText(m)].filter(Boolean).join(' · '))),
      pct ? h('div', { class: 'lib-resume-bar' }, bar(pct), h('span', {}, pct + '% van het stuk')) : null,
      h('button', { class: 'btn btn-ink', onClick: () => open(m, p ? p.c.id : null) }, 'Verder lezen')].filter(Boolean));
    resume.hidden = false;
  }

  function renderList() {
    if (destroyed || dragging) return;
    renderResume();
    list.replaceChildren();
    const c = curConcert();
    list.classList.toggle('is-concert', !!c);
    if (c) {
      const items = c.items.map(byId).filter(Boolean);
      if (!items.length) {
        list.append(h('li', { class: 'lib-none' }, 'Nog geen stukken in dit concert. Tik op “Stuk toevoegen”.'));
        return;
      }
      let last = null;
      for (const m of items) if (m.lastOpenedAt && (!last || m.lastOpenedAt > last.lastOpenedAt)) last = m;
      list.append(...progOf(c).map((g) => {
        const m = byId(g.ids[0]);
        if (g.work) return concertWorkRow(g, c, last);
        return m ? concertRow(m, g.nr - 1, c, m === last) : null;
      }).filter(Boolean));
      return;
    }
    if (!scores.length) { list.append(emptyState()); return; }
    const items = visible();
    if (!items.length) {
      list.append(h('li', { class: 'lib-none' }, query.trim()
        ? 'Niets gevonden voor “' + query.trim() + '”.'
        : (view.type === 'none' ? 'Alle stukken staan in een concert.' : 'Geen stukken van deze soort.')));
      return;
    }
    list.append(...grouped(items).flatMap((e) => (e.w ? workRows(e.w, e.parts) : [row(e.m)])));
  }

  function render() {
    if (destroyed || dragging) return;
    // Concert verdwenen (verwijderd)? Dan terug naar alle stukken; pas na het inlezen.
    if (loaded && view.type === 'concert' && !curConcert()) view = lastView = { type: 'all', id: '' };
    renderSide();
    renderHead();
    renderList();
  }

  async function refresh() {
    try {
      scores = await storage.listScores();
      concerts = await storage.listConcerts();
      works = await storage.listWorks();
      wm = workMap(works);
      loaded = true;
    } catch (e) {
      toast('Bibliotheek lezen mislukt: ' + ((e && e.message) || e));
    }
    render();
  }

  // ----- acties -----
  async function open(m, concertId) {
    try { await storage.updateMeta(m.id, { lastOpenedAt: Date.now(), lastConcert: concertId || '' }); } catch (e) { /* niet fataal */ }
    if (!destroyed) onOpen(m.id, concertId || null);
  }

  async function changeConcerts(fn, failText) {
    try { concerts = await storage.updateConcerts(fn); } catch (e) { toast(failText || 'Opslaan mislukt.'); }
    render();
  }

  // Naam en datum van een concert; → { name, date } of null.
  function concertForm(c) {
    return openModal((box, close) => {
      const name = h('input', { type: 'text', class: 'field', id: 'cf-name', value: c ? c.name : '', placeholder: 'Bijv. Kerstconcert' });
      const date = h('input', { type: 'date', class: 'field', id: 'cf-date', value: c ? c.date : '' });
      const ok = () => { if (name.value.trim()) close({ name: name.value.trim(), date: date.value || '' }); else name.focus(); };
      name.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok(); });
      box.append(h('h2', {}, c ? 'Concert wijzigen' : 'Nieuw concert'),
        h('div', { class: 'set-group' }, h('label', { for: 'cf-name' }, 'Naam'), name),
        h('div', { class: 'set-group' }, h('label', { for: 'cf-date' }, 'Datum (mag leeg blijven)'), date),
        h('div', { class: 'modal-actions' },
          h('button', { class: 'btn', onClick: () => close(null) }, 'Annuleren'),
          h('button', { class: 'btn btn-primary', onClick: ok }, c ? 'Opslaan' : 'Aanmaken')));
      setTimeout(() => { name.focus(); name.select(); }, 50);
    });
  }

  async function newConcert() {
    const v = await concertForm(null);
    if (!v) return null;
    let id = '';
    await changeConcerts((all) => {
      id = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      all.push({ id, name: v.name, date: v.date, items: [] });
    });
    if (id && concerts.some((c) => c.id === id)) setView({ type: 'concert', id });
    return id;
  }

  async function concertMenu(c) {
    const choice = await openModal((box, close) => {
      box.append(h('h2', {}, c.name),
        h('div', { class: 'sheet-actions' },
          h('button', { class: 'btn', onClick: () => close('edit') }, 'Naam en datum wijzigen'),
          h('button', { class: 'btn', onClick: () => close('delete') }, 'Concert verwijderen'),
          h('button', { class: 'btn', onClick: () => close(null) }, 'Annuleren')));
    });
    if (choice === 'edit') {
      const v = await concertForm(c);
      if (v) await changeConcerts((all) => { const x = all.find((y) => y.id === c.id); if (x) { x.name = v.name; x.date = v.date; } });
    } else if (choice === 'delete') {
      const ok = await confirmDialog({
        title: 'Concert verwijderen?',
        text: '“' + c.name + '” verdwijnt uit de lijst. De stukken zelf en je aantekeningen blijven bewaard.',
        confirm: 'Verwijderen', danger: true,
      });
      if (ok) await changeConcerts((all) => { const i = all.findIndex((y) => y.id === c.id); if (i >= 0) all.splice(i, 1); });
    }
  }

  // Stukken kiezen om aan een concert toe te voegen (achteraan, in de gekozen volgorde).
  async function addPieces(c) {
    // Een werk kies je als geheel (de delen die nog niet in het concert staan); losse stukken per stuk.
    const rest = works
      .map((w) => ({ w, ids: w.items.filter((id) => !c.items.includes(id)), title: w.name, composer: (byId(w.items[0]) || {}).composer || '' }))
      .filter((e) => e.ids.length)
      .concat(scores.filter((m) => !wm.has(m.id) && !c.items.includes(m.id)).map((m) => ({ m, ids: [m.id], title: m.title, composer: m.composer })))
      .sort((a, b) => collator.compare(a.title || '', b.title || ''));
    const picked = [];
    const chosen = [];
    const ok = await openModal((box, close) => {
      const find = h('input', { type: 'search', class: 'field', placeholder: 'Zoek titel of componist', 'aria-label': 'Zoeken' });
      const rows = rest.map((m) => {
        const cb = h('input', { type: 'checkbox' });
        cb.addEventListener('change', () => {
          const i = chosen.indexOf(m);
          if (cb.checked && i < 0) chosen.push(m);
          else if (!cb.checked && i >= 0) chosen.splice(i, 1);
          picked.length = 0;
          for (const e of chosen) picked.push(...e.ids);
          add.textContent = chosen.length ? 'Toevoegen (' + chosen.length + ')' : 'Toevoegen';
        });
        return { m, el: h('label', { class: 'switch pick-row' },
          m.w ? h('span', { class: 'lib-kind is-work', innerHTML: ICON.stack }) : kindIcon(m.m),
          h('span', { class: 'pick-text' }, h('strong', {}, m.title || 'Naamloos'),
            h('small', {}, [m.composer, m.w ? m.ids.length + (m.ids.length === 1 ? ' deel' : ' delen') : kindWord(m.m)].filter(Boolean).join(' · '))), cb) };
      });
      find.addEventListener('input', () => {
        const q = find.value.trim().toLowerCase();
        for (const r of rows) r.el.hidden = !!q && ![r.m.title, r.m.composer].some((s) => (s || '').toLowerCase().includes(q));
      });
      const add = h('button', { class: 'btn btn-primary', onClick: () => close(true) }, 'Toevoegen');
      add.hidden = !rest.length;
      const imp = h('button', { class: 'btn pick-import', onClick: () => close('import') }, 'Nieuw stuk importeren…');
      box.append(...[h('h2', {}, 'Stuk toevoegen aan ' + c.name), rest.length > 8 ? find : null,
        rest.length ? h('div', { class: 'pick-list' }, rows.map((r) => r.el))
          : h('p', {}, scores.length ? 'Alle stukken staan al in dit concert.' : 'Er zijn nog geen stukken.'),
        h('div', { class: 'modal-actions' }, imp, h('button', { class: 'btn', onClick: () => close(null) }, 'Annuleren'), add)].filter(Boolean));
    });
    if (ok === 'import') {
      // Importeren vanuit het concert: de nieuwe stukken komen er meteen achteraan in
      // (ook stukken die al in de bibliotheek stonden), samen met wat al aangevinkt was.
      try {
        await storage.importFiles();
        await refresh();
        const r = storage.lastImport || {};
        const dup = new Set(r.duplicates || []);
        const got = (r.added || []).map((m) => m.id)
          .concat(scores.filter((m) => dup.has(m.fileName)).map((m) => m.id));
        const order = (id) => scores.find((m) => m.id === id) || {};
        got.sort((a, b) => collator.compare(order(a).title || '', order(b).title || ''));
        for (const id of got) if (!picked.includes(id)) picked.push(id);
        reportImport();
      } catch (e) {
        toast('Importeren mislukt: ' + ((e && e.message) || e));
      }
    }
    if (ok && picked.length) {
      await changeConcerts((all) => {
        const x = all.find((y) => y.id === c.id);
        if (x) for (const id of picked) if (!x.items.includes(id)) x.items.push(id);
      });
    }
  }

  // In welke concerten staat dit stuk? Aanvinken zet het achteraan in dat concert.
  async function chooseConcerts(m) {
    await openModal((box, close) => {
      const rowsEl = h('div', { class: 'pick-list' });
      const fill = () => {
        rowsEl.replaceChildren(...(concerts.length ? concerts.map((c) => {
          const cb = h('input', { type: 'checkbox', checked: c.items.includes(m.id) });
          cb.addEventListener('change', () => changeConcerts((all) => {
            const x = all.find((y) => y.id === c.id);
            if (!x) return;
            const i = x.items.indexOf(m.id);
            if (cb.checked && i < 0) x.items.push(m.id);
            else if (!cb.checked && i >= 0) x.items.splice(i, 1);
          }));
          return h('label', { class: 'switch pick-row' },
            h('span', { class: 'pick-text' }, h('strong', {}, c.name), h('small', {}, fmtConcertDate(c.date))), cb);
        }) : [h('p', {}, 'Er zijn nog geen concerten.')]));
      };
      fill();
      box.append(h('h2', {}, 'Concerten voor ' + (m.title || 'dit stuk')), rowsEl,
        h('div', { class: 'modal-actions' },
          h('button', { class: 'btn', onClick: async () => {
            const v = await concertForm(null);
            if (!v) return;
            await changeConcerts((all) => all.push({
              id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: v.name, date: v.date, items: [m.id],
            }));
            fill();
          } }, 'Nieuw concert'),
          h('button', { class: 'btn btn-primary', onClick: () => close(true) }, 'Klaar')));
    });
  }

  async function pieceMenu(m, c) {
    const choice = await openModal((box, close) => {
      box.append(h('h2', {}, m.title || 'Naamloos'),
        h('div', { class: 'sheet-actions' },
          h('button', { class: 'btn', onClick: () => close('concerts') }, 'Concerten kiezen'),
          c ? h('button', { class: 'btn', onClick: () => close('remove') }, 'Uit dit concert halen') : null,
          wm.has(m.id)
            ? h('button', { class: 'btn', onClick: () => close('unwork') }, 'Uit “' + wm.get(m.id).name + '” halen')
            : h('button', { class: 'btn', onClick: () => close('work') }, 'Bundelen in een werk'),
          h('button', { class: 'btn', onClick: () => close('replace') }, 'Vervangen door nieuwe versie…'),
          h('button', { class: 'btn', onClick: () => close('delete') }, 'Stuk verwijderen'),
          h('button', { class: 'btn', onClick: () => close(null) }, 'Annuleren')));
    });
    if (choice === 'concerts') {
      await chooseConcerts(m);
    } else if (choice === 'work') {
      await bundle(m);
    } else if (choice === 'unwork') {
      await changeWorks((all) => { for (const w of all) w.items = w.items.filter((id) => id !== m.id); });
    } else if (choice === 'remove' && c) {
      await changeConcerts((all) => {
        const x = all.find((y) => y.id === c.id);
        if (x) x.items = x.items.filter((id) => id !== m.id);
      });
    } else if (choice === 'replace') {
      await replacePiece(m);
    } else if (choice === 'delete') {
      const ok = await confirmDialog({
        title: 'Verwijderen?',
        text: '“' + (m.title || 'Naamloos') + '” en alle aantekeningen erbij worden verwijderd. Dit kan niet ongedaan gemaakt worden.',
        confirm: 'Verwijderen', danger: true,
      });
      if (ok) {
        try { await storage.deleteScore(m.id); } catch (e) { toast('Verwijderen mislukt.'); }
        await refresh();
      }
    }
  }

  // Een nieuwe versie van het bestand op de plek van het oude zetten.
  async function replacePiece(m) {
    let r = null;
    try { r = await storage.pickReplacement(m.id); } catch (e) { r = { error: (e && e.message) || String(e) }; }
    if (!r) return;
    if (r.error) { toast('Niet vervangen: ' + r.error); return; }
    if (r.same) { toast('Dit is dezelfde versie als die er al staat.'); return; }
    let text = '“' + (m.title || 'Naamloos') + '” krijgt de inhoud van ' + r.name +
      '. Titel, aantekeningen, concerten en instellingen blijven; de oude versie verdwijnt.';
    if (m.kind === 'pdf') text += ' Aantekeningen blijven op dezelfde bladzijde staan.';
    else if (r.measures && r.oldMeasures && r.measures !== r.oldMeasures) {
      text += ' Let op: de nieuwe versie heeft ' + r.measures + ' maten, de oude ' + r.oldMeasures +
        '. Aantekeningen staan per maatnummer en kunnen daardoor verschuiven.';
    }
    const ok = await confirmDialog({ title: 'Vervangen door nieuwe versie?', text, confirm: 'Vervangen' });
    if (!ok) return;
    try { await r.commit(); toast('Vervangen door ' + r.name + '.'); } catch (e) { toast('Vervangen mislukt.'); }
    await refresh();
  }

  // ----- werken (bundels) -----
  async function changeWorks(fn) {
    try { await storage.updateWorks(fn); } catch (e) { toast('Opslaan mislukt.'); }
    await refresh();
  }

  // Een los stuk in een bestaand of nieuw werk zetten.
  async function bundle(m) {
    const v = await openModal((box, close) => {
      const name = h('input', { type: 'text', class: 'field', id: 'wk-name', value: m.work || m.title || '', placeholder: 'Naam van het werk' });
      const make = () => { if (name.value.trim()) close({ name: name.value.trim() }); else name.focus(); };
      name.addEventListener('keydown', (e) => { if (e.key === 'Enter') make(); });
      box.append(...[h('h2', {}, 'Bundelen in een werk'),
        h('p', {}, 'Een werk is één stuk dat uit losse bestanden bestaat. Aantekeningen blijven per deel bewaard.'),
        works.length ? h('div', { class: 'sheet-actions' }, works.map((w) =>
          h('button', { class: 'btn', onClick: () => close({ id: w.id }) }, 'Bij “' + w.name + '” (' + w.items.length + ' delen)'))) : null,
        h('div', { class: 'set-group' }, h('label', { for: 'wk-name' }, 'Of een nieuw werk'), name),
        h('div', { class: 'modal-actions' },
          h('button', { class: 'btn', onClick: () => close(null) }, 'Annuleren'),
          h('button', { class: 'btn btn-primary', onClick: make }, 'Nieuw werk maken'))].filter(Boolean));
    });
    if (!v) return;
    let id = v.id || '';
    await changeWorks((all) => {
      let w = id ? all.find((x) => x.id === id) : null;
      if (!w) {
        id = 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        w = { id, name: v.name, items: [] };
        all.push(w);
      }
      if (!w.items.includes(m.id)) w.items.push(m.id);
    });
    const w = works.find((x) => x.id === id);
    if (w) { openWorks.add(w.id); renderList(); if (!v.id) await manageWork(w); }
  }

  async function workMenu(w, c) {
    const choice = await openModal((box, close) => {
      box.append(...[h('h2', {}, w.name),
        h('div', { class: 'sheet-actions' }, [
          h('button', { class: 'btn', onClick: () => close('parts') }, 'Delen beheren'),
          h('button', { class: 'btn', onClick: () => close('concerts') }, 'Concerten kiezen'),
          c ? h('button', { class: 'btn', onClick: () => close('remove') }, 'Uit dit concert halen') : null,
          h('button', { class: 'btn', onClick: () => close('rename') }, 'Naam wijzigen'),
          h('button', { class: 'btn', onClick: () => close('split') }, 'Bundel opheffen'),
          h('button', { class: 'btn', onClick: () => close('delete') }, 'Hele bundel verwijderen'),
          h('button', { class: 'btn', onClick: () => close(null) }, 'Annuleren')].filter(Boolean))]);
    });
    if (choice === 'parts') {
      await manageWork(w);
    } else if (choice === 'concerts') {
      await chooseConcertsWork(w);
    } else if (choice === 'remove' && c) {
      await changeConcerts((all) => {
        const x = all.find((y) => y.id === c.id);
        if (x) x.items = x.items.filter((id) => !w.items.includes(id));
      });
    } else if (choice === 'rename') {
      const name = await openModal((box, close) => {
        const f = h('input', { type: 'text', class: 'field', value: w.name, 'aria-label': 'Naam van het werk' });
        const ok = () => { if (f.value.trim()) close(f.value.trim()); else f.focus(); };
        f.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok(); });
        box.append(h('h2', {}, 'Naam wijzigen'), f,
          h('div', { class: 'modal-actions' },
            h('button', { class: 'btn', onClick: () => close(null) }, 'Annuleren'),
            h('button', { class: 'btn btn-primary', onClick: ok }, 'Opslaan')));
        setTimeout(() => { f.focus(); f.select(); }, 50);
      });
      if (name) await changeWorks((all) => { const x = all.find((y) => y.id === w.id); if (x) x.name = name; });
    } else if (choice === 'split') {
      const ok = await confirmDialog({
        title: 'Bundel opheffen?',
        text: 'De ' + w.items.length + ' delen van “' + w.name + '” worden weer losse stukken. Er wordt niets verwijderd.',
        confirm: 'Opheffen',
      });
      if (ok) await changeWorks((all) => { const i = all.findIndex((y) => y.id === w.id); if (i >= 0) all.splice(i, 1); });
    } else if (choice === 'delete') {
      const n = w.items.length;
      const ok = await confirmDialog({
        title: 'Hele bundel verwijderen?',
        text: '“' + w.name + '” met ' + (n === 1 ? 'het ene deel' : 'alle ' + n + ' delen') + ' en alle aantekeningen erbij wordt verwijderd. Dit kan niet ongedaan gemaakt worden.',
        confirm: n === 1 ? 'Verwijderen' : n + ' delen verwijderen', danger: true,
      });
      if (ok) {
        try { await storage.deleteScores(w.items.slice()); } catch (e) { toast('Verwijderen mislukt.'); }
        await refresh();
      }
    }
  }

  // Delen van een werk: volgorde wijzigen, eruit halen, losse stukken toevoegen.
  async function manageWork(w0) {
    let order = w0.items.slice();
    await openModal((box, close) => {
      const rowsEl = h('div', { class: 'pick-list' });
      const addSel = h('select', { class: 'field', 'aria-label': 'Los stuk toevoegen' });
      const fill = () => {
        rowsEl.replaceChildren(...order.map((id, i) => {
          const m = byId(id);
          const move = (d) => {
            const j = i + d;
            if (j < 0 || j >= order.length) return;
            order.splice(j, 0, order.splice(i, 1)[0]);
            fill();
            const again = rowsEl.querySelector('[data-id="' + id + '"] .lib-grip');
            if (again) again.focus();
          };
          const name = m ? partName(m) : 'Naamloos';
          const grip = h('button', { class: 'lib-grip', 'aria-label': 'Verslepen om de volgorde te wijzigen (of pijl omhoog/omlaag)', innerHTML: ICON.grip });
          const rowEl = h('div', { class: 'pick-row work-row', 'data-id': id },
            h('span', { class: 'lib-nr' }, String(i + 1)),
            h('span', { class: 'pick-text' }, h('strong', {}, name), h('small', {}, m ? kindWord(m) : '')),
            h('button', { class: 'lib-menu-btn work-out', title: 'Uit de bundel halen (het stuk blijft bestaan)', 'aria-label': name + ' uit de bundel halen', innerHTML: ICON.trash, onClick: () => { order.splice(i, 1); fill(); } }),
            grip);
          grip.addEventListener('pointerdown', (e) => dragRow(e, rowEl));
          grip.addEventListener('keydown', (e) => {
            if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
            e.preventDefault();
            move(e.key === 'ArrowUp' ? -1 : 1);
          });
          return rowEl;
        }));
        if (!order.length) rowsEl.append(h('p', {}, 'Geen delen meer: het werk verdwijnt bij Klaar.'));
        const loose = scores.filter((m) => !wm.has(m.id) && !order.includes(m.id));
        addSel.replaceChildren(h('option', { value: '' }, loose.length ? 'Los stuk toevoegen…' : 'Geen losse stukken om toe te voegen'),
          ...loose.sort((a, b) => collator.compare(a.title || '', b.title || '')).map((m) => h('option', { value: m.id }, m.title || 'Naamloos')));
        addSel.disabled = !loose.length;
      };
      // Slepen aan de greep, zoals in een concert: de rij schuift mee; loslaten legt de volgorde vast.
      let rowDrag = false;
      function dragRow(e, rowEl) {
        if (e.button || rowDrag) return;
        e.preventDefault();
        rowDrag = true;
        rowEl.classList.add('is-dragging');
        const move = (ev) => {
          if (ev.pointerId !== e.pointerId) return;
          const lr = rowsEl.getBoundingClientRect();
          if (ev.clientY < lr.top + 40) rowsEl.scrollTop -= 14;
          else if (ev.clientY > lr.bottom - 40) rowsEl.scrollTop += 14;
          let before = null;
          for (const r of rowsEl.children) {
            if (r === rowEl || !r.dataset.id) continue;
            const b = r.getBoundingClientRect();
            if (ev.clientY < b.top + b.height / 2) { before = r; break; }
          }
          if (before !== rowEl.nextElementSibling) rowsEl.insertBefore(rowEl, before);
          Array.from(rowsEl.children).forEach((r, k) => { const nr = r.querySelector('.lib-nr'); if (nr) nr.textContent = String(k + 1); });
        };
        const end = (ev) => {
          if (ev.pointerId !== e.pointerId) return;
          document.removeEventListener('pointermove', move);
          document.removeEventListener('pointerup', end);
          document.removeEventListener('pointercancel', end);
          rowDrag = false;
          order = Array.from(rowsEl.children).map((r) => r.dataset.id).filter(Boolean);
          fill();
        };
        document.addEventListener('pointermove', move);
        document.addEventListener('pointerup', end);
        document.addEventListener('pointercancel', end);
      }
      addSel.addEventListener('change', () => { if (addSel.value) { order.push(addSel.value); fill(); } });
      fill();
      box.append(h('h2', {}, 'Delen van ' + w0.name), rowsEl, h('div', { class: 'set-group' }, addSel),
        h('div', { class: 'modal-actions' }, h('button', { class: 'btn btn-primary', onClick: () => close(true) }, 'Klaar')));
    });
    if (order.join() === w0.items.join()) return;
    await changeWorks((all) => { const x = all.find((y) => y.id === w0.id); if (x) x.items = order.slice(); });
  }

  // In welke concerten staat dit werk? Aanvinken zet alle delen achteraan in dat concert.
  async function chooseConcertsWork(w) {
    await openModal((box, close) => {
      const rows = concerts.length ? concerts.map((c) => {
        const cb = h('input', { type: 'checkbox', checked: w.items.every((id) => c.items.includes(id)) });
        cb.addEventListener('change', () => changeConcerts((all) => {
          const x = all.find((y) => y.id === c.id);
          if (!x) return;
          if (cb.checked) { for (const id of w.items) if (!x.items.includes(id)) x.items.push(id); }
          else x.items = x.items.filter((id) => !w.items.includes(id));
        }));
        return h('label', { class: 'switch pick-row' },
          h('span', { class: 'pick-text' }, h('strong', {}, c.name), h('small', {}, fmtConcertDate(c.date))), cb);
      }) : [h('p', {}, 'Er zijn nog geen concerten.')];
      box.append(h('h2', {}, 'Concerten voor ' + w.name), h('div', { class: 'pick-list' }, rows),
        h('div', { class: 'modal-actions' }, h('button', { class: 'btn btn-primary', onClick: () => close(true) }, 'Klaar')));
    });
  }

  function restoreSummary(rr) {
    if (!rr) return '';
    if (rr.error) return 'Backup terugzetten mislukt: ' + rr.error;
    const bits = [];
    const n = (x) => (x || []).length;
    if (n(rr.added)) bits.push(n(rr.added) + ' toegevoegd');
    if (n(rr.merged)) bits.push(n(rr.merged) + ' samengevoegd');
    if (n(rr.unchanged)) bits.push(n(rr.unchanged) + ' ongewijzigd');
    if (n(rr.unmatched)) bits.push(n(rr.unmatched) + ' wacht op partituur');
    if (n(rr.failed)) bits.push(n(rr.failed) + ' mislukt');
    let t = 'Backup teruggezet' + (bits.length ? ': ' + bits.join(', ') : '');
    if (n(rr.warnings) || n(rr.failed)) t += ' — details onder Instellingen → Backup';
    return t;
  }

  function reportImport() {
    const r = storage.lastImport || {};
    const parts = [];
    for (const rr of r.restores || []) parts.push(restoreSummary(rr));
    for (const l of r.linked || []) {
      parts.push('Aantekeningen uit backup gekoppeld aan “' + l.title + '”' + (l.warning ? ' (partituur lijkt gewijzigd; controleer de maten)' : ''));
    }
    if (backupPanel && (r.restores || []).length) backupPanel.showReport(storage.lastRestore);
    const a = (r.added || []).length;
    if (a) parts.push(a === 1 ? '1 stuk toegevoegd' : a + ' stukken toegevoegd');
    const d = (r.duplicates || []).length;
    if (d) parts.push(d === 1 ? '1 stuk was al aanwezig' : d + ' stukken waren al aanwezig');
    for (const f of r.failed || []) parts.push('Niet gelezen: ' + f.name + ' (' + f.reason + ')');
    if (parts.length) toast(parts.join(' · '));
  }

  async function doImport() {
    try {
      await storage.importFiles();
      await refresh();
      reportImport();
    } catch (e) {
      toast('Importeren mislukt: ' + ((e && e.message) || e));
    }
  }

  async function openSettings() {
    const s = settings || (settings = await storage.getSettings());
    let saveTimer = null;
    let pendingVoice = null;
    const save = async (patch) => { settings = await storage.saveSettings(patch); return settings; };
    const flush = () => {
      if (pendingVoice !== null) { clearTimeout(saveTimer); const v = pendingVoice; pendingVoice = null; save({ myVoice: v }); }
    };

    await openModal((box, close) => {
      const voice = h('input', { type: 'text', class: 'field', value: s.myVoice || '', list: 'lib-voices', placeholder: 'Bijv. Tenor', id: 'set-voice', autocomplete: 'off' });
      const voiceChips = h('div', { class: 'chips' });
      const markChips = () => {
        for (const b of voiceChips.children) b.setAttribute('aria-pressed', String(b.textContent === voice.value.trim()));
      };
      for (const v of VOICES) {
        voiceChips.append(h('button', { class: 'btn', onClick: () => { voice.value = v; pendingVoice = v; flush(); markChips(); } }, v));
      }
      voice.addEventListener('input', () => {
        pendingVoice = voice.value.trim();
        markChips();
        clearTimeout(saveTimer);
        saveTimer = setTimeout(flush, 400);
      });
      markChips();

      const themeBtns = THEMES.map(([v, t]) => h('button', {
        class: 'btn', 'aria-pressed': String(s.theme === v),
        onClick: () => {
          for (const b of themeBtns) b.setAttribute('aria-pressed', 'false');
          themeBtns[THEMES.findIndex(([x]) => x === v)].setAttribute('aria-pressed', 'true');
          save({ theme: v });
        },
      }, t));

      // Eén regel in een kaart: links titel en uitleg, rechts de bediening.
      // stack: bediening onder de tekst (voor brede bediening).
      const row = (title, help, ctl, opt) => {
        const o = opt || {};
        return h(o.label ? 'label' : 'div', { class: 'set-row' + (o.stack ? ' is-stack' : '') },
          h('div', { class: 'set-row-text' },
            h('div', { class: 'set-row-title' }, title),
            help ? h('p', { class: 'set-help' }, help) : null),
          h('div', { class: 'set-row-ctl' }, ctl));
      };
      const card = (title, ...rows) => [
        title ? h('div', { class: 'set-card-title' }, title) : null,
        h('div', { class: 'set-card' }, rows)];
      const toggle = (title, help, key) => row(title, help,
        h('input', { type: 'checkbox', class: 'set-toggle', checked: !!s[key], onChange: (e) => save({ [key]: e.target.checked }) }),
        { label: true });

      // Knop op de pen: per soort klik kiezen wat hij doet.
      const PEN_ACTIONS = [['gum', 'Gum aan/uit'], ['pen', 'Pen: kleur en dikte kiezen'], ['tekens', 'Tekens plaatsen'], ['markeren', 'Maten markeren'],
        ['ongedaan', 'Ongedaan maken'], ['werkbalk', 'Werkbalk tonen/verbergen'], ['niets', 'Niets']];
      const penSelect = (text, key, def) => {
        const sel = h('select', { class: 'set-select', onChange: (e) => save({ [key]: e.target.value }) },
          PEN_ACTIONS.map(([v, t]) => h('option', { value: v }, t)));
        sel.value = PEN_ACTIONS.some(([v]) => v === s[key]) ? s[key] : def;
        return row(text, null, sel, { label: true });
      };

      // Standaardzoom voor muzieknotatie: geldt voor stukken zonder eigen zoom.
      const curZoom = Math.min(200, Math.max(40, Math.round((Number(s.zoom) || 1) * 20) * 5));
      const zoomSel = h('select', { class: 'set-select', id: 'set-zoom', onChange: (e) => save({ zoom: Number(e.target.value) / 100 }) },
        Array.from({ length: 33 }, (_, i) => 40 + i * 5).map((p) => h('option', { value: String(p) }, p + '%')));
      zoomSel.value = String(curZoom);

      // Om het hoekje kijken: zoveel maten van het eind van een bladzijde staan ook op de volgende.
      const curOv = Number.isFinite(Number(s.pageOverlap)) ? Math.max(0, Math.min(4, Math.round(Number(s.pageOverlap)))) : 1;
      const ovSel = h('select', { class: 'set-select', id: 'set-overlap', onChange: (e) => save({ pageOverlap: Number(e.target.value) }) },
        [['0', 'Uit'], ['1', '1 maat'], ['2', '2 maten'], ['3', '3 maten'], ['4', '4 maten']].map(([v, t]) => h('option', { value: v }, t)));
      ovSel.value = String(curOv);

      // Plek van de werkbalk in de partituur: boven of onder.
      const POS = [['boven', 'Boven'], ['onder', 'Onder']];
      const curPos = s.toolbarPos === 'onder' ? 'onder' : 'boven';
      const posBtns = POS.map(([v, t]) => h('button', {
        class: 'btn', 'aria-pressed': String(curPos === v),
        onClick: () => {
          posBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(POS[i][0] === v)));
          save({ toolbarPos: v });
        },
      }, t));

      // Mijn partij: dimmen, markeren of niets; sterkte en kleur van de markering.
      const STY = [['uit', 'Niet'], ['dim', 'Andere partijen dimmen'], ['mark', 'Mijn partij markeren']];
      const curSty = myPartStyle(s);
      const styBtns = STY.map(([v, t]) => h('button', {
        class: 'btn', 'aria-pressed': String(curSty === v),
        onClick: () => {
          styBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(STY[i][0] === v)));
          showStyRows(v);
          save({ myPartStyle: v });
        },
      }, t));
      const strPct = Math.round(Math.min(0.9, Math.max(0.1, Number(s.myPartStrength) || 0.4)) * 100);
      const strOut = h('span', { class: 'set-value' }, strPct + '%');
      const str = h('input', { type: 'range', min: '10', max: '90', step: '5', value: String(strPct), id: 'set-mystrength', class: 'set-range' });
      const curCol = /^#[0-9a-f]{6}$/i.test(s.myPartColor || '') ? s.myPartColor.toLowerCase() : MY_COLORS[0];
      const sample = h('span', { class: 'set-mysample', 'aria-hidden': 'true' }, '♪ ♩ ♫');
      const paintSample = (c, o) => { sample.style.setProperty('--c', c); sample.style.setProperty('--o', String(o)); };
      let colNow = curCol;
      paintSample(curCol, strPct / 100);
      let strTimer = null;
      str.addEventListener('input', () => {
        strOut.textContent = str.value + '%';
        paintSample(colNow, Number(str.value) / 100);
        clearTimeout(strTimer);
        strTimer = setTimeout(() => save({ myPartStrength: Number(str.value) / 100 }), 250);
      });
      const own = h('input', { type: 'color', class: 'set-color', value: curCol, title: 'Eigen kleur kiezen', 'aria-label': 'Eigen kleur kiezen' });
      const pickCol = (c) => {
        colNow = c;
        colBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(MY_COLORS[i] === c)));
        own.value = c;
        paintSample(c, Number(str.value) / 100);
        save({ myPartColor: c });
      };
      const colBtns = MY_COLORS.map((c) => h('button', {
        class: 'set-swatch', style: 'background:' + c, 'aria-pressed': String(curCol === c), title: 'Kleur ' + c, 'aria-label': 'Kleur ' + c,
        onClick: () => pickCol(c),
      }));
      own.addEventListener('change', () => pickCol(own.value.toLowerCase()));

      const NRS = [[0, 'Geen voorkeur'], [1, 'Eerste (1)'], [2, 'Tweede (2)']];
      const curNr = Number(s.myVoiceNr) === 1 || Number(s.myVoiceNr) === 2 ? Number(s.myVoiceNr) : 0;
      const nrBtns = NRS.map(([v, t]) => h('button', {
        class: 'btn', 'aria-pressed': String(curNr === v),
        onClick: () => {
          nrBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(NRS[i][0] === v)));
          save({ myVoiceNr: v });
        },
      }, t));

      const SND = [['echt', 'Eén koor'], ['satb', 'Vrouwen en mannen'], ['vier', 'Vier stemmen (proef)'], ['toon', 'Oefentoon']];
      const VOW = [['a', 'a'], ['o', 'o'], ['oe', 'oe'], ['ie', 'ie'], ['e', 'e'], ['tekst', 'Uit de tekst']];
      const curVow = VOW.some((x) => x[0] === s.audioVowel) ? s.audioVowel : 'a';
      const vowBtns = VOW.map(([v, t]) => h('button', {
        class: 'btn', 'aria-pressed': String(curVow === v),
        onClick: () => {
          vowBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(VOW[i][0] === v)));
          save({ audioVowel: v });
        },
      }, t));
      const curSnd = SND.some((x) => x[0] === s.audioSound) ? s.audioSound : 'echt';
      const sndBtns = SND.map(([v, t]) => h('button', {
        class: 'btn', 'aria-pressed': String(curSnd === v),
        onClick: () => {
          sndBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(SND[i][0] === v)));
          save({ audioSound: v });
        },
      }, t));

      const PIT = [[440, '440 Hz (modern)'], [415, '415 Hz (barok)']];
      const curPit = Number(s.audioPitch) === 415 ? 415 : 440;
      const pitBtns = PIT.map(([v, t]) => h('button', {
        class: 'btn', 'aria-pressed': String(curPit === v),
        onClick: () => {
          pitBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(PIT[i][0] === v)));
          save({ audioPitch: v });
        },
      }, t));

      // Afspelen: volume van een zacht gezette partij (5–90% van voluit).
      const softPct = Math.round(Math.min(0.9, Math.max(0.05, Number(s.audioSoft) || 0.3)) * 100);
      const softOut = h('span', { class: 'set-value' }, softPct + '%');
      const soft = h('input', { type: 'range', min: '5', max: '90', step: '5', value: String(softPct), id: 'set-soft', class: 'set-range' });
      let softTimer = null;
      soft.addEventListener('input', () => {
        softOut.textContent = soft.value + '%';
        clearTimeout(softTimer);
        softTimer = setTimeout(() => save({ audioSoft: Number(soft.value) / 100 }), 250);
      });

      // Afspelen: verschil tussen zacht en hard (0–200% van de gewone dynamiek).
      const dynPct = Math.round(Math.min(2, Math.max(0, s.audioDynRange == null ? 1 : Number(s.audioDynRange) || 0)) * 100);
      const dynOut = h('span', { class: 'set-value' }, dynPct + '%');
      const dynR = h('input', { type: 'range', min: '0', max: '200', step: '10', value: String(dynPct), id: 'set-dynrange', class: 'set-range' });
      let dynTimer = null;
      dynR.addEventListener('input', () => {
        dynOut.textContent = dynR.value + '%';
        clearTimeout(dynTimer);
        dynTimer = setTimeout(() => save({ audioDynRange: Number(dynR.value) / 100 }), 250);
      });

      // Dimmen van de andere partijen: 0 = niet dimmen, 80 = bijna onzichtbaar.
      // Opgeslagen als dekking (dimLevel, 0,2–1).
      const dimPct = Math.round((1 - Math.min(1, Math.max(0.2, Number(s.dimLevel) || 0.58))) * 100);
      const dimOut = h('span', { class: 'set-value' }, dimPct + '%');
      const dim = h('input', { type: 'range', min: '0', max: '80', step: '5', value: String(dimPct), id: 'set-dim', class: 'set-range' });
      let dimTimer = null;
      dim.addEventListener('input', () => {
        dimOut.textContent = dim.value + '%';
        clearTimeout(dimTimer);
        dimTimer = setTimeout(() => save({ dimLevel: Math.round(100 - Number(dim.value)) / 100 }), 250);
      });

      // Alleen de regels die bij de gekozen stand horen: dimmen → de dimschuif, markeren →
      // sterkte en kleur, niet → geen van beide.
      const dimRow = row(['Andere partijen dimmen ', dimOut], 'Hoe sterk de andere partijen vervagen. 0% is niet dimmen.', dim, { stack: true });
      const strRow = row(['Sterkte van de markering ', strOut], 'Hoe stevig de kleur achter je partij staat.', [str, sample], { stack: true });
      const colRow = row('Kleur van de markering', 'Andere kleuren dan die van het markeren van maten, zodat ze uit elkaar te houden zijn.', h('div', { class: 'set-swatches' }, colBtns, own), { stack: true });
      function showStyRows(v) {
        dimRow.hidden = v !== 'dim';
        strRow.hidden = v !== 'mark';
        colRow.hidden = v !== 'mark';
      }
      showStyRows(curSty);


      // Rubrieken: links (smal scherm: bovenaan) de keuze, rechts de instellingen van die rubriek.
      const backupGroup = buildBackupGroup(s, save);
      const PANES = [
        ['weergave', 'Weergave', 'Hoe de partituur eruitziet.', [
          card(null,
            row('Thema', null, h('div', { class: 'seg' }, themeBtns)),
            row('Standaardzoom', 'Voor muzieknotatie die je voor het eerst opent. Een stuk waarin je zelf de zoom hebt aangepast, houdt zijn eigen zoom.', zoomSel, { label: true }),
            toggle('Lege balken weglaten', 'Partijen die een hele regel niets hebben, worden in die regel niet getoond.', 'hideEmptyStaves'),
            row('Maten herhalen op de volgende bladzijde', 'De laatste maten van een bladzijde staan ook bovenaan de volgende, zodat je om het hoekje kunt kijken. Onderaan de bladzijde zijn ze lichter getekend. Alleen bij muzieknotatie.', ovSel, { label: true })),
          card('Balken in de partituur',
            row('Werkbalk', 'Waar de werkbalk staat.', h('div', { class: 'seg' }, posBtns)),
            toggle('Werkbalk altijd in beeld', 'De werkbalk verdwijnt niet en krijgt een eigen strook; de partituur begint eronder en is dus iets lager.', 'toolbarFixed'),
            toggle('Concertbalk', 'Balk met het vorige en volgende stuk van het concert.', 'concertBar')),
        ]],
        ['afspelen', 'Afspelen', 'De partituur laten horen om in te studeren.', [
          card(null,
            toggle('Afspeelknop', 'Laat de partituur horen om in te studeren, met tempo en volume per partij. Uit: de knop verdwijnt en er wordt niets voor geladen.', 'audio'),
            row('Klank', 'Zangstemmen als één koor, als apart vrouwen- en mannenkoor, als vier stemmen (sopraan, alt, tenor en bas; proef), of alles als eenvoudige toon. De begeleiding is piano.', h('div', { class: 'seg' }, sndBtns), { stack: true }),
            row('Klinker van de vier stemmen', 'Op welke klinker het koor zingt bij de klank “Vier stemmen”. “Uit de tekst” volgt de klinker van elke lettergreep in de liedtekst; dat werkt het best bij Latijn.', h('div', { class: 'seg' }, vowBtns), { stack: true }),
            row('Stemming', 'Toonhoogte van de a voor stukken waarbij je nog niets gekozen hebt. Per stuk stel je het in met de knop a=440 in de afspeelbalk; dat wordt bij het stuk onthouden.', h('div', { class: 'seg' }, pitBtns), { stack: true }),
            toggle('Dynamiek laten horen', 'Zacht en hard uit de partituur (p, f, cresc., dim. en de vorken) klinken mee. Uit: alles klinkt even hard.', 'audioDynamics'),
            row(['Verschil tussen zacht en hard ', dynOut], '100% is gewoon. Lager: zacht en hard liggen dichter bij elkaar. Hoger: het verschil is groter.', dynR, { stack: true })),
          card('Volume per partij',
            row(['Zacht gezette partij ', softOut], 'Hoe hard een partij nog klinkt als je die in de afspeelbalk op zacht zet. 100% is voluit.', soft, { stack: true })),
        ]],
        ['partij', 'Mijn partij', 'Welke partij je zingt en hoe die opvalt.', [
          card(null,
            row('Mijn stem', 'In de partituur wordt de partij met deze naam uitgelicht.',
              [voice, h('datalist', { id: 'lib-voices' }, VOICES.map((v) => h('option', { value: v }))), voiceChips], { stack: true }),
            row('Bij een gesplitste partij', 'Heeft een stuk bijvoorbeeld Tenor 1 en Tenor 2, dan kiest de app deze. Staat het nummer al in je stem ("Tenor 2"), dan gaat dat voor.', h('div', { class: 'seg' }, nrBtns), { stack: true }),
            row('Mijn partij laten opvallen', 'Dimmen laat de andere partijen vervagen. Markeren legt een gekleurde baan achter je eigen partij en laat de rest zoals die is. Per stuk uitzetten kan met de knop Mijn partij.', h('div', { class: 'seg' }, styBtns), { stack: true }),
            dimRow, strRow, colRow),
        ]],
        ['pen', 'Pen en vinger', 'Schrijven, tekens plaatsen en de knop op de pen.', [
          card(null,
            toggle('Pen schrijft direct', 'Zonder eerst het pengereedschap te kiezen.', 'penWrites'),
            toggle('Schrijven met de vinger', 'Ook met de vinger schrijven en tekens plaatsen. Uit: alleen met de pen, de vinger bladert.', 'fingerDraws'),
            toggle('Markeren en wijzigen met de vinger', 'Ook met de vinger maten markeren, noten wijzigen en tekst wijzigen. Uit: alleen met de pen, de vinger bladert.', 'fingerEdits'),
            toggle('Pen aanwijzen boven het scherm', 'Een stip in de penkleur laat zien waar de pen is zodra hij vlak boven het scherm zweeft. De gum laat altijd zien wat hij zou wissen.', 'penCursor'),
            toggle('Niet bladeren als de pen boven het scherm is', 'Zolang de pen vlak boven het scherm zweeft, bladert een aanraking van je hand of vinger niet. De pijltjes in de werkbalk blijven werken.', 'penBlocksPaging')),
          card('Knop op de pen',
            penSelect('Enkele klik', 'penClick1', 'gum'),
            penSelect('Dubbelklik', 'penClick2', 'tekens'),
            penSelect('Lang indrukken', 'penClickLong', 'werkbalk')),
        ]],
        ['backup', 'Backup', 'Je aantekeningen als bestand bewaren en terugzetten.', [h('div', { class: 'set-card set-card-pad' }, backupGroup)]],
        ['sync', 'Synchroniseren', 'Automatisch bijwerken via één vast bestand.', [h('div', { class: 'set-card set-card-pad' }, buildSyncGroup())]],
      ];
      const tabs = [];
      const panes = [];
      const show = (id) => {
        PANES.forEach(([pid], i) => {
          tabs[i].setAttribute('aria-selected', String(pid === id));
          panes[i].hidden = pid !== id;
          if (pid === id && tabs[i].scrollIntoView) tabs[i].scrollIntoView({ block: 'nearest', inline: 'nearest' });
        });
        panesEl.scrollTop = 0;
      };
      for (const [id, title, lead, content] of PANES) {
        tabs.push(h('button', { class: 'set-tab', role: 'tab', id: 'set-tab-' + id, onClick: () => show(id) }, title));
        panes.push(h('section', { class: 'set-pane', role: 'tabpanel', 'aria-labelledby': 'set-tab-' + id },
          h('h3', {}, title), h('p', { class: 'set-lead' }, lead), content.flat()));
      }
      const panesEl = h('div', { class: 'set-panes' }, panes);
      // een terugzetrapport (ook na importeren via de bibliotheek) hoort bij Backup
      if (backupPanel) {
        const showReport = backupPanel.showReport;
        backupPanel = { showReport: (r) => { show('backup'); showReport(r); } };
      }
      box.classList.add('modal-settings');
      box.append(
        h('div', { class: 'set-head' },
          h('h2', {}, 'Instellingen'),
          h('button', { class: 'btn btn-primary', onClick: () => close(true) }, 'Klaar')),
        h('div', { class: 'set-body' },
          h('div', { class: 'set-nav', role: 'tablist', 'aria-label': 'Rubrieken' }, tabs),
          panesEl));
      show('weergave');
    });
    backupPanel = null;
    storage.setProgress(null);
    flush();
  }

  // ----- backup -----
  function fmtDate(t) {
    try {
      return new Date(t).toLocaleString('nl-NL', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch (e) { return new Date(t).toLocaleString(); }
  }
  function fmtSize(n) {
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1).replace('.', ',') + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' kB';
  }

  function buildBackupGroup(s, save) {
    let busy = false;
    const lastLine = h('p', { class: 'set-help' });
    const setLast = (t) => { lastLine.textContent = t ? 'Laatste backup: ' + fmtDate(t) : 'Nog geen backup gemaakt.'; };
    setLast(s.lastBackupAt);

    const incl = h('input', { type: 'checkbox', checked: true });
    const help = h('p', { class: 'set-help' });
    const setHelp = () => {
      help.textContent = incl.checked
        ? 'Met partituren: alles is terug te zetten op een leeg apparaat. Het bestand kan groot worden.'
        : 'Zonder partituren: klein bestand met alleen aantekeningen. De partituren moeten op het andere apparaat al geïmporteerd zijn of later geïmporteerd worden; de aantekeningen worden dan vanzelf gekoppeld.';
    };
    incl.addEventListener('change', setHelp);
    setHelp();

    const status = h('p', { class: 'backup-status', role: 'status', 'aria-live': 'polite' });
    const reportEl = h('div', { class: 'backup-report' });
    const makeBtn = h('button', { class: 'btn btn-primary', onClick: makeBackup }, 'Backup maken');
    const restoreBtn = h('button', { class: 'btn', onClick: doRestore }, 'Backup terugzetten');
    const setBusy = (v) => {
      busy = v;
      makeBtn.disabled = v;
      restoreBtn.disabled = v;
      incl.disabled = v;
    };
    const say = (t) => { status.textContent = t || ''; status.hidden = !t; };
    say('');

    async function makeBackup() {
      if (busy) return;
      setBusy(true);
      reportEl.replaceChildren();
      say('Backup maken…');
      try {
        const res = await storage.createBackup({ includeScores: incl.checked, onProgress: say });
        say('Bestand opslaan (' + fmtSize(res.bytes.length) + ')…');
        const r = await storage.saveFileToUser(res.name, res.bytes, 'application/octet-stream');
        if (r && r.ok) {
          const now = Date.now();
          try { await save({ lastBackupAt: now }); } catch (e) { /* niet fataal */ }
          setLast(now);
          const sm = res.summary || {};
          let t = 'Backup opgeslagen: ' + res.name + ' (' + fmtSize(res.bytes.length) + ', ' +
            (sm.scores || 0) + (sm.scores === 1 ? ' stuk' : ' stukken') + ', ' +
            (sm.withAnnotations || 0) + ' met aantekeningen).';
          if (sm.missing && sm.missing.length) t += ' Niet gevonden: ' + sm.missing.join(', ') + '.';
          say(t);
        } else if (r && r.cancelled) {
          say('Opslaan geannuleerd.');
        } else {
          say('Opslaan mislukt: ' + ((r && r.error) || 'onbekende fout'));
        }
      } catch (e) {
        say('Backup maken mislukt: ' + ((e && e.message) || e));
      } finally {
        setBusy(false);
      }
    }

    async function doRestore() {
      if (busy) return;
      const before = storage.lastRestore;
      reportEl.replaceChildren();
      say('Kies een backupbestand (.koorblad)…');
      // Pas "bezig" zodra er echt iets gebeurt (de kiezer kan zonder melding sluiten).
      storage.setProgress((t) => { if (!busy) setBusy(true); say(t); });
      try {
        await storage.importFiles();
        if (storage.lastRestore && storage.lastRestore !== before) {
          say('');
          showReport(storage.lastRestore);
        } else {
          say('');
          reportImport(); // er is mogelijk een gewone partituur gekozen
        }
        // Instellingen kunnen uit de backup zijn overgenomen.
        try { settings = await storage.getSettings(); } catch (e) { /* negeren */ }
        await refresh();
      } catch (e) {
        say('Terugzetten mislukt: ' + ((e && e.message) || e));
      } finally {
        storage.setProgress(null);
        setBusy(false);
      }
    }

    function section(label, items, open, render) {
      if (!items || !items.length) return null;
      return h('details', { class: 'br-sec', open: !!open },
        h('summary', {}, label + ' (' + items.length + ')'),
        h('ul', {}, items.map((x) => h('li', {}, render ? render(x) : String(x)))));
    }

    function showReport(r) {
      if (!r) return;
      reportEl.replaceChildren();
      const kids = [h('h3', {}, 'Resultaat terugzetten' + (r.name ? ': ' + r.name : ''))];
      if (r.error) {
        kids.push(h('p', { class: 'br-error' }, r.error));
      } else {
        if (r.createdAt) kids.push(h('p', { class: 'set-help' }, 'Backup gemaakt op ' + fmtDate(r.createdAt) + '.'));
        const total = ['added', 'merged', 'unchanged', 'unmatched', 'failed'].reduce((n, k) => n + (r[k] || []).length, 0);
        if (!total) kids.push(h('p', { class: 'set-help' }, 'De backup bevatte geen stukken.'));
        kids.push(
          section('Waarschuwingen', r.warnings, true, (w) => [h('strong', {}, w.title), ': ', w.text]),
          section('Mislukt', r.failed, true, (f) => [h('strong', {}, f.title), ': ', f.reason]),
          section('Toegevoegd', r.added, (r.added || []).length <= 10),
          section('Samengevoegd', r.merged, (r.merged || []).length <= 10),
          section('Wacht op partituur', r.unmatched, true),
          section('Ongewijzigd', r.unchanged, false));
        if ((r.unmatched || []).length) {
          kids.push(h('p', { class: 'set-help' }, 'Aantekeningen die op een partituur wachten, worden vanzelf gekoppeld zodra je dat stuk importeert.'));
        }
        if ((r.concerts || []).length) kids.push(h('p', { class: 'set-help' }, 'Concerten bijgewerkt: ' + r.concerts.join(', ') + '.'));
        if ((r.settings || []).length) kids.push(h('p', { class: 'set-help' }, 'Instellingen overgenomen uit de backup.'));
      }
      reportEl.append(...kids.filter(Boolean));
    }

    backupPanel = { showReport };

    return h('div', { class: 'set-group backup' },
      h('span', { class: 'set-title' }, 'Backup'),
      h('p', { class: 'set-help' }, 'Sla je aantekeningen op als bestand, bijvoorbeeld in Google Drive, en zet ze terug op dit of een ander apparaat. Terugzetten voegt samen: werk op dit apparaat gaat niet verloren.'),
      h('label', { class: 'switch' }, h('span', {}, 'Inclusief partituren'), incl),
      help,
      h('div', { class: 'backup-actions' }, makeBtn, restoreBtn),
      lastLine,
      status,
      reportEl);
  }

  // ----- automatisch synchroniseren (één vast bestand, bv. in Google Drive) -----

  // Het automatische synchroniseren zelf regelt app.js (ook tijdens het lezen van een stuk);
  // hier alleen de knoppen in de instellingen en het verversen van het overzicht.

  /** Verwerkt het resultaat van een synchronisatie in het overzicht. */
  async function synced(r, opts) {
    if (destroyed || !r) return r;
    if (r.changed) {
      try { settings = await storage.getSettings(); } catch (e) { /* negeren */ }
      await refresh();
      const rep = r.report || {};
      const n = (rep.added || []).length + (rep.merged || []).length;
      toast('Gesynchroniseerd: ' + (n === 1 ? '1 stuk bijgewerkt.' : n + ' stukken bijgewerkt.'));
    } else if (r.error && !(opts && opts.quiet)) {
      toast('Synchroniseren mislukt: ' + r.error);
    }
    return r;
  }
  async function autoSync(opts) {
    if (destroyed || !driveSync.available || !driveSync.status().set) return null;
    return synced(await driveSync.run(opts), opts);
  }

  function buildSyncGroup() {
    if (!driveSync.available) {
      return h('div', { class: 'set-group backup' },
        h('span', { class: 'set-title' }, 'Automatisch synchroniseren'),
        h('p', { class: 'set-help' }, 'Automatisch synchroniseren via een vast bestand kan alleen in de Android-app.'));
    }
    const info = h('p', { class: 'set-help' });
    const status = h('p', { class: 'backup-status', role: 'status', 'aria-live': 'polite' });
    const actions = h('div', { class: 'backup-actions' });
    const say = (t) => { status.textContent = t || ''; status.hidden = !t; };
    say('');
    let busy = false;

    const draw = () => {
      const st = driveSync.status();
      if (!st.set) {
        info.textContent = 'Nog geen synchronisatiebestand gekozen.';
        actions.replaceChildren(
          h('button', { class: 'btn btn-primary', disabled: busy, onClick: () => choose('new') }, 'Nieuw bestand maken'),
          h('button', { class: 'btn', disabled: busy, onClick: () => choose('open') }, 'Bestaand bestand kiezen'));
        return;
      }
      let t = 'Bestand: ' + (st.name || 'onbekend') + '.';
      if (st.lost) t += ' De toegang is vervallen; kies het bestand opnieuw.';
      else if (st.lastAt) t += ' Laatst gesynchroniseerd: ' + fmtDate(st.lastAt) + '.';
      else t += ' Nog niet gesynchroniseerd.';
      if (st.error && !st.lost) t += ' Laatste fout: ' + st.error;
      info.textContent = t;
      actions.replaceChildren(
        h('button', { class: 'btn btn-primary', disabled: busy || st.lost, onClick: () => syncNow() }, 'Nu synchroniseren'),
        h('button', { class: 'btn', disabled: busy, onClick: () => choose('open') }, 'Ander bestand'),
        h('button', { class: 'btn', disabled: busy, onClick: stop }, 'Stoppen'));
    };

    async function syncNow() {
      if (busy) return;
      busy = true;
      draw();
      const off = driveSync.subscribe((s) => { if (s.busy) say(s.text); });
      try {
        const r = await autoSync({ force: true, quiet: true });
        if (!r) say('');
        else if (r.error) say('Synchroniseren mislukt: ' + r.error);
        else {
          const rep = r.report || {};
          const n = (rep.added || []).length + (rep.merged || []).length;
          say('Gesynchroniseerd' + (r.bytes ? ' (' + fmtSize(r.bytes) + ')' : '') + '. ' +
            (n ? n + (n === 1 ? ' stuk' : ' stukken') + ' bijgewerkt vanaf het bestand.' : 'Niets nieuws in het bestand.'));
        }
      } finally {
        off();
        busy = false;
        draw();
      }
    }

    async function choose(mode) {
      if (busy) return;
      say(mode === 'new' ? 'Kies waar het bestand moet komen…' : 'Kies het synchronisatiebestand (.koorblad)…');
      const r = await driveSync.pick(mode);
      if (r && r.ok) {
        say('');
        draw();
        await syncNow();
      } else if (r && r.cancelled) {
        say('');
      } else {
        say('Kiezen mislukt: ' + ((r && r.error) || 'onbekende fout'));
      }
    }

    function stop() {
      if (busy) return;
      driveSync.forget();
      say('Synchroniseren is gestopt. Het bestand zelf blijft staan.');
      draw();
    }

    draw();
    return h('div', { class: 'set-group backup' },
      h('span', { class: 'set-title' }, 'Automatisch synchroniseren'),
      h('p', { class: 'set-help' }, 'Wijs één keer een bestand aan, bijvoorbeeld in Google Drive. Koormap leest het bij het openen en werkt het bij na wijzigingen. Kies op een tweede apparaat hetzelfde bestand met "Bestaand bestand kiezen". Samenvoegen gooit geen werk weg.'),
      info,
      actions,
      status);
  }

  // ----- start -----
  const unsub = storage.onImported(async () => {
    await refresh();
    reportImport();
  });

  storage.getSettings().then((s) => {
    settings = s;
    if (['title', 'composer', 'recent'].includes(s.sortBy)) sortBy = s.sortBy;
    sortSel.value = sortBy;
    render();
  }).catch(() => {});
  refresh();
  // Het partituurscherm bewaart bij het sluiten nog de laatste plek; kort daarna
  // nog eens lezen zodat "maat …" in het overzicht klopt.
  setTimeout(() => { if (!destroyed) refresh(); }, 500);

  return {
    /** app.js meldt hier het resultaat van een automatische synchronisatie. */
    synced(r) { return synced(r, { quiet: true }); },
    unmount() {
      destroyed = true;
      unsub();
      clearTimeout(toastTimer);
      for (const c of Array.from(closers)) c();
      root.replaceChildren();
    },
  };
}
