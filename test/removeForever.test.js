'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store, LOG_LIMIT, migrateSettings } = require('../src/main/store');
const { DriveService } = require('../src/main/driveService');

function setup(deleteChannel) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-'));
  const store = new Store(dir);
  store.data.removedFolders = [{ channelId: '42', folderId: 'f1', name: 'Old', removedAt: 1 }];
  store.data.bin = [{ id: 'b1', channelId: '42' }, { id: 'b2', channelId: '7' }];
  store.data.virtualDirs = { f1: ['a'] };
  store.data.manifests = { f1: [{}] };
  const calls = [];
  const adapter = { deleteChannel: async (id) => { calls.push(['delete', id, store.data.removedFolders.length]); return deleteChannel(id); } };
  const drive = new DriveService({ store, engine: {}, getAdapter: () => adapter, cacheDir: dir });
  drive.listings.set('f1', { active: [] });
  drive.saveIndex = async () => { calls.push(['index']); };
  return { store, drive, calls };
}

test('remove forever deletes the channel first, then cleans everything local', async () => {
  const { store, drive, calls } = setup(async () => {});
  await drive.removeForever('42');
  assert.deepEqual(calls[0], ['delete', '42', 1]); // entry still there while Telegram is asked
  assert.equal(store.data.removedFolders.length, 0);
  assert.deepEqual(store.data.bin.map((b) => b.id), ['b2']);
  assert.ok(!('f1' in store.data.virtualDirs) && !('f1' in store.data.manifests));
  assert.ok(!drive.listings.has('f1'));
  assert.match(store.data.activity[0].message, /forever/);
  assert.ok(calls.some((c) => c[0] === 'index'));
});

test('if Telegram refuses, the removed entry stays and nothing local moves', async () => {
  const { store, drive } = setup(async () => { throw new Error('Telegram refused that action (403).'); });
  await assert.rejects(drive.removeForever('42'), /403/);
  assert.equal(store.data.removedFolders.length, 1); // refresh() can't rediscover it as a folder
  assert.equal(store.data.bin.length, 2);
  assert.ok('f1' in store.data.virtualDirs);
});

test('the log keeps the newest 200, on write and on load', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-'));
  const store = new Store(dir);
  store.data.activity = Array.from({ length: 900 }, (_, i) => ({ id: String(i), at: i, type: 'x', message: 'm' + i }));
  store.save();
  assert.equal(new Store(dir).data.activity.length, LOG_LIMIT); // existing installs shrink at once
  const s = new Store(dir);
  for (let i = 0; i < 50; i++) s.log('x', 'new' + i);
  assert.equal(s.data.activity.length, 200);
  assert.equal(s.data.activity[0].message, 'new49');
});

test('new installs start dark, a saved choice keeps itself', () => {
  assert.equal(migrateSettings().appearance, 'dark');
  assert.equal(migrateSettings({ appearance: 'light' }).appearance, 'light');
  assert.equal(migrateSettings({ appearance: 'system' }).appearance, 'system');
});
