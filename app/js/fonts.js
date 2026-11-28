// Keeps the document's own fonts so edited text looks exactly like the original.
//
// pdf.js hands us each font as an OpenType file whose character map is keyed by
// internal codes, not by real characters. From the page's drawing operations we
// learn which character each code stands for, and rebuild the font's character
// map so typing "A" draws the original "A". The rebuilt font is used on screen
// (as a CSS font) and embedded into the saved PDF.

import { fontFaces } from './util.js';

export const bank = new Map(); // loadedName -> entry

let OPS = null;
let docId = 0;
export function setOps(ops) {
  OPS = ops;
}
export function resetFonts() {
  for (const e of bank.values()) if (e.face) document.fonts.delete(e.face);
  bank.clear();
  fontFaces.clear();
  docId++;
}

/* ---------- Which font is it? ---------- */

const STD = {
  Helvetica: ['Helvetica', 'HelveticaBold', 'HelveticaOblique', 'HelveticaBoldOblique'],
  Times: ['TimesRoman', 'TimesRomanBold', 'TimesRomanItalic', 'TimesRomanBoldItalic'],
  Courier: ['Courier', 'CourierBold', 'CourierOblique', 'CourierBoldOblique'],
};

function describe(f) {
  const name = String(f.name || '').replace(/^[A-Z]{6}\+/, '');
  const n = name.toLowerCase();
  const bold = /bold|black|heavy|semibold|demi/.test(n) || !!f.bold || !!f.black;
  const italic = /italic|oblique|kursiv/.test(n) || !!f.italic;
  let family = 'sans';
  if (f.isMonospace || /mono|courier|consol|menlo|typewriter/.test(n)) family = 'mono';
  else if (!/sans|arial|helvet|verdana|tahoma|calibri|segoe/.test(n) &&
    (f.isSerifFont || /times|serif|georgia|garamond|palatino|minion|cambria|roman|century|charter|baskerville|book|cmr\d|cmbx|cmti/.test(n))) family = 'serif';

  // A standard font the PDF only names (not embedded: those carry a "ABCDEF+" subset tag),
  // or any font whose file is missing: write the matching standard PDF font by name.
  const standardName = /^(helvetica|arial|arialmt|times|timesnewroman|timesnewromanps|courier|couriernew|couriernewps)([-,].*)?$/i.test(name.replace(/\s+/g, ''));
  let std = null;
  if (f.missingFile || (standardName && !/^[A-Z]{6}\+/.test(String(f.name || '')))) {
    const base = /courier/.test(n) ? 'Courier' : /times/.test(n) ? 'Times' : /helvet|arial/.test(n) ? 'Helvetica' : null;
    if (base) std = STD[base][(bold ? 1 : 0) + (italic ? 2 : 0)];
  }
  return { name, style: { family, bold, italic }, std };
}

/* ---------- Reading the page's glyphs ---------- */

/** Learns, for every font used on the page, which internal code draws which character. */
export async function scanPage(page) {
  const myDoc = docId;
  const ol = await page.getOperatorList();
  if (myDoc !== docId) return;
  const found = new Map(); // loadedName -> Map(codepoint -> fontCharCode)
  const stack = [];
  let font = null;
  for (let i = 0; i < ol.fnArray.length; i++) {
    const fn = ol.fnArray[i];
    if (fn === OPS.save) stack.push(font);
    else if (fn === OPS.restore) font = stack.length ? stack.pop() : font;
    else if (fn === OPS.setFont) font = ol.argsArray[i][0];
    else if (fn === OPS.showText && font) {
      let m = found.get(font);
      if (!m) found.set(font, (m = new Map()));
      for (const g of ol.argsArray[i][0]) {
        if (!g || typeof g !== 'object' || !g.unicode || !g.fontChar || g.isInFont === false) continue;
        const cps = [...g.unicode];
        const fc = [...g.fontChar];
        if (cps.length !== 1 || fc.length !== 1) continue;
        const cp = cps[0].codePointAt(0);
        if (!m.has(cp)) m.set(cp, fc[0].codePointAt(0));
      }
    }
  }
  for (const [key, map] of found) {
    let f;
    try {
      f = page.commonObjs.has(key) ? page.commonObjs.get(key) : null;
    } catch {
      f = null;
    }
    if (f) await addFont(key, f, map);
  }
}

async function addFont(key, f, map) {
  let e = bank.get(key);
  if (!e) {
    e = { key, ...describe(f), glyphs: new Map(), cps: new Set(), bytes: null, face: null, family: null, version: 0, installed: false };
    bank.set(key, e);
    if (!e.std && !f.isType3Font) useInstalled(e);
  }
  let added = false;
  for (const [cp, fc] of map) {
    if (!e.glyphs.has(cp)) {
      e.glyphs.set(cp, fc);
      added = true;
    }
  }
  if (!added || !f.data || f.isType3Font || e.installed) return;

  let rebuilt;
  try {
    rebuilt = rebuildFont(new Uint8Array(f.data), e.glyphs);
  } catch (err) {
    console.warn('font rebuild failed', key, err);
    return;
  }
  if (!rebuilt) return;
  const family = `QE ${key} ${++e.version}`;
  const face = new FontFace(family, rebuilt.bytes, {
    weight: e.style.bold ? '700' : '400',
    style: e.style.italic ? 'italic' : 'normal',
  });
  try {
    await face.load();
  } catch (err) {
    console.warn('font load failed', key, err);
    return;
  }
  if (bank.get(key) !== e || e.installed) return; // another document was opened, or the installed font won
  setFace(e, face, family, rebuilt.bytes, rebuilt.cps);
}

function setFace(e, face, family, bytes, cps) {
  document.fonts.add(face);
  if (e.face) document.fonts.delete(e.face);
  e.face = face;
  e.family = family;
  e.bytes = bytes;
  e.cps = cps;
  fontFaces.set(e.key, family);
}

/**
 * PDFs usually carry only the letters they use. If the same font is installed on this
 * computer, use that instead, so any letter can be typed in it (as Word does).
 */
async function useInstalled(e) {
  const myDoc = docId;
  if (!window.api || !window.api.installedFont || !window.fontkit || !e.name) return;
  let bytes;
  try {
    bytes = await window.api.installedFont(e.name);
  } catch {
    return;
  }
  if (!bytes || myDoc !== docId || bank.get(e.key) !== e) return;
  let cps;
  try {
    const font = window.fontkit.create(bytes);
    if (!font.characterSet) return; // a font collection, not a single font
    cps = new Set(font.characterSet);
  } catch {
    return;
  }
  const family = `QE ${e.key} ${++e.version}`;
  const face = new FontFace(family, bytes, { weight: e.style.bold ? '700' : '400', style: e.style.italic ? 'italic' : 'normal' });
  try {
    await face.load();
  } catch {
    return;
  }
  if (myDoc !== docId || bank.get(e.key) !== e) return;
  e.installed = true;
  setFace(e, face, family, bytes, cps);
}

export function fontEntry(key) {
  return key ? bank.get(key) || null : null;
}

/* ---------- OpenType plumbing ---------- */

function readTables(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = v.getUint16(4);
  const tables = [];
  for (let i = 0; i < n; i++) {
    const r = 12 + i * 16;
    const tag = String.fromCharCode(b[r], b[r + 1], b[r + 2], b[r + 3]);
    const off = v.getUint32(r + 8);
    const len = v.getUint32(r + 12);
    tables.push({ tag, data: b.subarray(off, off + len) });
  }
  return { version: v.getUint32(0), tables };
}

/** All code -> glyph id mappings found in a cmap table. */
function readCmap(t) {
  const v = new DataView(t.buffer, t.byteOffset, t.byteLength);
  const out = new Map();
  const n = v.getUint16(2);
  for (let i = 0; i < n; i++) {
    const off = v.getUint32(4 + i * 8 + 4);
    const format = v.getUint16(off);
    if (format === 0) {
      for (let c = 0; c < 256; c++) {
        const g = t[off + 6 + c];
        if (g && !out.has(c)) out.set(c, g);
      }
    } else if (format === 4) {
      const segs = v.getUint16(off + 6) / 2;
      const ends = off + 14;
      const starts = ends + segs * 2 + 2;
      const deltas = starts + segs * 2;
      const ranges = deltas + segs * 2;
      for (let s = 0; s < segs; s++) {
        const end = v.getUint16(ends + s * 2);
        const start = v.getUint16(starts + s * 2);
        const delta = v.getInt16(deltas + s * 2);
        const ro = v.getUint16(ranges + s * 2);
        for (let c = start; c <= end && c !== 0xffff; c++) {
          let g;
          if (ro === 0) g = (c + delta) & 0xffff;
          else {
            const p = ranges + s * 2 + ro + (c - start) * 2;
            if (p + 2 > t.length) break;
            g = v.getUint16(p);
            if (g) g = (g + delta) & 0xffff;
          }
          if (g && !out.has(c)) out.set(c, g);
        }
      }
    } else if (format === 6) {
      const first = v.getUint16(off + 6);
      const count = v.getUint16(off + 8);
      for (let k = 0; k < count; k++) {
        const g = v.getUint16(off + 10 + k * 2);
        if (g && !out.has(first + k)) out.set(first + k, g);
      }
    } else if (format === 12) {
      const groups = v.getUint32(off + 12);
      for (let k = 0; k < groups; k++) {
        const p = off + 16 + k * 12;
        const s = v.getUint32(p);
        const e = v.getUint32(p + 4);
        const g0 = v.getUint32(p + 8);
        for (let c = s; c <= e && c - s < 65536; c++) if (!out.has(c)) out.set(c, g0 + (c - s));
      }
    }
  }
  return out;
}

/** A cmap with a Windows Unicode BMP subtable (format 4) and a full one (format 12). */
function writeCmap(map) {
  const codes = [...map.keys()].sort((a, b) => a - b);
  const runs = []; // [start, end, firstGid]
  for (const c of codes) {
    const g = map.get(c);
    const r = runs[runs.length - 1];
    if (r && c === r[1] + 1 && g === r[2] + (c - r[0])) r[1] = c;
    else runs.push([c, c, g]);
  }
  const bmp = runs.filter((r) => r[1] <= 0xfffe);
  const segs = [...bmp.map((r) => [r[0], r[1], (r[2] - r[0]) & 0xffff]), [0xffff, 0xffff, 1]];
  const f4len = 16 + segs.length * 8;
  const f12len = 16 + runs.length * 12;
  const out = new Uint8Array(4 + 16 + f4len + f12len);
  const v = new DataView(out.buffer);
  v.setUint16(0, 0);
  v.setUint16(2, 2);
  v.setUint16(4, 3); v.setUint16(6, 1); v.setUint32(8, 20);
  v.setUint16(12, 3); v.setUint16(14, 10); v.setUint32(16, 20 + f4len);
  let p = 20;
  const n = segs.length;
  const es = 2 ** Math.floor(Math.log2(n));
  v.setUint16(p, 4); v.setUint16(p + 2, f4len); v.setUint16(p + 4, 0);
  v.setUint16(p + 6, n * 2); v.setUint16(p + 8, es * 2); v.setUint16(p + 10, Math.log2(es)); v.setUint16(p + 12, n * 2 - es * 2);
  p += 14;
  for (const s of segs) { v.setUint16(p, s[1]); p += 2; }
  p += 2; // reserved pad
  for (const s of segs) { v.setUint16(p, s[0]); p += 2; }
  for (const s of segs) { v.setUint16(p, s[2]); p += 2; }
  for (let k = 0; k < n; k++) { v.setUint16(p, 0); p += 2; }
  v.setUint16(p, 12); v.setUint16(p + 2, 0); v.setUint32(p + 4, f12len); v.setUint32(p + 8, 0); v.setUint32(p + 12, runs.length);
  p += 16;
  for (const r of runs) { v.setUint32(p, r[0]); v.setUint32(p + 4, r[1]); v.setUint32(p + 8, r[2]); p += 12; }
  return out;
}

function checksum(b) {
  let sum = 0;
  const padded = b.length % 4 ? new Uint8Array(b.length + 4 - (b.length % 4)) : b;
  if (padded !== b) padded.set(b);
  const v = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  for (let i = 0; i < padded.length; i += 4) sum = (sum + v.getUint32(i)) >>> 0;
  return sum;
}

function writeFont(version, tables) {
  tables = [...tables].sort((a, b) => (a.tag < b.tag ? -1 : 1));
  const n = tables.length;
  let size = 12 + n * 16;
  for (const t of tables) size += (t.data.length + 3) & ~3;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  const es = 2 ** Math.floor(Math.log2(n));
  v.setUint32(0, version);
  v.setUint16(4, n); v.setUint16(6, es * 16); v.setUint16(8, Math.log2(es)); v.setUint16(10, n * 16 - es * 16);
  let off = 12 + n * 16;
  let headOff = -1;
  tables.forEach((t, i) => {
    const data = t.tag === 'head' ? t.data.slice() : t.data;
    if (t.tag === 'head') { new DataView(data.buffer).setUint32(8, 0); headOff = off; }
    const r = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[r + k] = t.tag.charCodeAt(k);
    v.setUint32(r + 4, checksum(data));
    v.setUint32(r + 8, off);
    v.setUint32(r + 12, data.length);
    out.set(data, off);
    off += (data.length + 3) & ~3;
  });
  if (headOff >= 0) v.setUint32(headOff + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}

/** Returns { bytes, cps } with a character map keyed by real characters, or null. */
export function rebuildFont(bytes, glyphs) {
  const { version, tables } = readTables(bytes);
  const cmap = tables.find((t) => t.tag === 'cmap');
  if (!cmap) return null;
  const old = readCmap(cmap.data);
  const map = new Map();
  for (const [cp, fc] of glyphs) {
    const g = old.get(fc);
    if (g) map.set(cp, g);
  }
  if (!map.size) return null;
  const rest = tables.filter((t) => t.tag !== 'cmap' && t.tag !== 'DSIG');
  return { bytes: writeFont(version, [...rest, { tag: 'cmap', data: writeCmap(map) }]), cps: new Set(map.keys()) };
}
