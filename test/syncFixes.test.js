'use strict';
/** 2026-12-21, second report: "akhono file sync hoitese na, akhon
 *  kisui load nitese na." The cause was ours and it was total —
 *  collect() called .next() on a GramJS RequestIter, which doesn't
 *  have one, so every dialog scan and channel read threw, and sync
 *  reduced the wreckage to "Sync finished." These tests keep the
 *  real GramJS shape, a real folder on disk, and honest reports. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { collect } = require('../src/main/telegramAdapter');
const { encodeCaption } = require('../src/core/metadata');
const { Store } = require('../src/main/store');
const { SyncEngine } = require('../src/main/syncEngine');
const { DriveService } = require('../src/main/driveService');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tgd-fix-'));

test('collect: a GramJS RequestIter has no next(), and that is fine now', async () => {
  // The exact shape telegram@2.22.2 returns from iterMessages and
  // iterDialogs: buffer/index/left, [Symbol.asyncIterator], NO next.
  class RequestIter {
    constructor(items) { this.items = items; this.buffer = undefined; this.index = 0; this.left = items.length; }
    [Symbol.asyncIterator]() {
      this.index = 0;
      return { next: async () => this.index >= this.items.length
        ? { value: undefined, done: true }
        : { value: this.items[this.index++], done: false } };
    }
  }
  const iter = new RequestIter([1, 2, 3]);
  assert.equal(typeof iter.next, 'undefined'); // the trap, kept visible
  assert.deepEqual(await collect(iter, 1000, 'reading', (x) => x * 2), [2, 4, 6]);
  async function* gen() { yield 'a'; yield 'b'; }
  assert.deepEqual(await collect(gen(), 1000, 'reading', (x) => x), ['a', 'b']);
  await assert.rejects(collect({ buffer: [] }, 1000, 'reading', (x) => x), /cannot read/);
});

/** A Telegram that actually holds files: uploads become captioned
 *  messages, downloads return the bytes, markers and deletes stick. */
function fakeTelegram() {
  const channels = new Map(); // id -> {title, messages:[], nextId}
  const chan = (id, title = 'Folder') => channels.get(String(id)) || channels.set(String(id), { title, messages: [], nextId: 100 }).get(String(id));
  return {
    channels, chan,
    async scanChannels() {
      const all = [...channels].map(([id, c]) => ({ channelId: id, title: c.title, className: 'Channel' }));
      return { complete: true, all, allIds: all.map((c) => c.channelId),
        private: all.map((c) => ({ ...c, isIndex: c.channelId === '999' })), own: [] };
    },
    async ensureIndexChannel() { chan('999', 'TGDrive'); return { channelId: '999', title: 'TGDrive' }; },
    async readChannel(id) { return chan(id).messages.map((m) => ({ ...m })); },
    async uploadPart(id, abs, meta, onProgress) {
      const c = chan(id); const buf = fs.readFileSync(abs);
      const m = { id: c.nextId++, caption: encodeCaption(meta), dateMs: Date.now(),
        document: { name: path.basename(meta.relPath), size: buf.length, mimeType: 'application/octet-stream' }, _buf: buf };
      c.messages.push(m); if (onProgress) onProgress(1);
      return { messageId: m.id };
    },
    async uploadRaw(id, abs, caption) {
      const c = chan(id); const m = { id: c.nextId++, caption, dateMs: Date.now(), document: { name: 'index.json', size: fs.statSync(abs).size }, _buf: fs.readFileSync(abs) };
      c.messages.push(m); return { messageId: m.id };
    },
    async downloadPart(id, messageId) {
      const m = chan(id).messages.find((x) => x.id === messageId);
      if (!m) throw new Error('That file part is no longer on Telegram.');
      return Buffer.from(m._buf);
    },
    async sendMarker(id, meta) { const c = chan(id); const m = { id: c.nextId++, caption: encodeCaption(meta), dateMs: Date.now(), document: null }; c.messages.push(m); return { messageId: m.id }; },
    async deleteMessages(id, ids) { const c = chan(id); c.messages = c.messages.filter((m) => !ids.includes(m.id)); },
    async pinMessage() {},
  };
}
function setup(adapter) {
  const dir = tmp(); const store = new Store(dir);
  const engine = new SyncEngine({ store, getAdapter: () => adapter, cacheDir: path.join(dir, 'cache') });
  const drive = new DriveService({ store, engine, getAdapter: () => adapter, cacheDir: path.join(dir, 'cache') });
  return { dir, store, engine, drive };
}

test('sync: files really move both ways, then a second sync is a no-op', async () => {
  const tg = fakeTelegram(); tg.chan('42', 'Work'); tg.chan('999', 'TGDrive');
  // A video sent through Telegram itself: no TGDrive caption, no hash.
  const video = Buffer.from('fake mp4 bytes '.repeat(100));
  tg.chan('42').messages.push({ id: 4, caption: '', dateMs: 1766300000000,
    document: { name: 'Video 2026-12-21 07.12.mp4', size: video.length, mimeType: 'video/mp4', kind: 'video' }, _buf: video });
  const { dir, store, engine, drive } = setup(tg);
  const local = path.join(dir, 'Work'); fs.mkdirSync(local);
  fs.writeFileSync(path.join(local, 'notes.txt'), 'hello telegram');
  fs.mkdirSync(path.join(local, 'sub')); fs.writeFileSync(path.join(local, 'sub', 'a.bin'), Buffer.alloc(5000, 7));
  store.data.folders.push({ id: 'f1', name: 'Work', localPath: local, channelId: '42', direction: 'two-way', paused: false, fileCount: 0, totalBytes: 0 });

  let report = await engine.syncAll('manual');
  assert.equal(report.ok, true, report.errors.join('\n'));
  assert.equal(report.uploaded, 2); assert.equal(report.downloaded, 1);
  assert.ok(fs.readFileSync(path.join(local, 'Video 2026-12-21 07.12.mp4')).equals(video));
  assert.equal(drive.stats().files, 3);
  assert.ok(store.data.activity.some((a) => /2 to upload, 1 to download/.test(a.message)), 'the Log shows the plan');

  report = await engine.syncAll('manual');
  assert.deepEqual([report.ok, report.uploaded, report.downloaded, report.recycled, report.conflicts], [true, 0, 0, 0, 0]);

  // A local deletion bins the Telegram copy; it doesn't resurrect.
  fs.unlinkSync(path.join(local, 'notes.txt'));
  report = await engine.syncAll('manual');
  assert.equal(report.recycled, 1); assert.equal(store.data.bin.length, 1);
  report = await engine.syncAll('manual');
  assert.deepEqual([report.uploaded, report.downloaded], [0, 0]);
  assert.ok(!fs.existsSync(path.join(local, 'notes.txt')));
});

test('sync: a broken Telegram read is a reported failure, never "finished"', async () => {
  const adapter = { readChannel: async () => { throw new TypeError('iterator.next is not a function'); },
    scanChannels: async () => { throw new TypeError('iterator.next is not a function'); } };
  const { dir, store, engine } = setup(adapter);
  const local = path.join(dir, 'L'); fs.mkdirSync(local); fs.writeFileSync(path.join(local, 'x.txt'), 'x');
  store.data.folders.push(
    { id: 'f1', name: 'Local', localPath: local, channelId: '1', direction: 'two-way' },
    { id: 'f2', name: 'DriveOnly', localPath: null, channelId: '2' });
  const report = await engine.syncAll('manual');
  assert.equal(report.ok, false);
  assert.equal(report.errors.length, 2); // both branches, drive-only included
  assert.match(report.errors[0], /Local: iterator\.next/);
  assert.ok(store.data.folders.every((f) => f.lastError));
  assert.ok(store.data.activity.some((a) => a.type === 'error' && /did not finish cleanly/.test(a.message)));
});

test('refresh: deleted in Telegram means gone here; a failed scan deletes nothing', async () => {
  const tg = fakeTelegram(); tg.chan('42', 'Keep'); tg.chan('999', 'TGDrive');
  const { store, drive } = setup(tg);
  store.data.folders.push(
    { id: 'f1', name: 'Keep', channelId: '42', localPath: null, fileCount: 0, totalBytes: 0 },
    { id: 'f2', name: 'Gone', channelId: '77', localPath: null, fileCount: 5, totalBytes: 9 });
  store.data.removedFolders = [{ channelId: '78', folderId: 'f3', name: 'GoneRemoved', removedAt: 1 }];
  store.data.bin = [{ id: 'b1', channelId: '77' }, { id: 'b2', channelId: '42' }];
  store.data.virtualDirs = { f2: ['x'] }; store.data.manifests = { f2: [{}] };
  await drive.refresh();
  assert.deepEqual(store.data.folders.map((f) => f.name), ['Keep']);
  assert.equal(store.data.removedFolders.length, 0);
  assert.deepEqual(store.data.bin.map((b) => b.id), ['b2']);
  assert.ok(!('f2' in store.data.virtualDirs) && !('f2' in store.data.manifests));
  assert.ok(store.data.activity.some((a) => /"Gone" was deleted in Telegram/.test(a.message)));

  // Now Telegram stops answering: everything stays, with a visible error.
  tg.scanChannels = async () => { throw new Error("Telegram didn't answer while listing your channels (30s)."); };
  await assert.rejects(drive.refresh(), /didn't answer/);
  assert.deepEqual(store.data.folders.map((f) => f.name), ['Keep']);
  assert.match(drive.loadError, /didn't answer/);

  // An empty answer for an account with folders is broken, not proof.
  tg.scanChannels = async () => ({ complete: true, all: [], allIds: [], private: [], own: [] });
  tg.ensureIndexChannel = async () => ({ channelId: '999', title: 'TGDrive' });
  await drive.refresh().catch(() => {});
  assert.deepEqual(store.data.folders.map((f) => f.name), ['Keep']);
});

test('refresh: a channel made public is kept with an explanation, not deleted', async () => {
  const tg = fakeTelegram(); tg.chan('999', 'TGDrive');
  tg.scanChannels = async () => ({ complete: true, allIds: ['42', '999'],
    private: [{ channelId: '999', title: 'TGDrive', isIndex: true }], all: [], own: [] });
  const { store, drive } = setup(tg);
  store.data.folders.push({ id: 'f1', name: 'NowPublic', channelId: '42', localPath: null, fileCount: 3, totalBytes: 10 });
  await drive.refresh();
  assert.equal(store.data.folders.length, 1);
  assert.match(store.data.folders[0].lastError, /public/);
});

test('cache: old bare shape loads, corrupt entries drop one by one', async () => {
  const tg = fakeTelegram();
  const dir = tmp(); let store = new Store(dir);
  store.data.folders.push({ id: 'f1', name: 'V', channelId: '42', localPath: null, fileCount: 0, totalBytes: 0 });
  store.save();
  fs.writeFileSync(path.join(dir, 'listings-cache.json'), JSON.stringify({
    f1: { active: [{ relPath: 'a.mp4', size: 10, parts: [{ index: 0, messageId: 1, length: 10 }] }, { nope: true }, null], binned: 'junk' },
    ghost: { active: [] } }));
  store = new Store(dir);
  const drive = new DriveService({ store, engine: null, getAdapter: () => tg, cacheDir: dir });
  assert.equal(drive.stats().files, 1);
  fs.writeFileSync(path.join(dir, 'listings-cache.json'), '{torn');
  assert.equal(new DriveService({ store: new Store(dir), engine: null, getAdapter: () => tg, cacheDir: dir }).stats().folders, 1);
});

test('index button: force + pin now, and the answer says which happened', async () => {
  const tg = fakeTelegram(); tg.chan('999', 'TGDrive');
  const { drive } = setup(tg);
  let r = await drive.saveIndex({ force: true, pinNow: true });
  assert.deepEqual([r.saved, r.pinned], [true, true]);
  // Seconds later, where the old button silently deferred the save.
  r = await drive.saveIndex({ force: true, pinNow: true });
  assert.equal(r.pinned, true); assert.ok(r.revision > 1);
  tg.pinMessage = async () => { throw new Error('Telegram asked us to slow down. Try again in 564 seconds.'); };
  r = await drive.saveIndex({ force: true, pinNow: true });
  assert.deepEqual([r.saved, r.pinned, r.pinWaitSeconds], [true, false, 564]);
});

test('forget forever: refusal offers a tombstone, and no index can resurrect it', async () => {
  const tg = fakeTelegram(); tg.chan('42', 'NotMine'); tg.chan('999', 'TGDrive');
  tg.deleteChannel = async () => { const e = new Error('Telegram will only let the channel owner delete it, and this account is not the owner.'); e.code = 'CHAT_ADMIN_REQUIRED'; e.permanent = true; throw e; };
  const { store, drive } = setup(tg);
  store.data.removedFolders = [{ channelId: '42', folderId: 'f1', name: 'NotMine', removedAt: 1 }];
  const refused = await drive.removeForever('42');
  assert.equal(refused.refused, true);
  assert.equal(store.data.removedFolders.length, 1); // nothing moves until Safi chooses
  await drive.forgetForever('42');
  assert.equal(store.data.removedFolders.length, 0);
  assert.equal(drive.buildIndex().forgottenChannels.length, 1);
  await drive.refresh(); // channel still exists in Telegram…
  assert.equal(store.data.folders.length, 0); // …and never comes back

  // Another computer's newer index still listing it can't revive it,
  // and its tombstone for a different channel applies here too.
  tg.chan('55', 'Other');
  drive.readRemoteIndex = async () => ({ revision: 99,
    removedFolders: [{ channelId: '42', name: 'NotMine', removedAt: 1 }],
    forgottenChannels: [{ channelId: '55', name: 'Other', at: 1 }] });
  await drive.checkForChanges();
  assert.deepEqual(store.data.folders, []);
  assert.deepEqual(store.data.removedFolders, []);
  assert.equal(store.data.forgottenChannels.length, 2);
});
