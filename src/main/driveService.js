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

const INDEX_MARKER = 'TGDRIVE-INDEX1 ';
const ROOT_ID = 'root';

class DriveService {
  constructor({ store, engine, getAdapter, getEncryptionPassword, cacheDir }) {
    this.store = store; this.engine = engine; this.getAdapter = getAdapter;
    this.getEncryptionPassword = getEncryptionPassword || (() => null);
    this.cacheDir = cacheDir;
    this.listings = new Map();   // folderId -> {active, binned, loadedAt}
    this.mounted = false;
    this.loading = null;         // {phase, done, total} for the UI, or null
    this.onLoading = null;       // main.js pushes state when this changes
    // Sync hands its listings here instead of counting on its own, so
    // the drive, the counts, and the cache always move together.
    if (engine) { engine.onListing = (folder, listing) => this.adoptListing(folder, listing); engine.getListing = (id) => this.listings.get(id); }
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
    for (const [id, listing] of Object.entries(saved.listings || {})) {
      if (!known.has(id) || !Array.isArray(listing.active)) continue;
      this.listings.set(id, { active: listing.active, binned: listing.binned || [], loadedAt: listing.loadedAt || 0, cached: true });
      applyListing(known.get(id), listing); // counts follow the listing, even from cache
    }
  }
  _saveListingCache() {
    const file = this._cacheFile(); if (!file) return;
    try {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), listings: Object.fromEntries(this.listings) }));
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

  /** Discover private channels (including ones made on the phone) and
   *  load every folder listing. Chats and groups are never touched. */
  refresh() {
    // Startup, a timer, and a mount can all ask at once. One refresh
    // serves them all; three parallel ones only earn a flood wait.
    if (!this._refreshing) this._refreshing = this._refresh().finally(() => { this._refreshing = null; this._setLoading(null); });
    return this._refreshing;
  }
  async _refresh() {
    const adapter = this.adapter();
    this._setLoading({ phase: 'connecting', done: 0, total: 0 });
    const channels = await adapter.listPrivateChannels();
    const removed = new Set((this.store.data.removedFolders || []).map((r) => String(r.channelId)));
    for (const ch of channels) {
      if (ch.isIndex || removed.has(ch.channelId)) continue;
      let folder = this.store.data.folders.find((f) => String(f.channelId) === ch.channelId);
      if (!folder) {
        folder = { id: crypto.randomUUID(), name: ch.title, localPath: null, channelId: ch.channelId, channelTitle: ch.title, direction: 'two-way', paused: false, createdAt: Date.now(), lastSyncAt: null, lastError: null, fileCount: 0, totalBytes: 0, synced: true };
        this.store.data.folders.push(folder);
        this.store.log('folder', `Found folder "${ch.title}" on Telegram`);
      } else if (folder.name !== ch.title) { folder.name = ch.title; folder.channelTitle = ch.title; }
    }
    // Channels deleted in Telegram: keep the folder visible with an error
    // rather than silently dropping it.
    const live = new Set(channels.map((c) => c.channelId));
    for (const f of this.store.data.folders) if (!live.has(String(f.channelId))) f.lastError = 'Channel not found on Telegram.';
    const todo = this.store.data.folders.filter((f) => live.has(String(f.channelId)));
    this._setLoading({ phase: 'loading folders', done: 0, total: todo.length });
    await this._inParallel(todo, 3, (f) => this.loadFolder(f).catch((e) => { f.lastError = e.message; }));
    // Files copied straight onto the drive letter live here. Refresh
    // them with everything else, but never let the root break folders.
    await this.rootFolder().then((r) => this.loadFolder(r)).catch((e) => this.store.log('error', 'Could not load the files on the drive itself', e.message));
    this.store.save();
    this.pinPendingIndex().catch(() => {}); // a pin Telegram made us defer
    return this.stats();
  }

  async loadFolder(folder) {
    const messages = await this.adapter().readChannel(folder.channelId);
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
    const t = this.engine._transfer({ kind: 'upload', folderId: folder.id, folderName: folder.isRoot ? 'TGDrive drive' : folder.name, relPath, size: size || 0, phase: 'receiving from Explorer' });
    return t;
  }
  transferProgress(t, progress, phase) {
    if (!t) return;
    if (phase) t.phase = phase;
    if (progress != null) t.progress = Math.max(0, Math.min(1, progress));
    this.engine.emit('transfers', this.engine.transfers);
  }
  failTransfer(t, message) { if (t && t.status === 'active') this.engine._finish(t, 'error', message); }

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

  async readFile(folder, entry, onProgress) {
    const check = validateParts(entry.parts.map((p) => ({ index: p.index, length: p.length })), entry.encrypted ? null : entry.size);
    if (!check.ok && entry.size > 0 && !entry.encrypted) throw new Error(`Can't read ${entry.relPath}: ${check.reason}.`);
    const buffers = [];
    for (const part of [...entry.parts].sort((a, b) => a.index - b.index)) buffers.push(await this.adapter().downloadPart(folder.channelId, part.messageId, onProgress));
    let buf = Buffer.concat(buffers);
    if (isEncrypted(buf)) {
      const pw = this.getEncryptionPassword();
      if (!pw) throw new Error('This file is encrypted. Enter the encryption password in Settings first.');
      buf = decryptBuffer(buf, pw);
    }
    // Empty files travel as one padded byte (Telegram won't take a
    // zero-byte document); the caption knows the real size.
    return entry.size != null && buf.length > entry.size ? buf.subarray(0, entry.size) : buf;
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
      this.engine._finish(t, 'done');
    } catch (e) { this.engine._finish(t, 'error', e.message); this.store.log('error', `Upload failed: ${relPath}`, e.message); throw e; }
    finally { for (const f of temps) fsp.unlink(f).catch(() => {}); }
    await this.loadFolder(folder);
    const saved = this.fileEntry(folder, relPath);
    if (!saved) {
      // Telegram accepted the bytes but the channel doesn't show the
      // file. Never tell rclone that copy succeeded.
      const msg = `Telegram took ${relPath} but it didn't appear in the channel afterwards. Sync, then copy it again if it's missing.`;
      this.engine._finish(t, 'error', msg); this.store.log('error', `Upload didn't stick: ${relPath}`, msg);
      throw new Error(msg);
    }
    this.store.log('upload', `Uploaded ${relPath} (${size} bytes)`, folder.isRoot ? 'TGDrive drive' : folder.name);
    return saved;
  }

  async deleteFile(folder, relPath) {
    const entry = this.fileEntry(folder, relPath);
    if (!entry) return false;
    if (!belongsInBin(entry) || isDisposableName(relPath)) await this.adapter().deleteMessages(folder.channelId, entry.parts.map((p) => p.messageId));
    else await this.engine.recycleRemote(folder, entry);   // Explorer deletes go to the Recycle Bin
    await this.loadFolder(folder);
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
    await this.adapter().deleteChannel(entry.channelId);
    this.store.data.removedFolders = this.store.data.removedFolders.filter((r) => String(r.channelId) !== String(channelId));
    this.store.data.bin = (this.store.data.bin || []).filter((b) => String(b.channelId) !== String(channelId));
    if (entry.folderId) {
      this.listings.delete(entry.folderId);
      delete this.store.data.virtualDirs[entry.folderId];
      delete this.store.data.manifests[entry.folderId];
    }
    this.store.log('folder', `Removed "${entry.name}" forever (Telegram channel deleted)`);
    this.store.save();
    await this.saveIndex().catch(() => {});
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
  async saveIndex({ force = false } = {}) {
    const now = Date.now();
    if (this._indexSaving) { this._indexDirty = true; return this._indexSaving; }
    if (!force && this._indexSavedAt && now - this._indexSavedAt < 15000) {
      this._indexDirty = true;
      if (!this._indexTimer) {
        this._indexTimer = setTimeout(() => { this._indexTimer = null; if (this._indexDirty) this.saveIndex({ force: true }).catch((e) => this.store.log('error', 'Could not save the index', e.message)); }, 15000 - (now - this._indexSavedAt));
        if (this._indexTimer.unref) this._indexTimer.unref();
      }
      return { revision: this.store.data.indexRevision || 0, deferred: true };
    }
    this._indexSaving = this._saveIndexNow().finally(() => {
      this._indexSaving = null;
      if (this._indexDirty) { this._indexDirty = false; this.saveIndex().catch(() => {}); }
    });
    return this._indexSaving;
  }
  async _saveIndexNow() {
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
    this._schedulePin(20000);
    return index;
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
    const idx = await adapter.ensureIndexChannel();
    const messages = await adapter.readChannel(idx.channelId);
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
      if (Array.isArray(remote.removedFolders)) this.store.data.removedFolders = remote.removedFolders;
      this.store.log('index', `Another computer saved index revision ${remote.revision}; refreshing`);
      await this.refresh();
      return { changed: true, revision: remote.revision };
    }
    return { changed: false, revision: this.store.data.indexRevision || 0 };
  }
}
module.exports = { DriveService, INDEX_MARKER, ROOT_ID };
