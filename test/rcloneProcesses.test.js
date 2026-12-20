'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tokenizeCommandLine, parseCimProcesses, parseWmicProcesses, parseFsutilDrives, matchTGDriveMount } = require('../src/core/rcloneProcesses');
const { rcloneArgs } = require('../src/main/driveMount');

const CACHE = 'C:\\Users\\someone\\AppData\\Roaming\\TGDrive\\cache';
const EXE = 'C:\\Users\\someone\\AppData\\Roaming\\TGDrive\\tools\\rclone\\rclone-v1.68.2-windows-amd64\\rclone.exe';

// The command line as Windows would report it for the mount TGDrive
// actually spawns — built from rcloneArgs itself, so the matcher
// can't quietly drift away from the real spawn.
function ourCommandLine({ letter = 'Z:', uploadMode = 'direct', cacheDir = CACHE, extra = [] } = {}) {
  const args = [...rcloneArgs({ letter, settings: { uploadMode, readCacheGB: 2, parallelTransfers: 2 }, cacheDir }), ...extra];
  const quote = (a) => (/\s/.test(a) ? `"${a}"` : a);
  return [`"${EXE}"`, ...args.map(quote)].join(' ');
}
function proc(commandLine, patch = {}) {
  return { pid: 4242, parentPid: 1000, name: 'rclone.exe', executablePath: EXE, commandLine, ...patch };
}
const match = (p, cacheDirs = [CACHE]) => matchTGDriveMount(p, { cacheDirs });

test('command lines split the way Windows splits them', () => {
  assert.deepEqual(tokenizeCommandLine('"C:\\Program Files\\rclone\\rclone.exe" mount tgdrive: Z:'),
    ['C:\\Program Files\\rclone\\rclone.exe', 'mount', 'tgdrive:', 'Z:']);
  // Backslashes in ordinary paths are paths, not escapes.
  assert.deepEqual(tokenizeCommandLine('rclone.exe mount a: Z: --cache-dir C:\\Users\\s\\cache'),
    ['rclone.exe', 'mount', 'a:', 'Z:', '--cache-dir', 'C:\\Users\\s\\cache']);
  assert.deepEqual(tokenizeCommandLine('rclone.exe --cache-dir "D:\\My Cache\\\\" x'),
    ['rclone.exe', '--cache-dir', 'D:\\My Cache\\', 'x']);
  assert.deepEqual(tokenizeCommandLine(''), []);
  assert.deepEqual(tokenizeCommandLine(null), []);
});

test('CIM output parses whether rclone is one, many, or none', () => {
  const one = JSON.stringify({ ProcessId: 7, ParentProcessId: 1, Name: 'rclone.exe', ExecutablePath: EXE, CommandLine: ourCommandLine() });
  assert.equal(parseCimProcesses(one).length, 1);
  assert.equal(parseCimProcesses(one)[0].pid, 7);
  const many = JSON.stringify([
    { ProcessId: 7, Name: 'rclone.exe', ExecutablePath: EXE, CommandLine: ourCommandLine() },
    // Another user's process: Windows won't show the command line.
    { ProcessId: 8, Name: 'rclone.exe', ExecutablePath: null, CommandLine: null },
  ]);
  const parsed = parseCimProcesses(many);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].commandLine, '');
  assert.deepEqual(parseCimProcesses(''), []);
  assert.deepEqual(parseCimProcesses('   \n'), []);
  assert.deepEqual(parseCimProcesses('Get-CimInstance : something went wrong'), []);
});

test('wmic list output parses as the fallback', () => {
  const out = [
    `CommandLine=${ourCommandLine({ extra: ['--bwlimit=500k'] })}`,
    `ExecutablePath=${EXE}`,
    'Name=rclone.exe',
    'ParentProcessId=1000',
    'ProcessId=4242',
    '',
    'CommandLine=',
    'ExecutablePath=',
    'Name=rclone.exe',
    'ProcessId=5555',
    '',
  ].join('\r\n');
  const parsed = parseWmicProcesses(out);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].pid, 4242);
  assert.match(parsed[0].commandLine, /--bwlimit=500k/); // flags keep their own =
  assert.equal(match(parsed[0]).letter, 'Z:');
  assert.equal(match(parsed[1]), null);
  assert.deepEqual(parseWmicProcesses("'wmic' is not recognized"), []);
  assert.deepEqual(parseWmicProcesses(''), []);
});

test('fsutil gives the letters Windows has, dead volumes included', () => {
  assert.deepEqual(parseFsutilDrives('Drives: C:\\ D:\\ T:\\ Z:\\\r\n'), ['C:', 'D:', 'T:', 'Z:']);
  assert.deepEqual(parseFsutilDrives('Drives: c:\\'), ['C:']);
  assert.deepEqual(parseFsutilDrives(''), []);
});

test('our own mount matches, in both modes and from the old build', () => {
  assert.deepEqual(match(proc(ourCommandLine())),
    { pid: 4242, parentPid: 1000, letter: 'Z:', cacheDir: CACHE, networkMode: false });
  assert.equal(match(proc(ourCommandLine({ uploadMode: 'cache', letter: 'Y:' }))).letter, 'Y:');
  // The orphan that started this: an early network-mode mount.
  const ghost = match(proc(ourCommandLine({ extra: ['--network-mode'] })));
  assert.equal(ghost.letter, 'Z:');
  assert.equal(ghost.networkMode, true);
  // A cache the user moved to D:, spaces and all, recorded as known.
  const moved = 'D:\\My TGDrive Cache';
  assert.equal(match(proc(ourCommandLine({ cacheDir: moved })), [CACHE, moved]).cacheDir, moved);
  // Windows doesn't care about case or a trailing slash; neither do we.
  assert.ok(match(proc(ourCommandLine({ cacheDir: `${CACHE.toLowerCase()}\\` }))));
  // Flags in --flag=value form still read correctly.
  assert.ok(match(proc(ourCommandLine().replace('--volname TGDrive', '--volname=TGDrive'))));
});

test('another app\'s rclone drive can never match', () => {
  // The drive that must survive every cleanup: a different app
  // mounting its own remote on T: at the same time, network mode
  // and all, with its own cache.
  const other = proc('"C:\\Program Files\\OtherApp\\rclone.exe" mount otherapp: T: --volname OtherApp --network-mode --vfs-cache-mode full --cache-dir C:\\Users\\someone\\AppData\\Local\\OtherApp\\cache',
    { pid: 9001, executablePath: 'C:\\Program Files\\OtherApp\\rclone.exe' });
  assert.equal(match(other), null);
  // Even one mark at a time isn't enough. Same volume name, someone
  // else's remote:
  assert.equal(match(proc(ourCommandLine().replace('mount tgdrive:', 'mount otherapp:'))), null);
  // Our remote's name, but a cache this install doesn't use — a
  // hand-run rclone, or another TGDrive install entirely:
  assert.equal(match(proc(ourCommandLine({ cacheDir: 'C:\\Users\\someone\\rclone-cache' }))), null);
  assert.equal(match(proc(ourCommandLine({ cacheDir: 'C:\\Users\\otheruser\\AppData\\Roaming\\TGDrive\\cache' }))), null);
  // Our remote and cache, but not our volume name or cache mode:
  assert.equal(match(proc(ourCommandLine().replace('--volname TGDrive', '--volname Something'))), null);
  assert.equal(match(proc(ourCommandLine().replace('--vfs-cache-mode minimal', '--vfs-cache-mode off'))), null);
  // No known cache folders means nothing can be proven ours.
  assert.equal(match(proc(ourCommandLine()), []), null);
  assert.equal(matchTGDriveMount(proc(ourCommandLine())), null);
});

test('other rclone work and unreadable processes are left alone', () => {
  assert.equal(match(proc(`"${EXE}" sync tgdrive: D:\\backup --cache-dir ${CACHE}`)), null);
  assert.equal(match(proc(`"${EXE}" copy tgdrive:photos D:\\photos`)), null);
  assert.equal(match(proc(`"${EXE}" serve webdav tgdrive:`)), null);
  assert.equal(match(proc(`"${EXE}" obscure something`)), null);
  assert.equal(match(proc(`"${EXE}" mount tgdrive: D:\\a-folder --volname TGDrive --vfs-cache-mode full --cache-dir ${CACHE}`)), null);
  // Unreadable means untouchable, whatever the PID or name says.
  assert.equal(match(proc('')), null);
  assert.equal(match({ pid: 4242, name: 'rclone.exe', executablePath: EXE, commandLine: null }), null);
  assert.equal(match(null), null);
  // Something that isn't rclone at all, wearing our arguments.
  assert.equal(match(proc(ourCommandLine().replace('rclone.exe', 'notrclone.exe'), { name: 'notrclone.exe', executablePath: '' })), null);
  assert.equal(match(proc(ourCommandLine(), { name: 'explorer.exe' })), null);
});

// The orchestration around the matcher, with Windows stubbed out:
// which processes get stopped, what the letter picker is told, and
// what the user reads afterwards.
test('cleanup closes only our orphan and reports the rest honestly', async () => {
  const { DriveMount } = require('../src/main/driveMount');
  const os = require('node:os'); const path = require('node:path'); const fs = require('node:fs');
  const realPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const make = () => {
      const logs = [];
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgdrive-mount-'));
      const m = new DriveMount({
        store: { settings: { cachePath: null }, log: (t, msg) => logs.push(`${t}: ${msg}`) },
        webdav: { stop: async () => {} }, cacheDir: CACHE, toolsDir: path.join(dataDir, 'tools'),
      });
      m._rcloneProcesses = async () => [
        proc(ourCommandLine({ extra: ['--network-mode'] })),
        proc('"C:\\Program Files\\OtherApp\\rclone.exe" mount otherapp: T: --volname OtherApp --vfs-cache-mode full --cache-dir C:\\other\\cache', { pid: 9001, executablePath: 'C:\\Program Files\\OtherApp\\rclone.exe' }),
        proc(`"${EXE}" sync tgdrive: D:\\backup`, { pid: 9002 }),
        proc('', { pid: 9003 }),
      ];
      return { m, logs };
    };

    const { m, logs } = make();
    const stopped = [];
    m._stopOrphan = async (o) => { stopped.push(o.pid); return true; };
    m._logicalLetters = async () => ['C:', 'D:', 'T:']; // Z: released, T: untouched
    const r = await m.cleanupOrphanedMounts();
    assert.deepEqual(stopped, [4242]);                  // ours, and only ours
    assert.deepEqual(r.busyLetters, []);
    assert.match(m.notice, /Closed an old TGDrive drive process that was left behind \(Z:\)/);
    assert.ok(logs.some((l) => /left behind on Z:/.test(l)));

    // A stubborn orphan keeps its letter busy, so the mount falls
    // back, and the note tells the user exactly which process to end.
    const s = make();
    s.m._stopOrphan = async () => false;
    s.m._logicalLetters = async () => ['C:', 'D:', 'T:', 'Z:'];
    const r2 = await s.m.cleanupOrphanedMounts();
    assert.deepEqual(r2.busyLetters, ['Z:']);
    assert.match(s.m.notice, /Task Manager/);
    assert.match(s.m.notice, /mount tgdrive:/);

    // The child this run is managing is never an "orphan".
    const own = make();
    own.m.proc = { pid: 4242 };
    own.m._stopOrphan = async () => { throw new Error('must not be called'); };
    assert.deepEqual((await own.m.cleanupOrphanedMounts()).closed, []);
  } finally {
    Object.defineProperty(process, 'platform', { value: realPlatform });
  }
});
