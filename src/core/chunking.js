'use strict';
/** Chunk planning for files larger than a single Telegram upload.
 *  TGDrive caps parts at 1.9 GB, safely under Telegram's normal
 *  per-file ceiling. Users may lower the split size, never raise it
 *  past that cap, whatever an older saved setting says. Pure math. */
const MB = 1024 * 1024;
const MAX_CHUNK_BYTES = 1900 * MB;
const DEFAULT_CHUNK_BYTES = MAX_CHUNK_BYTES;
const MIN_CHUNK_BYTES = 16 * MB;

function clampChunkBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return DEFAULT_CHUNK_BYTES;
  return Math.min(MAX_CHUNK_BYTES, Math.max(MIN_CHUNK_BYTES, Math.floor(v)));
}

/** Plan the parts of a file. Empty files get one zero-length part so
 *  they can still be represented if the caller wants them. */
function planChunks(size, chunkBytes = DEFAULT_CHUNK_BYTES) {
  const total = Math.max(0, Math.floor(Number(size) || 0));
  const chunk = clampChunkBytes(chunkBytes);
  if (total === 0) return [{ index: 0, offset: 0, length: 0 }];
  const parts = [];
  for (let offset = 0, index = 0; offset < total; offset += chunk, index++) {
    parts.push({ index, offset, length: Math.min(chunk, total - offset) });
  }
  return parts;
}

function needsChunking(size, chunkBytes = DEFAULT_CHUNK_BYTES) {
  return Number(size) > clampChunkBytes(chunkBytes);
}

/** Verify a downloaded set of parts covers the expected file exactly. */
function validateParts(parts, expectedSize) {
  if (!Array.isArray(parts) || parts.length === 0) return { ok: false, reason: 'no parts' };
  const sorted = [...parts].sort((a, b) => a.index - b.index);
  let offset = 0;
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].index !== i) return { ok: false, reason: `missing part ${i}` };
    offset += Number(sorted[i].length) || 0;
  }
  if (expectedSize != null && offset !== Number(expectedSize)) {
    return { ok: false, reason: `size mismatch: parts total ${offset}, expected ${expectedSize}` };
  }
  return { ok: true, total: offset, parts: sorted };
}

module.exports = { MB, DEFAULT_CHUNK_BYTES, MAX_CHUNK_BYTES, MIN_CHUNK_BYTES, clampChunkBytes, planChunks, needsChunking, validateParts };
