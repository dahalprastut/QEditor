// Copies the few third-party runtime files the app needs into app/vendor,
// so the packaged app ships without node_modules.
import { cpSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nm = join(root, 'node_modules');
const out = join(root, 'app', 'vendor');

if (!existsSync(join(nm, 'pdfjs-dist'))) {
  console.log('vendor: node_modules not installed yet, skipping');
  process.exit(0);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'pdfjs'), { recursive: true });
mkdirSync(join(out, 'fonts'), { recursive: true });

const copy = (from, to) => cpSync(join(nm, from), join(out, to), { recursive: true });

copy('pdfjs-dist/build/pdf.min.mjs', 'pdfjs/pdf.min.mjs');
copy('pdfjs-dist/build/pdf.worker.min.mjs', 'pdfjs/pdf.worker.min.mjs');
for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) copy(`pdfjs-dist/${dir}`, `pdfjs/${dir}`);
copy('pdfjs-dist/LICENSE', 'pdfjs/LICENSE');
copy('pdf-lib/dist/pdf-lib.min.js', 'pdf-lib.min.js');
copy('pdf-lib/LICENSE.md', 'pdf-lib.LICENSE.md');
copy('@pdf-lib/fontkit/dist/fontkit.umd.min.js', 'fontkit.umd.min.js');
for (const f of ['dancing-script', 'caveat', 'great-vibes']) {
  copy(`@fontsource/${f}/files/${f}-latin-400-normal.woff2`, `fonts/${f}.woff2`);
}
// Plus Jakarta Sans, the Q brand typeface, for the interface.
for (const w of [500, 600, 700, 800]) {
  copy(`@fontsource/plus-jakarta-sans/files/plus-jakarta-sans-latin-${w}-normal.woff2`, `fonts/plus-jakarta-sans-${w}.woff2`);
}
copy('@fontsource/plus-jakarta-sans/LICENSE', 'fonts/plus-jakarta-sans.LICENSE');
console.log('vendor: copied runtime files to app/vendor');
