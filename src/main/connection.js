'use strict';
/** One Telegram connection for the life of the app.
 *
 *  GramJS already owns the hard part, and telegram@2.22.2's source
 *  says so plainly: its update loop pings every nine seconds, asks
 *  for updates state every half hour so Telegram keeps delivering,
 *  notices a sleep-sized gap and wake-pings, and its sender
 *  reconnects itself with the same session. What broke that was us.
 *  We overrode connectionRetries from Infinity down to five, raced
 *  connect() against a twenty-second timeout, and then threw the
 *  whole adapter away when the timeout won — so a slow wifi at
 *  startup meant no client, no keepalive, no retry, and tasks off
 *  until the next restart. A timeout here only stops a CALLER
 *  waiting. The connection attempt underneath keeps going. */
class ConnectionManager {
  constructor({ connect, onState = null, retryDelays = [2000, 5000, 10000, 30000, 60000] }) {
    this._connect = connect;
    this.onState = onState;
    this.retryDelays = retryDelays;
    this.state = 'offline'; // offline | connecting | connected | reconnecting
    this.since = Date.now();
    this.lastError = null;
    this._attempt = null;   // the one in-flight connect, shared by everyone
    this._retryTimer = null;
    this._failures = 0;
    this._stopped = false;
    this._waiters = new Set();
  }

  status() { return { state: this.state, since: this.since, lastError: this.lastError }; }
  get connected() { return this.state === 'connected'; }

  _set(state, error = null) {
    if (error) this.lastError = error.message || String(error);
    if (state === 'connected') { this.lastError = null; this._failures = 0; }
    if (this.state === state) { this._wakeWaiters(); return; }
    this.state = state; this.since = Date.now();
    this._wakeWaiters();
    if (this.onState) { try { this.onState(this.status()); } catch { /* UI must not break the socket */ } }
  }
  _wakeWaiters() {
    if (this.state !== 'connected') return;
    for (const resolve of this._waiters) resolve(true);
    this._waiters.clear();
  }

  /** GramJS's own connection events. A drop it is already repairing
   *  is "reconnecting", never a dead session, and its recovery needs
   *  no new client and no new connect() from us. */
  noteTransport(connected) {
    if (this._stopped) return;
    if (connected) this._set('connected');
    else if (this.state === 'connected' || this.state === 'connecting') this._set('reconnecting');
  }

  /** Start connecting, or join the attempt already running. Ten
   *  callers at startup produce exactly one client.connect(). */
  start() {
    if (this._stopped || this.state === 'connected') return Promise.resolve(this.connected);
    if (this._attempt) return this._attempt;
    if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
    this._set(this._failures ? 'reconnecting' : 'connecting');
    this._attempt = Promise.resolve().then(() => this._connect())
      .then(() => { if (!this._stopped) this._set('connected'); return true; })
      .catch((e) => {
        // Errors GramJS couldn't repair internally (bad session setup,
        // a DC switch gone wrong) retry here with backoff. Ordinary
        // network loss rarely reaches this: the sender retries forever.
        if (this._stopped) return false;
        this._set('reconnecting', e);
        const delay = this.retryDelays[Math.min(this._failures, this.retryDelays.length - 1)];
        this._failures++;
        this._retryTimer = setTimeout(() => { this._retryTimer = null; this.start(); }, delay);
        if (this._retryTimer.unref) this._retryTimer.unref();
        return false;
      })
      .finally(() => { this._attempt = null; });
    return this._attempt;
  }

  /** Wait a little for a connection that's probably coming back.
   *  Explorer reads use this: serving a block eight seconds late
   *  beats a 500 that makes rclone and Windows both panic. The
   *  underlying attempt is never cancelled by giving up waiting. */
  async wait(ms = 8000) {
    if (this.connected) return true;
    this.start();
    if (this.connected) return true;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this._waiters.delete(done); resolve(false); }, ms);
      if (timer.unref) timer.unref();
      const done = (v) => { clearTimeout(timer); resolve(v); };
      this._waiters.add(done);
    });
  }

  stop() {
    this._stopped = true;
    if (this._retryTimer) clearTimeout(this._retryTimer);
    this._retryTimer = null;
    for (const resolve of this._waiters) resolve(false);
    this._waiters.clear();
    this._set('offline');
  }
}

/** Which of our channels an update is about, and what kind of change
 *  it is — or null for everything else Telegram sends. Only channel
 *  message updates matter; chats, typing, and read receipts are
 *  dropped on the floor, unread. Deletes and edits need a full read
 *  of that one folder (an incremental read by newest id can't see
 *  either), while a new message is exactly what incremental is for. */
function channelUpdate(update) {
  if (!update || typeof update !== 'object') return null;
  const name = update.className || (update.constructor && update.constructor.name) || '';
  const idOf = (v) => (v == null ? null : String(v.value != null ? v.value : v));
  if (name === 'UpdateDeleteChannelMessages') {
    const channelId = idOf(update.channelId);
    return channelId ? { channelId, kind: 'delete' } : null;
  }
  if (name === 'UpdateNewChannelMessage' || name === 'UpdateEditChannelMessage') {
    const peer = update.message && update.message.peerId;
    const channelId = idOf(peer && peer.channelId);
    return channelId ? { channelId, kind: name === 'UpdateEditChannelMessage' ? 'edit' : 'new' } : null;
  }
  return null;
}

module.exports = { ConnectionManager, channelUpdate };
