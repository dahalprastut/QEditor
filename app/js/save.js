// Writes the edits into a copy of the original PDF using pdf-lib.
import {
  LINE_HEIGHT, baselineRatio, cssFont, dataUrlToBytes, hexToRgb, invert, pathCommands, textSize, textWidth,
} from './util.js';

const L = window.PDFLib;

const STANDARD = {
  sans: ['Helvetica', 'HelveticaBold', 'HelveticaOblique', 'HelveticaBoldOblique'],
  serif: ['TimesRoman', 'TimesRomanBold', 'TimesRomanItalic', 'TimesRomanBoldItalic'],
  mono: ['Courier', 'CourierBold', 'CourierOblique', 'CourierBoldOblique'],
};

const color = (hex) => {
  const [r, g, b] = hexToRgb(hex);
  return L.rgb(r / 255, g / 255, b / 255);
};

/** Text the standard fonts cannot encode (e.g. non-Latin scripts) is saved as a sharp image instead. */
function rasterizeText(o) {
  const k = 4;
  const pad = o.size * 0.3;
  const { w, h } = textSize(o);
  const c = document.createElement('canvas');
  c.width = Math.ceil((w + pad * 2) * k);
  c.height = Math.ceil((h + pad) * k);
  const ctx = c.getContext('2d');
  ctx.scale(k, k);
  ctx.font = cssFont(o);
  ctx.letterSpacing = (o.ls || 0) + 'px';
  ctx.fontKerning = 'none';
  ctx.fillStyle = o.color;
  const base = baselineRatio(o) * o.size;
  o.text.split('\n').forEach((line, i) => ctx.fillText(line, pad, base + i * LINE_HEIGHT * o.size));
  return { dataUrl: c.toDataURL('image/png'), x: o.x - pad, y: o.y, w: c.width / k, h: c.height / k };
}

/**
 * @param bytes    original PDF bytes
 * @param objects  edit objects (page coordinates are top-left based, in points)
 * @param assets   Map of asset id -> { dataUrl }
 * @param transforms  per page: pdf.js viewport transform at scale 1 (PDF space -> page space)
 * @param fonts    Map of font key -> document font entry (see fonts.js)
 */
export async function buildPdf({ bytes, objects, assets, transforms, fonts: docFonts = new Map() }) {
  if (!objects.length) return bytes;

  let pdf;
  try {
    pdf = await L.PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    if (/encrypt/i.test(String(err && err.message))) {
      throw new Error('This PDF is encrypted, so edits cannot be saved into it.');
    }
    throw err;
  }
  const pages = pdf.getPages();

  const fonts = new Map();
  const standard = async (name) => {
    if (!fonts.has(name)) fonts.set(name, await pdf.embedFont(L.StandardFonts[name]));
    return fonts.get(name);
  };
  /** The closest standard PDF font for a text object's family, weight and slant. */
  const fontFor = (o) => standard(STANDARD[o.family || 'sans'][(o.bold ? 1 : 0) + (o.italic ? 2 : 0)]);
  /** The document's own font, embedded once. Returns null when it cannot be used. */
  const customFont = async (entry) => {
    const id = 'doc:' + entry.key;
    if (!fonts.has(id)) {
      let f = null;
      try {
        if (!window.fontkit) throw new Error('fontkit missing');
        pdf.registerFontkit(window.fontkit);
        // An installed font is complete (large): embed only the letters used. pdf-lib's
        // subsetting is reliable for TrueType outlines, so CFF-based fonts go in whole.
        const cff = entry.bytes[0] === 0x4f && entry.bytes[1] === 0x54; // "OT"TO
        f = await pdf.embedFont(entry.bytes, { subset: entry.installed && !cff });
      } catch (err) {
        console.warn('could not embed document font', entry.name, err);
      }
      fonts.set(id, f);
    }
    return fonts.get(id);
  };
  const canEncode = (font, text) => {
    try {
      font.encodeText(text);
      return true;
    } catch {
      return false;
    }
  };
  /**
   * Splits each line into runs of [font, text]: characters the document font has use it,
   * others use the closest standard font. Returns null if some character fits no font.
   */
  const layoutRuns = async (t) => {
    const entry = t.font ? docFonts.get(t.font) : null;
    const fallback = entry && entry.std ? await standard(entry.std) : await fontFor(t);
    const custom = entry && entry.bytes && !entry.std ? await customFont(entry) : null;
    const lines = [];
    for (const line of t.text.split('\n')) {
      const runs = [];
      for (const ch of line) {
        const font = custom && entry.cps.has(ch.codePointAt(0)) ? custom : fallback;
        const last = runs[runs.length - 1];
        if (last && last[0] === font) last[1] += ch;
        else runs.push([font, ch]);
      }
      for (const [font, text] of runs) if (!canEncode(font, text)) return null;
      lines.push(runs);
    }
    return lines;
  };
  const images = new Map();
  const imageFor = async (dataUrl) => {
    if (!images.has(dataUrl)) {
      const data = dataUrlToBytes(dataUrl);
      images.set(dataUrl, dataUrl.startsWith('data:image/jpeg') ? await pdf.embedJpg(data) : await pdf.embedPng(data));
    }
    return images.get(dataUrl);
  };

  const drawImage = async (page, dataUrl, r) => {
    const img = await imageFor(dataUrl);
    page.pushOperators(L.pushGraphicsState(), L.concatTransformationMatrix(1, 0, 0, -1, r.x, r.y + r.h));
    page.drawImage(img, { x: 0, y: 0, width: r.w, height: r.h });
    page.pushOperators(L.popGraphicsState());
  };
  const drawRect = (page, r, hex) => {
    page.drawRectangle({ x: r.x, y: r.y, width: r.w, height: r.h, color: color(hex), borderWidth: 0 });
  };

  for (let i = 0; i < pages.length; i++) {
    const list = objects.filter((o) => o.page === i);
    // A cover hides original text where it used to be, even if its replacement moved to another page.
    const covers = objects.filter((o) => o.cover && o.cover.page === i).map((o) => o.cover);
    if (!list.length && !covers.length) continue;
    const page = pages[i];

    // Each save is a "generation". Everything QEditor draws is tagged QE<gen>, and the
    // areas it covers are recorded with that number, so on reopening, text hidden under
    // a later cover can be told apart from the text you see (see applyHidden in app.js).
    const HIDDEN = L.PDFName.of('QEditorHidden');
    const old = page.node.lookup(HIDDEN);
    const record = old instanceof L.PDFArray ? old.asArray().map((v) => (v instanceof L.PDFNumber ? v.asNumber() : 0)) : [];
    let gen = 1;
    for (let k = 0; k + 5 <= record.length; k += 5) gen = Math.max(gen, record[k] + 1);
    const round = (v) => Math.round(v * 100) / 100;
    for (const r of [...covers, ...list.filter((o) => o.type === 'whiteout')]) record.push(gen, round(r.x), round(r.y), round(r.w), round(r.h));
    if (record.length) page.node.set(HIDDEN, pdf.context.obj(record));

    // From here on we draw in the same top-left based space the editor uses.
    page.pushOperators(L.pushGraphicsState(), L.concatTransformationMatrix(...invert(transforms[i])), L.beginMarkedContent(`QE${gen}`));

    for (const c of covers) drawRect(page, c, c.color);

    for (const o of list) {
      if (o.type === 'whiteout') {
        drawRect(page, o, o.color);
      } else if (o.type === 'image') {
        await drawImage(page, assets.get(o.asset).dataUrl, o);
      } else if (o.type === 'path') {
        const ops = [
          L.pushGraphicsState(),
          L.concatTransformationMatrix(1, 0, 0, 1, o.x, o.y),
          L.setStrokingColor(color(o.color)),
          L.setLineWidth(o.lw),
          L.setLineCap(L.LineCapStyle.Round),
          L.setLineJoin(L.LineJoinStyle.Round),
        ];
        let cx = 0, cy = 0;
        for (const c of pathCommands(o)) {
          if (c[0] === 'M') ops.push(L.moveTo(c[1], c[2]));
          else if (c[0] === 'L') ops.push(L.lineTo(c[1], c[2]));
          else {
            // quadratic -> cubic
            const [, qx, qy, x, y] = c;
            ops.push(L.appendBezierCurve(
              cx + (2 / 3) * (qx - cx), cy + (2 / 3) * (qy - cy),
              x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y),
              x, y,
            ));
          }
          cx = c[c.length - 2];
          cy = c[c.length - 1];
        }
        ops.push(L.stroke(), L.popGraphicsState());
        page.pushOperators(...ops);
      } else if (o.type === 'text') {
        const text = o.text.replace(/\t/g, '    ').replace(/ /g, ' ');
        if (!text.trim()) continue;
        const t = { ...o, text };
        const lines = await layoutRuns(t);
        if (!lines) {
          const r = rasterizeText(t);
          await drawImage(page, r.dataUrl, r);
          continue;
        }
        const baseY = t.y + baselineRatio(t) * t.size;
        page.pushOperators(L.pushGraphicsState(), L.concatTransformationMatrix(1, 0, 0, -1, t.x, baseY));
        const editorFont = cssFont(t);
        lines.forEach((runs, i) => {
          // Make each saved line exactly as wide as it looks in the editor: the PDF font's
          // own widths can differ slightly from the on-screen font's, so spread the
          // difference as character spacing.
          const text = runs.map((r) => r[1]).join('');
          const n = [...text].length;
          const onScreen = textWidth(text, editorFont) + n * (t.ls || 0);
          const inPdf = runs.reduce((sum, [font, str]) => sum + font.widthOfTextAtSize(str, t.size), 0);
          let ls = n ? (onScreen - inPdf) / n : 0;
          if (!Number.isFinite(ls) || Math.abs(ls) > 0.3 * t.size) ls = t.ls || 0;
          page.pushOperators(L.setCharacterSpacing(ls));
          let x = 0;
          for (const [font, str] of runs) {
            page.drawText(str, { x, y: -i * LINE_HEIGHT * t.size, size: t.size, font, color: color(t.color) });
            x += font.widthOfTextAtSize(str, t.size) + ls * [...str].length;
          }
        });
        page.pushOperators(L.popGraphicsState());
      }
    }

    page.pushOperators(L.endMarkedContent(), L.popGraphicsState());
  }

  return pdf.save();
}
