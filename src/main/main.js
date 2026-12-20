'use strict';
/** TGDrive main process: window, tray, timers, and the IPC surface the
 *  renderer is allowed to touch. All Telegram work stays here; the
 *  renderer never sees a session string, an API hash, or a password
 *  it didn't just type. */
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, safeStorage, nativeTheme } = require('electron');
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
const { checkForUpdates } = require('./updates');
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
let syncTimer = null, peerTimer = null, quitting = false, quitCleanedUp = false, previewsRunning = null;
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
    stats: drive.stats(), mount: { mounted: mount.mounted, letter: mount.letter || store.settings.driveMount.letter, detect: mount.detect(), ...mount.status() },
    cachePath: cacheDir(), dataPath: app.getPath('userData'),
    encryptionReady: !!secretData.encryptionPassword,
    systemDark: nativeTheme.shouldUseDarkColors,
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
 *  There's no toggle and no button anymore; existing previews are
 *  skipped, one run at a time, and a file that won't read is simply
 *  left for Explorer to fetch the slow way. */
function preparePreviews() {
  if (previewsRunning || !access().canRunTasks) return previewsRunning || Promise.resolve({ done: 0, total: 0 });
  previewsRunning = (async () => {
    const jobs = [];
    for (const f of store.data.folders) for (const e of ((drive.listings.get(f.id) || {}).active || [])) if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(e.relPath) && e.size < 25 * 1024 * 1024) jobs.push({ f, e });
    let done = 0;
    await fsp.mkdir(path.join(cacheDir(), 'previews'), { recursive: true });
    for (const { f, e } of jobs) {
      if (!access().canRunTasks) break; // signed out mid-run: stop quietly
      const dest = path.join(cacheDir(), 'previews', `${e.fileId}-${path.basename(e.relPath)}`);
      if (!fs.existsSync(dest)) { try { await fsp.writeFile(dest, await drive.readFile(f, e)); } catch { /* skip unreadable */ } }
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

async function afterLogin() {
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

/** Try the saved session, now that a key exists to use it with.
 *  Returns true when the computer is signed in and set up. */
async function reconnectSavedSession() {
  if (!secretData.session || !access().hasKey) return false;
  try {
    const k = userKey(); adapter = new TelegramAdapter({ apiId: k.apiId, apiHash: k.apiHash, session: secretData.session });
    await adapter.connect();
    store.data.account = await adapter.currentUser();
    if (!store.data.account) { adapter = null; store.log('account', 'Saved session is no longer valid. Sign in again.'); return false; }
    store.save(); pushState();
    await drive.refresh().catch((e) => store.log('error', 'Could not refresh the drive', e.message));
    await engine.sweepBin().catch(() => {});
    await engine.heartbeat().catch(() => {});
    await startupSequence();
    startTimers();
    return true;
  } catch (e) { adapter = null; store.log('error', 'Could not reconnect to Telegram', e.message); return false; }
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
    const k = requireKey(); adapter = new TelegramAdapter({ apiId: k.apiId, apiHash: k.apiHash });
    await adapter.loginWithPhone(String(phone).trim(), askUser);
    return afterLogin();
  });
  handle('auth:qr', async () => {
    const k = requireKey(); adapter = new TelegramAdapter({ apiId: k.apiId, apiHash: k.apiHash });
    let QRCode = null; try { QRCode = require('qrcode'); } catch { /* renderer shows the link instead */ }
    await adapter.loginWithQr(async (url, expiresAt) => {
      emit('auth:qr', { url, expiresAt, dataUrl: QRCode ? await QRCode.toDataURL(url, { width: 520, margin: 1, color: { dark: '#111111', light: '#ffffff' } }) : null });
    }, askUser);
    return afterLogin();
  });
  handle('auth:signOut', async () => {
    await mount.unmount().catch(() => {});
    if (adapter) await adapter.logout().catch(() => {});
    adapter = null; store.data.account = null; saveSecrets({ session: '', userApiId: null, userApiHash: null });
    store.log('account', 'Signed out. Files stay on Telegram.'); store.save(); applyAutoStart();
  });

  gated('drive:refresh', () => drive.refresh());
  gated('drive:mount', async () => { await drive.refresh().catch(() => {}); const r = await mount.mount(); drive.mounted = true; return r; });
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
  gated('index:save', () => drive.saveIndex());
  gated('index:check', () => drive.checkForChanges());

  gated('sync:now', async () => { const r = await engine.syncAll('manual'); await drive.refresh().catch(() => {}); await drive.saveIndex().catch(() => {}); preparePreviews(); return r.map((x) => x.status); });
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

  handle('settings:update', (patch) => { store.updateSettings(patch); applyAutoStart(); startTimers(); });
  handle('settings:chooseCache', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'Choose the cache folder' });
    if (!canceled && filePaths[0]) store.updateSettings({ cachePath: filePaths[0] });
  });
  handle('cache:usage', async () => ({ ...(await dirUsage(cacheDir())), previews: (await dirUsage(path.join(cacheDir(), 'previews'))).files, path: cacheDir() }));
  handle('cache:clear', async () => { await fsp.rm(cacheDir(), { recursive: true, force: true }); await fsp.mkdir(cacheDir(), { recursive: true }); store.log('cache', 'Cleared the read cache'); });
  gated('cache:preload', () => preparePreviews());
  handle('encryption:set', async ({ enabled, password }) => {
    if (enabled) {
      if (!password || password.length < 6) throw new Error('Use at least 6 characters.');
      saveSecrets({ encryptionPassword: password });
    }
    store.updateSettings({ encryption: { enabled: !!enabled } });
    store.log('settings', enabled ? 'File encryption turned on for new uploads' : 'File encryption turned off (already-encrypted files still need the password)');
  });

  gated('updates:check', () => checkForUpdates(app.getVersion()));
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
  engine.on('transfers', () => emit('transfers', engine.transfers));
  engine.on('state', pushState);
  registerIpc(); createWindow(); createTray(); applyAutoStart();
  nativeTheme.on('updated', pushState);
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
  if (store.settings.checkUpdatesOnStart && access().canRunTasks) checkForUpdates(app.getVersion()).then((r) => { if (r.status === 'update-available') emit('updates', r); });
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
