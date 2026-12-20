'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseNetUse, parseNetworkRegistry, mergeMappings, isTGDriveMapping, lettersInUse } = require('../src/core/networkDrives');
const { pickDriveLetter } = require('../src/core/choices');

const NET_USE = `
New connections will be remembered.


Status       Local     Remote                    Network

-------------------------------------------------------------------------------
Unavailable  Z:        \\\\server\\TGDrive          FUSE-rclone
OK           Y:        \\\\nas\\media               Microsoft Windows Network
Disconnected X:        \\\\nas\\TGDrive             Microsoft Windows Network
OK                     \\\\nas\\public              Microsoft Windows Network
The command completed successfully.
`;

test('net use parsing finds lettered mappings and skips the rest', () => {
  const m = parseNetUse(NET_USE);
  assert.equal(m.length, 3); // the letterless connection isn't a drive
  assert.deepEqual(m[0], { letter: 'Z:', remote: '\\\\server\\TGDrive', status: 'Unavailable', provider: 'FUSE-rclone', source: 'net use' });
  assert.equal(m[1].status, 'OK');
  assert.equal(m[2].letter, 'X:');
  assert.deepEqual(parseNetUse('There are no entries in the list.\n'), []);
  assert.deepEqual(parseNetUse(''), []);
  assert.deepEqual(parseNetUse(null), []);
});

test('net use parsing survives localized words and wrapped providers', () => {
  // Status/provider words change with the Windows language; the
  // letter and UNC path don't, so those are what the parser trusts.
  const m = parseNetUse('Nicht verfuegbar Z: \\\\server\\TGDrive          FUSE-rclone\nOK           W:        \\\\nas\\backup              Microsoft Windows\n                                                      Network\n');
  assert.equal(m.length, 2);
  assert.equal(m[0].letter, 'Z:');
  assert.equal(isTGDriveMapping(m[0]), true);
  assert.match(m[1].provider, /Network/);
});

test('registry parsing finds remembered mappings net use may hide', () => {
  const reg = `
HKEY_CURRENT_USER\\Network\\Z
    RemotePath    REG_SZ    \\\\server\\TGDrive
    ProviderName    REG_SZ    FUSE-rclone
    UserName    REG_SZ

HKEY_CURRENT_USER\\Network\\Y
    RemotePath    REG_SZ    \\\\nas\\media
    ProviderName    REG_SZ    Microsoft Windows Network
`;
  const m = parseNetworkRegistry(reg);
  assert.equal(m.length, 2);
  assert.equal(m[0].remote, '\\\\server\\TGDrive');
  assert.equal(m[0].provider, 'FUSE-rclone');
  assert.deepEqual(parseNetworkRegistry('ERROR: The system was unable to find the specified registry key or value.'), []);
  // net use wins per letter; the registry only fills gaps.
  const merged = mergeMappings(parseNetUse(NET_USE), m);
  assert.equal(merged.filter((x) => x.letter === 'Z:').length, 1);
  assert.equal(merged.find((x) => x.letter === 'Z:').status, 'Unavailable');
});

test('only TGDrive\'s own old share counts as ours', () => {
  assert.equal(isTGDriveMapping({ letter: 'Z:', remote: '\\\\server\\TGDrive', provider: 'FUSE-rclone' }), true);
  assert.equal(isTGDriveMapping({ letter: 'Z:', remote: '\\\\server\\tgdrive\\', provider: '' }), true);
  assert.equal(isTGDriveMapping({ letter: 'Q:', remote: '\\\\TGDRIVE-PC\\TGDrive', provider: 'WinFsp' }), true);
  // A NAS folder that happens to share the name is the user's, and
  // so is everything else. Neither may ever be deleted.
  assert.equal(isTGDriveMapping({ letter: 'X:', remote: '\\\\nas\\TGDrive', provider: 'Microsoft Windows Network' }), false);
  assert.equal(isTGDriveMapping({ letter: 'Y:', remote: '\\\\nas\\media', provider: 'Microsoft Windows Network' }), false);
  assert.equal(isTGDriveMapping({ letter: 'Z:', remote: '\\\\server\\Tele2Drive', provider: 'FUSE-rclone' }), false);
  assert.equal(isTGDriveMapping(null), false);
  assert.equal(isTGDriveMapping({ remote: 'Z:\\local' }), false);
});

test('a cleaned ghost frees its letter; a stubborn one falls back', () => {
  const mappings = parseNetUse(NET_USE);
  // Before cleanup the dead Z: mapping keeps Z: reserved even
  // though nothing exists on disk, and Y:/X: are genuinely busy.
  assert.equal(pickDriveLetter('Z:', lettersInUse(['C:', 'D:'], mappings)).letter, 'W:');
  // After our mapping is removed, Z: is free again.
  const cleaned = mappings.filter((m) => !isTGDriveMapping(m));
  assert.deepEqual(pickDriveLetter('Z:', lettersInUse(['C:', 'D:'], cleaned)),
    { letter: 'Z:', requested: 'Z:', fallback: false });
  // If Windows refuses to let go, the mount moves on instead of
  // blocking forever.
  const stubborn = [{ letter: 'Z:', remote: '\\\\server\\TGDrive', status: 'Unavailable', provider: 'FUSE-rclone' }];
  assert.deepEqual(pickDriveLetter('Z:', lettersInUse(['C:', 'D:'], stubborn)),
    { letter: 'Y:', requested: 'Z:', fallback: true });
});
