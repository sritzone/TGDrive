'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { belongsInBin, partitionBin, isDisposableName, safeRelPath } = require('../src/core/rules');
const { planChunks, validateParts, needsChunking } = require('../src/core/chunking');
const { diffSync } = require('../src/core/syncDiff');
const { encodeCaption, decodeCaption, foldChannel, encodeMachine, foldMachines } = require('../src/core/metadata');
const { encryptBuffer, decryptBuffer, isEncrypted } = require('../src/core/cryptoBox');
const { compareVersions } = require('../src/main/updates');
const { rcloneArgs } = require('../src/main/driveMount');

test('recycle bin keeps real files and drops junk', () => {
  assert.equal(belongsInBin({ relPath: 'a/report.pdf', size: 10 }), true);
  assert.equal(belongsInBin({ relPath: 'a/empty.txt', size: 0 }), false);
  assert.equal(belongsInBin({ relPath: '~$report.docx', size: 10 }), false);
  assert.equal(belongsInBin({ relPath: 'x.tmp', size: 10 }), false);
  assert.equal(belongsInBin({ relPath: 'desktop.ini', size: 10 }), false);
  assert.equal(isDisposableName('folder/Thumbs.db'), true);
});
test('bin expiry splits at 30 days', () => {
  const now = 100 * 86400000;
  const { keep, expired } = partitionBin([{ deletedAt: now - 29 * 86400000 }, { deletedAt: now - 30 * 86400000 }], now, 30);
  assert.equal(keep.length, 1); assert.equal(expired.length, 1);
});
test('paths cannot escape a folder', () => {
  assert.equal(safeRelPath('a\\b\\c.txt'), 'a/b/c.txt');
  assert.equal(safeRelPath('../secret'), null);
  assert.equal(safeRelPath('/a.txt'), 'a.txt');
});
test('chunking math covers a file exactly', () => {
  const MB = 1024 * 1024;
  assert.deepEqual(planChunks(0), [{ index: 0, offset: 0, length: 0 }]);
  const parts = planChunks(100 * MB, 32 * MB);
  assert.equal(parts.length, 4);
  assert.equal(validateParts(parts, 100 * MB).ok, true);
  assert.equal(validateParts(parts.slice(1), 100 * MB).ok, false);
  assert.equal(needsChunking(2000 * MB), true);
});
const f = (relPath, hash, mtimeMs = 1000, size = 10) => ({ relPath, hash, mtimeMs, size });
test('sync diff: new, changed, deleted here, conflict', () => {
  const previous = [f('same.txt','a'), f('edited.txt','a'), f('gone.txt','a'), f('both.txt','a')];
  const local = [f('same.txt','a'), f('edited.txt','b',2000), f('both.txt','b',2000), f('new.txt','a')];
  const remote = [f('same.txt','a'), f('edited.txt','a'), f('gone.txt','a'), f('both.txt','c',3000), f('from-phone.txt','a')];
  const d = diffSync({ local, remote, previous });
  assert.equal(d.unchanged, 1);
  assert.deepEqual(d.upload.map(x=>x.relPath), ['edited.txt','new.txt']);
  assert.deepEqual(d.download.map(x=>x.relPath), ['from-phone.txt']);
  assert.deepEqual(d.recycle.map(x=>x.relPath), ['gone.txt']); // bin, never a hard delete
  assert.equal(d.conflicts[0].action, 'keep-both');
  assert.match(d.conflicts[0].conflictPath, /conflict/);
});
test('download-only mode never deletes', () => {
  const d = diffSync({ local: [], remote: [f('a.txt','a')], previous: [f('a.txt','a')], direction: 'download' });
  assert.equal(d.recycle.length, 0); assert.equal(d.download.length, 1);
});
test('captions round-trip and channels fold to current state', () => {
  const meta = { relPath: 'docs/a.pdf', size: 5, mtimeMs: 123, hash: 'h', fileId: 'id1', version: 1 };
  assert.equal(decodeCaption(encodeCaption(meta)).relPath, 'docs/a.pdf');
  assert.equal(decodeCaption('a normal chat message'), null); // chats are never imported
  const msgs = [
    { id: 1, caption: encodeCaption(meta) },
    { id: 2, caption: 'hello from the phone' },
    { id: 3, caption: encodeCaption({ ...meta, version: 2, size: 9 }) },
  ];
  let s = foldChannel(msgs);
  assert.equal(s.active.length, 1); assert.equal(s.active[0].version, 2);
  s = foldChannel([...msgs, { id: 4, caption: encodeCaption({ ...meta, version: 2, tombstone: true, deletedAt: 999 }) }]);
  assert.equal(s.active.length, 0); assert.equal(s.binned.length, 1);
  s = foldChannel([...msgs, { id: 5, caption: encodeCaption({ ...meta, version: 2, forever: true }) }]);
  assert.equal(s.active.length + s.binned.length, 0);
});
test('multi-part files assemble and machines keep the latest heartbeat', () => {
  const base = { relPath: 'big.iso', size: 100, mtimeMs: 1, fileId: 'x', version: 1, partCount: 2 };
  const s = foldChannel([
    { id: 1, caption: encodeCaption({ ...base, partIndex: 0, partLength: 60 }) },
    { id: 2, caption: encodeCaption({ ...base, partIndex: 1, partLength: 40 }) },
  ]);
  assert.equal(s.active[0].complete, true);
  const m = foldMachines([
    { id: 1, message: encodeMachine({ id: 'm1', name: 'PC', os: 'Windows', lastSeen: 10 }) },
    { id: 2, message: encodeMachine({ id: 'm1', name: 'PC', os: 'Windows', lastSeen: 20 }) },
  ]);
  assert.equal(m.length, 1); assert.equal(m[0].lastSeen, 20);
});
test('encryption round-trips and rejects a wrong password', () => {
  const enc = encryptBuffer(Buffer.from('private contents'), 'correct horse');
  assert.equal(isEncrypted(enc), true);
  assert.equal(decryptBuffer(enc, 'correct horse').toString(), 'private contents');
  assert.throws(() => decryptBuffer(enc, 'wrong password'));
  assert.throws(() => encryptBuffer(Buffer.from('x'), 'short'));
});
test('versions and rclone flags', () => {
  assert.equal(compareVersions('0.1.0', '0.2.0'), -1);
  assert.equal(compareVersions('v1.0.0', '1.0.0'), 0);
  const direct = rcloneArgs({ letter: 'Z:', settings: { uploadMode: 'direct' }, cacheDir: 'C:\\cache' });
  assert.ok(direct.includes('minimal'));
  const cache = rcloneArgs({ letter: 'Z:', settings: { uploadMode: 'cache', readCacheGB: 5 }, cacheDir: 'C:\\cache' });
  assert.ok(cache.includes('full')); assert.ok(cache.includes('5G'));
  // A fixed local drive, never a network share: Explorer should put
  // TGDrive under Devices and drives, labelled plainly.
  for (const args of [direct, cache]) {
    assert.ok(!args.includes('--network-mode'));
    assert.equal(args[args.indexOf('--volname') + 1], 'TGDrive');
  }
});
