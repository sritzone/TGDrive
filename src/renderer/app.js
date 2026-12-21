'use strict';
/* TGDrive renderer. Vanilla JS on purpose: no build step, and every
 * privileged action goes through the preload bridge. */
const api = window.tgdrive;
let S = null;                 // app state from the main process
let page = 'drive';
let loginTab = 'qr';          // 'qr' | 'phone', on the sign-in page only
let changeKey = false;        // true while page 1 is shown to replace a saved key
let qr = null, qrBusy = false, qrStarted = false, loginError = null, phoneBusy = false, keyBusy = false;
let keyDraft = { apiId: '', apiHash: '' }, keyErrors = {}, phoneDraft = '';
let machines = null, cacheInfo = null;
const busy = new Set();

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&#39;', '"': '&quot;' }[c]));
function fmtBytes(n) {
  n = Number(n) || 0; if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}
function ago(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now'; if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ts).toLocaleDateString();
}
const when = (ts) => ts ? new Date(ts).toLocaleString() : '—';
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 3400); }

async function act(key, fn, doneMsg) {
  if (busy.has(key)) return null;
  busy.add(key); render();
  try {
    const r = await fn();
    if (r && r.ok === false) { toast(r.error); return null; }
    if (doneMsg) toast(doneMsg);
    return r ? r.data : null;
  } catch (e) { toast(e.message); return null; }
  finally { busy.delete(key); render(); }
}
const spinning = (key, label) => busy.has(key) ? `<span class="spin"></span> ${label}` : label;
/* A sync only gets to sound finished when it was. Problems name the
 * first one and point at the Log, where every folder's plan and error
 * is written out. */
function syncToast(r) {
  if (!r) return;
  const errors = r.errors || [];
  if (errors.length) { toast(`Sync problem: ${errors[0]}${errors.length > 1 ? ` (+${errors.length - 1} more — see Log)` : ' — see Log'}`); return; }
  const moved = [];
  if (r.uploaded) moved.push(`${r.uploaded} uploaded`);
  if (r.downloaded) moved.push(`${r.downloaded} downloaded`);
  if (r.recycled) moved.push(`${r.recycled} to Recycle Bin`);
  toast(moved.length ? `Sync finished: ${moved.join(', ')}.` : 'Sync finished. Everything was already up to date.');
}

function applyTheme() {
  const a = S?.settings?.appearance || 'dark';
  document.documentElement.dataset.theme = a === 'system' ? (S?.systemDark ? 'dark' : 'light') : a;
}

function render() {
  if (!S) { $('#app').innerHTML = '<main><div class="empty"><span class="spin"></span> Starting TGDrive…</div></main>'; return; }
  applyTheme();
  $('#app').innerHTML = S.access.canRunTasks ? shell() : loginScreen();
  bind();
}

function shell() {
  const name = [S.account.firstName, S.account.lastName].filter(Boolean).join(' ') || S.account.username || 'Telegram';
  const pages = [['drive', 'Drive'], ['sync', 'Sync'], ['bin', 'Recycle Bin'], ['settings', 'Settings'], ['log', 'Log']];
  return `
  <header>
    <div class="brand"><img src="../../assets/logo.png" alt=""><div><b>TGDrive</b><span>Telegram as your drive</span></div></div>
    <nav>${pages.map(([id, label]) => `<button data-page="${id}" class="${page === id ? 'active' : ''}">${label}${id === 'bin' && S.bin.length ? ` (${S.bin.length})` : ''}</button>`).join('')}</nav>
    <div class="head-right">
      <div class="account"><span class="muted">Signed in as</span><b>${esc(name)}</b></div>
      <button class="icon-btn" id="themeBtn" title="Switch light / dark">${document.documentElement.dataset.theme === 'dark' ? '☀' : '☾'}</button>
    </div>
  </header>
  <main>${{ drive: drivePage, sync: syncPage, bin: binPage, settings: settingsPage, log: logPage }[page]()}</main>
  <footer>Your files live in your own Telegram account. TGDrive isn't affiliated with Telegram.</footer>`;
}

// ---------- Drive ----------
// One fixed card: the drive itself, Mount, and Sync. Refresh happens
// on its own (sync, timers, index checks) and updates live in
// Settings, so neither earns a button here.
function drivePage() {
  const st = S.stats, m = S.mount, d = m.detect || {};
  const letters = 'DEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((l) => `${l}:`);
  const busyMount = m.phase && m.phase !== 'idle';
  let status;
  if (m.phase === 'downloading') status = `<div class="mount-progress"><span class="spin"></span><span>Downloading rclone${m.progress != null ? ` · ${m.progress}%` : '…'}</span><div class="bar grow"><i style="width:${m.progress || 2}%"></i></div></div>`;
  else if (m.phase === 'mounting') status = '<span class="muted"><span class="spin"></span> Mounting…</span>';
  else if (m.error && !m.mounted) status = `<span class="status-err">${esc(m.error)}</span>`;
  else if (m.mounted) status = `<span class="muted">${esc(m.notice || 'Ready in Explorer. Deleted files go to the Recycle Bin.')}</span>`;
  else if (m.notice) status = `<span class="muted">${esc(m.notice)}</span>`;
  else if (!d.windows) status = `<span class="muted">${esc(d.reason || '')}</span>`;
  else if (!d.winfsp) status = '<span class="muted">One free driver first: install WinFsp, then press Mount.</span>';
  else if (!d.rclone) status = '<span class="muted">Mount downloads rclone once (about 32 MB). Folder sync already works.</span>';
  else status = '<span class="muted">Ready to mount. If the letter is busy, TGDrive picks the next free one.</span>';

  const mountBtn = m.mounted
    ? `<button class="btn primary" id="openExplorer">Open in Explorer</button><button class="btn" id="unmount">${spinning('mount', 'Unmount')}</button>`
    : `<button class="btn primary" id="mount" ${!d.windows || busyMount ? 'disabled' : ''}>${m.phase === 'downloading' ? '<span class="spin light"></span> Downloading rclone…' : m.phase === 'mounting' || busy.has('mount') ? '<span class="spin light"></span> Mounting…' : !d.rclone && d.winfsp ? 'Download rclone & mount' : 'Mount drive'}</button>`
      + (d.windows && !d.winfsp ? '<button class="btn blue" id="getWinFsp">Get WinFsp</button>' : '');

  return `${S.loadError ? `<section class="card" style="border-color:var(--danger)"><div class="row between wrap"><div class="grow"><b>Telegram didn't load properly</b><div class="small muted">${esc(S.loadError)} Your folders below are the last ones TGDrive knew about — nothing was deleted.</div></div><button class="btn primary" id="retryLoad">${spinning('refresh', 'Retry')}</button></div></section>` : ''}
  <section class="card drive-main"><div class="drive-card">
    <img src="../../assets/logo.png" alt="TGDrive">
    <div class="grow drive-body">
      <div class="row wrap"><h1>TGDrive (${esc(m.letter)})</h1>
        ${m.mounted ? `<span class="pill ok">● Mounted · ${esc(m.letter)}</span>` : '<span class="pill grey">Not mounted</span>'}
        ${S.loading ? `<span class="pill"><span class="spin"></span> ${S.loading.phase === 'connecting' ? 'Connecting to Telegram…' : `Loading folders${S.loading.total ? ` ${S.loading.done}/${S.loading.total}` : ''}…`}</span>` : ''}
        ${S.syncing.length ? '<span class="pill"><span class="spin"></span> Syncing</span>' : ''}
        ${S.connection && S.connection.state !== 'connected' ? `<span class="pill"><span class="spin"></span> ${S.connection.state === 'reconnecting' ? 'Reconnecting to Telegram…' : 'Connecting to Telegram…'}</span>` : ''}</div>
      <div class="drive-status">${status}</div>
      <div class="row drive-usage"><b>${fmtBytes(st.bytes)}</b><span class="muted">on Telegram</span><span class="grow"></span><span class="pill">Unlimited</span></div>
      <div class="bar"><i style="width:${Math.min(100, 4 + st.bytes / (50 * 1024 ** 3) * 96)}%"></i></div>
      <div class="row wrap drive-actions">
        <label class="letter-pick"><span>Letter</span>
          <select id="letter" ${m.mounted || busyMount ? 'disabled' : ''} title="If it's busy, TGDrive uses the next free letter">${letters.map((l) => `<option ${l === m.letter ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        ${mountBtn}
        <button class="btn" id="syncNow">${spinning('sync', 'Sync now')}</button>
      </div>
    </div>
  </div></section>

  <div class="grid stats">
    <div class="stat"><div class="n">${st.files}</div><div class="l">Files</div></div>
    <div class="stat"><div class="n">${st.folders}</div><div class="l">Folders</div></div>
    <div class="stat"><div class="n">${fmtBytes(st.bytes)}</div><div class="l">Size on Telegram</div></div>
    <div class="stat"><div class="n">Full</div><div class="l">Mode · index ${st.indexRevision}</div></div>
  </div>

  ${transfersCard()}

  ${foldersCard()}`;
}

/** The folder system lives on the Drive page, under Transfers.
 *  Sync keeps the schedule and the mechanics. */
function foldersCard() {
  return `<section class="card"><div class="row between"><div><h2>Folders</h2>
    <p class="muted small card-sub">Each folder is a private Telegram channel. Removing one keeps the channel and its files.</p></div></div>
    <div class="row wrap" style="margin:14px 0">
      <input type="text" id="newFolder" placeholder="New folder name" style="flex:1;min-width:200px">
      <button class="btn primary" id="createFolder">Create folder</button>
      <button class="btn" id="addLocal">Sync a folder from this PC…</button>
    </div>
    ${S.folders.length ? S.folders.map((f) => `
      <div class="list-row"><div class="folder-ic">📁</div>
        <div class="grow"><b>${esc(f.name)}</b> ${f.lastError ? '<span class="pill bad">Problem</span>' : f.paused ? '<span class="pill grey">Paused</span>' : '<span class="pill ok">Synced</span>'}
          <div class="small muted">${f.fileCount || 0} files · ${fmtBytes(f.totalBytes)}${f.localPath ? ' · ' + esc(f.localPath) : ' · drive folder'} · last sync ${ago(f.lastSyncAt)}</div>
          ${f.lastError ? `<div class="small" style="color:var(--danger)">${esc(f.lastError)}</div>` : ''}</div>
        ${f.localPath ? `<select data-dir="${f.id}" title="Direction">
          ${[['two-way', 'Two-way'], ['upload', 'Upload only'], ['download', 'Download only']].map(([v, l]) => `<option value="${v}" ${f.direction === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
        <button class="btn" data-pause="${f.id}">${f.paused ? 'Resume' : 'Pause'}</button>` : ''}
        <button class="btn" data-syncfolder="${f.id}">Sync</button>
        <button class="btn" data-rename="${f.id}">Rename</button>
        <button class="btn danger" data-remove="${f.id}">Remove</button>
      </div>`).join('') : '<div class="empty">No folders yet. Create one above.</div>'}
    ${S.removedFolders.length ? `<h3 style="margin-top:20px">Removed from this drive</h3>
      <p class="muted small card-sub">Still on Telegram, files and all.</p>
      ${S.removedFolders.map((r) => `<div class="list-row"><div class="folder-ic">🗂</div><div class="grow"><b>${esc(r.name)}</b><div class="small muted">Removed ${ago(r.removedAt)}</div></div>
        <button class="btn" data-restore-folder="${esc(r.channelId)}">Put it back</button>
        <button class="btn danger" data-remove-forever="${esc(r.channelId)}">Remove forever</button></div>`).join('')}` : ''}
  </section>`;
}

function transfersCard() {
  const st = S.stats;
  // Nothing moving deserves one quiet line, not a tall empty card.
  if (!S.transfers.length) {
    return `<section class="card transfers-empty"><h2>Transfers</h2>
      <span class="muted small">Nothing moving right now · Last sync ${ago(st.lastSyncAt)}</span></section>`;
  }
  return `<section class="card"><div class="card-head"><h2>Transfers</h2><span class="muted small">Last sync ${ago(st.lastSyncAt)}</span></div>
    ${S.transfers.slice(0, 12).map((t) => `
      <div class="list-row"><div class="folder-ic">${t.kind === 'upload' ? '↑' : '↓'}</div>
        <div class="grow"><b>${esc(t.relPath)}</b>
          <div class="small muted">${esc(t.folderName)} · ${fmtBytes(t.size)}${t.attempts > 1 ? ` · attempt ${t.attempts}` : ''} · ${t.status === 'error' || t.status === 'interrupted' ? esc(t.error || t.status) : t.status === 'active' && t.phase ? esc(t.phase) : t.status}</div>
          ${t.status === 'active' ? `<div class="bar" style="margin-top:6px"><i style="width:${Math.round((t.progress || 0) * 100)}%"></i></div>` : ''}
        </div><span class="pill ${t.status === 'done' ? 'ok' : t.status === 'error' ? 'bad' : t.status === 'interrupted' ? 'grey' : ''}">${t.status === 'active' ? Math.round((t.progress || 0) * 100) + '%' : t.status === 'error' ? 'failed' : t.status}</span></div>`).join('')}
  </section>`;
}

function syncDetailsCard() {
  const s = S.settings;
  return `<section class="card"><h2>Sync details</h2>
    <div class="setting"><div class="grow"><b>When both sides changed a file</b></div>
      <select id="conflictPolicy">${[['keep-both', 'Keep both copies'], ['newest', 'Newest wins'], ['local', 'This computer wins'], ['remote', 'Telegram wins']].map(([v, l]) => `<option value="${v}" ${s.conflictPolicy === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    ${sizeSlider({ id: 'chunkMB', title: 'Split files bigger than', sub: 'Big files upload in parts.', stops: TGChoices.CHUNK_STOPS_MB, value: Math.round(s.chunkBytes / 1048576), label: TGChoices.chunkLabel })}
    <div class="setting"><div class="grow"><b>Upload limit</b><div class="muted small">Mounted drive only. 0 = no limit.</div></div>
      <span class="row"><input type="number" id="uploadLimitKBps" value="${s.uploadLimitKBps}" min="0" style="width:110px"> <span class="muted small">KB/s</span></span></div>
  </section>`;
}

// ---------- Sync ----------
function syncPage() {
  const s = S.settings;
  return `
  <section class="card"><h2>Sync schedule</h2>
    <div class="setting"><div class="grow"><b>Sync automatically</b><div class="muted small">Other computers are checked every minute.</div></div>
      <label class="switch"><input type="checkbox" id="autoSync" ${s.autoSync ? 'checked' : ''}><i></i></label></div>
    <div class="setting"><div class="grow"><b>Every</b></div>
      <select id="autoSyncMinutes">${[5, 15, 30, 60, 180].map((n) => `<option value="${n}" ${s.autoSyncMinutes === n ? 'selected' : ''}>${n < 60 ? n + ' minutes' : (n / 60) + ' hour' + (n > 60 ? 's' : '')}</option>`).join('')}</select></div>
    <div class="row wrap" style="margin-top:14px">
      <button class="btn primary" id="syncNow">${spinning('sync', 'Sync now')}</button>
      <button class="btn" id="checkChanges">${spinning('changes', 'Check for changes now')}</button>
      <span class="muted small">Last sync ${ago(S.stats.lastSyncAt)}${S.syncing.length ? ' · syncing now…' : ''}</span>
    </div>
  </section>

  ${syncDetailsCard()}

  <section class="card"><div class="row between"><div><h2>Other computers</h2>
    <p class="muted small card-sub">Same account, same drive.</p></div>
    <button class="btn" id="loadMachines">${spinning('machines', 'Refresh list')}</button></div>
    ${machines ? (machines.length ? machines.map((m) => `<div class="list-row"><div class="folder-ic">💻</div>
        <div class="grow"><b>${esc(m.name)}</b> ${m.isThisComputer ? '<span class="pill">This computer</span>' : ''}
        <div class="small muted">${esc(m.os)} · ${(m.folders || []).length} folders · last seen ${ago(m.lastSeen)}</div></div></div>`).join('')
      : '<div class="empty">No computers have checked in yet.</div>')
    : '<div class="empty">Press “Refresh list” to see your machines.</div>'}
  </section>`;
}

// ---------- Recycle Bin ----------
function binPage() {
  const days = S.settings.binRetentionDays || 30;
  return `<section class="card"><div class="row between"><div><h2>Recycle Bin</h2>
    <p class="muted small card-sub">Deleted files wait here, then leave Telegram for good.</p></div>
    <div class="row wrap">
      <label class="letter-pick"><span>Keep for</span>
        <select id="binRetentionDays">${[7, 30, 90, 365].map((n) => `<option value="${n}" ${days === n ? 'selected' : ''}>${n} days</option>`).join('')}</select></label>
      ${S.bin.length ? '<button class="btn danger" id="emptyBin">Empty Recycle Bin</button>' : ''}
    </div></div>
    ${S.bin.length ? S.bin.map((e) => {
      const left = Math.max(0, Math.ceil((e.deletedAt + days * 86400000 - Date.now()) / 86400000));
      return `<div class="list-row"><div class="folder-ic">🗑</div>
        <div class="grow"><b>${esc(e.relPath)}</b>
          <div class="small muted">${esc(e.folderName)} · ${fmtBytes(e.size)} · deleted ${ago(e.deletedAt)}${e.from ? ' on ' + esc(e.from) : ''} · ${left} day${left === 1 ? '' : 's'} left</div></div>
        <button class="btn primary" data-bin-restore="${e.id}">Restore</button>
        <button class="btn danger" data-bin-delete="${e.id}">Delete forever</button></div>`;
    }).join('') : '<div class="empty">The bin is empty.</div>'}
  </section>`;
}

// ---------- Settings ----------
function toggle(id, title, desc, on) {
  return `<div class="setting"><div class="grow"><b>${title}</b>${desc ? `<div class="muted small">${desc}</div>` : ''}</div>
    <label class="switch"><input type="checkbox" id="${id}" ${on ? 'checked' : ''}><i></i></label></div>`;
}

/** A size bar you drag, instead of a dropdown. Stops are evenly
 *  spaced even though the sizes aren't, and usage shows as a filled
 *  bar under it when TGDrive has measured the cache. */
function sizeSlider({ id, title, sub, stops, value, label, usage }) {
  const idx = TGChoices.stopIndex(stops, value);
  const pct = stops.length > 1 ? idx / (stops.length - 1) * 100 : 0;
  const limitBytes = id === 'readCacheGB' ? stops[idx] * 1024 ** 3 : null;
  return `<div class="setting slider-setting">
    <div class="row between"><div><b>${title}</b>${sub ? `<div class="muted small">${sub}</div>` : ''}</div>
      <span class="slider-value" id="${id}Value">${label(stops[idx])}</span></div>
    <input type="range" class="size-slider" id="${id}" min="0" max="${stops.length - 1}" step="1" value="${idx}"
      style="--fill:${pct}%" aria-label="${title}">
    <div class="slider-ticks">${stops.map((v, i) => `<span class="${i === idx ? 'on' : ''}">${label(v)}</span>`).join('')}</div>
    ${usage ? `<div class="usage"><div class="bar grow"><i style="width:${Math.min(100, limitBytes ? usage.bytes / limitBytes * 100 : 0)}%"></i></div><span class="small muted">${usage.text}</span></div>` : ''}
  </div>`;
}
function bindSlider(id, stops, label, save) {
  const el = document.getElementById(id); if (!el) return;
  const show = () => {
    const i = Number(el.value);
    el.style.setProperty('--fill', `${stops.length > 1 ? i / (stops.length - 1) * 100 : 0}%`);
    const out = document.getElementById(`${id}Value`); if (out) out.textContent = label(stops[i]);
    el.closest('.slider-setting')?.querySelectorAll('.slider-ticks span').forEach((t, j) => t.classList.toggle('on', j === i));
  };
  el.addEventListener('input', show);
  el.addEventListener('change', () => save(stops[Number(el.value)]));
}

/** Theme as three little windows you can actually picture, instead
 *  of a dropdown that says nothing. "Same as Windows" is split down
 *  the middle because that's literally what it does. */
function appearanceCard() {
  const current = S.settings.appearance || 'dark';
  const option = (value, label, icon) => `
    <button type="button" class="theme-card ${current === value ? 'on' : ''}" data-appearance="${value}"
      aria-pressed="${current === value}" title="${label}">
      <span class="theme-preview ${value}" aria-hidden="true">
        <span class="tp-bar"><i></i><i></i><i></i></span>
        <span class="tp-body"><span class="tp-side"></span>
          <span class="tp-main"><i class="tp-title"></i><i></i><i class="short"></i><em></em></span>
        </span>
      </span>
      <span class="theme-label"><span class="theme-icon">${icon}</span><b>${label}</b>${current === value ? '<span class="theme-check">✓</span>' : ''}</span>
    </button>`;
  return `<section class="card"><h2>Appearance</h2>
    <div class="theme-grid">
      ${option('system', 'Same as Windows', '🖥')}
      ${option('light', 'Light', '☀')}
      ${option('dark', 'Dark', '☾')}
    </div>
  </section>`;
}

/** One short warning, loud only when it should be: the default cache
 *  sits in AppData on C:, and a big cache can fill Windows' own drive.
 *  A cache already on another drive gets a quiet tick instead. */
function cacheWarning() {
  const where = TGChoices.cacheLocation(S.cachePath);
  if (where.onSystemDrive) {
    return `<div class="cache-warn"><span class="cache-warn-ic">!</span>
      <span>This cache is on <b>C:</b>. A big cache can fill Windows' drive — if you have <b>D:</b> or another drive, use <b>Choose…</b> below to put it there.</span></div>`;
  }
  if (where.known) return `<p class="small muted cache-safe">✓ Cache is on ${esc(where.letter)}, away from Windows.</p>`;
  return '';
}

/** Right under Appearance on purpose: a new user should find the
 *  walkthrough before they meet a single real setting. */
function howToUseCard() {
  return `<section class="card help-card">
    <span class="help-play" aria-hidden="true">▶</span>
    <b class="grow">How to use TGDrive</b>
    ${S.help?.howToUseVideoUrl
      ? '<button class="btn" id="howToUseVideo">Watch</button>'
      : '<button class="btn" disabled title="The how-to-use video isn\'t published yet">Watch · soon</button>'}
  </section>`;
}

/** The end of Settings: signing out, then who made this and which
 *  build it is. S.version comes from Electron's app.getVersion(),
 *  which reads package.json — `npm version` is the only place the
 *  number ever changes. */
function settingsFooter() {
  return `<div class="settings-footer">
    <button class="btn sign-out" id="signOut">Sign out</button>
    <div class="version-block">
      <img src="../../assets/logo.png" alt="">
      <div class="version-name"><b>TGDrive</b><span class="version-pill">Version ${esc(S.version)}</span></div>
      <span class="muted small">© 2026 SR IT Zone · Chats are never synced</span>
      <span class="muted small">Young software — keep a second copy of anything irreplaceable.</span>
    </div>
  </div>`;
}


/** Updates get their own quiet card: what you're running, what
 *  GitHub has, and the button that fixes any difference. */
function updatesCard() {
  const u = S.updates || {}, info = u.info, s = S.settings;
  const available = info?.status === 'update-available';
  const status = available
    ? `<b>Version ${esc(info.latest)} is available.</b> <span class="muted">Old versions can keep bugs and security issues that are already fixed.</span>`
    : info?.status === 'up-to-date' ? '<span class="pill ok">Up to date</span>'
    : info?.message ? `<span class="muted">${esc(info.message)}</span>`
    : '<span class="muted">Not checked yet this run.</span>';
  return `<section class="card"><h2>Updates</h2>
    <div class="setting"><div class="grow">
      <b>TGDrive ${esc(S.version)}</b>${u.kind === 'portable' ? ' <span class="pill grey">Portable</span>' : ''}
      <div class="small" style="margin-top:3px">${status}</div>
      ${u.lastCheckedAt ? `<div class="muted small">Last checked ${ago(u.lastCheckedAt)}.</div>` : ''}
    </div>
    ${available ? '<button class="btn primary" id="updateOpen">Update</button>' : ''}
    <button class="btn" id="checkUpdates">${spinning('updates', 'Check now')}</button></div>
    ${toggle('checkUpdatesOnStart', 'Check for updates automatically', 'On launch, then every six hours. A notification and a popup when one is out.', s.checkUpdatesOnStart)}
  </section>`;
}

function settingsPage() {
  const s = S.settings;
  return `
  ${appearanceCard()}

  ${howToUseCard()}

  <section class="card"><h2>Startup</h2>
    ${toggle('startWithWindows', 'Start with Windows', 'TGDrive waits quietly in the tray.', s.startWithWindows)}
    ${toggle('mountOnStartup', 'Mount the drive when TGDrive starts', 'Your letter is ready before you go looking for it.', s.mountOnStartup)}
  </section>

  <section class="card"><h2>How uploads work</h2>
    <label class="radio ${s.uploadMode === 'direct' ? 'on' : ''}"><input type="radio" name="uploadMode" value="direct" ${s.uploadMode === 'direct' ? 'checked' : ''}>
      <div><b>Direct upload</b> <span class="pill">Recommended</span>
      <div class="muted small">Straight to Telegram, no local copy. Editing Office files on the drive isn't reliable here.</div></div></label>
    <label class="radio ${s.uploadMode === 'cache' ? 'on' : ''}"><input type="radio" name="uploadMode" value="cache" ${s.uploadMode === 'cache' ? 'checked' : ''}>
      <div><b>With a disk cache</b>
      <div class="muted small">Fast copies, background uploads, Office files open normally.</div></div></label>
    <p class="small muted">Applies next time the drive mounts.</p>
  </section>

  <section class="card"><h2>Read cache</h2>
    ${sizeSlider({ id: 'readCacheGB', title: 'Cache size', stops: TGChoices.CACHE_STOPS_GB, value: s.readCacheGB, label: TGChoices.cacheLabel,
      usage: cacheInfo ? { bytes: cacheInfo.bytes, text: `Using ${fmtBytes(cacheInfo.bytes)} · ${cacheInfo.files} files · ${cacheInfo.previews} cached blocks` } : null,
      sub: cacheInfo ? '' : 'Press Refresh usage to measure it.' })}
    ${cacheWarning()}
    <div class="setting"><div class="grow"><b>Cache folder</b><div class="muted small" style="word-break:break-all">${esc(S.cachePath)}</div></div>
      <button class="btn" id="chooseCache">Choose…</button><button class="btn" id="defaultCache">Default</button></div>
    <div class="row wrap" style="margin-top:14px">
      <button class="btn" id="cacheUsage">Refresh usage</button>
      <button class="btn danger" id="clearCache">Clear read cache</button>
    </div>
  </section>

  <section class="card"><h2>File encryption</h2>
    <p class="muted small card-sub">AES-256 on this computer, random names on Telegram. New uploads only — forget the password and those files can't be recovered.</p>
    ${s.encryption.enabled
      ? `<p><span class="pill ok">On</span> <span class="muted small">New uploads are encrypted.</span></p>
         <button class="btn danger" id="encryptionOff">Turn encryption off</button>`
      : `<label class="field"><span>Password (at least 6 characters)</span><input type="password" id="encPw" autocomplete="new-password"></label>
         <label class="field"><span>Type it again</span><input type="password" id="encPw2" autocomplete="new-password"></label>
         <button class="btn primary" id="encryptionOn">Turn encryption on</button>`}
  </section>

  ${updatesCard()}

  <section class="card"><h2>Account and data</h2>
    <p class="muted small">Signed in as <b>${esc([S.account.firstName, S.account.lastName].filter(Boolean).join(' ') || S.account.username || '')}</b>${S.account.username ? ' (@' + esc(S.account.username) + ')' : ''}.
      Index ${S.stats.indexRevision}.</p>
    <div class="row wrap" style="margin-top:14px">
      <button class="btn" id="saveIndex">${spinning('index', 'Save index to Telegram now')}</button>
      <button class="btn" id="openData">Open data folder</button>
    </div>
  </section>

  ${settingsFooter()}`;
}

// ---------- Log ----------
function logPage() {
  return `<section class="card"><div class="row between"><div><h2>Activity log</h2>
    <p class="muted small card-sub">Newest first.</p></div>
    <div class="row"><button class="btn" id="exportLog">Export…</button><button class="btn danger" id="clearLog">Clear</button></div></div>
    <div class="log" style="margin-top:14px">${S.activity.length ? S.activity.slice(0, 200).map((a) =>
      `<span class="t">${new Date(a.at).toLocaleString()}</span> <span class="${a.type === 'error' ? 'err' : 'k'}">[${esc(a.type)}]</span> ${esc(a.message)}${a.detail ? '\n    <span class="t">' + esc(a.detail) + '</span>' : ''}`).join('\n')
      : 'Nothing logged yet.'}</div></section>`;
}

// ---------- Sign-in ----------
// Two pages, nothing else. Page 1 asks for the user's own
// api_id/api_hash, because Telegram won't even start a sign-in
// without a key and TGDrive doesn't ship one. Page 2 is QR or Phone.
// The main process enforces the same order, so these screens are the
// explanation, not the only lock. Both pages are one centered card
// that fits the minimum window height without scrolling.
function authShell(body) {
  return `<div class="auth"><section class="auth-card">
    <div class="auth-logo"><img src="../../assets/logo.png" alt=""></div>
    <div class="auth-name">TGDrive</div>
    ${body}
  </section></div>`;
}

function keyPage() {
  const saved = S.access.hasKey;
  if (!keyDraft.apiId && S.userApiId) keyDraft.apiId = String(S.userApiId);
  const waitingSession = S.access.hasSession && !saved;
  const field = (id, label, attrs, value, error, extra = '') => `
    <div class="auth-field${error ? ' bad' : ''}">
      <label for="${id}">${label}</label>
      <div class="auth-input"><input id="${id}" ${attrs} value="${esc(value)}">${extra}</div>
      ${error ? `<div class="auth-err">${esc(error)}</div>` : ''}
    </div>`;
  return authShell(`
    <div class="auth-tag">${saved ? 'Change your Telegram key' : 'Your Telegram, as a drive'}</div>
    ${waitingSession ? '<div class="auth-note">Your saved session is still here — it just needs your key again.</div>' : ''}
    <form id="keyForm" novalidate>
      ${field('apiId', 'api_id', 'type="password" inputmode="numeric" autocomplete="off" spellcheck="false" placeholder="Your api_id"', keyDraft.apiId, keyErrors.apiId)}
      ${field('apiHash', 'api_hash', `type="password" autocomplete="off" spellcheck="false" placeholder="${saved ? 'Re-enter your api_hash' : '32 letters and numbers'}"`, keyDraft.apiHash, keyErrors.apiHash)}
      ${keyErrors.form ? `<div class="auth-err center">${esc(keyErrors.form)}</div>` : ''}
      <button class="auth-primary" id="saveUserKey" type="submit" ${keyBusy || !keyDraft.apiId.trim() || !keyDraft.apiHash.trim() ? 'disabled' : ''}>${keyBusy ? '<span class="spin light"></span> Saving…' : 'Continue'}</button>
    </form>
    <div class="auth-links">
      <button class="auth-link blue" id="myTelegram">Get your key</button>
      ${S.help?.keyTutorialVideoUrl
        ? '<button class="auth-link" id="keyTutorialVideo">Tutorial</button>'
        : '<button class="auth-link" disabled title="The key tutorial video isn\'t published yet">Tutorial</button>'}
      ${S.help?.howToUseVideoUrl
        ? '<button class="auth-link" id="keyHowToUseVideo">How to use TGDrive</button>'
        : '<button class="auth-link" disabled title="The how-to-use video isn\'t published yet">How to use TGDrive</button>'}
    </div>
    ${saved ? `<div class="auth-footer between"><button class="btn" id="backToSignIn">← Back to sign in</button>
      <span class="grow"></span><button class="auth-quiet danger-q" id="clearUserKey">Remove key</button></div>` : ''}`);
}

function signInPage() {
  const sw = `<div class="auth-switch" role="tablist">
      <button data-tab="qr" class="${loginTab === 'qr' ? 'active' : ''}">QR code</button>
      <button data-tab="phone" class="${loginTab === 'phone' ? 'active' : ''}">Phone</button>
    </div>`;
  let body;
  if (loginTab === 'qr') {
    body = `<div class="auth-body qr" id="qrArea">
      ${qr?.dataUrl ? `<img src="${qr.dataUrl}" alt="Telegram sign-in QR code">`
        : qr ? `<div class="qr-fallback"><div class="muted small">Open this link where Telegram is signed in:</div><div class="small qr-url">${esc(qr.url)}</div></div>`
        : loginError ? `<div class="qr-empty"><div class="auth-err center">${esc(loginError)}</div>
            <button class="btn primary" id="startQr">Try again</button></div>`
        : '<div class="qr-empty"><span class="spin big"></span></div>'}
      <div class="auth-hint">Telegram → Settings → Devices → Link Desktop Device</div>
      <div class="auth-status">${qrBusy && qr ? '<span class="spin"></span> Waiting for your phone…' : qrBusy ? 'Getting your code…' : '&nbsp;'}</div>
    </div>`;
  } else {
    body = `<div class="auth-body">
      <form id="phoneForm" novalidate>
        <div class="auth-field${loginError ? ' bad' : ''}">
          <label for="phone">Phone number</label>
          <div class="auth-input"><input type="tel" id="phone" placeholder="+880 1XXX-XXXXXX" autocomplete="tel" value="${esc(phoneDraft)}"></div>
          ${loginError ? `<div class="auth-err">${esc(loginError)}</div>` : '<div class="auth-sub">With country code. Telegram sends the code to your app.</div>'}
        </div>
        <button class="auth-primary" id="startPhone" type="submit" ${phoneBusy || !phoneDraft.trim() ? 'disabled' : ''}>${phoneBusy ? '<span class="spin light"></span> Sending…' : 'Send me a code'}</button>
      </form>
    </div>`;
  }
  return authShell(`
    <div class="auth-tag">Sign in to Telegram</div>
    ${sw}
    ${body}
    <div class="auth-footer"><button class="btn auth-change-key" id="changeKeyBtn"><span class="key-ic">🔑</span> Change API key</button></div>`);
}

function loginScreen() {
  return (!S.access.hasKey || changeKey) ? keyPage() : signInPage();
}

function promptModal({ id, kind, hint }) {
  const isPw = kind === 'password';
  $('#modal').innerHTML = `<div class="overlay"><div class="modal auth-modal">
    <h2>${isPw ? 'Login password' : 'Enter the code'}</h2>
    ${isPw && hint ? `<div class="hint-chip"><span>Hint</span><b>${esc(hint)}</b></div>`
      : `<div class="auth-sub" style="margin:-2px 0 14px">${isPw ? 'Your Telegram two-step verification password.' : 'Telegram sent it to your app.'}</div>`}
    <form id="promptForm">
      <div class="auth-field"><div class="auth-input">
        <input type="${isPw ? 'password' : 'text'}" id="promptValue" autocomplete="one-time-code"
          ${isPw ? '' : 'inputmode="numeric"'} placeholder="${isPw ? 'Password' : 'Code'}">
      </div></div>
      <button class="auth-primary" type="submit">${isPw ? 'Unlock' : 'Sign in'}</button>
    </form>
    <div class="auth-foot center"><button class="auth-quiet" id="promptCancel">Cancel</button></div>
  </div></div>`;
  const input = $('#promptValue'); input.focus();
  const done = (cancel) => { api.answerPrompt(id, input.value, cancel); $('#modal').innerHTML = ''; };
  $('#promptForm').onsubmit = (e) => { e.preventDefault(); if (input.value) done(false); };
  $('#promptCancel').onclick = () => done(true);
}

function confirmModal(title, body, actionLabel) {
  return new Promise((resolve) => {
    $('#modal').innerHTML = `<div class="overlay"><div class="modal auth-modal confirm-modal" role="alertdialog" aria-modal="true">
      <div class="confirm-ic">!</div>
      <h2>${esc(title)}</h2><p class="muted confirm-body">${esc(body)}</p>
      <div class="confirm-actions"><button class="btn" id="cNo">Cancel</button>
      <button class="btn danger-solid" id="cYes">${esc(actionLabel)}</button></div></div></div>`;
    const no = $('#cNo'); no.focus();
    $('#cYes').onclick = () => { $('#modal').innerHTML = ''; resolve(true); };
    no.onclick = () => { $('#modal').innerHTML = ''; resolve(false); };
  });
}


// ---------- update popup ----------
// One popup, four moments: the offer, the download, a problem, and
// (portable only) the finished file. An installed copy goes straight
// from a verified download to installing, because "Update now"
// shouldn't need a second yes.

/** Release notes arrive from GitHub, so they're text first and
 *  formatting second. Everything is escaped before a single tag of
 *  ours goes in; headings, bullets, bold, and code are the whole
 *  vocabulary, and links keep their words but lose their targets. */
function notesHtml(text) {
  const inline = (t) => esc(t)
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
  const out = []; let list = null;
  const flush = () => { if (list) { out.push(`<ul>${list.join('')}</ul>`); list = null; } };
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line || /^```/.test(line) || /^-{3,}$/.test(line)) { flush(); continue; }
    const h = line.match(/^#{1,6}\s+(.*)/);
    const b = line.match(/^[-*•]\s+(.*)/);
    if (h) { flush(); out.push(`<h4>${inline(h[1])}</h4>`); }
    else if (b) { (list || (list = [])).push(`<li>${inline(b[1])}</li>`); }
    else { flush(); out.push(`<p>${inline(line)}</p>`); }
  }
  flush();
  return out.join('') || '<p class="muted">No release notes this time.</p>';
}

let updateStage = null; // { phase, error, progress } while the popup is up

function showUpdatePopup() {
  const info = S?.updates?.info;
  if (!info || info.status !== 'update-available') return;
  if ($('#modal').innerHTML) {
    // A login code or a confirm is mid-sentence. Wait for it rather
    // than replacing it — the update will still be there.
    clearInterval(showUpdatePopup._wait);
    showUpdatePopup._wait = setInterval(() => { if (!$('#modal').innerHTML) { clearInterval(showUpdatePopup._wait); showUpdatePopup(); } }, 800);
    return;
  }
  updateStage = S.updates.downloaded?.version === info.latest && S.updates.kind === 'portable'
    ? { phase: 'ready' } : { phase: 'offer' };
  renderUpdatePopup();
}

function renderUpdatePopup() {
  const info = S.updates.info, kind = S.updates.kind;
  const asset = kind === 'portable' ? info.assets?.portable : info.assets?.setup;
  const canSelfUpdate = kind !== 'dev' && !!asset;
  const date = info.publishedAt ? new Date(info.publishedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' }) : '';
  const st = updateStage || { phase: 'offer' };
  let body = '', actions = '';

  if (st.phase === 'downloading' || st.phase === 'installing') {
    const p = st.progress || { received: 0, total: asset?.size || 0, percent: 0 };
    body = st.phase === 'installing'
      ? `<div class="update-progress"><div class="bar"><i style="width:100%"></i></div>
         <p class="muted small"><span class="spin"></span> Installing. TGDrive closes now and comes back on ${esc(info.latest)} — the drive remounts itself.</p></div>`
      : `<div class="update-progress"><div class="bar"><i id="updBar" style="width:${p.percent}%"></i></div>
         <p class="muted small" id="updText">${p.percent}% · ${fmtBytes(p.received)} of ${fmtBytes(p.total)}</p></div>`;
    actions = st.phase === 'downloading' ? '<button class="btn" id="updCancel">Cancel download</button>' : '';
  } else if (st.phase === 'ready') {
    body = `<p class="muted">TGDrive ${esc(info.latest)} is downloaded and checked, next to this copy. A portable copy can't replace itself, so the new one opens and this one closes — delete the old exe whenever you like.</p>`;
    actions = `<button class="btn" id="updFolder">Open folder</button>
      <button class="btn" id="updLater">Later</button>
      <button class="btn primary" id="updInstall">Open the new version</button>`;
  } else {
    body = `${st.error ? `<p class="update-err">${esc(st.error)}</p>` : ''}
      <p class="update-why">Please update. Staying on an old version can leave bugs and security issues on your PC that the new one already fixes.</p>
      <div class="update-notes">${notesHtml(info.notes)}</div>
      ${kind === 'dev' ? '<p class="muted small">This is a development copy, so TGDrive won\'t install over it.</p>'
        : !asset ? '<p class="muted small">That release doesn\'t carry the file this copy needs, so the download has to happen on GitHub.</p>'
        : kind === 'portable' ? `<p class="muted small">${esc(asset.name)} · ${fmtBytes(asset.size)}, saved beside this copy.</p>`
        : `<p class="muted small">${esc(asset.name)} · ${fmtBytes(asset.size)}. TGDrive downloads it, checks it, closes for a moment, and comes back updated.</p>`}`;
    actions = `<button class="auth-quiet grow-left" id="updGithub">What's new on GitHub</button>
      <button class="btn" id="updLater">Later</button>
      ${canSelfUpdate ? `<button class="btn primary" id="updNow">${st.error ? 'Try again' : 'Update now'}</button>`
                      : '<button class="btn primary" id="updGithub2">Open release page</button>'}`;
  }

  $('#modal').innerHTML = `<div class="overlay"><div class="modal update-modal" role="dialog" aria-modal="true" aria-label="Update available">
    <div class="update-head">
      <img src="../../assets/logo.png" alt="">
      <div><h2>Update available</h2>
      <div class="update-versions"><span>${esc(S.version)}</span><span class="update-arrow">→</span><b>${esc(info.latest)}</b>
      ${date ? `<span class="muted small">· ${esc(date)}</span>` : ''}</div></div>
    </div>
    ${body}
    ${actions ? `<div class="update-actions">${actions}</div>` : ''}
  </div></div>`;

  const close = () => { $('#modal').innerHTML = ''; updateStage = null; render(); };
  const later = $('#updLater');
  if (later) later.onclick = async () => { await api.dismissUpdate(info.latest); close(); };
  for (const id of ['updGithub', 'updGithub2']) { const b = $('#' + id); if (b) b.onclick = () => api.openExternal(info.releaseUrl); }
  const cancel = $('#updCancel');
  if (cancel) cancel.onclick = () => { cancel.disabled = true; api.cancelUpdateDownload(); };
  const folder = $('#updFolder');
  if (folder) folder.onclick = () => api.openUpdateFolder();
  const install = $('#updInstall');
  if (install) install.onclick = () => runUpdateInstall();
  const now = $('#updNow');
  if (now) { now.focus(); now.onclick = () => runUpdateDownload(kind); }
}

async function runUpdateDownload(kind) {
  updateStage = { phase: 'downloading', progress: { received: 0, total: 0, percent: 0 } };
  renderUpdatePopup();
  const r = await api.downloadUpdate();
  if (!r.ok) {
    // A cancel the user asked for isn't an error worth dressing up.
    updateStage = /cancelled/i.test(r.error) ? { phase: 'offer' } : { phase: 'offer', error: r.error };
    renderUpdatePopup();
    return;
  }
  if (kind === 'portable') { updateStage = { phase: 'ready' }; renderUpdatePopup(); return; }
  runUpdateInstall();
}

async function runUpdateInstall() {
  updateStage = { phase: 'installing' };
  renderUpdatePopup();
  const r = await api.installUpdate();
  if (r && !r.ok) { updateStage = { phase: 'offer', error: r.error }; renderUpdatePopup(); }
  // Success needs no handling: the app is already on its way out.
}

function on(id, event, fn) { const el = document.getElementById(id); if (el) el.addEventListener(event, fn); }
const click = (id, fn) => on(id, 'click', fn);

function bind() {
  document.querySelectorAll('[data-page]').forEach((b) => b.onclick = () => { page = b.dataset.page; render(); if (page === 'settings' && !cacheInfo) api.cacheUsage().then((r) => { if (r.ok) { cacheInfo = r.data; render(); } }); });
  document.querySelectorAll('[data-tab]').forEach((b) => b.onclick = () => { if (loginTab !== b.dataset.tab) { loginTab = b.dataset.tab; loginError = null; render(); } });
  click('themeBtn', async () => {
    const now = document.documentElement.dataset.theme;
    await api.updateSettings({ appearance: now === 'dark' ? 'light' : 'dark' });
  });

  // sign-in
  const startQr = async () => {
    qrStarted = true; qrBusy = true; loginError = null; render();
    const r = await api.loginQr();
    qrBusy = false; qr = null;
    if (!r.ok) loginError = r.error;
    render();
  };
  click('startQr', startQr);
  // The QR page fetches its own code, like Telegram Desktop does.
  // qrStarted stops an error from turning into a retry loop.
  if ($('#qrArea') && !qrStarted && !qrBusy) startQr();
  click('changeKeyBtn', () => {
    changeKey = true; loginError = null; keyErrors = {};
    keyDraft = { apiId: S.userApiId ? String(S.userApiId) : '', apiHash: '' };
    render();
  });
  click('backToSignIn', () => { changeKey = false; keyErrors = {}; keyDraft.apiHash = ''; render(); });

  const keyForm = $('#keyForm');
  if (keyForm) {
    const idEl = $('#apiId'), hashEl = $('#apiHash'), btn = $('#saveUserKey');
    (idEl.value ? hashEl : idEl).focus();
    const sync = () => {
      keyDraft = { apiId: idEl.value, apiHash: hashEl.value };
      btn.disabled = keyBusy || !idEl.value.trim() || !hashEl.value.trim();
    };
    idEl.addEventListener('input', sync); hashEl.addEventListener('input', sync);
    keyForm.onsubmit = async (e) => {
      e.preventDefault();
      const apiId = idEl.value.trim(), apiHash = hashEl.value.trim();
      keyDraft = { apiId, apiHash }; keyErrors = {};
      // Catch a bad paste here, under the field it belongs to. The
      // main process checks the same shapes again before saving.
      if (!/^\d+$/.test(apiId) || Number(apiId) <= 0) keyErrors.apiId = 'Numbers only — copy it again from my.telegram.org.';
      if (!/^[a-fA-F0-9]{32}$/.test(apiHash)) keyErrors.apiHash = 'That should be 32 letters and numbers.';
      if (keyErrors.apiId || keyErrors.apiHash) { render(); return; }
      keyBusy = true; render();
      const r = await api.saveUserKey({ apiId, apiHash });
      keyBusy = false;
      if (!r.ok) { keyErrors = { form: r.error }; render(); return; }
      if (r.data) S = r.data;
      changeKey = false; keyDraft = { apiId, apiHash: '' }; keyErrors = {};
      loginError = null; loginTab = 'qr'; qr = null; qrStarted = false;
      render();
    };
  }
  const phoneForm = $('#phoneForm');
  if (phoneForm) {
    const el = $('#phone'), btn = $('#startPhone');
    el.focus();
    el.addEventListener('input', () => { phoneDraft = el.value; btn.disabled = phoneBusy || !el.value.trim(); });
    phoneForm.onsubmit = async (e) => {
      e.preventDefault();
      const phone = el.value.trim(); phoneDraft = phone;
      if (!phone) return;
      phoneBusy = true; loginError = null; render();
      const r = await api.loginPhone(phone);
      phoneBusy = false;
      if (!r.ok) loginError = r.error;
      render();
    };
  }
  click('clearUserKey', async () => {
    changeKey = false; keyDraft = { apiId: '', apiHash: '' }; keyErrors = {}; qr = null; qrStarted = false;
    await act('key', () => api.clearUserKey());
  });
  click('myTelegram', () => api.openExternal(S.help.myTelegramUrl));
  click('keyTutorialVideo', () => { if (S.help?.keyTutorialVideoUrl) api.openExternal(S.help.keyTutorialVideoUrl); });
  click('keyHowToUseVideo', () => { if (S.help?.howToUseVideoUrl) api.openExternal(S.help.howToUseVideoUrl); });

  // drive
  click('mount', async () => { const r = await act('mount', () => api.mount()); if (r) toast(r.notice || `Drive mounted on ${r.letter}.`); });
  click('getWinFsp', () => api.openExternal(S.mount.detect.winfspUrl || 'https://winfsp.dev/rel/'));
  click('unmount', () => act('mount', () => api.unmount(), 'Drive unmounted.'));
  click('openExplorer', () => act('explorer', () => api.openExplorer()));
  on('letter', 'change', (e) => act('mount', () => api.setLetter(e.target.value)));
  click('syncNow', async () => syncToast(await act('sync', () => api.syncNow())));
  click('retryLoad', () => act('refresh', () => api.refresh(), 'Folders loaded.'));
  click('checkChanges', async () => {
    const r = await act('changes', () => api.checkChanges());
    if (r) toast(r.changed ? `Another computer made changes (index ${r.revision}). You're up to date now.` : 'Nothing new from your other computers.');
  });
  click('checkUpdates', async () => {
    const r = await act('updates', () => api.checkUpdates());
    if (!r) return;
    // An available update already opened its popup from the main
    // process; the quiet answers just need saying out loud once.
    if (r.status === 'up-to-date') toast(`TGDrive ${S.version} is up to date.`);
    else if (r.status !== 'update-available') toast(r.message || 'Could not check for updates.');
    render();
  });
  click('updateOpen', () => showUpdatePopup());

  // folders (Drive page) and sync page
  on('autoSync', 'change', (e) => api.updateSettings({ autoSync: e.target.checked }));
  on('autoSyncMinutes', 'change', (e) => api.updateSettings({ autoSyncMinutes: Number(e.target.value) }));
  click('createFolder', async () => {
    const name = $('#newFolder').value.trim(); if (!name) return toast('Give the folder a name first.');
    await act('folder', () => api.createFolder(name), `Folder "${name}" is on the drive.`);
  });
  click('addLocal', () => act('folder', () => api.addLocalFolder()));
  click('loadMachines', async () => { machines = await act('machines', () => api.machines()); render(); });
  document.querySelectorAll('[data-syncfolder]').forEach((b) => b.onclick = async () => syncToast(await act('sync', () => api.syncFolder(b.dataset.syncfolder))));
  document.querySelectorAll('[data-pause]').forEach((b) => b.onclick = () => {
    const f = S.folders.find((x) => x.id === b.dataset.pause);
    api.pauseFolder({ id: f.id, paused: !f.paused });
  });
  document.querySelectorAll('[data-dir]').forEach((s) => s.onchange = () => api.setDirection({ id: s.dataset.dir, direction: s.value }));
  document.querySelectorAll('[data-rename]').forEach((b) => b.onclick = async () => {
    const f = S.folders.find((x) => x.id === b.dataset.rename);
    $('#modal').innerHTML = `<div class="overlay"><div class="modal"><h2>Rename folder</h2>
      <p class="muted small">The Telegram channel gets the new name too.</p>
      <label class="field"><span>Name</span><input type="text" id="renameValue" value="${esc(f.name)}"></label>
      <div class="row"><button class="btn primary" id="renameOk">Rename</button><button class="btn ghost" id="renameNo">Cancel</button></div></div></div>`;
    $('#renameNo').onclick = () => { $('#modal').innerHTML = ''; };
    $('#renameOk').onclick = async () => { const v = $('#renameValue').value; $('#modal').innerHTML = ''; await act('folder', () => api.renameFolder({ id: f.id, name: v }), 'Renamed.'); };
  });
  document.querySelectorAll('[data-remove]').forEach((b) => b.onclick = async () => {
    const f = S.folders.find((x) => x.id === b.dataset.remove);
    if (await confirmModal(`Remove "${f.name}" from the drive?`, 'Only the drive forgets it. The private channel and every file in it stay on Telegram, and you can put the folder back from this page whenever you like.', 'Remove from drive')) {
      await act('folder', () => api.removeFolder(f.id), 'Removed from the drive. Telegram still has it.');
    }
  });
  document.querySelectorAll('[data-restore-folder]').forEach((b) => b.onclick = () => act('folder', () => api.restoreFolder(b.dataset.restoreFolder), 'Folder is back on the drive.'));
  document.querySelectorAll('[data-remove-forever]').forEach((b) => b.onclick = async () => {
    const r = S.removedFolders.find((x) => String(x.channelId) === b.dataset.removeForever);
    if (!(await confirmModal(`Remove "${r.name}" forever?`, 'This deletes the Telegram channel and every file in it, for good. There is no undo and no Recycle Bin for this one.', 'Remove forever'))) return;
    const result = await act('folder', () => api.removeFolderForever(r.channelId));
    if (!result) return;
    if (result.deleted) { toast(result.alreadyGone ? 'It was already gone from Telegram. Removed from the list too.' : 'Removed forever. The Telegram channel is deleted.'); return; }
    if (result.refused && await confirmModal('Telegram will not delete this channel',
      `${result.error} TGDrive can still forget "${r.name}" for good, so it never appears here or on your other computers again. The channel itself stays in Telegram until you delete it there.`,
      'Forget it for good')) {
      await act('folder', () => api.forgetFolderForever(r.channelId), 'Forgotten. TGDrive will not show it again.');
    }
  });

  // recycle bin
  document.querySelectorAll('[data-bin-restore]').forEach((b) => b.onclick = () => act('bin', () => api.restoreBin(b.dataset.binRestore), 'File restored.'));
  document.querySelectorAll('[data-bin-delete]').forEach((b) => b.onclick = async () => {
    if (await confirmModal('Delete this file forever?', 'TGDrive will delete it from Telegram too. There is no undo after this.', 'Delete forever')) await act('bin', () => api.deleteBinForever(b.dataset.binDelete), 'Deleted forever.');
  });
  click('emptyBin', async () => {
    if (await confirmModal('Empty the Recycle Bin?', `All ${S.bin.length} items will be deleted from Telegram for good.`, 'Empty it')) await act('bin', () => api.emptyBin(), 'Recycle Bin emptied.');
  });

  // settings
  const setting = (id, cast = (v) => v) => on(id, 'change', (e) => api.updateSettings({ [id]: cast(e.target.type === 'checkbox' ? e.target.checked : e.target.value) }));
  ['mountOnStartup', 'startWithWindows', 'conflictPolicy', 'checkUpdatesOnStart'].forEach((id) => setting(id));
  document.querySelectorAll('[data-appearance]').forEach((b) => b.onclick = () => api.updateSettings({ appearance: b.dataset.appearance }));
  ['uploadLimitKBps', 'binRetentionDays'].forEach((id) => setting(id, Number));
  bindSlider('readCacheGB', TGChoices.CACHE_STOPS_GB, TGChoices.cacheLabel, (gb) => api.updateSettings({ readCacheGB: gb }));
  bindSlider('chunkMB', TGChoices.CHUNK_STOPS_MB, TGChoices.chunkLabel, (mb) => api.updateSettings({ chunkBytes: mb * 1024 * 1024 }));
  document.querySelectorAll('input[name=uploadMode]').forEach((r) => r.onchange = () => api.updateSettings({ uploadMode: r.value }));
  click('chooseCache', () => act('cache', () => api.chooseCache()));
  click('defaultCache', () => api.updateSettings({ cachePath: null }));
  click('cacheUsage', async () => { cacheInfo = await act('cache', () => api.cacheUsage()); render(); });
  click('clearCache', async () => { await act('cache', () => api.clearCache(), 'Read cache cleared.'); cacheInfo = null; render(); });
  click('encryptionOn', async () => {
    const a = $('#encPw').value, b = $('#encPw2').value;
    if (a !== b) return toast('Those passwords do not match.');
    await act('enc', () => api.setEncryption({ enabled: true, password: a }), 'Encryption is on for new uploads. Keep that password somewhere safe.');
  });
  click('encryptionOff', async () => {
    if (await confirmModal('Turn encryption off?', 'New uploads will be ordinary files again. Anything already encrypted stays encrypted and still needs your password.', 'Turn it off')) await act('enc', () => api.setEncryption({ enabled: false }));
  });
  click('saveIndex', async () => {
    const r = await act('index', () => api.saveIndex());
    if (!r) return;
    if (r.pinned) toast(`Index revision ${r.revision} saved to Telegram and pinned.`);
    else if (r.pinWaitSeconds) toast(`Index revision ${r.revision} saved. Telegram asked us to wait ${r.pinWaitSeconds}s before pinning — TGDrive will pin it then.`);
    else toast(`Index revision ${r.revision} saved, but pinning failed${r.pinError ? `: ${r.pinError}` : ''}. TGDrive will retry.`);
  });
  click('openData', () => api.openDataFolder());
  click('howToUseVideo', () => { if (S.help?.howToUseVideoUrl) api.openExternal(S.help.howToUseVideoUrl); });
  click('signOut', async () => {
    if (await confirmModal('Sign out of TGDrive?', 'This computer forgets the session and API key. Your files stay on Telegram.', 'Sign out')) {
      machines = null; page = 'drive'; changeKey = false; loginTab = 'qr'; qr = null; qrStarted = false; keyDraft = { apiId: '', apiHash: '' }; keyErrors = {}; phoneDraft = ''; loginError = null;
      await act('auth', () => api.signOut());
    }
  });

  // log
  click('clearLog', () => api.clearLog());
  click('exportLog', () => act('log', () => api.exportLog()));
}

api.on('state', (s) => {
  S = s;
  // Don't yank the rug out from under someone mid-typing.
  const a = document.activeElement;
  if (a && a.tagName === 'INPUT' && ['text','password','tel','number'].includes(a.type) && a.value) { applyTheme(); return; }
  if ($('#modal').innerHTML) return;
  render();
});
api.on('transfers', (t) => { if (S) { S.transfers = t; if ((page === 'sync' || page === 'drive') && S.access.canRunTasks && !$('#modal').innerHTML) render(); } });
api.on('auth:prompt', promptModal);
api.on('auth:qr', (q) => { qr = q; if (loginTab === 'qr' && !changeKey && !$('#modal').innerHTML) render(); });
api.on('updates', (u) => {
  if (!S) return;
  S.updates = { info: u.info, lastCheckedAt: u.lastCheckedAt, kind: u.kind, downloaded: u.downloaded };
  if (u.showPopup) showUpdatePopup(); else if (!$('#modal').innerHTML) render();
});
api.on('updates:progress', (p) => {
  if (!updateStage || updateStage.phase !== 'downloading' || p.phase !== 'downloading') return;
  updateStage.progress = p;
  const bar = $('#updBar'), text = $('#updText');
  if (bar) bar.style.width = `${p.percent}%`;
  if (text) text.textContent = `${p.percent}% · ${fmtBytes(p.received)} of ${fmtBytes(p.total)}`;
});

api.getState().then((r) => { S = r.data; render(); });
