'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { WebDavServer } = require('../src/main/webdav');

// A tiny in-memory stand-in for DriveService, so the HTTP layer gets a
// real workout without a Telegram account.
function fakeDrive() {
  const files = new Map([['Photos/cat.jpg', Buffer.from('jpeg-bytes')]]);
  const folder = { id: 'f1', name: 'Photos', createdAt: 1, lastSyncAt: 2 };
  return {
    files, folderByName: (n) => n === 'Photos' ? folder : null,
    listDir: () => ({ dirs: [], files: [...files.keys()].map((p) => ({ relPath: p.split('/').slice(1).join('/'), size: files.get(p).length, mtimeMs: 5 })) }),
    fileEntry: (f, rel) => files.has(`Photos/${rel}`) ? { relPath: rel, size: files.get(`Photos/${rel}`).length, mtimeMs: 5 } : null,
    readFile: async (f, e) => files.get(`Photos/${e.relPath}`),
    writeFile: async (f, rel, tmp) => { files.set(`Photos/${rel}`, fs.readFileSync(tmp)); },
    deleteFile: async (f, rel) => files.delete(`Photos/${rel}`),
    mkdir: () => {}, rmdir: () => {}, createFolder: async () => {}, removeFromDrive: async () => {},
    rootFolder: async () => ({ id: 'root', name: 'TGDrive', isRoot: true }),
    rootListing: () => ({ active: [] }),
    dirExists: (f, rel) => !rel,
    beginUploadTransfer: () => ({}), transferProgress: () => {}, failTransfer: () => {},
  };
}
test('webdav: auth, list, read, write, delete', async (t) => {
  const drive = fakeDrive();
  const store = { data: { folders: [{ id:'f1', name:'Photos', createdAt:1 }] }, log: () => {} };
  const dav = new WebDavServer({ drive, store, cacheDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tgd-')) });
  const url = await dav.start(); t.after(() => dav.stop());
  const auth = { Authorization: 'Basic ' + Buffer.from(`tgdrive:${dav.password}`).toString('base64') };
  assert.equal((await fetch(url, { method: 'PROPFIND' })).status, 401);
  const root = await (await fetch(url, { method: 'PROPFIND', headers: { ...auth, Depth: '1' } })).text();
  assert.match(root, /Photos/);
  const listing = await (await fetch(url + 'Photos/', { method: 'PROPFIND', headers: auth })).text();
  assert.match(listing, /cat\.jpg/); assert.match(listing, /getcontentlength>10</);
  assert.equal(await (await fetch(url + 'Photos/cat.jpg', { headers: auth })).text(), 'jpeg-bytes');
  const ranged = await fetch(url + 'Photos/cat.jpg', { headers: { ...auth, Range: 'bytes=0-3' } });
  assert.equal(ranged.status, 206); assert.equal(await ranged.text(), 'jpeg');
  assert.equal((await fetch(url + 'Photos/new.txt', { method: 'PUT', headers: auth, body: 'hello' })).status, 201);
  assert.equal(drive.files.get('Photos/new.txt').toString(), 'hello');
  assert.equal((await fetch(url + 'Photos/new.txt', { method: 'DELETE', headers: auth })).status, 204);
  assert.equal((await fetch(url + 'Photos/missing.txt', { headers: auth })).status, 404);
  assert.equal((await fetch(url + 'Photos/cat.jpg', { method: 'LOCK', headers: auth })).status, 501);
});
