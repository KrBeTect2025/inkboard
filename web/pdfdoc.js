'use strict';

// PDFs on the board: their pages laid out top to bottom like Evince's
// continuous view, drawn sharp at any zoom. Loaded before app.js; everything
// here runs on demand, so it may use app.js's globals (state, files, toast, ...).

// World units per PDF point: at 100% a page shows at its printed size (96 dpi).
const PT = 4 / 3;
const PAGE_GAP = 32;
const PDF_BACKGROUND = '#e9ecef';
// A whole page is drawn into one bitmap up to this many pixels; zoomed in
// further, the part on screen gets a sharp bitmap of its own.
const MAX_PAGE_PIXELS = 8e6;
// How long the view has to rest before pages are drawn again at the new zoom.
const SETTLE_MS = 140;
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

/* ---------- opening ---------- */

// Fills a PDF tab with its pages.
async function loadPdfTab(tab) {
  const data = await readDocument(tab.docId);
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
  return { pdf, pages };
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
