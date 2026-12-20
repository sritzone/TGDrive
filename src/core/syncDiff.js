'use strict';
/** The heart of sync, as a pure function.
 *
 *  local:    Map/array of {relPath,size,mtimeMs,hash?} seen on disk now
 *  remote:   Map/array of {relPath,size,mtimeMs,hash?,...} known on Telegram
 *  previous: manifest from the last successful sync (may be empty)
 *
 *  Using the previous manifest is what lets TGDrive tell "I deleted it
 *  here" apart from "another computer added it", and spot real conflicts
 *  (both sides changed since last sync) instead of guessing by clock. */
const { isDisposableName } = require('./rules');

function toMap(list) {
  if (list instanceof Map) return list;
  const m = new Map();
  for (const e of list || []) if (e && e.relPath) m.set(e.relPath, e);
  return m;
}

/** Same content? Prefer hashes when both sides have one; otherwise
 *  size plus mtime within a small tolerance (filesystems round times). */
function sameContent(a, b, toleranceMs = 2000) {
  if (!a || !b) return false;
  if (a.hash && b.hash) return a.hash === b.hash;
  return Number(a.size) === Number(b.size) && Math.abs(Number(a.mtimeMs) - Number(b.mtimeMs)) <= toleranceMs;
}

/**
 * @param {object} input
 * @param {Array|Map} input.local
 * @param {Array|Map} input.remote
 * @param {Array|Map} [input.previous]
 * @param {'two-way'|'upload'|'download'} [input.direction]
 * @param {'newest'|'keep-both'|'local'|'remote'} [input.conflictPolicy]
 * @returns {{upload:Array,download:Array,recycle:Array,forget:Array,conflicts:Array,unchanged:number}}
 *   recycle = gone locally, still on Telegram -> Recycle Bin, never a hard delete
 *   forget  = gone everywhere, just drop it from the manifest
 */
function diffSync({ local, remote, previous = [], direction = 'two-way', conflictPolicy = 'keep-both' }) {
  const L = toMap(local), R = toMap(remote), P = toMap(previous);
  const out = { upload: [], download: [], recycle: [], forget: [], conflicts: [], unchanged: 0 };
  const keys = new Set([...L.keys(), ...R.keys(), ...P.keys()]);
  const canUp = direction !== 'download';
  const canDown = direction !== 'upload';

  for (const key of keys) {
    if (isDisposableName(key)) continue;
    const l = L.get(key), r = R.get(key), p = P.get(key);

    if (l && r) {
      if (sameContent(l, r)) { out.unchanged++; continue; }
      const localChanged = !p || !sameContent(l, p);
      const remoteChanged = !p || !sameContent(r, p);
      if (p && localChanged && remoteChanged) {
        out.conflicts.push(resolveConflict(key, l, r, conflictPolicy));
        continue;
      }
      if (localChanged && canUp) out.upload.push({ relPath: key, local: l, remote: r, reason: p ? 'changed-here' : 'differs' });
      else if (remoteChanged && canDown) out.download.push({ relPath: key, local: l, remote: r, reason: 'changed-there' });
      else if (!p) { // no history and direction blocks the natural move: treat by clock
        const newer = Number(l.mtimeMs) >= Number(r.mtimeMs) ? 'upload' : 'download';
        if (newer === 'upload' && canUp) out.upload.push({ relPath: key, local: l, remote: r, reason: 'newer-here' });
        else if (canDown) out.download.push({ relPath: key, local: l, remote: r, reason: 'newer-there' });
      }
      continue;
    }
    if (l && !r) {
      // Was synced before and vanished from Telegram (deleted forever
      // elsewhere): don't silently re-upload in two-way mode unless it
      // also changed here.
      if (p && sameContent(l, p) && direction === 'two-way') { out.forget.push({ relPath: key, local: l, reason: 'removed-remotely-keep-local' }); continue; }
      if (canUp) out.upload.push({ relPath: key, local: l, reason: p ? 'changed-here' : 'new-here' });
      continue;
    }
    if (!l && r) {
      if (p && sameContent(r, p)) {
        // We had it, it's gone from disk, Telegram copy untouched:
        // a local deletion. Bin it (two-way/upload); in download-only
        // mode simply restore it, since that mode never deletes.
        if (direction === 'download') out.download.push({ relPath: key, remote: r, reason: 'restore-download-only' });
        else out.recycle.push({ relPath: key, remote: r, reason: 'deleted-here' });
      } else if (canDown) {
        out.download.push({ relPath: key, remote: r, reason: p ? 'changed-there' : 'new-there' });
      }
      continue;
    }
    if (p) out.forget.push({ relPath: key, reason: 'gone-everywhere' });
  }
  const byPath = (a, b) => a.relPath.localeCompare(b.relPath);
  out.upload.sort(byPath); out.download.sort(byPath); out.recycle.sort(byPath);
  out.forget.sort(byPath); out.conflicts.sort(byPath);
  return out;
}

function resolveConflict(relPath, local, remote, policy) {
  const base = { relPath, local, remote, reason: 'both-changed' };
  if (policy === 'local') return { ...base, action: 'upload' };
  if (policy === 'remote') return { ...base, action: 'download' };
  if (policy === 'newest') return { ...base, action: Number(local.mtimeMs) >= Number(remote.mtimeMs) ? 'upload' : 'download' };
  // keep-both (default): remote copy lands beside the local one with a
  // dated suffix, then the local version uploads. Nothing is lost.
  const dot = relPath.lastIndexOf('.');
  const slash = relPath.lastIndexOf('/');
  const stamp = new Date(Number(remote.mtimeMs) || Date.now()).toISOString().slice(0, 10);
  const conflictPath = dot > slash && dot > 0
    ? `${relPath.slice(0, dot)} (conflict ${stamp})${relPath.slice(dot)}`
    : `${relPath} (conflict ${stamp})`;
  return { ...base, action: 'keep-both', conflictPath };
}

module.exports = { diffSync, sameContent, resolveConflict, toMap };
