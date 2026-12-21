'use strict';
/** TGDrive's own on-Telegram format. Every uploaded file carries a
 *  caption starting with a marker line, followed by compact JSON, so a
 *  channel is self-describing: any TGDrive install can rebuild the file
 *  list from the channel alone, with no server and no local database.
 *
 *  Caption:  TGDRIVE1 {"p":"docs/a.pdf","s":123,"m":1700000000000,
 *                      "h":"sha256...","i":0,"n":1,"id":"file-uuid","v":2}
 *  p=relative path s=whole-file size m=mtimeMs h=sha256 of whole file
 *  i=part index n=part count id=stable file id v=version of that file
 *  Optional: "d":1 marks a tombstone (moved to Recycle Bin / deleted),
 *            "b":<deletedAt> bin timestamp, "x":1 delete-forever.
 */
const { safeRelPath } = require('./rules');
const MARKER = 'TGDRIVE1 ';
const MACHINE_MARKER = 'TGDRIVE-MACHINE1 ';
const MAX_CAPTION = 1000; // stay safely under Telegram's 1024

function encodeCaption(meta) {
  const obj = { p: meta.relPath, s: meta.size, m: Math.round(meta.mtimeMs || 0), id: meta.fileId, v: meta.version || 1 };
  if (meta.hash) obj.h = meta.hash;
  if (meta.partCount && meta.partCount > 1) { obj.i = meta.partIndex || 0; obj.n = meta.partCount; obj.l = meta.partLength; }
  if (meta.tombstone) obj.d = 1;
  if (meta.deletedAt) obj.b = Math.round(meta.deletedAt);
  if (meta.forever) obj.x = 1;
  if (meta.encrypted) obj.c = 1;
  if (meta.encPath) obj.e = meta.encPath; // base64 encrypted real path; p is a random name then
  const text = MARKER + JSON.stringify(obj);
  if (text.length > MAX_CAPTION) throw new Error(`Path is too long to store on Telegram (${meta.relPath.length} chars). Shorten the folder or file name.`);
  return text;
}

function decodeCaption(text) {
  if (!text || !String(text).startsWith(MARKER)) return null;
  let o;
  try { o = JSON.parse(String(text).slice(MARKER.length)); } catch { return null; }
  const relPath = safeRelPath(o.p);
  if (!relPath || !o.id) return null;
  return {
    relPath, size: Number(o.s) || 0, mtimeMs: Number(o.m) || 0, hash: o.h || null,
    fileId: String(o.id), version: Number(o.v) || 1,
    partIndex: Number(o.i) || 0, partCount: Number(o.n) || 1, partLength: o.l != null ? Number(o.l) : null,
    tombstone: !!o.d, deletedAt: o.b ? Number(o.b) : null, forever: !!o.x, encrypted: !!o.c, encPath: o.e || null,
  };
}

/** Fold a channel's messages (oldest first) into current file state.
 *  Newer version wins; tombstones move a file to the bin view; a
 *  delete-forever marker removes it entirely. Messages TGDrive didn't
 *  write are ignored, so chats are never imported. */
function foldChannel(messages) {
  const files = new Map(); // relPath -> entry
  for (const msg of messages || []) {
    const meta = msg.meta || decodeCaption(msg.caption || msg.message || '');
    if (!meta) continue;
    const cur = files.get(meta.relPath);
    if (meta.forever) { files.delete(meta.relPath); continue; }
    if (meta.tombstone) {
      if (cur && meta.version >= cur.version) { cur.binned = true; cur.deletedAt = meta.deletedAt || msg.dateMs || Date.now(); cur.tombstoneMessageId = msg.id; }
      continue;
    }
    // Same path and version but a different file id is a re-copy of a
    // file whose first upload never got confirmed (the channel read
    // threw, rclone tried again). The newer upload is the file now;
    // merging its parts into the old id would leave a listing that
    // matches neither attempt.
    if (!cur || meta.version > cur.version || (meta.version === cur.version && (cur.binned || String(meta.fileId) !== String(cur.fileId)))) {
      files.set(meta.relPath, { ...meta, binned: false, deletedAt: null, parts: [{ index: meta.partIndex, messageId: msg.id, length: meta.partLength != null ? meta.partLength : meta.size }] });
    } else if (meta.version === cur.version) {
      const existing = cur.parts.findIndex((p) => p.index === meta.partIndex);
      const part = { index: meta.partIndex, messageId: msg.id, length: meta.partLength != null ? meta.partLength : meta.size };
      if (existing >= 0) cur.parts[existing] = part; else cur.parts.push(part);
    }
  }
  const active = [], binned = [];
  for (const e of files.values()) {
    e.parts.sort((a, b) => a.index - b.index);
    e.complete = e.parts.length === e.partCount;
    (e.binned ? binned : active).push(e);
  }
  return { active, binned };
}

function encodeMachine(m) {
  return MACHINE_MARKER + JSON.stringify({ id: m.id, name: m.name, os: m.os, lastSeen: Math.round(m.lastSeen), folders: m.folders || [] });
}
function decodeMachine(text) {
  if (!text || !String(text).startsWith(MACHINE_MARKER)) return null;
  try { const o = JSON.parse(String(text).slice(MACHINE_MARKER.length)); return o && o.id ? o : null; } catch { return null; }
}
/** Latest heartbeat per machine id wins. */
function foldMachines(messages) {
  const byId = new Map();
  for (const msg of messages || []) {
    const m = decodeMachine(msg.caption || msg.message || '');
    if (!m) continue;
    const cur = byId.get(m.id);
    if (!cur || m.lastSeen >= cur.lastSeen) byId.set(m.id, { ...m, messageId: msg.id });
  }
  return [...byId.values()].sort((a, b) => b.lastSeen - a.lastSeen);
}

module.exports = { MARKER, MACHINE_MARKER, MAX_CAPTION, encodeCaption, decodeCaption, foldChannel, encodeMachine, decodeMachine, foldMachines };
