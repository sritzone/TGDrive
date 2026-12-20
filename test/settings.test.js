'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { migrateSettings, DEFAULT_SETTINGS } = require('../src/main/store');
const { clampChunkBytes, planChunks, MAX_CHUNK_BYTES } = require('../src/core/chunking');

test('a new install starts with Windows and mounts', () => {
  const s = migrateSettings();
  assert.equal(s.startWithWindows, true);
  assert.equal(s.mountOnStartup, true);
  assert.equal(DEFAULT_SETTINGS.startWithWindows, true);
});

test('the version 2 migration turns Start with Windows on once', () => {
  // An existing install from the older build: saved off, no version.
  const migrated = migrateSettings({ startWithWindows: false, mountOnStartup: false });
  assert.equal(migrated.startWithWindows, true);
  assert.equal(migrated.mountOnStartup, false); // that choice wasn't the migration's to make
  assert.equal(migrated.settingsVersion, 2);
  // After the migration, the user's toggle is the user's again.
  const later = migrateSettings({ ...migrated, startWithWindows: false });
  assert.equal(later.startWithWindows, false);
});

test('always-on behaviour has no settings left to switch off', () => {
  const s = migrateSettings({ syncOnStart: false, closeToTray: false, minimizeToTray: false, preloadThumbnails: false });
  for (const field of ['syncOnStart', 'closeToTray', 'minimizeToTray', 'preloadThumbnails']) {
    assert.ok(!(field in s), `${field} should be gone`);
  }
});

test('the split size can never climb past 1.9 GB', () => {
  assert.equal(migrateSettings({ chunkBytes: 3900 * 1024 * 1024 }).chunkBytes, MAX_CHUNK_BYTES);
  assert.equal(clampChunkBytes(999 * 1024 ** 3), MAX_CHUNK_BYTES);
  const parts = planChunks(4 * 1024 ** 3, 3900 * 1024 * 1024);
  assert.ok(parts.every((p) => p.length <= MAX_CHUNK_BYTES));
  assert.equal(migrateSettings({ chunkBytes: 512 * 1024 * 1024 }).chunkBytes, 512 * 1024 * 1024);
});

test('a cache saved bigger than 5 GB comes back at 5 GB', () => {
  assert.equal(migrateSettings({ readCacheGB: 50 }).readCacheGB, 5);
  assert.equal(migrateSettings({ readCacheGB: 25 }).readCacheGB, 5);
  assert.equal(migrateSettings({ readCacheGB: 2 }).readCacheGB, 2);
  assert.equal(migrateSettings({ readCacheGB: 0.25 }).readCacheGB, 0.25);
  assert.equal(migrateSettings({}).readCacheGB, 1);
  // Even a stale renderer patch can't push it back up.
  const { rcloneArgs } = require('../src/main/driveMount');
  const args = rcloneArgs({ letter: 'Z:', settings: { uploadMode: 'cache', readCacheGB: 50 }, cacheDir: 'D:\\cache' });
  assert.equal(args[args.indexOf('--vfs-cache-max-size') + 1], '5G');
});
