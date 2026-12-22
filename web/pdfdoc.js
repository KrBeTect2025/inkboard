'use strict';

// PDFs on the board: their pages laid out top to bottom like Evince's
// continuous view, drawn sharp at any zoom, and Ctrl+S writing what's on a
// page into the file. Loaded before app.js; everything here runs on demand,
// so it may use app.js's globals (state, files, toast, ...).

// World units per PDF point: at 100% a page shows at its printed size (96 dpi).
const PT = 4 / 3;
const PAGE_GAP = 32;
const PDF_BACKGROUND = '#e9ecef';
// A whole page is drawn into one bitmap up to this many pixels; zoomed in
// further, the part on screen gets a sharp bitmap of its own.
const MAX_PAGE_PIXELS = 8e6;
// How long the view has to rest before pages are drawn again at the new zoom.
const SETTLE_MS = 140;
// The board inside a saved PDF (JSON, in the catalog) and the marks on its
// pages (content streams and resources), so Inkboard can find and replace them.
const BOARD_KEY = 'InkboardBoard';
const LAYER_KEY = 'InkboardLayer';
const RESOURCE_PREFIX = 'Inkb';

let pdfjsLoading = null;
function loadPdfjs() {
  if (!pdfjsLoading) {
    pdfjsLoading = import('./vendor/pdfjs/pdf.min.mjs').then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/pdf.worker.min.mjs';
      return lib;
    });
  }
  return pdfjsLoading;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`couldn't load ${src}`));
    document.head.append(s);
  });
}

let pdfLibLoading = null;
function loadPdfLib() {
  if (!pdfLibLoading) {
    pdfLibLoading = Promise.all([
      loadScript('vendor/pdf-lib/pdf-lib.min.js'),
      loadScript('vendor/fontkit/fontkit.umd.min.js'),
    ]).then(() => window.PDFLib);
  }
  return pdfLibLoading;
}

const reason = (e) => {
  if (e && e.name === 'PasswordException') return "it's locked with a password, which Inkboard can't open yet";
  if (e && /password/i.test(e.message || '')) return "it's locked with a password, which Inkboard can't open yet";
  // Messages end in a full stop of their own where they're shown.
  return ((e && e.message) || String(e)).replace(/\.+$/, '');
};

async function readDocument(docId) {
  const res = await fetch(`doc/${docId}`);
  const error = res.headers.get('X-Inkboard-Error');
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (error) throw new Error(decodeURIComponent(error));
  if (!bytes.length) throw new Error('the file is empty');
  return bytes;
}

// Whether the raw file mentions a name, without parsing it. Inkboard saves
// without object streams, so its own names are always there in plain text.
function mentions(bytes, word) {
  const first = word.charCodeAt(0);
  const n = word.length;
  outer: for (let i = bytes.indexOf(first); i !== -1 && i <= bytes.length - n; i = bytes.indexOf(first, i + 1)) {
    for (let j = 1; j < n; j++) {
      if (bytes[i + j] !== word.charCodeAt(j)) continue outer;
    }
    return true;
  }
  return false;
}

/* ---------- opening ---------- */

// Fills a PDF tab: its pages, and what was written on it the last time it was saved.
async function loadPdfTab(tab) {
  const bytes = await readDocument(tab.docId);
  let data = bytes;
  let board = null;
  if (mentions(bytes, `/${BOARD_KEY}`) || mentions(bytes, `/${LAYER_KEY}`)) {
    // Saved by Inkboard: the writing comes back as editable ink and text, and
    // pdf.js gets the pages without it, or everything would show twice.
    const lib = await loadPdfLib();
    const doc = await lib.PDFDocument.load(bytes, { password: '', updateMetadata: false, throwOnInvalidObject: false });
    board = readBoard(lib, doc);
    stripInkboard(lib, doc);
    data = await doc.save({ useObjectStreams: false });
  }

  const pdfjs = await loadPdfjs();
  const pdf = await pdfjs.getDocument({
    data,
    cMapUrl: 'vendor/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: 'vendor/pdfjs/standard_fonts/',
    wasmUrl: 'vendor/pdfjs/wasm/',
    iccUrl: 'vendor/pdfjs/iccs/',
    isEvalSupported: false,
    enableXfa: false,
  }).promise;

  const proxies = await Promise.all(Array.from({ length: pdf.numPages }, (_, i) => pdf.getPage(i + 1)));
  let y = 0;
  const pages = proxies.map((page, index) => {
    const vp = page.getViewport({ scale: 1 });
    const p = { index, page, transform: vp.transform, x: -(vp.width * PT) / 2, y, w: vp.width * PT, h: vp.height * PT, full: null, tile: null };
    y += p.h + PAGE_GAP;
    return p;
  });
  return { pdf, pages, board };
}

function readBoard(lib, doc) {
  const stream = doc.catalog.lookup(lib.PDFName.of(BOARD_KEY));
  if (!(stream instanceof lib.PDFStream)) return null;
  try {
    const json = new TextDecoder().decode(lib.decodePDFRawStream(stream).decode());
    const board = JSON.parse(json);
    return board && Array.isArray(board.elements) ? board : null;
  } catch {
    return null;
  }
}

// The view a PDF opens at: the first page at the top, at its printed size,
// or smaller when the window is too narrow for it.
function initialPdfView(pages) {
  const widest = Math.max(...pages.map((p) => p.w));
  const zoom = clamp(Math.min(1, (W - 64) / widest), MIN_ZOOM, MAX_ZOOM);
  const top = boardTop() + 72;
  return { x: W / 2, y: top - pages[0].y * zoom, zoom };
}

function closePdf(tab) {
  if (!tab.pdf) return;
  for (const p of tab.pdf.pages) dropBitmaps(p);
  tab.pdf.pdf.loadingTask.destroy();
  tab.pdf = null;
}

/* ---------- drawing pages ---------- */

const pageQueue = { busy: false, timer: null };
let lastZoom = 0;
let zoomChangedAt = 0;

function dropBitmaps(p) {
  for (const key of ['full', 'tile']) {
    if (p[key]) {
      p[key].canvas.width = 0;
      p[key].canvas.height = 0;
      p[key] = null;
    }
  }
}

// Device pixels per world unit to draw at, in steps of √2 so small zooms
// don't redraw anything.
const stepUp = (res) => 2 ** (Math.ceil(Math.log2(res) * 2 - 1e-9) / 2);

function pageIsVisible(p, v) {
  return p.y <= v.y + v.h && p.y + p.h >= v.y && p.x <= v.x + v.w && p.x + p.w >= v.x;
}

// The index of the page being read: the one nearest the middle of the window,
// or the last one once its end is in sight, however short it is.
function pageInView(v) {
  const { pages } = current.pdf;
  const last = pages[pages.length - 1];
  if (last.y + last.h <= v.y + v.h && pages[0].y < v.y) return pages.length - 1;
  const middle = v.y + v.h / 2;
  const away = (p) => Math.max(p.y - middle, middle - (p.y + p.h), 0);
  return pages.reduce((best, p, i) => (away(p) < away(pages[best]) ? i : best), 0);
}

// Paper, then the best bitmap there is of each visible page, and asks for a
// better one where it's blurry.
function drawPages(c, visible) {
  const { pages } = current.pdf;
  const dark = document.documentElement.dataset.theme === 'dark';
  if (state.view.zoom !== lastZoom) {
    lastZoom = state.view.zoom;
    zoomChangedAt = performance.now();
  }
  for (const p of pages) {
    if (!pageIsVisible(p, visible)) continue;
    c.save();
    c.shadowColor = 'rgba(0, 0, 0, 0.16)';
    c.shadowBlur = 6 * dpr;
    c.shadowOffsetY = 1 * dpr;
    c.fillStyle = '#ffffff';
    c.fillRect(p.x, p.y, p.w, p.h);
    c.restore();
    c.save();
    // Pages are shown as they are in dark mode, like pictures (the board is inverted).
    if (dark) c.filter = IMAGE_INVERT_FILTER;
    c.imageSmoothingQuality = 'high';
    if (p.full) c.drawImage(p.full.canvas, p.x, p.y, p.w, p.h);
    const t = p.tile;
    if (t && t.res > (p.full ? p.full.res : 0)) c.drawImage(t.canvas, t.x, t.y, t.w, t.h);
    c.restore();
  }
  schedulePageWork();
}

function schedulePageWork() {
  if (pageQueue.timer) return;
  pageQueue.timer = setTimeout(() => {
    pageQueue.timer = null;
    pumpPages();
  }, 0);
}

// The next bitmap worth drawing: visible pages first, nearest the middle of
// the screen first; whole pages before close-ups.
function nextPageJob() {
  if (!current.pdf) return null;
  const { zoom } = state.view;
  const settled = performance.now() - zoomChangedAt >= SETTLE_MS;
  const tl = toWorld(0, boardTop());
  const visible = { x: tl.x, y: tl.y, w: W / zoom, h: (H - boardTop()) / zoom };
  const middle = visible.y + visible.h / 2;
  const want = stepUp(zoom * dpr);
  const shown = current.pdf.pages
    .filter((p) => pageIsVisible(p, visible))
    .sort((a, b) => Math.abs(a.y + a.h / 2 - middle) - Math.abs(b.y + b.h / 2 - middle));
  for (const p of shown) {
    const cap = Math.sqrt(MAX_PAGE_PIXELS / (p.w * p.h));
    const fullRes = Math.min(want, cap);
    // A blurry page is redrawn once the zoom has settled; a missing one at once.
    if (!p.full || (settled && p.full.res < fullRes * 0.99)) return { p, kind: 'full', res: fullRes };
  }
  if (!settled) {
    setTimeout(schedulePageWork, SETTLE_MS);
    return null;
  }
  for (const p of shown) {
    const cap = Math.sqrt(MAX_PAGE_PIXELS / (p.w * p.h));
    if (want <= cap * 1.01) continue;
    const t = p.tile;
    const area = {
      x: Math.max(p.x, visible.x),
      y: Math.max(p.y, visible.y),
      w: Math.min(p.x + p.w, visible.x + visible.w) - Math.max(p.x, visible.x),
      h: Math.min(p.y + p.h, visible.y + visible.h) - Math.max(p.y, visible.y),
    };
    const covered = t && t.res === want && area.x >= t.x && area.y >= t.y && area.x + area.w <= t.x + t.w && area.y + area.h <= t.y + t.h;
    if (!covered) {
      // A margin around what's on screen, so a little panning stays sharp.
      const mx = area.w * 0.25;
      const my = area.h * 0.25;
      const x = Math.max(p.x, area.x - mx);
      const y = Math.max(p.y, area.y - my);
      return { p, kind: 'tile', res: want, x, y, w: Math.min(p.x + p.w, area.x + area.w + mx) - x, h: Math.min(p.y + p.h, area.y + area.h + my) - y };
    }
  }
  return null;
}

async function pumpPages() {
  if (pageQueue.busy) return;
  const job = nextPageJob();
  if (!job) return forgetFarPages();
  pageQueue.busy = true;
  const tab = current;
  try {
    await renderPageJob(job);
  } catch (e) {
    if (!e || e.name !== 'RenderingCancelledException') console.warn('page render failed', e);
  } finally {
    pageQueue.busy = false;
  }
  if (tab === current) render();
  schedulePageWork();
}

async function renderPageJob(job) {
  const { p } = job;
  // pdf.js measures in points; the bitmap has `res` pixels per world unit.
  const scale = job.res * PT;
  const canvas = document.createElement('canvas');
  let viewport;
  if (job.kind === 'full') {
    viewport = p.page.getViewport({ scale });
    canvas.width = Math.max(1, Math.round(p.w * job.res));
    canvas.height = Math.max(1, Math.round(p.h * job.res));
  } else {
    viewport = p.page.getViewport({ scale, offsetX: -(job.x - p.x) * job.res, offsetY: -(job.y - p.y) * job.res });
    canvas.width = Math.max(1, Math.ceil(job.w * job.res));
    canvas.height = Math.max(1, Math.ceil(job.h * job.res));
  }
  await p.page.render({ canvas, viewport }).promise;
  const old = p[job.kind];
  if (old) {
    old.canvas.width = 0;
    old.canvas.height = 0;
  }
  p[job.kind] = job.kind === 'full'
    ? { canvas, res: job.res }
    : { canvas, res: job.res, x: job.x, y: job.y, w: job.w, h: job.h };
}

// Bitmaps of pages well away from the screen go, and so do every other tab's.
function forgetFarPages() {
  for (const tab of tabs) {
    if (!tab.pdf) continue;
    if (tab !== current) {
      for (const p of tab.pdf.pages) dropBitmaps(p);
      continue;
    }
    const { zoom } = state.view;
    const tl = toWorld(0, 0);
    const near = { x: tl.x - W / zoom, y: tl.y - 2 * H / zoom, w: 3 * W / zoom, h: 5 * H / zoom };
    for (const p of tab.pdf.pages) {
      if (!pageIsVisible(p, near)) dropBitmaps(p);
      else if (p.tile && !pageIsVisible(p, { x: tl.x, y: tl.y, w: W / zoom, h: H / zoom })) {
        p.tile.canvas.width = 0;
        p.tile = null;
      }
    }
  }
}

/* ---------- saving ---------- */

// Ctrl+S: the writing on each page goes into the PDF as part of that page,
// so every viewer shows it, and the whole board goes in beside it, so
// Inkboard opens it again as ink and text you can still change. What's
// off the pages is kept only in the board.
async function savePdfTab(tab) {
  if (!tab.pdf || tab.saving) return;
  const snap = JSON.stringify(tab === current ? state.elements : tab.elements);
  if (snap === tab.savedSnap) return toast('Nothing new to save.');
  tab.saving = true;
  showStatus('Saving...');
  try {
    const lib = await loadPdfLib();
    // The file as it is on disk now, so changes made to it elsewhere stay.
    const doc = await lib.PDFDocument.load(await readDocument(tab.docId), { password: '', updateMetadata: false, throwOnInvalidObject: false });
    doc.registerFontkit(window.fontkit);
    stripInkboard(lib, doc);
    const elements = JSON.parse(snap);
    await drawLayer(lib, doc, tab, elements);
    writeBoard(lib, doc, tab, elements);
    collectGarbage(lib, doc);
    const bytes = await doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false });
    const res = await fetch(`doc/${tab.docId}?size=${bytes.length}`, { method: 'POST', body: bytes });
    const answer = await res.json();
    if (answer.error) throw new Error(answer.error);
    tab.savedSnap = snap;
    updateDirty(tab);
    toast(`Saved ${tab.name}.`);
  } catch (e) {
    toast(`Couldn't save ${tab.name}: ${reason(e)}.`);
  } finally {
    tab.saving = false;
    hideStatus('Saving...');
  }
}

function writeBoard(lib, doc, tab, elements) {
  const used = new Set(elements.filter((el) => el.type === 'image').map((el) => el.fileId));
  const pictures = {};
  for (const id of used) {
    const file = tab === current ? files.get(id) : tab.files.get(id);
    if (file) pictures[id] = file.src;
  }
  const json = JSON.stringify({ v: 1, elements, files: pictures, pages: tab.pdf.pages.map((p) => [round2(p.w), round2(p.h)]) });
  const stream = doc.context.flateStream(new TextEncoder().encode(json));
  doc.catalog.set(lib.PDFName.of(BOARD_KEY), doc.context.register(stream));
}

// Takes out everything an earlier save put in.
function stripInkboard(lib, doc) {
  const { PDFName, PDFArray, PDFDict, PDFStream } = lib;
  doc.catalog.delete(PDFName.of(BOARD_KEY));
  const marker = PDFName.of(LAYER_KEY);
  for (const page of doc.getPages()) {
    const node = page.node;
    const contents = node.Contents();
    if (contents instanceof PDFArray) {
      const keep = contents.asArray().filter((ref) => {
        const s = doc.context.lookup(ref);
        return !(s instanceof PDFStream && s.dict.get(marker));
      });
      if (keep.length !== contents.size()) node.set(PDFName.of('Contents'), doc.context.obj(keep));
    }
    const resources = node.Resources();
    if (!(resources instanceof PDFDict)) continue;
    for (const kind of ['Font', 'XObject']) {
      const dict = resources.lookup(PDFName.of(kind));
      if (!(dict instanceof PDFDict)) continue;
      for (const key of dict.keys()) {
        if (key.toString().startsWith(`/${RESOURCE_PREFIX}`)) dict.delete(key);
      }
    }
  }
}

// pdf-lib writes every object it holds, used or not; without this, each save
// would carry all the old layers along.
function collectGarbage(lib, doc) {
  const { PDFRef, PDFDict, PDFArray, PDFStream } = lib;
  const ctx = doc.context;
  const reached = new Set();
  const todo = [ctx.trailerInfo.Root, ctx.trailerInfo.Info].filter(Boolean);
  while (todo.length) {
    const obj = todo.pop();
    if (obj instanceof PDFRef) {
      if (reached.has(obj.tag)) continue;
      reached.add(obj.tag);
      const target = ctx.lookup(obj);
      if (target) todo.push(target);
    } else if (obj instanceof PDFDict) {
      for (const [, value] of obj.entries()) todo.push(value);
    } else if (obj instanceof PDFArray) {
      todo.push(...obj.asArray());
    } else if (obj instanceof PDFStream) {
      todo.push(obj.dict);
    }
  }
  for (const [ref] of ctx.enumerateIndirectObjects()) {
    if (!reached.has(ref.tag)) ctx.delete(ref);
  }
}

const rgbOf = (hex) => {
  const v = parseInt(hex.replace('#', ''), 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
};

// Stands in for a canvas while drawInk and drawArrow run, and turns the path
// they draw into PDF operators, so the PDF gets the very same curves.
function pathRecorder(lib, ops) {
  const path = [];
  let x = 0;
  let y = 0;
  return {
    strokeStyle: '#000000',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
    beginPath() {
      path.length = 0;
    },
    moveTo(px, py) {
      path.push(lib.moveTo(px, py));
      x = px;
      y = py;
    },
    lineTo(px, py) {
      path.push(lib.lineTo(px, py));
      x = px;
      y = py;
    },
    // PDF only has cubic curves; a quadratic one is the cubic with its
    // control points two thirds of the way to the quadratic's.
    quadraticCurveTo(qx, qy, px, py) {
      path.push(lib.appendBezierCurve(x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y), px + (2 / 3) * (qx - px), py + (2 / 3) * (qy - py), px, py));
      x = px;
      y = py;
    },
    stroke() {
      const [r, g, b] = rgbOf(this.strokeStyle);
      ops.push(
        lib.setStrokingRgbColor(r, g, b),
        lib.setLineWidth(this.lineWidth),
        lib.setLineCap(lib.LineCapStyle.Round),
        lib.setLineJoin(lib.LineJoinStyle.Round),
        ...path,
        lib.stroke(),
      );
      path.length = 0;
    },
  };
}

const EXCALIFONT_FILES = ['fonts/Excalifont-latin.ttf', 'fonts/Excalifont-latin-ext.ttf', 'fonts/Excalifont-symbols.ttf'];

// Excalifont comes in three parts by alphabet; each character is written
// with the part that has it.
async function fontsFor(doc) {
  const loaded = [];
  return {
    async pick(ch) {
      const cp = ch.codePointAt(0);
      for (let i = 0; i < EXCALIFONT_FILES.length; i++) {
        if (!loaded[i]) {
          const bytes = new Uint8Array(await (await fetch(EXCALIFONT_FILES[i])).arrayBuffer());
          // Whole fonts: pdf-lib's subsetting breaks on these.
          const font = await doc.embedFont(bytes, { subset: false });
          loaded[i] = { font, chars: new Set(font.getCharacterSet()) };
        }
        if (loaded[i].chars.has(cp)) return i;
      }
      return 0;
    },
    font: (i) => loaded[i].font,
  };
}

async function pictureFor(doc, src, cache) {
  if (cache.has(src)) return cache.get(src);
  let image;
  if (src.startsWith('data:image/png')) {
    image = await doc.embedPng(src);
  } else if (src.startsWith('data:image/jpeg') || src.startsWith('data:image/jpg')) {
    image = await doc.embedJpg(src);
  } else {
    // Anything else (WebP, GIF) goes in as PNG.
    const img = new Image();
    img.src = src;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    image = await doc.embedPng(c.toDataURL('image/png'));
  }
  cache.set(src, image);
  return image;
}

async function drawLayer(lib, doc, tab, elements) {
  const pdfPages = doc.getPages();
  const fonts = await fontsFor(doc);
  const pictures = new Map();
  const fileOf = (id) => (tab === current ? files.get(id) : tab.files.get(id));
  markWrapStreams(lib, doc);

  for (const p of tab.pdf.pages) {
    const page = pdfPages[p.index];
    if (!page) continue;
    const box = { x: p.x, y: p.y, w: p.w, h: p.h };
    const onPage = elements.filter((el) => intersects(bounds(el), box));
    if (!onPage.length) continue;

    // World units to the page's own PDF space: back through pdf.js's
    // viewport (which knows the page's rotation and crop) at 1 pt per unit.
    const [a, b, c, d, e, f] = p.transform;
    const det = a * d - b * c;
    const ia = d / det, ib = -b / det, ic = -c / det, id = a / det;
    const ie = (c * f - d * e) / det, iff = (b * e - a * f) / det;
    const ops = [
      lib.pushGraphicsState(),
      lib.concatTransformationMatrix(ia / PT, ib / PT, ic / PT, id / PT, ie - (ia * p.x + ic * p.y) / PT, iff - (ib * p.x + id * p.y) / PT),
      lib.rectangle(p.x, p.y, p.w, p.h),
      lib.clip(),
      lib.endPath(),
    ];
    const fontKeys = new Map();
    const recorder = pathRecorder(lib, ops);

    for (const el of onPage) {
      if (el.type === 'ink') drawInk(recorder, el);
      else if (el.type === 'arrow') drawArrow(recorder, el);
      else if (el.type === 'text') {
        const [r, g, bl] = rgbOf(el.color);
        measureCtx.font = fontStr(el.size);
        const off = baselineOffset(el.size);
        const lines = el.text.split('\n');
        for (let i = 0; i < lines.length; i++) {
          // Runs of characters that share one part of the font.
          const runs = [];
          for (const ch of lines[i]) {
            const part = await fonts.pick(ch);
            if (runs.length && runs[runs.length - 1].part === part) runs[runs.length - 1].text += ch;
            else runs.push({ part, text: ch });
          }
          let x = el.x;
          const y = el.y + i * LINE_HEIGHT * el.size + off;
          for (const run of runs) {
            if (!fontKeys.has(run.part)) fontKeys.set(run.part, page.node.newFontDictionary(`${RESOURCE_PREFIX}F`, fonts.font(run.part).ref));
            ops.push(
              lib.beginText(),
              lib.setFillingRgbColor(r, g, bl),
              lib.setFontAndSize(fontKeys.get(run.part), el.size),
              // The world runs top to bottom, so the text is flipped back upright.
              lib.setTextMatrix(1, 0, 0, -1, x, y),
              lib.showText(fonts.font(run.part).encodeText(run.text)),
              lib.endText(),
            );
            x += measureCtx.measureText(run.text).width;
          }
        }
      } else if (el.type === 'image') {
        const file = fileOf(el.fileId);
        if (!file) continue;
        const image = await pictureFor(doc, file.src, pictures);
        const key = page.node.newXObject(`${RESOURCE_PREFIX}Im`, image.ref);
        ops.push(
          lib.pushGraphicsState(),
          lib.concatTransformationMatrix(el.w, 0, 0, -el.h, el.x, el.y + el.h),
          lib.drawObject(key),
          lib.popGraphicsState(),
        );
      }
    }
    ops.push(lib.popGraphicsState());
    page.node.addContentStream(doc.context.register(doc.context.contentStream(ops, { [LAYER_KEY]: true })));
  }
}

// pdf-lib wraps a page's own content in q/Q the first time it adds to the
// page, so whatever state that content leaves can't move the writing. Those
// two streams are marked too, or every save would wrap the page once more.
function markWrapStreams(lib, doc) {
  for (const ref of [doc.context.getPushGraphicsStateContentStream(), doc.context.getPopGraphicsStateContentStream()]) {
    doc.context.lookup(ref).dict.set(lib.PDFName.of(LAYER_KEY), lib.PDFBool.True);
  }
}
