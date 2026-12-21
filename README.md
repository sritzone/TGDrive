<div align="center">

<img src="assets/logo.png" alt="TGDrive logo" width="128">

# TGDrive

**Your own Telegram account, as a normal Windows drive.**

No TGDrive server. No chats imported. No key baked in.<br>
Your files travel from your computer straight to your Telegram account — and that's the whole route.

<br>

![Version](https://img.shields.io/github/v/release/sritzone/TGDrive?label=version&color=FF6B3D&style=for-the-badge)
![Platform](https://img.shields.io/badge/Windows-10_%7C_11-1a1a1a?style=for-the-badge)
![Built with](https://img.shields.io/badge/Electron-45-1a1a1a?style=for-the-badge)
![Licence](https://img.shields.io/badge/licence-proprietary_%C2%B7_free_to_use-FF6B3D?style=for-the-badge)

<br>

[**Download**](#download) · [**Why TGDrive**](#why-tgdrive) · [**Features**](#features) · [**How it works**](#how-it-works) · [**First run**](#first-run--your-key-comes-first) · [**Status**](#status--whats-proven-and-what-isnt) · [**FAQ**](#faq) · [**Build**](#building-from-source) · [**Licence**](#licence)

</div>

---

## Download

| | |
|---|---|
| [**⬇ TGDrive Setup**](https://github.com/sritzone/TGDrive/releases/latest) | **Recommended.** Installs TGDrive with Desktop and Start Menu shortcuts, starts with Windows, and mounts your drive on its own. |
| [**⬇ TGDrive Portable**](https://github.com/sritzone/TGDrive/releases/latest) | Runs without installing anything. Settings and your session still live in your Windows user profile, so it's portable in the "no installer" sense, not the "USB stick" one. |
| [**📦 See all releases**](https://github.com/sritzone/TGDrive/releases) | Every version in one list, newest first — release notes, dates, and the files under Assets. Handy if you want an older build. |

Both buttons open the [latest release](https://github.com/sritzone/TGDrive/releases/latest), where the files sit under Assets with the version in the filename. Both are the same app — the installer is simply the one that remembers to start with your PC. The version you're running sits at the bottom of Settings, and you shouldn't have to go looking for a newer one: TGDrive checks GitHub on every launch and every six hours after that, sends a Windows notification when a release is out, and offers the update in a popup with the release notes. **Update now** downloads the new Setup from that release, checks the file arrived whole, installs it quietly, and brings TGDrive back updated. A portable copy can't replace itself, so it downloads the new exe beside itself and opens that instead. Please take updates when they come — an old version keeps bugs and security issues the new one already fixes.

Two things worth knowing before the first run, neither of them alarming:

- **Windows may not recognise TGDrive yet.** Code-signing certificates cost real money and this is a free app, so SmartScreen can show "Windows protected your PC" on a fresh download. **More info › Run anyway** is the way through. If you'd rather not take that on faith, the source is right here and [building it yourself](#building-from-source) takes three commands.
- **The drive letter needs WinFsp.** It's a small, free Windows filesystem driver, and it isn't bundled because its licence prefers that you install it yourself. TGDrive notices when it's missing and links you to the [official download](https://winfsp.dev); rclone it fetches on its own, once, the first time you press Mount. Folder sync needs neither.

---

## Why TGDrive

Telegram gives every account a lot of room for files. TGDrive turns that room into a drive letter — `Z:` unless you'd rather pick another — so Explorer, your editor, and every other program can treat it like any other disk.

Three decisions shape everything else in the app:

| | |
|---|---|
| **It's your account, not ours** | TGDrive has no backend to sign up for and nothing to shut down. Files sit in private channels inside your own Telegram account, described by their own captions, so even a brand-new install can rebuild the whole drive from Telegram alone. |
| **Your chats stay out of it** | TGDrive only ever reads private broadcast channels. It doesn't import chats, groups, or Saved Messages, and sync never will. A drive should hold the folders you chose, not your conversations. |
| **Your key stays yours** | The app ships with no Telegram key at all. You bring your own on first run, which means nobody can extract a shared key from the installer and get every copy of TGDrive switched off at once. |

## Features

### The drive

- **A real local drive.** TGDrive serves its own filesystem on your computer and mounts it through [rclone](https://rclone.org) and [WinFsp](https://winfsp.dev). Explorer shows it under **Devices and drives** with a plain **TGDrive** label, where copy, rename, and delete behave the way they do everywhere else.
- **It sets itself up.** Press Mount and, if rclone isn't already on your PC, TGDrive downloads the official build once into its own data folder. An existing rclone from PATH, winget, Scoop, or Chocolatey gets used as-is.
- **Busy letter? No drama.** If `Z:` is taken, TGDrive quietly takes the next free letter and tells you which one it chose.
- **It cleans up after itself.** A crash can leave a drive process behind, so TGDrive looks for its own leftovers on startup and closes them. Other apps' rclone drives are never touched — the match requires TGDrive's exact mount and cache folder.

### Folders and files

| Capability | How TGDrive handles it |
|---|---|
| **Folders** | Each top-level folder is a private Telegram channel. Make a folder in TGDrive and the channel appears; make a private channel on your phone and the folder shows up. Renames travel both ways, Removing a folder from the drive keeps its channel and files, and you can put it back anytime; only Remove forever, behind its own confirm, deletes the channel itself. |
| **Recycle Bin** | Deleting a file doesn't delete anything on Telegram. It lands in the bin for 30 days, where you can restore it, delete it forever, or empty the bin yourself. Empty files, `.tmp` files, Office lock files, and `desktop.ini` skip the bin entirely. |
| **Folder sync** | Point TGDrive at a folder on your PC and it'll keep it matched with a channel — up, down, or both — on a schedule. SHA-256 hashes from the last sync let it tell "I deleted it here" apart from "another machine added it", and when both sides changed a file, it keeps both copies by default. |
| **Big files** | Anything past Telegram's per-file ceiling uploads in parts (1.9 GB at most per part) and stitches itself back together on download, checksum verified. |
| **Encryption** | Optional AES-256-GCM on your computer before upload, with random names on Telegram. Off by default, and the app is blunt about the catch: forget the password and those files are gone. |
| **Other computers** | A pinned index in a private TGDrive channel means every computer signed in to your account sees the same drive. Each machine leaves a small heartbeat, and TGDrive checks for a newer index about once a minute. |

### Everyday behaviour

- **Two startup toggles, both on.** Start with Windows, and mount the drive when TGDrive starts. The first sync, staying in the tray when you close the window, and preparing icons and thumbnails aren't settings — they simply happen.
- **A cache that won't eat C:.** The read cache stops at 5 GB, and Settings warns you while that cache lives on Windows' own drive, with a button to move it to D: or somewhere safer.
- **Simple pages.** Drive holds the drive, transfers, and folders. Sync holds the schedule and the mechanics. Recycle Bin, Settings, and Log each do one job, in light or dark, following Windows if you'd like.

## How it works

```text
┌─────────────────────────────── your computer ───────────────────────────────┐
│                                                                             │
│   File Explorer ──► WinFsp + rclone ──► TGDrive's local WebDAV server      │
│                     (local drive Z:)                 │                      │
│                                                      ▼                      │
│                                            drive service + index            │
│                                            (bin rules, hashing, parts)      │
│                                                      │                      │
└──────────────────────────────────────────────────────┼──────────────────────┘
                                                       │  MTProto (GramJS)
                                                       ▼
┌──────────────────────────── your Telegram account ──────────────────────────┐
│                                                                             │
│   private TGDrive channel ──► pinned index, machine heartbeats             │
│   one private channel per folder ──► files as messages, self-describing    │
│                                                                             │
└─────────────────────────────────────────────────────────────────────────────┘
```

Every uploaded file carries a compact caption — path, size, hash, version, part number — so a channel explains itself without any local database. Deletes become markers rather than Telegram deletions, which is what makes the Recycle Bin and restore possible. The mount design and rclone flags are written up in [docs/DRIVE-MOUNT.md](docs/DRIVE-MOUNT.md).

## First run — your key comes first

**TGDrive doesn't ship with a Telegram key, and it never will.** Telegram won't even begin a sign-in without an `api_id`/`api_hash` pair, so the first screen asks for yours. QR and Phone stay locked until it's saved, and mounting, sync, and uploads stay off in the main process — not just greyed out — until you're signed in as well.

Making a key takes about a minute and it's free:

1. Sign in at [my.telegram.org](https://my.telegram.org) with your phone number. The key screen has a button that takes you straight there.
2. Open **API development tools** and create an app if it asks — any name will do.
3. Paste the `api_id` and `api_hash` into TGDrive, then sign in by QR code or phone number. If your account has two-step verification, TGDrive asks for that password next.

Prefer to watch? Both tutorials are in Bangla: [getting your API key](https://youtu.be/lBSwCwXLLM4) walks through my.telegram.org step by step, and [How to use TGDrive](https://youtu.be/ZB5xjCrTg5s) covers install, sign-in, the drive, folders, sync, and every setting. The same videos sit behind the Tutorial and How to use TGDrive buttons inside the app.

Why ask everyone to do this? A key built into an app can be pulled out of the installer by anyone holding it. If somebody abuses that key, Telegram can ban it, and every copy of the app stops working at the same moment. With your own key, the only person who can get your drive switched off is you.

The pair lives on your computer beside your session, encrypted where Windows allows it. The hash is masked while you type it, never shown again, never logged, and signing out clears the key and the session together. Treat it like a password, and keep it out of screenshots.

### What you need

- Windows 10 or 11 (64-bit) and a Telegram account
- For the drive letter: [WinFsp](https://winfsp.dev), a small free driver you install yourself — TGDrive links you to the official download if it's missing. Folder sync works without WinFsp or rclone.

## Status — what's proven, and what isn't

TGDrive has had a real run on Windows: key entry, QR sign-in through the cloud-password step, rclone downloading itself and mounting a drive, folders being created and removed correctly, and the Setup and Portable executables building cleanly. The logic underneath — bin rules, sync diffs, file parts, encryption, WebDAV, letter fallback, the access gate, update checks and download verification — carries 95 passing tests.

Large uploads, encryption on real files, and two computers sharing one drive still need their turn on real hardware, and [TESTING.md](TESTING.md) says exactly which is which. That's why the version starts with a zero.

One calm piece of advice: TGDrive treats deletions carefully, but it's young software storing your files in a service that wasn't built to be a disk. Keep another copy of anything you couldn't replace.

## FAQ

**Is this unlimited storage?**
Telegram doesn't publish a simple cap for personal files, and TGDrive doesn't invent one — Explorer shows exactly how much you've used, plus a terabyte of headroom that grows with the drive, because Windows wants a number and Telegram doesn't give one. Use your account sensibly and within Telegram's terms; abuse is how accounts get restricted.

**Does TGDrive read my chats or Saved Messages?**
No. It reads private broadcast channels only, and there's no chat import to turn on by accident.

**Why do I need my own API key?**
Because a shared key inside an installer is a shared point of failure: one person's abuse, one Telegram ban, and everyone's drive stops. Your key, your account, your drive. The walkthrough above takes about a minute.

**What happens if I delete a file by mistake?**
It waits in the Recycle Bin for 30 days. Restore puts it back; nothing leaves Telegram until you delete it forever or the retention sweep runs.

**Can I use the same drive on another computer?**
Yes — sign in with the same account and the pinned index shows that machine the same folders. Give each computer the same key or its own; either works, since the key identifies the app, not the drive.

**My drive letter is taken. What now?**
TGDrive takes the next free letter from `Z:` downward and says which one it used. You can also pick a different starting letter in Settings.

**Is my Telegram password or session sent anywhere?**
Only to Telegram, through GramJS, the same way any Telegram client works. TGDrive has no server to send anything else to. The session and key stay in local storage on your PC, and signing out clears both.

**What if I forget my encryption password?**
Those files can't be recovered — not by TGDrive, not by Telegram. Encryption is off unless you turn it on, and the app warns you before you do.

## Building from source

```powershell
git clone https://github.com/sritzone/TGDrive.git
cd TGDrive
npm install
npm start        # run the app
npm test         # pure-logic and WebDAV tests
npm run check    # syntax-check every JavaScript file
npm run dist     # NSIS installer + portable .exe in dist/
```

There's no build key and there are no secrets to configure: the app contains no `api_id` or `api_hash`, so `npm run dist` works from a plain clone, and there's nothing in the result for anyone to extract. The access gate lives in `src/core/accessGate.js`, and the main process checks it in front of every task — mounting, sync, uploads, downloads, the index, Recycle Bin actions, timers, and the tray included. Update checks sit outside the gate on purpose, because a copy waiting on the key screen still deserves its security fixes. The renderer only explains the rule; it isn't trusted to enforce it.

Cutting a release — version bump, build, test, publish — is written down in [RELEASING.md](RELEASING.md).

### Project structure

```text
src/
├── core/       pure, tested logic — access gate, sync diff, file parts,
│               captions, bin rules, encryption, drive-process matching
├── main/       Electron main process — Telegram adapter (every GramJS call),
│               drive service, WebDAV server, rclone mount, sync engine
├── preload/    the narrow bridge between main and renderer
└── renderer/   vanilla HTML/CSS/JS interface, no framework
test/           node --test suites for the core and the WebDAV server
docs/           DRIVE-MOUNT.md — how the drive letter works
assets/         logo and icons        build/   installer icons
```

## Privacy and security, in short

- No TGDrive server, no analytics, no account beyond your Telegram one.
- Your key and session never leave your computer except to talk to Telegram itself, and `.gitignore` is set up so they can't be committed by accident.
- The local WebDAV server binds to your own machine and requires credentials TGDrive generates per run.
- Optional encryption happens before upload, so Telegram only ever sees ciphertext with random names.

## Credits

TGDrive stands on good open-source work, each piece keeping its own licence — details in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md):

| Project | Role | Licence |
|---|---|---|
| [Electron](https://www.electronjs.org) | desktop shell | MIT |
| [GramJS](https://github.com/gram-js/gramjs) | Telegram MTProto client | MIT |
| [rclone](https://rclone.org) | mounts the local filesystem, VFS cache | MIT |
| [WinFsp](https://winfsp.dev) | Windows filesystem driver (installed by you, not bundled) | GPLv3 with FLOSS exception |
| [qrcode](https://github.com/soldair/node-qrcode) · [electron-builder](https://www.electron.build) | sign-in QR · packaging | MIT |

## Licence

TGDrive is © 2026 SR IT Zone (Safi), all rights reserved — see [LICENSE](LICENSE).

You're welcome to download it and use it free, at home or at work, and to read the source to check exactly what it does with your files. What the licence doesn't allow is selling it, rebranding it, or passing off a modified version as your own product. The source is public for transparency; that isn't the same thing as open source.

<div align="center">

<br>

*TGDrive isn't affiliated with, endorsed by, or connected to Telegram.<br>
You're responsible for what you store in your account and for following Telegram's terms.*

</div>
