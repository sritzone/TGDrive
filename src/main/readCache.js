'use strict';
/** TGDrive's own read cache: fixed-size blocks on disk, keyed by the
 *  exact version of a file they came from.
 *
 *  This exists because Explorer is not a polite reader. Opening a
 *  folder of videos makes the thumbnail generator seek into every
 *  file — a little at the head, often a little at the tail where the
 *  moov atom lives, sometimes a frame in the middle. Those reads are
 *  small, but before this cache (and the range reads in
 *  driveService.js) each one downloaded the whole video from
 *  Telegram, every time, because rclone's minimal VFS cache keeps
 *  almost nothing between opens.
 *
 *  Blocks rather than whole files, because a thumbnail needs two
 *  blocks of a 2 GB video, not the video. The key carries the
 *  channel, file id, version, size, and the Telegram message ids, so
 *  a changed file can never be served stale bytes — it simply has a
 *  different key, and the old blocks age out through eviction.
 *  Encrypted files never come here at all: their plaintext belongs
 *  in memory, not on disk. */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const BLOCK_SIZE = 512 * 1024; // one Telegram upload.getFile request

function cacheKey(channelId, entry) {
  const parts = [...(entry.parts || [])].sort((a, b) => a.index - b.index)
    .map((p) => `${p.index}:${p.messageId}:${p.length}`).join(',');
  return crypto.createHash('sha256')
    .update(`${channelId}|${entry.fileId}|v${entry.version || 1}|${entry.size}|${parts}`)
    .digest('hex');
}

/** A tiny concurrency cap. Explorer will happily ask for sixty-nine
 *  thumbnails at once; Telegram answers that kind of enthusiasm with
 *  a flood wait, which looks exactly like a frozen folder. */
class Limiter {
  constructor(max) { this.max = Math.max(1, max); this.active = 0; this.queue = []; this.peak = 0; }
  async run(fn) {
    if (this.active >= this.max) await new Promise((resolve) => this.queue.push(resolve));
    this.active++; this.peak = Math.max(this.peak, this.active);
    try { return await fn(); }
    finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

class ReadCache {
  /** dir and limit are getters, not values: the user can move the
   *  cache folder or change its size in Settings while TGDrive runs,
   *  and a cache that captured the old answer at startup would keep
   *  writing to C: long after they moved it to D:. */
  constructor({ getDir, getLimitBytes, blockSize = BLOCK_SIZE }) {
    this.getDir = getDir; this.getLimitBytes = getLimitBytes; this.blockSize = blockSize;
    this._index = null;      // Map(absPath -> {size, at}), scanned lazily once per dir
    this._indexDir = null;
    this._scanning = null;
  }
  dir() { return path.join(this.getDir(), 'read-cache'); }
  _path(key, block) { return path.join(this.dir(), key.slice(0, 2), key, `${block}.blk`); }
  reset() { this._index = null; this._indexDir = null; }

  async _ensureIndex() {
    const dir = this.dir();
    if (this._index && this._indexDir === dir) return this._index;
    if (!this._scanning) {
      this._scanning = (async () => {
        const index = new Map();
        const walk = async (d) => {
          let items; try { items = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
          for (const it of items) {
            const p = path.join(d, it.name);
            if (it.isDirectory()) await walk(p);
            else if (it.name.endsWith('.blk')) {
              try { const s = await fsp.stat(p); index.set(p, { size: s.size, at: s.mtimeMs }); } catch { /* vanished mid-scan */ }
            }
          }
        };
        await walk(dir);
        this._index = index; this._indexDir = dir;
        return index;
      })().finally(() => { this._scanning = null; });
    }
    return this._scanning;
  }

  /** A block only counts if it's exactly the length it should be.
   *  A torn write from a crash must be a miss, never short bytes
   *  handed to a video player. */
  async get(key, block, expectedLength) {
    const file = this._path(key, block);
    let buf;
    try { buf = await fsp.readFile(file); } catch { return null; }
    if (buf.length !== expectedLength) {
      if (this._index) this._index.delete(file);
      fsp.unlink(file).catch(() => {});
      return null;
    }
    // Least-recently-used needs the "used" part. The touch is
    // fire-and-forget; a thumbnail shouldn't wait on bookkeeping.
    const now = Date.now();
    if (this._index && this._index.has(file)) this._index.get(file).at = now;
    fsp.utimes(file, new Date(now), new Date(now)).catch(() => {});
    return buf;
  }

  async put(key, block, buf) {
    const limit = this.getLimitBytes();
    if (!buf.length || buf.length > limit) return; // a block that can't fit isn't cached
    const file = this._path(key, block);
    try {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fsp.writeFile(tmp, buf);
      await fsp.rename(tmp, file); // readers see a whole block or nothing
    } catch { return; /* a cache that can't write just means a slower read */ }
    const index = await this._ensureIndex();
    index.set(file, { size: buf.length, at: Date.now() });
    await this._evict(file);
  }

  async _evict(keep) {
    const limit = this.getLimitBytes();
    const index = this._index;
    if (!index) return;
    let total = 0; for (const v of index.values()) total += v.size;
    if (total <= limit) return;
    // Evict down to 90% so a folder of thumbnails doesn't rescan the
    // index on every single block once the cache is full.
    const target = Math.floor(limit * 0.9);
    const oldest = [...index].sort((a, b) => a[1].at - b[1].at);
    for (const [file, v] of oldest) {
      if (total <= target) break;
      if (file === keep) continue; // never evict the block just fetched
      index.delete(file); total -= v.size;
      await fsp.unlink(file).catch(() => {});
    }
  }

  async usage() {
    const index = await this._ensureIndex();
    let bytes = 0; for (const v of index.values()) bytes += v.size;
    return { bytes, blocks: index.size };
  }
}

module.exports = { ReadCache, Limiter, cacheKey, BLOCK_SIZE };
