'use strict';
/** Safi's screenshot: TGDrive-Setup-0.1.0.exe three times in
 *  Transfers, two of them green "done", while the log showed every
 *  PUT failing with 500 and rclone retrying. Done used to be marked
 *  when Telegram took the bytes, before the channel re-read that
 *  threw; every retry stacked another row. These tests replay that
 *  shape — upload lands, confirming read fails, rclone retries. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { Store } = require('../src/main/store');
const { SyncEngine } = require('../src/main/syncEngine');
const { DriveService } = require('../src/main/driveService');
const { WebDavServer } = require('../src/main/webdav');
const { encodeCaption } = require('../src/core/metadata');

function fakeTelegram() {
  const channels = new Map(); let nextMsg = 1, nextCh = 100;
  const api = {
    channels, failUploads: false, failReads: false, uploads: [],
    ch(id) { if (!channels.has(String(id))) channels.set(String(id), { title: String(id), msgs: [] }); return channels.get(String(id)); },
    async ensureIndexChannel() { const c = api.ch('999'); c.title = 'TGDrive'; return { channelId: '999', title: 'TGDrive' }; },
    async listPrivateChannels() { return [...channels].map(([id, c]) => ({ channelId: id, title: c.title, isIndex: id === '999' })); },
    async createPrivateChannel(title) { const id = String(nextCh++); api.ch(id).title = title; return { channelId: id, title }; },
    async renameChannel(id, title) { api.ch(id).title = title; },
    async readChannel(id) { if (api.failReads) throw new Error('iterator.next is not a function'); return api.ch(id).msgs.slice(); },
    async uploadPart(id, abs, meta, onProgress) {
      if (api.failUploads) throw new Error('Telegram refused that action (403).');
      const data = fs.readFileSync(abs);
      if (onProgress) { onProgress(0.84); onProgress(1); }
      const m = { id: nextMsg++, caption: encodeCaption(meta), dateMs: Date.now(), document: { name: path.basename(abs), size: data.length }, data };
      api.ch(id).msgs.push(m); api.uploads.push({ channelId: String(id), meta });
      return { messageId: m.id };
    },
    async uploadRaw(id, abs, caption) { const m = { id: nextMsg++, caption, dateMs: Date.now(), document: { name: path.basename(abs), size: fs.statSync(abs).size }, data: fs.readFileSync(abs) }; api.ch(id).msgs.push(m); return { messageId: m.id }; },
    async downloadPart(id, msgId) { const m = api.ch(id).msgs.find((x) => x.id === msgId); if (!m) throw new Error('gone'); return m.data; },
    async sendMarker(id, meta) { const m = { id: nextMsg++, caption: encodeCaption(meta), dateMs: Date.now(), document: null }; api.ch(id).msgs.push(m); return { messageId: m.id }; },
    async deleteMessages(id, ids) { const c = api.ch(id); c.msgs = c.msgs.filter((m) => !ids.includes(m.id)); },
    async pinMessage() {},
  };
  return api;
}

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgd-tr-'));
  const store = new Store(dir);
  const telegram = fakeTelegram();
  const cacheDir = path.join(dir, 'cache'); fs.mkdirSync(cacheDir, { recursive: true });
  const engine = new SyncEngine({ store, getAdapter: () => telegram, cacheDir });
  const drive = new DriveService({ store, engine, getAdapter: () => telegram, cacheDir });
  const dav = new WebDavServer({ drive, store, cacheDir });
  const url = await dav.start(); t.after(() => dav.stop());
  const auth = { Authorization: 'Basic ' + Buffer.from(`tgdrive:${dav.password}`).toString('base64') };
  const req = (method, p, opts = {}) => fetch(url + p, { method, headers: { ...auth, ...(opts.headers || {}) }, body: opts.body });
  return { dir, store, telegram, engine, drive, dav, req };
}
const rows = (engine, rel) => engine.transfers.filter((x) => x.relPath === rel);

test('a PUT whose confirming read fails is failed, never done, and counts nothing', async (t) => {
  const { req, drive, engine, telegram, store } = await setup(t);
  const folder = await drive.createFolder('A');
  telegram.failReads = true; // bytes land, the channel read throws — Safi's log
  const put = await req('PUT', 'A/TGDrive-Setup-0.1.0.exe', { body: Buffer.alloc(5000, 3) });
  assert.equal(put.status, 500);
  assert.equal(rows(engine, 'TGDrive-Setup-0.1.0.exe').length, 1);
  assert.equal(engine.transfers[0].status, 'error');
  assert.match(engine.transfers[0].error, /iterator\.next/);
  assert.equal(folder.fileCount, 0); assert.equal(folder.totalBytes, 0);
  assert.equal(drive.stats().files, 0); assert.equal(drive.stats().bytes, 0);
  assert.ok(store.data.activity.some((a) => a.type === 'error' && /Upload failed/.test(a.message)));
});

test('rclone retries replace the row; success after failure is done once, counted once', async (t) => {
  const { req, drive, engine, telegram } = await setup(t);
  const folder = await drive.createFolder('A');
  telegram.failReads = true;
  for (let i = 0; i < 3; i++) assert.equal((await req('PUT', 'A/setup.exe', { body: Buffer.alloc(5000, 3) })).status, 500);
  assert.equal(rows(engine, 'setup.exe').length, 1); // not three rows
  assert.equal(engine.transfers[0].status, 'error');
  assert.equal(engine.transfers[0].attempts, 3);
  telegram.failReads = false;
  assert.equal((await req('PUT', 'A/setup.exe', { body: Buffer.alloc(5000, 3) })).status, 201);
  assert.equal(rows(engine, 'setup.exe').length, 1);
  assert.equal(engine.transfers[0].status, 'done');
  assert.equal(engine.transfers[0].progress, 1);
  assert.equal(engine.transfers[0].attempts, 4);
  assert.equal(folder.fileCount, 1); assert.equal(folder.totalBytes, 5000);
  assert.equal(drive.stats().files, 1);
  // Copying it again on purpose is a new copy, not attempt five.
  assert.equal((await req('PUT', 'A/setup.exe', { body: Buffer.alloc(6000, 4) })).status, 204);
  assert.equal(rows(engine, 'setup.exe').length, 1);
  assert.equal(engine.transfers[0].attempts, 1);
  assert.equal(folder.fileCount, 1); assert.equal(folder.totalBytes, 6000);
});

test('unmounting interrupts drive copies at 84%, sync transfers keep their own fate', async (t) => {
  const { drive, engine, dav } = await setup(t);
  const folder = await drive.createFolder('A');
  const put = drive.beginUploadTransfer(folder, 'setup.exe', 5000);
  drive.transferProgress(put, 0.84, 'uploading to Telegram');
  const sync = engine._transfer({ kind: 'download', source: 'sync', folderId: folder.id, folderName: 'A', relPath: 'video.mp4', size: 10 });
  dav.interruptTransfers('The drive was unmounted before this copy finished.');
  assert.equal(put.status, 'interrupted');
  assert.match(put.error, /unmounted/);
  assert.equal(sync.status, 'active'); // the mount wasn't carrying it
  // A copy that still lands after the unmount settles honestly.
  engine._finish(put, 'done');
  assert.equal(put.status, 'done');
  // And a replaced row can't be finished by its old attempt.
  const first = drive.beginUploadTransfer(folder, 'x.bin', 1);
  const retry = drive.beginUploadTransfer(folder, 'x.bin', 1);
  engine._finish(first, 'done');
  assert.equal(retry.status, 'active');
  assert.equal(rows(engine, 'x.bin').length, 1);
});
