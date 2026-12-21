'use strict';
/** The one listing a channel produces, and the one place counts come
 *  from. This module exists because there used to be two answers:
 *  DriveService merged TGDrive's own files with everything sent through
 *  Telegram itself, while sync counted only TGDrive-captioned files —
 *  so syncing a folder of 69 phone videos proudly reported 0 files,
 *  0 B. Sync, refresh, the drive, and the index all come through here
 *  now, and they can't disagree again. */
const { foldChannel, decodeCaption } = require('./metadata');
const { safeRelPath } = require('./rules');
const { uniqueName } = require('./mediaNames');

function phoneFileId(channelId, messageId) { return `msg-${channelId}-${messageId}`; }

/** Messages (oldest first) -> { active, binned }.
 *
 *  TGDrive-captioned files fold the usual way. Everything else with
 *  media — videos, photos, documents sent from the Telegram app — is a
 *  plain file, unless a tombstone binned it (deleting a phone video in
 *  Explorer used to bring it straight back on the next refresh, because
 *  the fold only knew its own files) or a delete-forever marker ended
 *  it. A restored phone file is re-uploaded under the same file id, so
 *  the original message must not reappear beside its own restoration. */
function mergeChannel(messages, channelId) {
  const { active, binned } = foldChannel(messages);
  const knownMessages = new Set();
  const knownIds = new Set();
  for (const e of [...active, ...binned]) {
    knownIds.add(String(e.fileId));
    for (const p of e.parts || []) knownMessages.add(p.messageId);
  }
  // Markers about files the fold never saw.
  const markers = new Map(); // fileId -> latest tombstone/forever
  for (const m of messages || []) {
    const meta = m.meta || decodeCaption(m.caption || m.message || '');
    if (meta && (meta.tombstone || meta.forever)) markers.set(String(meta.fileId), { ...meta, dateMs: m.dateMs });
  }
  const taken = new Set([...active, ...binned].map((e) => e.relPath.toLowerCase()));
  // Oldest first, so collision suffixes land the same way every time.
  for (const m of [...(messages || [])].sort((a, b) => a.id - b.id)) {
    if (!m.document || knownMessages.has(m.id) || /^TGDRIVE/i.test(String(m.caption || ''))) continue;
    const fileId = phoneFileId(channelId, m.id);
    if (knownIds.has(fileId)) continue;
    const marker = markers.get(fileId);
    if (marker && marker.forever) continue;
    const wanted = safeRelPath(m.document.name);
    if (!wanted) continue;
    const entry = {
      relPath: uniqueName(wanted, taken, m.id), size: m.document.size, mtimeMs: m.dateMs,
      hash: null, fileId, version: 1, partCount: 1,
      parts: [{ index: 0, messageId: m.id, length: m.document.size }],
      complete: true, fromPhone: true, mimeType: m.document.mimeType || null, kind: m.document.kind || 'file',
    };
    if (marker) binned.push({ ...entry, binned: true, deletedAt: marker.deletedAt || marker.dateMs || m.dateMs });
    else active.push(entry);
  }
  return { active, binned };
}

/** Counts are a property of the listing, never a second calculation. */
function applyListing(folder, listing) {
  folder.fileCount = listing.active.length;
  folder.totalBytes = listing.active.reduce((s, e) => s + (Number(e.size) || 0), 0);
  return listing;
}

module.exports = { mergeChannel, applyListing, phoneFileId };
