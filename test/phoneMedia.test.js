'use strict';
/** Safi's screenshots, 2026-12-21: a folder of 69 videos sent through
 *  Telegram itself showed as file-4, file-5 … in Explorer, then synced
 *  itself down to 0 files / 0 B, and This PC gave Z: no size at all. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { documentInfo, withTimeout } = require('../src/main/telegramAdapter');
const { mergeChannel, applyListing } = require('../src/core/listing');
const { mediaName, sanitizeName } = require('../src/core/mediaNames');
const { quotaFor, propfindXml, QUOTA_HEADROOM } = require('../src/main/webdav');
const { encodeCaption } = require('../src/core/metadata');
const { SyncEngine } = require('../src/main/syncEngine');
const { DriveService } = require('../src/main/driveService');

const DATE = Math.floor(new Date(2026, 11, 21, 7, 12).getTime() / 1000);
const videoMsg = (id, extra = {}) => ({ id, date: DATE, message: extra.caption || '',
  media: { document: { size: extra.size || 15000000, mimeType: extra.mime || 'video/mp4',
    attributes: extra.attributes || [{ className: 'DocumentAttributeVideo', duration: 60 }] } } });
const asRead = (m) => ({ id: m.id, caption: m.message || '', dateMs: m.date * 1000, document: documentInfo(m) });

test('naming: Telegram media becomes files Windows recognises', () => {
  assert.equal(documentInfo(videoMsg(4)).name, 'Video 2026-12-21 07.12.mp4');
  assert.equal(documentInfo(videoMsg(5, { mime: 'video/x-matroska' })).name.endsWith('.mkv'), true);
  assert.equal(documentInfo(videoMsg(6, { caption: 'Rickshaw race final' })).name, 'Rickshaw race final.mp4');
  // A long post is not a title, and a marker never is.
  assert.match(documentInfo(videoMsg(7, { caption: 'x'.repeat(200) })).name, /^Video /);
  assert.match(mediaName({ kind: 'video', caption: 'TGDRIVE1 {"p":1}', dateMs: DATE * 1000 }), /^Video /);
  // Real filenames win, paths and illegal characters don't survive.
  assert.equal(documentInfo(videoMsg(8, { attributes: [{ className: 'DocumentAttributeFilename', fileName: 'C:\\x\\movie:1.mkv' }] })).name, 'movie 1.mkv');
  assert.equal(documentInfo(videoMsg(9, { mime: 'application/pdf', attributes: [] })).name, 'File 2026-12-21 07.12.pdf');
  assert.equal(documentInfo({ id: 10, date: DATE, message: '', media: { document: { size: 5, mimeType: 'audio/mpeg',
    attributes: [{ className: 'DocumentAttributeAudio', title: 'Nodi', performer: 'Someone' }] } } }).name, 'Someone - Nodi.mp3');
  assert.equal(documentInfo({ id: 11, date: DATE, message: '', media: { document: { size: 5, mimeType: 'audio/ogg',
    attributes: [{ className: 'DocumentAttributeAudio', voice: true }] } } }).name, 'Voice message 2026-12-21 07.12.ogg');
  assert.equal(sanitizeName('CON.txt'), '_CON.txt');
  // No attributes, unknown mime: still a name, never file-<id>.
  assert.match(documentInfo(videoMsg(12, { mime: 'application/octet-stream', attributes: [] })).name, /^File .*\.bin$/);
});

test('naming: photo messages are photos, not an empty folder', () => {
  const info = documentInfo({ id: 3, date: DATE, message: '', media: { photo: { sizes: [{ size: 1000 }, { size: 240000 }, { bytes: Buffer.alloc(50) }] } } });
  assert.deepEqual(info, { name: 'Photo 2026-12-21 07.12.jpg', size: 240000, mimeType: 'image/jpeg', kind: 'photo' });
});

test('listing: collisions take the message id, the same way every time', () => {
  const msgs = [5, 4, 6].map((id) => asRead(videoMsg(id))); // same minute, same name
  const names = mergeChannel(msgs, '42').active.map((e) => e.relPath).sort();
  assert.deepEqual(names, ['Video 2026-12-21 07.12 (5).mp4', 'Video 2026-12-21 07.12 (6).mp4', 'Video 2026-12-21 07.12.mp4']);
  assert.deepEqual(mergeChannel(msgs, '42').active.map((e) => e.relPath).sort(), names);
});

test('listing: deleting a phone video sticks, and restoring does not duplicate it', () => {
  const phone = asRead(videoMsg(4));
  const tomb = { id: 90, dateMs: DATE * 1000, document: null,
    caption: encodeCaption({ relPath: phone.document.name, size: 15000000, mtimeMs: DATE * 1000, fileId: 'msg-42-4', version: 1, tombstone: true, deletedAt: 123 }) };
  let listing = mergeChannel([phone, tomb], '42');
  assert.equal(listing.active.length, 0); assert.equal(listing.binned.length, 1);
  // Restore re-uploads under the same file id; the original stays hidden.
  const restored = { id: 91, dateMs: DATE * 1000, document: { name: phone.document.name, size: 15000000 },
    caption: encodeCaption({ relPath: phone.document.name, size: 15000000, mtimeMs: DATE * 1000, fileId: 'msg-42-4', version: 2 }) };
  listing = mergeChannel([phone, tomb, restored], '42');
  assert.equal(listing.active.length, 1);
  const forever = { id: 92, dateMs: 1, document: null,
    caption: encodeCaption({ relPath: 'x.mp4', size: 1, mtimeMs: 1, fileId: 'msg-42-4', version: 1, forever: true }) };
  assert.equal(mergeChannel([phone, forever], '42').active.length, 0);
});

function fakeStore(dir) {
  return { file: path.join(dir, 'tgdrive.json'), settings: { driveMount: { letter: 'Z:' }, binRetentionDays: 30, chunkBytes: 1e9, encryption: {} },
    data: { folders: [], removedFolders: [], virtualDirs: {}, manifests: {}, bin: [], activity: [], indexRevision: 1 },
    log() {}, save() {}, folder(id) { return this.data.folders.find((f) => f.id === id) || (this.data.rootFolder?.id === id ? this.data.rootFolder : null); } };
}

test('regression: 69 phone videos keep their count and bytes after a sync', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgd-'));
  const messages = Array.from({ length: 69 }, (_, i) => asRead(videoMsg(i + 4, { size: 15000000 + i })));
  const bytes = messages.reduce((s, m) => s + m.document.size, 0);
  const store = fakeStore(dir);
  const folder = { id: 'f1', name: 'Videos', localPath: null, channelId: '42', fileCount: 0, totalBytes: 0 };
  store.data.folders.push(folder);
  const adapter = { readChannel: async () => messages };
  const engine = new SyncEngine({ store, getAdapter: () => adapter, cacheDir: dir });
  const drive = new DriveService({ store, engine, getAdapter: () => adapter, cacheDir: dir });
  await engine.syncFolder('f1', 'manual');
  assert.equal(folder.fileCount, 69); assert.equal(folder.totalBytes, bytes);
  assert.equal(drive.stats().files, 69); assert.equal(drive.stats().bytes, bytes);
  assert.equal(drive.listDir(folder).files.length, 69);
  assert.ok(drive.listDir(folder).files.every((f) => f.relPath.endsWith('.mp4')));
  assert.equal(drive.buildIndex().folders[0].fileCount, 69);
  // And a second sync can't talk it back down to zero either.
  await engine.syncFolder('f1', 'manual');
  assert.equal(folder.fileCount, 69);
});

test('cache: folders and counts are there before Telegram answers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgd-'));
  const messages = [asRead(videoMsg(4)), asRead(videoMsg(5))];
  let store = fakeStore(dir);
  store.data.folders.push({ id: 'f1', name: 'Videos', localPath: null, channelId: '42', fileCount: 0, totalBytes: 0 });
  const adapter = { readChannel: async () => messages };
  const engine = new SyncEngine({ store, getAdapter: () => adapter, cacheDir: dir });
  await new DriveService({ store, engine, getAdapter: () => adapter, cacheDir: dir }).loadFolder(store.data.folders[0]);
  // A fresh start with zeroed counts and no network at all.
  store = fakeStore(dir);
  store.data.folders.push({ id: 'f1', name: 'Videos', localPath: null, channelId: '42', fileCount: 0, totalBytes: 0 });
  const drive = new DriveService({ store, engine: null, getAdapter: () => { throw new Error('offline'); }, cacheDir: dir });
  assert.equal(drive.stats().files, 2);
  assert.equal(drive.listDir(store.data.folders[0]).files.length, 2);
});

test('refresh: folders load a few at a time, and progress is reported', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgd-'));
  const store = fakeStore(dir);
  let inFlight = 0, peak = 0; const seen = [];
  const adapter = {
    listPrivateChannels: async () => Array.from({ length: 9 }, (_, i) => ({ channelId: String(i), title: `F${i}` })),
    readChannel: async () => { inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 10)); inFlight--; return [asRead(videoMsg(4))]; },
    ensureIndexChannel: async () => ({ channelId: 'idx', title: 'TGDrive' }),
  };
  const drive = new DriveService({ store, engine: null, getAdapter: () => adapter, cacheDir: dir });
  drive.onLoading = () => seen.push(drive.loading && { ...drive.loading });
  await drive.refresh();
  assert.ok(peak > 1 && peak <= 3, `peak concurrency ${peak}`);
  assert.equal(store.data.folders.length, 9);
  assert.ok(seen.some((l) => l && l.phase === 'loading folders' && l.total === 9));
  assert.equal(drive.loading, null);
});

test('quota: real used bytes, honest headroom, in the root PROPFIND', () => {
  const q = quotaFor(1012.1 * 1024 * 1024);
  assert.equal(q.used, 1012.1 * 1024 * 1024);
  assert.equal(q.available, QUOTA_HEADROOM);
  assert.equal(quotaFor(0).available, QUOTA_HEADROOM); // an empty drive isn't a full one
  const xml = propfindXml([{ href: '/', name: 'TGDrive', isDir: true, quota: q },
    { href: '/a.mp4', name: 'a.mp4', isDir: false, size: 5 }]);
  assert.match(xml, new RegExp(`<D:quota-used-bytes>${q.used}</D:quota-used-bytes>`));
  assert.match(xml, new RegExp(`<D:quota-available-bytes>${QUOTA_HEADROOM}</D:quota-available-bytes>`));
  assert.match(xml, /<D:getcontenttype>video\/mp4<\/D:getcontenttype>/);
});

test('timeout: a silent Telegram becomes a sentence, not a hang', async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 20, 'connecting'), /didn't answer while connecting/);
  assert.equal(await withTimeout(Promise.resolve(7), 1000, 'x'), 7);
});
