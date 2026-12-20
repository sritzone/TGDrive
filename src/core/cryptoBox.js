'use strict';
/** Optional client-side encryption, off unless the user turns it on.
 *  AES-256-GCM with a scrypt-derived key. Format:
 *    "TGDENC1\n" + base64(JSON {salt,iv,tag}) + "\n" + ciphertext
 *  There is no recovery path by design: TGDrive never sees a server,
 *  so a forgotten password really does mean the files are gone. */
const crypto = require('node:crypto');
const MAGIC = 'TGDENC1\n';

function deriveKey(password, salt) {
  return crypto.scryptSync(String(password), salt, 32, { N: 16384, r: 8, p: 1 });
}
function encryptBuffer(buf, password) {
  if (!password || String(password).length < 6) throw new Error('Encryption password must be at least 6 characters.');
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(password, salt), iv);
  const body = Buffer.concat([cipher.update(buf), cipher.final()]);
  const head = Buffer.from(JSON.stringify({ salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') })).toString('base64');
  return Buffer.concat([Buffer.from(MAGIC + head + '\n', 'utf8'), body]);
}
function isEncrypted(buf) { return Buffer.isBuffer(buf) && buf.subarray(0, MAGIC.length).toString('utf8') === MAGIC; }
function decryptBuffer(buf, password) {
  if (!isEncrypted(buf)) return buf;
  const nl = buf.indexOf(0x0a, MAGIC.length);
  if (nl < 0) throw new Error('Encrypted file is damaged (no header).');
  const h = JSON.parse(Buffer.from(buf.subarray(MAGIC.length, nl).toString('utf8'), 'base64').toString('utf8'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(password, Buffer.from(h.salt, 'base64')), Buffer.from(h.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(h.tag, 'base64'));
  try { return Buffer.concat([decipher.update(buf.subarray(nl + 1)), decipher.final()]); }
  catch { throw new Error('Could not decrypt this file. The password may be wrong, or the file is damaged.'); }
}
/** Random-looking remote name, so an encrypted channel doesn't leak
 *  what the files are called. The real path lives in the (encrypted) index. */
function randomRemoteName() { return crypto.randomBytes(16).toString('hex') + '.tgd'; }

module.exports = { encryptBuffer, decryptBuffer, isEncrypted, randomRemoteName, MAGIC };
