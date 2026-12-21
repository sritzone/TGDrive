'use strict';
/** TGDrive's own small WebDAV server, bound to 127.0.0.1 with a random
 *  password each run. rclone mounts this as the Windows drive letter;
 *  nothing on the network can reach it.
 *
 *  Implemented: OPTIONS, PROPFIND (depth 0/1), HEAD, GET (with Range),
 *  PUT, DELETE (files go to the Recycle Bin), MKCOL, MOVE for files and
 *  top-level folder renames.
 *  Not implemented: LOCK/UNLOCK and PROPPATCH. rclone doesn't need them
 *  for a mount, but apps that demand WebDAV locking should use TGDrive's
 *  disk-cache upload mode, where rclone's VFS provides the local handle.
 *  GET streams. A Range request fetches only the blocks it touches
 *  (driveService.readRange, disk-cached), which is what makes a
 *  folder of videos open in seconds instead of downloading every
 *  video whole to draw its thumbnail. */
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { safeRelPath } = require('../core/rules');
const { mimeForName } = require('../core/mediaNames');

/** Telegram has no quota, but Windows needs a number, and "no number"
 *  is why This PC showed Z: with no bar and no size at all. Used bytes
 *  are always the real total from the listings. Available is honest
 *  headroom rather than a pretend capacity: a constant 1 TiB beyond
 *  whatever is used, so the total grows with the drive, the bar means
 *  something, and Explorer never refuses a realistic copy for lack of
 *  space. rclone's WebDAV backend does read these RFC 4331 properties
 *  (it PROPFINDs the root for exactly them), and its VFS caches the
 *  figure for --dir-cache-time — 30s in TGDrive's mount — so the size
 *  follows changes within half a minute instead of freezing at mount. */
const QUOTA_HEADROOM = 1024 ** 4; // 1 TiB
function quotaFor(usedBytes) {
  const used = Math.max(0, Number(usedBytes) || 0);
  return { used, available: QUOTA_HEADROOM, total: used + QUOTA_HEADROOM };
}

/** One HTTP byte range, or null for "send the whole file".
 *  rclone sends single ranges (start-end, start-, and the suffix
 *  form for tails), so multi-range requests get the honest simple
 *  answer — the whole file — rather than a multipart body nothing
 *  here asked for. A range that starts past the end is unsatisfiable,
 *  which is a 416, not a quiet empty 206. */
function parseRange(header, size) {
  if (!header || size <= 0) return header && /^bytes=/i.test(header) ? { unsatisfiable: true } : null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(header).trim());
  if (!m || (!m[1] && !m[2])) return null; // malformed or multi-range: ignore the header
  if (!m[1]) { // bytes=-N, the last N bytes
    const n = Number(m[2]);
    if (!n) return { unsatisfiable: true };
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  if (start >= size) return { unsatisfiable: true };
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (end < start) return { unsatisfiable: true };
  return { start, end };
}

const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const href = (parts) => '/' + parts.filter(Boolean).map(encodeURIComponent).join('/');

function propfindXml(items) {
  const body = items.map((it) => `  <D:response>
    <D:href>${esc(it.href)}${it.isDir && !it.href.endsWith('/') ? '/' : ''}</D:href>
    <D:propstat><D:prop>
      <D:displayname>${esc(it.name)}</D:displayname>
      <D:resourcetype>${it.isDir ? '<D:collection/>' : ''}</D:resourcetype>
      ${it.isDir ? '' : `<D:getcontentlength>${it.size || 0}</D:getcontentlength><D:getcontenttype>${esc(it.mimeType || mimeForName(it.name))}</D:getcontenttype>`}
      ${it.quota ? `<D:quota-used-bytes>${it.quota.used}</D:quota-used-bytes><D:quota-available-bytes>${it.quota.available}</D:quota-available-bytes>` : ''}
      <D:getlastmodified>${new Date(it.mtimeMs || Date.now()).toUTCString()}</D:getlastmodified>
      <D:creationdate>${new Date(it.mtimeMs || Date.now()).toISOString()}</D:creationdate>
    </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
  </D:response>`).join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">\n${body}\n</D:multistatus>`;
}

class WebDavServer {
  constructor({ drive, store, cacheDir }) {
    this.drive = drive; this.store = store; this.cacheDir = cacheDir;
    this.password = crypto.randomBytes(18).toString('base64url');
    this.server = null; this.port = null;
  }
  get url() { return `http://127.0.0.1:${this.port}/`; }

  async start() {
    if (this.server) return this.url;
    this.server = http.createServer((req, res) => this._handle(req, res).catch((e) => {
      if (!/reconnecting|still connecting/i.test(e.message)) this.store.log('error', `Drive request failed (${req.method} ${req.url})`, e.message);
      if (!res.headersSent) {
        const offline = /reconnecting|No connection|didn't answer|still connecting/i.test(e.message);
        // 503 + Retry-After is "wait", where 500 was "broken". The
        // mount stays up either way; rclone just stops shouting.
        res.writeHead(offline ? 503 : /rate-limit|429/.test(e.message) ? 429 : /403|refused/.test(e.message) ? 403 : 500,
          { 'Content-Type': 'text/plain', ...(offline ? { 'Retry-After': '5' } : {}) });
      }
      res.end(e.message);
    }));
    // Node's default request timeout is five minutes. A big copy can
    // legitimately take longer than that to arrive, and killing it
    // mid-PUT looks exactly like "the transfer never happens".
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 60000;
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    return this.url;
  }
  /** The drive is going away, so copies riding on it stop claiming
   *  to be at 84%. One that still lands can settle its row after. */
  interruptTransfers(reason) { if (this.drive.interruptDriveTransfers) this.drive.interruptDriveTransfers(reason || 'The drive was unmounted before this copy finished.'); }
  async stop() { this.interruptTransfers(); if (this.server) await new Promise((r) => this.server.close(r)); this.server = null; this.port = null; }

  _auth(req) {
    const h = req.headers.authorization || '';
    if (!h.startsWith('Basic ')) return false;
    const [u, p] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
    const given = Buffer.from(p || ''), want = Buffer.from(this.password);
    return u === 'tgdrive' && given.length === want.length && crypto.timingSafeEqual(given, want);
  }
  _parse(url) {
    const parts = decodeURIComponent(new URL(url, 'http://x').pathname).split('/').filter(Boolean);
    // Trailing slashes (rclone sends MKCOL /Test/) and double slashes
    // vanish here; the empty rel that leaves behind is handled as
    // "the collection itself", never fed to the path validator.
    return { folderName: parts[0] || null, rel: parts.slice(1).join('/'), parts };
  }

  async _handle(req, res) {
    if (!this._auth(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="TGDrive"' }); return res.end(); }
    let { folderName, rel } = this._parse(req.url);
    const depth = req.headers.depth === '0' ? 0 : 1;

    if (req.method === 'OPTIONS') {
      res.writeHead(200, { DAV: '1', Allow: 'OPTIONS,PROPFIND,GET,HEAD,PUT,DELETE,MKCOL,MOVE' }); return res.end();
    }
    if (req.method === 'PROPFIND') return this._propfind(req, res, folderName, rel, depth);

    if (!folderName) { res.writeHead(405); return res.end(); }
    let folder = this.drive.folderByName(folderName);

    if (req.method === 'MKCOL') {
      // The bug from Safi's log, exactly: rclone sent MKCOL /Test/ for
      // a folder that already existed, the empty rel fell through to
      // mkdir(), and safeRelPath('') said "Unsafe path." rclone then
      // retried every two seconds and the copy never started. An
      // existing collection is a success as far as a copy is
      // concerned, so say so and let the files come.
      if (!rel) {
        if (folder) { res.writeHead(201); return res.end(); }
        const root = await this.drive.rootFolder().catch(() => null);
        if (root && this.drive.fileEntry(root, folderName)) { res.writeHead(409); return res.end(); }
        await this.drive.createFolder(folderName); res.writeHead(201); return res.end();
      }
      if (!folder) { res.writeHead(409); return res.end(); }
      if (this.drive.fileEntry(folder, rel)) { res.writeHead(409); return res.end(); }
      this.drive.mkdir(folder, rel); res.writeHead(201); return res.end(); // idempotent
    }

    // One path segment that isn't a folder is a file on the drive
    // itself (Z:\\photo.jpg). Those used to 404 here.
    let targetRel = rel;
    if (!folder && !rel) { folder = await this.drive.rootFolder(); targetRel = folderName; }
    if (!folder) {
      this.store.log('error', `Drive ${req.method} for a folder that isn't there: ${folderName}`, req.url);
      res.writeHead(404); return res.end();
    }
    rel = targetRel;

    if (req.method === 'GET' || req.method === 'HEAD') {
      const entry = this.drive.fileEntry(folder, rel);
      if (!entry) { res.writeHead(404); return res.end(); }
      const type = mimeForName(entry.relPath, entry.mimeType);
      if (req.method === 'HEAD') { res.writeHead(200, { 'Content-Length': entry.size, 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Last-Modified': new Date(entry.mtimeMs).toUTCString() }); return res.end(); }
      const range = parseRange(req.headers.range, entry.size);
      if (range && range.unsatisfiable) { res.writeHead(416, { 'Content-Range': `bytes */${entry.size}`, 'Accept-Ranges': 'bytes' }); return res.end(); }
      const start = range ? range.start : 0;
      const end = range ? range.end : entry.size - 1;
      // Stream block by block. The first chunk is fetched BEFORE the
      // headers go out, so a Telegram failure is still a clean 500
      // rclone can retry, not a truncated 206 it has to guess about.
      const source = typeof this.drive.readRange === 'function'
        ? this.drive.readRange(folder, entry, start, end)
        : (async function* (drive) { const buf = await drive.readFile(folder, entry); if (entry.size) yield buf.subarray(start, end + 1); })(this.drive);
      const iterator = source[Symbol.asyncIterator]();
      let step = await iterator.next();
      res.writeHead(range ? 206 : 200, {
        'Content-Type': type, 'Accept-Ranges': 'bytes',
        'Content-Length': entry.size ? end - start + 1 : 0,
        'Last-Modified': new Date(entry.mtimeMs).toUTCString(),
        ...(range ? { 'Content-Range': `bytes ${start}-${end}/${entry.size}` } : {}),
      });
      let gone = false;
      res.on('close', () => { gone = true; });
      try {
        while (!step.done && !gone) {
          if (!res.write(step.value)) await new Promise((r) => { res.once('drain', r); res.once('close', r); });
          if (gone) break; // Explorer changed its mind; the cached blocks keep what arrived
          step = await iterator.next();
        }
      } catch (e) {
        // Headers are out, so the only honest signal left is cutting
        // the connection. rclone sees a short read and retries, and
        // the Log says why.
        this.store.log('error', `Reading ${entry.relPath} stopped partway`, e.message);
        res.destroy();
        return;
      } finally { if (iterator.return) iterator.return().catch(() => {}); }
      return res.end();
    }

    if (req.method === 'PUT') {
      if (!rel || !safeRelPath(rel)) { res.writeHead(400); return res.end('That path is not a file TGDrive can store.'); }
      if (this.drive.dirExists(folder, rel) && !this.drive.fileEntry(folder, rel)) { res.writeHead(409); return res.end('A folder already has that name.'); }
      const total = Number(req.headers['content-length']) || 0;
      // Visible from the first byte. Buffering the whole PUT before
      // registering anything meant Transfers showed nothing for most
      // of a big copy, even when the bytes were moving fine.
      const transfer = this.drive.beginUploadTransfer(folder, rel, total);
      this.store.log('upload', `Copy started: ${rel}${total ? ` (${total} bytes)` : ''}`, folder.isRoot ? 'TGDrive drive' : folder.name);
      // Keep the real filename: it's what Telegram shows in the
      // channel, and "put-<uuid>" told nobody anything.
      const dir = path.join(this.cacheDir, `put-${crypto.randomUUID()}`);
      await fsp.mkdir(dir, { recursive: true });
      const tmp = path.join(dir, path.basename(rel));
      try {
        let received = 0;
        await new Promise((resolve, reject) => {
          const w = fs.createWriteStream(tmp);
          req.on('data', (c) => { received += c.length; if (total) this.drive.transferProgress(transfer, Math.min(1, received / total) * 0.5); });
          req.on('error', reject); req.on('aborted', () => reject(new Error('The copy was cancelled before it finished arriving.')));
          w.on('error', reject); w.on('finish', resolve); req.pipe(w);
        });
        const existed = !!this.drive.fileEntry(folder, rel);
        await this.drive.writeFile(folder, rel, tmp, { mtimeMs: req.headers['x-oc-mtime'] ? Number(req.headers['x-oc-mtime']) * 1000 : Date.now(), transfer });
        res.writeHead(existed ? 204 : 201); return res.end();
      } catch (e) {
        this.drive.failTransfer(transfer, e.message);
        throw e; // 500 to rclone, error in Transfers and the Log
      } finally { fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
    }

    if (req.method === 'DELETE') {
      if (!rel) { await this.drive.removeFromDrive(folder.id); res.writeHead(204); return res.end(); }
      const done = await this.drive.deleteFile(folder, rel);
      if (!done) {
        if (!this.drive.dirExists(folder, rel)) { res.writeHead(404); return res.end(); }
        const walk = (d) => { const { dirs, files } = this.drive.listDir(folder, d); return [...files, ...dirs.flatMap((x) => walk(d ? `${d}/${x}` : x))]; };
        for (const f of walk(rel)) await this.drive.deleteFile(folder, f.relPath);
        this.drive.rmdir(folder, rel);
      }
      res.writeHead(204); return res.end();
    }

    if (req.method === 'MOVE') {
      const dest = this._parse(req.headers.destination || '');
      if (!rel && dest.folderName && !dest.rel && !folder.isRoot) { await this.drive.renameFolder(folder.id, dest.folderName); res.writeHead(201); return res.end(); }
      const entry = this.drive.fileEntry(folder, rel);
      let destFolder = dest.folderName ? this.drive.folderByName(dest.folderName) : null;
      let destRel = dest.rel;
      if (!destFolder && dest.folderName && !dest.rel) { destFolder = await this.drive.rootFolder(); destRel = dest.folderName; }
      if (!entry || !destFolder || !destRel) { res.writeHead(404); return res.end(); }
      const dir = path.join(this.cacheDir, `move-${crypto.randomUUID()}`);
      await fsp.mkdir(dir, { recursive: true });
      const tmp = path.join(dir, path.basename(destRel));
      await fsp.writeFile(tmp, await this.drive.readFile(folder, entry));
      try { await this.drive.writeFile(destFolder, destRel, tmp, { mtimeMs: entry.mtimeMs }); }
      finally { fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
      await this.drive.deleteFile(folder, rel);
      res.writeHead(201); return res.end();
    }

    res.writeHead(501, { 'Content-Type': 'text/plain' });
    return res.end(`${req.method} is not implemented by TGDrive's WebDAV layer.`);
  }

  async _propfind(req, res, folderName, rel, depth) {
    const send = (items) => { const xml = propfindXml(items); res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', 'Content-Length': Buffer.byteLength(xml) }); res.end(xml); };
    if (!folderName) {
      const root = { href: '/', name: 'TGDrive', isDir: true, mtimeMs: Date.now(), quota: quotaFor(this.drive.stats ? this.drive.stats().bytes : 0) };
      if (!depth) return send([root]);
      // Root files belong in the drive listing, beside the folders.
      const rf = await this.drive.rootFolder().catch(() => null);
      const files = rf ? this.drive.rootListing().active : [];
      return send([root,
        ...this.store.data.folders.map((f) => ({ href: href([f.name]), name: f.name, isDir: true, mtimeMs: f.lastSyncAt || f.createdAt })),
        ...files.map((f) => ({ href: href([f.relPath]), name: f.relPath, isDir: false, size: f.size, mtimeMs: f.mtimeMs, mimeType: mimeForName(f.relPath, f.mimeType) }))]);
    }
    const folder = this.drive.folderByName(folderName);
    if (!folder && !rel) {
      const rf = await this.drive.rootFolder().catch(() => null);
      const entry = rf && this.drive.fileEntry(rf, folderName);
      if (!entry) { res.writeHead(404); return res.end(); }
      return send([{ href: href([folderName]), name: folderName, isDir: false, size: entry.size, mtimeMs: entry.mtimeMs, mimeType: mimeForName(entry.relPath, entry.mimeType) }]);
    }
    if (!folder) { res.writeHead(404); return res.end(); }
    const entry = rel ? this.drive.fileEntry(folder, rel) : null;
    if (entry) return send([{ href: href([folderName, ...rel.split('/')]), name: rel.split('/').pop(), isDir: false, size: entry.size, mtimeMs: entry.mtimeMs, mimeType: mimeForName(entry.relPath, entry.mimeType) }]);
    // A name that isn't there must say 404. Answering with an invented
    // directory is how rclone decides a new file already exists as a
    // folder, and then the copy has nowhere to go.
    if (rel && !this.drive.dirExists(folder, rel)) { res.writeHead(404); return res.end(); }
    const self = { href: href([folderName, ...(rel ? rel.split('/') : [])]), name: rel ? rel.split('/').pop() : folderName, isDir: true, mtimeMs: folder.lastSyncAt || folder.createdAt };
    if (!depth) return send([self]);
    const { dirs, files } = this.drive.listDir(folder, rel);
    return send([self,
      ...dirs.map((d) => ({ href: href([folderName, ...(rel ? rel.split('/') : []), d]), name: d, isDir: true, mtimeMs: Date.now() })),
      ...files.map((f) => ({ href: href([folderName, ...f.relPath.split('/')]), name: f.relPath.split('/').pop(), isDir: false, size: f.size, mtimeMs: f.mtimeMs, mimeType: mimeForName(f.relPath, f.mimeType) })),
    ]);
  }
}
module.exports = { WebDavServer, propfindXml, quotaFor, QUOTA_HEADROOM, parseRange };
