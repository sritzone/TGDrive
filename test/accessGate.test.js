'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateApiKey, evaluateAccess, requireTaskAccess, requireSignInAccess } = require('../src/core/accessGate');

// Built at runtime so the public repo doesn't carry anything key-shaped.
const HASH = 'ab'.repeat(16);
const KEY = { apiId: 1234567, apiHash: HASH };

test('key validation accepts a real-shaped pair and trims pastes', () => {
  assert.deepEqual(validateApiKey(' 1234567 ', ` ${HASH} `), { ok: true, apiId: 1234567, apiHash: HASH });
  assert.equal(validateApiKey(1234567, HASH.toUpperCase()).ok, true);
});

test('key validation rejects empty, non-numeric, and short pastes', () => {
  for (const [id, hash] of [['', ''], [null, null], ['abc', HASH], ['12a34', HASH], ['0', HASH],
    ['-5', HASH], ['1234567', HASH.slice(0, 31)], ['1234567', HASH + 'a'],
    ['1234567', 'z'.repeat(32)], ['1234567', '']]) {
    const v = validateApiKey(id, hash);
    assert.equal(v.ok, false, `${id} / ${hash}`);
    assert.match(v.error, /my\.telegram\.org/);
  }
});

test('a fresh computer needs the key before anything', () => {
  const a = evaluateAccess({});
  assert.equal(a.stage, 'need-key');
  assert.equal(a.canSignIn, false);
  assert.equal(a.canRunTasks, false);
});

test('a saved session without a key still needs the key first', () => {
  // Even a supposedly live connection doesn't count without the key.
  const a = evaluateAccess({ session: 'saved-session', signedIn: true });
  assert.equal(a.stage, 'need-key');
  assert.equal(a.hasSession, true);
  assert.equal(a.signedIn, false);
  assert.equal(a.canRunTasks, false);
  assert.match(a.reason, /saved Telegram session/);
});

test('a malformed saved key counts as no key', () => {
  assert.equal(evaluateAccess({ apiId: 'nope', apiHash: HASH, signedIn: true }).stage, 'need-key');
  assert.equal(evaluateAccess({ apiId: 1234567, apiHash: 'short', signedIn: true }).canRunTasks, false);
});

test('the key alone unlocks sign-in, not tasks', () => {
  const a = evaluateAccess(KEY);
  assert.equal(a.stage, 'need-sign-in');
  assert.equal(a.canSignIn, true);
  assert.equal(a.canRunTasks, false);
  // A saved session that hasn't reconnected doesn't change that.
  assert.equal(evaluateAccess({ ...KEY, session: 'saved' }).canRunTasks, false);
});

test('key plus a signed-in session is the only ready state', () => {
  const a = evaluateAccess({ ...KEY, session: 'saved', signedIn: true });
  assert.equal(a.stage, 'ready');
  assert.equal(a.canRunTasks, true);
  assert.equal(a.reason, null);
});

test('the main-process guards throw clear errors until ready', () => {
  assert.throws(() => requireTaskAccess({}), /api_id and api_hash/);
  assert.throws(() => requireTaskAccess({ session: 'saved', signedIn: true }), /no API key/);
  assert.throws(() => requireTaskAccess(KEY), /stay off until you do/);
  assert.throws(() => requireSignInAccess({}), /my\.telegram\.org/);
  assert.equal(requireSignInAccess(KEY).canSignIn, true);
  assert.equal(requireTaskAccess({ ...KEY, session: 's', signedIn: true }).stage, 'ready');
});
