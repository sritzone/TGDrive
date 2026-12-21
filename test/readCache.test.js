'use strict';
/** 2026-12-21, Safi: "ato loading hoitese kno?" A folder of 69 videos
 *  crawled in Explorer because GET downloaded every file whole from
 *  Telegram before applying the Range, and rclone's 32M read chunk
 *  turned each thumbnail seek into a huge request on top of that.
 *  These tests count the bytes a fake Telegram actually sends, so
 *  "fast" stays a measurement rather than a hope. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { DriveService } = require('../src/main/driveService');
const { WebDavServer, parseRange } = require('../src/main/webdav');
const { rcloneArgs, rcloneErrorLines } = require('../src/main/driveMount');
const { encryptBuffer } = require('../src/core/cryptoBox');

const B = 1024; // tiny blocks, same logic, tests that run in milliseconds
const bytes = (n, seed = 0) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + seed) % 251));

function setup({ limitBytes = 10 * 1024 * 1024, password = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgd-read-'));
  const messages = new Map(); // messageId -> Buffer
  const adapter = {
    messages, rangeCalls: [], rangeBytes: 0, partCalls: 0, delay: 0, active: 0, peak: 0, failOnce: null,
    async downloadRange(channelId, messageId, start, length) {
      this.active++; this.peak = Math.max(this.peak, this.active);
      try {
        if (this.failOnce) { const e = this.failOnce; this.failOnce = null; throw e; }
        if (this.delay) await new Promise((r) => setTimeout(r, this.delay));
        this.rangeCalls.push({ messageId, start, length });
        this.rangeBytes += length;
        return messages.get(messageId).subarray(start, start + length);
      } finally { this.active--; }
    },
    async downloadPart(channelId, messageId) { this.partCalls++; return Buffer.from(messages.get(messageId)); },
  };
  const store = {
    file: path.join(dir, 'tgdrive.json'),
    settings: { cachePath: null, readCacheGB: 1, encryption: { enabled: false }, driveMount: { letter: 'Z:' } },
    data: { folders: [], removedFolders: [], virtualDirs: {}, manifests: {}, bin: [], rootFolder: null, forgottenChannels: [] },
    log: () => {}, save: () => {},
  };
  const drive = new DriveService({
    store, engine: null, getAdapter: () => adapter, cacheDir: path.join(dir, 'cache'),
    getEncryptionPassword: () => password,
    readCache: { blockSize: B, limitBytes, concurrency: 4 },
  });
  const folder = { id: 'f1', name: 'Videos', channelId: '123', createdAt: 1 };
  const add = (relPath, buf, { parts = null, version = 1, encrypted = false, size = null } = {}) => {
    let entry;
    if (parts) {
      // parts: [lengths...], laid end to end like a real split upload
      let offset = 0;
      const list = parts.map((length, index) => {
        const messageId = 1000 + messages.size;
        messages.set(messageId, buf.subarray(offset, offset + length));
        offset += length;
        return { index, messageId, length };
      });
      entry = { relPath, size: size != null ? size : buf.length, mtimeMs: 5, fileId: `id-${relPath}`, version, parts: list, encrypted };
    } else {
      const messageId = 1000 + messages.size;
      messages.set(messageId, buf);
      entry = { relPath, size: size != null ? size : buf.length, mtimeMs: 5, fileId: `id-${relPath}`, version,
        parts: [{ index: 0, messageId, length: buf.length }], encrypted };
    }
    return entry;
  };
  const read = async (entry, start, end) => {
    const pieces = [];
    for await (const c of drive.readRange(folder, entry, start, end)) pieces.push(c);
    return Buffer.concat(pieces);
  };
  return { dir, adapter, store, drive, folder, add, read };
}

test('a thumbnail-sized range fetches blocks, not the whole video', async () => {
  const { adapter, add, read } = setup();
  const video = bytes(500 * B); // stand-in for a 250 MB video
  const entry = add('Video 2024-11-05 23.38.mp4', video);
  // Explorer seeks: a little head, a little tail.
  assert.deepEqual(await read(entry, 0, 99), video.subarray(0, 100));
  assert.deepEqual(await read(entry, video.length - 100, video.length - 1), video.subarray(-100));
  assert.equal(adapter.partCalls, 0, 'no whole-part download anywhere');
  assert.equal(adapter.rangeBytes, 2 * B, 'two blocks left Telegram, not five hundred');
  // A mid-file frame costs its own block and nothing else.
  assert.deepEqual(await read(entry, 250 * B + 10, 250 * B + 19), video.subarray(250 * B + 10, 250 * B + 20));
  assert.equal(adapter.rangeBytes, 3 * B);
});

test('ranges cross part seams, and parseRange knows every shape rclone sends', async () => {
  const { adapter, add, read } = setup();
  const data = bytes(10 * B + 37);
  // Deliberately unaligned seam inside a block.
  const entry = add('big.mkv', data, { parts: [4 * B + 500, 6 * B - 500 + 37] });
  assert.deepEqual(await read(entry, 4 * B, 5 * B - 1), data.subarray(4 * B, 5 * B));
  assert.equal(adapter.rangeCalls.length, 2, 'one call to each side of the seam');
  assert.deepEqual(await read(entry, 0, data.length - 1), data, 'the whole file still assembles exactly');

  assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=900-', 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999 }, 'suffix means the tail');
  assert.deepEqual(parseRange('bytes=-5000', 1000), { start: 0, end: 999 });
  assert.deepEqual(parseRange('bytes=0-99999', 1000), { start: 0, end: 999 }, 'clamped, not refused');
  assert.deepEqual(parseRange('bytes=1000-', 1000), { unsatisfiable: true });
  assert.deepEqual(parseRange('bytes=0-1', 0), { unsatisfiable: true });
  assert.equal(parseRange('bytes=0-1,5-9', 1000), null, 'multi-range gets the whole file');
  assert.equal(parseRange('nonsense', 1000), null);
  assert.equal(parseRange(undefined, 1000), null);
});

test('the second open answers from disk; a changed version never does', async () => {
  const { adapter, add, read } = setup();
  const v1 = bytes(20 * B, 1);
  const entry = add('clip.mp4', v1);
  await read(entry, 0, 5 * B - 1);
  const sent = adapter.rangeBytes;
  assert.deepEqual(await read(entry, 0, 5 * B - 1), v1.subarray(0, 5 * B));
  assert.equal(adapter.rangeBytes, sent, 'cache hit: Telegram sent nothing');

  const v2 = bytes(20 * B, 2);
  const changed = { ...add('clip.mp4', v2, { version: 2 }), fileId: entry.fileId };
  assert.deepEqual(await read(changed, 0, 5 * B - 1), v2.subarray(0, 5 * B), 'new bytes, not stale ones');
  assert.ok(adapter.rangeBytes > sent, 'a new version is a miss by construction');
});

test('eviction respects the cap and keeps what was just used', async () => {
  const { drive, add, read } = setup({ limitBytes: 6 * B });
  const entries = [0, 1, 2].map((i) => add(`v${i}.mp4`, bytes(10 * B, i + 1)));
  for (const e of entries) await read(e, 0, 3 * B - 1); // 9 blocks wanted, room for 6
  const usage = await drive.readCache.usage();
  assert.ok(usage.bytes <= 6 * B, `cache holds ${usage.bytes}, cap is ${6 * B}`);
  const before = (await drive.readCache.usage()).blocks;
  assert.ok(before <= 6);
  // The most recent file is still there.
  const calls = [];
  const original = drive._fetchRange.bind(drive);
  drive._fetchRange = async (...a) => { calls.push(a); return original(...a); };
  await read(entries[2], 0, 3 * B - 1);
  assert.equal(calls.length, 0, 'recent blocks survive eviction');
});

test('sixty-nine thumbnails cannot stampede Telegram, or fetch one block twice', async () => {
  const { adapter, add, read, drive, folder } = setup();
  adapter.delay = 15;
  const entries = Array.from({ length: 69 }, (_, i) => add(`Video ${i}.mp4`, bytes(50 * B, i)));
  await Promise.all(entries.map((e) => read(e, 0, 99)));
  assert.ok(adapter.peak <= 4, `peak concurrency was ${adapter.peak}`);
  assert.equal(adapter.rangeBytes, 69 * B, 'one head block per video');

  // The same block, asked for ten times at once.
  adapter.rangeCalls = [];
  const fresh = add('fresh.mp4', bytes(50 * B, 9));
  await Promise.all(Array.from({ length: 10 }, () => drive._block(folder, fresh, 7)));
  assert.equal(adapter.rangeCalls.length, 1, 'identical reads coalesce');
});

test('a short flood wait earns one patient retry; encrypted files stay whole and off disk', async () => {
  const { adapter, add, read, dir } = setup({ password: 'correct horse' });
  const entry = add('patient.mp4', bytes(10 * B));
  adapter.failOnce = new Error('Telegram asked us to slow down. Try again in 0 seconds.');
  assert.equal((await read(entry, 0, B - 1)).length, B, 'the thumbnail arrives late, not as an error');

  const plain = Buffer.concat([Buffer.from('SAFI-SECRET-PLAINTEXT-'.repeat(40)), bytes(5 * B - 880, 3)]);
  const secret = add('random.tgd', encryptBuffer(plain, 'correct horse'), { encrypted: true, size: plain.length });
  secret.relPath = 'secret.mp4';
  const rangeCalls = adapter.rangeCalls.length;
  assert.deepEqual(await read(secret, 100, 199), plain.subarray(100, 200));
  assert.equal(adapter.rangeCalls.length, rangeCalls, 'GCM cannot decrypt a range; no range was attempted');
  assert.equal(adapter.partCalls, 1, 'the whole part, once');
  await read(secret, 0, B - 1);
  assert.equal(adapter.partCalls, 1, 'seeking again comes from memory');
  const cacheFiles = [];
  const walk = (d) => { if (!fs.existsSync(d)) return; for (const n of fs.readdirSync(d, { withFileTypes: true })) n.isDirectory() ? walk(path.join(d, n.name)) : cacheFiles.push(path.join(d, n.name)); };
  walk(path.join(dir, 'cache', 'read-cache'));
  for (const f of cacheFiles) assert.ok(!fs.readFileSync(f).includes(plain.subarray(0, 64)), 'plaintext never touches the disk cache');
});

test('WebDAV streams a 206 from blocks, and rclone asks in small chunks now', async (t) => {
  const { adapter, drive, folder, add, store, dir } = setup();
  const video = bytes(300 * B);
  const entry = add('clip.mp4', video);
  drive.listings.set(folder.id, { active: [entry], binned: [], loadedAt: Date.now() });
  store.data.folders = [folder];
  const dav = new WebDavServer({ drive, store, cacheDir: path.join(dir, 'cache') });
  const url = await dav.start(); t.after(() => dav.stop());
  const auth = { Authorization: 'Basic ' + Buffer.from(`tgdrive:${dav.password}`).toString('base64') };

  const tail = await fetch(`${url}Videos/clip.mp4`, { headers: { ...auth, Range: 'bytes=-100' } });
  assert.equal(tail.status, 206);
  assert.equal(tail.headers.get('content-range'), `bytes ${video.length - 100}-${video.length - 1}/${video.length}`);
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), video.subarray(-100));
  assert.equal(adapter.rangeBytes, B, 'the tail block only');

  assert.equal((await fetch(`${url}Videos/clip.mp4`, { headers: { ...auth, Range: `bytes=${video.length}-` } })).status, 416);
  const head = await fetch(`${url}Videos/clip.mp4`, { method: 'HEAD', headers: auth });
  assert.equal(head.headers.get('content-length'), String(video.length));
  assert.equal(adapter.rangeBytes, B, 'HEAD and 416 download nothing');

  const args = rcloneArgs({ letter: 'Z:', settings: { uploadMode: 'direct', readCacheGB: 1, parallelTransfers: 2 }, cacheDir: 'D:\\TGDrive' });
  assert.equal(args[args.indexOf('--vfs-read-chunk-size') + 1], '512k', 'a thumbnail seek is no longer a 32 MB request');
  assert.equal(args[args.indexOf('--vfs-read-chunk-size-limit') + 1], '32M', 'playback still ramps up');
  assert.ok(!args.includes('--links'), 'symlink behaviour was not changed to silence a log line');
});

test('the symlink line is filtered; real rclone errors still surface, one per line', () => {
  const stderr = [
    '2026/12/21 08:33:43 ERROR : symlinks not supported without the --links flag: /',
    '2026/12/21 08:33:44 NOTICE: mount is ready',
    '2026/12/21 08:34:01 ERROR : A/file.exe: Failed to copy: 500 Internal Server Error',
    '2026/12/21 08:34:02 FATAL: something real',
  ].join('\n');
  assert.deepEqual(rcloneErrorLines(stderr), [
    '2026/12/21 08:34:01 ERROR : A/file.exe: Failed to copy: 500 Internal Server Error',
    '2026/12/21 08:34:02 FATAL: something real',
  ]);
});
