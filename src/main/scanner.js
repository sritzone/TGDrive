'use strict';
/** Recursive folder scan + streaming SHA-256. Hashes are cached by
 *  size+mtime in the manifest, so unchanged files aren't re-read. */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDisposableName, safeRelPath } = require('../core/rules');

const SKIP_DIRS = new Set(['$RECYCLE.BIN', 'System Volume Information', '.git', 'node_modules']);

async function scanFolder(root, { previous = [], hash = true } = {}) {
  const prev = new Map((previous || []).map((e) => [e.relPath, e]));
  const out = [], errors = [];
  async function walk(dir, rel) {
    let items;
    try { items = await fsp.readdir(dir, { withFileTypes: true }); }
    catch (e) { errors.push({ path: dir, error: e.message }); return; }
    for (const it of items) {
      const abs = path.join(dir, it.name);
      const r = rel ? `${rel}/${it.name}` : it.name;
      if (it.isSymbolicLink()) continue;               // never follow links: loops and surprises
      if (it.isDirectory()) { if (!SKIP_DIRS.has(it.name)) await walk(abs, r); continue; }
      if (!it.isFile() || isDisposableName(it.name)) continue;
      const relPath = safeRelPath(r);
      if (!relPath) continue;
      try {
        const st = await fsp.stat(abs);
        const entry = { relPath, absPath: abs, size: st.size, mtimeMs: Math.round(st.mtimeMs), hash: null };
        const p = prev.get(relPath);
        if (p && p.hash && p.size === entry.size && Math.abs(p.mtimeMs - entry.mtimeMs) <= 2000) entry.hash = p.hash;
        else if (hash) entry.hash = await hashFile(abs);
        out.push(entry);
      } catch (e) { errors.push({ path: abs, error: e.message }); }
    }
  }
  await walk(root, '');
  out.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { files: out, errors };
}

function hashFile(abs) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(abs);
    s.on('data', (c) => h.update(c)); s.on('error', reject); s.on('end', () => resolve(h.digest('hex')));
  });
}

/** Copy one byte range of a file into a temp part file for upload. */
function extractPart(abs, offset, length, dest) {
  return new Promise((resolve, reject) => {
    if (length === 0) { fs.writeFileSync(dest, ''); return resolve(dest); }
    const read = fs.createReadStream(abs, { start: offset, end: offset + length - 1 });
    const write = fs.createWriteStream(dest);
    read.on('error', reject); write.on('error', reject); write.on('finish', () => resolve(dest));
    read.pipe(write);
  });
}

async function writeDownloaded(dest, buffers, mtimeMs) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tgdrive-part`;
  const fh = await fsp.open(tmp, 'w');
  try { for (const b of buffers) await fh.write(b); } finally { await fh.close(); }
  await fsp.rename(tmp, dest);
  if (mtimeMs) { const d = new Date(mtimeMs); await fsp.utimes(dest, d, d).catch(() => {}); }
}

module.exports = { scanFolder, hashFile, extractPart, writeDownloaded, SKIP_DIRS };
