'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { checkForUpdates, compareVersions, pickAssets, detectInstallKind,
  shouldPromptUpdate, verifyDownload, downloadAsset, DISMISS_GAP_MS } = require('../src/main/updates');

const DL = 'https://github.com/sritzone/TGDrive/releases/download';
const asset = (name, extra = {}) => ({ name, size: 1000, browser_download_url: `${DL}/v0.1.1/${name}`, ...extra });
const release = (tag, assets, extra = {}) => async () => ({
  status: 200, ok: true,
  json: async () => ({ tag_name: tag, name: `TGDrive ${tag}`, body: 'notes',
    html_url: `https://github.com/sritzone/TGDrive/releases/tag/${tag}`,
    published_at: '2026-12-21T00:00:00Z', assets, ...extra }),
});

test('version compare handles tags, bumps and short versions', () => {
  assert.equal(compareVersions('0.1.0', '0.1.1'), -1);   // patch
  assert.equal(compareVersions('0.1.0', '0.2.0'), -1);   // minor
  assert.equal(compareVersions('0.1.0', '1.0.0'), -1);   // major
  assert.equal(compareVersions('0.10.0', '0.9.0'), 1);   // numbers, not strings
  assert.equal(compareVersions('v0.1.0', '0.1'), 0);
  assert.equal(compareVersions('0.2.0-beta', '0.2.0'), -1); // a prerelease is older than its release
  assert.equal(compareVersions('0.1.0', '0.1.0.1'), -1);
  assert.equal(compareVersions('junk', '0.0.0'), 0);        // malformed tags don't crash startup
  assert.equal(compareVersions('', '0.1.0'), -1);
});

test('a release offers exactly its own Setup and Portable', async () => {
  // GitHub lists assets in upload order; order must not matter.
  const r = await checkForUpdates('0.1.0', release('v0.1.1',
    [asset('TGDrive-Portable-0.1.1.exe'), asset('TGDrive-Setup-0.1.1.exe'), asset('notes.txt')]));
  assert.equal(r.status, 'update-available');
  assert.equal(r.latest, '0.1.1');
  assert.equal(r.assets.setup.name, 'TGDrive-Setup-0.1.1.exe');
  assert.equal(r.assets.portable.name, 'TGDrive-Portable-0.1.1.exe');
  assert.match(r.releaseUrl, /releases\/tag\/v0\.1\.1$/);
});

test('wrong, renamed, or foreign files are never picked', () => {
  const junk = [
    asset('TGDrive-Setup-0.1.0.exe'),                                  // last version's installer
    asset('TGDrive-Setup.exe'),                                        // unversioned
    asset('TGDrive-Setup-0.1.1.exe', { browser_download_url: 'http://github.com/sritzone/TGDrive/releases/download/v0.1.1/TGDrive-Setup-0.1.1.exe' }),
    asset('TGDrive-Portable-0.1.1.exe', { browser_download_url: 'https://evil.example/TGDrive-Portable-0.1.1.exe' }),
    asset('TGDrive-Setup-0.1.1.exe.blockmap'),
  ];
  assert.deepEqual(pickAssets(junk, '0.1.1'), { setup: null, portable: null });
  // No size means nothing to verify against, so nothing to run.
  assert.equal(pickAssets([asset('TGDrive-Setup-0.1.1.exe', { size: 0 })], '0.1.1').setup, null);
  // A sha256 rides along when GitHub sends one; junk digests don't.
  const hex = 'a'.repeat(64);
  assert.equal(pickAssets([asset('TGDrive-Setup-0.1.1.exe', { digest: `sha256:${hex}` })], '0.1.1').setup.sha256, hex);
  assert.equal(pickAssets([asset('TGDrive-Setup-0.1.1.exe', { digest: 'md5:nope' })], '0.1.1').setup.sha256, null);
});

test('same or older release means up to date; missing release stays quiet', async () => {
  assert.equal((await checkForUpdates('0.1.0', release('v0.1.0', [asset('TGDrive-Setup-0.1.0.exe')]))).status, 'up-to-date');
  assert.equal((await checkForUpdates('0.2.0', release('v0.1.0', []))).status, 'up-to-date');
  const none = await checkForUpdates('0.1.0', async () => ({ status: 404, ok: false }));
  assert.equal(none.status, 'no-releases');
  const offline = await checkForUpdates('0.1.0', async () => { throw new TypeError('fetch failed'); });
  assert.equal(offline.status, 'unavailable');
});

test('"Later" buys a day, and a newer version always speaks', () => {
  const info = { status: 'update-available', latest: '0.1.1' };
  const now = 1_000_000_000_000;
  assert.equal(shouldPromptUpdate(info, { now }), true);
  assert.equal(shouldPromptUpdate(info, { now, sessionPrompted: ['0.1.1'] }), false); // once per session
  assert.equal(shouldPromptUpdate(info, { now, dismissed: { version: '0.1.1', at: now - 1000 } }), false);
  assert.equal(shouldPromptUpdate(info, { now, dismissed: { version: '0.1.1', at: now - DISMISS_GAP_MS - 1 } }), true);
  // They put off 0.1.1 an hour ago; 0.1.2 is a different question.
  assert.equal(shouldPromptUpdate({ status: 'update-available', latest: '0.1.2' },
    { now, dismissed: { version: '0.1.1', at: now - 3600000 } }), true);
  assert.equal(shouldPromptUpdate({ status: 'up-to-date' }, { now }), false);
  assert.equal(shouldPromptUpdate({ status: 'unavailable' }, { now }), false); // offline is silent
});

test('this copy knows whether it can update itself', () => {
  assert.equal(detectInstallKind({ isPackaged: false, platform: 'win32', env: {} }), 'dev');
  assert.equal(detectInstallKind({ isPackaged: true, platform: 'linux', env: {} }), 'dev');
  assert.equal(detectInstallKind({ isPackaged: true, platform: 'win32', env: {} }), 'installed');
  assert.equal(detectInstallKind({ isPackaged: true, platform: 'win32', env: { PORTABLE_EXECUTABLE_DIR: 'D:\\Apps' } }), 'portable');
  assert.equal(detectInstallKind({ isPackaged: true, platform: 'win32', env: { PORTABLE_EXECUTABLE_FILE: 'D:\\Apps\\TGDrive.exe' } }), 'portable');
});

test('verification: size always, sha256 when GitHub offered one', () => {
  const a = { size: 10, sha256: 'b'.repeat(64) };
  assert.equal(verifyDownload(a, { size: 10, sha256: 'b'.repeat(64) }).ok, true);
  assert.equal(verifyDownload(a, { size: 9, sha256: 'b'.repeat(64) }).ok, false);
  assert.equal(verifyDownload(a, { size: 10, sha256: 'c'.repeat(64) }).ok, false);
  assert.equal(verifyDownload({ size: 10, sha256: null }, { size: 10 }).ok, true);
});

test('a download only gets its real name after it verifies', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-upd-'));
  const bytes = Buffer.from('MZ pretend installer bytes'.repeat(50));
  const a = { name: 'TGDrive-Setup-0.1.1.exe', url: `${DL}/v0.1.1/TGDrive-Setup-0.1.1.exe`,
    size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  const serve = (body) => async () => new Response(body, { status: 200 });

  const seen = [];
  const r = await downloadAsset(a, dir, { fetchImpl: serve(bytes), onProgress: (p) => seen.push(p.percent) });
  assert.equal(fs.readFileSync(r.file).length, bytes.length);
  assert.equal(seen.at(-1), 100);

  // Cut short, oversized, and tampered all leave nothing runnable.
  for (const body of [bytes.subarray(0, 10), Buffer.concat([bytes, Buffer.from('extra')]),
                      Buffer.from(bytes).fill(65, 0, 4)]) {
    await assert.rejects(downloadAsset(a, dir, { fetchImpl: serve(body) }));
    assert.equal(fs.existsSync(path.join(dir, `${a.name}.part`)), false);
  }
  // And a URL that isn't this repo's release never even starts.
  await assert.rejects(downloadAsset({ ...a, url: 'https://evil.example/x.exe' }, dir,
    { fetchImpl: async () => { throw new Error('must not be called'); } }), /GitHub release/);
  // A dropped connection reads like a sentence, not a socket code.
  await assert.rejects(downloadAsset(a, dir, { fetchImpl: async () => { throw new TypeError('fetch failed'); } }),
    /connection dropped/);
  fs.rmSync(dir, { recursive: true, force: true });
});
