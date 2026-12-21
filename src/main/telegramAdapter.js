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
const { ConnectionManager, channelUpdate } = require('./connection');

const CHANNEL_PREFIX = 'TGDrive · ';
const INDEX_TITLE = 'TGDrive'; // private index channel; pinned index file lives here

function loadGramJS() {
  try {
    const { TelegramClient, Api, helpers } = require('telegram');
    const { StringSession } = require('telegram/sessions');
    return { TelegramClient, Api, StringSession, helpers };
  } catch (e) {
    throw new Error('The "telegram" package is not installed. Run npm install first. (' + e.message + ')');
  }
}

/** Turn GramJS/Telegram errors into sentences a user can act on. */
function friendly(e) {
  const m = String((e && (e.errorMessage || e.message)) || e);
  const make = (msg) => { const err = new Error(msg); const c = /\b([A-Z][A-Z_]{3,})(?:_\d+)?\b/.exec(m); if (c) err.code = m.includes(c[0]) ? c[0].replace(/_\d+$/,'') : c[1]; err.telegram = m; return err; };
  if (/PHONE_CODE_INVALID/.test(m)) return make('That code is not right. Check Telegram and try again.');
  if (/PHONE_CODE_EXPIRED/.test(m)) return make('That code expired. Request a new one.');
  if (/PASSWORD_HASH_INVALID/.test(m)) return make('That two-step password is not right.');
  if (/API_ID_INVALID|API_HASH/.test(m)) return make('Telegram rejected your API key. Check the api_id and api_hash at my.telegram.org, then sign out and enter the pair again.');
  if (/FLOOD_WAIT_(\d+)/.test(m)) return make(`Telegram asked us to slow down. Try again in ${m.match(/FLOOD_WAIT_(\d+)/)[1]} seconds.`);
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|USER_DEACTIVATED/.test(m)) return make('This session was signed out in Telegram. Sign in again.');
  if (/\b429\b|TOO_MANY|RATE_LIMIT/.test(m)) return make('Telegram is rate-limiting this account (429). TGDrive will back off and retry later.');
  if (/\b403\b|CHAT_WRITE_FORBIDDEN|USER_BANNED|FORBIDDEN/.test(m)) return make('Telegram refused that action (403). The channel may be read-only for this account, or the account is restricted.');
  if (/ENOTFOUND|ETIMEDOUT|ECONNRESET|network/i.test(m)) return make('No connection to Telegram. Check your internet and try again.');
  if (/CHANNEL_INVALID/.test(m)) return make('Telegram says that channel is not valid anymore. It may already be deleted.');
  if (/CHANNEL_PRIVATE/.test(m)) return make('Telegram says this account is not in that channel, so TGDrive cannot delete it.');
  if (/CHANNEL_TOO_LARGE|CHANNEL_TOO_BIG/.test(m)) return make('Telegram will not delete a channel this large from an app. Delete it in Telegram itself.');
  if (/CHAT_ADMIN_REQUIRED|USER_ADMIN_INVALID/.test(m)) return make('Telegram will only let the channel owner delete it, and this account is not the owner.');
  return e instanceof Error && e.code ? e : make(m);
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
async function collect(iterable, ms, what, map) {
  // GramJS iterMessages/iterDialogs do NOT return an async generator.
  // They return a RequestIter, which has no next() of its own — only
  // [Symbol.asyncIterator]() hands you the {next} object. Calling
  // .next() on the RequestIter itself (what the first version of this
  // helper did) threw "iterator.next is not a function" on every
  // dialog scan and every channel read, so nothing loaded and no sync
  // ever reached Telegram. `for await` had hidden this, because it
  // calls Symbol.asyncIterator for you.
  const iterator = iterable && typeof iterable[Symbol.asyncIterator] === 'function'
    ? iterable[Symbol.asyncIterator]() : iterable;
  if (!iterator || typeof iterator.next !== 'function') throw new Error('Telegram returned something TGDrive cannot read. Please send this log line to SR IT Zone.');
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
    const { TelegramClient, Api, StringSession, helpers } = loadGramJS();
    this.Api = Api; this.helpers = helpers;
    // connectionRetries stays at GramJS's Infinity. Five attempts
    // sounded tidy and meant the sender gave up on a wifi that took
    // ten seconds to come back; its own ping loop (9s, wake-aware)
    // and auto-reconnect do the keeping-alive, we just stop
    // interrupting them.
    this.client = new TelegramClient(new StringSession(session || ''), this.apiId, this.apiHash, { connectionRetries: Infinity, retryDelay: 3000, autoReconnect: true, requestRetries: 5, downloadRetries: 5 });
    this.entities = new Map();   // channelId(string) -> GramJS entity
    this.me = null;
    this._inflight = new Map();  // same question asked twice = one request
    this._channelCache = new Map(); // channelId -> {at, messages}, seconds only
    this._messages = new Map();     // channel:message -> {msg, at}; a block read shouldn't pay for getMessages every time
    this._photos = new Map();       // channel:message -> Buffer; photos arrive whole, once
    this._scanCache = null;         // {at, scan}; dialogs don't change every minute
    this._indexChannel = null;
    this.onConnection = null;       // main.js: UI pill + catch-up work
    this.onChannelChanged = null;   // drive: refresh just that folder
    this.connection = new ConnectionManager({
      connect: () => this.client.connect(),
      onState: (st) => { if (this.onConnection) this.onConnection(st); },
    });
    // One raw handler for the client's whole life. GramJS delivers
    // connection state through it (-1/0/1) and channel message
    // updates; everything else is ignored unread. catchUp() in this
    // version is an empty TODO, so updates are a hint that makes
    // polling nearly free, never the only way TGDrive learns things.
    try {
      this.client.addEventHandler((update) => {
        if (update && typeof update.state === 'number' && !update.className) {
          this.connection.noteTransport(update.state === 1); return;
        }
        const changed = channelUpdate(update);
        if (changed && this.onChannelChanged) this.onChannelChanged(changed.channelId, changed.kind);
      });
    } catch { /* an older library without updates still polls fine */ }
  }

  /** One request per question. Refresh, the index, and a mount all
   *  used to ask Telegram for the same dialog list at once. */
  _once(key, fn) {
    if (!this._inflight.has(key)) this._inflight.set(key, Promise.resolve().then(fn).finally(() => this._inflight.delete(key)));
    return this._inflight.get(key);
  }
  _forget(channelId) { this._channelCache.delete(String(channelId)); }

  /** Wait up to twenty seconds, but never cancel the attempt. The
   *  old version timed connect() out and main.js then discarded the
   *  adapter, which is how one slow start became "connection keeps
   *  going away". */
  async connect() {
    if (await this.connection.wait(TIMEOUTS.connect)) return true;
    throw new Error('Telegram is still connecting. TGDrive will keep trying in the background.');
  }
  startConnecting() { return this.connection.start(); }
  waitForConnection(ms = 8000) { return this.connection.wait(ms); }
  connectionState() { return this.connection.status(); }
  /** Sleep/wake and wifi switches: GramJS wake-pings on its own, this
   *  just asks the question immediately instead of at the next ping.
   *  A failed check marks reconnecting; it never builds a new client. */
  async wake() {
    if (!this.connection.connected) { this.connection.start(); return; }
    try { await withTimeout(this.client.invoke(new this.Api.updates.GetState()), 8000, 'checking the connection'); }
    catch { this.connection.noteTransport(false); }
  }
  async disconnect() { this.connection.stop(); try { await this.client.disconnect(); } catch { /* closing anyway */ } }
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
      this.entities.set(String(chat.id), chat); this._scanCache = null;
      return { channelId: String(chat.id), title: chat.title };
    } catch (e) { throw friendly(e); }
  }

  /** One complete dialog scan, and the distinction that matters:
   *  `private` is what may become drive folders, `allIds` is every
   *  channel-like thing Telegram still lists (public, megagroup,
   *  forbidden included). A folder may only be treated as deleted
   *  when a scan that FINISHED doesn't contain it in allIds — a
   *  timeout throws out of collect() and never reaches that code,
   *  and a channel someone made public is absent from `private`
   *  but very much alive in `allIds`. */
  async scanChannels({ force = false, maxAgeMs = 10 * 60 * 1000 } = {}) {
    // The peer check used to scan every dialog every minute, because
    // ensureIndexChannel() did. Channels appear and vanish rarely;
    // a manual Sync now or a delete forces a fresh look.
    if (!force && this._scanCache && Date.now() - this._scanCache.at < maxAgeMs) return this._scanCache.scan;
    return this._once(force ? 'channel-scan-force' : 'channel-scan', async () => {
      let found;
      try {
        found = await collect(this.client.iterDialogs({}), TIMEOUTS.page, 'listing your channels', (d) => {
          const e = d.entity;
          if (!e || !/^Channel/.test(String(e.className || ''))) return null;
          if (e.className === 'Channel') this.entities.set(String(e.id), e);
          return { channelId: String(e.id), title: e.title || '', className: e.className,
            megagroup: !!e.megagroup, gigagroup: !!e.gigagroup, username: e.username || null, creator: !!e.creator };
        });
      } catch (e) { throw friendly(e); }
      const usable = found.filter((c) => c.className === 'Channel');
      const scan = {
        complete: true,
        all: found, allIds: found.map((c) => c.channelId),
        private: usable.filter((c) => !c.megagroup && !c.gigagroup && !c.username)
          .map((c) => ({ channelId: c.channelId, title: c.title, isIndex: c.title === INDEX_TITLE })),
        own: usable.filter((c) => typeof c.title === 'string' && (c.title.startsWith(CHANNEL_PREFIX) || c.title === INDEX_TITLE))
          .map((c) => ({ channelId: c.channelId, title: c.title })),
      };
      this._scanCache = { at: Date.now(), scan };
      return scan;
    });
  }
  /** Find TGDrive's own channels. Nothing else in the account is read. */
  async listOwnChannels() { return (await this.scanChannels()).own; }

  async channel(channelId) {
    if (this.entities.has(String(channelId))) return this.entities.get(String(channelId));
    await this.listPrivateChannels();
    const e = this.entities.get(String(channelId));
    if (!e) throw new Error('The Telegram channel for this folder was not found. It may have been deleted in Telegram.');
    return e;
  }

  async ensureIndexChannel() {
    if (this._indexChannel) return this._indexChannel;
    const own = await this.listOwnChannels();
    const hit = own.find((c) => c.title === INDEX_TITLE);
    if (hit) { this._indexChannel = hit; return hit; }
    const res = await this.client.invoke(new this.Api.channels.CreateChannel({
      title: INDEX_TITLE,
      about: 'TGDrive index. This private channel holds the pinned drive index and one small heartbeat per computer, so every machine sees the same drive. Please do not delete it.',
      megagroup: false,
    }));
    const chat = (res.chats || [])[0];
    this.entities.set(String(chat.id), chat);
    this._indexChannel = { channelId: String(chat.id), title: chat.title };
    return this._indexChannel;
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
  async readChannel(channelId, { sinceId = 0 } = {}) {
    const key = String(channelId);
    const hit = this._channelCache.get(key);
    if (!sinceId && hit && Date.now() - hit.at < 15000) return hit.messages;
    return this._once(`channel-${key}-${sinceId || 'full'}`, async () => {
      await this.waitForConnection(15000);
      const entity = await this.channel(channelId);
      let msgs;
      try {
        // minId is exclusive in telegram@2.22.2's iterator (it stops
        // at id <= minId), so sinceId = the newest id we already hold
        // fetches exactly what arrived after it, usually one page of
        // nothing. No sinceId = the full reconcile.
        msgs = await collect(this.client.iterMessages(entity, sinceId ? { minId: Number(sinceId) } : {}), TIMEOUTS.page, 'reading a folder from Telegram',
          (m) => ({ id: m.id, caption: m.message || '', message: m.message || '', dateMs: (m.date || 0) * 1000, hasMedia: !!m.media, document: documentInfo(m) }));
      } catch (e) { throw friendly(e); }
      msgs.reverse();
      if (!sinceId) this._channelCache.set(key, { at: Date.now(), messages: msgs });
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

  /** The raw GramJS message behind a file part, remembered briefly.
   *  Range reads ask for one block at a time, and a getMessages call
   *  per block would double the requests Explorer causes. File
   *  references expire eventually, so the memory is short and a
   *  reference error earns one fresh lookup (see downloadRange). */
  async _message(channelId, messageId, fresh = false) {
    const key = `${channelId}:${messageId}`;
    const hit = this._messages.get(key);
    if (!fresh && hit && Date.now() - hit.at < 20 * 60 * 1000) return hit.msg;
    const entity = await this.channel(channelId);
    const [msg] = await withTimeout(this.client.getMessages(entity, { ids: [messageId] }), TIMEOUTS.call, 'finding a file on Telegram');
    if (!msg || !msg.media) { this._messages.delete(key); throw new Error('That file part is no longer on Telegram.'); }
    if (this._messages.size > 500) this._messages.clear();
    this._messages.set(key, { msg, at: Date.now() });
    return msg;
  }

  async downloadPart(channelId, messageId, onProgress) {
    try {
      const msg = await this._message(channelId, messageId);
      const buf = await this.client.downloadMedia(msg, {
        progressCallback: onProgress ? (done, total) => onProgress(total ? Number(done) / Number(total) : 0) : undefined,
      });
      if (!buf) throw new Error('Telegram returned an empty download.');
      return Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    } catch (e) { throw friendly(e); }
  }

  /** Only the bytes that were asked for. This is the call that makes
   *  a folder of videos open in seconds: Explorer's thumbnail
   *  generator seeks to the head and tail of each file, and Telegram
   *  sends those blocks instead of sixty-nine whole videos.
   *
   *  Written against telegram@2.22.2's actual source, after the
   *  iterator lesson. client.iterDownload({file, offset, limit,
   *  chunkSize, requestSize}) returns a RequestIter (collect() knows
   *  that shape); offset is a big-integer, limit counts CHUNKS rather
   *  than bytes, and requestSize caps at 512 KB, which is Telegram's
   *  own upload.getFile ceiling. Three traps live in there:
   *
   *  1. `file` must be msg.media, not the message. utils.getFileInfo
   *     unwraps a Message to its media and then checks the ORIGINAL
   *     argument's class, so a Message falls through to "Cannot cast".
   *  2. The direct-iterator condition is loose enough to accept a
   *     small unaligned offset, and Telegram wants aligned ones. We
   *     align down to the request size ourselves and trim, so the
   *     question never comes up. Normal block reads are already
   *     aligned and pay nothing for this.
   *  3. Photos aren't documents. downloadMedia picks the largest
   *     photo size properly, where iterDownload would take whichever
   *     size happens to be last. Photos are small, so one whole
   *     download, remembered briefly, serves every block of it. */
  async downloadRange(channelId, messageId, start, length) {
    start = Math.max(0, Math.floor(start)); length = Math.max(0, Math.floor(length));
    if (!length) return Buffer.alloc(0);
    const attempt = async (fresh) => {
      const msg = await this._message(channelId, messageId, fresh);
      if (msg.media.photo && !msg.media.document) {
        const key = `${channelId}:${messageId}`;
        let whole = this._photos.get(key);
        if (!whole) {
          const buf = await this.client.downloadMedia(msg, {});
          if (!buf) throw new Error('Telegram returned an empty download.');
          whole = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
          if (this._photos.size > 16) this._photos.clear();
          this._photos.set(key, whole);
        }
        return whole.subarray(start, start + length);
      }
      const REQUEST = 512 * 1024;
      const aligned = Math.floor(start / REQUEST) * REQUEST;
      const skip = start - aligned;
      const chunks = Math.ceil((skip + length) / REQUEST);
      const iter = this.client.iterDownload({
        file: msg.media,
        offset: this.helpers.returnBigInt(aligned),
        limit: chunks,
        chunkSize: REQUEST,
        requestSize: REQUEST,
      });
      const pieces = await collect(iter, TIMEOUTS.page, 'reading part of a file from Telegram', (b) => (Buffer.isBuffer(b) ? b : Buffer.from(b)));
      return Buffer.concat(pieces).subarray(skip, skip + length);
    };
    try { return await attempt(false); }
    catch (e) {
      // An expired file reference is cured by asking for the message
      // again, exactly once. Everything else travels up as a sentence.
      if (/FILEREF|FILE_REFERENCE/i.test(String(e && (e.errorMessage || e.message)))) {
        try { return await attempt(true); } catch (e2) { throw friendly(e2); }
      }
      throw friendly(e);
    }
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
  async listPrivateChannels() { return (await this.scanChannels()).private; }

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
    // A fresh scan first. DeleteChannel wants an InputChannel, and
    // GramJS builds that from a Channel entity's id + accessHash —
    // a stale entity (or one from a session where the hash changed)
    // is how you earn CHANNEL_INVALID for a channel that's right
    // there. The scan also answers "already gone" honestly, which
    // is a success for Remove forever, not an error to show Safi.
    const scan = await this.scanChannels({ force: true });
    if (!scan.allIds.includes(String(channelId))) { this.entities.delete(String(channelId)); return { deleted: false, alreadyGone: true }; }
    const entity = this.entities.get(String(channelId));
    if (!entity) { const e = new Error('Telegram lists that channel but will not let this account open it, so TGDrive cannot delete it.'); e.code = 'CHANNEL_PRIVATE'; throw e; }
    try { await this.client.invoke(new this.Api.channels.DeleteChannel({ channel: entity })); }
    catch (e) {
      const err = friendly(e);
      // Telegram only lets the owner delete a channel, and it won't
      // delete a very large one from an app at all. Those aren't
      // "try again" errors, so mark them: the caller offers to
      // forget the folder permanently instead of looping forever.
      if (/CHANNEL_INVALID|CHANNEL_PRIVATE|CHANNEL_TOO_LARGE|CHANNEL_TOO_BIG|CHAT_ADMIN_REQUIRED|USER_ADMIN_INVALID/.test(String(err.code || '') + ' ' + String(err.telegram || ''))) err.permanent = true;
      throw err;
    }
    this.entities.delete(String(channelId)); this._forget(channelId); this._scanCache = null;
    return { deleted: true };
  }

  async createPrivateChannel(title, about) {
    const res = await this.client.invoke(new this.Api.channels.CreateChannel({ title, about: about || 'A TGDrive folder.', megagroup: false }));
    const chat = (res.chats || [])[0];
    if (!chat) throw new Error('Telegram created the channel but did not return it.');
    this.entities.set(String(chat.id), chat); this._scanCache = null;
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

module.exports = { TelegramAdapter, CHANNEL_PREFIX, INDEX_TITLE, friendly, documentInfo, withTimeout, collect, TIMEOUTS };
