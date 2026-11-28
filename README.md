# QEditor

A small, no-nonsense PDF reader and editor for **Windows, macOS and Linux**.

Open a PDF, change it, sign it, save it. No accounts, no cloud, no compression,
conversion or "premium" features — everything happens on your computer.

---

## Features

### Reading
- Fast page rendering (powered by pdf.js), loaded lazily so large files stay responsive
- Zoom in/out, fit to width, `Ctrl` + mouse wheel zoom
- Jump to any page; current page shown while you scroll
- Select and copy text from the page
- Open by **File → Open**, drag-and-drop, or from the command line / "Open with"

### Editing
| Tool | Shortcut | What it does |
| --- | --- | --- |
| **Select** | `V` | Click an item you added to move it; drag corner handles to resize; drag on empty space to select several; `Shift`+click to add to the selection |
| **Text** | `T` | Click **existing text** to edit it — it keeps the document's **own font**, size, weight and colour. Click anywhere else to type **new text** (it matches the font of the text you last edited) |
| **Sign** | `S` | Add your signature (see below) |
| **Date** | `D` | Drops today's date on the page; double-click it to change |
| **Image** | `I` | Add a picture (PNG, JPEG, WebP, GIF, BMP). Also works by drag-and-drop or paste |
| **Check** | `C` | Click to place a check mark ✓ |
| **Draw** | `P` | Freehand pen, with thickness and colour options |
| **Erase** | `E` | Drag over an area to cover it with the page's own background colour |

When text is selected, a small floating bar lets you change **font (Original / Sans / Serif / Mono),
size, bold, italic and colour**.

### Keeping the original font
Edited text is written in the same font the document uses, the way Word does it:
- Fonts the PDF only names (like Helvetica or Times) are written as those exact fonts.
- Fonts embedded in the PDF are reused. PDFs usually include only the letters they need, so if
  the same font is **installed on your computer** (e.g. Calibri or Arial from Windows), QEditor uses
  the installed copy, and any letter you type matches. Otherwise new letters that are missing from
  the PDF use the closest standard font in the same weight.

### Signatures
- **Draw** with mouse, trackpad or pen (black or blue ink)
- **Type** your name and pick one of three handwriting styles
- **Import** a photo/scan of your signature — the paper background is removed automatically
- Signatures are **remembered on your computer** for one-click reuse (up to 5; remove any with ×)

### Everything else
- Unlimited **undo / redo**
- **Copy, cut, paste, duplicate**, delete, and nudge with arrow keys
- Asks before closing or opening another file if you have unsaved changes
- **Save** writes a new file (suggested as `name-edited.pdf`) so the original is kept unless you choose to overwrite it

### Keyboard shortcuts
| Action | Windows / Linux | macOS |
| --- | --- | --- |
| Open | `Ctrl+O` | `⌘O` |
| Save / Save As | `Ctrl+S` / `Ctrl+Shift+S` | `⌘S` / `⌘⇧S` |
| Undo / Redo | `Ctrl+Z` / `Ctrl+Y` | `⌘Z` / `⌘⇧Z` |
| Duplicate | `Ctrl+D` | `⌘D` |
| Select all on page | `Ctrl+A` | `⌘A` |
| Delete selection | `Delete` / `Backspace` | `Delete` |
| Move selection | Arrow keys (`Shift` = 10×) | same |
| Zoom in / out / 100% / fit | `Ctrl` `+` / `-` / `0` / `1` | `⌘` `+` / `-` / `0` / `1` |
| Back to Select tool | `Esc` | `Esc` |

---

## Download

Ready-made installers are on the **[Releases page](https://github.com/dahalprastut/QEditor/releases)**.

| OS | File | Notes |
| --- | --- | --- |
| Windows | `QEditor-Setup-x.y.z.exe` | Installs for your user, no admin needed. If Windows says "Windows protected your PC", click **More info → Run anyway** (the installer isn't code-signed). |
| macOS, Apple Silicon (M1/M2/M3/M4) | `QEditor-x.y.z-arm64.dmg` | See the macOS note below. |
| macOS, Intel | `QEditor-x.y.z-x64.dmg` | See the macOS note below. |
| Linux | `QEditor-x.y.z-x86_64.AppImage` or `.deb` | AppImage: `chmod +x` it and run. Debian/Ubuntu: `sudo apt install ./QEditor-*.deb`. |

**macOS note.** QEditor isn't notarized by Apple yet (that needs a paid Apple developer account), so
the first time you open it macOS shows **"QEditor" Not Opened — Apple could not verify "QEditor" is
free of malware…**. Click **Done** (not *Move to Trash*), then run this once in Terminal:

```sh
xattr -cr /Applications/QEditor.app
```

Open QEditor again and it starts normally from then on. This exact install — the released `.dmg`,
the warning, the command, then opening a PDF — is tested on both Apple Silicon and Intel Macs.
(Alternatively, after clicking **Done**, go to **System Settings → Privacy & Security** and click
**Open Anyway**.)

To publish a new version: bump `version` in `package.json`, commit, then
`git tag v0.2.0 && git push origin v0.2.0`. GitHub Actions builds all three installers and attaches
them to the release.

## Running it from source

You need **Node.js 20 or newer** (download from <https://nodejs.org>) and **git**.

```sh
git clone https://github.com/dahalprastut/QEditor.git
cd QEditor
npm install
npm start
```

To open a file straight away:

```sh
npm start -- path/to/file.pdf
```

### Windows
1. Install Node.js (LTS) from <https://nodejs.org> and Git from <https://git-scm.com>.
2. Open **PowerShell** or **Command Prompt** and run the commands above.

### macOS
1. Install Node.js: from <https://nodejs.org>, or `brew install node`.
2. Open **Terminal** and run the commands above.

### Linux (Ubuntu / Debian)
```sh
sudo apt install nodejs npm libnss3 libnspr4 libasound2t64
```
(On Ubuntu 22.04 and older the last package is called `libasound2`.)
If your distribution's Node.js is older than 20, install a newer one from <https://nodejs.org> or via [nvm](https://github.com/nvm-sh/nvm).
Then run the commands above.

### Windows Subsystem for Linux (WSL 2)
Works on Windows 11 (and recent Windows 10) with WSLg — the window appears on your Windows desktop.
```sh
sudo apt update
sudo apt install libnss3 libnspr4 libasound2t64
npm install
npm start
```
Your Windows files are under `/mnt/c/`, e.g.
`npm start -- /mnt/c/Users/<you>/Documents/file.pdf` (a Windows path like `C:\Users\<you>\file.pdf` works too).

Under WSL, **Open** shows QEditor's own file window (the Linux system dialog there ignores
double-clicks). It has shortcuts to your Windows Downloads, Documents and Desktop.

If you see `error while loading shared libraries: libnspr4.so`, the `apt install` line above was skipped.

---

## Building an installable app

```sh
npm run dist
```

Output goes to the `dist/` folder:

| OS | What you get |
| --- | --- |
| Windows | `QEditor-Setup-x.y.z.exe` (installs for your user, no admin rights needed) |
| macOS | `QEditor-x.y.z.dmg` |
| Linux | `QEditor-x.y.z.AppImage` and a `.deb` |

Each installer must be built **on its own operating system** (a macOS `.dmg` can only be built on a Mac;
a Windows installer needs Windows or Wine).
The macOS build is not code-signed, so the first time you open it, right-click the app → **Open**.

### Make QEditor your default PDF app

Install it first (`npm run dist`, then run the installer from `dist/`). The installer registers
QEditor for PDF files; choosing it as the default is always your own click, by design of each OS:

- **Windows 10/11:** right-click any PDF → **Open with** → **Choose another app** → **QEditor** →
  **Always**. (Or Settings → Apps → Default apps → search ".pdf".) From then on double-clicking a
  PDF opens it in QEditor; if QEditor is already running, the PDF opens in a new QEditor window.
- **macOS:** select a PDF in Finder → **File → Get Info** → **Open with: QEditor** → **Change All…**
- **Linux:** install the `.deb` (or AppImage), then right-click a PDF → **Open With** → QEditor →
  set as default; or run `xdg-mime default qeditor.desktop application/pdf`.

---

## Tests

```sh
npm test
```

Generates a sample PDF, opens it in the real app, edits it with simulated mouse and keyboard
input (text edits, signature, date, drawing, erase, move, resize, undo/redo), saves, then
reopens the saved file and checks the result.

---

## Project layout

```
src/            Electron shell: window, menus, file dialogs
  main.js
  preload.js
app/            The editor UI — plain HTML/CSS/JS, no framework or build step
  index.html
  style.css
  js/app.js        viewer, tools, selection, undo/redo
  js/save.js       writes the edits into the PDF (pdf-lib)
  js/signature.js  signature dialog
  js/util.js       shared helpers
  vendor/          copied from node_modules on install (not committed)
scripts/vendor.mjs
test/smoke.js
```

Built with [Electron](https://www.electronjs.org/), [pdf.js](https://mozilla.github.io/pdf.js/)
and [pdf-lib](https://pdf-lib.js.org/).

---

## Good to know

- **Fonts that aren't on your computer.** If a PDF embeds only some letters of a font and that font
  isn't installed, newly typed letters that the PDF never used fall back to a standard font of the
  same weight. Fonts marked "no embedding" by their maker are never copied into your file.
- **Erase and text edits cover, they don't delete.** The old content is hidden under the new
  layer but still exists inside the file. **Do not use this to redact confidential information.**
- **Signatures are visual.** They are images of your handwritten or typed signature (like signing
  on paper), not certificate-based cryptographic digital signatures.
- Password-protected PDFs can't be opened, and encrypted PDFs can't be saved with edits.

## License

MIT
