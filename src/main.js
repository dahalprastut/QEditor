const { app, BrowserWindow, Menu, dialog, ipcMain, protocol, net, shell, nativeTheme } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const APP_DIR = path.join(__dirname, '..', 'app');
const isMac = process.platform === 'darwin';

// Under WSL, Electron's GTK Open dialog reports a double-clicked file as "cancelled",
// so the app shows its own simple file browser there instead.
const isWsl = process.platform === 'linux' && (!!process.env.WSL_DISTRO_NAME || /microsoft/i.test(safeRead('/proc/version')));

function safeRead(f) {
  try { return fs.readFileSync(f, 'utf8'); } catch { return ''; }
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

/** Per-window state, keyed by webContents id. */
const winState = new Map();
let pendingMacFiles = [];

/** Accepts a plain path, a file:// URL, or (under WSL) a Windows path like C:\\Users\\me\\a.pdf. */
function toLocalPath(ref) {
  let p = String(ref).trim();
  if (p.startsWith('file://')) {
    try { p = require('node:url').fileURLToPath(p); } catch { p = decodeURIComponent(p.replace(/^file:\/\//, '')); }
  }
  const win = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  if (win && process.platform === 'linux' && fs.existsSync('/mnt/' + win[1].toLowerCase())) {
    p = `/mnt/${win[1].toLowerCase()}/${win[2].replace(/\\/g, '/')}`;
  }
  return p;
}

/* ---------- Installed fonts (so edited text can use the full original font) ---------- */

function fontDirs() {
  const os = require('node:os');
  const home = os.homedir();
  const dirs = [];
  if (process.platform === 'win32') {
    dirs.push(path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts'));
    if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'));
  } else if (process.platform === 'darwin') {
    dirs.push('/System/Library/Fonts', '/Library/Fonts', path.join(home, 'Library', 'Fonts'));
  } else {
    dirs.push('/usr/share/fonts', '/usr/local/share/fonts', path.join(home, '.local', 'share', 'fonts'), path.join(home, '.fonts'));
    if (isWsl) dirs.push('/mnt/c/Windows/Fonts');
  }
  return dirs.filter((d) => fs.existsSync(d));
}

const normFontName = (n) => String(n).replace(/^[A-Z]{6}\+/, '').replace(/-\d+$/, '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Reads a font file's PostScript name, full name and embedding permission without loading all of it. */
async function readFontNames(file) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const head = Buffer.alloc(12);
    await fh.read(head, 0, 12, 0);
    const tag = head.readUInt32BE(0);
    if (tag !== 0x00010000 && tag !== 0x4f54544f && tag !== 0x74727565) return null; // TrueType / OpenType only
    const n = head.readUInt16BE(4);
    const dir = Buffer.alloc(n * 16);
    await fh.read(dir, 0, dir.length, 12);
    const find = (t) => {
      for (let i = 0; i < n; i++) if (dir.toString('latin1', i * 16, i * 16 + 4) === t) return { off: dir.readUInt32BE(i * 16 + 8), len: dir.readUInt32BE(i * 16 + 12) };
      return null;
    };
    const nameT = find('name');
    if (!nameT || nameT.len > 1 << 20) return null;
    const nb = Buffer.alloc(nameT.len);
    await fh.read(nb, 0, nb.length, nameT.off);
    const count = nb.readUInt16BE(2);
    const strOff = nb.readUInt16BE(4);
    const names = {};
    for (let i = 0; i < count; i++) {
      const r = 6 + i * 12;
      const platform = nb.readUInt16BE(r);
      const id = nb.readUInt16BE(r + 6);
      const len = nb.readUInt16BE(r + 8);
      const off = strOff + nb.readUInt16BE(r + 10);
      if ((id !== 4 && id !== 6) || names[id] || off + len > nb.length) continue;
      if (platform === 3 || platform === 0) names[id] = nb.subarray(off, off + len).swap16().toString('utf16le');
      else if (platform === 1) names[id] = nb.toString('latin1', off, off + len);
    }
    let fsType = 0;
    const os2 = find('OS/2');
    if (os2) {
      const b = Buffer.alloc(2);
      await fh.read(b, 0, 2, os2.off + 8);
      fsType = b.readUInt16BE(0);
    }
    return names[6] || names[4] ? { ps: names[6] || '', full: names[4] || '', fsType } : null;
  } finally {
    await fh.close();
  }
}

let fontIndex = null;
function getFontIndex() {
  if (fontIndex) return fontIndex;
  fontIndex = (async () => {
    const cacheFile = path.join(app.getPath('userData'), 'font-index.json');
    let cache = {};
    try { cache = JSON.parse(await fs.promises.readFile(cacheFile, 'utf8')); } catch { /* first run */ }
    const files = [];
    const walk = async (dir, depth) => {
      let list;
      try { list = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const d of list) {
        const p = path.join(dir, d.name);
        if (d.isDirectory() && depth < 4) await walk(p, depth + 1);
        else if (/\.(ttf|otf)$/i.test(d.name)) files.push(p);
      }
    };
    for (const d of fontDirs()) await walk(d, 0);
    const next = {};
    const byName = new Map();
    await Promise.all(files.map(async (file) => {
      let st;
      try { st = await fs.promises.stat(file); } catch { return; }
      let info = cache[file];
      if (!info || info.size !== st.size || info.mtime !== st.mtimeMs) {
        let names = null;
        try { names = await readFontNames(file); } catch { /* unreadable font */ }
        info = { size: st.size, mtime: st.mtimeMs, ...(names || {}) };
      }
      next[file] = info;
      if (!info.ps && !info.full) return;
      for (const n of [info.ps, info.full]) {
        const k = n && normFontName(n);
        if (k && !byName.has(k)) byName.set(k, { path: file, fsType: info.fsType || 0 });
      }
    }));
    fs.promises.writeFile(cacheFile, JSON.stringify(next)).catch(() => {});
    return byName;
  })();
  return fontIndex;
}

function pdfFromArgv(argv, cwd = process.cwd()) {
  for (const arg of argv.slice(1)) {
    if (arg.startsWith('-')) continue;
    const p = path.resolve(cwd, toLocalPath(arg));
    if (/\.pdf$/i.test(p) && fs.existsSync(p)) return p;
  }
  return null;
}

function createWindow(filePath) {
  const win = new BrowserWindow({
    width: 1180,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    title: 'QEditor',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#100e1a' : '#faf8f5',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  const id = win.webContents.id;
  winState.set(id, { initialFile: filePath || null, hasDoc: false, dirty: false, force: false });

  win.on('close', (e) => {
    const st = winState.get(id);
    if (!st || st.force || !st.dirty) return;
    e.preventDefault();
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons: ['Save', "Don't Save", 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      message: 'Save your changes before closing?',
      detail: 'Your edits will be lost if you close without saving.',
    });
    if (choice === 0) win.webContents.send('menu', 'save-and-close');
    else if (choice === 1) {
      st.force = true;
      win.close();
    }
  });
  win.on('closed', () => winState.delete(id));

  // Links and navigation never leave the app shell.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('app://qeditor/')) e.preventDefault();
  });

  win.loadURL('app://qeditor/index.html');
  return win;
}

function openInSomeWindow(filePath) {
  // Reuse a window that has no document; otherwise open a new one.
  for (const win of BrowserWindow.getAllWindows()) {
    const st = winState.get(win.webContents.id);
    if (st && !st.hasDoc && !win.webContents.isLoading()) {
      win.webContents.send('open-path', filePath);
      if (win.isMinimized()) win.restore();
      win.focus();
      return;
    }
  }
  createWindow(filePath);
}

function send(action) {
  const win = BrowserWindow.getFocusedWindow();
  if (win) win.webContents.send('menu', action);
}

function buildMenu() {
  const item = (label, accelerator, action) => ({ label, accelerator, click: () => send(action) });
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        item('Open…', 'CmdOrCtrl+O', 'open'),
        { label: 'New Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => createWindow() },
        { type: 'separator' },
        item('Save', 'CmdOrCtrl+S', 'save'),
        item('Save As…', 'CmdOrCtrl+Shift+S', 'save-as'),
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        item('Undo', 'CmdOrCtrl+Z', 'undo'),
        item('Redo', isMac ? 'Shift+Cmd+Z' : 'Ctrl+Y', 'redo'),
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        item('Select All', 'CmdOrCtrl+A', 'select-all'),
      ],
    },
    {
      label: 'View',
      submenu: [
        item('Zoom In', 'CmdOrCtrl+=', 'zoom-in'),
        item('Zoom Out', 'CmdOrCtrl+-', 'zoom-out'),
        item('Actual Size', 'CmdOrCtrl+0', 'zoom-reset'),
        item('Fit Width', 'CmdOrCtrl+1', 'fit-width'),
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' }]),
      ],
    },
    ...(isMac ? [{ role: 'windowMenu' }] : []),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpc() {
  const winOf = (e) => BrowserWindow.fromWebContents(e.sender);

  ipcMain.handle('initial-file', (e) => {
    const st = winState.get(e.sender.id);
    const f = st ? st.initialFile : null;
    if (st) st.initialFile = null;
    return f;
  });

  ipcMain.handle('open-dialog', async (e, near) => {
    const res = await dialog.showOpenDialog(winOf(e), {
      defaultPath: near ? path.dirname(near) : undefined,
      properties: ['openFile'],
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    return res.canceled ? null : res.filePaths[0];
  });

  ipcMain.handle('use-builtin-open', () => isWsl);

  // Finds an installed copy of a document font. Returns its bytes, or null.
  ipcMain.handle('installed-font', async (_e, name) => {
    const index = await getFontIndex();
    const k = normFontName(name);
    const hit = index.get(k) || index.get(k + 'mt') || index.get(k.replace(/mt$/, ''));
    // fsType bit 1 = "restricted license": the font may not be embedded in documents.
    if (!hit || (hit.fsType & 0x000f) === 2) return null;
    try {
      return new Uint8Array(await fs.promises.readFile(hit.path));
    } catch {
      return null;
    }
  });

  ipcMain.handle('places', () => {
    const os = require('node:os');
    const home = os.homedir();
    const list = [{ name: 'Home', path: home }];
    if (isWsl) {
      // Windows user folders, e.g. /mnt/c/Users/<name>
      const skip = /^(public|default|default user|all users|desktop\.ini|wsiaccount|defaultapppool)$/i;
      let users = [];
      try { users = fs.readdirSync('/mnt/c/Users').filter((u) => !skip.test(u) && fs.existsSync(`/mnt/c/Users/${u}/Downloads`)); } catch { /* no C: drive mounted */ }
      for (const u of users) {
        const base = `/mnt/c/Users/${u}`;
        const tag = users.length > 1 ? ` (${u})` : '';
        for (const d of ['Downloads', 'Documents', 'Desktop']) {
          if (fs.existsSync(`${base}/${d}`)) list.push({ name: `${d}${tag}`, path: `${base}/${d}` });
          else if (fs.existsSync(`${base}/OneDrive/${d}`)) list.push({ name: `${d}${tag}`, path: `${base}/OneDrive/${d}` });
        }
      }
      try {
        for (const drive of fs.readdirSync('/mnt')) {
          if (/^[a-z]$/.test(drive)) list.push({ name: `${drive.toUpperCase()}: drive`, path: `/mnt/${drive}` });
        }
      } catch { /* /mnt not readable */ }
    } else {
      for (const d of ['Downloads', 'Documents', 'Desktop']) {
        if (fs.existsSync(path.join(home, d))) list.push({ name: d, path: path.join(home, d) });
      }
    }
    return list;
  });

  ipcMain.handle('list-dir', async (_e, dir) => {
    const full = path.resolve(toLocalPath(dir));
    const entries = await fs.promises.readdir(full, { withFileTypes: true });
    const out = [];
    await Promise.all(entries.map(async (d) => {
      if (d.name.startsWith('.')) return;
      const p = path.join(full, d.name);
      let isDir = d.isDirectory();
      if (d.isSymbolicLink()) {
        try { isDir = (await fs.promises.stat(p)).isDirectory(); } catch { return; }
      }
      if (!isDir && !/\.pdf$/i.test(d.name)) return;
      let st = null;
      try { st = await fs.promises.stat(p); } catch { /* broken entry: list it without details */ }
      out.push({ name: d.name, path: p, dir: isDir, size: st ? st.size : 0, mtime: st ? st.mtimeMs : 0 });
    }));
    return { dir: full, parent: path.dirname(full) === full ? null : path.dirname(full), entries: out };
  });

  ipcMain.handle('read-file', async (_e, ref) => {
    const filePath = toLocalPath(ref);
    let buf;
    try {
      buf = await fs.promises.readFile(filePath);
    } catch {
      throw new Error(`Could not read ${path.basename(filePath)}.`);
    }
    return { path: filePath, name: path.basename(filePath), data: new Uint8Array(buf) };
  });

  ipcMain.handle('save-dialog', async (e, defaultPath) => {
    const res = await dialog.showSaveDialog(winOf(e), {
      defaultPath,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    return res.canceled ? null : res.filePath;
  });

  ipcMain.handle('write-file', async (_e, filePath, data) => {
    // Write to a temp file first so a failed write never truncates the target.
    const tmp = `${filePath}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, Buffer.from(data));
    await fs.promises.rename(tmp, filePath);
    return { path: filePath, name: path.basename(filePath) };
  });

  ipcMain.handle('confirm', async (e, opts) => {
    const res = await dialog.showMessageBox(winOf(e), {
      type: opts.type || 'question',
      buttons: opts.buttons,
      defaultId: 0,
      cancelId: opts.buttons.length - 1,
      message: opts.message,
      detail: opts.detail,
    });
    return res.response;
  });

  ipcMain.on('doc-state', (e, s) => {
    const st = winState.get(e.sender.id);
    if (!st) return;
    st.hasDoc = !!s.hasDoc;
    st.dirty = !!s.dirty;
    const win = winOf(e);
    if (win) {
      win.setTitle(s.name ? `${s.dirty ? '• ' : ''}${s.name} — QEditor` : 'QEditor');
      if (isMac) win.setDocumentEdited(st.dirty);
    }
  });

  ipcMain.on('close-now', (e) => {
    const st = winState.get(e.sender.id);
    if (st) st.force = true;
    const win = winOf(e);
    if (win) win.close();
  });
}

app.on('open-file', (e, filePath) => {
  e.preventDefault();
  if (app.isReady()) openInSomeWindow(filePath);
  else pendingMacFiles.push(filePath);
});

// One QEditor process: opening another PDF (e.g. double-clicking it in Explorer)
// while QEditor runs hands the file to the running app, which shows it in a window.
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', (_e, argv, cwd) => {
  const file = pdfFromArgv(argv, cwd);
  if (file) return openInSomeWindow(file);
  const win = BrowserWindow.getAllWindows()[0];
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  } else createWindow();
});

app.whenReady().then(() => {
  protocol.handle('app', (request) => {
    const url = new URL(request.url);
    const file = path.normalize(path.join(APP_DIR, decodeURIComponent(url.pathname)));
    if (!file.startsWith(APP_DIR + path.sep)) return new Response('Forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });

  registerIpc();
  buildMenu();
  getFontIndex(); // warm up in the background

  const first = pendingMacFiles.shift() || pdfFromArgv(process.argv);
  createWindow(first);
  for (const f of pendingMacFiles) createWindow(f);
  pendingMacFiles = [];

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});
