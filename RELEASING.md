# Releasing TGDrive

The short version: bump the number, build, test the `.exe`, publish a
GitHub Release with both files. The app's own update check reads that
release, so the tag and `package.json` must always agree.

## Where the version lives

One place only: `"version"` in `package.json`. Electron reads it at
runtime, so Settings, the update check, and the installer's own
properties all show whatever is there. Never edit a version anywhere
else, and don't edit that line by hand either — `npm version` does it
properly, lockfile and git tag included.

## 0. Work in a real clone

`npm version` needs git, so a downloaded ZIP folder won't do. Once:

```powershell
git clone https://github.com/sritzone/TGDrive.git
cd TGDrive
npm install
```

From then on, updating your folder is `git pull`, nothing else.

## 1. Bump the version

Skip this step for the very first release — the app already says
0.1.0, and that's the release you're making.

After that, pick one, depending on what changed:

| Command | 0.1.0 becomes | Use it for |
|---|---|---|
| `npm version patch` | 0.1.1 | Bug fixes, small polish |
| `npm version minor` | 0.2.0 | New features people will notice |
| `npm version major` | 1.0.0 | A big milestone — TGDrive grown up |

The command refuses to run with uncommitted changes, which is a
feature: commit or stash first. It then updates `package.json` and
`package-lock.json`, makes a commit, and tags it `v0.1.1` (or
whatever the new number is). Push both:

```powershell
git push --follow-tags
```

## 2. Build

```powershell
npm test
npm run dist
```

`dist/` gets exactly two files worth shipping:

- `TGDrive-Setup-0.1.0.exe` — the installer most people should use
- `TGDrive-Portable-0.1.0.exe` — runs without installing

(with whatever the current version is in place of `0.1.0`)

The filenames carry the version on purpose, so anyone can tell
which build they have just by looking at it, and old releases stay
easy to tell apart. Because the names change each release, the
README's download buttons point at the latest release page rather
than straight at a file, so they never need editing. Leave `latest.yml` and the
`.blockmap` files in `dist/` — nothing needs them. TGDrive doesn't
use electron-updater; its own updater reads the GitHub release
directly and looks for exactly `TGDrive-Setup-<version>.exe` and
`TGDrive-Portable-<version>.exe`, so dragging in the two exe files
by hand is genuinely the whole job. The flip side is worth knowing:
rename a file on upload, or publish only one of them, and that kind
of copy falls back to sending people to the release page.

## 3. Test the actual exe

Install `TGDrive-Setup-<version>.exe` and use it like a new user would: key
screen, QR sign-in, Mount, a file copied in Explorer, a delete that
lands in the Recycle Bin, Settings showing the new version at the
bottom. Restart the PC when the release touches startup or mounting.
A build that only passed `npm start` hasn't been tested yet.

## 4. Publish the release

1. On GitHub, open the repo → **Releases** → **Draft a new release**.
2. **Choose a tag**: pick the `v0.1.1` tag you pushed. For the first
   release there's no tag yet, so type `v0.1.0` and let GitHub create
   it on publish.
3. **Title**: `TGDrive v0.1.1` — or give it a little character, like
   `TGDrive v0.2.0 — the Recycle Bin release`.
4. **Notes**: a few lines, template below.
5. Drag in the two versioned exe files from `dist/`.
6. **Publish release.** Don't tick *Set as a pre-release* unless you
   mean it: GitHub's "latest" skips pre-releases, so the README
   download buttons and the in-app update check wouldn't see it.

That's the whole release. The README's latest-release links move to
the new version by themselves, and running copies notice within six
hours at the latest — a Windows notification, a popup with your
release notes in it, and one **Update now** button that downloads,
verifies, installs silently, and relaunches. Which is also why the
notes matter more than they used to: they're no longer a page people
might visit, they're the thing TGDrive puts in front of everyone.
Write the first few lines for a person deciding whether to press a
button.

One honest limit: the updater only exists in builds that carry it, so
anyone on a version from before it shipped still has to download one
release by hand. After that, TGDrive looks after itself.

## Release notes template

```markdown
Your own Telegram account, as a normal Windows drive — no TGDrive
server, no chats imported, and you bring your own Telegram key.

### Download
- **TGDrive-Setup-<version>.exe** — recommended. Installs TGDrive with
  shortcuts and startup mounting.
- **TGDrive-Portable-<version>.exe** — runs without installing.

### What's new
- ...

### First time here?
You'll need Windows 10 or 11, a Telegram account, your own free
api_id/api_hash from my.telegram.org (the app walks you through it),
and WinFsp for the drive letter. Windows may say it doesn't
recognise the app, because TGDrive isn't code-signed yet —
**More info › Run anyway** is the way through.

Young software: keep a second copy of anything irreplaceable.
```

## If something goes wrong after publishing

A bad release isn't a disaster. Fix the problem, `npm version
patch`, build, test, and publish the next one — "latest" moves
forward and the broken build stops being what people download.
Editing an already-published release's files is possible too, but
anyone who already downloaded it keeps the old copy and the version
number stops meaning anything, so a fresh patch release is cleaner.
