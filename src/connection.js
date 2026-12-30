// Keeps the Moodle view usable when the network drops, a page hangs or a page
// crashes. A browser does this for you; Electron does not:
//   - a failed page load leaves a blank page with no message,
//   - reload() silently does nothing on a page that was opened by sending a
//     form (every quiz "Next page"), because Chromium wants to ask "send the
//     form again?" and Electron has no such dialog,
//   - a page that asks "leave without saving?" silently blocks the navigation.
//
// Rule used throughout: NEVER re-send a form. Recovery always goes back to the
// last page Moodle showed, which is safe to open again.
const { app, BrowserView, dialog, ipcMain, net, session } = require('electron');
const path = require('path');

const SLOW_MS = 20 * 1000;           // page still not answered → offer a way out
const NAV_CHECK_MS = 4 * 1000;       // page not answered yet → is Moodle reachable at all?
const WATCH_MS = 6 * 1000;           // regular check while a page is just open
const WATCH_JITTER_MS = 3 * 1000;
const PROBE_TIMEOUT_MS = 4 * 1000;
const PROBE_MIN_MS = 4 * 1000;       // plus a random part, so a whole classroom
const PROBE_JITTER_MS = 3 * 1000;    // does not hit the server at the same moment
const PROBE_MAX_MS = 60 * 1000;

const ERR_ABORTED = -3;              // replaced or stopped on purpose, not a failure
const ERR_CACHE_MISS = -400;         // going back to a page that was a form result

function setupConnectionHandling({ mainWindow, view, homeUrl, getBounds, slowMs = SLOW_MS }) {
  const wc = view.webContents;
  const homeHost = new URL(homeUrl).host;

  let screen = null;                 // what the overlay shows: { mode, checking, ... } or null
  let overlay = null;
  let overlayAttached = false;
  let pending = null;                // navigation in progress: { url, method }
  let current = null;                // last page that really opened: { url, method }
  let recover = null;                // how to get back once the connection works
  let slowTimer = null;
  let navCheckTimer = null;
  let probeTimer = null;
  let probeDelay = 0;
  let probing = false;
  let closing = false;

  // ── Overlay (covers the page area, the toolbar stays usable) ──────────────
  function sendScreen() {
    if (overlay && !overlay.webContents.isDestroyed()) overlay.webContents.send('connection-screen', screen);
  }

  function show(next) {
    if (mainWindow.isDestroyed()) return;
    screen = next;
    if (!overlay) {
      overlay = new BrowserView({
        webPreferences: {
          preload: path.join(__dirname, 'connection-preload.js'),
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      });
      overlay.setBackgroundColor('#f4f6fa');
      overlay.webContents.loadFile(path.join(__dirname, 'connection.html'));
    }
    if (!overlayAttached) {
      overlayAttached = true;        // first: the next lines can fire events
      mainWindow.addBrowserView(overlay);
      overlay.webContents.focus();
    }
    layout();
    sendScreen();
  }

  function hide() {
    clearTimeout(probeTimer);
    probeDelay = 0;
    recover = null;
    screen = null;
    if (overlayAttached && !mainWindow.isDestroyed()) {
      mainWindow.removeBrowserView(overlay);
      overlayAttached = false;
      wc.focus();
    }
  }

  function layout() {
    if (overlayAttached && !mainWindow.isDestroyed()) overlay.setBounds(getBounds());
  }

  // ── Is Moodle reachable again? ────────────────────────────────────────────
  async function moodleAnswers() {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), PROBE_TIMEOUT_MS);
    try {
      // A small static file, without cookies: this must not touch the exam.
      const res = await net.fetch(new URL('/robots.txt', homeUrl).href, {
        method: 'HEAD', cache: 'no-store', credentials: 'omit', signal: abort.signal,
      });
      return res.status < 500;
    } catch (_) {
      // "Connected, but no internet": connections stay open and never answer.
      // Drop them, or the next check would wait on the same dead connection.
      session.defaultSession.closeAllConnections().catch(() => {});
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  function scheduleProbe() {
    clearTimeout(probeTimer);
    // Each round that ends in another failure waits longer than the last.
    const wait = Math.min(PROBE_MAX_MS, PROBE_MIN_MS + probeDelay) + Math.random() * PROBE_JITTER_MS;
    probeTimer = setTimeout(tryRecover, wait);
  }

  async function tryRecover() {
    if (probing || !screen || screen.mode !== 'offline') return;
    probing = true;
    clearTimeout(probeTimer);
    show({ ...screen, checking: true });
    const ok = await moodleAnswers();
    probing = false;
    if (!screen || screen.mode !== 'offline' || wc.isDestroyed()) return;
    if (ok && recover) {
      probeDelay = Math.min(PROBE_MAX_MS, (probeDelay || PROBE_MIN_MS) * 2);
      // The page's own connections are just as dead; open new ones.
      await wc.session.closeAllConnections().catch(() => {});
      if (!screen || screen.mode !== 'offline' || !recover || wc.isDestroyed()) return;
      recover();                     // did-navigate hides the overlay when it works
    } else {
      show({ ...screen, checking: false });
      scheduleProbe();
    }
  }

  function showOffline(how) {
    recover = how;
    show({ mode: 'offline', checking: false });
    scheduleProbe();
  }

  // The connection went away while a page was simply open. The page itself is
  // fine, typed answers included, so only cover it; never reload it for this.
  function showOfflineKeepingPage() {
    recover = hide;
    show({ mode: 'offline', kept: true, checking: false });
    scheduleProbe();
  }

  // A page was asked for and no answer came: stop asking and return to the page
  // the student was on. Moodle locks its form after the first press, so that
  // page has to be opened again.
  function giveUpOnPage() {
    clearTimeout(slowTimer);
    clearTimeout(navCheckTimer);
    showOffline(() => (current && current.method === 'GET' ? wc.reload() : openLastPage()));
    wc.stop();
  }

  // ── Notice "connected, but no internet" ───────────────────────────────────
  // Nothing fails in that case, requests just never get an answer, and Windows
  // still reports a connection. So ask Moodle itself every few seconds.
  // Two misses in a row are needed, one lost packet must not cover an exam.
  async function moodleIsGone() {
    return !(await moodleAnswers()) && !(await moodleAnswers());
  }

  async function watch() {
    try {
      if (!screen && current && !wc.isLoadingMainFrame() && await moodleIsGone()
          && !screen && !wc.isDestroyed() && !wc.isLoadingMainFrame()) {
        showOfflineKeepingPage();
      }
    } finally {
      if (!closing && !wc.isDestroyed()) setTimeout(watch, WATCH_MS + Math.random() * WATCH_JITTER_MS);
    }
  }
  setTimeout(watch, WATCH_MS);

  async function checkSlowNavigation() {
    const asked = pending;
    if (screen || !asked || await moodleAnswers()) return;
    // Still waiting for that same page?
    if (!screen && pending === asked && !wc.isDestroyed() && wc.isLoadingMainFrame()) {
      if (current) giveUpOnPage();
      else showOffline(openLastPage);
    }
  }

  // Open the last good page with a normal request, never by re-sending a form.
  const openLastPage = () => wc.loadURL((current && current.url) || homeUrl).catch(() => {});

  // ── Follow every main-page navigation ─────────────────────────────────────
  // Electron's navigation events do not say whether a page is opened by a link
  // or by sending a form; the request does. Requests are only observed here.
  wc.session.webRequest.onBeforeRequest((details, callback) => {
    if (details.resourceType === 'mainFrame' && details.webContentsId === wc.id) {
      pending = { url: details.url, method: details.method };
    }
    callback({});
  });

  function onSlow() {
    if (!screen) {
      show({ mode: 'slow' });
    } else if (screen.mode === 'offline' && screen.kept) {
      giveUpOnPage();                // e.g. the exam timer sent the page meanwhile
    } else if (screen.mode === 'offline') {
      // Moodle answered the check but not the page itself: give up on this
      // attempt and try again later.
      wc.stop();
      show({ mode: 'offline', checking: false });
      scheduleProbe();
    }
  }

  wc.on('did-start-navigation', (_e, url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return;
    pending = { url, method: 'GET' };
    clearTimeout(slowTimer);
    slowTimer = setTimeout(onSlow, slowMs);
    clearTimeout(navCheckTimer);
    navCheckTimer = setTimeout(checkSlowNavigation, NAV_CHECK_MS);
  });

  wc.on('did-navigate', (_e, url) => {
    clearTimeout(slowTimer);
    current = { url, method: pending ? pending.method : 'GET' };
    pending = null;
    hide();
  });

  wc.on('did-stop-loading', () => {
    // The signal of an earlier, failed load can arrive after a retry started;
    // it must not switch off the time limit of that retry.
    if (wc.isLoadingMainFrame()) return;
    clearTimeout(slowTimer);         // also covers downloads, which never "navigate"
    if (!screen) return;
    if (screen.mode === 'slow') {
      hide();
    } else if (screen.mode === 'offline' && screen.checking && !probing) {
      show({ mode: 'offline', checking: false }); // the retry ended without a page
      scheduleProbe();
    }
  });

  wc.on('did-fail-load', (_e, code, _description, url, isMainFrame) => {
    if (!isMainFrame || code === ERR_ABORTED) return;
    clearTimeout(slowTimer);
    const failed = pending || { url, method: 'GET' };
    pending = null;

    let host = '';
    try { host = new URL(url).host; } catch (_) { /* keep '' */ }
    if (host !== homeHost) {
      // Another website: Moodle being reachable says nothing about it.
      recover = () => wc.loadURL(url).catch(() => {});
      show({ mode: 'other-site', canGoBack: wc.canGoBack() });
      return;
    }

    if (code === ERR_CACHE_MISS) {
      showOffline(() => wc.loadURL(url).catch(() => {}));
    } else if (failed.method === 'GET') {
      showOffline(() => wc.loadURL(url).catch(() => {}));
    } else if (current && current.method === 'GET' && wc.canGoBack()) {
      // Going back (rather than opening the address again) lets Chromium put
      // typed answers back in the boxes when the page allows it.
      showOffline(() => wc.goBack());
    } else {
      showOffline(openLastPage);
    }
  });

  // ── Page crashed or stopped responding ────────────────────────────────────
  // The 'responsive' event is no use here: it also fires when the overlay takes
  // the focus. Ask the page itself; it answers only once it is running again.
  wc.on('unresponsive', () => {
    if (screen) return;
    show({ mode: 'hung' });
    wc.mainFrame.executeJavaScript('1').then(() => {
      if (screen && screen.mode === 'hung') hide();
    }).catch(() => {});
  });
  wc.on('render-process-gone', (_e, details) => {
    if (closing || details.reason === 'clean-exit') return;
    clearTimeout(slowTimer);
    show({ mode: 'crashed' });
  });

  // ── "Leave without saving?" ───────────────────────────────────────────────
  mainWindow.on('close', () => { closing = true; });
  app.on('before-quit', () => { closing = true; });
  wc.on('will-prevent-unload', (event) => {
    if (closing || mainWindow.isDestroyed()) return; // closing the app works as before
    if (screen) {                    // the student already chose to go back
      event.preventDefault();
      return;
    }
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      title: 'SCD Moodle',
      message: 'Leave this page?',
      detail: 'Changes you made on this page may not be saved.',
      buttons: ['Stay on this page', 'Leave'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (choice === 1) event.preventDefault(); // = ignore the page's objection
  });

  // ── Reload that always works ──────────────────────────────────────────────
  function reload({ ignoreCache = false } = {}) {
    if (wc.isDestroyed()) return;
    if (screen) {
      act('retry');
    } else if (current && current.method !== 'GET') {
      openLastPage();
    } else if (ignoreCache) {
      wc.reloadIgnoringCache();
    } else {
      wc.reload();
    }
  }

  // ── Buttons on the overlay ────────────────────────────────────────────────
  function act(action) {
    if (!screen || wc.isDestroyed()) return;
    const { mode } = screen;
    if (action === 'wait' && (mode === 'slow' || mode === 'hung')) {
      hide();
      if (mode === 'slow') slowTimer = setTimeout(onSlow, slowMs);
    } else if (action === 'back' && mode === 'other-site' && wc.canGoBack()) {
      wc.goBack();
    } else if (action === 'retry') {
      if (mode === 'offline') {
        tryRecover();
      } else if (mode === 'other-site') {
        if (recover) recover();
      } else if (mode === 'slow') {
        giveUpOnPage();              // opens it once Moodle answers
        tryRecover();
      } else {                       // hung or crashed
        if (mode === 'hung') wc.forcefullyCrashRenderer();
        hide();
        openLastPage();
      }
    }
  }

  ipcMain.handle('connection:get-screen', () => screen);
  ipcMain.on('connection:action', (event, action) => {
    if (overlay && event.sender === overlay.webContents) act(String(action));
  });

  return { layout, reload };
}

module.exports = { setupConnectionHandling };
