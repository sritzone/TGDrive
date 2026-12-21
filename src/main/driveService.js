'use strict';
/** The virtual drive itself: top-level folders are private Telegram
 *  channels, files are messages in those channels, and a pinned index
 *  file in the private "TGDrive" channel lets every computer on the
 *  account agree on names, empty folders, and revisions.
 *
 *  Scope note, stated plainly: channels stay the source of truth for
 *  file contents, so a stale index can never lose a file. The index
 *  carries what channels can't (empty directories, removed folders,
 *  revision numbers, machine list cache). */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { mergeChannel, applyListing } = require('../core/listing');
const { belongsInBin, safeRelPath, isDisposableName } = require('../core/rules');
const { planChunks, validateParts } = require('../core/chunking');
const { encryptBuffer, decryptBuffer, isEncrypted, randomRemoteName } = require('../core/cryptoBox');
const { hashFile, extractPart } = require('./scanner');
const { ReadCache, Limiter, cacheKey } = require('./readCache');
const { clampCacheGB } = require('../core/choices');

const INDEX_MARKER = 'TGDRIVE-INDEX1 ';
const ROOT_ID = 'root';

class DriveService {
  constructor({ store, engine, getAdapter, getEncryptionPassword, cacheDir, readCache = {} }) {
    this.store = store; this.engine = engine; this.getAdapter = getAdapter;
    this.getEncryptionPassword = getEncryptionPassword || (() => null);
    this.cacheDir = cacheDir;
    this.listings = new Map();   // folderId -> {active, binned, loadedAt}
    this.mounted = false;
    this.loading = null;         // {phase, done, total} for the UI, or null
    this.loadError = null;       // why the last refresh failed, shown with a Retry — never a silently empty page
    this.onLoading = null;       // main.js pushes state when this changes
    // Sync hands its listings here instead of counting on its own, so
    // the drive, the counts, and the cache always move together.
    // Reads go through blocks, a disk cache, and a concurrency cap.
    // The cache follows Settings live: moving the cache folder to D:
    // or changing its size takes effect on the next block, not the
    // next restart.
    this.readCache = new ReadCache({
      getDir: () => (this.store.settings && this.store.settings.cachePath) || this.cacheDir,
      getLimitBytes: () => readCache.limitBytes || Math.floor(clampCacheGB(this.store.settings && this.store.settings.readCacheGB) * 1024 ** 3),
      blockSize: readCache.blockSize,
    });
    this._downloadLimiter = new Limiter(readCache.concurrency || 4);
    this._blocksInFlight = new Map(); // key:block -> promise, so sixty-nine thumbnails can't fetch one block twice
    this._decrypted = new Map();      // encrypted files: memory only, never the disk cache
    this._channelStates = new Map(); // folderId -> {channelId, messages, newestId, fullAt}
    this._changedTimers = new Map();
    if (engine) { engine.onListing = (folder, listing) => this.adoptListing(folder, listing); engine.getListing = (id) => this.listings.get(id);
      engine.loadFolderRemote = (folder, opts) => this.loadFolder(folder, opts);
      engine.onChannelDirty = (channelId) => this.markChannelDirty(channelId); }
    this._loadListingCache();
  }
  adapter() { const a = this.getAdapter(); if (!a) throw new Error('Sign in to Telegram first.'); return a; }

  _setLoading(loading) { this.loading = loading; if (this.onLoading) this.onLoading(); }

  /** Last known listings, on disk. The window and the drive open with
   *  real folders and real counts immediately, and Telegram corrects
   *  them in the background — a slow connection should never look
   *  like an empty drive. Channels stay the source of truth; this is
   *  only what we show while we're asking. */
  _cacheFile() { return this.store.file ? path.join(path.dirname(this.store.file), 'listings-cache.json') : null; }
  _loadListingCache() {
    const file = this._cacheFile(); if (!file) return;
    let saved; try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; }
    const known = new Map([...(this.store.data.folders || []), ...(this.store.data.rootFolder ? [this.store.data.rootFolder] : [])].map((f) => [f.id, f]));
    // Older builds may have written the map bare, and a torn write can
    // leave half an entry behind. Anything that isn't a real listing
    // of real files is dropped entry by entry, never trusted whole.
    const map = saved.listings && typeof saved.listings === 'object' ? saved.listings : saved;
    const clean = (list) => (Array.isArray(list) ? list : []).filter((e) => e && typeof e.relPath === 'string' && e.relPath && Array.isArray(e.parts));
    for (const [id, listing] of Object.entries(map || {})) {
      if (!known.has(id) || !listing || !Array.isArray(listing.active)) continue;
      listing.active = clean(listing.active); listing.binned = clean(listing.binned);
      this.listings.set(id, { active: listing.active, binned: listing.binned, loadedAt: listing.loadedAt || 0, cached: true });
      applyListing(known.get(id), listing); // counts follow the listing, even from cache
    }
    for (const [id, st] of Object.entries(saved.channels || {})) {
      const f = known.get(id);
      if (!f || !st || String(st.channelId) !== String(f.channelId) || !Array.isArray(st.messages)) continue;
      st.messages = st.messages.filter((m) => m && Number.isFinite(Number(m.id)));
      this._channelStates.set(id, { channelId: String(st.channelId), messages: st.messages,
        newestId: st.messages.reduce((n,m)=>Math.max(n,Number(m.id)||0),0), fullAt: st.fullAt || 0 });
    }
  }
  _saveListingCache() {
    const file = this._cacheFile(); if (!file) return;
    try {
      const tmp = `${file}.${process.pid}.tmp`;
      // Metadata only, never file bytes: captions are what let the
      // next launch ask Telegram for "anything after message N?"
      // instead of the whole channel again.
      const channels = {};
      for (const [id, st] of this._channelStates) channels[id] = { channelId: st.channelId, fullAt: st.fullAt,
        messages: st.messages.map((m) => ({ id:m.id, caption:m.caption||'', message:m.message||m.caption||'', dateMs:m.dateMs, hasMedia:!!m.hasMedia, document:m.document||null })) };
      fs.writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), listings: Object.fromEntries(this.listings), channels }));
      fs.renameSync(tmp, file);
    } catch { /* a cache that can't write just means a slower start */ }
  }

  /** The single door a fresh listing comes through: memory, counts,
   *  Recycle Bin, disk cache. Refresh and sync both use it. */
  adoptListing(folder, { active, binned }) {
    for (const e of [...active, ...binned]) this._revealPath(e);
    const listing = { active, binned, loadedAt: Date.now() };
    this.listings.set(folder.id, listing);
    if (this.engine) this.engine._mergeRemoteBin(folder, binned);
    applyListing(folder, listing);
    this._saveListingCache();
    return listing;
  }

  /** A few folders at once, not all of them: Telegram flood-waits
   *  accounts that ask for everything in the same breath. */
  async _inParallel(items, limit, fn) {
    const queue = [...items]; let done = 0;
    const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
      while (queue.length) { const item = queue.shift(); await fn(item); done++; if (this.loading) this._setLoading({ ...this.loading, done }); }
    });
    await Promise.all(workers);
  }

  _forgotten() { return this.store.data.forgottenChannels || (this.store.data.forgottenChannels = []); }
  /** Drop every local trace of a channel: folder, removed entry,
   *  listing, virtual dirs, manifest, Recycle Bin rows. One place,
   *  because deleted-in-Telegram, remove-forever, and forget-forever
   *  must not each remember a slightly different list. */
  _purgeChannel(channelId) {
    const id = String(channelId);
    const folders = this.store.data.folders.filter((f) => String(f.channelId) === id);
    const removed = (this.store.data.removedFolders || []).filter((r) => String(r.channelId) === id);
    this.store.data.folders = this.store.data.folders.filter((f) => String(f.channelId) !== id);
    this.store.data.removedFolders = (this.store.data.removedFolders || []).filter((r) => String(r.channelId) !== id);
    this.store.data.bin = (this.store.data.bin || []).filter((b) => String(b.channelId) !== id);
    for (const fid of [...folders.map((f) => f.id), ...removed.map((r) => r.folderId).filter(Boolean)]) {
      this.listings.delete(fid); this._channelStates.delete(fid);
      delete this.store.data.virtualDirs[fid];
      delete this.store.data.manifests[fid];
    }
    if (this.store.data.rootFolder && String(this.store.data.rootFolder.channelId) === id) {
      this.store.data.rootFolder = null; this.listings.delete(ROOT_ID); this._rootPromise = null;
    }
    return { folders, removed };
  }
  /** Remember a channel TGDrive must never adopt again. The tombstone
   *  rides in the index and merges by union, so another computer
   *  can't hand the folder back. */
  _forgetChannel(channelId, name, reason) {
    const id = String(channelId);
    if (!this._forgotten().some((f) => String(f.channelId) === id)) {
      this._forgotten().push({ channelId: id, name: name || '', at: Date.now(), reason: reason || 'forgotten' });
    }
  }

  /** Discover private channels (including ones made on the phone) and
   *  load every folder listing. Chats and groups are never touched. */
  refresh(opts = {}) {
    // Startup, a timer, and a mount can all ask at once. One refresh
    // serves them all; three parallel ones only earn a flood wait. A
    // stronger request (manual full reconcile) arriving mid-refresh
    // queues one more pass instead of being silently downgraded.
    if (this._refreshing) {
      if ((opts.full || opts.forceScan) && !this._refreshQueued) {
        this._refreshQueued = this._refreshing.catch(()=>{}).then(() => { this._refreshQueued = null; return this.refresh(opts); });
        return this._refreshQueued;
      }
      return this._refreshQueued || this._refreshing;
    }
    this._refreshing = this._refresh(opts).finally(() => { this._refreshing = null; this._setLoading(null); });
    return this._refreshing;
  }
  async _refresh({ full = false, forceScan = false } = {}) {
    const adapter = this.adapter();
    this._setLoading({ phase: 'connecting', done: 0, total: 0 });
    let scan;
    try {
      // scanChannels distinguishes "not a private folder anymore"
      // from "not on Telegram anymore". Older/mock adapters that only
      // list private channels still work, with the same ids as allIds.
      if (typeof adapter.scanChannels === 'function') scan = await adapter.scanChannels({ force: forceScan });
      else { const priv = await adapter.listPrivateChannels(); scan = { complete: true, private: priv, allIds: priv.map((c) => String(c.channelId)) }; }
    } catch (e) {
      // A failed scan changes NOTHING. Cached folders stay on screen,
      // the page says what happened and offers Retry, and no folder
      // is ever deleted on the strength of a question Telegram
      // didn't answer.
      this.loadError = e.message;
      this.store.log('error', 'Could not load your folders from Telegram', e.message);
      throw e;
    }
    const channels = scan.private || [];
    const allIds = new Set((scan.allIds || []).map(String));
    const forgotten = new Set(this._forgotten().map((f) => String(f.channelId)));
    // Channels deleted in Telegram leave the list, as Safi asked —
    // but only on a completed scan that found channels at all. An
    // empty answer for an account that has folders (and an index
    // channel) is a broken answer, not proof everything is gone.
    if (scan.complete && allIds.size) {
      const gone = new Set([
        ...this.store.data.folders.map((f) => String(f.channelId)),
        ...(this.store.data.removedFolders || []).map((r) => String(r.channelId)),
        ...(this.store.data.rootFolder ? [String(this.store.data.rootFolder.channelId)] : []),
      ].filter((id) => !allIds.has(id)));
      for (const id of gone) {
        const name = (this.store.data.folders.find((f) => String(f.channelId) === id) || (this.store.data.removedFolders || []).find((r) => String(r.channelId) === id) || {}).name || 'A folder';
        this._purgeChannel(id);
        this.store.log('folder', `"${name}" was deleted in Telegram, so TGDrive removed it from the drive too`);
      }
      if (gone.size) { this._saveListingCache(); this.store.save(); this.saveIndex().catch(() => {}); }
    } else if (scan.complete && !allIds.size && this.store.data.folders.length) {
      this.store.log('error', 'Telegram listed no channels at all, which cannot be right. TGDrive kept your folders and will ask again.');
    }
    for (const id of forgotten) this._purgeChannel(id);
    const removed = new Set((this.store.data.removedFolders || []).map((r) => String(r.channelId)));
    for (const ch of channels) {
      if (ch.isIndex || removed.has(String(ch.channelId)) || forgotten.has(String(ch.channelId))) continue;
      let folder = this.store.data.folders.find((f) => String(f.channelId) === String(ch.channelId));
      if (!folder) {
        folder = { id: crypto.randomUUID(), name: ch.title, localPath: null, channelId: String(ch.channelId), channelTitle: ch.title, direction: 'two-way', paused: false, createdAt: Date.now(), lastSyncAt: null, lastError: null, fileCount: 0, totalBytes: 0, synced: true };
        this.store.data.folders.push(folder);
        this.store.log('folder', `Found folder "${ch.title}" on Telegram`);
      } else if (folder.name !== ch.title) { folder.name = ch.title; folder.channelTitle = ch.title; }
    }
    const live = new Set(channels.map((c) => String(c.channelId)));
    for (const f of this.store.data.folders) if (!live.has(String(f.channelId))) f.lastError = 'This channel is not a private TGDrive folder anymore (it may be public now), so TGDrive cannot read it.';
    const todo = this.store.data.folders.filter((f) => live.has(String(f.channelId)));
    this._setLoading({ phase: 'loading folders', done: 0, total: todo.length });
    await this._inParallel(todo, 3, (f) => this.loadFolder(f, { full }).catch((e) => { f.lastError = e.message; }));
    // Files copied straight onto the drive letter live here. Refresh
    // them with everything else, but never let the root break folders.
    await this.rootFolder().then((r) => this.loadFolder(r, { full })).catch((e) => this.store.log('error', 'Could not load the files on the drive itself', e.message));
    const broken = todo.filter((f) => f.lastError);
    this.loadError = broken.length ? `${broken.length} folder(s) could not be read: ${broken.map((f) => `${f.name} (${f.lastError})`).join('; ')}` : null;
    if (broken.length) this.store.log('error', 'Some folders could not be read from Telegram', this.loadError);
    this.store.save();
    this.pinPendingIndex().catch(() => {}); // a pin Telegram made us defer
    return this.stats();
  }

  /** Load once, then only changes. A folder TGDrive has read before
   *  asks for messages after the newest id it holds — usually an
   *  empty answer in one request. The honest exception: incremental
   *  reads cannot see a message deleted or edited in Telegram, so a
   *  full reconcile still runs when a person presses Sync now, when
   *  an update says delete/edit, after our own deletions, and at
   *  least daily per folder. */
  async _messagesFor(folder, { full = false } = {}) {
    const st = this._channelStates.get(folder.id);
    const usable = st && String(st.channelId) === String(folder.channelId);
    const stale = !usable || Date.now() - (st.fullAt || 0) > 24 * 60 * 60 * 1000;
    if (full || stale || !st.newestId) {
      const messages = await this.adapter().readChannel(folder.channelId);
      this._channelStates.set(folder.id, { channelId: String(folder.channelId), messages,
        newestId: messages.reduce((n,m)=>Math.max(n,Number(m.id)||0),0), fullAt: Date.now() });
      return messages;
    }
    const fresh = await this.adapter().readChannel(folder.channelId, { sinceId: st.newestId });
    if (fresh.length) {
      const byId = new Map(st.messages.map((m) => [Number(m.id), m]));
      for (const m of fresh) byId.set(Number(m.id), m);
      st.messages = [...byId.values()].sort((a,b)=>Number(a.id)-Number(b.id));
      st.newestId = st.messages.reduce((n,m)=>Math.max(n,Number(m.id)||0),0);
    }
    return st.messages;
  }
  markChannelDirty(channelId) {
    for (const [id, st] of this._channelStates) if (String(st.channelId) === String(channelId)) st.fullAt = 0;
  }
  /** Telegram told us a channel changed. Debounce the burst (one
   *  phone upload can fire several updates), refresh just that
   *  folder, and ignore channels that aren't ours — a busy public
   *  channel must never drive TGDrive's polling. */
  noteChannelChanged(channelId, kind = 'new') {
    const id = String(channelId);
    const folder = this.store.data.folders.find((f)=>String(f.channelId)===id)
      || (this.store.data.rootFolder && String(this.store.data.rootFolder.channelId)===id ? this.store.data.rootFolder : null);
    if (!folder) return;
    const old = this._changedTimers.get(id);
    const full = !!(old && old.full) || kind !== 'new';
    if (old) clearTimeout(old.timer);
    const timer = setTimeout(() => {
      this._changedTimers.delete(id);
      const work = folder.isRoot && kind === 'new' ? this.checkForChanges() : this.loadFolder(folder, { full });
      Promise.resolve(work).then(()=>{ if (this.onLoading) this.onLoading(); }).catch(()=>{});
    }, 1500);
    if (timer.unref) timer.unref();
    this._changedTimers.set(id, { timer, full });
  }
  async loadFolder(folder, opts = {}) {
    const messages = await this._messagesFor(folder, opts);
    const listing = this.adoptListing(folder, mergeChannel(messages, folder.channelId));
    folder.lastError = null; folder.synced = true;
    return listing;
  }

  _revealPath(entry) {
    if (!entry.encPath) return entry;
    const pw = this.getEncryptionPassword();
    if (pw) { try { entry.relPath = decryptBuffer(Buffer.from(entry.encPath, 'base64'), pw).toString('utf8'); } catch { /* wrong password: keep random name */ } }
    return entry;
  }

  stats() {
    let files = 0, bytes = 0;
    for (const f of this.store.data.folders) { files += f.fileCount || 0; bytes += f.totalBytes || 0; }
    if (this.store.data.rootFolder) { files += this.store.data.rootFolder.fileCount || 0; bytes += this.store.data.rootFolder.totalBytes || 0; }
    return { files, folders: this.store.data.folders.length, bytes, mounted: this.mounted, letter: this.store.settings.driveMount.letter, lastSyncAt: this.store.data.lastSyncAt, indexRevision: this.store.data.indexRevision || 0 };
  }

  // ---- virtual filesystem view (what WebDAV serves) -------------------
  folderByName(name) { return this.store.data.folders.find((f) => f.name === name) || null; }

  /** The drive letter itself. Folders are channels, so a file copied
   *  onto Z:\ needs a channel too — it uses the private TGDrive index
   *  channel, whose index and heartbeat messages the file folder
   *  already ignores. Before this existed, WebDAV treated the
   *  filename as a folder name, didn't find it, and answered 404:
   *  copying anything to the root silently went nowhere. The root
   *  is kept out of store.data.folders so the UI never lists it as a
   *  folder, but Store.folder() can find it for Recycle Bin restores. */
  async rootFolder() {
    if (this._rootPromise) return this._rootPromise;
    this._rootPromise = (async () => {
      // Known root = no network. Explorer asks for the root listing
      // constantly, and it must never wait on Telegram to learn
      // something this computer already knows.
      const known = this.store.data.rootFolder;
      if (known && known.channelId) {
        if (!this.listings.has(ROOT_ID)) await this.loadFolder(known).catch(() => { this.listings.set(ROOT_ID, { active: [], binned: [], loadedAt: 0 }); });
        return known;
      }
      const idx = await this.adapter().ensureIndexChannel();
      let root = this.store.data.rootFolder;
      if (!root || String(root.channelId) !== String(idx.channelId)) {
        root = { id: ROOT_ID, name: 'TGDrive', localPath: null, channelId: String(idx.channelId), channelTitle: idx.title, direction: 'two-way', paused: false, createdAt: Date.now(), lastSyncAt: null, lastError: null, fileCount: 0, totalBytes: 0, isRoot: true };
        this.store.data.rootFolder = root; this.store.save();
      }
      if (!this.listings.has(ROOT_ID)) await this.loadFolder(root);
      return root;
    })();
    try { return await this._rootPromise; } catch (e) { this._rootPromise = null; throw e; }
  }
  rootListing() { return this.listings.get(ROOT_ID) || { active: [], binned: [] }; }

  /** Does this directory really exist? PROPFIND must answer 404 for
   *  a name that isn't there — rclone asks before it creates a file,
   *  and a made-up "yes, it's a folder" makes the copy fail or hang. */
  dirExists(folder, dirRel = '') {
    if (!dirRel) return true;
    const clean = dirRel.replace(/\/$/, '');
    const dirs = this.store.data.virtualDirs[folder.id] || [];
    if (dirs.some((d) => d === clean || d.startsWith(clean + '/'))) return true;
    const listing = this.listings.get(folder.id) || { active: [] };
    return listing.active.some((e) => e.relPath.startsWith(clean + '/'));
  }

  /** A transfer the user can see from the first byte rclone sends,
   *  not only once the Telegram upload finally starts. */
  beginUploadTransfer(folder, relPath, size) {
    const t = this.engine._transfer({ kind: 'upload', source: 'drive', folderId: folder.id, folderName: folder.isRoot ? 'TGDrive drive' : folder.name, relPath, size: size || 0, phase: 'receiving from Explorer' });
    return t;
  }
  transferProgress(t, progress, phase) {
    if (!t) return;
    if (phase) t.phase = phase;
    if (progress != null) t.progress = Math.max(0, Math.min(1, progress));
    this.engine.emit('transfers', this.engine.transfers);
  }
  failTransfer(t, message) { if (t) this.engine._finish(t, 'error', message); }
  interruptDriveTransfers(reason) { if (this.engine) this.engine.interruptTransfers(reason, 'drive'); }

  listDir(folder, dirRel = '') {
    const listing = this.listings.get(folder.id) || { active: [] };
    const prefix = dirRel ? dirRel.replace(/\/$/, '') + '/' : '';
    const dirs = new Set(), files = [];
    for (const d of this.store.data.virtualDirs[folder.id] || []) {
      if (d.startsWith(prefix) && d !== dirRel) { const rest = d.slice(prefix.length); if (rest && !rest.includes('/')) dirs.add(rest); }
    }
    for (const e of listing.active) {
      if (!e.relPath.startsWith(prefix)) continue;
      const rest = e.relPath.slice(prefix.length);
      if (!rest) continue;
      if (rest.includes('/')) dirs.add(rest.split('/')[0]);
      else files.push(e);
    }
    return { dirs: [...dirs].sort(), files: files.sort((a, b) => a.relPath.localeCompare(b.relPath)) };
  }
  fileEntry(folder, relPath) {
    const l = this.listings.get(folder.id);
    return l ? l.active.find((e) => e.relPath === relPath) || null : null;
  }

  /** The whole file, for callers that really want the whole file
   *  (a MOVE, a preview, a sync download). Unencrypted files stream
   *  through the block cache, so a file Explorer already thumbnailed
   *  doesn't start from zero. */
  async readFile(folder, entry, onProgress) {
    if (entry.encrypted) return this._readEncrypted(folder, entry, onProgress);
    const check = validateParts(entry.parts.map((p) => ({ index: p.index, length: p.length })), entry.size);
    if (!check.ok && entry.size > 0) throw new Error(`Can't read ${entry.relPath}: ${check.reason}.`);
    if (!entry.size) return Buffer.alloc(0); // the padded byte on Telegram isn't content
    const pieces = [];
    let done = 0;
    for await (const chunk of this.readRange(folder, entry, 0, entry.size - 1)) {
      pieces.push(chunk); done += chunk.length;
      if (onProgress) onProgress(Math.min(1, done / entry.size));
    }
    return Buffer.concat(pieces);
  }

  /** Encrypted files stay whole-file, honestly. AES-256-GCM over the
   *  whole file can't decrypt a range without the rest, and writing
   *  the plaintext into a disk cache would undo the point of
   *  encrypting it. A couple of decrypted files live in memory so a
   *  player seeking around one video doesn't re-download it per seek,
   *  and they die with the process. */
  async _readEncrypted(folder, entry, onProgress) {
    const key = cacheKey(folder.channelId, entry);
    if (this._decrypted.has(key)) return this._decrypted.get(key);
    const buffers = [];
    for (const part of [...entry.parts].sort((a, b) => a.index - b.index)) {
      buffers.push(await this._downloadLimiter.run(() => this.adapter().downloadPart(folder.channelId, part.messageId, onProgress)));
    }
    let buf = Buffer.concat(buffers);
    if (isEncrypted(buf)) {
      const pw = this.getEncryptionPassword();
      if (!pw) throw new Error('This file is encrypted. Enter the encryption password in Settings first.');
      buf = decryptBuffer(buf, pw);
    }
    buf = entry.size != null && buf.length > entry.size ? buf.subarray(0, entry.size) : buf;
    if (this._decrypted.size >= 2) this._decrypted.delete(this._decrypted.keys().next().value);
    this._decrypted.set(key, buf);
    return buf;
  }

  /** Bytes start..end (inclusive), yielded as they arrive.
   *
   *  Safi's "ato loading hoitese kno?" lived here. The old GET
   *  downloaded every part of a file before answering, then applied
   *  the Range to the finished buffer — so Explorer asking for a
   *  thumbnail's worth of sixty-nine videos meant downloading about
   *  a gigabyte to draw icons, and doing it again on the next open.
   *  Now a range becomes the blocks it actually touches, cached
   *  blocks answer from disk, missing ones come from Telegram a few
   *  at a time, and the next blocks are already on their way while
   *  the current one streams out. */
  async *readRange(folder, entry, start, end) {
    const size = Number(entry.size) || 0;
    start = Math.max(0, Math.floor(start)); end = Math.min(size - 1, Math.floor(end));
    if (!size || end < start) return;
    if (entry.encrypted) { yield (await this._readEncrypted(folder, entry)).subarray(start, end + 1); return; }
    const B = this.readCache.blockSize;
    const first = Math.floor(start / B), last = Math.floor(end / B);
    const window = new Map(); // block -> promise, a few ahead of the reader
    const want = (b) => {
      if (!window.has(b)) {
        const promise = this._block(folder, entry, b);
        promise.catch(() => {}); // a prefetched failure is reported when its turn comes, not as an unhandled rejection
        window.set(b, promise);
      }
      return window.get(b);
    };
    for (let b = first; b <= last; b++) {
      for (let ahead = b; ahead <= Math.min(last, b + 3); ahead++) want(ahead);
      const buf = await want(b);
      window.delete(b);
      const from = Math.max(start, b * B) - b * B;
      const to = Math.min(end, b * B + buf.length - 1) - b * B;
      if (to >= from) yield buf.subarray(from, to + 1);
    }
  }

  /** One block: disk first, then one shared download for everyone
   *  asking at the same time, under the concurrency cap. */
  async _block(folder, entry, block) {
    const B = this.readCache.blockSize;
    const start = block * B;
    const length = Math.min(B, entry.size - start);
    const key = cacheKey(folder.channelId, entry);
    const cached = await this.readCache.get(key, block, length);
    if (cached) return cached;
    const flightKey = `${key}:${block}`;
    if (!this._blocksInFlight.has(flightKey)) {
      this._blocksInFlight.set(flightKey, (async () => {
        // Someone may have cached it while this caller was queueing.
        const again = await this.readCache.get(key, block, length);
        if (again) return again;
        const buf = await this._downloadLimiter.run(() => this._fetchRange(folder, entry, start, length));
        if (buf.length !== length) throw new Error(`Telegram sent ${buf.length} of ${length} bytes for part of ${entry.relPath}. Try opening it again.`);
        await this.readCache.put(key, block, buf);
        return buf;
      })().finally(() => this._blocksInFlight.delete(flightKey)));
    }
    return this._blocksInFlight.get(flightKey);
  }

  /** A byte range across however many Telegram parts it spans. Parts
   *  are laid end to end by their real lengths, so a block sitting on
   *  a 1.9 GB seam takes its tail from one message and its head from
   *  the next. A short flood wait earns one patient retry — Explorer
   *  would rather have a thumbnail a few seconds late than an error —
   *  while a long one surfaces immediately instead of freezing the
   *  folder for minutes. */
  async _fetchRange(folder, entry, start, length, retried = false) {
    const adapter = this.adapter();
    if (adapter.waitForConnection && !(await adapter.waitForConnection(8000)))
      throw new Error('Telegram is reconnecting. TGDrive kept the drive up and will serve this file as soon as the connection returns.');
    const parts = [...entry.parts].sort((a, b) => a.index - b.index);
    const pieces = [];
    let offset = 0, remaining = length, cursor = start;
    try {
      for (const part of parts) {
        const partEnd = offset + part.length;
        if (remaining > 0 && cursor < partEnd && cursor + remaining > offset) {
          const inPart = cursor - offset;
          const take = Math.min(remaining, part.length - inPart);
          if (typeof adapter.downloadRange === 'function') {
            pieces.push(await adapter.downloadRange(folder.channelId, part.messageId, inPart, take));
          } else {
            // An adapter without range reads (old mocks) still answers
            // correctly, just without the saving.
            pieces.push((await adapter.downloadPart(folder.channelId, part.messageId)).subarray(inPart, inPart + take));
          }
          cursor += take; remaining -= take;
        }
        offset = partEnd;
      }
    } catch (e) {
      const wait = /slow down\. Try again in (\d+) seconds|FLOOD_WAIT_(\d+)/i.exec(String(e.message || e));
      const seconds = wait ? Number(wait[1] || wait[2]) : 0;
      if (!retried && wait && seconds <= 30) {
        await new Promise((r) => setTimeout(r, seconds * 1000 + 250));
        return this._fetchRange(folder, entry, start, length, true);
      }
      throw e;
    }
    return Buffer.concat(pieces);
  }

  /** Warm what a thumbnail will ask for, in the background: the head
   *  and tail blocks of a video, the whole of a small image. Called
   *  after syncs, one file at a time, under the same cap Explorer
   *  uses — background work must never be why the foreground waits. */
  async primePreview(folder, entry) {
    if (!entry.size || entry.encrypted) return;
    const B = this.readCache.blockSize;
    const last = Math.floor((entry.size - 1) / B);
    if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(entry.relPath)) { await this.readFile(folder, entry); return; }
    await this._block(folder, entry, 0);
    if (last > 0) await this._block(folder, entry, last);
  }

  /** Upload a local temp file as a drive file (WebDAV PUT and imports). */
  async writeFile(folder, relPath, absTemp, { mtimeMs = Date.now(), transfer = null } = {}) {
    relPath = safeRelPath(relPath);
    if (!relPath) throw new Error('Unsafe path.');
    const adapter = this.adapter();
    const existing = this.fileEntry(folder, relPath);
    const size = fs.statSync(absTemp).size;
    const hash = await hashFile(absTemp);
    const pw = this.store.settings.encryption.enabled ? this.getEncryptionPassword() : null;
    if (this.store.settings.encryption.enabled && !pw) throw new Error('Encryption is on but no password is saved on this computer.');
    let toUpload = absTemp, remotePath = relPath, encPath = null; const temps = [];
    if (size === 0 && !pw) {
      // Telegram rejects zero-byte documents. Send one padded byte;
      // readFile trims back to the size in the caption.
      toUpload = path.join(path.dirname(absTemp), path.basename(absTemp));
      await fsp.writeFile(absTemp, Buffer.from([0]));
    }
    if (pw) {
      // Whole-file encryption before chunking keeps decryption simple.
      // Very large files therefore pass through memory; TESTING.md calls
      // this out as a known limit to verify with a big file.
      toUpload = path.join(this.cacheDir, randomRemoteName());
      await fsp.writeFile(toUpload, encryptBuffer(await fsp.readFile(absTemp), pw));
      temps.push(toUpload);
      remotePath = path.basename(toUpload);
      encPath = encryptBuffer(Buffer.from(relPath, 'utf8'), pw).toString('base64');
    }
    const uploadSize = fs.statSync(toUpload).size;
    const parts = planChunks(uploadSize, this.store.settings.chunkBytes);
    const meta = { relPath: remotePath, size, mtimeMs, hash, fileId: (existing && existing.fileId && !String(existing.fileId).startsWith('msg-')) ? existing.fileId : crypto.randomUUID(), version: ((existing && existing.version) || 0) + 1, partCount: parts.length, encrypted: !!pw, encPath };
    const t = transfer || this.beginUploadTransfer(folder, relPath, size);
    t.size = size; const base = transfer ? 0.5 : 0; this.transferProgress(t, base, 'uploading to Telegram');
    try {
      let sentBytes = 0;
      for (const part of parts) {
        let f = toUpload;
        if (parts.length > 1) { f = path.join(this.cacheDir, `${meta.fileId}.part${part.index}`); await extractPart(toUpload, part.offset, part.length, f); temps.push(f); }
        await adapter.uploadPart(folder.channelId, f, { ...meta, partIndex: part.index, partLength: part.length }, (p) => {
          // Overall progress, not per-part: a three-part file used to
          // jump back to 0% twice.
          this.transferProgress(t, base + (1 - base) * (uploadSize ? (sentBytes + p * part.length) / uploadSize : 1));
        });
        sentBytes += part.length;
      }
      // Safi's screenshot, exactly: this used to finish "done" here,
      // before the channel was re-read. When that read threw, the
      // green row stayed green for a copy rclone was still retrying,
      // and failTransfer wouldn't touch a row that wasn't active.
      // Done now waits for the listing to show this exact version.
      this.transferProgress(t, Math.min(t.progress || 0, 0.99), 'checking Telegram');
      const listing = await this.loadFolder(folder);
      const saved = this.engine._verifyUpload({ t, relPath, fileId: meta.fileId, version: meta.version }, listing);
      if (!saved) throw new Error(t.error);
      this.store.log('upload', `Uploaded ${relPath} (${size} bytes)`, folder.isRoot ? 'TGDrive drive' : folder.name);
      return saved;
    } catch (e) {
      this.engine._finish(t, 'error', e.message);
      this.store.log('error', `Upload failed: ${relPath}`, e.message);
      throw e;
    }
    finally { for (const f of temps) fsp.unlink(f).catch(() => {}); }

  }

  async deleteFile(folder, relPath) {
    const entry = this.fileEntry(folder, relPath);
    if (!entry) return false;
    const hardDelete = !belongsInBin(entry) || isDisposableName(relPath);
    if (hardDelete) await this.adapter().deleteMessages(folder.channelId, entry.parts.map((p) => p.messageId));
    else await this.engine.recycleRemote(folder, entry);   // Explorer deletes go to the Recycle Bin
    await this.loadFolder(folder, { full: hardDelete }); // a tombstone is a new message; a deletion isn't
    return true;
  }

  async createFolder(name) {
    name = String(name || '').trim().replace(/[\\/]/g, '');
    if (!name) throw new Error('Folder name is empty.');
    if (this.folderByName(name)) throw new Error('A folder with that name already exists.');
    const { channelId, title } = await this.adapter().createPrivateChannel(name, 'A TGDrive folder. Files you put here in Explorer appear as messages in this private channel.');
    const folder = { id: crypto.randomUUID(), name: title, localPath: null, channelId, channelTitle: title, direction: 'two-way', paused: false, createdAt: Date.now(), lastSyncAt: null, lastError: null, fileCount: 0, totalBytes: 0, synced: true };
    this.store.data.folders.push(folder); this.listings.set(folder.id, { active: [], binned: [], loadedAt: Date.now() });
    this.store.log('folder', `Created folder "${title}"`); this.store.save();
    await this.saveIndex().catch(() => {});
    return folder;
  }

  async renameFolder(id, name) {
    const f = this.store.folder(id); if (!f) throw new Error('Folder not found.');
    name = String(name).trim(); if (!name) throw new Error('Folder name is empty.');
    await this.adapter().renameChannel(f.channelId, name);
    f.name = name; f.channelTitle = name; this.store.log('folder', `Renamed folder to "${name}"`); this.store.save();
    await this.saveIndex().catch(() => {});
    return f;
  }

  /** Removing a folder only hides it from the drive. The channel and
   *  every file stay on Telegram, and Sync can restore it. */
  async removeFromDrive(id) {
    const f = this.store.folder(id); if (!f) return;
    this.store.data.removedFolders = [...(this.store.data.removedFolders || []).filter((r) => String(r.channelId) !== String(f.channelId)), { channelId: f.channelId, folderId: f.id, name: f.name, removedAt: Date.now() }];
    this.store.data.folders = this.store.data.folders.filter((x) => x.id !== id);
    this.listings.delete(id); this._saveListingCache();
    this.store.log('folder', `Removed "${f.name}" from the drive (Telegram channel kept)`); this.store.save();
    await this.saveIndex().catch(() => {});
  }
  /** The one destructive folder action. The channel goes first,
   *  because dropping the entry alone would let refresh() rediscover
   *  the channel as a folder. If Telegram refuses, the entry stays
   *  and the error is shown — nothing local is touched. */
  async removeForever(channelId) {
    const entry = (this.store.data.removedFolders || []).find((r) => String(r.channelId) === String(channelId));
    if (!entry) throw new Error('That folder is not in the removed list.');
    let result;
    try { result = await this.adapter().deleteChannel(entry.channelId); }
    catch (e) {
      // A refusal Telegram will repeat forever (not the owner, too
      // large, not a member) comes back as a choice, not a dead end:
      // the UI can offer to forget the folder permanently. A passing
      // failure (offline, flood wait) still throws, entry intact.
      if (e.permanent) return { deleted: false, refused: true, error: e.message, code: e.code || null, name: entry.name };
      throw e;
    }
    this._purgeChannel(channelId);
    this.store.log('folder', result && result.alreadyGone
      ? `"${entry.name}" was already gone from Telegram, so TGDrive removed it from the list too`
      : `Removed "${entry.name}" forever (Telegram channel deleted)`);
    this._saveListingCache(); this.store.save();
    await this.saveIndex().catch(() => {});
    return { deleted: true, alreadyGone: !!(result && result.alreadyGone) };
  }
  /** The honest fallback when Telegram won't delete a channel: the
   *  channel stays in Telegram (delete it there if you want it gone),
   *  but a tombstone means TGDrive never adopts it again, on this
   *  computer or any other — the index carries the tombstone. */
  async forgetForever(channelId) {
    const entry = (this.store.data.removedFolders || []).find((r) => String(r.channelId) === String(channelId))
      || this.store.data.folders.find((f) => String(f.channelId) === String(channelId));
    const name = (entry && entry.name) || 'That folder';
    this._forgetChannel(channelId, name, 'telegram-would-not-delete');
    this._purgeChannel(channelId);
    this.store.log('folder', `Forgot "${name}" for good. The channel still exists in Telegram; TGDrive will never show it again.`);
    this._saveListingCache(); this.store.save();
    await this.saveIndex({ force: true }).catch((e) => this.store.log('error', 'Could not save the index after forgetting a folder', e.message));
    return { forgotten: true, name };
  }
  async restoreRemoved(channelId) {
    this.store.data.removedFolders = (this.store.data.removedFolders || []).filter((r) => String(r.channelId) !== String(channelId));
    this.store.save();
    return this.refresh();
  }

  mkdir(folder, dirRel) {
    const clean = safeRelPath(dirRel); if (!clean) throw new Error('Unsafe path.');
    const list = this.store.data.virtualDirs[folder.id] || (this.store.data.virtualDirs[folder.id] = []);
    if (!list.includes(clean)) list.push(clean);
    this.store.save();
  }
  rmdir(folder, dirRel) {
    const list = this.store.data.virtualDirs[folder.id] || [];
    this.store.data.virtualDirs[folder.id] = list.filter((d) => d !== dirRel && !d.startsWith(dirRel + '/'));
    this.store.save();
  }

  // ---- pinned index ----------------------------------------------------
  buildIndex() {
    return {
      app: 'TGDrive', format: 1, revision: (this.store.data.indexRevision || 0) + 1, savedAt: Date.now(), machineId: this.store.data.machineId,
      folders: this.store.data.folders.map((f) => ({ name: f.name, channelId: f.channelId, fileCount: f.fileCount || 0, totalBytes: f.totalBytes || 0, dirs: this.store.data.virtualDirs[f.id] || [], files: ((this.listings.get(f.id) || {}).active || []).map((e) => ({ p: e.relPath, s: e.size, m: e.mtimeMs, id: e.fileId, v: e.version, parts: e.parts })) })),
      removedFolders: this.store.data.removedFolders || [],
      forgottenChannels: this._forgotten(),
    };
  }
  /** Save the index, but don't hammer Telegram. Saves were landing
   *  seconds apart (revision 23, then 24) and every one pinned, until
   *  Telegram answered with a 564-second flood wait. Now saves inside
   *  a short window coalesce into one trailing save, and pinning is
   *  deferred and backed off instead of attempted every time. The
   *  index message itself is what other computers read (the latest in
   *  the channel), so a late pin loses nothing — but the pin is still
   *  remembered and retried, because a human opening the channel
   *  should find the current index at the top. */
  async saveIndex({ force = false, pinNow = false } = {}) {
    const now = Date.now();
    if (this._indexSaving) { this._indexDirty = true; if (pinNow) this._pinNowWanted = true; return this._indexSaving; }
    if (!force && this._indexSavedAt && now - this._indexSavedAt < 15000) {
      this._indexDirty = true;
      if (!this._indexTimer) {
        this._indexTimer = setTimeout(() => { this._indexTimer = null; if (this._indexDirty) this.saveIndex({ force: true }).catch((e) => this.store.log('error', 'Could not save the index', e.message)); }, 15000 - (now - this._indexSavedAt));
        if (this._indexTimer.unref) this._indexTimer.unref();
      }
      return { revision: this.store.data.indexRevision || 0, deferred: true };
    }
    this._indexSaving = this._saveIndexNow({ pinNow }).finally(() => {
      this._indexSaving = null;
      if (this._indexDirty) { this._indexDirty = false; this.saveIndex().catch(() => {}); }
    });
    return this._indexSaving;
  }
  async _saveIndexNow({ pinNow = false } = {}) {
    this._indexDirty = false;
    const adapter = this.adapter();
    const idx = await adapter.ensureIndexChannel();
    const index = this.buildIndex();
    const tmp = path.join(this.cacheDir, 'tgdrive-index.json');
    let body = Buffer.from(JSON.stringify(index, null, 2), 'utf8');
    const pw = this.store.settings.encryption.enabled ? this.getEncryptionPassword() : null;
    if (pw) body = encryptBuffer(body, pw);
    await fsp.writeFile(tmp, body);
    const { messageId } = await adapter.uploadRaw(idx.channelId, tmp, INDEX_MARKER + JSON.stringify({ revision: index.revision, savedAt: index.savedAt, encrypted: !!pw }));
    this.store.data.indexRevision = index.revision;
    this._indexSavedAt = Date.now();
    this.store.log('index', `Saved index to Telegram (revision ${index.revision})`);
    // Remember the pin instead of forcing it now. Only a new message
    // needs pinning, and a burst of saves should end in one pin of the
    // latest, not a pin per save.
    if (!this.store.data.pinnedIndex || this.store.data.pinnedIndex.messageId !== messageId) {
      const notBefore = (this.store.data.pendingIndexPin && this.store.data.pendingIndexPin.notBefore) || 0;
      this.store.data.pendingIndexPin = { channelId: String(idx.channelId), messageId, revision: index.revision, notBefore };
    }
    this.store.save();
    // Automatic saves pin lazily (a burst should end in one pin). A
    // person pressing "Save index now" gets the pin attempted now and
    // an answer that says which of the two actually happened — the
    // button used to claim "saved and pinned" while the save itself
    // could be deferred and the pin was 20 seconds away at best.
    if (pinNow || this._pinNowWanted) {
      this._pinNowWanted = false;
      const pin = await this.pinPendingIndex();
      return { ...index, saved: true, pinned: !!pin.pinned,
        pinWaitSeconds: pin.waitSeconds || (pin.waitMs ? Math.ceil(pin.waitMs / 1000) : null), pinError: pin.error || null };
    }
    this._schedulePin(20000);
    return { ...index, saved: true, pinned: false, pinDeferred: true };
  }
  _schedulePin(delayMs) {
    if (this._pinTimer) clearTimeout(this._pinTimer);
    this._pinTimer = setTimeout(() => { this._pinTimer = null; this.pinPendingIndex().catch(() => {}); }, delayMs);
    if (this._pinTimer.unref) this._pinTimer.unref();
  }
  /** Pin the remembered index when Telegram allows it. A flood wait
   *  is a "later", not an error: note it quietly once, remember when
   *  to come back, and let the timer (or the next refresh/startup,
   *  which also calls this) finish the job. */
  async pinPendingIndex() {
    const pending = this.store.data.pendingIndexPin;
    if (!pending) return { pinned: false };
    if (this.store.data.pinnedIndex && this.store.data.pinnedIndex.messageId === pending.messageId) {
      this.store.data.pendingIndexPin = null; this.store.save(); return { pinned: true };
    }
    const now = Date.now();
    if (pending.notBefore && now < pending.notBefore) { this._schedulePin(pending.notBefore - now + 1000); return { pinned: false, waitMs: pending.notBefore - now }; }
    try {
      await this.adapter().pinMessage(pending.channelId, pending.messageId);
      this.store.data.pinnedIndex = { channelId: pending.channelId, messageId: pending.messageId, revision: pending.revision };
      this.store.data.pendingIndexPin = null; this.store.save();
      this.store.log('index', `Pinned index revision ${pending.revision}`);
      return { pinned: true };
    } catch (e) {
      const m = String(e.message || e);
      const wait = /FLOOD_WAIT_(\d+)|wait of (\d+) seconds|slow down\. Try again in (\d+) seconds/i.exec(m);
      if (wait) {
        const seconds = Number(wait[1] || wait[2] || wait[3]);
        pending.notBefore = Date.now() + seconds * 1000;
        this.store.save();
        this.store.log('index', `Telegram asked us to wait ${seconds}s before pinning the index; TGDrive will pin it later. The index itself is saved.`);
        this._schedulePin(seconds * 1000 + 1000);
        return { pinned: false, waitSeconds: seconds };
      }
      this.store.log('error', 'Could not pin the index', m);
      this._schedulePin(10 * 60 * 1000);
      return { pinned: false, error: m };
    }
  }
  async readRemoteIndex() {
    const adapter = this.adapter();
    const root = this.store.data.rootFolder;
    const idx = root && root.channelId ? { channelId: root.channelId } : await adapter.ensureIndexChannel();
    // The minute timer used to re-read this ever-growing channel in
    // full. The root's cached messages plus anything newer answer it.
    const messages = root && String(root.channelId) === String(idx.channelId)
      ? await this._messagesFor(root) : await adapter.readChannel(idx.channelId);
    const candidates = messages.filter((m) => String(m.caption).startsWith(INDEX_MARKER));
    if (!candidates.length) return null;
    const latest = candidates[candidates.length - 1];
    let meta = {}; try { meta = JSON.parse(latest.caption.slice(INDEX_MARKER.length)); } catch { /* keep defaults */ }
    let buf = await adapter.downloadPart(idx.channelId, latest.id);
    if (isEncrypted(buf)) { const pw = this.getEncryptionPassword(); if (!pw) return { ...meta, encrypted: true, unreadable: true }; buf = decryptBuffer(buf, pw); }
    return { ...JSON.parse(buf.toString('utf8')), messageId: latest.id };
  }
  /** Periodic other-computers check: newer index revision -> refresh. */
  async checkForChanges() {
    const remote = await this.readRemoteIndex().catch(() => null);
    if (remote && remote.revision > (this.store.data.indexRevision || 0)) {
      this.store.data.indexRevision = remote.revision;
      // Tombstones merge by union and apply BEFORE the refresh, so an
      // index from another computer can never resurrect a folder this
      // one forgot, or one Telegram no longer has.
      for (const f of remote.forgottenChannels || []) if (f && f.channelId) this._forgetChannel(f.channelId, f.name, f.reason);
      const forgotten = new Set(this._forgotten().map((f) => String(f.channelId)));
      if (Array.isArray(remote.removedFolders)) this.store.data.removedFolders = remote.removedFolders.filter((r) => !forgotten.has(String(r.channelId)));
      for (const id of forgotten) this._purgeChannel(id);
      this.store.save();
      this.store.log('index', `Another computer saved index revision ${remote.revision}; refreshing`);
      await this.refresh({ forceScan: true }); // another computer may have added a folder; contents stay incremental
      return { changed: true, revision: remote.revision };
    }
    return { changed: false, revision: this.store.data.indexRevision || 0 };
  }
}
module.exports = { DriveService, INDEX_MARKER, ROOT_ID };
