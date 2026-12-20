'use strict';
/** The whole copy path with a fake Telegram: WebDAV requests exactly
 *  as rclone sends them -> DriveService -> channel messages ->
 *  Transfers state. This is the test whose absence let MKCOL /Test/
 *  break every folder copy on a real machine. */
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
    channels, failUploads: false, pinError: null, pins: [], uploads: [],
    ch(id) { if (!channels.has(String(id))) channels.set(String(id), { title: String(id), msgs: [] }); return channels.get(String(id)); },
    async ensureIndexChannel() { const c = api.ch('999'); c.title = 'TGDrive'; return { channelId: '999', title: 'TGDrive' }; },
    async listPrivateChannels() { return [...channels].map(([id, c]) => ({ channelId: id, title: c.title, isIndex: id === '999' })); },
    async createPrivateChannel(title) { const id = String(nextCh++); api.ch(id).title = title; return { channelId: id, title }; },
    async renameChannel(id, title) { api.ch(id).title = title; },
    async readChannel(id) { return api.ch(id).msgs.slice(); },
    async uploadPart(id, abs, meta, onProgress) {
      if (api.failUploads) throw new Error('Telegram refused that action (403).');
      const data = fs.readFileSync(abs);
      if (onProgress) { onProgress(0.5); onProgress(1); }
      const m = { id: nextMsg++, caption: encodeCaption(meta), dateMs: Date.now(), document: { name: path.basename(abs), size: data.length }, data };
      api.ch(id).msgs.push(m); api.uploads.push({ channelId: String(id), name: m.document.name, meta });
      return { messageId: m.id };
    },
    async uploadRaw(id, abs, caption) {
      const data = fs.readFileSync(abs);
      const m = { id: nextMsg++, caption, dateMs: Date.now(), document: { name: path.basename(abs), size: data.length }, data };
      api.ch(id).msgs.push(m); return { messageId: m.id };
    },
    async downloadPart(id, msgId) { const m = api.ch(id).msgs.find((x) => x.id === msgId); if (!m) throw new Error('gone'); return m.data; },
    async sendMarker(id, meta) { const m = { id: nextMsg++, caption: encodeCaption(meta), dateMs: Date.now(), document: null }; api.ch(id).msgs.push(m); return { messageId: m.id }; },
    async deleteMessages(id, ids) { const c = api.ch(id); c.msgs = c.msgs.filter((m) => !ids.includes(m.id)); },
    async pinMessage(id, msgId) { if (api.pinError) throw api.pinError; api.pins.push({ id: String(id), msgId }); },
  };
  return api;
}

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgd-up-'));
  const store = new Store(dir);
  const telegram = fakeTelegram();
  const cacheDir = path.join(dir, 'cache'); fs.mkdirSync(cacheDir, { recursive: true });
  const engine = new SyncEngine({ store, getAdapter: () => telegram, cacheDir });
  const drive = new DriveService({ store, engine, getAdapter: () => telegram, cacheDir });
  const dav = new WebDavServer({ drive, store, cacheDir });
  const url = await dav.start(); t.after(() => dav.stop());
  const auth = { Authorization: 'Basic ' + Buffer.from(`tgdrive:${dav.password}`).toString('base64') };
  const req = (method, p, opts = {}) => fetch(url + p, { method, headers: { ...auth, ...(opts.headers || {}) }, body: opts.body });
  return { dir, store, telegram, engine, drive, dav, url, auth, req };
}

test("Safi's log, replayed: MKCOL /Test/ for an existing folder, then the copy", async (t) => {
  const { req, drive, engine, telegram, store } = await setup(t);
  await drive.createFolder('Test');
  // Exactly what rclone sent, trailing slash and all. It used to get
  // 500 "Unsafe path." and retry every two seconds forever.
  assert.equal((await req('MKCOL', 'Test/')).status, 201);
  assert.equal((await req('MKCOL', 'Test/')).status, 201); // retries stay harmless
  assert.equal((await req('MKCOL', 'Test/sub/')).status, 201);
  // A missing file must 404, not pose as a directory.
  assert.equal((await req('PROPFIND', 'Test/new.txt', { headers: { Depth: '0' } })).status, 404);
  const put = await req('PUT', 'Test/new.txt', { body: 'hello telegram' });
  assert.equal(put.status, 201);
  assert.equal(await (await req('GET', 'Test/new.txt')).text(), 'hello telegram');
  assert.equal(telegram.uploads.at(-1).name, 'new.txt'); // real name in the channel
  const tr = engine.transfers[0];
  assert.equal(tr.relPath, 'new.txt'); assert.equal(tr.status, 'done'); assert.equal(tr.progress, 1);
  assert.ok(store.data.activity.some((a) => /Copy started: new\.txt/.test(a.message)));
  assert.ok(store.data.activity.some((a) => /Uploaded new\.txt/.test(a.message)));
});

test('copying a whole folder, and a file straight onto the drive letter', async (t) => {
  const { req, engine, telegram } = await setup(t);
  // Explorer copies a folder that isn't there yet:
  assert.equal((await req('MKCOL', 'Photos/')).status, 201);
  assert.equal((await req('MKCOL', 'Photos//2026/')).status, 201); // double slash too
  assert.equal((await req('PUT', 'Photos/2026/a%20b.jpg', { body: Buffer.alloc(1000, 7) })).status, 201);
  assert.equal((await req('PUT', 'Photos/empty.txt', { body: '' })).status, 201);
  assert.equal((await (await req('GET', 'Photos/empty.txt')).arrayBuffer()).byteLength, 0);
  // And a file onto Z:\ itself, which used to 404:
  assert.equal((await req('PROPFIND', 'notes.txt', { headers: { Depth: '0' } })).status, 404);
  assert.equal((await req('PUT', 'notes.txt', { body: 'root file' })).status, 201);
  assert.equal(await (await req('GET', 'notes.txt')).text(), 'root file');
  const root = await (await req('PROPFIND', '', { headers: { Depth: '1' } })).text();
  assert.match(root, /Photos/); assert.match(root, /notes\.txt/);
  assert.ok(telegram.uploads.some((u) => u.channelId === '999' && u.name === 'notes.txt'));
  assert.ok(engine.transfers.filter((x) => x.status === 'done').length >= 3);
  // Delete the root file: Recycle Bin, and the listing lets it go.
  assert.equal((await req('DELETE', 'notes.txt')).status, 204);
  assert.equal((await req('GET', 'notes.txt')).status, 404);
});

test('an upload Telegram refuses surfaces everywhere, never as success', async (t) => {
  const { req, drive, engine, telegram, store } = await setup(t);
  await drive.createFolder('Test');
  telegram.failUploads = true;
  const put = await req('PUT', 'Test/nope.bin', { body: 'data' });
  assert.equal(put.status, 403);
  assert.equal(engine.transfers[0].status, 'error');
  assert.match(engine.transfers[0].error, /403/);
  assert.ok(store.data.activity.some((a) => a.type === 'error' && /Upload failed: nope\.bin/.test(a.message)));
  assert.equal((await req('PROPFIND', 'Test/nope.bin', { headers: { Depth: '0' } })).status, 404);
});

test('traversal stays rejected while normal WebDAV shapes pass', async (t) => {
  const { req, drive } = await setup(t);
  await drive.createFolder('Test');
  assert.equal((await req('PUT', 'Test/..%2Fevil.txt', { body: 'x' })).status, 400);
  assert.equal((await req('MKCOL', 'Test')).status, 201);
  assert.equal((await req('PROPFIND', 'Test/', { headers: { Depth: '1' } })).status, 207);
  assert.equal((await req('PROPFIND', 'Nope/', { headers: { Depth: '1' } })).status, 404);
});

test('index saves coalesce and a flood-wait pin is deferred, then done', async (t) => {
  const { drive, telegram, store } = await setup(t);
  await drive.saveIndex({ force: true });
  const rev = store.data.indexRevision;
  await drive.saveIndex(); await drive.saveIndex(); // seconds apart, like the log
  assert.equal(store.data.indexRevision, rev); // coalesced, not 23 -> 24 -> 25
  assert.ok(store.data.pendingIndexPin);
  telegram.pinError = new Error('A wait of 564 seconds is required (caused by messages.UpdatePinnedMessage)');
  const r = await drive.pinPendingIndex();
  assert.equal(r.waitSeconds, 564);
  assert.ok(store.data.pendingIndexPin.notBefore > Date.now());
  assert.ok(!store.data.activity.some((a) => a.type === 'error' && /pin/i.test(a.message))); // quiet, not an error
  // The wait passes (or TGDrive restarts and refresh calls this):
  telegram.pinError = null; store.data.pendingIndexPin.notBefore = 0;
  assert.equal((await drive.pinPendingIndex()).pinned, true);
  assert.equal(store.data.pendingIndexPin, null);
  assert.equal(telegram.pins.length, 1);
});
