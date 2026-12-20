'use strict';
/** Session storage. On Windows, Electron safeStorage encrypts with DPAPI,
 *  so the Telegram session is tied to the Windows user account and is
 *  useless if the file is copied elsewhere. If safeStorage isn't
 *  available we still refuse to store plaintext silently: the file is
 *  marked plain, permissions are tightened where the OS allows, and the
 *  UI shows a warning. API hash gets the same treatment. */
const fs = require('node:fs');
const path = require('node:path');

class Secrets {
  constructor(dir, safeStorage) {
    this.file = path.join(dir, 'session.json');
    this.safe = safeStorage && safeStorage.isEncryptionAvailable() ? safeStorage : null;
  }
  get encrypted() { return !!this.safe; }
  save(obj) {
    const plain = JSON.stringify(obj);
    const payload = this.safe
      ? { v: 1, enc: true, data: this.safe.encryptString(plain).toString('base64') }
      : { v: 1, enc: false, data: Buffer.from(plain, 'utf8').toString('base64') };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(payload), { mode: 0o600 });
  }
  load() {
    try {
      const p = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (p.enc) { if (!this.safe) return null; return JSON.parse(this.safe.decryptString(Buffer.from(p.data, 'base64'))); }
      return JSON.parse(Buffer.from(p.data, 'base64').toString('utf8'));
    } catch { return null; }
  }
  clear() { try { fs.unlinkSync(this.file); } catch { /* already gone */ } }
}
module.exports = { Secrets };
