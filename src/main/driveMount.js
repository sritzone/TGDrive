'use strict';
/** Mounting TGDrive as a Windows drive letter.
 *
 *  TGDrive serves its own WebDAV filesystem on 127.0.0.1 (webdav.js) and
 *  asks two external, well-known tools to turn that into a drive:
 *    - rclone (MIT) does the mounting and the caching
 *    - WinFsp (GPLv3 with a FLOSS exception) is the filesystem driver
 *  rclone isn't bundled, but TGDrive looks for it in the usual places
 *  and, when the user presses Mount without one, downloads the official
 *  build once into its own data folder. WinFsp is a driver, so TGDrive
 *  never installs it silently — it links to the official download and
 *  looks again on the next Mount press. See docs/DRIVE-MOUNT.md.
 *
 *  VFS flags matter, and this is where "direct upload" mounts usually
 *  fall over: with --vfs-cache-mode off, rclone can't give an app a
 *  handle that's readable and writable at once, so Office-style
 *  open-edit-save fails with VFS errors. TGDrive therefore maps its two
 *  modes honestly:
 *    direct: --vfs-cache-mode minimal. Copies stream to Telegram with
 *            no full local copy, while rclone still gets just enough
 *            cache to handle sequential writes. Editing Office files
 *            in place is still not promised in this mode.
 *    cache:  --vfs-cache-mode full with a size cap and write-back delay.
 *            Explorer copies feel instant, uploads happen in the
 *            background, and Office files open normally.
 *  These flags follow rclone's documentation. A real Windows test
 *  confirmed the mount, but also showed why --network-mode must stay
 *  out: with it, Explorer files TGDrive under Network locations as a
 *  \\server share. Without it, rclone's default is a normal fixed
 *  local drive, and --volname alone gives that drive its clean name.
 *
 *  The red-X ghost that first test left behind taught the harder
 *  lesson. It wasn't a remembered network mapping — `net use` found
 *  no connection and the registry had no key — it was rclone itself,
 *  still running after the app had gone, holding a WinFsp volume
 *  whose WebDAV server no longer existed. Explorer can't tell that
 *  story, so it just draws a red X. TGDrive therefore treats its
 *  rclone child as something to account for: it records the mount
 *  it spawned, waits for rclone to really exit on unmount and quit
 *  (forcing its own child only after a timeout), checks the letter
 *  is actually gone, and on startup and before mounting it closes
 *  any orphan it can prove is its own. Proof matters, because other
 *  apps run rclone drives on the same machine; core/
 *  rcloneProcesses.js matches the exact command line TGDrive
 *  spawns, cache folder included, and anything it can't read or
 *  can't prove is left alone. The older stale-mapping cleanup in
 *  core/networkDrives.js stays too — a remembered mapping is still
 *  possible, it just wasn't this ghost. */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const { pickDriveLetter, LETTER_ORDER, clampCacheGB } = require('../core/choices');
const { parseNetUse, parseNetworkRegistry, mergeMappings, isTGDriveMapping, lettersInUse } = require('../core/networkDrives');
const { parseCimProcesses, parseWmicProcesses, parseFsutilDrives, matchTGDriveMount } = require('../core/rcloneProcesses');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const execFileP = promisify(execFile);
// rclone's documented "current" Windows build. Checked 2026-12-21:
// 200 OK, application/zip, about 32 MB.
const RCLONE_URL = 'https://downloads.rclone.org/rclone-current-windows-amd64.zip';
const WINFSP_URL = 'https://winfsp.dev/rel/';

function findFile(dir, name, depth) {
  let items = [];
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const it of items) if (it.isFile() && it.name.toLowerCase() === name) return path.join(dir, it.name);
  if (depth > 0) for (const it of items) {
    if (!it.isDirectory()) continue;
    const hit = findFile(path.join(dir, it.name), name, depth - 1);
    if (hit) return hit;
  }
  return null;
}

function rcloneCandidates(toolsDir) {
  const env = process.env;
  const home = os.homedir();
  const list = [];
  if (toolsDir) list.push(findFile(path.join(toolsDir, 'rclone'), 'rclone.exe', 2));
  try { list.push(...execFileSync('where', ['rclone'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)); } catch { /* not on PATH */ }
  const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  list.push(
    path.join(env.ProgramFiles || 'C:\\Program Files', 'rclone', 'rclone.exe'),
    path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'rclone', 'rclone.exe'),
    path.join(env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin', 'rclone.exe'),
    path.join(home, 'scoop', 'apps', 'rclone', 'current', 'rclone.exe'),
    path.join(home, 'scoop', 'shims', 'rclone.exe'),
    path.join(local, 'Microsoft', 'WinGet', 'Links', 'rclone.exe'),
    path.join(home, 'rclone', 'rclone.exe'),
    path.join(env.SystemDrive || 'C:', '\\rclone', 'rclone.exe'),
  );
  // winget unpacks into a versioned folder, so look inside it.
  const winget = path.join(local, 'Microsoft', 'WinGet', 'Packages');
  try {
    for (const d of fs.readdirSync(winget)) {
      if (/rclone/i.test(d)) list.push(findFile(path.join(winget, d), 'rclone.exe', 2));
    }
  } catch { /* no winget here */ }
  return list.map((c) => (c || '').trim()).filter(Boolean);
}

function detect(toolsDir) {
  if (process.platform !== 'win32') {
    return { supported: false, ready: false, windows: false, rclone: null, winfsp: false, reason: 'Drive letters are a Windows feature.' };
  }
  const rclone = rcloneCandidates(toolsDir).find((c) => fs.existsSync(c)) || null;
  const winfsp = ['C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll', 'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'WinFsp', 'bin', 'winfsp-x64.dll'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'WinFsp', 'bin', 'winfsp-x64.dll')].some((p) => fs.existsSync(p));
  const ready = !!rclone && winfsp;
  return {
    supported: ready, ready, windows: true, rclone, winfsp, winfspUrl: WINFSP_URL,
    reason: ready ? null : !winfsp ? 'TGDrive needs WinFsp, a small free driver, before it can make a drive letter.'
      : 'TGDrive will download rclone once (about 32 MB), then mount.',
  };
}

function takenLetters() {
  return LETTER_ORDER.filter((l) => { try { return fs.existsSync(`${l}\\`); } catch { return true; } });
}

function rcloneArgs({ letter, settings, cacheDir }) {
  // No --network-mode: rclone mounts a fixed local drive by default,
  // so Explorer puts TGDrive with Devices and drives.
  const args = ['mount', 'tgdrive:', letter, '--volname', 'TGDrive',
    '--dir-cache-time', '30s', '--poll-interval', '0', '--buffer-size', '8M',
    // rclone turns even a thumbnail's tiny seek into a whole read
    // chunk, so the old 32M here meant Explorer asking TGDrive for
    // 32 MB of every video just to draw its icon. Starting at one
    // cache block and letting sequential reads double up to 32M
    // gives thumbnails their small answer and playback its big one.
    // The 30s dir cache stays: listings come from TGDrive's memory
    // in milliseconds, and a stale folder list is the worse bug.
    '--vfs-read-chunk-size', '512k', '--vfs-read-chunk-size-limit', '32M',
    '--transfers', String(settings.parallelTransfers || 2),
    // Our WebDAV answers a PUT only after Telegram has the file, so
    // a big upload is one long quiet request. rclone's default
    // five-minute I/O timeout would abort it and retry from zero.
    '--timeout', '0', '--contimeout', '30s',
    // Fewer, slower retries: a real failure should surface in
    // Explorer, not spin every two seconds filling the log.
    '--low-level-retries', '3', '--retries', '2', '--retries-sleep', '5s'];
  if (settings.uploadMode === 'cache') {
    const cacheGB = clampCacheGB(settings.readCacheGB); // 5 GB, whatever an old setting says
    args.push('--vfs-cache-mode', 'full', '--cache-dir', cacheDir,
      '--vfs-cache-max-size', (cacheGB >= 1 ? `${cacheGB}G` : `${Math.round(cacheGB * 1024)}M`),
      '--vfs-cache-max-age', '24h', '--vfs-write-back', '5s');
  } else {
    args.push('--vfs-cache-mode', 'minimal', '--cache-dir', cacheDir);
  }
  if (settings.uploadLimitKBps) args.push('--bwlimit', `${settings.uploadLimitKBps}k`);
  return args;
}

/** The one rclone line that isn't a problem. rclone checks the root
 *  for symlinks at every mount, WebDAV hasn't got any, and it logs
 *  "ERROR : symlinks not supported without the --links flag: /" —
 *  which landed in Safi's Log as an error on every single start.
 *  Filtering that exact line is safer than passing --links, because
 *  --links doesn't silence a check; it changes behaviour, teaching
 *  rclone to translate symlinks into .rclonelink files on a drive
 *  that has no symlinks to translate. Everything else rclone calls
 *  an error still reaches the Log, line by line — the old code
 *  logged whole stderr chunks, so one real error could arrive glued
 *  to its neighbours. */
const HARMLESS_RCLONE = /symlinks not supported without the --links flag/i;
function rcloneErrorLines(text) {
  return String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    .filter((line) => /ERROR|FATAL/i.test(line) && !HARMLESS_RCLONE.test(line));
}

class DriveMount {
  constructor({ store, webdav, cacheDir, toolsDir, onState }) {
    this.store = store; this.webdav = webdav; this.cacheDir = cacheDir;
    this.toolsDir = toolsDir || path.join(path.dirname(cacheDir), 'tools');
    this.onState = onState || (() => {});
    this.proc = null; this.letter = null;
    this.phase = 'idle';        // idle | downloading | mounting
    this.progress = null;       // 0-100 while rclone downloads
    this.error = null; this.notice = null;
    this._cleanupNotes = [];   // what cleanup did, until a mount shows it
  }
  get mounted() { return !!this.proc; }
  detect() { return detect(this.toolsDir); }
  status() { return { phase: this.phase, progress: this.progress, error: this.error, notice: this.notice }; }

  _set(patch) { Object.assign(this, patch); this.onState(); }

  /** Every network mapping Windows is holding, live or remembered.
   *  `net use` knows the status; HKCU\Network is where the
   *  remembered ones live, including ghosts net use won't show. */
  async _networkMappings() {
    if (process.platform !== 'win32') return [];
    const run = async (file, args) => {
      try { return (await execFileP(file, args, { windowsHide: true, timeout: 15000 })).stdout || ''; }
      catch (e) { return (e && e.stdout) || ''; } // "no entries" and a missing key both exit non-zero
    };
    const [netUse, registry] = await Promise.all([
      run('net.exe', ['use']),
      run('reg.exe', ['query', 'HKCU\\Network', '/s']),
    ]);
    return mergeMappings(parseNetUse(netUse), parseNetworkRegistry(registry));
  }

  /** Remove the ghost of the old network-mode mount, if it's there.
   *  Only mappings core/networkDrives.js calls ours are touched —
   *  the user's other network drives are never even candidates.
   *  `net use /delete` is the front door; if a remembered entry
   *  survives it, the registry key for that one letter goes too.
   *  Returns what was removed, what (if anything) refused, and the
   *  mappings that remain, so letter picking can tell the truth. */
  async cleanupStaleNetworkDrives() {
    const before = await this._networkMappings();
    const ours = before.filter(isTGDriveMapping);
    if (!ours.length) return { removed: [], remaining: [], mappings: before, note: null };

    for (const m of ours) {
      try {
        await execFileP('net.exe', ['use', m.letter, '/delete', '/y'], { windowsHide: true, timeout: 15000 });
      } catch (e) {
        this.store.log('drive', `Windows wouldn't disconnect the old TGDrive network drive on ${m.letter} the usual way`, String((e && (e.stdout || e.stderr || e.message)) || '').trim().slice(0, 300) || null);
      }
    }
    let after = await this._networkMappings();
    // A remembered entry can outlive net use. Its registry key is
    // the mapping, so deleting that one letter's key finishes the
    // job — still only for letters that matched our old share.
    const stubborn = after.filter(isTGDriveMapping);
    for (const m of stubborn) {
      try {
        await execFileP('reg.exe', ['delete', `HKCU\\Network\\${m.letter[0]}`, '/f'], { windowsHide: true, timeout: 15000 });
      } catch { /* reported below, with the manual escape hatch */ }
    }
    if (stubborn.length) after = await this._networkMappings();

    const remaining = after.filter(isTGDriveMapping);
    const removed = ours.filter((m) => !remaining.some((r) => r.letter === m.letter));
    for (const m of removed) {
      this.store.log('drive', `Removed the old TGDrive network drive on ${m.letter}`, `${m.remote} — left behind by an early network-mode mount`);
    }
    let note = null;
    if (remaining.length) {
      const letters = remaining.map((m) => m.letter).join(', ');
      note = `Explorer still has a dead TGDrive entry on ${letters} — right-click it and choose Disconnect.`;
      this.store.log('error', note, remaining.map((m) => `${m.letter} ${m.remote}`).join('; '));
    }
    return { removed: removed.map((m) => m.letter), remaining, mappings: after, note };
  }

  // ---- Accounting for rclone processes -------------------------------

  /** A small record of the mount TGDrive spawned, in the data folder.
   *  It's a hint for finding an orphan after a crash — above all the
   *  cache folder that mount used — never proof by itself. PIDs get
   *  recycled, so nothing is ever ended on this file's say-so; the
   *  live command line still has to match. */
  _stateFile() { return path.join(path.dirname(this.toolsDir), 'mount-state.json'); }
  _readMountState() {
    try { const s = JSON.parse(fs.readFileSync(this._stateFile(), 'utf8')); return s && typeof s === 'object' ? s : {}; }
    catch { return {}; }
  }
  _writeMountState(patch) {
    try {
      fs.mkdirSync(path.dirname(this._stateFile()), { recursive: true });
      fs.writeFileSync(this._stateFile(), JSON.stringify({ ...this._readMountState(), ...patch }, null, 2));
    } catch { /* the command-line match doesn't depend on this file */ }
  }

  /** Every cache folder a mount from this install may have used: the
   *  current setting, the default in the data folder, the folder the
   *  mount was constructed with, and the one the last mount recorded.
   *  The cache path is what ties a command line to this install. */
  _knownCacheDirs() {
    return [...new Set([
      this.store.settings.cachePath,
      this.cacheDir,
      path.join(path.dirname(this.toolsDir), 'cache'),
      this._readMountState().cacheDir,
    ].filter(Boolean))];
  }

  /** The rclone processes Windows is running, command lines included
   *  where Windows will show them. CIM first; wmic only when the
   *  PowerShell call itself fails, since an empty answer from CIM is
   *  a real answer ("none running"). */
  async _rcloneProcesses() {
    if (process.platform !== 'win32') return [];
    try {
      const { stdout } = await execFileP('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
          "Get-CimInstance Win32_Process -Filter \"Name='rclone.exe'\" | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress"],
        { windowsHide: true, timeout: 20000, maxBuffer: 4 * 1024 * 1024 });
      return parseCimProcesses(stdout);
    } catch (e) {
      this.store.log('drive', 'Couldn\'t list rclone processes the usual way, trying the older one', String((e && e.message) || '').slice(0, 200) || null);
    }
    try {
      const { stdout } = await execFileP('wmic.exe',
        ['process', 'where', "name='rclone.exe'", 'get', 'CommandLine,ExecutablePath,Name,ParentProcessId,ProcessId', '/format:list'],
        { windowsHide: true, timeout: 20000, maxBuffer: 4 * 1024 * 1024 });
      return parseWmicProcesses(stdout);
    } catch {
      return []; // can't see processes, so nothing gets touched
    }
  }

  /** Letters Windows currently has, from the logical-drive table
   *  rather than the filesystem. A WinFsp volume with no backend
   *  still sits in that table — busy until it's gone — and asking
   *  the table can't hang the way opening the dead letter can. */
  async _logicalLetters() {
    if (process.platform !== 'win32') return takenLetters();
    try {
      const { stdout } = await execFileP('fsutil.exe', ['fsinfo', 'drives'], { windowsHide: true, timeout: 10000 });
      const letters = parseFsutilDrives(stdout);
      if (letters.length) return letters;
    } catch { /* fall through */ }
    try {
      // Same table, different door: DriveInfo lists logical drives
      // without asking any of them whether they're ready.
      const { stdout } = await execFileP('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
          '[System.IO.DriveInfo]::GetDrives() | ForEach-Object { $_.Name }'],
        { windowsHide: true, timeout: 15000 });
      const letters = parseFsutilDrives(stdout);
      if (letters.length) return letters;
    } catch { /* last resort below */ }
    return takenLetters();
  }

  /** Wait for WinFsp and Explorer to let go of letters, briefly.
   *  Returns the ones still hanging around when patience runs out. */
  async _waitLettersGone(letters, timeoutMs = 8000) {
    let remaining = [...new Set(letters.filter(Boolean))];
    const deadline = Date.now() + timeoutMs;
    while (remaining.length) {
      const present = await this._logicalLetters();
      remaining = remaining.filter((l) => present.includes(l));
      if (!remaining.length || Date.now() >= deadline) break;
      await delay(300);
    }
    return remaining;
  }

  _pidAlive(pid) {
    try { process.kill(pid, 0); return true; }
    catch (e) { return !!(e && e.code === 'EPERM'); }
  }

  /** End one orphan we already proved is ours. A polite taskkill
   *  goes first — rclone unmounts cleanly when it gets the chance —
   *  and force is only used after the command line has been read
   *  again and still matches, so a PID Windows recycled in the
   *  meantime can never be the thing that gets forced. */
  async _stopOrphan(orphan, cacheDirs) {
    const taskkill = async (args) => {
      try { await execFileP('taskkill.exe', args, { windowsHide: true, timeout: 15000 }); return true; }
      catch { return false; }
    };
    if (await taskkill(['/PID', String(orphan.pid)])) {
      for (let i = 0; i < 10 && this._pidAlive(orphan.pid); i++) await delay(300);
    }
    // Hidden console processes often refuse the polite ask outright,
    // which is why a failed one doesn't earn a long wait.
    if (!this._pidAlive(orphan.pid)) return true;
    const again = (await this._rcloneProcesses()).find((p) => p.pid === orphan.pid);
    if (!again) return true;                       // gone while we looked
    if (!matchTGDriveMount(again, { cacheDirs })) {
      // A readable command line that isn't ours means our process
      // ended and Windows reused the PID — hands off, and done. An
      // unreadable one proves nothing either way, so force stays in
      // its box and the orphan is reported instead.
      return !!again.commandLine.trim();
    }
    await taskkill(['/F', '/PID', String(orphan.pid)]);
    for (let i = 0; i < 17 && this._pidAlive(orphan.pid); i++) await delay(300);
    if (!this._pidAlive(orphan.pid)) return true;
    // One last look: a PID that still exists but no longer carries
    // our command line isn't our orphan, whatever it used to be.
    const last = (await this._rcloneProcesses()).find((p) => p.pid === orphan.pid);
    return !last || (!!last.commandLine.trim() && !matchTGDriveMount(last, { cacheDirs }));
  }

  /** Close TGDrive mounts a previous run left behind.
   *
   *  This is the real fix for the red-X ghost: the volume in
   *  Explorer belonged to an rclone that outlived the app, so no
   *  amount of mapping cleanup could remove it. Only processes
   *  core/rcloneProcesses.js proves are this install's mount are
   *  ended — another app's rclone drive, an `rclone sync`, and
   *  anything whose command line can't be read are never touched,
   *  and neither is the child this run is managing. Runs on startup
   *  and again before mounting, because a crash can orphan a mount
   *  at any point in between. */
  async cleanupOrphanedMounts() {
    const empty = { closed: [], remaining: [], busyLetters: [], notes: [] };
    if (process.platform !== 'win32') return empty;
    const cacheDirs = this._knownCacheDirs();
    const ownPid = this.proc && this.proc.pid;
    const orphans = (await this._rcloneProcesses())
      .map((p) => matchTGDriveMount(p, { cacheDirs }))
      .filter((m) => m && m.pid !== ownPid);
    if (!orphans.length) return empty;

    const closed = [], remaining = [];
    for (const orphan of orphans) {
      (await this._stopOrphan(orphan, cacheDirs) ? closed : remaining).push(orphan);
    }
    // The process going isn't the same moment as the letter going.
    // Give WinFsp a few seconds before anyone picks letters, and
    // treat a letter that's still in the table as busy, because
    // mounting onto a volume Windows hasn't released just fails.
    const lingering = await this._waitLettersGone(closed.map((o) => o.letter));
    if (closed.length) this._writeMountState({ pid: null });

    const notes = [];
    for (const o of closed) {
      this.store.log('drive', `Closed an old TGDrive drive process that was left behind on ${o.letter}`,
        `rclone process ${o.pid}${o.networkMode ? ', from an early network-mode mount' : ''} — its TGDrive had already gone, which is why Explorer showed a red X`);
    }
    if (closed.length) notes.push(`Closed an old TGDrive drive process that was left behind (${closed.map((o) => o.letter).join(', ')}).`);
    for (const o of lingering) {
      const note = `Windows hasn't released ${o} yet, so TGDrive left that letter alone for now.`;
      notes.push(note); this.store.log('error', note, 'The old rclone is gone; the WinFsp volume should clear on its own, and a restart clears it for certain.');
    }
    for (const o of remaining) {
      const note = `An old TGDrive drive process on ${o.letter} wouldn't close. In Task Manager, end the rclone whose command line says "mount tgdrive:" — leave any other rclone alone.`;
      notes.push(note); this.store.log('error', note, `rclone process ${o.pid}`);
    }
    this._cleanupNotes.push(...notes);
    this.notice = this._cleanupNotes.join(' ');
    this.onState();
    return { closed, remaining, busyLetters: [...remaining.map((o) => o.letter), ...lingering], notes };
  }

  /** One-time official rclone, kept in TGDrive's own data folder with
   *  its license beside it. Only ever called from a Mount press. */
  async ensureRclone() {
    const found = this.detect().rclone;
    if (found) return found;
    const dest = path.join(this.toolsDir, 'rclone');
    const zip = path.join(this.toolsDir, 'rclone.zip');
    await fsp.mkdir(this.toolsDir, { recursive: true });
    this._set({ phase: 'downloading', progress: 0 });
    this.store.log('drive', 'Downloading rclone from downloads.rclone.org (one time, about 32 MB)');
    try {
      const res = await fetch(RCLONE_URL, { redirect: 'follow' });
      if (!res.ok || !res.body) throw new Error(`The rclone download didn't start (HTTP ${res.status}). Check your connection and press Mount again.`);
      const total = Number(res.headers.get('content-length')) || 0;
      let done = 0, lastPct = -1;
      const out = fs.createWriteStream(`${zip}.part`);
      try {
        for await (const chunk of res.body) {
          if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
          done += chunk.length;
          const pct = total ? Math.min(99, Math.floor(done / total * 100)) : null;
          if (pct !== null && pct !== lastPct) { lastPct = pct; this._set({ progress: pct }); }
        }
      } finally { await new Promise((r) => out.end(r)); }
      if (done < 1024 * 1024) throw new Error('The rclone download came down incomplete. Press Mount to try again.');
      await fsp.rm(zip, { force: true });
      await fsp.rename(`${zip}.part`, zip);
      await fsp.rm(dest, { recursive: true, force: true });
      await fsp.mkdir(dest, { recursive: true });
      // Windows ships Expand-Archive, so there's no npm dependency to
      // add. Paths travel through the environment, never the command
      // line, so spaces and quotes in them can't break anything.
      await execFileP('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
          'Expand-Archive -LiteralPath $env:TGDRIVE_ZIP -DestinationPath $env:TGDRIVE_DEST -Force'],
        { windowsHide: true, env: { ...process.env, TGDRIVE_ZIP: zip, TGDRIVE_DEST: dest }, timeout: 180000 });
      await fsp.rm(zip, { force: true });
      const exe = findFile(dest, 'rclone.exe', 2);
      if (!exe) throw new Error('rclone downloaded, but TGDrive couldn\'t find rclone.exe inside it. Check the Log page.');
      // The zip carries rclone's MIT license (COPYING) next to the
      // exe; it stays there, and a copy sits at the tools root too.
      const licence = findFile(dest, 'copying', 2);
      if (licence) await fsp.copyFile(licence, path.join(dest, 'COPYING-rclone.txt')).catch(() => {});
      this.store.log('drive', 'rclone is ready', exe);
      return exe;
    } catch (e) {
      await fsp.rm(`${zip}.part`, { force: true }).catch(() => {});
      throw e;
    } finally { this.progress = null; }
  }

  async mount({ allowDownload = true } = {}) {
    if (this.proc) return { mounted: true, letter: this.letter };
    if (this.phase !== 'idle') throw new Error('TGDrive is already working on the mount.');
    this._set({ error: null, notice: this._cleanupNotes.join(' ') || null, phase: 'mounting' });
    try {
      const d = this.detect();
      if (!d.windows) throw new Error(d.reason);
      // The ghost goes first, whatever else happens with tools.
      // An orphaned rclone is the usual culprit — a live WinFsp
      // volume with a dead backend — and a remembered network
      // mapping is the other possibility, so both cleanups run.
      // Neither may block the mount: whatever won't clear just
      // counts as a busy letter below, with a note saying why.
      const orphans = await this.cleanupOrphanedMounts()
        .catch((e) => { this.store.log('error', 'Couldn\'t check for an old TGDrive drive process', e.message); return { closed: [], remaining: [], busyLetters: [], notes: [] }; });
      const cleanup = await this.cleanupStaleNetworkDrives()
        .catch(() => ({ removed: [], remaining: [], mappings: [], note: null }));
      if (!d.winfsp) throw new Error('WinFsp isn\'t installed yet. Use the "Get WinFsp" button, install it, then press Mount again.');
      const rclone = d.rclone || (allowDownload ? await this.ensureRclone() : null);
      if (!rclone) throw new Error('rclone isn\'t here yet. Press Mount on the Drive page and TGDrive will fetch it once.');
      this._set({ phase: 'mounting', progress: null });

      const settings = this.store.settings;
      // The logical-drive table, plus every remaining mapping
      // (disconnected ones keep their letters reserved), plus any
      // letter an orphan or a lingering WinFsp volume still holds.
      const present = await this._logicalLetters();
      const pick = pickDriveLetter(settings.driveMount.letter || 'Z:', lettersInUse([...present, ...orphans.busyLetters], cleanup.mappings));
      if (!pick.letter) throw new Error(cleanup.note || 'Every drive letter is taken. Free one up, then press Mount again.');
      const letter = pick.letter;
      const notes = [...this._cleanupNotes];
      this._cleanupNotes = [];
      if (cleanup.removed.length) notes.push(`Removed the old network entry on ${cleanup.removed.join(', ')}.`);
      if (pick.fallback) notes.push(`${pick.requested} was busy, so TGDrive used ${letter}.`);
      if (cleanup.note) notes.push(cleanup.note);
      this.notice = notes.join(' ') || null;
      const url = await this.webdav.start();
      // rclone wants its password "obscured" (not encryption, just its format).
      const obscured = execFileSync(rclone, ['obscure', this.webdav.password], { encoding: 'utf8', windowsHide: true }).trim();
      const env = { ...process.env,
        RCLONE_CONFIG_TGDRIVE_TYPE: 'webdav', RCLONE_CONFIG_TGDRIVE_URL: url,
        RCLONE_CONFIG_TGDRIVE_VENDOR: 'other', RCLONE_CONFIG_TGDRIVE_USER: 'tgdrive',
        RCLONE_CONFIG_TGDRIVE_PASS: obscured };
      const cacheDir = settings.cachePath || this.cacheDir;
      fs.mkdirSync(cacheDir, { recursive: true });
    const args = rcloneArgs({ letter, settings, cacheDir });
      this.store.log('drive', `Mounting TGDrive on ${letter} (${settings.uploadMode} mode)${pick.fallback ? ` — ${pick.requested} was busy` : ''}`, `rclone ${args.join(' ')}`);
      this.proc = spawn(rclone, args, { env, windowsHide: true });
      this.letter = letter;
      // Recorded before anything can go wrong, so a crash from here
      // on still leaves the next run enough to recognise the orphan
      // — though recognition always goes through the command line.
      this._writeMountState({ pid: this.proc.pid, letter, cacheDir, executable: rclone, startedAt: new Date().toISOString() });
      let tail = '';
      this.proc.stderr.on('data', (c) => {
        tail = (tail + c.toString()).slice(-4000);
        for (const line of rcloneErrorLines(c.toString())) this.store.log('error', 'rclone reported a problem', line.slice(0, 500));
      });
      this.proc.on('error', (e) => { this.store.log('error', 'rclone couldn\'t start', e.message); });
      this.proc.on('exit', (code) => {
        const was = this.letter; const expected = this._unmounting;
        this.proc = null; this.letter = null; this._unmounting = false;
        // rclone gone, expected or not: no drive copy is still moving.
        if (this.webdav.interruptTransfers) this.webdav.interruptTransfers(expected ? 'The drive was unmounted before this copy finished.' : 'The drive stopped before this copy finished. Mount again and copy it once more.');
        this._writeMountState({ pid: null }); // this child is accounted for
        if (!expected && was) {
          this.error = code ? `The drive stopped (rclone exit ${code}). The Log page has the details.` : this.error;
          this.store.log(code ? 'error' : 'drive', code ? `Drive ${was} unmounted unexpectedly (rclone exit ${code})` : `Unmounted ${was}`, tail.slice(-500) || null);
        }
        this.onState();
      });
      // Give WinFsp a moment to create the letter, then tell the
      // truth. The logical-drive table answers this without opening
      // the volume, so a rclone that's struggling can't hang us.
      for (let i = 0; i < 50 && this.proc; i++) {
        if ((await this._logicalLetters()).includes(letter)) {
          this._set({ phase: 'idle' });
          return { mounted: true, letter, requested: pick.requested, fallback: pick.fallback, notice: this.notice };
        }
        await delay(300);
      }
      if (!this.proc) throw new Error(`rclone stopped before ${letter} appeared. Check the Log page.`);
      this.notice = this.notice || 'rclone is running, but the letter hasn\'t appeared yet.';
      this._set({ phase: 'idle' });
      return { mounted: true, letter, requested: pick.requested, fallback: pick.fallback, notice: this.notice };
    } catch (e) {
      this._set({ phase: 'idle', progress: null, error: e.message });
      throw e;
    }
  }

  /** Unmount, and don't claim it happened until it has.
   *
   *  The old version sent one kill, waited up to five seconds, and
   *  cleared its bookkeeping either way — which is how a rclone
   *  could survive the app and leave Explorer a red X. Now the
   *  child gets a polite ask, then force through the handle TGDrive
   *  holds on its own child (never a bare PID that might have been
   *  recycled), then taskkill if even that hasn't landed. The
   *  letter gets checked afterwards, and whatever didn't clear is
   *  said plainly instead of being reported as a clean unmount. A
   *  crash can still orphan rclone before any of this runs; that's
   *  what the startup cleanup is for. */
  async unmount() {
    const notes = [];
    if (this.proc) {
      const proc = this.proc;
      const letter = this.letter;
      this._unmounting = true;
      let exited = proc.exitCode !== null || proc.signalCode !== null;
      const exitSeen = new Promise((r) => { if (exited) r(); else proc.once('exit', () => { exited = true; r(); }); });
      const waitExit = (ms) => Promise.race([exitSeen, delay(ms)]);

      if (!exited && process.platform === 'win32' && proc.pid) {
        // Polite first, when Windows allows it: rclone gets to
        // unmount and flush its cache on the way out.
        const polite = await execFileP('taskkill.exe', ['/PID', String(proc.pid)], { windowsHide: true, timeout: 15000 })
          .then(() => true).catch(() => false);
        if (polite) await waitExit(5000);
      }
      if (!exited) { proc.kill(); await waitExit(5000); }
      if (!exited && process.platform === 'win32' && proc.pid) {
        // Still our running child — exitCode says so — so this PID
        // can't have been recycled underneath us.
        this.store.log('drive', `rclone on ${letter} didn't stop when asked, forcing it`, `rclone process ${proc.pid}`);
        await execFileP('taskkill.exe', ['/F', '/T', '/PID', String(proc.pid)], { windowsHide: true, timeout: 15000 }).catch(() => {});
        await waitExit(5000);
      }

      if (!exited) {
        this._unmounting = false; // it may still die later; let the exit handler say so
        const note = `TGDrive couldn't stop its rclone on ${letter}. In Task Manager, end the rclone whose command line says "mount tgdrive:" — leave any other rclone alone.`;
        notes.push(note); this.store.log('error', note, `rclone process ${proc.pid}`);
      } else {
        this.proc = null; this.letter = null;
        this._writeMountState({ pid: null });
        const lingering = await this._waitLettersGone([letter]);
        if (lingering.length) {
          const note = `The drive stopped, but Windows hasn't released ${letter} yet. It should clear on its own; mounting again will use the next free letter meanwhile.`;
          notes.push(note); this.store.log('error', note);
        } else {
          this.store.log('drive', `Unmounted ${letter}`, 'rclone exited and the letter is gone');
        }
      }
    }
    this.error = null; this.phase = 'idle';
    if (!this.proc) await this.webdav.stop();
    // Belt and braces, in both directions: an orphan from an older
    // run or a remembered network mapping shouldn't leave Explorer
    // a red-X ghost after TGDrive goes away, either.
    this._cleanupNotes = [];
    await this.cleanupOrphanedMounts().catch(() => null);
    notes.push(...this._cleanupNotes);
    this._cleanupNotes = [];
    const cleanup = await this.cleanupStaleNetworkDrives().catch(() => null);
    if (cleanup && cleanup.note) notes.push(cleanup.note);
    this.notice = notes.join(' ') || null;
    this.onState();
    return { mounted: !!this.proc, notice: this.notice };
  }
}
module.exports = { DriveMount, detect, rcloneArgs, takenLetters, RCLONE_URL, WINFSP_URL, rcloneErrorLines };
