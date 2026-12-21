'use strict';
/** TGDrive main process: window, tray, timers, and the IPC surface the
 *  renderer is allowed to touch. All Telegram work stays here; the
 *  renderer never sees a session string, an API hash, or a password
 *  it didn't just type. */
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, safeStorage, nativeTheme, Notification, powerMonitor } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { Store } = require('./store');
const { Secrets } = require('./secrets');
const { TelegramAdapter } = require('./telegramAdapter');
const { SyncEngine } = require('./syncEngine');
const { DriveService } = require('./driveService');
const { WebDavServer } = require('./webdav');
const { DriveMount, detect } = require('./driveMount');
const { checkForUpdates, compareVersions, detectInstallKind, shouldPromptUpdate, downloadAsset } = require('./updates');
const { validateApiKey, evaluateAccess, requireTaskAccess, requireSignInAccess } = require('../core/accessGate');
const { KEY_TUTORIAL_VIDEO_URL, HOW_TO_USE_VIDEO_URL, MY_TELEGRAM_URL } = require('./config');
/** TGDrive ships with no Telegram key at all. The only key that ever
 *  exists here is the one this user typed on the key screen, kept
 *  with their session and never sent to the renderer. Until that key
 *  and a signed-in session both exist, the gate in core/accessGate.js
 *  keeps every task off — see gated() below. */
function accessInput() {
  return { apiId: secretData.userApiId, apiHash: secretData.userApiHash, session: secretData.session, signedIn: !!adapter && !!store?.data.account };
}
function access() { return evaluateAccess(accessInput()); }
function userKey() { return { apiId: secretData.userApiId, apiHash: secretData.userApiHash }; }
function requireKey() { requireSignInAccess(accessInput()); return userKey(); }

const ROOT = path.join(__dirname, '..', '..');
let win = null, tray = null, store, secrets, engine, drive, webdav, mount, adapter = null, secretData = {};
let syncTimer = null, peerTimer = null, updateTimer = null, quitting = false, quitCleanedUp = false, previewsRunning = null;
// Updates: versions already announced this run, the download in
// flight (if any), and the verified file waiting to install. The
// renderer never names a file — install only ever runs what this
// process downloaded and checked itself.
const sessionPrompted = [];
let updateDownload = null, downloadedUpdate = null;
const pendingAsks = new Map();

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
app.setName('TGDrive');
if (process.platform === 'win32') app.setAppUserModelId('com.sritzone.tgdrive');

function cacheDir() { return store.settings.cachePath || path.join(app.getPath('userData'), 'cache'); }
function emit(channel, payload) { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); }

function state() {
  return {
    version: app.getVersion(), platform: process.platform,
    account: store.data.account, signedIn: access().signedIn,
    access: access(), userKeySet: access().hasKey,
    userApiId: access().hasKey ? secretData.userApiId : null, // the id may prefill the change-key form; the hash never leaves this process
    help: { keyTutorialVideoUrl: KEY_TUTORIAL_VIDEO_URL || null, howToUseVideoUrl: HOW_TO_USE_VIDEO_URL || null, myTelegramUrl: MY_TELEGRAM_URL },
    sessionEncrypted: secrets.encrypted,
    settings: store.settings, folders: store.data.folders,
    removedFolders: store.data.removedFolders || [],
    bin: store.data.bin, activity: store.data.activity,
    transfers: engine.transfers, syncing: [...engine.running.keys()],
    stats: drive.stats(), loading: drive.loading, connection: adapter && adapter.connectionState ? adapter.connectionState() : { state: 'offline' }, loadError: drive.loadError, mount: { mounted: mount.mounted, letter: mount.letter || store.settings.driveMount.letter, detect: mount.detect(), ...mount.status() },
    cachePath: cacheDir(), dataPath: app.getPath('userData'),
    encryptionReady: !!secretData.encryptionPassword,
    systemDark: nativeTheme.shouldUseDarkColors,
    updates: updateState(),
  };
}
function pushState() { emit('state', state()); }

function saveSecrets(patch) { secretData = { ...secretData, ...patch }; secrets.save(secretData); }

function askUser(kind, hint) {
  return new Promise((resolve, reject) => {
    const id = `${Date.now()}-${Math.random()}`;
    pendingAsks.set(id, { resolve, reject });
    emit('auth:prompt', { id, kind, hint: hint || null });
  });
}

/** Icons and thumbnails prepare themselves in the background.
 *  The old version downloaded whole images into a previews folder
 *  that nothing ever read — bandwidth spent, Explorer none the
 *  wiser. This warms the real read cache instead: small images
 *  whole, videos by their head and tail blocks, which is what a
 *  thumbnail actually seeks to. One file at a time, under the same
 *  concurrency cap Explorer uses, and a file that won't read is
 *  simply left for Explorer to fetch itself. Cached blocks make
 *  later runs nearly free. */
function preparePreviews() {
  if (previewsRunning || !access().canRunTasks) return previewsRunning || Promise.resolve({ done: 0, total: 0 });
  previewsRunning = (async () => {
    const jobs = [];
    for (const f of store.data.folders) for (const e of ((drive.listings.get(f.id) || {}).active || [])) {
      if (e.encrypted) continue;
      if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(e.relPath) && e.size < 25 * 1024 * 1024) jobs.push({ f, e });
      else if (/\.(mp4|mkv|webm|mov|avi|m4v)$/i.test(e.relPath) || e.kind === 'video') jobs.push({ f, e });
    }
    let done = 0;
    for (const { f, e } of jobs) {
      if (!access().canRunTasks) break; // signed out mid-run: stop quietly
      try { await drive.primePreview(f, e); } catch { /* skip unreadable */ }
      done++;
    }
    return { done, total: jobs.length };
  })().catch((e) => { store.log('error', 'Background previews hit a problem', e.message); return { done: 0, total: 0 }; })
    .finally(() => { previewsRunning = null; });
  return previewsRunning;
}

/** What always happens once TGDrive is signed in and set up: mount
 *  (if that toggle is on and the tools exist — startup never
 *  downloads), one sync, then previews behind it. Only the mount
 *  has a toggle; the rest isn't a choice the UI offers. */
async function startupSequence() {
  if (store.settings.mountOnStartup && mount.detect().ready) {
    await mount.mount({ allowDownload: false }).then(() => { drive.mounted = true; }).catch((e) => store.log('error', 'Automatic mount failed', e.message));
  }
  engine.syncAll('start').then(async () => { pushState(); await preparePreviews(); }).catch(() => {});
}

let sessionWork = null, startupDoneFor = null;
/** Wire the one client's events once. A reconnect triggers a quiet
 *  catch-up (incremental, so usually one empty answer per folder),
 *  never a remount and never a blank page. */
function attachAdapter(a) {
  a.onChannelChanged = (channelId, kind) => drive.noteChannelChanged(channelId, kind);
  a.onConnection = (st) => {
    pushState();
    if (st.state === 'connected' && adapter === a && (store.data.account || secretData.session)) ensureSessionWork(); // not mid-login
  };
  return a;
}
function ensureSessionWork() {
  if (sessionWork) return sessionWork;
  sessionWork = (async () => {
    if (!adapter) return;
    if (!store.data.account) {
      store.data.account = await adapter.currentUser();
      if (!store.data.account) { store.log('account', 'Saved session is no longer valid. Sign in again.'); adapter = null; pushState(); return; }
      store.save();
    }
    startTimers(); pushState();
    const first = startupDoneFor !== adapter;
    startupDoneFor = adapter;
    if (first && store.settings.mountOnStartup && mount.detect().ready && !mount.mounted) {
      await mount.mount({ allowDownload: false }).then(() => { drive.mounted = true; pushState(); }).catch((e) => store.log('error', 'Automatic mount failed', e.message));
    }
    await drive.refresh().catch((e) => store.log('error', 'Could not refresh the drive', e.message));
    pushState();
    if (first) {
      await engine.sweepBin().catch(() => {});
      await engine.heartbeat().catch(() => {});
      await engine.syncAll('start').catch(() => {});
      pushState(); await preparePreviews().catch(() => {});
    }
  })().catch((e) => store.log('error', 'Telegram catch-up hit a problem', e.message))
    .finally(() => { sessionWork = null; pushState(); });
  return sessionWork;
}

async function afterLogin() {
  startupDoneFor = adapter; // this function is the startup work
  saveSecrets({ session: adapter.sessionString() });
  store.data.account = await adapter.currentUser();
  store.log('account', `Signed in as ${store.data.account.firstName || store.data.account.username || 'Telegram user'}`);
  store.save(); pushState();
  // First sign-in creates the private TGDrive index channel, discovers
  // folder channels, registers this computer, and mounts if it can.
  try {
    await adapter.ensureIndexChannel();
    await drive.refresh();
    await engine.heartbeat().catch(() => {});
    await drive.saveIndex().catch((e) => store.log('error', 'Could not save the first index', e.message));
    await engine.sweepBin().catch(() => {});
    applyAutoStart(); // first sign-in is when Windows learns about TGDrive
    await startupSequence();
  } catch (e) { store.log('error', 'Setup after sign-in hit a problem', e.message); }
  startTimers(); pushState();
  return state();
}

function startTimers() {
  clearInterval(syncTimer); clearInterval(peerTimer);
  const mins = store.settings.autoSync ? store.settings.autoSyncMinutes : 0;
  if (mins > 0) syncTimer = setInterval(() => { if (access().canRunTasks) engine.syncAll('timer').then(async () => { pushState(); await preparePreviews(); }).catch(() => {}); }, mins * 60000);
  const secs = store.settings.otherComputersCheckSeconds || 60;
  peerTimer = setInterval(async () => {
    if (!access().canRunTasks) return;
    try { const r = await drive.checkForChanges(); if (r.changed) pushState(); } catch { /* offline is normal */ }
  }, secs * 1000);
}

function applyAutoStart() {
  if (process.platform !== 'win32') return;
  // The toggle decides, and it's on by default — but Windows only
  // gets a login item once there's a signed-in drive worth starting.
  // A first run that hasn't signed in registers nothing, signing in
  // registers it, and signing out removes it again. Called on every
  // start as well as on toggle, so the settings-version migration
  // that turned this on for existing installs actually reaches
  // Windows instead of just changing a JSON file.
  const worthStarting = access().hasKey && !!secretData.session;
  app.setLoginItemSettings({ openAtLogin: !!store.settings.startWithWindows && worthStarting, path: process.execPath,
    args: app.isPackaged ? ['--hidden'] : [ROOT, '--hidden'] });
}

// ---------- updates -------------------------------------------------
// Check on every launch and then every six hours, because TGDrive
// lives in the tray for days at a time. A found update gets a Windows
// notification and, when the window is there to see it, the popup.
// Offline says nothing at all.

function installKind() { return detectInstallKind({ isPackaged: app.isPackaged }); }

/** What the renderer is allowed to know: the last real answer from
 *  GitHub, when we last asked, and which kind of copy this is. A
 *  remembered "update available" dies the moment it's the version
 *  already running — that's what the morning after an update looks
 *  like, and it shouldn't offer itself again. */
function updateState() {
  const u = store.data.updates || {};
  let info = u.info || null;
  if (info && info.status === 'update-available' && compareVersions(app.getVersion(), info.latest) >= 0) info = null;
  return { info, lastCheckedAt: u.lastCheckedAt || null, kind: installKind(),
    downloaded: downloadedUpdate ? { version: downloadedUpdate.version, file: downloadedUpdate.file } : null };
}

function rememberUpdateCheck(r) {
  const u = store.data.updates || (store.data.updates = {});
  u.lastCheckedAt = Date.now();
  // "Couldn't reach GitHub" doesn't erase a real answer from earlier.
  if (r.status !== 'unavailable') u.info = r;
  store.save();
}

function showUpdatePopup() {
  if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
  emit('updates', { ...updateState(), showPopup: true });
}

function notifyUpdate(info) {
  if (!Notification.isSupported()) return;
  const n = new Notification({
    title: `TGDrive ${info.latest} is available`,
    body: `You're on ${app.getVersion()}. Updating keeps the bugs and security issues that are already fixed from staying on your PC.`,
    icon: path.join(ROOT, 'assets', 'icon-256.png'),
  });
  n.on('click', showUpdatePopup);
  n.show();
}

/** One check, automatic or asked for. Automatic checks respect the
 *  quiet rules (once per version per session, a day of silence after
 *  "Later"); a person pressing the button in Settings always gets an
 *  answer, popup included. */
async function runUpdateCheck({ manual = false } = {}) {
  const r = await checkForUpdates(app.getVersion());
  rememberUpdateCheck(r);
  pushState();
  if (r.status === 'update-available') {
    if (manual) { showUpdatePopup(); }
    else if (shouldPromptUpdate(r, { dismissed: store.data.updates?.dismissed || null, sessionPrompted })) {
      sessionPrompted.push(r.latest);
      store.log('app', `TGDrive ${r.latest} is available (you're on ${app.getVersion()})`);
      notifyUpdate(r);
      // The popup only interrupts a window someone can actually see.
      // In the tray, the notification is the whole announcement, and
      // clicking it brings the popup forward.
      if (win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()) emit('updates', { ...updateState(), showPopup: true });
    }
  }
  return r;
}

function startUpdateChecks() {
  clearInterval(updateTimer);
  if (!store.settings.checkUpdatesOnStart) return;
  // A few seconds in: after first paint and the drive, never in
  // front of them. Signed in or not — an old build is an old build
  // on the key screen too.
  setTimeout(() => runUpdateCheck().catch(() => {}), 6000);
  updateTimer = setInterval(() => runUpdateCheck().catch(() => {}), 6 * 60 * 60 * 1000);
}

/** Where the new exe lands. An installed copy downloads to temp,
 *  because the file is rubbish the moment Setup finishes. A portable
 *  copy downloads beside itself, since that exe IS the update and
 *  the user has to be able to find it — Downloads if that folder
 *  won't take it. */
async function updateDownloadDir(kind) {
  if (kind === 'portable') {
    const beside = process.env.PORTABLE_EXECUTABLE_DIR
      || (process.env.PORTABLE_EXECUTABLE_FILE && path.dirname(process.env.PORTABLE_EXECUTABLE_FILE));
    if (beside) { try { await fsp.access(beside, fs.constants.W_OK); return beside; } catch { /* read-only stick: Downloads it is */ } }
    return app.getPath('downloads');
  }
  return path.join(app.getPath('temp'), 'TGDrive-update');
}

async function downloadUpdate() {
  const info = updateState().info;
  if (!info || info.status !== 'update-available') throw new Error('There is no update to download. Check again first.');
  const kind = installKind();
  if (kind === 'dev') throw new Error('This is a development copy, so TGDrive will not install over it. The release page has the files.');
  const asset = kind === 'portable' ? info.assets?.portable : info.assets?.setup;
  if (!asset) throw new Error('That release does not carry the file this copy needs. The release page has whatever was published.');
  if (updateDownload) throw new Error('The download is already running.');
  if (downloadedUpdate && downloadedUpdate.version === info.latest && fs.existsSync(downloadedUpdate.file)) return downloadedUpdate;
  const controller = new AbortController();
  updateDownload = controller;
  try {
    emit('updates:progress', { phase: 'downloading', received: 0, total: asset.size, percent: 0 });
    const r = await downloadAsset(asset, await updateDownloadDir(kind), {
      signal: controller.signal,
      onProgress: (p) => emit('updates:progress', { phase: 'downloading', ...p }),
    });
    downloadedUpdate = { version: info.latest, kind, file: r.file, size: r.size };
    store.log('app', `TGDrive ${info.latest} downloaded and checked`, r.file);
    emit('updates:progress', { phase: 'ready', received: r.size, total: r.size, percent: 100, file: r.file, kind });
    return downloadedUpdate;
  } catch (e) {
    emit('updates:progress', { phase: e.cancelled ? 'cancelled' : 'error', error: e.message });
    throw e;
  } finally { updateDownload = null; }
}

/** Hand over to the new version and get out of its way.
 *
 *  Installed: unmount cleanly first (Setup replacing rclone's owner
 *  mid-mount is how Explorer ends up with a red X), disconnect, then
 *  start Setup with the flags electron-builder's own updater uses —
 *  --updated so it keeps the existing install folder and mode, /S so
 *  there's no wizard, --force-run so TGDrive comes back when it's
 *  done — and quit at once, because Windows won't replace files a
 *  running app holds open. Silent also means SmartScreen normally
 *  stays out of it: the exe was fetched by TGDrive rather than a
 *  browser, so it carries no mark of the web. "Normally" is the
 *  honest word until the installer is code-signed.
 *
 *  Portable: nothing is installed and nothing pretends otherwise.
 *  The new exe simply starts, and this copy closes — releasing the
 *  single-instance lock first, or the new copy would politely hand
 *  focus back to the old one and exit. */
async function installDownloadedUpdate() {
  const d = downloadedUpdate;
  if (!d || !fs.existsSync(d.file)) throw new Error('The update is not downloaded yet.');
  if ((await fsp.stat(d.file)).size !== d.size) throw new Error('The downloaded file changed on disk, so TGDrive will not run it. Download it again.');
  emit('updates:progress', { phase: 'installing', kind: d.kind });
  await mount.unmount().catch(() => {}); drive.mounted = false;
  if (adapter) await adapter.disconnect().catch(() => {});
  store.log('app', d.kind === 'portable' ? `Opening TGDrive ${d.version} and closing this copy` : `Installing TGDrive ${d.version}`);
  const env = { ...process.env };
  delete env.PORTABLE_EXECUTABLE_DIR; delete env.PORTABLE_EXECUTABLE_FILE;
  const args = d.kind === 'portable' ? [] : ['--updated', '/S', '--force-run'];
  const child = spawn(d.file, args, { detached: true, stdio: 'ignore', env, windowsHide: d.kind !== 'portable' });
  child.on('error', (e) => store.log('error', 'Could not start the update', e.message));
  child.unref();
  app.releaseSingleInstanceLock();
  quitting = true; quitCleanedUp = true; // cleanup already happened, above
  app.quit();
  return { installing: true };
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180, height: 800, minWidth: 920, minHeight: 620, show: false,
    title: 'TGDrive', icon: path.join(ROOT, 'assets', 'icon-256.png'),
    backgroundColor: '#ffffff', autoHideMenuBar: true,
    webPreferences: { preload: path.join(ROOT, 'src', 'preload', 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(ROOT, 'src', 'renderer', 'index.html'));
  win.once('ready-to-show', () => { if (!process.argv.includes('--hidden')) win.show(); });
  // Closing the window always leaves TGDrive in the tray, sync and
  // all. The tray's Quit is the way out, so it has to really quit.
  win.on('close', (e) => { if (!quitting && tray) { e.preventDefault(); win.hide(); } });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
}

function createTray() {
  try {
    tray = new Tray(path.join(ROOT, 'assets', process.platform === 'win32' ? 'icon-32.png' : 'icon-32.png'));
    tray.setToolTip('TGDrive');
    const menu = () => Menu.buildFromTemplate([
      { label: 'Open TGDrive', click: () => { win.show(); win.focus(); } },
      { label: 'Sync now', enabled: access().canRunTasks, click: () => { if (access().canRunTasks) engine.syncAll('tray').then(pushState); } },
      { label: mount.mounted ? `Unmount ${mount.letter}` : `Mount ${store.settings.driveMount.letter}`, enabled: access().canRunTasks, click: async () => { if (!access().canRunTasks) return; try { mount.mounted ? await mount.unmount() : await mount.mount(); } catch (e) { store.log('error', e.message); } pushState(); } },
      { type: 'separator' },
      { label: 'Quit', click: () => { quitting = true; app.quit(); } },
    ]);
    tray.on('right-click', () => tray.popUpContextMenu(menu()));
    tray.on('double-click', () => { win.show(); win.focus(); });
  } catch { /* tray unavailable on some Linux desktops */ }
}

async function dirUsage(dir) {
  let bytes = 0, files = 0;
  async function walk(d) {
    let items = []; try { items = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      const p = path.join(d, it.name);
      if (it.isDirectory()) await walk(p);
      else { try { bytes += (await fsp.stat(p)).size; files++; } catch { /* raced a delete */ } }
    }
  }
  await walk(dir); return { bytes, files };
}

function handle(name, fn) {
  ipcMain.handle(name, async (_e, ...args) => {
    try { const r = await fn(...args); pushState(); return { ok: true, data: r === undefined ? state() : r }; }
    catch (e) { store.log('error', e.message); pushState(); return { ok: false, error: e.message }; }
  });
}

/** Every task that touches Telegram, the drive, or the account goes
 *  through here. The check runs in the main process, so it holds even
 *  if the renderer is confused, outdated, or being poked at. */
function gated(name, fn) {
  handle(name, async (...args) => { requireTaskAccess(accessInput()); return fn(...args); });
}

/** The saved session gets one client for the life of the app.
 *  This used to await connect() under a timeout and set adapter=null
 *  on any failure, so a slow start killed keepalive, timers, and
 *  every task until restart. Now the cached account and folders open
 *  the app immediately, the client connects (and reconnects) in the
 *  background forever, and its connected event runs the catch-up. */
async function reconnectSavedSession() {
  if (!secretData.session || !access().hasKey) return false;
  if (!adapter) { const k = userKey(); adapter = attachAdapter(new TelegramAdapter({ apiId: k.apiId, apiHash: k.apiHash, session: secretData.session })); }
  adapter.startConnecting();
  if (store.data.account) {
    startTimers();
    if (store.settings.mountOnStartup && mount.detect().ready && !mount.mounted) {
      mount.mount({ allowDownload: false }).then(() => { drive.mounted = true; pushState(); }).catch((e) => store.log('error', 'Automatic mount failed', e.message));
    }
    pushState();
  }
  // Give a healthy network a moment to finish inline, but a slow one
  // doesn't hold startup hostage and never loses the client.
  if (await adapter.waitForConnection(8000)) await ensureSessionWork();
  else store.log('app', 'Telegram is still connecting; TGDrive opened from cache and will catch up by itself.');
  pushState();
  return true;
}

function registerIpc() {
  handle('state:get', () => state());
  ipcMain.on('auth:answer', (_e, { id, value, cancel }) => {
    const p = pendingAsks.get(id); if (!p) return; pendingAsks.delete(id);
    cancel ? p.reject(new Error('Sign-in cancelled.')) : p.resolve(value);
  });

  handle('auth:saveUserKey', async ({ apiId, apiHash }) => {
    const v = validateApiKey(apiId, apiHash);
    if (!v.ok) throw new Error(v.error);
    saveSecrets({ userApiId: v.apiId, userApiHash: v.apiHash });
    store.log('account', 'Your own Telegram API key was saved on this computer. It will not be shown again.');
    // A session may already be sitting here waiting for exactly this.
    if (secretData.session && !access().signedIn) await reconnectSavedSession();
  });
  handle('auth:clearUserKey', async () => {
    if (access().signedIn) throw new Error('Sign out first — the key and the session leave together.');
    saveSecrets({ userApiId: null, userApiHash: null });
  });
  handle('auth:phone', async (phone) => {
    const k = requireKey(); adapter = attachAdapter(new TelegramAdapter({ apiId: k.apiId, apiHash: k.apiHash }));
    await adapter.loginWithPhone(String(phone).trim(), askUser);
    return afterLogin();
  });
  handle('auth:qr', async () => {
    const k = requireKey(); adapter = attachAdapter(new TelegramAdapter({ apiId: k.apiId, apiHash: k.apiHash }));
    let QRCode = null; try { QRCode = require('qrcode'); } catch { /* renderer shows the link instead */ }
    await adapter.loginWithQr(async (url, expiresAt) => {
      emit('auth:qr', { url, expiresAt, dataUrl: QRCode ? await QRCode.toDataURL(url, { width: 520, margin: 1, color: { dark: '#111111', light: '#ffffff' } }) : null });
    }, askUser);
    return afterLogin();
  });
  handle('auth:signOut', async () => {
    await mount.unmount().catch(() => {});
    if (adapter) await adapter.logout().catch(() => {});
    adapter = null; startupDoneFor = null; store.data.account = null; saveSecrets({ session: '', userApiId: null, userApiHash: null });
    store.log('account', 'Signed out. Files stay on Telegram.'); store.save(); applyAutoStart();
  });

  gated('drive:refresh', () => drive.refresh({ forceScan: true }));
  gated('drive:mount', async () => { const r = await mount.mount(); drive.mounted = true; drive.refresh().then(pushState).catch(() => {}); return r; }); // cached folders mount now; Telegram corrects them behind it
  handle('drive:unmount', async () => { const r = await mount.unmount(); drive.mounted = false; return r; });
  gated('drive:openExplorer', async () => {
    const letter = mount.letter || store.settings.driveMount.letter;
    if (!mount.mounted) throw new Error('The drive is not mounted yet.');
    const err = await shell.openPath(letter + '\\'); if (err) throw new Error(err);
  });
  gated('drive:setLetter', async (letter) => {
    const was = mount.mounted; if (was) await mount.unmount();
    store.updateSettings({ driveMount: { letter } });
    if (was) await mount.mount();
  });
  gated('drive:createFolder', (name) => drive.createFolder(name));
  gated('drive:renameFolder', ({ id, name }) => drive.renameFolder(id, name));
  gated('drive:removeFolder', (id) => drive.removeFromDrive(id));
  gated('drive:restoreFolder', (channelId) => drive.restoreRemoved(channelId));
  gated('drive:removeFolderForever', (channelId) => drive.removeForever(channelId));
  gated('drive:forgetFolderForever', (channelId) => drive.forgetForever(channelId));
  gated('index:save', () => drive.saveIndex({ force: true, pinNow: true }));
  gated('index:check', () => drive.checkForChanges());

  // Refresh first, so new phone folders exist; sync reuses its channel reads.
  gated('sync:now', async () => {
    // Refresh first so new phone folders exist — but a refresh that
    // failed is part of the answer, not something to swallow before
    // declaring "Sync finished."
    let refreshError = null;
    await drive.refresh({ forceScan: true }).catch((e) => { refreshError = e.message; }); // manual: fresh dialog scan, engine full-reconciles folders
    const report = await engine.syncAll('manual');
    if (refreshError) { report.errors.unshift(`Loading folders: ${refreshError}`); report.ok = false; }
    await drive.saveIndex().catch((e) => { report.errors.push(`Index: ${e.message}`); report.ok = false; store.log('error', 'Could not save the index after sync', e.message); });
    preparePreviews();
    return report;
  });
  gated('sync:folder', (id) => engine.syncFolder(id, 'manual'));
  gated('sync:addLocalFolder', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Choose a folder to sync' });
    if (canceled || !filePaths[0]) return state();
    const f = await engine.addFolder(filePaths[0]);
    engine.syncFolder(f.id, 'manual').then(pushState).catch(pushState);
  });
  gated('sync:pause', ({ id, paused }) => { const f = store.folder(id); if (f) { f.paused = !!paused; store.save(); } });
  gated('sync:direction', ({ id, direction }) => { const f = store.folder(id); if (f) { f.direction = direction; store.save(); } });
  gated('sync:machines', () => engine.machines());
  gated('sync:availableChannels', () => engine.availableChannels());

  gated('bin:restore', (id) => engine.restoreBinEntry(id));
  gated('bin:deleteForever', (id) => engine.deleteBinForever(id));
  gated('bin:empty', () => engine.emptyBin());

  handle('settings:update', (patch) => { store.updateSettings(patch); applyAutoStart(); startTimers(); if ('checkUpdatesOnStart' in patch) startUpdateChecks(); });
  handle('settings:chooseCache', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'Choose the cache folder' });
    if (!canceled && filePaths[0]) store.updateSettings({ cachePath: filePaths[0] });
  });
  handle('cache:usage', async () => ({ ...(await dirUsage(cacheDir())), previews: (await drive.readCache.usage()).blocks, path: cacheDir() }));
  handle('cache:clear', async () => { await fsp.rm(cacheDir(), { recursive: true, force: true }); await fsp.mkdir(cacheDir(), { recursive: true }); drive.readCache.reset(); store.log('cache', 'Cleared the read cache'); });
  gated('cache:preload', () => preparePreviews());
  handle('encryption:set', async ({ enabled, password }) => {
    if (enabled) {
      if (!password || password.length < 6) throw new Error('Use at least 6 characters.');
      saveSecrets({ encryptionPassword: password });
    }
    store.updateSettings({ encryption: { enabled: !!enabled } });
    store.log('settings', enabled ? 'File encryption turned on for new uploads' : 'File encryption turned off (already-encrypted files still need the password)');
  });

  // Updates aren't behind the Telegram gate: a copy sitting on the
  // key screen for a month still deserves its security fixes.
  handle('updates:check', () => runUpdateCheck({ manual: true }));
  handle('updates:dismiss', (version) => {
    const info = updateState().info;
    if (!info || info.latest !== version) return;
    (store.data.updates || (store.data.updates = {})).dismissed = { version, at: Date.now() };
    store.save();
  });
  handle('updates:download', () => downloadUpdate());
  handle('updates:cancelDownload', () => { if (updateDownload) updateDownload.abort(); });
  handle('updates:install', () => installDownloadedUpdate());
  handle('updates:openDownloadFolder', () => {
    if (!downloadedUpdate) throw new Error('Nothing has been downloaded yet.');
    shell.showItemInFolder(downloadedUpdate.file);
  });
  handle('app:openDataFolder', () => shell.openPath(app.getPath('userData')));
  handle('app:openExternal', (url) => {
    const allowed = /^https:\/\/(my\.telegram\.org|github\.com|winfsp\.dev|rclone\.org)\//.test(url)
      || url === MY_TELEGRAM_URL
      // The two tutorial videos: only the exact links from config.js,
      // and only over https, wherever Safi ends up hosting them.
      || [KEY_TUTORIAL_VIDEO_URL, HOW_TO_USE_VIDEO_URL].some((video) => !!video && url === video && /^https:\/\//.test(url));
    if (allowed) shell.openExternal(url);
  });
  handle('log:clear', () => { store.data.activity = []; store.save(); });
  handle('log:export', async () => {
    const { canceled, filePath } = await dialog.showSaveDialog(win, { defaultPath: 'tgdrive-log.txt' });
    if (canceled || !filePath) return;
    await fsp.writeFile(filePath, store.data.activity.map((a) => `${new Date(a.at).toISOString()} [${a.type}] ${a.message}${a.detail ? '\n    ' + a.detail : ''}`).join('\n'));
  });
}

app.whenReady().then(async () => {
  store = new Store(app.getPath('userData'));
  secrets = new Secrets(app.getPath('userData'), safeStorage);
  secretData = secrets.load() || {};
  fs.mkdirSync(cacheDir(), { recursive: true });
  engine = new SyncEngine({ store, getAdapter: () => adapter, cacheDir: cacheDir(), getEncryptionPassword: () => secretData.encryptionPassword || null });
  drive = new DriveService({ store, engine, getAdapter: () => adapter, getEncryptionPassword: () => secretData.encryptionPassword || null, cacheDir: cacheDir() });
  webdav = new WebDavServer({ drive, store, cacheDir: cacheDir() });
  mount = new DriveMount({ store, webdav, cacheDir: cacheDir(), toolsDir: path.join(app.getPath('userData'), 'tools'), onState: pushState });
  drive.onLoading = pushState;
  engine.on('transfers', () => emit('transfers', engine.transfers));
  engine.on('state', pushState);
  registerIpc(); createWindow(); createTray(); applyAutoStart(); startUpdateChecks();
  nativeTheme.on('updated', pushState);
  if (powerMonitor) {
    powerMonitor.on('resume', () => { if (adapter) adapter.wake().catch(() => {}); });
    powerMonitor.on('unlock-screen', () => { if (adapter) adapter.wake().catch(() => {}); });
  }
  store.log('app', `TGDrive v${app.getVersion()} started`);
  // A crash or a forced close can leave rclone holding a drive
  // whose TGDrive is gone — Explorer shows that as a red X, and no
  // network-mapping cleanup can touch it. Close any orphan we can
  // prove is ours before anything tries to mount. This runs whether
  // or not anyone is signed in, because the ghost doesn't care.
  await mount.cleanupOrphanedMounts().catch((e) => store.log('error', 'Couldn\'t check for an old TGDrive drive process', e.message));
  pushState();

  if (!access().hasKey) {
    store.log('account', secretData.session
      ? 'A saved session is here, but no API key. Everything stays off until you add your own key from my.telegram.org.'
      : 'No API key yet. Add your own from my.telegram.org — signing in and every task stay off until you do.');
  } else if (secretData.session) {
    await reconnectSavedSession();
  }
  pushState();
});

app.on('window-all-closed', () => { if (quitting || !tray) app.quit(); }); // tray app: only Quit quits
app.on('before-quit', (e) => {
  quitting = true;
  if (quitCleanedUp) return;
  // An async handler alone doesn't hold the quit, so unmounting —
  // and cleaning up any stale network mapping — could lose the
  // race with the process ending. Hold the quit once, clean up,
  // then quit for real.
  e.preventDefault();
  (async () => {
    try { if (mount) await mount.unmount().catch(() => {}); if (adapter) await adapter.disconnect(); }
    finally { quitCleanedUp = true; app.quit(); }
  })();
});
