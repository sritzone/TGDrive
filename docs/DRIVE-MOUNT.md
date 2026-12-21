# How the drive letter works

```
Explorer ── WinFsp (driver) ── rclone mount ── WebDAV on 127.0.0.1 ── TGDrive ── GramJS ── Telegram
```

TGDrive runs a small WebDAV server bound to `127.0.0.1` on a random
port, with a random password generated fresh each run. Nothing on the
network can reach it. rclone mounts that server as the chosen letter,
and WinFsp is the driver underneath rclone.

TGDrive wrote its own WebDAV layer rather than depending on a package,
because the mapping is the interesting part: the root lists folder
channels, a `PUT` becomes a Telegram upload in parts, a `DELETE`
becomes a Recycle Bin entry instead of a deletion, `MKCOL` at the top
level creates a private channel, and `MOVE` on a folder renames its
channel.

Implemented: `OPTIONS`, `PROPFIND` (depth 0/1), `HEAD`, `GET` with
`Range`, `PUT`, `DELETE`, `MKCOL`, `MOVE`. Not implemented: `LOCK`,
`UNLOCK`, `PROPPATCH` — rclone doesn't need them for a mount, and apps
that want locking should use disk-cache mode, where rclone's VFS gives
them a real local handle.

## The two upload modes, and why the flags matter

The classic failure of a mount like this is an app asking for a file
handle that's readable and writable at the same time while rclone is
running with no cache. Word and Excel do exactly that, and the result
is a pile of VFS errors and a file that won't save. TGDrive maps its
modes onto rclone honestly instead of promising both things at once:

- **Direct upload** uses `--vfs-cache-mode minimal`. Copies stream to
  Telegram without a full local copy, while rclone keeps just enough
  cache to handle sequential writes. Editing Office files in place
  still isn't promised here, and the Settings page says so.
- **Disk cache** uses `--vfs-cache-mode full` with
  `--vfs-cache-max-size` from the user's setting, a 24-hour max age and
  a 5-second write-back. Explorer copies feel like disk copies, uploads
  happen behind them, and Office files open normally.

One flag is deliberately absent: `--network-mode`. With it, rclone
presents a network share and Explorer files TGDrive under Network
locations as a `\\server` entry — exactly what the first real
Windows mount showed. Without it, rclone's default is a normal fixed
local drive, and `--volname TGDrive` alone gives that drive its clean
label under Devices and drives. No UNC path goes in the volume name
either, because rclone treats that as an implicit request for network
mode.

## The red-X ghost, and what it actually was

The first real test left a dead `TGDrive (\\server) (Z:)` under
Network locations, and the first diagnosis — a network mapping
Windows had remembered — was wrong. `net use Z: /delete` found no
connection and `HKCU\Network\Z` didn't exist. The volume belonged
to rclone itself, still running after the app had gone, holding a
WinFsp drive whose WebDAV server no longer existed. Explorer can't
tell that story, so it draws a red X, and no amount of mapping
cleanup can remove a volume a live process is holding.

So TGDrive accounts for its rclone child properly now. It records
the mount it spawns (process, letter, cache folder) in its data
folder, and on unmount and quit it asks rclone to stop, forces its
own child only after a timeout, and checks the letter is really
gone before calling the drive unmounted. A crash can still orphan
rclone before any of that runs, which is why startup and every
Mount press also look for orphans and close the ones that are ours.

Proving "ours" is the whole design, because other apps run rclone
drives on the same machine and ending one of those would be far
worse than a red X. TGDrive reads the rclone command lines Windows
will show it (CIM, with wmic as a fallback) and only ends a process
whose command line carries every mark of the mount it spawns: the
rclone exe, `mount`, the `tgdrive:` remote, a drive letter,
`--volname TGDrive`, one of its two VFS cache modes, and a
`--cache-dir` this install really uses. Another app's drive, an
`rclone sync` or `copy`, a hand-run mount, another install's
cache, and any process whose command line can't be read all fail
that match and stay untouched. The recorded PID is never trusted on
its own, since Windows recycles PIDs; the command line is read
again before force is used. After an orphan closes, TGDrive waits a
few seconds for WinFsp to release the letter, and it reads letters
from the logical-drive table (`fsutil fsinfo drives`) rather than
the filesystem — a volume with no backend still sits in that table,
and opening the dead letter can hang. Whatever won't clear counts
as a busy letter, the mount takes the next free one, and the Drive
card and Log say plainly what happened.

The manual fix, if it's ever needed, is stopping the process, not
disconnecting a drive: in Task Manager, end the rclone whose
command line says `mount tgdrive:`, and leave any other rclone
alone. The older stale-mapping cleanup stays as well. A remembered
mapping pointing at `\\server\TGDrive` is still possible in
principle; it just wasn't this ghost, and only that exact share is
ever removed.

Both modes set a short `--dir-cache-time` (30s), because another
computer can change the drive at any moment and a stale directory
listing is worse than a slightly slower one. `--poll-interval 0`
because WebDAV can't push changes; TGDrive's own once-a-minute index
check covers that job.

Rate limits get translated rather than swallowed: a Telegram 429
becomes a 429 to rclone and a plain sentence in the log, and a 403
(read-only channel, restricted account) does the same.

## Known limits of v0.1.0

1. **First thumbnails still cost a few seconds.** Reads are real range
   reads now: a `Range` request fetches only the 512 KB blocks it
   touches (GramJS `iterDownload`, aligned by us because the library's
   own condition accepts offsets Telegram won't), blocks live in a
   disk cache keyed by file version, and rclone's read chunk starts at
   one block instead of 32 MB. A folder of sixty-nine videos therefore
   costs a few blocks per video the first time and nothing from
   Telegram the second, where it used to cost every video whole, every
   time. It isn't instant — Windows still has to decode a frame per
   file, and a slow connection is a slow connection. Encrypted files
   stay whole-file, since AES-GCM can't decrypt a range and plaintext
   doesn't belong in a disk cache.
2. **Encryption also passes through memory**, since a file is encrypted
   whole before it's split into parts. Fine for documents, painful for
   huge media.
3. **Directory listings come from memory, and then from Telegram.**
   The last listings live on disk, so the drive opens with real folders
   and counts before Telegram answers; refresh (a few folders at a
   time), syncs, and index moves correct them in the background. A file
   added on the phone may take up to a minute to appear. Videos, photos,
   and voice messages sent through Telegram itself get proper names and
   extensions from their attributes — they used to arrive as `file-4`.
4. **Used space is real; free space is headroom.** Telegram has no quota,
   but Windows needs a number — with none, This PC showed the drive
   with no bar and no size at all. The WebDAV root now answers the
   RFC 4331 quota properties rclone asks for: `quota-used-bytes` is the
   exact total from the listings, and `quota-available-bytes` is a
   constant 1 TiB beyond it, so the total grows with the drive instead
   of pretending to be a capacity. rclone caches that figure for
   `--dir-cache-time` (30s here), so Explorer follows changes within
   half a minute. Needs a Windows check: the protocol side is tested,
   WinFsp's rendering isn't.

## Getting rclone and a letter

Pressing Mount is the only thing that downloads anything. TGDrive
first looks for an existing rclone — its own tools folder, PATH,
Program Files, winget, scoop, Chocolatey — and only then fetches the
official current build from downloads.rclone.org, unpacks it with
Windows' own Expand-Archive, and keeps its MIT license beside the
exe. WinFsp is a driver, so it's never installed silently; the Drive
page links to the official download instead. Letters work the same
forgiving way: the chosen one if it's free, otherwise the first free
letter from Z: down, with a note saying which one TGDrive used.
Automatic mounting at startup never downloads — it waits until the
tools are actually there. Startup itself is two toggles, both on by
default: Windows starts TGDrive in the tray, and TGDrive mounts the
drive. A settings-version migration turned Start with Windows on once
for installs that had inherited it off; after that, the toggle belongs
to the user again. Windows only gets a login item once a signed-in
drive exists, and signing out removes it.

Sign-in, the rclone download, an actual mount, and creating and
removing a folder have all run on a real Windows machine. The local
drive presentation, the orphan cleanup and the startup sequence are
the newest changes, so TESTING.md asks for a remount and a restart
to confirm them.
