'use strict';
/** Pure file rules shared by sync and the Recycle Bin. No I/O here. */
const path = require('node:path');

const BIN_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Files that never belong in the bin or in a backup: app lock files,
 *  temp files, Windows folder metadata, and TGDrive's own markers. */
function isDisposableName(name) {
  const base = path.basename(String(name || ''));
  const lower = base.toLowerCase();
  if (!base) return true;
  if (lower === 'desktop.ini' || lower === 'thumbs.db' || lower === '.ds_store') return true;
  if (base.startsWith('~$')) return true;              // Office lock files
  if (lower.endsWith('.tmp') || lower.endsWith('.temp') || lower.endsWith('.part')) return true;
  if (lower === '.tgdrive-folder.json') return true;    // our own folder marker
  return false;
}

/** Should a deleted file be kept in the Recycle Bin? Empty and
 *  disposable files are dropped outright, per the product spec. */
function belongsInBin(entry) {
  if (!entry) return false;
  if (isDisposableName(entry.relPath || entry.name || '')) return false;
  if (!entry.size || Number(entry.size) <= 0) return false;
  return true;
}

function binExpiry(deletedAt, retentionDays = BIN_RETENTION_DAYS) {
  return Number(deletedAt) + retentionDays * DAY_MS;
}
function isBinEntryExpired(entry, now = Date.now(), retentionDays = BIN_RETENTION_DAYS) {
  return now >= binExpiry(entry.deletedAt, retentionDays);
}
function partitionBin(entries, now = Date.now(), retentionDays = BIN_RETENTION_DAYS) {
  const keep = [], expired = [];
  for (const e of entries || []) (isBinEntryExpired(e, now, retentionDays) ? expired : keep).push(e);
  return { keep, expired };
}

/** Normalise a relative path for storage in captions/manifests:
 *  forward slashes, no leading slash, no traversal. Returns null if unsafe. */
function safeRelPath(rel) {
  const cleaned = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) return null;
  const parts = cleaned.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..')) return null;
  return parts.join('/') || null;
}

module.exports = { BIN_RETENTION_DAYS, DAY_MS, isDisposableName, belongsInBin, binExpiry, isBinEntryExpired, partitionBin, safeRelPath };
