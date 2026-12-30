const { app, BrowserWindow, BrowserView, ipcMain, Menu, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { setupConnectionHandling } = require('./src/connection');

// Squirrel.Windows runs the app with --squirrel-* flags during install/update/
// uninstall (to create/remove shortcuts). Quit immediately in that case.
if (require('electron-squirrel-startup')) {
  app.quit();
}

// ── GPU crash fallback ────────────────────────────────────────────────────────
// On some Windows GPU drivers Chromium 118's D3D11 backend crashes the GPU
// process as soon as a page uses CSS opacity. After 3 crashes Chromium drops
// to software rendering and Moodle becomes very slow. If we see a GPU crash,
// remember it and use the OpenGL backend, which works there, from the next start.
// We relaunch right away only while the first page is still open. Later the
// student may be in an exam, and a relaunch wipes the session (logs them out),
// so the app carries on, slower, until they close it themselves.
let pagesOpened = 0;
const GPU_FALLBACK_FLAG = path.join(app.getPath('userData'), 'gpu-fallback-gl');
const usingGpuFallback = fs.existsSync(GPU_FALLBACK_FLAG);
if (usingGpuFallback) {
  app.commandLine.appendSwitch('use-angle', 'gl');
}
app.on('child-process-gone', (_event, details) => {
  if (details.type !== 'GPU' || usingGpuFallback) return;
  if (details.reason === 'clean-exit' || details.reason === 'killed') return;
  try {
    fs.mkdirSync(path.dirname(GPU_FALLBACK_FLAG), { recursive: true });
    fs.writeFileSync(GPU_FALLBACK_FLAG, `${details.reason} ${details.exitCode}\n`);
    if (pagesOpened > 1) return;
    app.relaunch();
    app.exit(0);
  } catch (_) {
    // best-effort; Chromium will still fall back to software rendering
  }
});

// Only one instance: a second launch focuses the existing window instead of
// starting another full Chromium process tree.
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

const MOODLE_URL = 'https://moodle.scd.edu.om';
const TOOLBAR_HEIGHT = 44;
const SEB_SCHEMES = ['seb:', 'sebs:'];

let mainWindow = null;
let toolbarView = null;
let moodleView = null;
let connection = null; // network loss / hang / crash handling, see src/connection.js

// ── Session partition (non-persistent = incognito) ────────────────────────────
function getIncognitoSession() {
  const { session } = require('electron');
  // A partition without the "persist:" prefix lives in memory only, so it is
  // already incognito. Do NOT pass { cache: false }: that disables the HTTP
  // cache entirely and forces every Moodle page to re-download all its JS/CSS.
  return session.fromPartition('incognito');
}

// ── Safe Exam Browser hand-off ────────────────────────────────────────────────
function isSebUrl(url) {
  try {
    return SEB_SCHEMES.includes(new URL(url).protocol);
  } catch (_) {
    return false;
  }
}

function launchSeb(url) {
  shell.openExternal(url).catch(() => {
    dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'Safe Exam Browser',
      message: 'Safe Exam Browser could not be opened.',
      detail: 'Please make sure Safe Exam Browser is installed on this computer, then try again.',
    });
  });
}

// ── Updates from GitHub Releases ──────────────────────────────────────────────
// Windows: Squirrel downloads the new version in the background straight from
//   the latest GitHub release and we show "Restart to update" in the toolbar.
//   Squirrel reports no download percentage, so src/update-progress.js works
//   it out by watching the package file grow (see there).
//   (Up to 1.1.5 the feed was update.electronjs.org, which only rewrites the
//   first package in RELEASES into a GitHub link and so cannot serve delta
//   updates. Copies still on 1.1.5 or older keep using it; see forge.config.js.)
// macOS: the build is unsigned and cannot self-update, so we only check the
//   latest GitHub release and offer a link to download it.
const REPO = 'alasad311/scd-moodle';
const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;
const UPDATE_INTERVAL_MS = 60 * 60 * 1000; // Windows: hourly
const MAC_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // macOS: GitHub API is rate-limited

// state: idle | checking | downloading | ready | available | none | error | unsupported
let updateState = { state: 'idle' };
let manualCheckPending = false;

function setUpdateState(next) {
  updateState = next;
  if (toolbarView && !toolbarView.webContents.isDestroyed()) {
    toolbarView.webContents.send('update-state', updateState);
  }
  if (aboutWindow && !aboutWindow.isDestroyed()) {
    aboutWindow.webContents.send('about-info', aboutInfo());
  }
  if (manualCheckPending && ['none', 'error', 'ready', 'available', 'downloading'].includes(next.state)) {
    manualCheckPending = false;
    showManualCheckResult();
  }
}

function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(Number);
  const pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

let checkForUpdates = () => {};

function setupUpdates() {
  if (!app.isPackaged) {
    updateState = { state: 'unsupported', reason: 'Development build' };
    return;
  }

  if (process.platform === 'win32') {
    const { autoUpdater } = require('electron');
    const { net } = require('electron');
    const { watchUpdateDownload } = require('./src/update-progress');
    const feed = `https://github.com/${REPO}/releases/latest/download`;
    const packagesDir = path.resolve(path.dirname(process.execPath), '..', 'packages');
    let stopProgress = null;
    const endProgress = () => { if (stopProgress) { stopProgress(); stopProgress = null; } };
    try {
      autoUpdater.setFeedURL({ url: feed });
    } catch (err) {
      updateState = { state: 'error', message: err.message };
      return;
    }
    autoUpdater.on('checking-for-update', () => {
      if (updateState.state !== 'ready') setUpdateState({ state: 'checking' });
    });
    autoUpdater.on('update-available', () => {
      setUpdateState({ state: 'downloading' });
      endProgress();
      stopProgress = watchUpdateDownload({
        feedUrl: feed,
        currentVersion: app.getVersion(),
        packagesDir,
        fetchFn: (url) => net.fetch(url),
        onProgress: (p) => {
          if (updateState.state === 'downloading') setUpdateState({ state: 'downloading', ...p });
        },
      });
    });
    autoUpdater.on('update-not-available', () => setUpdateState({ state: 'none', checkedAt: Date.now() }));
    autoUpdater.on('update-downloaded', (_e, _notes, releaseName) => {
      endProgress();
      setUpdateState({ state: 'ready', version: String(releaseName || '').replace(/^v/, '') });
    });
    autoUpdater.on('error', (err) => {
      endProgress();
      if (updateState.state !== 'ready') setUpdateState({ state: 'error', message: err && err.message });
    });
    checkForUpdates = () => {
      if (updateState.state === 'ready' || updateState.state === 'downloading') {
        setUpdateState(updateState);
        return;
      }
      autoUpdater.checkForUpdates();
    };
    // Squirrel holds a lock on first run after install; give it time.
    const firstRun = process.argv.includes('--squirrel-firstrun');
    setTimeout(checkForUpdates, firstRun ? 60 * 1000 : 10 * 1000);
    setInterval(checkForUpdates, UPDATE_INTERVAL_MS);
    return;
  }

  if (process.platform === 'darwin') {
    const { net } = require('electron');
    checkForUpdates = async () => {
      setUpdateState({ state: 'checking' });
      try {
        const res = await net.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
          headers: { Accept: 'application/vnd.github+json' },
        });
        if (!res.ok) throw new Error(`GitHub returned ${res.status}`);
        const rel = await res.json();
        const latest = String(rel.tag_name || '').replace(/^v/, '');
        if (latest && compareVersions(latest, app.getVersion()) > 0) {
          setUpdateState({ state: 'available', version: latest, url: rel.html_url || RELEASES_PAGE });
        } else {
          setUpdateState({ state: 'none', checkedAt: Date.now() });
        }
      } catch (err) {
        setUpdateState({ state: 'error', message: err.message });
      }
    };
    setTimeout(checkForUpdates, 10 * 1000);
    setInterval(checkForUpdates, MAC_CHECK_INTERVAL_MS);
    return;
  }

  updateState = { state: 'unsupported', reason: 'Not supported on this platform' };
}

function installUpdate() {
  if (updateState.state === 'ready') {
    require('electron').autoUpdater.quitAndInstall();
  } else if (updateState.state === 'available') {
    shell.openExternal(updateState.url || RELEASES_PAGE);
  }
}

function formatMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function updateStatusText() {
  switch (updateState.state) {
    case 'checking': return 'Checking for updates…';
    case 'downloading':
      return typeof updateState.percent === 'number'
        ? `Downloading an update… ${updateState.percent}% ` +
          `(${formatMB(updateState.receivedBytes)} of ${formatMB(updateState.totalBytes)} MB)`
        : 'Downloading an update…';
    case 'ready': return `Version ${updateState.version || 'update'} is ready. Restart to install.`;
    case 'available': return `Version ${updateState.version} is available to download.`;
    case 'none': return 'You have the latest version.';
    case 'error': return 'Could not check for updates. Please check your internet connection.';
    case 'unsupported': return `Automatic updates are off (${updateState.reason}).`;
    default: return 'Update check pending.';
  }
}

function showManualCheckResult() {
  if (updateState.state === 'ready' || updateState.state === 'available') {
    const isReady = updateState.state === 'ready';
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'Update available',
      message: updateStatusText(),
      buttons: [isReady ? 'Restart now' : 'Download', 'Later'],
      defaultId: 0,
      cancelId: 1,
    }).then(({ response }) => { if (response === 0) installUpdate(); });
  } else {
    dialog.showMessageBox(mainWindow, {
      type: updateState.state === 'error' ? 'warning' : 'info',
      title: 'Check for Updates',
      message: updateStatusText(),
      detail: updateState.state === 'error' && updateState.message ? updateState.message : undefined,
    });
  }
}

function manualCheckForUpdates() {
  if (updateState.state === 'unsupported') {
    showManualCheckResult();
    return;
  }
  manualCheckPending = true;
  checkForUpdates();
}

let aboutWindow = null;

function aboutInfo() {
  const { state, percent } = updateState;
  let status = '';
  if (state === 'checking') status = 'Checking for updates…';
  else if (state === 'downloading') status = `Downloading an update…${typeof percent === 'number' ? ` ${percent}%` : ''}`;
  else if (state === 'ready') status = `${updateState.version ? `Version ${updateState.version}` : 'An update'} is ready to install.`;
  else if (state === 'available') status = `Version ${updateState.version} is available.`;
  else if (state === 'none') status = 'You have the latest version.';
  else if (state === 'error') status = 'Could not check for updates.';
  else if (state === 'unsupported') status = 'Test version, updates are off.';
  return { version: app.getVersion(), state, status };
}

function showAbout() {
  if (aboutWindow && !aboutWindow.isDestroyed()) {
    aboutWindow.focus();
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  aboutWindow = new BrowserWindow({
    parent: mainWindow,
    modal: process.platform !== 'darwin', // a macOS modal is a sheet without a close button
    width: 360,
    height: 370,
    useContentSize: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    title: 'About SCD Moodle',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    backgroundColor: '#ffffff',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'src', 'about-preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  if (process.platform !== 'darwin') aboutWindow.removeMenu();
  aboutWindow.once('ready-to-show', () => {
    const [x, y] = mainWindow.getPosition();
    const [w, h] = mainWindow.getSize();
    const [aw, ah] = aboutWindow.getSize();
    aboutWindow.setPosition(Math.round(x + (w - aw) / 2), Math.round(y + (h - ah) / 2));
    aboutWindow.show();
  });
  aboutWindow.on('closed', () => { aboutWindow = null; });
  aboutWindow.loadFile(path.join(__dirname, 'src', 'about.html'));
}

ipcMain.handle('about:get-info', aboutInfo);
ipcMain.on('about:update-action', () => {
  if (updateState.state === 'ready' || updateState.state === 'available') installUpdate();
  else if (updateState.state !== 'unsupported') checkForUpdates();
});

// ── Layout helper ─────────────────────────────────────────────────────────────
function moodleBounds() {
  const [width, height] = mainWindow.getContentSize();
  return { x: 0, y: TOOLBAR_HEIGHT, width, height: height - TOOLBAR_HEIGHT };
}

function layout() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const [width] = mainWindow.getContentSize();

  toolbarView.setBounds({ x: 0, y: 0, width, height: TOOLBAR_HEIGHT });
  moodleView.setBounds(moodleBounds());
  if (connection) connection.layout();
}

// ── App ready ─────────────────────────────────────────────────────────────────
app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  setupUpdates();
  const incognito = getIncognitoSession();

  Menu.setApplicationMenu(buildMenu());

  // ── Main window ───────────────────────────────────────────────────────────
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 600,
    minHeight: 400,
    title: `SCD Moodle — v${app.getVersion()}`,
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  // ── Toolbar BrowserView ───────────────────────────────────────────────────
  toolbarView = new BrowserView({
    webPreferences: {
      preload: path.join(__dirname, 'src', 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  mainWindow.addBrowserView(toolbarView);
  toolbarView.webContents.loadFile(path.join(__dirname, 'src', 'toolbar.html'));

  // ── Moodle BrowserView (incognito) ────────────────────────────────────────
  moodleView = new BrowserView({
    webPreferences: {
      session: incognito,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  mainWindow.addBrowserView(moodleView);
  connection = setupConnectionHandling({
    mainWindow,
    view: moodleView,
    homeUrl: MOODLE_URL,
    getBounds: moodleBounds,
  });
  moodleView.webContents.loadURL(MOODLE_URL).catch(() => {}); // failures: src/connection.js

  // Initial layout
  layout();

  // Route all new-window / target=_blank links back into moodleView
  // (SEB links are handed to the installed Safe Exam Browser instead.)
  moodleView.webContents.setWindowOpenHandler(({ url }) => {
    if (isSebUrl(url)) {
      launchSeb(url);
    } else {
      moodleView.webContents.loadURL(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  // Moodle's "Launch Safe Exam Browser" button navigates to seb:// / sebs://.
  // Chromium can't load those schemes (ERR_UNKNOWN_URL_SCHEME), so intercept
  // the navigation in the page and any sub-frame and hand it off to SEB.
  const interceptSeb = (event, url) => {
    if (isSebUrl(url)) {
      event.preventDefault();
      launchSeb(url);
    }
  };
  moodleView.webContents.on('will-navigate', interceptSeb);
  moodleView.webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame) interceptSeb(event, event.url); // main frame handled by will-navigate
  });
  moodleView.webContents.on('will-redirect', interceptSeb);

  // ── Loading state + can-go-back → toolbar ─────────────────────────────────
  function sendLoading(isLoading) {
    if (!toolbarView.webContents.isDestroyed()) {
      toolbarView.webContents.send('loading-state', isLoading);
    }
  }

  function sendCanGoBack() {
    if (!toolbarView.webContents.isDestroyed()) {
      toolbarView.webContents.send('can-go-back', moodleView.webContents.canGoBack());
    }
  }

  moodleView.webContents.on('did-start-loading', () => sendLoading(true));
  moodleView.webContents.on('did-stop-loading', () => {
    sendLoading(false);
    sendCanGoBack();
  });
  moodleView.webContents.on('did-navigate', () => { pagesOpened += 1; });
  moodleView.webContents.on('did-navigate', sendCanGoBack);
  moodleView.webContents.on('did-navigate-in-page', sendCanGoBack);

  // ── IPC: toolbar buttons ──────────────────────────────────────────────────
  ipcMain.on('toolbar:refresh', () => {
    connection.reload();
  });

  ipcMain.on('toolbar:go-back', () => {
    if (!moodleView.webContents.isDestroyed() && moodleView.webContents.canGoBack()) {
      moodleView.webContents.goBack();
    }
  });

  ipcMain.handle('app:get-info', () => ({ version: app.getVersion(), update: updateState }));
  ipcMain.on('app:show-about', showAbout);
  ipcMain.on('update:install', installUpdate);

  // ── Layout on resize ──────────────────────────────────────────────────────
  mainWindow.on('resize', layout);

  // Show window once toolbar is ready (avoids white flash)
  toolbarView.webContents.once('dom-ready', () => {
    mainWindow.show();
  });

  // ── Wipe session on quit (true incognito) ─────────────────────────────────
  app.on('before-quit', async () => {
    try {
      await incognito.clearStorageData();
      await incognito.clearCache();
    } catch (_) {
      // best-effort
    }
  });

  // macOS: re-open window when dock icon clicked
  app.on('activate', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });
});

// Quit on every platform (including macOS) when the window closes, so the
// incognito session is always wiped and the next launch starts fresh.
app.on('window-all-closed', () => {
  app.quit();
});

// ── Application menu (F5 / Cmd+R reload) ─────────────────────────────────────
function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    // macOS needs an Edit menu for Cmd+C / Cmd+V / Cmd+A to work in pages.
    ...(isMac ? [{ role: 'editMenu' }] : []),
    {
      label: 'View',
      submenu: [
        {
          label: 'Reload',
          accelerator: isMac ? 'Cmd+R' : 'F5',
          click() {
            if (connection) connection.reload();
          },
        },
        {
          label: 'Hard Reload',
          accelerator: isMac ? 'Cmd+Shift+R' : 'Ctrl+Shift+R',
          click() {
            if (connection) connection.reload({ ignoreCache: true });
          },
        },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
    { role: 'windowMenu' },
    {
      label: 'Help',
      submenu: [
        { label: `SCD Moodle  v${app.getVersion()}`, enabled: false },
        { type: 'separator' },
        { label: 'Check for Updates…', click: manualCheckForUpdates },
        { type: 'separator' },
        { label: 'About SCD Moodle', click: showAbout },
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}
