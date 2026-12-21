# Testing TGDrive

TGDrive v0.1.0 was written on a Linux machine, but it has since been
run on real Windows: sign-in works end to end, rclone downloads and
mounts a drive letter, and a folder was created and removed correctly.
The honest summary now is: **the logic is tested, the main integrations
have had a first real run, and the newest changes haven't.** This file
says exactly which is which, and what to check on Windows, in the order
that'll find problems fastest.

## Already verified

`npm test` runs 95 tests, all passing, and `npm run check` syntax-checks
every JavaScript file.

- Recycle Bin rules: real files go in, empty files, `~$` lock files,
  `.tmp` and `desktop.ini` don't; the 30-day split is exact.
- Chunk planning covers a file exactly, and a missing part is caught
  before a download is written.
- The sync diff handles new, changed, deleted-here, new-there and
  both-changed files, and download-only mode never deletes.
- Captions round-trip, ordinary chat messages decode to nothing, and a
  channel folds correctly through uploads, new versions, tombstones and
  delete-forever markers.
- Encryption round-trips and a wrong password fails cleanly.
- The WebDAV server gets real HTTP requests against an in-memory drive:
  auth refusal, `PROPFIND` listings, `GET`, `Range` reads, `PUT`,
  `DELETE`, 404s, and a 501 for `LOCK`.
- Orphan recognition: the exact mount TGDrive spawns matches in
  both upload modes and from the old network-mode build, while
  another app's rclone drive on another letter, `rclone sync` and
  `copy`, a hand-run mount with a different cache, another
  install's cache, and a process whose command line can't be read
  all fail the match. CIM and wmic output both parse, including
  one process, none, and a null command line, and the cleanup
  orchestration is tested with Windows stubbed out.
- rclone flags for both upload modes — including that `--network-mode`
  is absent and the volume name is plainly TGDrive — drive-letter
  fallback, slider stops, the 1.9 GB split ceiling, the settings
  migration, and version comparison.
- The access gate: key validation (empty, non-numeric, short and
  over-long pastes), a fresh computer and a saved-session-without-a-key
  both landing on "need the key first", the key alone unlocking
  sign-in but not tasks, and key plus a signed-in session as the only
  ready state. The guards the main process puts in front of every
  task throw until then.

## Not verified at all

The newest pass: the local drive presentation, the startup sequence,
the moved Folders and Sync details cards, and the appearance selector
have only had logic tests and stub renders. The installer hasn't been
built yet either. GramJS's QR helper has changed its callback shape
between versions before; it worked on the real run, but if QR sign-in
misbehaves after an update, `loginWithQr` in
`src/main/telegramAdapter.js` is the one place to look.

## Before you start

1. Make your own key at https://my.telegram.org (API development
   tools), the same way a user would. TGDrive ships with no key at
   all — there's no `.env` to fill in and no build secret — so the
   first screen asking for your `api_id`/`api_hash` is the product
   working as designed, not a setup step you missed.
2. Use a **spare Telegram account** for the first run if you can. TGDrive
   creates channels and pins an index; you'd rather discover a bug
   somewhere that doesn't matter.
3. Install WinFsp, then `npm install && npm start`. Leave rclone uninstalled on purpose: the first Mount press should download the official build into the app's tools folder, show progress, and mount. Then test a busy letter (map Z: to something else first) and confirm TGDrive falls back to Y: and says so.

## The Windows checklist

**Sign-in**
- [ ] A fresh install opens on the API key screen. QR and Phone are
      visibly locked, the steps read clearly, the my.telegram.org
      button opens the browser, and the tutorial button either opens
      the video or says "coming soon" — never a dead link.
- [ ] The key screen rejects a bad id and a short hash with a friendly
      message, accepts a real pair (try pasting with stray spaces),
      and never shows the hash again.
- [ ] With the key saved but no sign-in yet, nothing runs: no mount,
      no sync, no timers, and the tray's Sync/Mount items are disabled.
- [ ] QR code appears, refreshes itself, and scanning it signs in.
- [ ] An account with a cloud password gets the two-step screen, hint included.
- [ ] Phone sign-in works, including a wrong code and an expired one.
- [ ] Closing and reopening TGDrive reconnects without signing in again. Signing the session out from the phone produces a clear message, not a crash.
- [ ] Signing out clears the key and the session together, and the next
      launch starts at the key screen again.
- [ ] The edge case: with TGDrive closed, remove the key from the saved
      secrets but leave the session. The next launch should show the
      key screen with the "saved session, but no API key" note, keep
      every task off, and pick the session back up once you re-enter
      the same key.

**First run and the index**
- [ ] A private **TGDrive** channel is created, an index file is uploaded and pinned, and the revision goes up when you press "Save index to Telegram now".
- [ ] Private channels you already had appear as folders. **No chat, group or Saved Messages appears anywhere.**
- [ ] A private channel made on the phone shows up after a sync, and a file dropped into it from the phone is visible.
- [ ] **Phone media, Safi's 2026-12-21 screenshots.** A folder of videos sent through Telegram shows `.mp4` names with video icons in Explorer (never `file-4`), a captioned video keeps its title, phone photos appear as `.jpg` and open, and the file count and size are the same on the Drive page, the folder row, and after pressing Sync — sync used to zero a folder like this. Delete one phone video in Explorer: it goes to the Recycle Bin and stays gone after a refresh, and restoring it doesn't leave two copies.
- [ ] **A big video folder opens in seconds, then instantly.** Open the 69-video folder fresh: icons should fill in over a few seconds, not crawl for minutes, and Task Manager shouldn't show a gigabyte arriving — a thumbnail now costs a few 512 KB blocks per video. Close it, reopen it, and also reopen after restarting TGDrive: the second open should come from the disk cache. Play one video and seek near the end; seeking shouldn't restart a whole download. Then Clear read cache in Settings and confirm the next open is slow-ish again, which proves the cache was doing the work. The Log should also stay free of the old `symlinks not supported` error at mount.
- [ ] **This PC shows a size for Z:.** Used space matches the Drive page, free space reads about 1 TB, and copying a big file moves the used figure within a minute (rclone caches it for `--dir-cache-time`, 30s). The WebDAV side is unit-tested; WinFsp's rendering of it is not.
- [ ] **A cold start doesn't hang.** With the network unplugged, TGDrive still opens with the cached folders and counts and says it couldn't reach Telegram. On a slow connection the Drive page shows "Connecting…" then "Loading folders n/m", the window stays usable throughout, and a Telegram that never answers produces an error within about 30 seconds instead of a frozen app.

**The drive**
- [ ] **The red-X ghost should clean itself up.** The real diagnosis
      wasn't a remembered network mapping — `net use` found no
      connection and the registry had no key. It was rclone still
      running after the app had gone, holding a WinFsp volume whose
      WebDAV server no longer existed. Just starting TGDrive should
      close that orphan, the Drive card should say it closed an old
      drive process that was left behind, and Mount should then put
      a local drive under **Devices and drives**. **Keep your other
      rclone drive mounted on its letter while you test this** — the
      most important check here is that TGDrive never touches it,
      because the cleanup only ends a process whose command line is
      exactly TGDrive's own mount, cache folder included. If an
      orphan ever won't close, TGDrive mounts on the next free
      letter and names the manual fix: in Task Manager, end the
      rclone whose command line says `mount tgdrive:`, and leave any
      other rclone alone. Disconnecting the Explorer entry won't do
      it, because there's no mapping to disconnect.
- [ ] **Orphan it on purpose, once.** With the drive mounted, end
      TGDrive itself in Task Manager (not rclone), so rclone is left
      holding a dead volume exactly like a crash would leave it.
      Start TGDrive again: the orphan should close on startup, the
      letter should come back, and the Log should say what happened.
- [ ] `Z:` mounts and opens in Explorer, and the letter selector remounts cleanly. A busy letter falls back to the next free one and says so.
- [ ] Copy a small file in, a folder tree in, and a file with spaces and Bangla in its name. Open each one back.
- [ ] Rename a file, rename a top-level folder (the channel should follow), make a subfolder, delete a file — then check the Recycle Bin has it and Telegram still has the message.
- [ ] **Direct mode:** a large copy streams and Explorer waits for it. **Cache mode:** the same copy finishes fast and uploads behind it, and a Word file on the drive opens, edits and saves without VFS errors in the log.
- [ ] A file bigger than the split size uploads in parts and downloads byte-for-byte identical (compare hashes). Lower the split size on the Sync page first so you don't need 2 GB to test this; the slider should top out at 1.9 GB.
- [ ] Unmount, quit from the tray, and confirm in Task Manager that
      TGDrive's rclone is really gone and the letter has left
      Explorer — TGDrive now waits for both before it calls the
      drive unmounted. Your other rclone drive should still be
      there, untouched.

**Sync and other computers**
- [ ] Sync a local folder both ways, then change a file on each side and confirm you get a conflict copy rather than a silent overwrite.
- [ ] Delete a file locally: it should reach the Recycle Bin, not vanish from Telegram.
- [ ] Sign in on a second computer. It should see the same folders, notice a change within about a minute, and "Check for changes now" should find it immediately.
- [ ] Pause a folder, switch it to download-only, and confirm local deletions don't propagate.

**Recycle Bin and encryption**
- [ ] Restore from the bin for both a drive folder and a synced folder. Delete forever, then empty the bin, and confirm the Telegram messages really are gone.
- [ ] Turn encryption on, upload something, and look at the channel on your phone: random name, unreadable contents. Download it in TGDrive and confirm it matches. Try a wrong password on another machine and check the error is clear.

**Shell and settings**
- [ ] Light, dark and "Same as Windows" all look right as small preview cards,
      including the header toggle staying in sync with them.
- [ ] **Restart the PC (or sign out of Windows and back in).** TGDrive
      should already be in the tray with the drive mounted and a sync
      behind it — no window to open, nothing to press. This is also the
      check that the one-time migration reached Windows on an install
      that had Start with Windows saved off. Afterwards, flip either
      Startup toggle off and restart again: your choice should stick.
- [ ] Closing the window leaves TGDrive in the tray, and the tray's Quit
      really quits, rclone process and all.
- [ ] Cache usage, clearing the cache, and a custom cache folder. The
      size slider should stop at 5 GB, a cache on C: should carry the
      warning about filling Windows' drive, and choosing a folder on
      D: should quiet that warning down to a tick.
      Icons and thumbnails prepare themselves in the background; there
      shouldn't be a toggle or a button for them anywhere.
- [ ] Transfers sits above Folders on the Drive page (one quiet line
      when nothing's moving), Sync holds schedule, sync details and
      other computers, retention sits in the Recycle
      Bin, and Settings is just appearance, startup, uploads, cache,
      encryption and account.
- [ ] Updates, end to end, on real Windows — this is the part no test
      here can prove. Publish a throwaway patch release, then check:
      the notification appears (and clicking it opens the popup), the
      popup shows your notes, **Update now** downloads with real
      progress, the drive unmounts, Setup installs without a wizard
      or a SmartScreen stop, and TGDrive comes back on the new version
      with the drive remounted. Repeat from the Portable exe, which
      should download beside itself and open the new copy instead of
      pretending to install. **Later** should stay quiet for a day,
      and Settings → Updates should offer the same update meanwhile.
- [ ] The log updates live, exports, and clears. Trigger a Telegram rate limit if you can and check the message is readable.

**Packaging**
- [ ] `npm run dist` produces the NSIS installer and the portable build, both with the TGDrive icon, app id `com.sritzone.tgdrive`, and SR IT Zone as publisher.
- [ ] Install on a clean Windows user account. The installer should
      need no secrets to build, and first run should ask for that
      user's own key before anything else works.
- [ ] Check the built app and the repository for secrets before publishing: there should be no `api_id`/`api_hash` value anywhere, and `git status` should never show `.env`, a session, or a generated key file.

## Known limits to confirm rather than discover

- Reads buffer the whole file, so streaming a big video from the drive
  will be slow. Encryption does the same on upload.
- Folder listings live in memory and refresh on startup and sync,
  or a newer index revision.
- Bandwidth limits apply to the mounted drive through rclone; GramJS
  transfers during folder sync aren't throttled yet.
- WebDAV `LOCK` isn't implemented, which is why Office editing belongs
  in cache mode.

## Copying into the drive (the MKCOL bug)

A real log showed why folder copies never started: rclone sent
`MKCOL /Test/` for a folder that already existed, the empty path fell
through to the validator, and "Unsafe path." came back every two
seconds while rclone retried. Files copied straight onto the drive
letter failed too, because the root had no channel to hold them, and a
missing file answered PROPFIND as an invented directory.

All three are fixed and covered by `test/upload.test.js`, which replays
rclone's exact requests against a fake Telegram. On Windows, a good
copy now logs `Copy started: name (N bytes)` followed by
`Uploaded name (N bytes)`, and the Transfers card shows the file from
the first byte. If Telegram refuses, Transfers and the Log both say so
and Explorer gets a real error. The log lives on the Log page (Export
saves it as text); the raw activity is in `tgdrive.json` under
`%APPDATA%\TGDrive`.

Before retesting a stuck copy, cancel it in Explorer and unmount once.
rclone may still be retrying the old request against the old server,
and a fresh mount is the clean proof.

Index pinning also learned manners: saves seconds apart coalesce into
one, and a Telegram flood wait defers the pin quietly instead of
erroring. Other computers read the latest index message, so a late pin
loses nothing, and the remembered pin finishes on a timer or the next
refresh.

## The "nothing loads, nothing syncs" round (2026-12-21)

The cause was one line: the timeout helper called `.next()` on a
GramJS `RequestIter`, which doesn't have one — only
`[Symbol.asyncIterator]()` hands you the iterator. Every dialog scan
and channel read threw, and sync reduced the wreckage to "Sync
finished." Tests now keep the real GramJS shape. On Windows, in order:

1. Launch: folders and counts appear, the loading pill clears, and
   there's no red "Telegram didn't load properly" card.
2. Put a small file in a synced local folder, press Sync now. The
   toast should say "1 uploaded", the file should appear in the
   Telegram channel, and a second sync should say everything was
   already up to date. The Log shows each folder's plan
   (`N file(s) here, M on Telegram — …`); if anything fails, send
   those lines plus the error lines under them.
3. Delete a throwaway channel in Telegram, press Sync now: its
   folder should leave the list, with a Log line saying so.
4. Settings → Save index to Telegram now: the toast names the
   revision and whether the pin actually happened or Telegram asked
   us to wait.
5. Remove forever on an empty test folder: the channel should
   disappear from Telegram. If Telegram refuses, TGDrive offers
   "Forget it for good" instead, and the folder must not reappear
   after a refresh or on another computer.

## Connection that stays (2026-12-21)

One GramJS client now lives for the whole app run, with its own ping
and reconnect left alone, and channel reads ask only for messages
newer than the last one TGDrive holds. Manual Sync now, a
delete/edit update, and a daily pass per folder are the full
reconciles, because incremental reads can't see deletions.

On Windows, in order: start TGDrive with wifi off — the cached
folders and drive should appear, with a quiet Reconnecting pill and
no empty page. Turn wifi on and don't touch anything; the pill
should clear by itself and counts should catch up. Drop wifi while
a video folder is open in Explorer, then restore it — the drive
letter must not blink or demand a remount. Last, sleep the PC for
ten minutes and wake it: TGDrive should reconnect without a restart.
Sleep/wake especially can't be proven anywhere else.
