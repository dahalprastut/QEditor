// A small built-in "Open a PDF" window, used where the system dialog misbehaves (WSL).
// Double-click a folder to go in, double-click a PDF to open it.

const $ = (id) => document.getElementById(id);
const LAST_DIR_KEY = 'qeditor.lastDir';

let resolveOpen = null;
let state = { dir: '', parent: null, entries: [], sel: -1 };

function rememberDir(dir) {
  try { localStorage.setItem(LAST_DIR_KEY, dir); } catch { /* not remembered */ }
}
function lastDir() {
  try { return localStorage.getItem(LAST_DIR_KEY); } catch { return null; }
}

function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
function fmtDate(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

const ICON_DIR = '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
const ICON_PDF = '<svg viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6zM14 3v4h4"/></svg>';

function render() {
  $('fp-path').value = state.dir;
  $('fp-up').disabled = !state.parent;
  const list = $('fp-list');
  list.replaceChildren(
    ...state.entries.map((e, i) => {
      const row = document.createElement('div');
      row.className = 'fp-row' + (i === state.sel ? ' sel' : '');
      row.innerHTML = `${e.dir ? ICON_DIR : ICON_PDF}<span class="fp-name"></span><span class="fp-size">${e.dir ? '' : fmtSize(e.size)}</span><span class="fp-date">${fmtDate(e.mtime)}</span>`;
      row.querySelector('.fp-name').textContent = e.name;
      row.title = e.path;
      row.onclick = () => select(i);
      row.ondblclick = () => activate(i);
      return row;
    }),
  );
  if (!state.entries.length) {
    const empty = document.createElement('div');
    empty.className = 'fp-empty';
    empty.textContent = 'No folders or PDF files here.';
    list.append(empty);
  }
  for (const b of $('fp-places').children) b.classList.toggle('active', b.dataset.path === state.dir);
  $('fp-ok').disabled = state.sel < 0;
}

function select(i) {
  state.sel = i;
  render();
  const row = $('fp-list').children[i];
  if (row) row.scrollIntoView({ block: 'nearest' });
}

async function go(dir) {
  $('fp-msg').textContent = '';
  try {
    const res = await window.api.listDir(dir);
    res.entries.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })));
    state = { ...res, sel: res.entries.length ? 0 : -1 };
    rememberDir(res.dir);
    render();
    $('fp-list').scrollTop = 0;
    return true;
  } catch {
    $('fp-msg').textContent = 'That folder could not be opened.';
    $('fp-path').value = state.dir;
    return false;
  }
}

function activate(i) {
  const e = state.entries[i];
  if (!e) return;
  if (e.dir) go(e.path);
  else finish(e.path);
}

function finish(result) {
  $('fp-modal').hidden = true;
  const done = resolveOpen;
  resolveOpen = null;
  if (done) done(result);
}

async function onPathEnter() {
  const v = $('fp-path').value.trim();
  if (!v) return;
  if (/\.pdf$/i.test(v)) return finish(v);
  go(v);
}

export function initFilePicker() {
  $('fp-close').onclick = () => finish(null);
  $('fp-cancel').onclick = () => finish(null);
  $('fp-ok').onclick = () => activate(state.sel);
  $('fp-up').onclick = () => state.parent && go(state.parent);
  $('fp-path').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); onPathEnter(); }
  });
  $('fp-modal').addEventListener('pointerdown', (e) => {
    if (e.target === $('fp-modal')) finish(null);
  });
  $('fp-list').addEventListener('keydown', (e) => {
    const n = state.entries.length;
    if (e.key === 'ArrowDown') { e.preventDefault(); if (n) select(Math.min(n - 1, state.sel + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (n) select(Math.max(0, state.sel - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); activate(state.sel); }
    else if (e.key === 'Backspace') { e.preventDefault(); if (state.parent) go(state.parent); }
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      // Jump to the first entry starting with the typed letter.
      const k = e.key.toLowerCase();
      const start = state.sel + 1;
      for (let j = 0; j < n; j++) {
        const idx = (start + j) % n;
        if (state.entries[idx].name.toLowerCase().startsWith(k)) { select(idx); break; }
      }
    }
  });
}

export function isFilePickerOpen() {
  return !$('fp-modal').hidden;
}
export function closeFilePicker() {
  finish(null);
}

/** Shows the window. Resolves to the chosen PDF's path, or null if cancelled. */
export async function pickPdfPath(near) {
  if (resolveOpen) finish(null);
  const places = await window.api.places();
  $('fp-places').replaceChildren(
    ...places.map((p) => {
      const b = document.createElement('button');
      b.className = 'fp-place';
      b.dataset.path = p.path;
      b.textContent = p.name;
      b.title = p.path;
      b.onclick = () => go(p.path);
      return b;
    }),
  );
  $('fp-modal').hidden = false;
  const start = near || lastDir();
  const downloads = places.find((p) => p.name.startsWith('Downloads'));
  if (!(start && (await go(start)))) await go((downloads || places[0]).path);
  $('fp-list').focus();
  return new Promise((resolve) => {
    resolveOpen = resolve;
  });
}
