'use strict';
/** Every GramJS call lives behind this adapter, so if Telegram changes
 *  an API, one file changes and the sync engine doesn't care.
 *
 *  Privacy rule baked in here: TGDrive only ever touches channels it
 *  created (their titles carry a TGDrive marker, or the exact channel id
 *  was saved when the folder was linked). Dialogs are scanned solely to
 *  resolve those channel ids after a restart. Chats are never read,
 *  imported, or synced. */
const { encodeCaption, encodeMachine } = require('../core/metadata');
const { mediaName } = require('../core/mediaNames');

const CHANNEL_PREFIX = 'TGDrive · ';
const INDEX_TITLE = 'TGDrive'; // private index channel; pinned index file lives here

function loadGramJS() {
  try {
    const { TelegramClient, Api } = require('telegram');
    const { StringSession } = require('telegram/sessions');
    return { TelegramClient, Api, StringSession };
  } catch (e) {
    throw new Error('The "telegram" package is not installed. Run npm install first. (' + e.message + ')');
  }
}

/** Turn GramJS/Telegram errors into sentences a user can act on. */
function friendly(e) {
  const m = String((e && (e.errorMessage || e.message)) || e);
  if (/PHONE_CODE_INVALID/.test(m)) return new Error('That code is not right. Check Telegram and try again.');
  if (/PHONE_CODE_EXPIRED/.test(m)) return new Error('That code expired. Request a new one.');
  if (/PASSWORD_HASH_INVALID/.test(m)) return new Error('That two-step password is not right.');
  if (/API_ID_INVALID|API_HASH/.test(m)) return new Error('Telegram rejected your API key. Check the api_id and api_hash at my.telegram.org, then sign out and enter the pair again.');
  if (/FLOOD_WAIT_(\d+)/.test(m)) return new Error(`Telegram asked us to slow down. Try again in ${m.match(/FLOOD_WAIT_(\d+)/)[1]} seconds.`);
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|USER_DEACTIVATED/.test(m)) return new Error('This session was signed out in Telegram. Sign in again.');
  if (/\b429\b|TOO_MANY|RATE_LIMIT/.test(m)) return new Error('Telegram is rate-limiting this account (429). TGDrive will back off and retry later.');
  if (/\b403\b|CHAT_WRITE_FORBIDDEN|USER_BANNED|FORBIDDEN/.test(m)) return new Error('Telegram refused that action (403). The channel may be read-only for this account, or the account is restricted.');
  if (/ENOTFOUND|ETIMEDOUT|ECONNRESET|network/i.test(m)) return new Error('No connection to Telegram. Check your internet and try again.');
  return e instanceof Error ? e : new Error(m);
}

/** A stuck GramJS call must become a sentence, not a hang. The
 *  underlying request may still finish later; nothing here cancels
 *  Telegram's side, it just stops TGDrive waiting forever. */
function withTimeout(promise, ms, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Telegram didn't answer while ${what} (${Math.round(ms / 1000)}s). Check the connection and try again.`)), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([Promise.resolve(promise), limit]).finally(() => clearTimeout(timer));
}

/** Iterate a GramJS async iterator, timing out each page rather than
 *  the whole walk — a channel with ten thousand messages may honestly
 *  take minutes, but no single page should take half a minute. */
async function collect(iterator, ms, what, map) {
  const out = [];
  for (;;) {
    const { value, done } = await withTimeout(iterator.next(), ms, what);
    if (done) return out;
    const item = map(value);
    if (item) out.push(item);
  }
}

const TIMEOUTS = { connect: 20000, user: 15000, page: 30000, call: 30000 };

/** What a message's media really is. Documents carry attributes —
 *  filename, video, audio, sticker — and Telegram-sent videos have no
 *  filename at all, so the name comes from core/mediaNames.js. Photo
 *  messages aren't documents; dropping them (the old behaviour) made
 *  a channel of phone photos look empty. downloadMedia handles both,
 *  so photos only needed a name and a size. */
function documentInfo(m) {
  const media = m && m.media;
  if (!media) return null;
  const dateMs = (m.date || 0) * 1000, caption = m.message || '';
  if (media.photo && !media.document) {
    const sizes = (media.photo.sizes || []).map((x) => Number(x.size) || (x.bytes ? x.bytes.length : 0) || 0);
    const size = Math.max(0, ...sizes);
    return { name: mediaName({ kind: 'photo', mimeType: 'image/jpeg', caption, dateMs }),
      size, mimeType: 'image/jpeg', kind: 'photo' };
  }
  const doc = media.document;
  if (!doc) return null;
  let filename = null, kind = 'file', title = null, performer = null;
  for (const a of doc.attributes || []) {
    if (a.className === 'DocumentAttributeFilename') filename = a.fileName;
    else if (a.className === 'DocumentAttributeVideo') kind = a.roundMessage ? 'videoNote' : 'video';
    else if (a.className === 'DocumentAttributeAudio') { kind = a.voice ? 'voice' : 'audio'; title = a.title || null; performer = a.performer || null; }
    else if (a.className === 'DocumentAttributeAnimated' && kind === 'file') kind = 'gif';
    else if (a.className === 'DocumentAttributeSticker') kind = 'sticker';
  }
  if (kind === 'file') {
    const mime = String(doc.mimeType || '');
    if (mime.startsWith('video/')) kind = 'video';
    else if (mime.startsWith('audio/')) kind = 'audio';
    else if (mime.startsWith('image/')) kind = mime === 'image/gif' ? 'gif' : 'photo';
  }
  return { name: mediaName({ filename, kind, mimeType: doc.mimeType, caption, dateMs, title, performer }),
    size: Number(doc.size) || 0, mimeType: doc.mimeType || 'application/octet-stream', kind };
}

class TelegramAdapter {
  constructor({ apiId, apiHash, session = '' }) {
    this.apiId = Number(apiId); this.apiHash = String(apiHash || '');
    if (!this.apiId || !this.apiHash) throw new Error('No API key yet. Add your own api_id and api_hash from my.telegram.org first.');
    const { TelegramClient, Api, StringSession } = loadGramJS();
    this.Api = Api;
    this.client = new TelegramClient(new StringSession(session || ''), this.apiId, this.apiHash, { connectionRetries: 5, retryDelay: 1500, autoReconnect: true });
    this.entities = new Map();   // channelId(string) -> GramJS entity
    this.me = null;
    this._inflight = new Map();  // same question asked twice = one request
    this._channelCache = new Map(); // channelId -> {at, messages}, seconds only
  }

  /** One request per question. Refresh, the index, and a mount all
   *  used to ask Telegram for the same dialog list at once. */
  _once(key, fn) {
    if (!this._inflight.has(key)) this._inflight.set(key, Promise.resolve().then(fn).finally(() => this._inflight.delete(key)));
    return this._inflight.get(key);
  }
  _forget(channelId) { this._channelCache.delete(String(channelId)); }

  async connect() { try { await withTimeout(this.client.connect(), TIMEOUTS.connect, 'connecting'); } catch (e) { throw friendly(e); } }
  async disconnect() { try { await this.client.disconnect(); } catch { /* closing anyway */ } }
  sessionString() { return this.client.session.save(); }

  async currentUser() {
    try {
      const me = await withTimeout(this.client.getMe(), TIMEOUTS.user, 'checking the signed-in account');
      if (!me) return null;
      this.me = { id: String(me.id), firstName: me.firstName || '', lastName: me.lastName || '', username: me.username || null, phone: me.phone || null, premium: !!me.premium };
      return this.me;
    } catch (e) {
      if (/AUTH_KEY|SESSION|UNAUTHORIZED/i.test(String(e && e.message))) return null;
      throw friendly(e);
    }
  }

  /** Phone sign-in. `ask(kind, hint)` must resolve with what the user typed
   *  for kind 'code' or 'password'; it should reject if they cancel. */
  async loginWithPhone(phone, ask) {
    await this.connect();
    try {
      await this.client.start({
        phoneNumber: async () => phone,
        phoneCode: async () => ask('code'),
        password: async (hint) => ask('password', hint),
        onError: (e) => { throw friendly(e); },
      });
    } catch (e) { throw friendly(e); }
    return this.currentUser();
  }

  /** QR sign-in. `onQr(url, expiresAtMs)` is called each time Telegram
   *  rotates the token (roughly every 30s), so the UI must redraw.
   *  `ask('password', hint)` covers accounts with two-step verification.
   *
   *  TODO(verify-on-windows): signInUserWithQrCode is GramJS's documented
   *  QR helper, but its exact callback payload has moved between versions.
   *  This code handles token as Buffer or string; if a future GramJS
   *  changes the shape again, this method is the only place to fix. */
  async loginWithQr(onQr, ask) {
    await this.connect();
    if (typeof this.client.signInUserWithQrCode !== 'function') {
      throw new Error('This GramJS version has no QR sign-in helper. Use the Phone tab, or update the telegram package.');
    }
    try {
      await this.client.signInUserWithQrCode(
        { apiId: this.apiId, apiHash: this.apiHash },
        {
          qrCode: async (code) => {
            const raw = code && (code.token != null ? code.token : code);
            const token = Buffer.isBuffer(raw) ? raw.toString('base64url') : String(raw);
            const expires = code && code.expires ? Number(code.expires) * 1000 : Date.now() + 30000;
            await onQr(`tg://login?token=${token}`, expires);
          },
          password: async (hint) => ask('password', hint),
          onError: (e) => { throw friendly(e); },
        },
      );
    } catch (e) { throw friendly(e); }
    return this.currentUser();
  }

  async logout() {
    try { await this.client.invoke(new this.Api.auth.LogOut()); } catch { /* session may already be dead */ }
    await this.disconnect();
  }

  // ---- channels -------------------------------------------------------
  async createFolderChannel(folderName) {
    try {
      const res = await this.client.invoke(new this.Api.channels.CreateChannel({
        title: folderName,
        about: 'Private TGDrive storage for one synced folder. TGDrive reads file captions here; editing messages by hand can break sync.',
        megagroup: false,
      }));
      const chat = (res.chats || []).find((c) => c.title === folderName) || (res.chats || [])[0];
      if (!chat) throw new Error('Telegram created the channel but did not return it. Try Refresh.');
      this.entities.set(String(chat.id), chat);
      return { channelId: String(chat.id), title: chat.title };
    } catch (e) { throw friendly(e); }
  }

  /** Find TGDrive's own channels. Nothing else in the account is read. */
  async listOwnChannels() {
    return this._once('own-channels', async () => {
      try {
        return await collect(this.client.iterDialogs({}), TIMEOUTS.page, 'listing your TGDrive channels', (d) => {
          const e = d.entity;
          if (!(e && e.className === 'Channel' && typeof e.title === 'string' && (e.title.startsWith(CHANNEL_PREFIX) || e.title === INDEX_TITLE))) return null;
          this.entities.set(String(e.id), e);
          return { channelId: String(e.id), title: e.title };
        });
      } catch (e) { throw friendly(e); }
    });
  }

  async channel(channelId) {
    if (this.entities.has(String(channelId))) return this.entities.get(String(channelId));
    await this.listPrivateChannels();
    const e = this.entities.get(String(channelId));
    if (!e) throw new Error('The Telegram channel for this folder was not found. It may have been deleted in Telegram.');
    return e;
  }

  async ensureIndexChannel() {
    const own = await this.listOwnChannels();
    const hit = own.find((c) => c.title === INDEX_TITLE);
    if (hit) return hit;
    const res = await this.client.invoke(new this.Api.channels.CreateChannel({
      title: INDEX_TITLE,
      about: 'TGDrive index. This private channel holds the pinned drive index and one small heartbeat per computer, so every machine sees the same drive. Please do not delete it.',
      megagroup: false,
    }));
    const chat = (res.chats || [])[0];
    this.entities.set(String(chat.id), chat);
    return { channelId: String(chat.id), title: chat.title };
  }

  async heartbeat(machine) {
    const idx = await this.ensureIndexChannel();
    const entity = await this.channel(idx.channelId);
    await this.client.sendMessage(entity, { message: encodeMachine(machine) });
    return idx;
  }
  async readIndex() {
    const idx = await this.ensureIndexChannel();
    return this.readChannel(idx.channelId);
  }

  // ---- files ----------------------------------------------------------
  /** All messages in a channel, oldest first. GramJS pages this
   *  itself (100 at a time); there's no honest limit to set, because
   *  the listing IS every message. A few seconds of memory cache
   *  stops refresh-then-sync-then-index reading the same channel
   *  three times in a row, and any write to the channel drops it,
   *  so a fresh upload is never hidden by it. */
  async readChannel(channelId) {
    const key = String(channelId);
    const hit = this._channelCache.get(key);
    if (hit && Date.now() - hit.at < 15000) return hit.messages;
    return this._once(`channel-${key}`, async () => {
      const entity = await this.channel(channelId);
      let msgs;
      try {
        msgs = await collect(this.client.iterMessages(entity, {}), TIMEOUTS.page, 'reading a folder from Telegram',
          (m) => ({ id: m.id, caption: m.message || '', message: m.message || '', dateMs: (m.date || 0) * 1000, hasMedia: !!m.media, document: documentInfo(m) }));
      } catch (e) { throw friendly(e); }
      msgs.reverse();
      this._channelCache.set(key, { at: Date.now(), messages: msgs });
      return msgs;
    });
  }

  async uploadPart(channelId, absPath, meta, onProgress) {
    const entity = await this.channel(channelId);
    try {
      const sent = await this.client.sendFile(entity, {
        file: absPath,
        caption: encodeCaption(meta),
        forceDocument: true,                       // never let Telegram recompress
        progressCallback: onProgress ? (p) => onProgress(Math.max(0, Math.min(1, Number(p) || 0))) : undefined,
      });
      const msg = Array.isArray(sent) ? sent[0] : sent;
      this._forget(channelId);
      return { messageId: msg.id };
    } catch (e) { throw friendly(e); }
  }

  async downloadPart(channelId, messageId, onProgress) {
    const entity = await this.channel(channelId);
    try {
      const [msg] = await this.client.getMessages(entity, { ids: [messageId] });
      if (!msg || !msg.media) throw new Error('That file part is no longer on Telegram.');
      const buf = await this.client.downloadMedia(msg, {
        progressCallback: onProgress ? (done, total) => onProgress(total ? Number(done) / Number(total) : 0) : undefined,
      });
      if (!buf) throw new Error('Telegram returned an empty download.');
      return Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    } catch (e) { throw friendly(e); }
  }

  /** Markers are ordinary text messages: tombstones and delete-forever. */
  async sendMarker(channelId, meta) {
    const entity = await this.channel(channelId);
    const m = await this.client.sendMessage(entity, { message: encodeCaption(meta) });
    this._forget(channelId);
    return { messageId: m.id };
  }

  async deleteMessages(channelId, ids) {
    if (!ids || !ids.length) return;
    const entity = await this.channel(channelId);
    try { await this.client.deleteMessages(entity, ids, { revoke: true }); } catch (e) { throw friendly(e); }
    this._forget(channelId);
  }
  /** Private broadcast channels only - never chats, groups, or Saved
   *  Messages. A private channel the user makes on their phone is how
   *  they add a drive folder from mobile, so TGDrive adopts those. */
  async listPrivateChannels() {
    return this._once('private-channels', async () => {
      try {
        return await collect(this.client.iterDialogs({}), TIMEOUTS.page, 'listing your private channels', (d) => {
          const e = d.entity;
          if (!e || e.className !== 'Channel') return null;
          if (e.megagroup || e.gigagroup || e.username) return null; // groups and public channels aren't drive folders
          this.entities.set(String(e.id), e);
          return { channelId: String(e.id), title: e.title, isIndex: e.title === INDEX_TITLE };
        });
      } catch (e) { throw friendly(e); }
    });
  }

  async renameChannel(channelId, title) {
    const entity = await this.channel(channelId).catch(async () => { await this.listPrivateChannels(); return this.entities.get(String(channelId)); });
    if (!entity) throw new Error('Channel not found.');
    try { await this.client.invoke(new this.Api.channels.EditTitle({ channel: entity, title })); entity.title = title; }
    catch (e) { throw friendly(e); }
  }

  /** Delete the channel itself, files and all. Only ever called from
   *  Remove forever on a folder the user already removed, after its
   *  own confirm. If Telegram refuses, the error travels up and the
   *  caller keeps the folder in the removed list. */
  async deleteChannel(channelId) {
    const entity = await this.channel(channelId);
    try { await this.client.invoke(new this.Api.channels.DeleteChannel({ channel: entity })); }
    catch (e) { throw friendly(e); }
    this.entities.delete(String(channelId));
  }

  async createPrivateChannel(title, about) {
    const res = await this.client.invoke(new this.Api.channels.CreateChannel({ title, about: about || 'A TGDrive folder.', megagroup: false }));
    const chat = (res.chats || [])[0];
    if (!chat) throw new Error('Telegram created the channel but did not return it.');
    this.entities.set(String(chat.id), chat);
    return { channelId: String(chat.id), title: chat.title };
  }

  async uploadRaw(channelId, absPath, caption, onProgress) {
    const entity = await this.channel(channelId);
    const sent = await this.client.sendFile(entity, { file: absPath, caption, forceDocument: true, progressCallback: onProgress });
    this._forget(channelId);
    return { messageId: (Array.isArray(sent) ? sent[0] : sent).id };
  }

  async pinMessage(channelId, messageId) {
    const entity = await this.channel(channelId);
    try { await this.client.pinMessage(entity, messageId, { notify: false }); }
    catch (e) {
      // Older GramJS: fall back to the raw call.
      try { await this.client.invoke(new this.Api.messages.UpdatePinnedMessage({ peer: entity, id: messageId, silent: true })); }
      catch { throw friendly(e); }
    }
  }
}

module.exports = { TelegramAdapter, CHANNEL_PREFIX, INDEX_TITLE, friendly, documentInfo, withTimeout, TIMEOUTS };
