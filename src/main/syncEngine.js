'use strict';
/** Sync engine: scan -> read channel -> diff -> transfer -> save manifest.
 *  Deletions never reach Telegram as deletions. They become tombstone
 *  messages plus a local Recycle Bin record, so a restore is always
 *  possible until the user (or the 30-day sweep) says "forever". */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { scanFolder, extractPart, writeDownloaded, hashFile } = require('./scanner');
const { diffSync } = require('../core/syncDiff');
const { foldMachines } = require('../core/metadata');
const { mergeChannel, applyListing } = require('../core/listing');
const { planChunks, validateParts } = require('../core/chunking');
const { belongsInBin, partitionBin } = require('../core/rules');
const { encryptBuffer, decryptBuffer, isEncrypted, randomRemoteName } = require('../core/cryptoBox');

class SyncEngine extends EventEmitter {
  constructor({ store, getAdapter, cacheDir, getEncryptionPassword }) {
    super();
    this.getEncryptionPassword = getEncryptionPassword || (() => null);
    this.store = store; this.getAdapter = getAdapter; this.cacheDir = cacheDir;
    this.running = new Map();      // folderId -> Promise
    this.transfers = [];           // recent + active, newest first
    fs.mkdirSync(cacheDir, { recursive: true });
  }
  _reveal(entries) {
    const pw = this.getEncryptionPassword();
    for (const e of entries || []) if (e.encPath && pw) { try { e.relPath = decryptBuffer(Buffer.from(e.encPath, 'base64'), pw).toString('utf8'); } catch { /* wrong password */ } }
    return entries;
  }
  /** Hand the listing to DriveService when there is one (drive,
   *  counts, cache together); counts alone when the engine runs bare. */
  _adopt(folder, listing) {
    if (this.onListing) return this.onListing(folder, listing);
    this._reveal(listing.active); this._reveal(listing.binned);
    this._mergeRemoteBin(folder, listing.binned);
    return applyListing(folder, listing);
  }
  adapter() {
    const a = this.getAdapter();
    if (!a) throw new Error('Sign in to Telegram first.');
    return a;
  }
  /** The drive owns channel state, so sync reads through it: timer
   *  syncs ask only for newer messages, a manual Sync now is the
   *  full reconcile that catches deletions and edits. */
  async _listing(folder, opts = {}) {
    if (this.loadFolderRemote) return this.loadFolderRemote(folder, opts);
    return this._adopt(folder, mergeChannel(await this.adapter().readChannel(folder.channelId), folder.channelId));
  }
  /** One row per file, however many times rclone or sync tries it.
   *  Safi's log showed the same installer three times — two of them
   *  green "done" for copies that had all failed — because every
   *  retry unshifted a fresh row. A retry now replaces the old row
   *  (a brand-new object, so a late callback from the attempt being
   *  replaced can't finish the new one) and carries the count. */
  _transfer(t) {
    const i = this.transfers.findIndex((x) => x.kind === t.kind && x.folderId === t.folderId && x.relPath === t.relPath);
    const old = i >= 0 ? this.transfers.splice(i, 1)[0] : null;
    t.id = crypto.randomUUID(); t.startedAt = Date.now(); t.progress = 0; t.status = 'active'; t.error = null;
    // Copying a file again after it succeeded is a new copy, not a
    // third attempt at an old failure.
    t.attempts = old && old.status !== 'done' ? (old.attempts || 1) + 1 : 1;
    this.transfers.unshift(t); this.transfers = this.transfers.slice(0, 100);
    this.emit('transfers', this.transfers);
    return t;
  }
  _finish(t, status, error) {
    if (!t || !this.transfers.includes(t)) return; // replaced by a retry
    if (t.status !== 'active' && t.status !== 'interrupted') return; // settled rows stay settled
    t.status = status; t.progress = status === 'done' ? 1 : t.progress; t.finishedAt = Date.now(); t.error = error || null;
    this.emit('transfers', this.transfers);
  }
  /** Nothing sits at 84% forever. When the drive goes away, copies
   *  that were riding on it say so; sync transfers, which don't need
   *  the mount, aren't touched. A copy that still lands afterwards
   *  can settle its own row honestly. */
  interruptTransfers(reason, source) {
    let changed = false;
    for (const t of this.transfers) {
      if (t.status === 'active' && (!source || t.source === source)) {
        t.status = 'interrupted'; t.error = reason; t.finishedAt = Date.now(); changed = true;
      }
    }
    if (changed) this.emit('transfers', this.transfers);
    return changed;
  }
  /** "Done" means the channel listing shows this exact version, not
   *  that Telegram accepted some bytes. An older version sitting at
   *  the same path doesn't count either. */
  _verifyUpload(pending, listing) {
    const { t, relPath, fileId, version } = pending;
    const saved = (listing.active || []).find((e) => e.relPath === relPath && String(e.fileId) === String(fileId) && Number(e.version) === Number(version));
    if (saved) { this._finish(t, 'done'); return saved; }
    const msg = `Telegram took ${relPath} but it didn't appear in the channel afterwards. Sync, then copy it again if it's missing.`;
    this._finish(t, 'error', msg);
    return null;
  }

  async addFolder(localPath, { name, direction = 'two-way' } = {}) {
    const abs = path.resolve(localPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error('That folder does not exist.');
    if (this.store.data.folders.some((f) => path.resolve(f.localPath) === abs)) throw new Error('That folder is already in TGDrive.');
    const label = name || path.basename(abs) || abs;
    const { channelId, title } = await this.adapter().createFolderChannel(label);
    const folder = { id: crypto.randomUUID(), name: label, localPath: abs, channelId, channelTitle: title, direction, paused: false, createdAt: Date.now(), lastSyncAt: null, lastError: null, fileCount: 0, totalBytes: 0 };
    this.store.data.folders.push(folder);
    this.store.data.manifests[folder.id] = [];
    this.store.log('folder', `Added folder "${label}"`, abs);
    this.store.save();
    return folder;
  }

  /** Link a folder that another computer already put on Telegram. */
  async linkExisting(localPath, channelId, title, direction = 'two-way') {
    const abs = path.resolve(localPath);
    await fsp.mkdir(abs, { recursive: true });
    const name = String(title || '').replace(/^TGDrive · /, '') || path.basename(abs);
    const folder = { id: crypto.randomUUID(), name, localPath: abs, channelId: String(channelId), channelTitle: title, direction, paused: false, createdAt: Date.now(), lastSyncAt: null, lastError: null, fileCount: 0, totalBytes: 0 };
    this.store.data.folders.push(folder); this.store.data.manifests[folder.id] = [];
    this.store.log('folder', `Linked existing folder "${name}"`, abs); this.store.save();
    return folder;
  }

  removeFolder(id) {
    const f = this.store.folder(id); if (!f) return;
    this.store.data.folders = this.store.data.folders.filter((x) => x.id !== id);
    delete this.store.data.manifests[id];
    // Deliberately leaves the Telegram channel and local files alone.
    this.store.log('folder', `Removed "${f.name}" from this computer (Telegram copy kept)`);
    this.store.save();
  }

  /** Every folder, and an honest report. This used to hand back raw
   *  Promise.allSettled results that the caller reduced to statuses
   *  and the UI reduced to "Sync finished." — so a sync where every
   *  channel read threw still looked like a success, which is exactly
   *  how a broken Telegram read hid for a whole round. */
  async syncAll(reason = 'manual') {
    const folders = this.store.data.folders.filter((f) => !f.paused);
    const settled = await Promise.allSettled(folders.map((f) => this.syncFolder(f.id, reason)));
    const report = { uploaded: 0, downloaded: 0, recycled: 0, conflicts: 0, refreshed: 0, folders: folders.length, errors: [] };
    settled.forEach((r, i) => {
      const name = folders[i].name;
      if (r.status === 'rejected') { report.errors.push(`${name}: ${r.reason?.message || r.reason}`); return; }
      const v = r.value || {};
      for (const k of ['uploaded','downloaded','recycled','conflicts','refreshed']) report[k] += v[k] || 0;
      for (const e of v.errors || []) report.errors.push(`${name}: ${e}`);
    });
    report.ok = !report.errors.length;
    this.store.log(report.ok ? 'sync' : 'error',
      report.ok ? `Sync finished: ${report.uploaded} up, ${report.downloaded} down across ${report.folders} folder(s)`
                : `Sync did not finish cleanly: ${report.errors.length} problem(s), ${report.uploaded} up, ${report.downloaded} down`,
      report.errors.join('\n') || null);
    return report;
  }

  syncFolder(id, reason = 'manual') {
    if (this.running.has(id)) return this.running.get(id);   // coalesce double clicks / timer overlap
    const job = this._syncFolder(id, reason).finally(() => { this.running.delete(id); this.emit('state'); });
    this.running.set(id, job); this.emit('state');
    return job;
  }

  async _syncFolder(id, reason) {
    const folder = this.store.folder(id);
    if (!folder) throw new Error('Folder not found.');
    if (folder.paused && reason !== 'manual') return { skipped: 'paused' };
    const adapter = this.adapter();
    const settings = this.store.settings;
    if (!folder.localPath) {
      // Drive-only folder: "sync" means re-read the channel so the drive
      // and the counts are current. The merge is the shared one — this
      // branch used to count only TGDrive-captioned files, which is how
      // a folder of 69 phone videos synced itself down to 0 files, 0 B.
      try {
        const fresh = reason === 'start' && this.getListing && this.getListing(folder.id);
        const listing = fresh && !fresh.cached && Date.now() - fresh.loadedAt < 120000
          ? fresh // refresh just read it; asking Telegram again helps nobody
          : await this._listing(folder, { full: reason === 'manual' });
        folder.lastSyncAt = Date.now(); folder.lastError = null; this.store.data.lastSyncAt = Date.now(); this.store.save();
        return { refreshed: listing.active.length, uploaded:0, downloaded:0, recycled:0, conflicts:0, errors:[] };
      } catch (e) {
        // No try here meant no lastError, no log line, and allSettled
        // quietly eating the only evidence. Never again.
        folder.lastError = e.message;
        this.store.log('error', `Sync failed for "${folder.name}"`, e.message); this.store.save();
        throw e;
      }
    }
    const previous = this.store.data.manifests[id] || [];
    const summary = { uploaded: 0, downloaded: 0, recycled: 0, conflicts: 0, errors: [] };
    const pendingUploads = []; // rows stay active until the listing proves them
    try {
      const [{ files: local, errors }, before] = await Promise.all([
        scanFolder(folder.localPath, { previous }),
        this._listing(folder, { full: reason === 'manual' }),
      ]);
      summary.errors.push(...errors.map((e) => `${e.path}: ${e.error}`));
      // Phone files are remote files too: a synced folder downloads
      // them, and the counts include them, exactly as the drive does.
      const { active: remote, binned } = before; this._reveal(remote); this._reveal(binned);
      this._mergeRemoteBin(folder, binned);
      const plan = diffSync({ local, remote, previous, direction: folder.direction, conflictPolicy: settings.conflictPolicy });
      this.store.log('sync', `Syncing "${folder.name}": ${local.length} file(s) here, ${remote.length} on Telegram — ${plan.upload.length} to upload, ${plan.download.length} to download, ${plan.recycle.length} to the Recycle Bin, ${plan.conflicts.length} conflict(s), ${plan.unchanged} unchanged`);

      for (const c of plan.conflicts) {
        summary.conflicts++;
        try {
          if (c.action === 'keep-both') {
            await this._download(folder, c.remote, c.conflictPath);
            pendingUploads.push({ ...(await this._upload(folder, c.local, c.remote)), counted: false });
            this.store.log('conflict', `Both sides changed ${c.relPath}; kept both copies`, c.conflictPath);
          } else if (c.action === 'upload') pendingUploads.push({ ...(await this._upload(folder, c.local, c.remote)), counted: false });
          else await this._download(folder, c.remote);
        } catch (e) { summary.errors.push(`${c.relPath}: ${e.message}`); }
      }
      for (const u of plan.upload) { try { pendingUploads.push({ ...(await this._upload(folder, u.local, u.remote)), counted: true }); } catch (e) { summary.errors.push(`${u.relPath}: ${e.message}`); } }
      for (const d of plan.download) { try { await this._download(folder, d.remote); summary.downloaded++; } catch (e) { summary.errors.push(`${d.relPath}: ${e.message}`); } }
      for (const r of plan.recycle) {
        try { await this.recycleRemote(folder, r.remote); summary.recycled++; }
        catch (e) { summary.errors.push(`${r.relPath}: ${e.message}`); }
      }

      // Rebuild the manifest from what's actually true now: a fresh scan
      // (cheap, hashes are cached) intersected with the channel state we
      // just created. Simpler and safer than patching entries by hand.
      // Nothing moved? Then the channel we already read is still the
      // truth, and reading it again is just a slower sync.
      const moved = plan.upload.length + plan.download.length + plan.recycle.length + plan.conflicts.length;
      const after = moved ? await this._listing(folder) : before; // uploads and tombstones are new messages
      this._reveal(after.active); this._reveal(after.binned);
      // Only now do upload rows earn "done", and only verified files
      // count as uploaded. A version the channel doesn't show is an
      // error in the report too, not a quiet green row.
      for (const pending of pendingUploads) {
        if (this._verifyUpload(pending, after)) { if (pending.counted) summary.uploaded++; }
        else summary.errors.push(`${pending.relPath}: ${pending.t.error}`);
      }
      pendingUploads.length = 0;
      const remoteByPath = new Map(after.active.map((e) => [e.relPath, e]));
      const { files: nowLocal } = await scanFolder(folder.localPath, { previous: [...previous, ...after.active] });
      const manifest = nowLocal.filter((l) => remoteByPath.has(l.relPath)).map((l) => {
        const r = remoteByPath.get(l.relPath);
        return { relPath: l.relPath, size: l.size, mtimeMs: l.mtimeMs, hash: l.hash, fileId: r.fileId, version: r.version };
      });
      // Download-only folders may hold remote files we chose not to fetch
      // yet; keep them known so they don't look brand new every time.
      this.store.data.manifests[id] = manifest; // counts came with the listing, above
      folder.lastSyncAt = Date.now(); folder.lastError = summary.errors[0] || null;
      this.store.data.lastSyncAt = Date.now();
      this.store.log('sync', `Synced "${folder.name}": ${summary.uploaded} up, ${summary.downloaded} down, ${summary.recycled} to Recycle Bin${summary.conflicts ? `, ${summary.conflicts} conflicts` : ''}`, summary.errors.join('\n') || null);
      this.store.save();
      return summary;
    } catch (e) {
      // The channel read that would have proved these uploads is the
      // thing that just failed, so none of them gets to say done.
      for (const pending of pendingUploads) this._finish(pending.t, 'error', e.message);
      folder.lastError = e.message; this.store.log('error', `Sync failed for "${folder.name}"`, e.message); this.store.save();
      throw e;
    }
  }

  async _upload(folder, local, remote) {
    const adapter = this.adapter();
    const t = this._transfer({ kind: 'upload', source: 'sync', folderId: folder.id, folderName: folder.name, relPath: local.relPath, size: local.size, phase: 'uploading to Telegram' });
    const temps = [];
    try {
      const pw = this.store.settings.encryption.enabled ? this.getEncryptionPassword() : null;
      if (this.store.settings.encryption.enabled && !pw) throw new Error('Encryption is on but no password is saved on this computer.');
      let source = local.absPath, remotePath = local.relPath, encPath = null;
      if (pw) { source = path.join(this.cacheDir, randomRemoteName()); await fsp.writeFile(source, encryptBuffer(await fsp.readFile(local.absPath), pw)); temps.push(source); remotePath = path.basename(source); encPath = encryptBuffer(Buffer.from(local.relPath,'utf8'), pw).toString('base64'); }
      const uploadSize = fs.statSync(source).size;
      const parts = planChunks(uploadSize, this.store.settings.chunkBytes);
      const meta = { relPath: remotePath, encrypted: !!pw, encPath, size: local.size, mtimeMs: local.mtimeMs, hash: local.hash, fileId: (remote && remote.fileId) || crypto.randomUUID(), version: ((remote && remote.version) || 0) + 1, partCount: parts.length };
      let sentBytes = 0;
      for (const part of parts) {
        let fileToSend = source;
        if (parts.length > 1) {
          fileToSend = path.join(this.cacheDir, `${meta.fileId}.part${part.index}`);
          await extractPart(source, part.offset, part.length, fileToSend);
          temps.push(fileToSend);
        }
        await adapter.uploadPart(folder.channelId, fileToSend, { ...meta, partIndex: part.index, partLength: part.length }, (p) => {
          t.progress = uploadSize ? (sentBytes + p * part.length) / uploadSize : 1;
          this.emit('transfers', this.transfers);
        });
        sentBytes += part.length;
      }
      // Bytes sent isn't done. The caller re-reads the channel and
      // _verifyUpload settles the row against that listing.
      t.progress = Math.min(t.progress || 0, 0.99); t.phase = 'checking Telegram'; this.emit('transfers', this.transfers);
      return { t, relPath: local.relPath, fileId: meta.fileId, version: meta.version };
    } catch (e) { this._finish(t, 'error', e.message); throw e; }
    finally { for (const f of temps) fsp.unlink(f).catch(() => {}); }
  }

  async _download(folder, remote, asRelPath) {
    const adapter = this.adapter();
    const relPath = asRelPath || remote.relPath;
    const check = validateParts(remote.parts.map((p) => ({ index: p.index, length: p.length })), remote.encrypted ? null : remote.size);
    if (!check.ok && remote.size > 0) throw new Error(`Can't download ${remote.relPath}: ${check.reason}.`);
    const t = this._transfer({ kind: 'download', source: 'sync', folderId: folder.id, folderName: folder.name, relPath, size: remote.size });
    try {
      const buffers = []; let got = 0;
      for (const part of [...remote.parts].sort((a, b) => a.index - b.index)) {
        const buf = await adapter.downloadPart(folder.channelId, part.messageId, (p) => {
          t.progress = remote.size ? (got + p * part.length) / remote.size : 1; this.emit('transfers', this.transfers);
        });
        buffers.push(buf); got += buf.length;
      }
      let joined = Buffer.concat(buffers);
      if (isEncrypted(joined)) { const pw=this.getEncryptionPassword(); if(!pw) throw new Error('This file is encrypted. Enter the encryption password in Settings first.'); joined = decryptBuffer(joined, pw); }
      buffers.length = 0; buffers.push(joined);
      const dest = path.join(folder.localPath, ...relPath.split('/'));
      await writeDownloaded(dest, buffers, remote.mtimeMs);
      if (remote.hash) {
        const actual = await hashFile(dest);
        if (actual !== remote.hash) throw new Error(`Downloaded ${relPath} but its checksum doesn't match. The file was kept; sync again to retry.`);
      }
      this._finish(t, 'done');
      return dest;
    } catch (e) { this._finish(t, 'error', e.message); throw e; }
  }

  // ---- Recycle Bin ----------------------------------------------------
  _mergeRemoteBin(folder, binned) {
    // Files another computer binned should show up here too.
    for (const b of binned) {
      const key = `${folder.id}:${b.fileId}:${b.version}`;
      if (!this.store.data.bin.some((x) => x.key === key) && belongsInBin(b)) {
        this.store.data.bin.push({ key, id: crypto.randomUUID(), folderId: folder.id, folderName: folder.name, channelId: folder.channelId, relPath: b.relPath, size: b.size, mtimeMs: b.mtimeMs, hash: b.hash, fileId: b.fileId, version: b.version, parts: b.parts, partCount: b.partCount, encrypted: !!b.encrypted, encPath: b.encPath || null, deletedAt: b.deletedAt || Date.now(), from: 'another-computer' });
      }
    }
  }

  async recycleRemote(folder, remote) {
    const adapter = this.adapter();
    if (!belongsInBin(remote)) {
      // Empty / lock / temp files: remove the Telegram copy outright.
      await adapter.deleteMessages(folder.channelId, (remote.parts || []).map((p) => p.messageId));
      return null;
    }
    const deletedAt = Date.now();
    await adapter.sendMarker(folder.channelId, { relPath: remote.relPath, size: remote.size, mtimeMs: remote.mtimeMs, hash: remote.hash, fileId: remote.fileId, version: remote.version, tombstone: true, deletedAt });
    const entry = { key: `${folder.id}:${remote.fileId}:${remote.version}`, id: crypto.randomUUID(), folderId: folder.id, folderName: folder.name, channelId: folder.channelId, relPath: remote.relPath, size: remote.size, mtimeMs: remote.mtimeMs, hash: remote.hash, fileId: remote.fileId, version: remote.version, parts: remote.parts, partCount: remote.partCount, encrypted: !!remote.encrypted, encPath: remote.encPath || null, deletedAt, from: os.hostname() };
    this.store.data.bin = this.store.data.bin.filter((x) => x.key !== entry.key);
    this.store.data.bin.unshift(entry);
    this.store.log('bin', `Moved ${remote.relPath} to the Recycle Bin`, folder.name);
    this.store.save();
    return entry;
  }

  async restoreBinEntry(id) {
    const e = this.store.data.bin.find((x) => x.id === id);
    if (!e) throw new Error('That Recycle Bin item is gone.');
    const folder = this.store.folder(e.folderId);
    if (!folder) throw new Error('The original folder is no longer in TGDrive on this computer. Add it again, then restore.');
    // A newer version marker isn't enough on its own: foldChannel revives
    // a file when a same-or-newer real part appears. Re-uploading would
    // waste bandwidth, so we download the kept parts, then let the next
    // sync publish it as a new version.
    if (!folder.localPath) {
      // Drive-only folder: fetch the kept parts and publish them again as
      // a fresh version, which clears the tombstone on every computer.
      const adapter = this.adapter(); const buffers = [];
      for (const part of [...e.parts].sort((a,b)=>a.index-b.index)) buffers.push(await adapter.downloadPart(folder.channelId, part.messageId));
      let buf = Buffer.concat(buffers);
      if (isEncrypted(buf)) { const pw=this.getEncryptionPassword(); if(!pw) throw new Error('This file is encrypted. Enter the encryption password in Settings first.'); buf = decryptBuffer(buf, pw); }
      const tmp = path.join(this.cacheDir, `restore-${crypto.randomUUID()}`);
      await fsp.writeFile(tmp, buf);
      let pending;
      try { pending = await this._upload(folder, { relPath: e.relPath, absPath: tmp, size: buf.length, mtimeMs: e.mtimeMs, hash: e.hash }, e); }
      finally { fsp.unlink(tmp).catch(()=>{}); }
      // Same rule as every upload: the listing proves it, and the bin
      // row only goes once the file is really back.
      let listing;
      try { listing = await this._listing(folder); }
      catch (err) { this._finish(pending.t, 'error', err.message); throw err; }
      if (!this._verifyUpload(pending, listing)) throw new Error(pending.t.error);
      this.store.data.bin = this.store.data.bin.filter((x) => x.id !== id);
      this.store.log('bin', `Restored ${e.relPath}`, folder.name); this.store.save();
      return { restored: e.relPath };
    }
    await this._download(folder, e);
    this.store.data.bin = this.store.data.bin.filter((x) => x.id !== id);
    // Drop it from the manifest so sync treats the restored copy as new
    // here and uploads a fresh version, clearing the tombstone everywhere.
    this.store.data.manifests[folder.id] = (this.store.data.manifests[folder.id] || []).filter((m) => m.relPath !== e.relPath);
    this.store.log('bin', `Restored ${e.relPath}`, folder.name); this.store.save();
    return this.syncFolder(folder.id, 'restore');
  }

  async deleteBinForever(id) {
    const e = this.store.data.bin.find((x) => x.id === id);
    if (!e) return;
    const adapter = this.adapter();
    await adapter.sendMarker(e.channelId, { relPath: e.relPath, size: e.size, mtimeMs: e.mtimeMs, fileId: e.fileId, version: e.version, forever: true });
    await adapter.deleteMessages(e.channelId, (e.parts || []).map((p) => p.messageId));
    if (this.onChannelDirty) this.onChannelDirty(e.channelId); // next read reconciles the deletion
    this.store.data.bin = this.store.data.bin.filter((x) => x.id !== id);
    this.store.log('bin', `Deleted ${e.relPath} forever`); this.store.save();
  }

  async emptyBin() {
    const ids = this.store.data.bin.map((e) => e.id);
    for (const id of ids) await this.deleteBinForever(id);
    return ids.length;
  }

  /** 30-day sweep (retention is a setting). Safe to call on every start. */
  async sweepBin() {
    const { expired } = partitionBin(this.store.data.bin, Date.now(), this.store.settings.binRetentionDays || 30);
    let n = 0;
    for (const e of expired) { try { await this.deleteBinForever(e.id); n++; } catch { /* offline: try again next start */ } }
    if (n) this.store.log('bin', `Auto-deleted ${n} Recycle Bin item(s) older than ${this.store.settings.binRetentionDays} days`);
    return n;
  }

  // ---- other computers -------------------------------------------------
  async heartbeat() {
    const machine = { id: this.store.data.machineId, name: os.hostname(), os: `${os.type()} ${os.release()}`, lastSeen: Date.now(), folders: this.store.data.folders.map((f) => ({ name: f.name, channelId: f.channelId })) };
    await this.adapter().heartbeat(machine);
    return machine;
  }
  async machines() {
    const msgs = await this.adapter().readIndex();
    return foldMachines(msgs).map((m) => ({ ...m, isThisComputer: m.id === this.store.data.machineId }));
  }
  async availableChannels() {
    const own = await this.adapter().listOwnChannels();
    const linked = new Set(this.store.data.folders.map((f) => String(f.channelId)));
    return own.filter((c) => !linked.has(c.channelId) && !/Index \(do not delete\)$/.test(c.title));
  }
}
module.exports = { SyncEngine };
