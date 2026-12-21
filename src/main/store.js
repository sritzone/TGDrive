'use strict';
/** Tiny JSON store with atomic writes (write temp + rename), so a crash
 *  mid-save can't corrupt settings. No database, no native build step. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { clampChunkBytes } = require('../core/chunking');
const { clampCacheGB } = require('../core/choices');

const SETTINGS_VERSION = 2;
const LOG_LIMIT = 200; // newest 200 entries; the Log page stays a page, not an archive
// These used to be toggles. Now they simply happen, so the fields are
// dropped wherever they turn up: old files, renderer patches, anywhere.
const ALWAYS_ON_FIELDS = ['syncOnStart', 'minimizeToTray', 'closeToTray', 'preloadThumbnails'];

const DEFAULT_SETTINGS = {
  settingsVersion: SETTINGS_VERSION,
  appearance: 'dark',             // dark | light | system — new installs start dark; a saved choice always wins
  autoSyncMinutes: 15,            // 0 = manual only
  // The only two startup choices in the UI. Both start on: the PC
  // starts TGDrive, and TGDrive mounts the drive. Everything around
  // them (first sync, tray on close, background previews) just happens.
  startWithWindows: true,
  mountOnStartup: true,
  chunkBytes: 1900 * 1024 * 1024, // also the hard ceiling
  uploadLimitKBps: 0,             // 0 = unlimited
  downloadLimitKBps: 0,
  parallelTransfers: 2,
  conflictPolicy: 'keep-both',    // keep-both | newest | local | remote
  binRetentionDays: 30,
  cacheLimitMB: 2048,
  checkUpdatesOnStart: true,
  driveMount: { enabled: true, letter: 'Z:' },
  autoSync: true,
  uploadMode: 'direct',             // direct | cache
  readCacheGB: 1,
  cachePath: null,                  // null = default under userData
  encryption: { enabled: false },   // password itself lives in safeStorage, never here
  otherComputersCheckSeconds: 60,
};

/** Merge saved settings over the defaults, then apply the rules that
 *  saved data doesn't get a vote on. Pure, so it's tested directly.
 *
 *  Version 2 turns Start with Windows on once. Older builds shipped
 *  it off for existing installs, which isn't the product anymore;
 *  the migration fixes those installs a single time and then gets
 *  out of the way, so a toggle flipped off afterwards stays off. */
function migrateSettings(saved = {}) {
  const fromVersion = Number(saved.settingsVersion) || 1;
  const settings = {
    ...DEFAULT_SETTINGS, ...saved,
    driveMount: { ...DEFAULT_SETTINGS.driveMount, ...(saved.driveMount || {}) },
    encryption: { ...DEFAULT_SETTINGS.encryption, ...(saved.encryption || {}) },
  };
  if (fromVersion < 2) settings.startWithWindows = true;
  settings.settingsVersion = SETTINGS_VERSION;
  settings.chunkBytes = clampChunkBytes(settings.chunkBytes);
  settings.readCacheGB = clampCacheGB(settings.readCacheGB);
  for (const field of ALWAYS_ON_FIELDS) delete settings[field];
  return settings;
}

class Store {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'tgdrive.json');
    this.data = this._load();
  }
  _load() {
    const base = { indexRevision: 0, removedFolders: [], forgottenChannels: [], virtualDirs: {}, settings: migrateSettings(), folders: [], manifests: {}, bin: [], activity: [], account: null, api: null, machineId: crypto.randomUUID(), lastSyncAt: null, updates: {} };
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return { ...base, ...raw, settings: migrateSettings(raw.settings || {}), activity: (Array.isArray(raw.activity) ? raw.activity : []).slice(0, LOG_LIMIT) };
    } catch { return base; }
  }
  save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
  get settings() { return this.data.settings; }
  updateSettings(patch = {}) {
    // Route patches through the same migration: always-on behaviour
    // can't be switched off by a stale renderer, the split size
    // can't climb past 1.9 GB, and the cache can't pass 5 GB. The current version rides along, so
    // the one-time Start-with-Windows fix never runs twice.
    this.data.settings = migrateSettings({
      ...this.data.settings, ...patch,
      settingsVersion: this.data.settings.settingsVersion,
      driveMount: { ...this.data.settings.driveMount, ...(patch.driveMount || {}) },
      encryption: { ...this.data.settings.encryption, ...(patch.encryption || {}) },
    });
    this.save(); return this.data.settings;
  }
  log(type, message, detail) {
    this.data.activity.unshift({ id: crypto.randomUUID(), at: Date.now(), type, message, detail: detail || null });
    this.data.activity = this.data.activity.slice(0, LOG_LIMIT);
    this.save();
  }
  folder(id) {
    // The drive root isn't in folders (the UI shouldn't list it), but
    // the Recycle Bin still needs to find it to restore a root file.
    if (id === 'root' && this.data.rootFolder) return this.data.rootFolder;
    return this.data.folders.find((f) => f.id === id) || null;
  }
}
module.exports = { Store, DEFAULT_SETTINGS, SETTINGS_VERSION, LOG_LIMIT, migrateSettings };
