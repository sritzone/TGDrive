'use strict';
/** Safi: "connection jeno onk smooth hoi... barbar jeno connection
 *  na chole jai." GramJS keeps itself alive; these tests pin down
 *  that TGDrive stops interrupting it, and that loading once really
 *  means once. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { ConnectionManager, channelUpdate } = require('../src/main/connection');
const { Store } = require('../src/main/store');
const { SyncEngine } = require('../src/main/syncEngine');
const { DriveService } = require('../src/main/driveService');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('connection: ten callers, one connect; a caller timing out cancels nothing', async () => {
  let calls = 0, release;
  const cm = new ConnectionManager({ connect: () => { calls++; return new Promise((r) => { release = r; }); } });
  const waits = Array.from({ length: 10 }, () => cm.wait(30));
  cm.start(); cm.start();
  assert.deepEqual(await Promise.all(waits), Array(10).fill(false)); // slow wifi
  assert.equal(calls, 1);
  release(); await sleep(0);
  assert.equal(cm.state, 'connected'); // the attempt nobody cancelled landed
  cm.stop();
});

test('connection: GramJS drop and recovery need no new client', async () => {
  let calls = 0; const seen = [];
  const cm = new ConnectionManager({ connect: async () => { calls++; }, onState: (s) => seen.push(s.state) });
  await cm.wait(100);
  cm.noteTransport(false);
  assert.equal(cm.state, 'reconnecting');
  cm.noteTransport(true); // the sender repaired itself
  assert.equal(cm.state, 'connected');
  assert.equal(calls, 1);
  assert.deepEqual(seen, ['connecting', 'connected', 'reconnecting', 'connected']);
  cm.stop();
});

test('connection: a real failure retries with backoff instead of dying', async () => {
  let calls = 0;
  const cm = new ConnectionManager({ connect: async () => { if (++calls < 3) throw new Error('DC switch failed'); }, retryDelays: [5, 5, 5] });
  assert.equal(await cm.wait(1000), true);
  assert.equal(calls, 3); cm.stop();
});

test('updates: only channel messages, deletes and edits marked honestly', () => {
  assert.deepEqual(channelUpdate({ className: 'UpdateNewChannelMessage', message: { peerId: { channelId: 42 } } }), { channelId: '42', kind: 'new' });
  assert.deepEqual(channelUpdate({ className: 'UpdateDeleteChannelMessages', channelId: 42 }), { channelId: '42', kind: 'delete' });
  assert.equal(channelUpdate({ className: 'UpdateNewMessage', message: { peerId: { userId: 1 } } }), null);
  assert.equal(channelUpdate({ className: 'UpdateUserTyping' }), null);
});

function fake() {
  const messages = [];
  const a = { messages, reads: [], scans: 0, offline: false, nextId: 1,
    add(name) { messages.push({ id: a.nextId++, caption: '', dateMs: Date.now(), document: { name, size: 10, mimeType: 'text/plain', kind: 'file' } }); },
    async scanChannels(opts = {}) { a.scans++; if (a.offline) throw new Error('No connection to Telegram.'); a.lastScanOpts = opts;
      const all = [{ channelId: '42', title: 'Work', className: 'Channel' }, { channelId: '999', title: 'TGDrive', className: 'Channel' }];
      return { complete: true, all, allIds: ['42','999'], private: all.map((c)=>({ ...c, isIndex: c.channelId==='999' })), own: [] }; },
    async ensureIndexChannel() { return { channelId: '999', title: 'TGDrive' }; },
    async readChannel(id, opts = {}) { a.reads.push({ id: String(id), ...opts });
      if (a.offline) throw new Error('No connection to Telegram.');
      const all = String(id) === '42' ? messages : [];
      return all.filter((m) => !opts.sinceId || m.id > opts.sinceId).map((m) => ({ ...m })); },
    async downloadRange() { throw new Error('unused'); },
  };
  return a;
}
function setup(adapter, dir) {
  dir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'tgd-conn-'));
  const store = new Store(dir);
  const engine = new SyncEngine({ store, getAdapter: () => adapter, cacheDir: path.join(dir, 'cache') });
  const drive = new DriveService({ store, engine, getAdapter: () => adapter, cacheDir: path.join(dir, 'cache') });
  return { dir, store, engine, drive };
}

test('load once: refresh, restart, and timer sync ask only for newer messages', async () => {
  const tg = fake(); tg.add('a.txt'); tg.add('b.txt');
  const one = setup(tg);
  await one.drive.refresh();
  assert.equal(one.store.data.folders[0].fileCount, 2);
  tg.reads.length = 0;
  await one.drive.refresh();
  assert.ok(tg.reads.filter((r)=>r.id==='42').every((r)=>r.sinceId===2));
  // A new process over the same disk cache: counts before network,
  // then the same cheap question, and only the new file arrives.
  tg.add('c.txt'); tg.reads.length = 0;
  const two = setup(tg, one.dir);
  assert.equal(two.store.data.folders[0].fileCount, 2);
  await two.drive.refresh();
  assert.equal(two.store.data.folders[0].fileCount, 3);
  assert.ok(tg.reads.filter((r)=>r.id==='42').every((r)=>r.sinceId===2));
});

test('deletions: incremental misses them by nature, reconcile catches them', async () => {
  const tg = fake(); tg.add('a.txt'); tg.add('b.txt');
  const { store, drive, engine } = setup(tg);
  await drive.refresh();
  tg.messages.splice(0, 1); // deleted in the Telegram app
  await drive.refresh();
  assert.equal(store.data.folders[0].fileCount, 2); // honest limit, visible in the test
  await engine.syncFolder(store.data.folders[0].id, 'manual'); // Sync now = full reconcile
  assert.equal(store.data.folders[0].fileCount, 1);
  // And an update event saying "delete" reconciles just that folder.
  tg.add('c.txt'); await drive.refresh(); assert.equal(store.data.folders[0].fileCount, 2);
  tg.messages.splice(0, 1);
  drive.noteChannelChanged('42', 'delete');
  await sleep(1700);
  assert.equal(store.data.folders[0].fileCount, 1);
});

test('disconnect: cached drive stays, refresh fails softly, recovery is incremental', async () => {
  const tg = fake(); tg.add('a.txt');
  const { store, drive } = setup(tg);
  await drive.refresh();
  tg.offline = true;
  await assert.rejects(drive.refresh({ forceScan: true }), /No connection/);
  assert.equal(store.data.folders.length, 1);
  assert.equal(drive.listDir(store.data.folders[0]).files.length, 1); // Explorer still served
  tg.offline = false; tg.add('b.txt'); tg.reads.length = 0;
  await drive.refresh();
  assert.equal(store.data.folders[0].fileCount, 2);
  assert.ok(tg.reads.filter((r)=>r.id==='42').every((r)=>r.sinceId===1)); // no world reload
});

test('updates for channels that are not ours do nothing at all', async () => {
  const tg = fake(); tg.add('a.txt');
  const { drive } = setup(tg);
  await drive.refresh(); tg.reads.length = 0;
  drive.noteChannelChanged('123456', 'new');
  await sleep(1700);
  assert.equal(tg.reads.length, 0);
});
