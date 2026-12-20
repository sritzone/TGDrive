'use strict';
/** Finding TGDrive's own rclone processes, as pure parsing and matching.
 *
 *  The red-X "TGDrive (\\server) (Z:)" ghost turned out not to be a
 *  Windows network mapping at all: `net use Z: /delete` found no
 *  connection and HKCU\Network\Z didn't exist. What Explorer was
 *  showing was a WinFsp volume whose rclone was still running, with
 *  the WebDAV server it pointed at long gone — an orphaned mount
 *  left behind when the app closed without rclone following it.
 *  Cleaning that up means ending a process, which is a much sharper
 *  tool than deleting a registry key, so the matching here is
 *  deliberately paranoid.
 *
 *  A process only counts as ours when its command line is readable
 *  and carries every mark of the mount TGDrive actually spawns (see
 *  rcloneArgs in driveMount.js): the rclone exe itself, `mount` as
 *  the command, our `tgdrive:` remote as the thing being mounted, a
 *  drive letter, `--volname TGDrive`, one of our two VFS cache
 *  modes, and a `--cache-dir` this install really uses. The remote's
 *  config travels in the environment, not the command line, so
 *  there's nothing secret to match on. Another app's rclone drive,
 *  an `rclone sync` or `copy`, a hand-run mount of some other
 *  remote, and any process whose command line Windows won't show us
 *  all fail the match and are left strictly alone. */

/** Split a Windows command line the way Windows itself does: quotes
 *  group, and backslashes only escape when they run into a quote, so
 *  an ordinary path like C:\Users\…\cache survives intact. */
function tokenizeCommandLine(commandLine) {
  const s = String(commandLine || '');
  const tokens = [];
  let cur = '', quoted = false, started = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      let n = 0;
      while (i < s.length && s[i] === '\\') { n++; i++; }
      if (s[i] === '"') {
        cur += '\\'.repeat(Math.floor(n / 2));
        if (n % 2) cur += '"';          // odd run: the quote is literal
        else { quoted = !quoted; }
        started = true;
        continue;
      }
      cur += '\\'.repeat(n); started = true; i--; continue;
    }
    if (c === '"') { quoted = !quoted; started = true; continue; }
    if (!quoted && /\s/.test(c)) {
      if (started) { tokens.push(cur); cur = ''; started = false; }
      continue;
    }
    cur += c; started = true;
  }
  if (started) tokens.push(cur);
  return tokens;
}

function normalizeProcess(p) {
  if (!p || typeof p !== 'object') return null;
  const pid = Number(p.ProcessId != null ? p.ProcessId : p.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return {
    pid,
    parentPid: Number(p.ParentProcessId != null ? p.ParentProcessId : p.parentPid) || null,
    name: String(p.Name || p.name || '').trim(),
    executablePath: String(p.ExecutablePath || p.executablePath || '').trim(),
    commandLine: typeof p.CommandLine === 'string' ? p.CommandLine
      : typeof p.commandLine === 'string' ? p.commandLine : '',
  };
}

/** Parse PowerShell's ConvertTo-Json for Get-CimInstance. One rclone
 *  comes back as a bare object rather than a list, none as empty
 *  output, and a process Windows won't describe (another user's,
 *  say) has a null CommandLine — that stays empty here, which the
 *  matcher treats as "not provably ours". */
function parseCimProcesses(output) {
  const text = String(output || '').trim();
  if (!text) return [];
  let data;
  try { data = JSON.parse(text); } catch { return []; }
  return (Array.isArray(data) ? data : [data]).map(normalizeProcess).filter(Boolean);
}

/** Parse `wmic … /format:list`, the fallback where CIM isn't
 *  available. Blocks of Key=Value separated by blank lines; the
 *  command line keeps everything after its first `=`, flags and
 *  all. wmic prints nothing useful when it's gone, and that parses
 *  to an empty list rather than an error. */
function parseWmicProcesses(output) {
  const processes = [];
  let current = {};
  const flush = () => { const p = normalizeProcess(current); if (p) processes.push(p); current = {}; };
  for (const raw of String(output || '').split(/\r?\n/)) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) { if (Object.keys(current).length) flush(); continue; }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^(CommandLine|ExecutablePath|Name|ParentProcessId|ProcessId)$/.test(key)) continue;
    current[key] = line.slice(eq + 1).trim();
  }
  if (Object.keys(current).length) flush();
  return processes;
}

/** Letters from `fsutil fsinfo drives` ("Drives: C:\ D:\ Z:\").
 *  This reads Windows' logical-drive table without touching any
 *  volume, which matters: asking the filesystem whether a dead
 *  WinFsp letter exists can hang while the driver waits for a
 *  backend that isn't there anymore. */
function parseFsutilDrives(output) {
  const letters = [];
  for (const m of String(output || '').matchAll(/\b([A-Za-z]):\\/g)) {
    const letter = `${m[1].toUpperCase()}:`;
    if (!letters.includes(letter)) letters.push(letter);
  }
  return letters;
}

function baseName(p) {
  return String(p || '').trim().replace(/^"|"$/g, '').split(/[\\/]/).filter(Boolean).pop() || '';
}

/** Windows paths compare without case, slash style, or a trailing
 *  slash. Quotes shouldn't survive tokenizing, but stripping them
 *  costs nothing. */
function normalizeWindowsPath(p) {
  return String(p || '').trim().replace(/^"|"$/g, '')
    .replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/** The value of `--flag value` or `--flag=value`, or null. */
function flagValue(tokens, flag) {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === flag) return i + 1 < tokens.length ? tokens[i + 1] : null;
    if (tokens[i].startsWith(`${flag}=`)) return tokens[i].slice(flag.length + 1);
  }
  return null;
}

/** Is this process provably a mount TGDrive spawned?
 *
 *  `cacheDirs` is every cache folder this install may have mounted
 *  with — the current setting, the default in the data folder, and
 *  the one recorded by the last mount. With no known cache folder
 *  nothing matches, because the cache path is the mark that ties a
 *  mount to this install rather than to TGDrive in the abstract.
 *  Returns { pid, letter, cacheDir, networkMode } or null. */
function matchTGDriveMount(proc, { cacheDirs } = {}) {
  const p = normalizeProcess(proc);
  if (!p || !p.commandLine.trim()) return null; // unreadable means untouchable
  const known = (cacheDirs || []).map(normalizeWindowsPath).filter(Boolean);
  if (!known.length) return null;

  const tokens = tokenizeCommandLine(p.commandLine);
  if (tokens.length < 4) return null;
  // The exe, by every name Windows gives us for it. A missing name
  // or path is fine; a different one isn't.
  if (baseName(tokens[0]).toLowerCase() !== 'rclone.exe' && baseName(tokens[0]).toLowerCase() !== 'rclone') return null;
  if (p.name && p.name.toLowerCase() !== 'rclone.exe') return null;
  if (p.executablePath && baseName(p.executablePath).toLowerCase() !== 'rclone.exe') return null;

  // Exactly the mount TGDrive spawns, in the order it spawns it.
  // `rclone sync`, `copy`, `serve`, a mount of any other remote, or
  // global flags shuffled in front all stop here.
  if (tokens[1] !== 'mount' || tokens[2] !== 'tgdrive:') return null;
  if (!/^[A-Za-z]:$/.test(tokens[3])) return null;
  const letter = `${tokens[3][0].toUpperCase()}:`;
  if (flagValue(tokens, '--volname') !== 'TGDrive') return null;
  if (!['minimal', 'full'].includes(flagValue(tokens, '--vfs-cache-mode'))) return null;
  const cacheDir = flagValue(tokens, '--cache-dir');
  if (!cacheDir || !known.includes(normalizeWindowsPath(cacheDir))) return null;

  return { pid: p.pid, parentPid: p.parentPid, letter, cacheDir, networkMode: tokens.includes('--network-mode') };
}

module.exports = { tokenizeCommandLine, parseCimProcesses, parseWmicProcesses, parseFsutilDrives, normalizeWindowsPath, matchTGDriveMount };
