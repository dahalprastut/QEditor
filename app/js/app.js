import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import {
  baselineRatio, clamp, cssFont, fontStack, hexToRgb, imageFileToAsset, mul, pathD, pathFromPoints,
  rgbToHex, textSize, textWidth, uid,
} from './util.js';
import { buildPdf } from './save.js';
import { bank, fontEntry, resetFonts, scanPage, setOps } from './fonts.js';
import { closeSignatureDialog, initSignatureDialog, isSignatureDialogOpen, pickSignature } from './signature.js';
import { closeFilePicker, initFilePicker, isFilePickerOpen, pickPdfPath } from './filepicker.js';

const VENDOR = new URL('../vendor/pdfjs/', import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = VENDOR + 'pdf.worker.min.mjs';
setOps(pdfjs.OPS);

const $ = (id) => document.getElementById(id);
const native = window.api || null;
const viewer = $('viewer');
const pagesEl = $('pages');

/* ====================================================================== */
/* State                                                                   */
/* ====================================================================== */

const S = {
  doc: null,            // { name, path, bytes, pdf }
  objects: [],          // everything the user added or changed
  assets: new Map(),    // id -> { dataUrl, w, h } (images, kept out of undo history)
  hist: ['[]'],
  hi: 0,
  savedJson: '[]',
  savePath: null,
  sel: new Set(),
  tool: 'select',
  scale: 1,
  editing: null,        // id of the text object being typed into
  editFresh: null,      // { id, original } when editing text just lifted from the page
  textStyle: { family: 'sans', size: 12, bold: false, italic: false, color: '#000000' },
  drawStyle: { color: '#111111', lw: 1.8 },
  clipboard: [],
};
/** Pages: { i, page, w, h, vt, el, canvas, k, textLayer, objLayer, ui, lines, visible, token, task } */
let P = [];
let observer = null;

const getObj = (id) => S.objects.find((o) => o.id === id);
const objEl = (id) => pagesEl.querySelector(`.obj[data-id="${id}"]`);
const selObjs = () => S.objects.filter((o) => S.sel.has(o.id));
const isDirty = () => JSON.stringify(S.objects) !== S.savedJson;

/* ====================================================================== */
/* Small UI helpers                                                        */
/* ====================================================================== */

let toastTimer = 0;
function toast(msg, isError = false) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.toggle('error', isError);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 6000 : 2600);
}

function notifyState() {
  const dirty = isDirty();
  if (native) native.setDocState({ hasDoc: !!S.doc, dirty, name: S.doc ? S.doc.name : '' });
  else document.title = S.doc ? `${dirty ? '• ' : ''}${S.doc.name} — QEditor` : 'QEditor';
}

function updateToolbar() {
  const has = !!S.doc;
  document.body.classList.toggle('no-doc', !has);
  for (const b of document.querySelectorAll('.needs-doc')) b.disabled = !has;
  if (has) {
    $('btn-undo').disabled = S.hi === 0;
    $('btn-redo').disabled = S.hi >= S.hist.length - 1;
  }
  for (const b of document.querySelectorAll('.tool')) b.classList.toggle('active', has && b.dataset.tool === S.tool);
  $('btn-zoom-fit').textContent = Math.round(S.scale * 100) + '%';
}

function updateCtx() {
  const sel = selObjs();
  const text = sel.find((o) => o.type === 'text');
  const path = sel.find((o) => o.type === 'path');
  const fill = sel.find((o) => o.type === 'whiteout');
  const showText = !!S.doc && (S.tool === 'text' || !!text);
  const showStroke = !!S.doc && (S.tool === 'draw' || S.tool === 'check' || !!path);
  const showActions = sel.length > 0 && !S.editing;
  $('ctx-text').hidden = !showText;
  $('ctx-stroke').hidden = !showStroke;
  $('ctx-fill').hidden = !fill;
  $('ctx-actions').hidden = !showActions;
  $('ctx').hidden = !(showText || showStroke || fill || showActions);

  const t = text || S.textStyle;
  const orig = fontEntry(t.font);
  const optOrig = $('t-family').querySelector('option[value="orig"]');
  optOrig.hidden = !orig;
  optOrig.textContent = orig ? `Original${orig.name ? ' (' + orig.name.replace(/[-,]?(MT|PS|PSMT)$/i, '').slice(0, 28) + ')' : ''}` : 'Original';
  $('t-family').value = orig ? 'orig' : t.family;
  if (document.activeElement !== $('t-size')) $('t-size').value = +(+t.size).toFixed(1);
  $('t-bold').classList.toggle('on', !!t.bold);
  $('t-italic').classList.toggle('on', !!t.italic);
  $('t-color').value = t.color;
  const s = path || S.drawStyle;
  const widths = [...$('s-width').options].map((o) => +o.value);
  $('s-width').value = String(widths.reduce((a, b) => (Math.abs(b - s.lw) < Math.abs(a - s.lw) ? b : a)));
  $('s-color').value = s.color;
  if (fill) $('f-color').value = fill.color;
}

function refresh() {
  renderObjects();
  updateToolbar();
  updateCtx();
}

/* ====================================================================== */
/* Opening documents                                                       */
/* ====================================================================== */

async function pickPdf() {
  if (native) {
    const near = S.doc ? S.doc.path : null;
    const p = (await native.useBuiltinOpen()) ? await pickPdfPath(near ? near.replace(/[\\/][^\\/]*$/, '') : null) : await native.openDialog(near);
    return p ? native.readFile(p) : null;
  }
  return new Promise((resolve) => {
    const input = $('file-pdf');
    input.onchange = async () => {
      const f = input.files[0];
      input.value = '';
      resolve(f ? { name: f.name, path: null, data: new Uint8Array(await f.arrayBuffer()) } : null);
    };
    input.click();
  });
}

async function confirmDiscard() {
  if (!S.doc || !isDirty()) return true;
  if (!native) return window.confirm('Discard your unsaved changes?');
  const r = await native.confirm({
    message: 'Save your changes first?',
    detail: 'Your edits will be lost if you continue without saving.',
    buttons: ['Save', "Don't Save", 'Cancel'],
  });
  if (r === 0) return save();
  return r === 1;
}

async function openDialog() {
  finishEdit();
  if (!(await confirmDiscard())) return;
  try {
    const file = await pickPdf();
    if (file) await loadPdf(file);
  } catch (err) {
    toast(err.message || 'Could not open that file.', true);
  }
}

async function openPath(filePath) {
  finishEdit();
  if (!(await confirmDiscard())) return;
  try {
    await loadPdf(await native.readFile(filePath));
  } catch (err) {
    console.error(err);
    toast(err.message || 'Could not open that file.', true);
  }
}

async function loadPdf({ name, path, data }) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let pdf;
  let task;
  try {
    task = pdfjs.getDocument({
      data: bytes.slice(), // pdf.js takes ownership of its copy
      fontExtraProperties: true, // keeps font names and data, so edits can reuse the original fonts
      useSystemFonts: false, // render non-embedded fonts from bundled data, identically on every OS
      cMapUrl: VENDOR + 'cmaps/',
      cMapPacked: true,
      standardFontDataUrl: VENDOR + 'standard_fonts/',
      wasmUrl: VENDOR + 'wasm/',
      iccUrl: VENDOR + 'iccs/',
    });
    pdf = await task.promise;
  } catch (err) {
    if (err && err.name === 'PasswordException') throw new Error('This PDF is password-protected and cannot be opened here.');
    throw new Error('This file could not be read as a PDF.');
  }

  const pages = [];
  for (let i = 0; i < pdf.numPages; i++) {
    const page = await pdf.getPage(i + 1);
    const vp = page.getViewport({ scale: 1 });
    pages.push({ i, page, w: vp.width, h: vp.height, vt: vp.transform, token: 0 });
  }

  // Swap the new document in.
  if (S.doc) S.doc.task.destroy().catch(() => {});
  resetFonts();
  delete S.textStyle.font;
  if (observer) observer.disconnect();
  S.doc = { name, path, bytes, pdf, task };
  S.objects = [];
  S.assets = new Map();
  S.hist = ['[]'];
  S.hi = 0;
  S.savedJson = '[]';
  S.savePath = null;
  S.sel.clear();
  S.editing = null;
  P = pages;

  pagesEl.replaceChildren();
  for (const p of P) {
    p.el = document.createElement('div');
    p.el.className = 'page';
    p.el.dataset.i = p.i;
    p.textLayer = document.createElement('div');
    p.textLayer.className = 'layer textlayer';
    p.objLayer = document.createElement('div');
    p.objLayer.className = 'layer objlayer';
    p.ui = document.createElement('div');
    p.ui.className = 'layer objlayer';
    p.el.append(p.textLayer, p.objLayer, p.ui);
    pagesEl.append(p.el);
  }
  $('page-count').textContent = '/ ' + P.length;
  $('page-num').value = '1';

  document.body.classList.remove('no-doc');
  S.scale = clamp(fitScale(), 0.25, 1.5);
  applyLayout();
  viewer.scrollTop = 0;
  viewer.scrollLeft = 0;

  readHiddenRects(bytes, S.doc);
  observer = new IntersectionObserver(onIntersect, { root: viewer, rootMargin: '700px 0px' });
  for (const p of P) observer.observe(p.el);

  setTool('select');
  refresh();
  notifyState();
}

/* ====================================================================== */
/* Layout, zoom and page rendering                                         */
/* ====================================================================== */

function fitScale() {
  const widest = Math.max(...P.map((p) => p.w));
  return (viewer.clientWidth - 40) / widest;
}

function applyLayout() {
  pagesEl.style.setProperty('--scale', S.scale);
  for (const p of P) {
    p.el.style.width = p.w * S.scale + 'px';
    p.el.style.height = p.h * S.scale + 'px';
  }
  updateToolbar();
}

let renderTimer = 0;
function setScale(s) {
  if (!S.doc) return;
  s = clamp(s, 0.25, 5);
  if (Math.abs(s - S.scale) < 1e-3) return;
  const fy = (viewer.scrollTop + viewer.clientHeight / 2) / viewer.scrollHeight;
  const fx = (viewer.scrollLeft + viewer.clientWidth / 2) / viewer.scrollWidth;
  S.scale = s;
  applyLayout();
  viewer.scrollTop = fy * viewer.scrollHeight - viewer.clientHeight / 2;
  viewer.scrollLeft = fx * viewer.scrollWidth - viewer.clientWidth / 2;
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    for (const p of P) if (p.visible) renderPage(p);
  }, 140);
}
const zoomBy = (f) => setScale(Math.round(S.scale * f * 100) / 100);

function onIntersect(entries) {
  for (const entry of entries) {
    const p = P[+entry.target.dataset.i];
    if (!p || p.el !== entry.target) continue;
    p.visible = entry.isIntersecting;
    if (p.visible) {
      if (!p.canvas || p.renderedScale !== S.scale) renderPage(p);
    } else {
      p.token++;
      if (p.task) p.task.cancel();
      p.task = null;
      if (p.canvas) {
        p.canvas.width = 0;
        p.canvas.remove();
        p.canvas = null;
      }
    }
  }
}

async function renderPage(p) {
  const token = ++p.token;
  if (p.task) p.task.cancel();
  const scale = S.scale;
  let k = scale * Math.min(window.devicePixelRatio || 1, 2);
  const maxPixels = 2.4e7;
  if (p.w * p.h * k * k > maxPixels) k = Math.sqrt(maxPixels / (p.w * p.h));
  const vp = p.page.getViewport({ scale: k });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  const task = p.page.render({ canvas, canvasContext: canvas.getContext('2d', { willReadFrequently: true }), viewport: vp });
  p.task = task;
  try {
    await task.promise;
  } catch (err) {
    if (!err || err.name !== 'RenderingCancelledException') console.error(err);
    return;
  }
  if (token !== p.token) return;
  p.task = null;
  if (p.canvas) p.canvas.remove();
  p.canvas = canvas;
  p.k = k;
  p.renderedScale = scale;
  p.el.prepend(canvas);
  if (!p.lines) buildText(p).catch((err) => console.error(err));
}

/** Builds the selectable text layer and the list of editable text lines for a page. */
async function buildText(p) {
  if (p.textLoading) return;
  p.textLoading = true;
  const tc = await p.page.getTextContent({ includeMarkedContent: true });
  const frag = document.createDocumentFragment();
  const lines = [];
  let cur = null;
  // Text QEditor wrote is wrapped in marked content "QE<n>": n is the save ("generation") it came from.
  const tags = [];
  let gen = 0;
  const genOf = () => {
    for (let i = tags.length - 1; i >= 0; i--) {
      const m = /^QE(\d+)$/.exec(tags[i] || '');
      if (m) return +m[1];
    }
    return 0;
  };
  for (const it of tc.items) {
    if (it.type === 'beginMarkedContent' || it.type === 'beginMarkedContentProps') {
      tags.push(it.tag);
      gen = genOf();
      cur = null;
      continue;
    }
    if (it.type === 'endMarkedContent') {
      tags.pop();
      gen = genOf();
      cur = null;
      continue;
    }
    if (!it.str) {
      if (it.hasEOL) cur = null;
      continue;
    }
    const m = mul(p.vt, it.transform);
    const size = Math.hypot(m[2], m[3]);
    if (!(size > 0.5)) continue;
    const angle = Math.atan2(m[1], m[0]);
    const st = tc.styles[it.fontName] || {};
    let asc = st.ascent;
    let desc = st.descent;
    if (!Number.isFinite(asc) || asc <= 0) asc = 0.9;
    if (!Number.isFinite(desc) || desc >= 0) desc = -0.2;
    const fam = st.fontFamily || 'sans-serif';
    const x = m[4];
    const base = m[5];
    const w = it.width;
    // pdf.js fills a wide gap (between table columns, tab stops) with a single space item.
    // A gap that wide ends the line, so columns stay separately editable.
    if (!it.str.trim() && w > 0.45 * size) {
      cur = null;
      continue;
    }

    const span = document.createElement('span');
    span.textContent = it.str;
    const natural = textWidth(it.str, `${size}px ${fam}`);
    const kx = natural > 0 && w > 0 ? w / natural : 1;
    span.style.cssText =
      `left:${x.toFixed(2)}px;top:${base.toFixed(2)}px;font-size:${size.toFixed(2)}px;font-family:${fam};` +
      `transform:${Math.abs(angle) > 0.001 ? `rotate(${angle}rad) ` : ''}translateY(${(-asc * size).toFixed(2)}px) scaleX(${kx.toFixed(4)})`;
    frag.append(span);

    if (!(Math.abs(angle) < 0.02 && m[0] > 0)) {
      cur = null;
      continue;
    }
    // Join pieces of one line, but not pieces far apart (table columns, tabbed values):
    // those stay separate so editing one never moves the others.
    const gap = cur ? x - (cur.x + cur.w) : 0;
    if (cur && cur.fontName === it.fontName && cur.gen === gen && Math.abs(cur.size - size) < 0.3 &&
        Math.abs(cur.base - base) < 0.2 * size && gap > -0.3 * size && gap < 0.45 * size) {
      if (gap > 0.15 * size && !/\s$/.test(cur.text) && !/^\s/.test(it.str)) cur.text += ' ';
      cur.text += it.str;
      cur.w = x + w - cur.x;
      cur.spans.push(span);
    } else {
      cur = { x, base, w, size, text: it.str, fontName: it.fontName, fam, asc, desc, gen, spans: [span] };
      lines.push(cur);
    }
    if (it.hasEOL) cur = null;
  }
  p.lines = lines.filter((l) => l.text.trim());
  p.lines.forEach((l, i) => {
    l.raw = l.text; // as measured by l.w (may end in spaces)
    l.text = l.text.replace(/\s+$/, '');
    l.key = `${l.x.toFixed(1)},${l.base.toFixed(1)}`;
    l.order = i;
  });
  p.textLayer.replaceChildren(frag);
  applyHidden(p);
  // Learn this page's fonts so edited text can keep them.
  await scanPage(p.page).catch((err) => console.warn('font scan failed', err));
}

/* ---------- Text hidden by earlier edits ---------- */

const lineBox = (l) => ({ x: l.x, y: l.base - l.asc * l.size, w: l.w, h: (l.asc - l.desc) * l.size });
function overlapShare(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? (w * h) / Math.max(a.w * a.h, 1e-6) : 0;
}

/**
 * Edits cover old text instead of deleting it, so a saved file still contains the old
 * words underneath. Mark those lines hidden so clicking picks the text you can see.
 */
function applyHidden(p) {
  if (!p.lines) return;
  if (p.hiddenRects && p.hiddenRects.length) {
    // Saved by QEditor: each covered area records the save that covered it.
    for (const l of p.lines) {
      const box = lineBox(l);
      l.hidden = p.hiddenRects.some((r) => r.gen > l.gen && overlapShare(box, r) >= 0.5);
    }
  } else {
    // Any other file (or one saved by an older QEditor): where two lines overlap,
    // the one drawn later is on top.
    for (const l of p.lines) {
      const box = lineBox(l);
      l.hidden = p.lines.some((o) => o.order > l.order && overlapShare(box, lineBox(o)) >= 0.5);
    }
  }
  for (const l of p.lines) for (const sp of l.spans) sp.style.display = l.hidden ? 'none' : '';
}

/** Reads the covered areas QEditor recorded in each page when saving (see save.js). */
async function readHiddenRects(bytes, myDoc) {
  try {
    const L = window.PDFLib;
    const d = await L.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    if (S.doc !== myDoc) return;
    d.getPages().forEach((pg, i) => {
      const arr = pg.node.lookup(L.PDFName.of('QEditorHidden'));
      if (!(arr instanceof L.PDFArray) || !P[i]) return;
      const n = arr.asArray().map((v) => (v instanceof L.PDFNumber ? v.asNumber() : NaN));
      const rects = [];
      for (let k = 0; k + 5 <= n.length; k += 5) {
        if (n.slice(k, k + 5).every(Number.isFinite)) rects.push({ gen: n[k], x: n[k + 1], y: n[k + 2], w: n[k + 3], h: n[k + 4] });
      }
      P[i].hiddenRects = rects;
      applyHidden(P[i]);
    });
  } catch {
    /* unreadable by pdf-lib (e.g. encrypted): fall back to the overlap rule */
  }
}

function currentPageIndex() {
  const vr = viewer.getBoundingClientRect();
  const mid = vr.top + vr.height / 2;
  let best = 0;
  for (const p of P) {
    const r = p.el.getBoundingClientRect();
    if (r.top <= mid) best = p.i;
    else break;
  }
  return best;
}

function gotoPage(n) {
  const p = P[clamp(n, 1, P.length) - 1];
  if (p) viewer.scrollTop = p.el.offsetTop - 10;
}

/* ====================================================================== */
/* Rendering the edit objects                                              */
/* ====================================================================== */

function styleText(el, o) {
  el.style.left = o.x + 'px';
  el.style.top = o.y + 'px';
  el.style.fontFamily = fontStack(o);
  el.style.letterSpacing = (o.ls || 0) + 'px';
  el.style.fontSize = o.size + 'px';
  el.style.fontWeight = o.bold ? '700' : '400';
  el.style.fontStyle = o.italic ? 'italic' : 'normal';
  el.style.color = o.color;
}

function makeEl(o) {
  const el = document.createElement('div');
  el.className = 'obj ' + o.type;
  el.dataset.id = o.id;
  if (o.type === 'text') {
    styleText(el, o);
    el.textContent = o.text;
    return el;
  }
  el.style.left = o.x + 'px';
  el.style.top = o.y + 'px';
  el.style.width = o.w + 'px';
  el.style.height = o.h + 'px';
  if (o.type === 'whiteout') {
    el.style.background = o.color;
  } else if (o.type === 'image') {
    const img = document.createElement('img');
    img.draggable = false;
    img.src = S.assets.get(o.asset).dataUrl;
    el.append(img);
  } else if (o.type === 'path') {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', pathD(o));
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', o.color);
    path.setAttribute('stroke-width', o.lw);
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
    el.append(svg);
  }
  return el;
}

function renderObjects() {
  for (const p of P) p.objLayer.replaceChildren();
  for (const o of S.objects) {
    if (!o.cover || !P[o.cover.page]) continue;
    const c = document.createElement('div');
    c.className = 'cover';
    c.style.cssText = `left:${o.cover.x}px;top:${o.cover.y}px;width:${o.cover.w}px;height:${o.cover.h}px;background:${o.cover.color}`;
    P[o.cover.page].objLayer.append(c);
  }
  const single = S.sel.size === 1;
  for (const o of S.objects) {
    const p = P[o.page];
    if (!p) continue;
    const el = makeEl(o);
    if (S.sel.has(o.id)) {
      el.classList.add('sel');
      if (single && o.type !== 'text') {
        for (const h of ['nw', 'ne', 'sw', 'se']) {
          const d = document.createElement('div');
          d.className = 'handle';
          d.dataset.h = h;
          el.append(d);
        }
      }
    }
    p.objLayer.append(el);
  }
}

function setSel(ids) {
  S.sel = new Set(ids);
  renderObjects();
  updateCtx();
}

/* ====================================================================== */
/* Undo history                                                            */
/* ====================================================================== */

function commit() {
  const json = JSON.stringify(S.objects);
  if (json !== S.hist[S.hi]) {
    S.hist.length = S.hi + 1;
    S.hist.push(json);
    S.hi++;
  }
  updateToolbar();
  notifyState();
}

function travel(delta) {
  if (!S.doc) return;
  finishEdit();
  const next = S.hi + delta;
  if (next < 0 || next >= S.hist.length) return;
  S.hi = next;
  S.objects = JSON.parse(S.hist[S.hi]);
  S.sel = new Set([...S.sel].filter((id) => getObj(id)));
  refresh();
  notifyState();
}

/* ====================================================================== */
/* Tools                                                                   */
/* ====================================================================== */

function setTool(tool) {
  finishEdit();
  S.tool = tool;
  document.body.className = document.body.className.replace(/\btool-\S+/g, '').trim();
  document.body.classList.add('tool-' + tool);
  if (tool !== 'select' && tool !== 'text') S.sel.clear();
  hideHover();
  refresh();
}

function pagePoint(p, e) {
  const r = p.el.getBoundingClientRect();
  return { x: (e.clientX - r.left) / S.scale, y: (e.clientY - r.top) / S.scale };
}

function drag(onMove, onEnd) {
  const up = (ev) => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    onEnd(ev);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
}

/** Dominant background colour and ink colour of a region of the rendered page. */
function sampleColors(p, r) {
  const fallback = { bg: '#ffffff', fg: '#000000' };
  if (!p.canvas) return fallback;
  const c = p.canvas;
  const x0 = clamp(Math.floor(r.x * p.k), 0, c.width - 1);
  const y0 = clamp(Math.floor(r.y * p.k), 0, c.height - 1);
  const w = clamp(Math.ceil((r.x + r.w) * p.k), 0, c.width) - x0;
  const h = clamp(Math.ceil((r.y + r.h) * p.k), 0, c.height) - y0;
  if (w < 2 || h < 2) return fallback;
  const d = c.getContext('2d').getImageData(x0, y0, w, h).data;

  const bins = new Map();
  const add = (x, y) => {
    const i = (y * w + x) * 4;
    const key = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3);
    let b = bins.get(key);
    if (!b) bins.set(key, (b = [0, 0, 0, 0]));
    b[0]++; b[1] += d[i]; b[2] += d[i + 1]; b[3] += d[i + 2];
  };
  for (let x = 0; x < w; x++) { add(x, 0); add(x, h - 1); }
  for (let y = 0; y < h; y++) { add(0, y); add(w - 1, y); }
  let top = null;
  for (const b of bins.values()) if (!top || b[0] > top[0]) top = b;
  const bg = [top[1] / top[0], top[2] / top[0], top[3] / top[0]];

  const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 60000)));
  const dist = (i) => Math.hypot(d[i] - bg[0], d[i + 1] - bg[1], d[i + 2] - bg[2]);
  let max = 0;
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) max = Math.max(max, dist((y * w + x) * 4));
  let fg;
  if (max < 60) {
    fg = bg[0] + bg[1] + bg[2] > 380 ? [0, 0, 0] : [255, 255, 255];
  } else {
    const acc = [0, 0, 0, 0];
    for (let y = 0; y < h; y += step) {
      for (let x = 0; x < w; x += step) {
        const i = (y * w + x) * 4;
        if (dist(i) >= 0.9 * max) { acc[0]++; acc[1] += d[i]; acc[2] += d[i + 1]; acc[3] += d[i + 2]; }
      }
    }
    fg = [acc[1] / acc[0], acc[2] / acc[0], acc[3] / acc[0]];
    // Anti-aliased edges pull the average off pure black / white: snap back.
    if (Math.min(...fg) > 238) fg = [255, 255, 255];
    else if (Math.max(...fg) < 26) fg = [0, 0, 0];
  }
  return { bg: rgbToHex(...bg), fg: rgbToHex(...fg) };
}

/**
 * Widens a cover rectangle sideways while the rendered page still shows ink right
 * next to it, so glyphs that overhang their reported width do not peek out.
 */
function growToInk(p, r, bgHex) {
  if (!p.canvas) return r;
  const c = p.canvas;
  const k = p.k;
  const ctx = c.getContext('2d');
  const bg = hexToRgb(bgHex);
  const y0 = clamp(Math.floor(r.y * k), 0, c.height - 1);
  const h = clamp(Math.ceil((r.y + r.h) * k), 0, c.height) - y0;
  if (h < 1) return r;
  const inked = (px) => {
    if (px < 0 || px >= c.width) return false;
    const d = ctx.getImageData(px, y0, 1, h).data;
    for (let i = 0; i < d.length; i += 4) {
      if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 60) return true;
    }
    return false;
  };
  const limit = Math.ceil(r.h * 0.35 * k);
  let left = Math.floor(r.x * k);
  let right = Math.ceil((r.x + r.w) * k);
  for (let n = 0; n < limit && inked(right); n++) right++;
  for (let n = 0; n < limit && inked(left - 1); n++) left--;
  return { ...r, x: left / k, w: (right - left) / k };
}

/* ---------- Editing text that is already on the page ---------- */

function hitLine(p, pt) {
  if (!p.lines) return null;
  const used = new Set();
  for (const o of S.objects) {
    if (o.src && (o.cover ? o.cover.page : o.page) === p.i) used.add(o.src);
  }
  for (const l of p.lines) {
    if (used.has(l.key) || l.hidden) continue;
    if (pt.x >= l.x - 1 && pt.x <= l.x + l.w + 1 && pt.y >= l.base - l.asc * l.size && pt.y <= l.base - l.desc * l.size) return l;
  }
  return null;
}

function detectFont(p, line) {
  const known = fontEntry(line.fontName);
  if (known) return { ...known.style, font: known.family || known.std ? line.fontName : undefined };
  let name = '';
  let bold = false;
  let italic = false;
  try {
    if (p.page.commonObjs.has(line.fontName)) {
      const f = p.page.commonObjs.get(line.fontName);
      name = String(f.name || '');
      bold = !!f.bold || !!f.black;
      italic = !!f.italic;
    }
  } catch { /* font details unavailable: fall back to the generic family */ }
  if (/bold|black|heavy|semibold|demi/i.test(name)) bold = true;
  if (/italic|oblique/i.test(name)) italic = true;
  let family = 'sans';
  if (/mono|courier|consol|menlo|typewriter/i.test(name) || line.fam === 'monospace') family = 'mono';
  else if (line.fam === 'serif') family = 'serif';
  else if (!/sans|arial|helvet/i.test(name) && /times|serif|georgia|garamond|palatino|minion|cambria|roman|century|charter|baskerville|cmr\d|cmbx|cmti/i.test(name)) family = 'serif';
  return { family, bold, italic };
}

function liftLine(p, line) {
  const style = detectFont(p, line);
  const asc = Math.max(line.asc, 0.82);
  const desc = Math.min(line.desc, -0.24);
  const rect = {
    x: line.x - 1,
    y: line.base - asc * line.size - 0.5,
    w: line.w + 2,
    h: (asc - desc) * line.size + 1,
  };
  const { bg, fg } = sampleColors(p, rect);
  const cover = growToInk(p, rect, bg);
  const size = +line.size.toFixed(2);
  // Match the line's exact width in the PDF (character spacing, justification, a
  // slightly different font file) so retyped text keeps every word where it was.
  let ls = 0;
  const chars = [...line.raw].length;
  if (chars > 1) {
    const natural = textWidth(line.raw, cssFont({ ...style, size }));
    ls = (line.w - natural) / chars;
    if (!Number.isFinite(ls) || Math.abs(ls) > 0.25 * size) ls = 0;
  }
  const o = {
    id: uid(), type: 'text', page: p.i,
    x: +line.x.toFixed(2),
    y: +(line.base - baselineRatio(style) * size).toFixed(2),
    text: line.text, size, ...style, color: fg,
    ...(Math.abs(ls) > 0.002 ? { ls: +ls.toFixed(4) } : {}),
    cover: { page: p.i, ...cover, color: bg },
    src: line.key,
  };
  if (!o.font) delete o.font;
  S.objects.push(o);
  return o;
}

let hover = null;
function hideHover() {
  if (hover) hover.remove();
  hover = null;
}
function onHover(e) {
  if (S.tool !== 'text' || S.editing || e.buttons) return hideHover();
  const pageEl = e.target.closest ? e.target.closest('.page') : null;
  if (!pageEl || e.target.closest('.obj')) return hideHover();
  const p = P[+pageEl.dataset.i];
  const line = hitLine(p, pagePoint(p, e));
  if (!line) return hideHover();
  if (hover && hover.line === line) return;
  hideHover();
  hover = document.createElement('div');
  hover.className = 'hoverline';
  hover.line = line;
  hover.style.cssText = `left:${line.x - 1.5}px;top:${line.base - line.asc * line.size - 1}px;width:${line.w + 3}px;height:${(line.asc - line.desc) * line.size + 2}px`;
  p.ui.append(hover);
}

/* ---------- Typing into a text object ---------- */

function startEdit(id, ev) {
  const el = objEl(id);
  if (!el) return;
  const t = getObj(id);
  if (t) {
    // New text typed next will match the font of the text being edited (not its colour,
    // which may only work on that spot, e.g. white text on a coloured banner).
    S.textStyle = { family: t.family, size: t.size, bold: t.bold, italic: t.italic, color: S.textStyle.color };
    if (t.font) S.textStyle.font = t.font;
  }
  S.editing = id;
  S.sel = new Set([id]);
  for (const other of pagesEl.querySelectorAll('.obj.sel')) if (other !== el) other.classList.remove('sel');
  el.classList.remove('sel');
  el.classList.add('editing');
  el.contentEditable = 'plaintext-only';
  el.focus({ preventScroll: true });
  let range = ev && document.caretRangeFromPoint ? document.caretRangeFromPoint(ev.clientX, ev.clientY) : null;
  if (!range || !el.contains(range.startContainer)) {
    range = document.createRange();
    range.selectNodeContents(el);
    if (ev) range.collapse(false);
  }
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  el.addEventListener('blur', () => finishEdit());
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      finishEdit();
    }
  });
  hideHover();
  updateCtx();
}

function finishEdit() {
  if (!S.editing) return;
  const id = S.editing;
  const fresh = S.editFresh && S.editFresh.id === id ? S.editFresh : null;
  S.editing = null;
  S.editFresh = null;
  const o = getObj(id);
  const el = objEl(id);
  if (o && el) {
    o.text = el.innerText.replace(/ /g, ' ').replace(/\r/g, '').replace(/\n+$/, '');
    if (fresh && o.text === fresh.original) {
      // Clicked existing text but changed nothing: leave the page untouched.
      S.objects = S.objects.filter((x) => x !== o);
      S.sel.delete(id);
    } else if (!o.text.trim()) {
      removeObjects([o]);
    }
  }
  window.getSelection().removeAllRanges();
  refresh();
  commit();
}

/** Removing text that came from the page leaves its cover behind, so the original stays hidden. */
function removeObjects(list) {
  const gone = new Set(list);
  S.objects = S.objects.flatMap((o) => {
    if (!gone.has(o)) return [o];
    S.sel.delete(o.id);
    if (o.type === 'text' && o.cover) {
      const { page, x, y, w, h, color } = o.cover;
      return [{ id: uid(), type: 'whiteout', page, x, y, w, h, color, src: o.src }];
    }
    return [];
  });
}

/* ---------- Pointer handling ---------- */

let lastClick = { id: null, t: 0 };

function onPointerDown(e) {
  if (e.button !== 0 || !S.doc) return;
  const target = e.target;
  if (S.editing && target.closest('.obj.editing')) return; // caret placement inside the editor
  const pageEl = target.closest('.page');
  const hitId = target.closest('.obj') ? target.closest('.obj').dataset.id : null;
  const handle = target.closest('.handle') ? target.closest('.handle').dataset.h : null;
  const onPageText = !!target.closest('.textlayer span');

  finishEdit();
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();

  if (!pageEl) {
    if (S.sel.size) setSel([]);
    return;
  }
  const p = P[+pageEl.dataset.i];
  const pt = pagePoint(p, e);
  const o = hitId ? getObj(hitId) : null;
  const interactive = S.tool === 'select' || S.tool === 'text';

  if (interactive && o) {
    e.preventDefault();
    window.getSelection().removeAllRanges();
    if (handle) return startResize(o, handle);
    const now = performance.now();
    const dbl = lastClick.id === o.id && now - lastClick.t < 450;
    lastClick = { id: o.id, t: now };
    if (o.type === 'text' && (S.tool === 'text' || dbl)) {
      setSel([o.id]);
      return startEdit(o.id, e);
    }
    if (e.shiftKey) {
      const next = new Set(S.sel);
      if (next.has(o.id)) next.delete(o.id); else next.add(o.id);
      setSel(next);
      return;
    }
    if (!S.sel.has(o.id)) setSel([o.id]);
    return startMove(e);
  }

  switch (S.tool) {
    case 'select':
      if (onPageText) {
        if (S.sel.size) setSel([]);
        return; // let the browser select page text
      }
      e.preventDefault();
      window.getSelection().removeAllRanges();
      return startMarquee(e, p, pt);
    case 'text': {
      e.preventDefault();
      const line = hitLine(p, pt);
      let obj;
      if (line) {
        obj = liftLine(p, line);
        S.editFresh = { id: obj.id, original: obj.text };
      } else {
        const st = S.textStyle;
        obj = { id: uid(), type: 'text', page: p.i, x: +pt.x.toFixed(2), y: +(pt.y - 0.6 * st.size).toFixed(2), text: '', ...st };
        S.objects.push(obj);
      }
      setSel([obj.id]);
      return startEdit(obj.id, line ? e : null);
    }
    case 'check': {
      e.preventDefault();
      const s = 13;
      const pts = [[0, 0.52 * s], [0.36 * s, 0.9 * s], [s, 0]].map(([x, y]) => [pt.x - s / 2 + x, pt.y - s * 0.45 + y]);
      S.objects.push({ id: uid(), type: 'path', page: p.i, ...pathFromPoints(pts), smooth: false, color: S.drawStyle.color, lw: Math.max(1.6, S.drawStyle.lw) });
      refresh();
      return commit();
    }
    case 'draw':
      e.preventDefault();
      return startDraw(e, p, pt);
    case 'erase':
      e.preventDefault();
      return startErase(e, p, pt);
  }
}

function startMove(e) {
  const items = selObjs().map((o) => ({ o, x: o.x, y: o.y, el: objEl(o.id) }));
  const sx = e.clientX;
  const sy = e.clientY;
  let moved = false;
  drag(
    (ev) => {
      if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return;
      if (!moved) {
        moved = true;
        for (const it of items) P[it.o.page].el.style.zIndex = '5';
      }
      const dx = (ev.clientX - sx) / S.scale;
      const dy = (ev.clientY - sy) / S.scale;
      for (const it of items) {
        it.o.x = +(it.x + dx).toFixed(2);
        it.o.y = +(it.y + dy).toFixed(2);
        it.el.style.left = it.o.x + 'px';
        it.el.style.top = it.o.y + 'px';
      }
    },
    () => {
      if (!moved) return;
      for (const p of P) p.el.style.zIndex = '';
      for (const it of items) rehome(it.o, it.el);
      refresh();
      commit();
    },
  );
}

/** After a drag: move the object to the page it was dropped on, or keep it reachable on its own page. */
function rehome(o, el) {
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const w = r.width / S.scale;
  const h = r.height / S.scale;
  let dest = null;
  for (const p of P) {
    const pr = p.el.getBoundingClientRect();
    if (cx >= pr.left && cx <= pr.right && cy >= pr.top && cy <= pr.bottom) { dest = p; break; }
    if (pr.top > cy) break;
  }
  if (dest && dest.i !== o.page) {
    const pr = dest.el.getBoundingClientRect();
    o.x = +((r.left - pr.left) / S.scale).toFixed(2);
    o.y = +((r.top - pr.top) / S.scale).toFixed(2);
    o.page = dest.i;
  } else if (!dest) {
    const p = P[o.page];
    o.x = clamp(o.x, -w / 2, p.w - w / 2);
    o.y = clamp(o.y, -h / 2, p.h - h / 2);
  }
}

function startResize(o, h) {
  const p = P[o.page];
  const s = { x: o.x, y: o.y, w: o.w, h: o.h };
  const keepRatio = o.type !== 'whiteout';
  const ax = h.includes('w') ? s.x + s.w : s.x;
  const ay = h.includes('n') ? s.y + s.h : s.y;
  let changed = false;
  drag(
    (ev) => {
      const pt = pagePoint(p, ev);
      let w = Math.max(4, h.includes('w') ? ax - pt.x : pt.x - ax);
      let hh = Math.max(4, h.includes('n') ? ay - pt.y : pt.y - ay);
      if (keepRatio) {
        const k = Math.max(w / s.w, hh / s.h, 4 / Math.min(s.w, s.h), 0.02);
        w = s.w * k;
        hh = s.h * k;
      }
      o.w = +w.toFixed(2);
      o.h = +hh.toFixed(2);
      o.x = +(h.includes('w') ? ax - w : ax).toFixed(2);
      o.y = +(h.includes('n') ? ay - hh : ay).toFixed(2);
      changed = true;
      renderObjects();
    },
    () => {
      if (changed) commit();
    },
  );
}

function startMarquee(e, p, start) {
  const keep = e.shiftKey ? new Set(S.sel) : new Set();
  if (!e.shiftKey && S.sel.size) setSel([]);
  const box = document.createElement('div');
  box.className = 'marquee';
  let rect = null;
  drag(
    (ev) => {
      const pt = pagePoint(p, ev);
      rect = { x: Math.min(start.x, pt.x), y: Math.min(start.y, pt.y), w: Math.abs(pt.x - start.x), h: Math.abs(pt.y - start.y) };
      box.style.cssText = `left:${rect.x}px;top:${rect.y}px;width:${rect.w}px;height:${rect.h}px`;
      if (!box.parentNode) p.ui.append(box);
    },
    () => {
      box.remove();
      if (!rect || (rect.w < 2 && rect.h < 2)) return;
      const pr = p.el.getBoundingClientRect();
      for (const o of S.objects) {
        if (o.page !== p.i) continue;
        const r = objEl(o.id).getBoundingClientRect();
        const x = (r.left - pr.left) / S.scale;
        const y = (r.top - pr.top) / S.scale;
        if (x < rect.x + rect.w && x + r.width / S.scale > rect.x && y < rect.y + rect.h && y + r.height / S.scale > rect.y) keep.add(o.id);
      }
      setSel(keep);
    },
  );
}

function startDraw(e, p, start) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'livestroke');
  svg.style.width = p.w + 'px';
  svg.style.height = p.h + 'px';
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', S.drawStyle.color);
  path.setAttribute('stroke-width', S.drawStyle.lw);
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  p.ui.append(svg);
  const pts = [[start.x, start.y]];
  const minStep = 0.8 / S.scale;
  const redraw = () => path.setAttribute('d', 'M' + pts.map((q) => q[0].toFixed(2) + ' ' + q[1].toFixed(2)).join('L') + (pts.length === 1 ? 'l0.01 0' : ''));
  redraw();
  drag(
    (ev) => {
      const events = ev.getCoalescedEvents ? ev.getCoalescedEvents() : [];
      for (const c of events.length ? events : [ev]) {
        const pt = pagePoint(p, c);
        const last = pts[pts.length - 1];
        if (Math.hypot(pt.x - last[0], pt.y - last[1]) >= minStep) pts.push([pt.x, pt.y]);
      }
      redraw();
    },
    () => {
      svg.remove();
      S.objects.push({ id: uid(), type: 'path', page: p.i, ...pathFromPoints(pts), smooth: true, color: S.drawStyle.color, lw: S.drawStyle.lw });
      refresh();
      commit();
    },
  );
}

function startErase(e, p, start) {
  const box = document.createElement('div');
  box.className = 'erasebox';
  let rect = null;
  drag(
    (ev) => {
      const pt = pagePoint(p, ev);
      const x0 = clamp(Math.min(start.x, pt.x), 0, p.w);
      const y0 = clamp(Math.min(start.y, pt.y), 0, p.h);
      const x1 = clamp(Math.max(start.x, pt.x), 0, p.w);
      const y1 = clamp(Math.max(start.y, pt.y), 0, p.h);
      rect = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      box.style.cssText = `left:${rect.x}px;top:${rect.y}px;width:${rect.w}px;height:${rect.h}px`;
      if (!box.parentNode) p.ui.append(box);
    },
    () => {
      box.remove();
      if (!rect || rect.w < 2 || rect.h < 2) return;
      const r = { x: +rect.x.toFixed(2), y: +rect.y.toFixed(2), w: +rect.w.toFixed(2), h: +rect.h.toFixed(2) };
      S.objects.push({ id: uid(), type: 'whiteout', page: p.i, ...r, color: sampleColors(p, r).bg });
      refresh();
      commit();
    },
  );
}

/* ====================================================================== */
/* Actions                                                                 */
/* ====================================================================== */

/** Where to drop a new object: the middle of the visible part of the current page. */
function viewCenter(w, h) {
  const p = P[currentPageIndex()];
  const vr = viewer.getBoundingClientRect();
  const pr = p.el.getBoundingClientRect();
  const cx = ((Math.max(vr.left, pr.left) + Math.min(vr.right, pr.right)) / 2 - pr.left) / S.scale;
  const cy = ((Math.max(vr.top, pr.top) + Math.min(vr.bottom, pr.bottom)) / 2 - pr.top) / S.scale;
  return {
    page: p.i,
    x: +clamp(cx - w / 2, 0, Math.max(0, p.w - w)).toFixed(2),
    y: +clamp(cy - h / 2, 0, Math.max(0, p.h - h)).toFixed(2),
  };
}

function place(partial, w, h) {
  const o = { id: uid(), ...partial, ...viewCenter(w, h) };
  S.objects.push(o);
  setTool('select');
  setSel([o.id]);
  commit();
  return o;
}

function assetId(asset) {
  for (const [id, a] of S.assets) if (a.dataUrl === asset.dataUrl) return id;
  const id = uid();
  S.assets.set(id, asset);
  return id;
}

function placeImage(asset, maxW, maxH) {
  const p = P[currentPageIndex()];
  const k = Math.min(maxW / asset.w, maxH / asset.h, (p.w * 0.9) / asset.w, (p.h * 0.9) / asset.h);
  const w = +(asset.w * k).toFixed(2);
  const h = +(asset.h * k).toFixed(2);
  return place({ type: 'image', asset: assetId(asset), w, h }, w, h);
}

async function addSignature() {
  if (!S.doc) return;
  finishEdit();
  const sig = await pickSignature();
  if (sig) placeImage(sig, 170, 64);
}

function addDate() {
  if (!S.doc) return;
  finishEdit();
  const o = { type: 'text', text: new Date().toLocaleDateString(), ...S.textStyle };
  const { w, h } = textSize(o);
  place(o, w, h);
}

async function addImageFile(file) {
  if (!S.doc || !file) return;
  try {
    const asset = await imageFileToAsset(file);
    placeImage(asset, 260, 260);
  } catch (err) {
    toast(err.message || 'That image could not be added.', true);
  }
}

function deleteSelection() {
  const sel = selObjs();
  if (!sel.length) return;
  removeObjects(sel);
  S.sel.clear();
  refresh();
  commit();
}

function cloneForCopy(o) {
  const c = JSON.parse(JSON.stringify(o));
  delete c.cover;
  delete c.src;
  return c;
}

function pasteObjects(list, pageIndex) {
  if (!list.length) return;
  const ids = [];
  for (const src of list) {
    const o = cloneForCopy(src);
    o.id = uid();
    if (o.font && !fontEntry(o.font)) delete o.font;
    if (pageIndex != null && P[pageIndex]) o.page = pageIndex;
    const p = P[o.page] || P[0];
    o.page = p.i;
    o.x = +clamp(o.x + 12, 0, p.w - 10).toFixed(2);
    o.y = +clamp(o.y + 12, 0, p.h - 10).toFixed(2);
    S.objects.push(o);
    ids.push(o.id);
  }
  if (S.tool !== 'select' && S.tool !== 'text') setTool('select');
  setSel(ids);
  commit();
}

function nudge(dx, dy) {
  for (const o of selObjs()) {
    o.x = +(o.x + dx).toFixed(2);
    o.y = +(o.y + dy).toFixed(2);
  }
  refresh();
  commit();
}

function selectAll() {
  if (!S.doc) return;
  if (S.tool !== 'select' && S.tool !== 'text') setTool('select');
  const page = currentPageIndex();
  setSel(S.objects.filter((o) => o.page === page).map((o) => o.id));
}

async function save(forceDialog = false) {
  if (!S.doc) return false;
  finishEdit();
  try {
    let target = S.savePath;
    if (native && (!target || forceDialog)) {
      const suggestion = S.savePath || (S.doc.path || S.doc.name).replace(/\.pdf$/i, '') + '-edited.pdf';
      target = await native.saveDialog(suggestion);
      if (!target) return false;
    }
    const json = JSON.stringify(S.objects);
    const out = await buildPdf({ bytes: S.doc.bytes, objects: S.objects, assets: S.assets, transforms: P.map((p) => p.vt), fonts: bank });
    if (native) {
      const res = await native.writeFile(target, out);
      S.savePath = target;
      toast('Saved ' + res.name);
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([out], { type: 'application/pdf' }));
      a.download = S.doc.name.replace(/\.pdf$/i, '') + '-edited.pdf';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }
    S.savedJson = json;
    notifyState();
    return true;
  } catch (err) {
    console.error(err);
    toast(err.message || 'The file could not be saved.', true);
    return false;
  }
}

/* ---------- Style changes from the context bar ---------- */

function applyText(prop, value, final = true) {
  if (prop === 'family' && value === 'orig') return updateCtx();
  // A different family, weight or slant means the original font no longer applies.
  const leavesFont = prop === 'family' || prop === 'bold' || prop === 'italic';
  S.textStyle[prop] = value;
  if (leavesFont) delete S.textStyle.font;
  for (const o of selObjs()) {
    if (o.type !== 'text') continue;
    o[prop] = value;
    if (leavesFont) {
      delete o.font;
      delete o.ls;
    }
  }
  if (S.editing) {
    const o = getObj(S.editing);
    const el = objEl(S.editing);
    if (o && el) styleText(el, o);
    updateCtx();
    return;
  }
  refresh();
  if (final) commit();
}
function applyStroke(prop, value, final = true) {
  S.drawStyle[prop] = value;
  for (const o of selObjs()) if (o.type === 'path') o[prop] = value;
  refresh();
  if (final) commit();
}

/* ====================================================================== */
/* Commands, keyboard, wiring                                              */
/* ====================================================================== */

const inField = () => {
  const a = document.activeElement;
  return !!a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
};

let lastAction = { name: '', t: 0 };
function run(name) {
  // A shortcut can arrive both as a key event and from the native menu.
  const now = performance.now();
  if (name === lastAction.name && now - lastAction.t < 60) return;
  lastAction = { name, t: now };

  switch (name) {
    case 'open': return openDialog();
    case 'save': return save(false);
    case 'save-as': return save(true);
    case 'save-and-close': return save(false).then((ok) => { if (ok && native) native.closeNow(); });
    case 'undo': return inField() ? document.execCommand('undo') : travel(-1);
    case 'redo': return inField() ? document.execCommand('redo') : travel(1);
    case 'select-all': return inField() ? document.execCommand('selectAll') : selectAll();
    case 'duplicate': return pasteObjects(selObjs());
    case 'zoom-in': return zoomBy(1.15);
    case 'zoom-out': return zoomBy(1 / 1.15);
    case 'zoom-reset': return setScale(1);
    case 'fit-width': return S.doc && setScale(fitScale());
  }
}

function onKeyDown(e) {
  if (isSignatureDialogOpen()) {
    if (e.key === 'Escape') closeSignatureDialog();
    return;
  }
  if (isFilePickerOpen()) {
    if (e.key === 'Escape') closeFilePicker();
    return;
  }
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if (mod) {
    const action =
      key === 'z' ? (e.shiftKey ? 'redo' : 'undo') :
      key === 'y' ? 'redo' :
      key === 's' ? (e.shiftKey ? 'save-as' : 'save') :
      key === 'o' ? 'open' :
      key === 'a' ? 'select-all' :
      key === 'd' ? 'duplicate' :
      key === '=' || key === '+' ? 'zoom-in' :
      key === '-' ? 'zoom-out' :
      key === '0' ? 'zoom-reset' :
      key === '1' ? 'fit-width' : null;
    if (action) {
      e.preventDefault();
      run(action);
    }
    return;
  }
  if (inField() || !S.doc || e.altKey) return;

  if (key === 'delete' || key === 'backspace') { e.preventDefault(); return deleteSelection(); }
  if (key === 'escape') {
    if (S.sel.size) setSel([]);
    else if (S.tool !== 'select') setTool('select');
    return;
  }
  if (key.startsWith('arrow') && S.sel.size) {
    e.preventDefault();
    const d = e.shiftKey ? 10 : 1;
    return nudge(key === 'arrowleft' ? -d : key === 'arrowright' ? d : 0, key === 'arrowup' ? -d : key === 'arrowdown' ? d : 0);
  }
  if (key === 'enter' && S.sel.size === 1) {
    const o = selObjs()[0];
    if (o.type === 'text') { e.preventDefault(); startEdit(o.id); }
    return;
  }
  const tools = { v: 'select', t: 'text', c: 'check', p: 'draw', e: 'erase' };
  if (tools[key]) return setTool(tools[key]);
  if (key === 's') return addSignature();
  if (key === 'd') return addDate();
  if (key === 'i') return $('file-image').click();
}

function wire() {
  initSignatureDialog();
  initFilePicker();
  // Load the bundled text font up front so measurements never use a fallback.
  for (const v of ['', 'bold ', 'italic ', 'italic bold ']) document.fonts.load(`${v}12px "QE Sans"`).catch(() => {});

  $('btn-open').onclick = () => run('open');
  $('btn-open-big').onclick = () => run('open');
  $('btn-save').onclick = () => run('save');
  $('btn-undo').onclick = () => travel(-1);
  $('btn-redo').onclick = () => travel(1);
  for (const b of document.querySelectorAll('.tool')) b.onclick = () => setTool(b.dataset.tool);
  $('btn-sign').onclick = addSignature;
  $('btn-date').onclick = addDate;
  $('btn-image').onclick = () => $('file-image').click();
  $('file-image').onchange = () => {
    const f = $('file-image').files[0];
    $('file-image').value = '';
    addImageFile(f);
  };
  $('btn-zoom-in').onclick = () => run('zoom-in');
  $('btn-zoom-out').onclick = () => run('zoom-out');
  $('btn-zoom-fit').onclick = () => run('fit-width');
  $('page-num').onchange = () => {
    const n = parseInt($('page-num').value, 10);
    if (Number.isFinite(n)) gotoPage(n);
    $('page-num').blur();
  };
  $('page-num').onfocus = () => $('page-num').select();

  // Context bar
  $('t-family').onchange = () => applyText('family', $('t-family').value);
  $('t-size').onchange = () => {
    const v = clamp(parseFloat($('t-size').value) || 12, 4, 200);
    applyText('size', v);
  };
  for (const [id, prop] of [['t-bold', 'bold'], ['t-italic', 'italic']]) {
    $(id).onmousedown = (e) => e.preventDefault(); // keep the caret in the text being typed
    $(id).onclick = () => {
      const cur = (selObjs().find((o) => o.type === 'text') || S.textStyle)[prop];
      applyText(prop, !cur);
    };
  }
  $('t-color').oninput = () => applyText('color', $('t-color').value, false);
  $('t-color').onchange = () => applyText('color', $('t-color').value);
  $('s-width').onchange = () => applyStroke('lw', +$('s-width').value);
  $('s-color').oninput = () => applyStroke('color', $('s-color').value, false);
  $('s-color').onchange = () => applyStroke('color', $('s-color').value);
  const fill = (final) => {
    for (const o of selObjs()) if (o.type === 'whiteout') o.color = $('f-color').value;
    refresh();
    if (final) commit();
  };
  $('f-color').oninput = () => fill(false);
  $('f-color').onchange = () => fill(true);
  $('btn-del').onclick = deleteSelection;
  $('btn-dup').onclick = () => run('duplicate');

  // Viewer
  viewer.addEventListener('pointerdown', onPointerDown);
  viewer.addEventListener('pointermove', onHover);
  viewer.addEventListener('pointerleave', hideHover);
  let scrollQueued = false;
  viewer.addEventListener('scroll', () => {
    if (scrollQueued || !S.doc) return;
    scrollQueued = true;
    requestAnimationFrame(() => {
      scrollQueued = false;
      if (document.activeElement !== $('page-num')) $('page-num').value = String(currentPageIndex() + 1);
    });
  });
  viewer.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey) || !S.doc) return;
    e.preventDefault();
    zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1);
  }, { passive: false });

  window.addEventListener('keydown', onKeyDown);

  // Copy / cut / paste of added objects (page text and text fields keep their normal behaviour)
  const ownsClipboard = () => S.sel.size > 0 && !inField() && window.getSelection().isCollapsed;
  document.addEventListener('copy', (e) => {
    if (!ownsClipboard()) return;
    S.clipboard = selObjs().map(cloneForCopy);
    e.preventDefault();
  });
  document.addEventListener('cut', (e) => {
    if (!ownsClipboard()) return;
    S.clipboard = selObjs().map(cloneForCopy);
    e.preventDefault();
    deleteSelection();
  });
  document.addEventListener('paste', (e) => {
    if (inField() || !S.doc || isSignatureDialogOpen()) return;
    const file = [...(e.clipboardData ? e.clipboardData.files : [])].find((f) => f.type.startsWith('image/'));
    if (file) {
      e.preventDefault();
      addImageFile(file);
    } else if (S.clipboard.length) {
      e.preventDefault();
      pasteObjects(S.clipboard, currentPageIndex());
    }
  });

  // Drag and drop: a PDF opens, an image is added to the page
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    const dt = e.dataTransfer;
    const file = dt && dt.files[0];
    if (!file) {
      // Drops from another system (e.g. Windows Explorer into WSL) may carry only a path or file:// link.
      const ref = dt ? (dt.getData('text/uri-list') || dt.getData('text/plain') || '').split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#')) : '';
      if (native && ref && /\.pdf\s*$/i.test(ref)) return openPath(ref.trim());
      return toast('Nothing could be read from that drop. Use Open (Ctrl+O) instead.', true);
    }
    if (file.type.startsWith('image/')) return addImageFile(file);
    if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) return toast('Only PDF files can be opened.', true);
    finishEdit();
    if (!(await confirmDiscard())) return;
    try {
      const path = native ? native.pathForFile(file) || null : null;
      const data = new Uint8Array(await file.arrayBuffer());
      if (!data.length && path) await loadPdf(await native.readFile(path));
      else await loadPdf({ name: file.name, path, data });
    } catch (err) {
      toast(err.message || 'Could not open that file.', true);
    }
  });

  if (native) {
    native.onMenu(run);
    native.onOpenPath(openPath);
    native.initialFile().then((f) => { if (f) openPath(f); });
  } else {
    window.addEventListener('beforeunload', (e) => { if (isDirty()) e.preventDefault(); });
  }

  document.body.classList.add('no-doc', 'tool-select');
  updateToolbar();
  updateCtx();
}

wire();

// Handy for debugging from the dev tools console.
window.QE = { S, fonts: bank, OPS: pdfjs.OPS, renderPage, pages: () => P, loadPdf, save, setTool, setSel, travel, commit, refresh, buildPdf, startEdit, finishEdit };
