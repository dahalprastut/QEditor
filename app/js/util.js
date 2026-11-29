// Small shared helpers: matrices, colours, fonts, images, freehand paths.

export const LINE_HEIGHT = 1.2;

// The three font families map onto the PDF standard fonts, so saved text
// needs no embedded font files. The CSS stacks pick metric-compatible faces
// ("QE Sans" is the Liberation Sans bundled with pdf.js, same widths as Helvetica).
export const FONTS = {
  sans: '"QE Sans", Helvetica, Arial, "Liberation Sans", "Nimbus Sans", sans-serif',
  serif: '"Times New Roman", Times, "Liberation Serif", "Nimbus Roman", serif',
  mono: '"Courier New", Courier, "Liberation Mono", "Nimbus Mono PS", monospace',
};

/** Document fonts available on screen: font key -> CSS family name (filled by fonts.js). */
export const fontFaces = new Map();

/** CSS font-family list for a text object: its original font first, then a close standard one. */
export function fontStack(o) {
  const fam = o.font && fontFaces.get(o.font);
  const base = FONTS[o.family] || FONTS.sans;
  return fam ? `"${fam}", ${base}` : base;
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const uid = () => Math.random().toString(36).slice(2, 10);

/* ---------- 2D affine matrices [a b c d e f] ---------- */
export function mul(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}
export function invert(m) {
  const d = m[0] * m[3] - m[1] * m[2];
  return [
    m[3] / d,
    -m[1] / d,
    -m[2] / d,
    m[0] / d,
    (m[2] * m[5] - m[4] * m[3]) / d,
    (m[4] * m[1] - m[5] * m[0]) / d,
  ];
}

/* ---------- Colours ---------- */
export function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
export function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('');
}

/* ---------- Text metrics ---------- */
export function cssFont(o, size = o.size) {
  return `${o.italic ? 'italic ' : ''}${o.bold ? 'bold ' : ''}${size}px ${fontStack(o)}`;
}

const baselineCache = new Map();
/** Distance from the top of a text box to its first baseline, as a fraction of the font size. */
export function baselineRatio(o) {
  const key = `${fontStack(o)}|${!!o.bold}|${!!o.italic}`;
  if (baselineCache.has(key)) return baselineCache.get(key);
  const box = document.createElement('div');
  box.style.cssText = `position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;font:${cssFont(o, 200)};line-height:${LINE_HEIGHT}`;
  const probe = document.createElement('span');
  probe.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
  box.append('Hg', probe);
  document.body.append(box);
  const ratio = (probe.getBoundingClientRect().top - box.getBoundingClientRect().top) / 200;
  box.remove();
  baselineCache.set(key, ratio);
  return ratio;
}

let measureCtx;
export function textWidth(str, font) {
  measureCtx ||= document.createElement('canvas').getContext('2d');
  measureCtx.font = font;
  measureCtx.fontKerning = 'none'; // PDFs don't kern; measure the way they place glyphs
  return measureCtx.measureText(str).width;
}
/** Size of a text object in points. */
export function textSize(o) {
  const lines = o.text.split('\n');
  const font = cssFont(o, 100);
  let w = 0;
  const ls = o.ls || 0; // letter spacing, applied after every character (like PDF's Tc)
  for (const l of lines) w = Math.max(w, (textWidth(l, font) * o.size) / 100 + [...l].length * ls);
  return { w, h: lines.length * LINE_HEIGHT * o.size };
}

/* ---------- Images ---------- */
export function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('That image could not be read.'));
    img.src = src;
  });
}
function readAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
/** Reads an image file into a PNG/JPEG data URL (anything else is converted to PNG). */
export async function imageFileToAsset(file, maxDim = 2600) {
  const original = await readAsDataUrl(file);
  const img = await loadImage(original);
  const big = Math.max(img.naturalWidth, img.naturalHeight) > maxDim;
  if (file.type === 'image/jpeg' && !big) {
    return { dataUrl: original, w: img.naturalWidth, h: img.naturalHeight };
  }
  const k = big ? maxDim / Math.max(img.naturalWidth, img.naturalHeight) : 1;
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * k);
  c.height = Math.round(img.naturalHeight * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  const jpeg = file.type === 'image/jpeg';
  return { dataUrl: c.toDataURL(jpeg ? 'image/jpeg' : 'image/png', 0.9), w: c.width, h: c.height };
}
export function dataUrlToBytes(dataUrl) {
  const bin = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
/** Crops a canvas to its non-transparent pixels. Returns null when it is blank. */
export function trimCanvas(canvas, pad = 6) {
  const { width: w, height: h } = canvas;
  const d = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (d[(y * w + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad);
  x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(h - 1, y1 + pad);
  const out = document.createElement('canvas');
  out.width = x1 - x0 + 1;
  out.height = y1 - y0 + 1;
  out.getContext('2d').drawImage(canvas, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}

/* ---------- Freehand paths ---------- */
/**
 * Drawing commands for a path object, scaled to its current size:
 * ['M', x, y] | ['L', x, y] | ['Q', cx, cy, x, y]
 */
export function pathCommands(o) {
  const sx = o.w / o.w0;
  const sy = o.h / o.h0;
  const P = o.pts.map(([x, y]) => [x * sx, y * sy]);
  if (P.length === 1) return [['M', P[0][0], P[0][1]], ['L', P[0][0] + 0.01, P[0][1]]];
  const cmds = [['M', P[0][0], P[0][1]]];
  if (!o.smooth || P.length < 3) {
    for (let i = 1; i < P.length; i++) cmds.push(['L', P[i][0], P[i][1]]);
    return cmds;
  }
  for (let i = 1; i < P.length - 1; i++) {
    cmds.push(['Q', P[i][0], P[i][1], (P[i][0] + P[i + 1][0]) / 2, (P[i][1] + P[i + 1][1]) / 2]);
  }
  const last = P[P.length - 1];
  cmds.push(['L', last[0], last[1]]);
  return cmds;
}
export function pathD(o) {
  return pathCommands(o).map((c) => c[0] + c.slice(1).map((n) => +n.toFixed(2)).join(' ')).join('');
}
/** Builds a path object's geometry from absolute page points. */
export function pathFromPoints(points) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of points) {
    x0 = Math.min(x0, x); y0 = Math.min(y0, y);
    x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  }
  const w = Math.max(x1 - x0, 0.5);
  const h = Math.max(y1 - y0, 0.5);
  return {
    x: x0, y: y0, w, h, w0: w, h0: h,
    pts: points.map(([x, y]) => [+(x - x0).toFixed(2), +(y - y0).toFixed(2)]),
  };
}
