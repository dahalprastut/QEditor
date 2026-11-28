// Signature dialog: draw, type or import a signature. Resolves to a transparent PNG.
import { imageFileToAsset, loadImage, trimCanvas } from './util.js';

const STORE_KEY = 'qeditor.signatures';
const MAX_SAVED = 5;
const SIG_FONTS = ['Sig Dancing', 'Sig Vibes', 'Sig Caveat'];

const $ = (id) => document.getElementById(id);

let resolveOpen = null;
let tab = 'draw';
let inkColor = '#111111';
let strokes = [];
let typedFont = SIG_FONTS[0];
let importedImage = null; // HTMLImageElement

function loadSaved() {
  try {
    const v = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
    return Array.isArray(v) ? v.filter((s) => typeof s === 'string') : [];
  } catch {
    return [];
  }
}
function storeSaved(list) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(list.slice(0, MAX_SAVED)));
  } catch {
    /* storage full or unavailable: signatures simply are not remembered */
  }
}

function renderSaved() {
  const list = loadSaved();
  $('sig-saved-wrap').hidden = list.length === 0;
  $('sig-saved').replaceChildren(
    ...list.map((dataUrl) => {
      const item = document.createElement('div');
      item.className = 'sig-item';
      item.title = 'Use this signature';
      const img = document.createElement('img');
      img.src = dataUrl;
      const x = document.createElement('button');
      x.className = 'x';
      x.textContent = '×';
      x.title = 'Forget this signature';
      x.onclick = (e) => {
        e.stopPropagation();
        storeSaved(loadSaved().filter((s) => s !== dataUrl));
        renderSaved();
      };
      item.onclick = () => finish(dataUrl, false);
      item.append(img, x);
      return item;
    }),
  );
}

/* ---------- Draw ---------- */
function redrawPad() {
  const c = $('sig-canvas');
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.strokeStyle = inkColor;
  ctx.fillStyle = inkColor;
  ctx.lineWidth = 5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const s of strokes) {
    if (s.length === 1) {
      ctx.beginPath();
      ctx.arc(s[0][0], s[0][1], 2.5, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.beginPath();
    ctx.moveTo(s[0][0], s[0][1]);
    for (let i = 1; i < s.length - 1; i++) {
      ctx.quadraticCurveTo(s[i][0], s[i][1], (s[i][0] + s[i + 1][0]) / 2, (s[i][1] + s[i + 1][1]) / 2);
    }
    ctx.lineTo(s[s.length - 1][0], s[s.length - 1][1]);
    ctx.stroke();
  }
}
function initPad() {
  const c = $('sig-canvas');
  const pos = (e) => {
    const r = c.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * c.width, ((e.clientY - r.top) / r.height) * c.height];
  };
  let current = null;
  c.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    c.setPointerCapture(e.pointerId);
    current = [pos(e)];
    strokes.push(current);
    redrawPad();
    updateOk();
  });
  c.addEventListener('pointermove', (e) => {
    if (!current) return;
    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of events.length ? events : [e]) current.push(pos(ev));
    redrawPad();
  });
  const end = () => { current = null; };
  c.addEventListener('pointerup', end);
  c.addEventListener('pointercancel', end);
  $('sig-clear').onclick = () => {
    strokes = [];
    redrawPad();
    updateOk();
  };
  for (const sw of $('sig-colors').children) {
    sw.onclick = () => {
      inkColor = sw.dataset.color;
      for (const s of $('sig-colors').children) s.classList.toggle('active', s === sw);
      redrawPad();
      renderFonts();
    };
  }
}

/* ---------- Type ---------- */
function renderFonts() {
  const text = $('sig-text').value.trim() || 'Your name';
  $('sig-fonts').replaceChildren(
    ...SIG_FONTS.map((f) => {
      const b = document.createElement('button');
      b.className = 'sig-font' + (f === typedFont ? ' active' : '');
      b.style.fontFamily = `"${f}", cursive`;
      b.style.color = inkColor;
      b.textContent = text;
      b.onclick = () => {
        typedFont = f;
        renderFonts();
      };
      return b;
    }),
  );
}
async function typedCanvas() {
  const text = $('sig-text').value.trim();
  if (!text) return null;
  const font = `160px "${typedFont}", cursive`;
  try {
    await document.fonts.load(font, text);
  } catch { /* fall back to whatever cursive font exists */ }
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  ctx.font = font;
  c.width = Math.ceil(ctx.measureText(text).width + 160);
  c.height = 400;
  ctx.font = font;
  ctx.fillStyle = inkColor;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 80, 200);
  return c;
}

/* ---------- Image ---------- */
function importedCanvas() {
  if (!importedImage) return null;
  const img = importedImage;
  const k = Math.min(1, 1400 / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * k);
  c.height = Math.round(img.naturalHeight * k);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, c.width, c.height);
  if ($('sig-image-clean').checked) {
    const id = ctx.getImageData(0, 0, c.width, c.height);
    const d = id.data;
    // Paper brightness: a high percentile of luminance.
    const hist = new Uint32Array(256);
    for (let i = 0; i < d.length; i += 4) hist[Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2])]++;
    let acc = 0, paper = 255;
    const target = (d.length / 4) * 0.25;
    for (let v = 255; v >= 0; v--) {
      acc += hist[v];
      if (acc >= target) { paper = v; break; }
    }
    for (let i = 0; i < d.length; i += 4) {
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      let a = (paper - lum) / (paper * 0.45 + 1);
      a = a < 0.14 ? 0 : Math.min(1, a * 1.25);
      d[i + 3] = Math.round(d[i + 3] * a);
    }
    ctx.putImageData(id, 0, 0);
  }
  return c;
}

/* ---------- Dialog ---------- */
function setTab(name) {
  tab = name;
  for (const t of document.querySelectorAll('#sig-modal .tab')) t.classList.toggle('active', t.dataset.tab === name);
  for (const p of document.querySelectorAll('#sig-modal .tabpane')) p.hidden = p.dataset.pane !== name;
  if (name === 'type') {
    renderFonts();
    $('sig-text').focus();
  }
  updateOk();
}
function updateOk() {
  $('sig-ok').disabled =
    (tab === 'draw' && strokes.length === 0) ||
    (tab === 'type' && !$('sig-text').value.trim()) ||
    (tab === 'image' && !importedImage);
}

async function finish(dataUrl, remember) {
  if (dataUrl && remember) storeSaved([dataUrl, ...loadSaved().filter((s) => s !== dataUrl)]);
  $('sig-modal').hidden = true;
  const done = resolveOpen;
  resolveOpen = null;
  if (!done) return;
  if (!dataUrl) return done(null);
  const img = await loadImage(dataUrl);
  done({ dataUrl, w: img.naturalWidth, h: img.naturalHeight });
}

async function accept() {
  let canvas = null;
  if (tab === 'draw') canvas = strokes.length ? $('sig-canvas') : null;
  else if (tab === 'type') canvas = await typedCanvas();
  else canvas = importedCanvas();
  const trimmed = canvas && trimCanvas(canvas, 8);
  if (!trimmed) return;
  finish(trimmed.toDataURL('image/png'), $('sig-remember').checked);
}

export function initSignatureDialog() {
  initPad();
  for (const t of document.querySelectorAll('#sig-modal .tab')) t.onclick = () => setTab(t.dataset.tab);
  $('sig-text').addEventListener('input', () => {
    renderFonts();
    updateOk();
  });
  $('sig-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') accept();
  });
  $('sig-close').onclick = () => finish(null);
  $('sig-modal').addEventListener('pointerdown', (e) => {
    if (e.target === $('sig-modal')) finish(null);
  });
  $('sig-ok').onclick = accept;

  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/png,image/jpeg,image/webp,image/bmp';
  input.onchange = async () => {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    try {
      const asset = await imageFileToAsset(file, 2000);
      importedImage = await loadImage(asset.dataUrl);
      $('sig-image-preview').src = asset.dataUrl;
      $('sig-image-preview').hidden = false;
      $('sig-image-pick').textContent = 'Choose a different picture…';
    } catch {
      importedImage = null;
    }
    updateOk();
  };
  $('sig-image-pick').onclick = () => input.click();
}

export function isSignatureDialogOpen() {
  return !$('sig-modal').hidden;
}
export function closeSignatureDialog() {
  finish(null);
}

/** Opens the dialog. Resolves to { dataUrl, w, h } or null if cancelled. */
export function pickSignature() {
  if (resolveOpen) resolveOpen(null);
  strokes = [];
  redrawPad();
  renderSaved();
  setTab(tab);
  $('sig-modal').hidden = false;
  return new Promise((resolve) => {
    resolveOpen = resolve;
  });
}
