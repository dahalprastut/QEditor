const { app, BrowserWindow, Menu, dialog, ipcMain, protocol, net, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const APP_DIR = path.join(__dirname, '..', 'app');
const isMac = process.platform === 'darwin';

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

function pdfFromArgv(argv) {
  for (const arg of argv.slice(1)) {
    if (arg.startsWith('-')) continue;
    const p = toLocalPath(arg);
    if (/\.pdf$/i.test(p) && fs.existsSync(p)) return path.resolve(p);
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
    backgroundColor: '#eceef1',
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

  ipcMain.handle('open-dialog', async (e) => {
    const res = await dialog.showOpenDialog(winOf(e), {
      properties: ['openFile'],
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    return res.canceled ? null : res.filePaths[0];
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

app.whenReady().then(() => {
  protocol.handle('app', (request) => {
    const url = new URL(request.url);
    const file = path.normalize(path.join(APP_DIR, decodeURIComponent(url.pathname)));
    if (!file.startsWith(APP_DIR + path.sep)) return new Response('Forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });

  registerIpc();
  buildMenu();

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
