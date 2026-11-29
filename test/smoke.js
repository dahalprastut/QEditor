// End-to-end smoke test. Run with: npm test
// Builds a sample PDF, drives the real app window with real mouse/keyboard
// input, saves, then reopens the result and checks what was written.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PDFDocument, StandardFonts, rgb, degrees } = require('pdf-lib');

const OUT = process.env.QE_TEST_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'qeditor-test-'));
fs.mkdirSync(OUT, { recursive: true });
const SAMPLE = path.join(OUT, 'sample.pdf');
const SAVED = path.join(OUT, 'sample-edited.pdf');

// Keep the test away from the real user profile (saved signatures etc.).
app.setPath('userData', path.join(OUT, 'profile'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, ok, extra = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
}

async function makeSample() {
  const pdf = await PDFDocument.create();
  const helv = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const times = await pdf.embedFont(StandardFonts.TimesRomanItalic);
  const p1 = pdf.addPage([595, 842]);
  p1.drawText('Rental Agreement', { x: 60, y: 760, size: 26, font: bold });
  p1.drawText('This agreement is made between the landlord and the tenant.', { x: 60, y: 715, size: 12, font: helv });
  p1.drawText('The monthly rent is 1,200 dollars, due on the first day.', { x: 60, y: 695, size: 12, font: times });
  p1.drawRectangle({ x: 60, y: 610, width: 300, height: 40, color: rgb(0.1, 0.25, 0.55) });
  p1.drawText('White text on a blue banner', { x: 72, y: 624, size: 14, font: helv, color: rgb(1, 1, 1) });
  p1.drawText('Signature: ______________________', { x: 60, y: 200, size: 12, font: helv });
  p1.drawText('Date: ____________', { x: 360, y: 200, size: 12, font: helv });
  // An embedded subset font, like most PDFs from Word.
  pdf.registerFontkit(require('@pdf-lib/fontkit'));
  const embedded = await pdf.embedFont(fs.readFileSync(require.resolve('pdfjs-dist/standard_fonts/LiberationSans-Bold.ttf')), { subset: true });
  p1.drawText('Invoice Total Due', { x: 60, y: 560, size: 18, font: embedded });
  // A page stored sideways (/Rotate 90) whose text reads upright on screen.
  const p2 = pdf.addPage([595, 842]);
  p2.setRotation(degrees(90));
  p2.drawText('Second page, stored rotated by 90 degrees', { x: 300, y: 100, size: 16, font: helv, rotate: degrees(90) });
  fs.writeFileSync(SAMPLE, await pdf.save());
}

async function main() {
  await makeSample();
  process.argv.push(SAMPLE);
  require('../src/main.js');
  await app.whenReady();
  let win;
  for (let i = 0; i < 100 && !(win = BrowserWindow.getAllWindows()[0]); i++) await sleep(50);
  const wc = win.webContents;
  wc.on('console-message', (e) => { if (e.level === 'error' || e.level === 3) console.log('[renderer error]', e.message); });
  const js = (code) => wc.executeJavaScript(code, true);
  const waitFor = async (code, label, ms = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (await js(code)) return true; } catch { /* page still loading */ }
      await sleep(100);
    }
    check('wait: ' + label, false);
    return false;
  };
  const shot = async (name) => fs.writeFileSync(path.join(OUT, name + '.png'), (await wc.capturePage()).toPNG());
  const mouse = (type, x, y, extra = {}) => wc.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1, ...extra });
  const click = async (x, y) => { mouse('mouseDown', x, y); mouse('mouseUp', x, y); await sleep(120); };
  const dragLine = async (pts) => {
    mouse('mouseDown', pts[0][0], pts[0][1]);
    for (const [x, y] of pts.slice(1)) { mouse('mouseMove', x, y, { buttons: 1 }); await sleep(12); }
    const last = pts[pts.length - 1];
    mouse('mouseUp', last[0], last[1]);
    await sleep(150);
  };
  const key = async (keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    await sleep(120);
  };
  const center = (sel) => js(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  const clickEl = async (sel) => click(...(await center(sel)));
  // Screen position of a point given in page coordinates (points, top-left origin).
  // Scrolls the point into view first so the simulated mouse can reach it.
  const at = async (page, x, y) => {
    await js(`(() => { const v = document.getElementById('viewer'); const p = QE.pages()[${page}].el; v.scrollTop = Math.max(0, p.offsetTop + ${y} * QE.S.scale - v.clientHeight / 2); })()`);
    await sleep(350);
    return js(`(() => { const r = QE.pages()[${page}].el.getBoundingClientRect(); return [r.left + ${x} * QE.S.scale, r.top + ${y} * QE.S.scale]; })()`);
  };
  const count = () => js('QE.S.objects.length');

  await waitFor('window.QE && QE.S.doc && QE.pages()[0].lines', 'document loads and text is indexed');
  check('two pages', (await js('QE.pages().length')) === 2);
  await shot('01-opened');

  // --- Edit existing text -------------------------------------------------
  await clickEl('[data-tool="text"]');
  const line = await js(`(() => { const l = QE.pages()[0].lines.find((l) => l.text.startsWith('This agreement')); return { x: l.x, base: l.base, size: l.size, w: l.w }; })()`);
  await click(...(await at(0, line.x + 30, line.base - 3)));
  check('clicking page text starts editing it', await js('!!document.querySelector(".obj.text.editing")'));
  await js('document.execCommand("selectAll")');
  await wc.insertText('This agreement was EDITED in QEditor.');
  await sleep(100);

  // Bold heading line: detect style
  const head = await js(`(() => { const l = QE.pages()[0].lines.find((l) => l.text.startsWith('Rental')); return { x: l.x, base: l.base }; })()`);
  await click(...(await at(0, head.x + 40, head.base - 8)));
  await js('document.execCommand("selectAll")');
  await wc.insertText('Lease Agreement');
  // White on blue banner: colours should be sampled
  const banner = await js(`(() => { const l = QE.pages()[0].lines.find((l) => l.text.startsWith('White text')); return { x: l.x, base: l.base }; })()`);
  await click(...(await at(0, banner.x + 40, banner.base - 4)));
  await js('document.execCommand("selectAll")');
  await wc.insertText('Recoloured banner text');

  // Embedded subset font: the edit keeps it, even with letters it did not contain
  const inv = await js(`(() => { const l = QE.pages()[0].lines.find((l) => l.text.startsWith('Invoice')); return { x: l.x, base: l.base }; })()`);
  await click(...(await at(0, inv.x + 30, inv.base - 5)));
  await js('document.execCommand("selectAll")');
  await wc.insertText('Invoice Total Due Today');
  await key('Escape');
  const invObj = await js(`JSON.parse(JSON.stringify(QE.S.objects.find((o) => o.text === 'Invoice Total Due Today') || null))`);
  check('embedded font kept on edit', !!invObj && !!invObj.font && invObj.bold === true, JSON.stringify(invObj && { font: invObj.font, bold: invObj.bold }));

  // --- Add new text -------------------------------------------------------
  await click(...(await at(0, 80, 330)));
  await wc.insertText('A brand new note');
  await key('Escape');
  const objs1 = await js('JSON.parse(JSON.stringify(QE.S.objects))');
  check('four edited lines + one new text', objs1.length === 5, `got ${objs1.length}`);
  const headObj = objs1.find((o) => o.text === 'Lease Agreement');
  check('bold heading detected', !!headObj && headObj.bold === true && headObj.family === 'sans', JSON.stringify(headObj && { bold: headObj.bold, family: headObj.family, size: headObj.size }));
  const bannerObj = objs1.find((o) => o.text === 'Recoloured banner text');
  check('banner colours sampled', !!bannerObj && bannerObj.color.toLowerCase() === '#ffffff' && bannerObj.cover.color.toLowerCase() !== '#ffffff' && true && bannerObj.cover.color !== '#ffffff', JSON.stringify(bannerObj && { fg: bannerObj.color, bg: bannerObj.cover.color }));

  // Clicking existing text and leaving it unchanged must not alter the page
  const italic = await js(`(() => { const l = QE.pages()[0].lines.find((l) => l.text.startsWith('The monthly')); return { x: l.x, base: l.base }; })()`);
  await click(...(await at(0, italic.x + 40, italic.base - 3)));
  await key('Escape');
  check('untouched text is left alone', (await count()) === 5);

  // --- Check, draw, erase -------------------------------------------------
  await clickEl('[data-tool="check"]');
  await click(...(await at(0, 300, 400)));
  await clickEl('[data-tool="draw"]');
  const d0 = await at(0, 100, 450);
  await dragLine(Array.from({ length: 30 }, (_, i) => [d0[0] + i * 6, d0[1] + Math.sin(i / 3) * 18]));
  await clickEl('[data-tool="erase"]');
  const e0 = await at(0, 355, 640);
  const e1 = [e0[0] + 115 * (await js('QE.S.scale')), e0[1] + 24 * (await js('QE.S.scale'))];
  await dragLine([e0, [(e0[0] + e1[0]) / 2, (e0[1] + e1[1]) / 2], e1]);
  check('check + drawing + erase added', (await count()) === 8, `got ${await count()}`);

  // --- Date ---------------------------------------------------------------
  await clickEl('#btn-date');
  check('date added and selected', (await count()) === 9 && (await js('QE.S.sel.size')) === 1);

  // --- Move with the mouse ------------------------------------------------
  await sleep(400); // let scrolling settle before dragging
  const before = await js('(() => { const o = QE.S.objects.at(-1); return [o.x, o.y]; })()');
  const dc = await center('.obj.sel');
  await dragLine([dc, [dc[0] + 20, dc[1] + 10], [dc[0] + 60, dc[1] + 40]]);
  const after = await js('(() => { const o = QE.S.objects.at(-1); return [o.x, o.y]; })()');
  const scale = await js('QE.S.scale');
  check('dragging moves an object', Math.abs(after[0] - before[0] - 60 / scale) < 1 && Math.abs(after[1] - before[1] - 40 / scale) < 1, `${before} -> ${after}`);

  // --- Signature ----------------------------------------------------------
  await clickEl('#btn-sign');
  await waitFor('!document.getElementById("sig-modal").hidden', 'signature dialog opens', 3000);
  const sc = await center('#sig-canvas');
  await dragLine(Array.from({ length: 40 }, (_, i) => [sc[0] - 150 + i * 7, sc[1] + Math.sin(i / 2.5) * 35]));
  await shot('02-signature-dialog');
  await clickEl('#sig-ok');
  await waitFor('QE.S.objects.length === 10', 'drawn signature placed', 4000);
  check('signature remembered', (await js('JSON.parse(localStorage.getItem("qeditor.signatures") || "[]").length')) >= 1);

  // Typed signature
  await clickEl('#btn-sign');
  await waitFor('!document.getElementById("sig-modal").hidden', 'signature dialog reopens', 3000);
  await clickEl('.tab[data-tab="type"]');
  await wc.insertText('Jane Doe');
  await sleep(200);
  await shot('03-signature-typed');
  await clickEl('#sig-ok');
  await waitFor('QE.S.objects.length === 11', 'typed signature placed', 4000);

  // --- Resize with a handle ----------------------------------------------
  const w0 = await js('QE.S.objects.at(-1).w');
  const hc = await center('.obj.sel .handle[data-h="se"]');
  await dragLine([hc, [hc[0] + 15, hc[1] + 8], [hc[0] + 40, hc[1] + 20]]);
  check('handle resizes', (await js('QE.S.objects.at(-1).w')) > w0 + 5);

  // --- Undo / redo / delete ----------------------------------------------
  await key('z', ['control']);
  check('undo reverts the resize', Math.abs((await js('QE.S.objects.at(-1).w')) - w0) < 0.01);
  await key('z', ['control']);
  check('undo removes the typed signature', (await count()) === 10);
  await key('y', ['control']);
  await key('y', ['control']);
  check('redo restores', (await count()) === 11 && (await js('QE.S.objects.at(-1).w')) > w0 + 5);
  await js('QE.setSel([QE.S.objects.at(-1).id])');
  await key('Delete');
  check('delete removes selection', (await count()) === 10);

  // --- Rotated page -------------------------------------------------------
  await js('QE.pages()[1].el.scrollIntoView()');
  await waitFor('QE.pages()[1].lines', 'page 2 text indexed');
  await clickEl('[data-tool="text"]');
  const l2 = await js(`(() => { const l = QE.pages()[1].lines[0]; return { x: l.x, base: l.base, text: l.text }; })()`);
  await click(...(await at(1, l2.x + 30, l2.base - 4)));
  await js('document.execCommand("selectAll")');
  await wc.insertText('Rotated page text, edited');
  await key('Escape');
  check('rotated page text edited', (await count()) === 11);
  await shot('04-page2');
  await js('document.getElementById("viewer").scrollTop = 0');
  await sleep(400);
  await shot('05-edited');

  // --- Save and verify ----------------------------------------------------
  await js(`QE.S.savePath = ${JSON.stringify(SAVED)}`);
  check('save succeeds', (await js('QE.save()')) === true);
  check('document is clean after save', (await js('JSON.stringify(QE.S.objects) === QE.S.savedJson')) === true);
  const saved = await PDFDocument.load(fs.readFileSync(SAVED));
  check('saved file has two pages', saved.getPageCount() === 2);
  const fontNames = saved.context.enumerateIndirectObjects().map(([, o]) => o && o.get && o.get(require('pdf-lib').PDFName.of('BaseFont'))).filter(Boolean).map(String);
  check('edited heading saved in Helvetica-Bold', fontNames.some((n) => n === '/Helvetica-Bold'), fontNames.join(' '));
  check('embedded font reused in saved file', fontNames.filter((n) => /LiberationSans-Bold/.test(n)).length >= 2, fontNames.join(' '));

  const expected = await js(`QE.S.objects.filter((o) => o.type === 'text').map((o) => ({ page: o.page, text: o.text, x: o.x, size: o.size }))`);
  await js(`window.api.readFile(${JSON.stringify(SAVED)}).then((f) => QE.loadPdf(f))`);
  await waitFor('QE.S.doc && QE.S.doc.name === "sample-edited.pdf" && QE.pages()[0].lines', 'saved file reopens');
  await js('QE.pages()[1].el.scrollIntoView()');
  await waitFor('QE.pages()[1].lines', 'saved page 2 text indexed');
  const lines = await js('QE.pages().map((p) => p.lines.map((l) => ({ text: l.text, x: l.x, size: l.size })))');
  for (const exp of expected) {
    const found = lines[exp.page].find((l) => l.text === exp.text);
    if (found) {
      check(`saved text "${exp.text}"`, Math.abs(found.x - exp.x) < 1 && Math.abs(found.size - exp.size) < 0.2, `x ${exp.x} -> ${found.x.toFixed(2)}`);
    } else {
      // Text mixing two fonts (letters missing from a subset font) is extracted in pieces.
      const squash = (t) => t.replace(/\s+/g, '');
      const L = lines[exp.page];
      const ok = L.some((l, i) => Math.abs(l.x - exp.x) < 1 &&
        squash(L.slice(i, i + 6).map((x) => x.text).join('')).startsWith(squash(exp.text)));
      check(`saved text "${exp.text}" (in pieces)`, ok);
    }
  }
  await shot('06-saved-page2');
  await js('document.getElementById("viewer").scrollTop = 0');
  await sleep(500);
  await shot('07-saved-page1');

  console.log(`\n${failures ? failures + ' check(s) FAILED' : 'All checks passed'} — output in ${OUT}`);
  app.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  app.exit(1);
});
