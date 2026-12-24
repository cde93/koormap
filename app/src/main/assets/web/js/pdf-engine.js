// pdf-engine.js — PDF-weergave voor Koormap met dezelfde interface als engine.js.
//
// Een PDF kent geen maten. Elke pagina geldt daarom als één "maat" met één "balk":
//   measures: [{ index: page - 1, n: String(page), x: 0, y: 0, w, h,
//                staves: [{ n: 1, top: 0, bottom: staffHeight }] }]
// met staffHeight = paginabreedte / 50. Aantekeningen (ink.js, symbols.js) worden zo
// verankerd aan de pagina en schalen gelijkmatig mee met de zoom.
//
// Coördinaten zijn CSS-pixels ten opzichte van de linkerbovenhoek van `stage`.
// Gebruikt pdf.js 4.10 (vendor/pdfjs, legacy build), zonder netwerk.

const MAX_CANVAS_PIXELS = 16 * 1024 * 1024; // ongeveer 16 megapixel
const MAX_DPR = 3;
const STAFF_DIVISOR = 35;

let pdfjsPromise = null;

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('../vendor/pdfjs/pdf.min.mjs').then((pdfjs) => {
      try {
        pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
      } catch (e) {
        console.warn('[pdf-engine] workerSrc instellen mislukt', e);
      }
      return pdfjs;
    });
    pdfjsPromise.catch(() => { pdfjsPromise = null; });
  }
  return pdfjsPromise;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function firstNumber(s) {
  if (s == null) return null;
  const m = String(s).match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}

function isCancel(e) {
  return !!e && (e.name === 'RenderingCancelledException' || e.name === 'AbortException');
}

function friendlyLoadError(e) {
  const name = e && e.name;
  if (name === 'PasswordException') {
    return new Error('Deze PDF is beveiligd met een wachtwoord en kan niet geopend worden.');
  }
  if (name === 'InvalidPDFException' || name === 'FormatError') {
    return new Error('Dit bestand is geen geldige PDF of is beschadigd.');
  }
  if (name === 'MissingPDFException') {
    return new Error('De PDF is niet gevonden of leeg.');
  }
  const msg = e && e.message ? String(e.message) : String(e || '');
  return new Error('De PDF kon niet gelezen worden' + (msg ? ': ' + msg.slice(0, 200) : '.'));
}

function releaseCanvas(c) {
  if (!c) return;
  try {
    // Geeft het geheugen van het canvas direct vrij (belangrijk op tablets).
    c.width = 0;
    c.height = 0;
  } catch (e) { /* negeren */ }
  if (c.parentNode) c.parentNode.removeChild(c);
}

class PdfEngine {
  constructor(stage, pdfjs) {
    this.kind = 'pdf';
    this.stage = stage;
    this.pdfjs = pdfjs;
    this.svg = null;
    this._listeners = new Map();
    this._layout = {
      width: Math.max(200, stage.clientWidth || 800),
      height: Math.max(200, stage.clientHeight || 1000),
      zoom: 1,
    };
    this._doc = null;
    this._loadingTask = null;
    this._loaded = false;
    this._destroyed = false;
    this._pageCount = 0;
    this._page = 1;
    this._pages = new Map();     // paginanummer -> PDFPageProxy
    this._pagePromises = new Map(); // paginanummer -> Promise<PDFPageProxy>
    this._baseSize = new Map();  // paginanummer -> { w, h } in pt bij scale 1
    this._lastSize = null;       // laatst bekende { w, h } bij scale 1 (terugval)
    this._geom = null;
    this._seq = 0;               // volgnummer van de laatste renderopdracht
    this._task = null;           // lopende RenderTask
    this._pendingCanvas = null;  // canvas waarop nu gerenderd wordt
    this._canvas = null;         // zichtbaar canvas

    this.pageEl = document.createElement('div');
    this.pageEl.className = 'score-page pdf-page';
    this.pageEl.style.background = '#ffffff';
    stage.appendChild(this.pageEl);
  }

  get pageCount() { return this._pageCount; }
  get page() { return this._page; }

  on(event, cb) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(cb);
  }

  off(event, cb) {
    const set = this._listeners.get(event);
    if (set) set.delete(cb);
  }

  _emit(event, data) {
    const set = this._listeners.get(event);
    if (!set) return;
    for (const cb of Array.from(set)) {
      try { cb(data); } catch (e) { console.error('[pdf-engine] fout in ' + event + '-handler', e); }
    }
  }

  // ---- laden ---------------------------------------------------------------

  async load(bytes) {
    if (this._destroyed) return;
    let data = null;
    if (bytes instanceof Uint8Array) data = bytes;
    else if (bytes instanceof ArrayBuffer) data = new Uint8Array(bytes);
    else if (bytes && bytes.buffer instanceof ArrayBuffer) data = new Uint8Array(bytes.buffer, bytes.byteOffset || 0, bytes.byteLength || 0);
    if (!data || !data.length) throw new Error('Leeg bestand.');

    this._reset();

    // pdf.js mag de buffer naar de worker overdragen; geef een kopie mee zodat de
    // aanroeper zijn eigen array houdt.
    const copy = data.slice();
    let doc;
    try {
      const task = this.pdfjs.getDocument({
        data: copy,
        isEvalSupported: false,
        enableXfa: false,
        verbosity: 0,
      });
      this._loadingTask = task;
      doc = await task.promise;
    } catch (e) {
      this._loadingTask = null;
      if (this._destroyed) return;
      throw friendlyLoadError(e);
    }
    this._loadingTask = null;
    if (this._destroyed) {
      try { doc.destroy(); } catch (e) { /* negeren */ }
      return;
    }
    const count = Number(doc.numPages) || 0;
    if (count < 1) {
      try { doc.destroy(); } catch (e) { /* negeren */ }
      throw new Error('Deze PDF bevat geen pagina’s.');
    }
    this._doc = doc;
    this._pageCount = count;
    this._page = 1;
    try {
      await this._getPage(1);
    } catch (e) {
      this._doc = null;
      this._pageCount = 0;
      try { doc.destroy(); } catch (err) { /* negeren */ }
      throw friendlyLoadError(e);
    }
    if (this._destroyed) return;
    this._loaded = true;
    this._geom = null;
    this._applyStageSize();
    this._emit('layout', { pageCount: this._pageCount, page: this._page });
  }

  _reset() {
    this._cancelRender();
    this._loaded = false;
    this._geom = null;
    this._pages.clear();
    this._pagePromises.clear();
    this._baseSize.clear();
    this._lastSize = null;
    this._pageCount = 0;
    this._page = 1;
    if (this._loadingTask) {
      try { this._loadingTask.destroy(); } catch (e) { /* negeren */ }
      this._loadingTask = null;
    }
    if (this._doc) {
      try { this._doc.destroy(); } catch (e) { /* negeren */ }
      this._doc = null;
    }
    releaseCanvas(this._canvas);
    this._canvas = null;
  }

  _getPage(n) {
    if (this._pages.has(n)) return Promise.resolve(this._pages.get(n));
    if (this._pagePromises.has(n)) return this._pagePromises.get(n);
    const doc = this._doc;
    if (!doc) return Promise.reject(new Error('Geen PDF geladen.'));
    const p = doc.getPage(n).then((page) => {
      if (doc !== this._doc) return page;
      this._pages.set(n, page);
      const vp = page.getViewport({ scale: 1 });
      const size = { w: vp.width, h: vp.height };
      if (size.w > 0 && size.h > 0) {
        this._baseSize.set(n, size);
        this._lastSize = size;
      }
      return page;
    });
    this._pagePromises.set(n, p);
    p.catch(() => { if (this._pagePromises.get(n) === p) this._pagePromises.delete(n); });
    return p;
  }

  // ---- maten en schaal -----------------------------------------------------

  _sizeAtScale1(n) {
    return this._baseSize.get(n) || this._lastSize || { w: 595, h: 842 }; // A4 als noodgeval
  }

  // CSS-schaal (CSS-px per pt) voor pagina n: zoom 1 = hele pagina past in width × height.
  _cssScale(n) {
    const { width, height, zoom } = this._layout;
    const s = this._sizeAtScale1(n);
    const fit = Math.min(width / s.w, height / s.h);
    return (fit > 0 && Number.isFinite(fit) ? fit : 1) * (zoom || 1);
  }

  _cssSize(n) {
    const s = this._sizeAtScale1(n);
    const k = this._cssScale(n);
    return { w: Math.max(1, Math.floor(s.w * k)), h: Math.max(1, Math.floor(s.h * k)) };
  }

  _applyStageSize() {
    if (!this._loaded && !this._pageCount) return;
    const { w, h } = this._cssSize(this._page);
    this.stage.style.width = w + 'px';
    this.stage.style.height = h + 'px';
    this.pageEl.style.width = w + 'px';
    this.pageEl.style.height = h + 'px';
  }

  setLayout(layout) {
    const l = Object.assign({}, this._layout, layout || {});
    l.width = Math.max(100, Number(l.width) || this._layout.width);
    l.height = Math.max(100, Number(l.height) || this._layout.height);
    l.zoom = clamp(Number(l.zoom) || 1, 0.25, 6);
    this._layout = l;
    if (!this._loaded || this._destroyed) return;
    this._geom = null;
    this._applyStageSize();
    this._render(this._page);
    this._emit('layout', { pageCount: this._pageCount, page: this._page });
  }

  pageOfMeasure(index) {
    if (!this._pageCount) return 1;
    const i = Math.round(Number(index) || 0);
    return clamp(i + 1, 1, this._pageCount);
  }

  measureNumberRange() {
    if (!this._loaded || !this._pageCount) return null;
    return { first: 1, last: this._pageCount };
  }

  indexOfMeasureNumber(v) {
    if (!this._loaded || !this._pageCount) return -1;
    const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : firstNumber(v);
    if (n == null) return -1;
    return clamp(n - 1, 0, this._pageCount - 1);
  }

  getParts() { return []; }

  // ---- weergeven -----------------------------------------------------------

  showPage(n) {
    if (!this._loaded || this._destroyed) return;
    const page = clamp(Math.round(Number(n) || 1), 1, Math.max(1, this._pageCount));
    this._page = page;
    this._geom = null;
    this._applyStageSize();
    this._render(page);
  }

  _cancelRender() {
    this._seq++;
    if (this._task) {
      try { this._task.cancel(); } catch (e) { /* negeren */ }
      this._task = null;
    }
    if (this._pendingCanvas) {
      releaseCanvas(this._pendingCanvas);
      this._pendingCanvas = null;
    }
  }

  // Rendert pagina n op een nieuw canvas en wisselt pas als het klaar is. Een eerdere
  // render wordt geannuleerd; zo wordt er nooit tegelijk op één canvas getekend.
  _render(n) {
    this._cancelRender();
    const seq = this._seq;
    (async () => {
      let page;
      try {
        page = await this._getPage(n);
      } catch (e) {
        if (seq === this._seq && !this._destroyed) console.error('[pdf-engine] pagina ophalen mislukt', e);
        return;
      }
      if (seq !== this._seq || this._destroyed) return;

      // Paginamaat kan nu pas bekend zijn: stage en geometrie bijwerken.
      this._geom = null;
      this._applyStageSize();

      const css = this._cssSize(n);
      const cssScale = this._cssScale(n);
      let dpr = clamp(Number(window.devicePixelRatio) || 1, 1, MAX_DPR);
      if (css.w * css.h * dpr * dpr > MAX_CANVAS_PIXELS) {
        dpr = Math.sqrt(MAX_CANVAS_PIXELS / (css.w * css.h));
      }
      const viewport = page.getViewport({ scale: cssScale * dpr });

      const canvas = document.createElement('canvas');
      canvas.className = 'pdf-canvas';
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      canvas.style.display = 'block';
      canvas.style.width = css.w + 'px';
      canvas.style.height = css.h + 'px';
      canvas.style.background = '#ffffff';
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) {
        console.error('[pdf-engine] geen 2d-context');
        return;
      }
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      this._pendingCanvas = canvas;

      let task;
      try {
        task = page.render({ canvasContext: ctx, viewport, background: '#ffffff' });
      } catch (e) {
        if (this._pendingCanvas === canvas) this._pendingCanvas = null;
        releaseCanvas(canvas);
        console.error('[pdf-engine] render starten mislukt', e);
        return;
      }
      this._task = task;
      try {
        await task.promise;
      } catch (e) {
        if (this._task === task) this._task = null;
        if (this._pendingCanvas === canvas) this._pendingCanvas = null;
        releaseCanvas(canvas);
        if (!isCancel(e) && seq === this._seq && !this._destroyed) {
          console.error('[pdf-engine] render mislukt', e);
        }
        return;
      }
      if (this._task === task) this._task = null;
      if (seq !== this._seq || this._destroyed) {
        if (this._pendingCanvas === canvas) this._pendingCanvas = null;
        releaseCanvas(canvas);
        return;
      }
      this._pendingCanvas = null;
      const old = this._canvas;
      this._canvas = canvas;
      this.pageEl.replaceChildren(canvas);
      if (old && old !== canvas) releaseCanvas(old);
      this._geom = null;
      this._applyStageSize();
      this._emit('pagerendered', this.getGeometry());
      this._prefetch(n);
    })().catch((e) => console.error('[pdf-engine]', e));
  }

  // Haalt de buurpagina's alvast op (alleen het pagina-object, niet renderen).
  _prefetch(n) {
    for (const k of [n + 1, n - 1]) {
      if (k >= 1 && k <= this._pageCount && !this._pages.has(k)) {
        this._getPage(k).catch(() => {});
      }
    }
  }

  getGeometry() {
    if (this._geom) return this._geom;
    if (!this._loaded || !this._pageCount) {
      return { page: this._page, staffHeight: 0, measures: [] };
    }
    const n = this._page;
    const { w, h } = this._cssSize(n);
    const staffHeight = w / STAFF_DIVISOR;
    this._geom = {
      page: n,
      staffHeight,
      measures: [{
        index: n - 1,
        n: String(n),
        x: 0,
        y: 0,
        w,
        h,
        staves: [{ n: 1, top: 0, bottom: staffHeight }],
      }],
    };
    return this._geom;
  }

  invalidateGeometry() {
    this._geom = null;
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._listeners.clear();
    this._reset();
    if (this.pageEl && this.pageEl.parentNode) this.pageEl.parentNode.removeChild(this.pageEl);
    this.svg = null;
  }
}

export async function createPdfEngine(stage) {
  if (!stage) throw new Error('createPdfEngine: geen stage-element');
  let pdfjs;
  try {
    pdfjs = await loadPdfjs();
  } catch (e) {
    throw new Error('PDF-ondersteuning kon niet geladen worden (vendor/pdfjs ontbreekt?).');
  }
  return new PdfEngine(stage, pdfjs);
}
