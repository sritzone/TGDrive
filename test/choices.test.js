'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickDriveLetter, LETTER_ORDER, CACHE_STOPS_GB, CHUNK_STOPS_MB, stopIndex, cacheLabel, chunkLabel } = require('../src/core/choices');

test('the chosen letter wins when it is free', () => {
  assert.deepEqual(pickDriveLetter('Z:', ['C:', 'D:']), { letter: 'Z:', requested: 'Z:', fallback: false });
  assert.deepEqual(pickDriveLetter('t', []), { letter: 'T:', requested: 'T:', fallback: false });
});

test('a busy Z: falls back through Y:, X:, W: and says so', () => {
  assert.deepEqual(pickDriveLetter('Z:', ['Z:']), { letter: 'Y:', requested: 'Z:', fallback: true });
  assert.equal(pickDriveLetter('Z:', ['Z:', 'Y:']).letter, 'X:');
  assert.equal(pickDriveLetter('Z:', ['Z:', 'Y:', 'X:']).letter, 'W:');
  // A busy letter in the middle still gets the first free from Z: down.
  assert.deepEqual(pickDriveLetter('T:', ['T:']), { letter: 'Z:', requested: 'T:', fallback: true });
});

test('no free letter, and nonsense input, fail plainly', () => {
  assert.equal(pickDriveLetter('Z:', LETTER_ORDER).letter, null);
  assert.equal(pickDriveLetter('', []).letter, 'Z:');
  assert.equal(pickDriveLetter('??', ['Z:']).letter, 'Y:');
});

test('size sliders land saved values on the nearest stop', () => {
  assert.equal(CACHE_STOPS_GB[stopIndex(CACHE_STOPS_GB, 1)], 1);
  assert.equal(CACHE_STOPS_GB[stopIndex(CACHE_STOPS_GB, 3)], 2);
  assert.equal(CACHE_STOPS_GB[stopIndex(CACHE_STOPS_GB, 999)], 5);
  assert.equal(CHUNK_STOPS_MB[stopIndex(CHUNK_STOPS_MB, 1900)], 1900);
  assert.equal(cacheLabel(0.25), '256 MB');
  assert.equal(cacheLabel(5), '5 GB');
  assert.equal(chunkLabel(512), '512 MB');
  assert.equal(chunkLabel(1536), '1.5 GB');
  assert.equal(chunkLabel(1900), '1.9 GB');
  assert.equal(Math.max(...CHUNK_STOPS_MB), 1900); // 1.9 GB is the ceiling
  assert.equal(CHUNK_STOPS_MB[stopIndex(CHUNK_STOPS_MB, 3900)], 1900); // old saved value lands on the cap
});

test('the cache can never pass 5 GB, and C: is the drive we warn about', () => {
  const { clampCacheGB, cacheLocation, MAX_CACHE_GB } = require('../src/core/choices');
  assert.equal(MAX_CACHE_GB, 5);
  assert.equal(Math.max(...CACHE_STOPS_GB), 5);
  assert.deepEqual(CACHE_STOPS_GB, [0.25, 0.5, 1, 2, 5]);
  assert.equal(clampCacheGB(50), 5);          // old saved slider value
  assert.equal(clampCacheGB(10), 5);
  assert.equal(clampCacheGB(2), 2);
  assert.equal(clampCacheGB(0), 1);           // nonsense falls back to the default
  assert.equal(clampCacheGB('??'), 1);
  assert.equal(clampCacheGB(0.01), 0.25);     // and never below the first stop
  // The default cache lives in AppData, so C: is the normal case.
  assert.deepEqual(cacheLocation('C:\\Users\\x\\AppData\\Roaming\\tgdrive\\cache'), { letter: 'C:', onSystemDrive: true, known: true });
  assert.equal(cacheLocation('c:/cache').onSystemDrive, true);
  assert.deepEqual(cacheLocation('D:\\TGDriveCache'), { letter: 'D:', onSystemDrive: false, known: true });
  assert.equal(cacheLocation('\\\\nas\\cache').known, false);
  assert.equal(cacheLocation('/home/x/cache').known, false);
  assert.equal(cacheLocation('').known, false);
});
