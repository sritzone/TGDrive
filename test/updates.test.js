'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkForUpdates, compareVersions } = require('../src/main/updates');

const release = (tag, assets) => async () => ({
  status: 200, ok: true,
  json: async () => ({ tag_name: tag, name: `TGDrive ${tag}`, body: 'notes', html_url: 'https://example.test/release', published_at: '2026-12-21T00:00:00Z', assets }),
});
const asset = (name) => ({ name, browser_download_url: `https://example.test/${name}` });

test('version compare handles tags, bumps and short versions', () => {
  assert.equal(compareVersions('0.1.0', '0.1.1'), -1);   // patch
  assert.equal(compareVersions('0.1.0', '0.2.0'), -1);   // minor
  assert.equal(compareVersions('0.1.0', '1.0.0'), -1);   // major
  assert.equal(compareVersions('0.10.0', '0.9.0'), 1);   // numbers, not strings
  assert.equal(compareVersions('v0.1.0', '0.1'), 0);
});

test('an update link lands on the installer, not the portable', async () => {
  // GitHub lists assets in upload order; Portable first must not win.
  const r = await checkForUpdates('0.1.0', release('v0.1.1', [asset('TGDrive-Portable.exe'), asset('TGDrive-Setup.exe')]));
  assert.equal(r.status, 'update-available');
  assert.equal(r.latest, '0.1.1');
  assert.equal(r.url, 'https://example.test/TGDrive-Setup.exe');
});

test('same or older release means up to date; missing release stays quiet', async () => {
  assert.equal((await checkForUpdates('0.1.0', release('v0.1.0', [asset('TGDrive-Setup.exe')]))).status, 'up-to-date');
  assert.equal((await checkForUpdates('0.2.0', release('v0.1.0', []))).status, 'up-to-date');
  const none = await checkForUpdates('0.1.0', async () => ({ status: 404, ok: false }));
  assert.equal(none.status, 'no-releases');
});
