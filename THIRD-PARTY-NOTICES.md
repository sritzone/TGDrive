# Third-party notices

TGDrive's own code is © 2026 SR IT Zone (see LICENSE). The components
below belong to their authors and keep their licenses.

## Bundled dependencies

| Component | License | Used for |
|---|---|---|
| [Electron](https://www.electronjs.org) | MIT | The desktop shell. Electron also carries Chromium and Node.js notices, which ship inside the app. |
| [GramJS](https://github.com/gram-js/gramjs) (`telegram` on npm) | MIT | Talking to Telegram's MTProto API: sign-in, channels, uploads and downloads. |
| [qrcode](https://github.com/soldair/node-qrcode) | MIT | Drawing the sign-in QR code. |
| [electron-builder](https://www.electron.build) | MIT | Build-time only, for the NSIS installer and portable executable. |

## Optional external tools (not bundled)

TGDrive does **not** ship these. The drive-letter feature calls them if
the user has installed them, and everything else works without them.

| Tool | License | Notes |
|---|---|---|
| [rclone](https://rclone.org) | MIT | Mounts TGDrive's local WebDAV filesystem and provides the VFS cache. |
| [WinFsp](https://winfsp.dev) | GPLv3, with a FLOSS exception | The Windows filesystem driver rclone mounts through. Because TGDrive neither bundles nor links WinFsp — rclone talks to it — TGDrive's own license isn't affected. If a future release ever wants to ship WinFsp in the installer, read its license and the FLOSS exception properly first, or arrange a commercial license. |

Full license texts are available from each project and, for npm
packages, in `node_modules/<package>/LICENSE` after `npm install`.
