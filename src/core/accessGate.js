'use strict';
/** The rule TGDrive lives by: no key of your own, no TGDrive.
 *
 *  TGDrive ships with no Telegram API key at all — not the developer's,
 *  not anybody's. Every user brings their own api_id/api_hash pair from
 *  my.telegram.org, and until that pair and a signed-in session both
 *  exist, every task stays off: mounting, syncing, uploading, the lot.
 *
 *  This module is pure logic on purpose. The main process asks it
 *  before running any task, the renderer asks the main process, and
 *  the tests pin the behaviour down without Electron or Telegram. */

/** Check the shape of a key pair. Telegram itself decides whether the
 *  pair is real; all we can do here is catch a bad paste early. */
function validateApiKey(apiId, apiHash) {
  const id = String(apiId ?? '').trim();
  const hash = String(apiHash ?? '').trim();
  if (!id && !hash) {
    return { ok: false, error: 'Enter your api_id and api_hash from my.telegram.org. TGDrive can\'t sign in without them.' };
  }
  if (!/^\d+$/.test(id) || Number(id) <= 0) {
    return { ok: false, error: 'The api_id should be numbers only. Copy it again from my.telegram.org.' };
  }
  if (!/^[a-fA-F0-9]{32}$/.test(hash)) {
    return { ok: false, error: 'The api_hash should be 32 letters and numbers. Copy the whole thing from my.telegram.org.' };
  }
  return { ok: true, apiId: Number(id), apiHash: hash };
}

function hasValidKey(apiId, apiHash) {
  return validateApiKey(apiId, apiHash).ok;
}

/**
 * Where this computer stands right now.
 *
 * @param {object} input
 * @param {*} input.apiId   saved user api_id, if any
 * @param {*} input.apiHash saved user api_hash, if any
 * @param {*} input.session saved session string, if any (truthy = present)
 * @param {boolean} input.signedIn a live, signed-in Telegram connection
 *
 * Stages:
 *   'need-key'     — show the mandatory key screen, everything else locked.
 *                    This also covers a saved session whose key went
 *                    missing: the session can't be used without the key
 *                    it belongs with, so the key comes first either way.
 *   'need-sign-in' — key is saved, QR and Phone are unlocked, tasks still off.
 *   'ready'        — key plus signed-in session; tasks may run.
 */
function evaluateAccess({ apiId, apiHash, session, signedIn } = {}) {
  const hasKey = hasValidKey(apiId, apiHash);
  const hasSession = !!(session && String(session).length);
  const live = !!signedIn;

  if (!hasKey) {
    return {
      stage: 'need-key', hasKey: false, hasSession, signedIn: false,
      canSignIn: false, canRunTasks: false,
      reason: hasSession
        ? 'This computer has a saved Telegram session, but no API key to use it with. Add your own api_id and api_hash from my.telegram.org first — uploads and every other task stay off until you do.'
        : 'TGDrive needs your own api_id and api_hash from my.telegram.org before anything else. Signing in, uploads and every other task stay off until you add them.',
    };
  }
  if (!live) {
    return {
      stage: 'need-sign-in', hasKey: true, hasSession, signedIn: false,
      canSignIn: true, canRunTasks: false,
      reason: 'Your API key is saved. Sign in with the QR code or your phone — uploads and every other task stay off until you do.',
    };
  }
  return {
    stage: 'ready', hasKey: true, hasSession, signedIn: true,
    canSignIn: true, canRunTasks: true, reason: null,
  };
}

/** Throw a clear, user-facing error unless tasks may run. The main
 *  process calls this in front of every task, so a renderer that
 *  somehow shows a button still can't make anything happen. */
function requireTaskAccess(input) {
  const access = evaluateAccess(input);
  if (!access.canRunTasks) throw new Error(access.reason);
  return access;
}

/** Same idea for the QR/Phone sign-in attempts themselves. */
function requireSignInAccess(input) {
  const access = evaluateAccess(input);
  if (!access.canSignIn) throw new Error(access.reason);
  return access;
}

module.exports = { validateApiKey, hasValidKey, evaluateAccess, requireTaskAccess, requireSignInAccess };
