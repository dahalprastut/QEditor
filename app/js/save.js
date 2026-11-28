// Writes the edits into a copy of the original PDF using pdf-lib.
import {
  LINE_HEIGHT, baselineRatio, cssFont, dataUrlToBytes, hexToRgb, invert, pathCommands, textSize,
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
 */
export async function buildPdf({ bytes, objects, assets, transforms }) {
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
  const fontFor = async (o) => {
    const name = STANDARD[o.family || 'sans'][(o.bold ? 1 : 0) + (o.italic ? 2 : 0)];
    if (!fonts.has(name)) fonts.set(name, await pdf.embedFont(L.StandardFonts[name]));
    return fonts.get(name);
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

    // From here on we draw in the same top-left based space the editor uses.
    page.pushOperators(L.pushGraphicsState(), L.concatTransformationMatrix(...invert(transforms[i])));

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
        const font = await fontFor(t);
        let encodable = true;
        try {
          for (const line of text.split('\n')) font.encodeText(line);
        } catch {
          encodable = false;
        }
        if (!encodable) {
          const r = rasterizeText(t);
          await drawImage(page, r.dataUrl, r);
          continue;
        }
        const baseY = t.y + baselineRatio(t) * t.size;
        page.pushOperators(L.pushGraphicsState(), L.concatTransformationMatrix(1, 0, 0, -1, t.x, baseY));
        page.drawText(text, { x: 0, y: 0, size: t.size, font, color: color(t.color), lineHeight: LINE_HEIGHT * t.size });
        page.pushOperators(L.popGraphicsState());
      }
    }

    page.pushOperators(L.popGraphicsState());
  }

  return pdf.save();
}
