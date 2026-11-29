// Re-editing test. Run with: npm test
// Edits text, saves, reopens the saved file and edits the same text again, checking that
// (1) clicking shows the latest text, never the old covered text, and
// (2) editing keeps each line at its original position and width.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PDFDocument, StandardFonts, setCharacterSpacing, pushGraphicsState, popGraphicsState } = require('pdf-lib');

const OUT = process.env.QE_TEST_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'qeditor-reedit-'));
fs.mkdirSync(OUT, { recursive: true });
app.setPath('userData', path.join(OUT, 'profile-reedit'));
const SAMPLE = path.join(OUT, 'reedit.pdf');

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
  const p = pdf.addPage([595, 842]);
  p.drawText('Fall Semester 2023', { x: 200, y: 760, size: 14, font: bold });
  // Letter-spaced text (PDF character spacing), as some generators produce.
  p.pushOperators(pushGraphicsState(), setCharacterSpacing(1.2));
  p.drawText('Invoice number 4471', { x: 60, y: 700, size: 12, font: helv });
  p.pushOperators(popGraphicsState());
  // Two columns on one line: the right-hand value must not move when the left is edited.
  p.drawText('Term GPA', { x: 60, y: 650, size: 11, font: helv });
  p.drawText('4.000', { x: 260, y: 650, size: 11, font: helv });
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
      try { if (await js(code)) return true; } catch { /* still loading */ }
      await sleep(100);
    }
    check('wait: ' + label, false);
    return false;
  };
  const key = async (keyCode) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode });
    wc.sendInputEvent({ type: 'keyUp', keyCode });
    await sleep(150);
  };
  const lineInfo = (prefix) => js(`(() => { const l = QE.pages()[0].lines.find((l) => !l.hidden && l.text.startsWith(${JSON.stringify(prefix)})); return l ? { text: l.text, x: l.x, base: l.base, w: l.w, size: l.size } : null; })()`);
  const allLines = () => js(`QE.pages()[0].lines.map((l) => ({ text: l.text, hidden: !!l.hidden, x: l.x, base: l.base, w: l.w }))`);
  const clickAt = async (x, y) => {
    const [cx, cy] = await js(`(() => { const r = QE.pages()[0].el.getBoundingClientRect(); return [r.left + ${x} * QE.S.scale, r.top + ${y} * QE.S.scale]; })()`);
    wc.sendInputEvent({ type: 'mouseDown', x: Math.round(cx), y: Math.round(cy), button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: Math.round(cx), y: Math.round(cy), button: 'left', clickCount: 1 });
    await sleep(250);
  };
  const editingText = () => js(`(() => { const e = document.querySelector('.obj.text.editing'); return e ? e.innerText : null; })()`);
  const replaceLine = async (prefix, text) => {
    const l = await lineInfo(prefix);
    await clickAt(l.x + 5, l.base - l.size * 0.3);
    const before = await editingText();
    await js('document.execCommand("selectAll")');
    await wc.insertText(text);
    await key('Escape');
    return before;
  };
  const saveAndReopen = async (name) => {
    const file = path.join(OUT, name);
    await js(`QE.S.savePath = ${JSON.stringify(file)}`);
    check(`save ${name}`, (await js('QE.save()')) === true);
    await js(`window.api.readFile(${JSON.stringify(file)}).then((f) => QE.loadPdf(f))`);
    await waitFor(`QE.S.doc && QE.S.doc.name === ${JSON.stringify(name)} && QE.pages()[0].lines`, `${name} reopens`);
    await sleep(800); // let the covered-area record load
    await js('QE.setTool("text")');
  };

  await waitFor('window.QE && QE.S.doc && QE.pages()[0].lines', 'sample loads');
  await sleep(800);
  await js('QE.setTool("text")');

  // --- Spacing: unchanged text keeps its exact width; columns stay separate ---
  const inv = await lineInfo('Invoice');
  await clickAt(inv.x + 5, inv.base - 4);
  const invObj = await js(`(() => { const o = QE.S.objects.at(-1); const r = document.querySelector('.obj.text.editing').getBoundingClientRect(); return { ls: o.ls || 0, w: r.width / QE.S.scale, x: o.x }; })()`);
  check('letter-spaced line keeps its width when lifted', Math.abs(invObj.w - inv.w) < 0.6, `pdf ${inv.w.toFixed(2)} vs editor ${invObj.w.toFixed(2)} (ls ${invObj.ls})`);
  await js('document.execCommand("selectAll")');
  await wc.insertText('Invoice number 4472');
  await key('Escape');
  check('columns stay separate lines', !!(await lineInfo('Term GPA')) && !!(await lineInfo('4.000')));
  await replaceLine('Term GPA', 'Term GPA (final)');

  // --- First save, reopen: latest text shown, old text hidden ---
  await replaceLine('Fall Semester', 'Fall Semester 2024');
  await saveAndReopen('reedit-1.pdf');
  let lines = await allLines();
  const visibleFall = lines.filter((l) => !l.hidden && l.text.startsWith('Fall'));
  check('after save 1: one visible Fall heading, the new one', visibleFall.length === 1 && visibleFall[0].text === 'Fall Semester 2024', JSON.stringify(lines.filter((l) => l.text.startsWith('Fall'))));
  check('after save 1: clicking shows the latest text', (await replaceLine('Fall Semester', 'Fall Semester 2025')) === 'Fall Semester 2024');
  const inv2 = await lineInfo('Invoice');
  check('saved letter-spaced line keeps position and width', !!inv2 && inv2.text === 'Invoice number 4472' && Math.abs(inv2.x - inv.x) < 0.5 && Math.abs(inv2.w - inv.w) < 0.8, inv2 && `x ${inv.x.toFixed(2)}→${inv2.x.toFixed(2)} w ${inv.w.toFixed(2)}→${inv2.w.toFixed(2)}`);
  const gpa = await lineInfo('4.000');
  check('right-hand column did not move', !!gpa && Math.abs(gpa.x - 260) < 0.5, gpa && `x ${gpa.x.toFixed(2)}`);

  // --- Second save: edit again, and shorten the text ---
  await saveAndReopen('reedit-2.pdf');
  lines = await allLines();
  const v2 = lines.filter((l) => !l.hidden && l.text.startsWith('Fall'));
  check('after save 2: only the newest heading is visible', v2.length === 1 && v2[0].text === 'Fall Semester 2025', JSON.stringify(lines.filter((l) => l.text.startsWith('Fall'))));
  check('after save 2: clicking shows the latest text', (await replaceLine('Fall Semester', 'Fall')) === 'Fall Semester 2025');
  await saveAndReopen('reedit-3.pdf');
  lines = await allLines();
  const fallNow = lines.filter((l) => !l.hidden && l.text.startsWith('Fall'));
  check('after save 3: shortened heading is the only visible one', fallNow.length === 1 && fallNow[0].text === 'Fall', JSON.stringify(lines.filter((l) => l.text.startsWith('Fall'))));
  // Click where the old, longer heading used to extend: nothing old may come back.
  const f = await lineInfo('Fall');
  await clickAt(f.x + f.w + 30, f.base - 4);
  const txt = await editingText();
  check('clicking where old text was hidden starts fresh text', txt === '' || txt === null, JSON.stringify(txt));
  await key('Escape');
  fs.writeFileSync(path.join(OUT, 'reedit.png'), (await wc.capturePage()).toPNG());

  console.log(`\n${failures ? failures + ' check(s) FAILED' : 'All checks passed'} — output in ${OUT}`);
  app.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  app.exit(1);
});
