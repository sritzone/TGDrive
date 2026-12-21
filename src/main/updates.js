'use strict';
/** Updates, straight from GitHub Releases.
 *
 *  Safi publishes each release by hand — two versioned exe files and
 *  nothing else — so there's no electron-updater here and no
 *  latest.yml to forget. This file asks GitHub what's newest, picks
 *  exactly the exe this copy of TGDrive needs, and downloads it with
 *  proof it arrived whole. main.js owns the timing, the notification,
 *  and the actual install; everything here is testable without
 *  Electron, Windows, or a network.
 *
 *  The trust rules are narrow on purpose. The only file TGDrive will
 *  ever download is an exe from sritzone/TGDrive's own release, over
 *  https, named exactly the way the build names it, and the finished
 *  file has to match the size GitHub reported (and the sha256, when
 *  GitHub gives one) before anything is allowed to run it. */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const REPO = 'sritzone/TGDrive';
const DISMISS_GAP_MS = 24 * 60 * 60 * 1000; // "Later" buys a day, not forever
const RELEASE_DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`;

/** Numbers, not strings: 0.10 beats 0.9, v0.1 equals 0.1.0, and a
 *  prerelease sits below its release (0.2.0-beta < 0.2.0). Junk
 *  counts as zero rather than throwing — a malformed tag shouldn't
 *  crash startup. */
function parseVersion(v) {
  const [core, pre] = String(v ?? '').trim().replace(/^v/i, '').split('-', 2);
  return { parts: core.split('.').map((n) => parseInt(n, 10) || 0), pre: pre || null };
}
function compareVersions(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  for (let i = 0; i < Math.max(pa.parts.length, pb.parts.length); i++) {
    if ((pa.parts[i] || 0) !== (pb.parts[i] || 0)) return (pa.parts[i] || 0) < (pb.parts[i] || 0) ? -1 : 1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;   // the release itself beats its prereleases
  if (!pb.pre) return -1;
  return pa.pre < pb.pre ? -1 : 1;
}

/** Which TGDrive is this? The answer decides what "update" can even
 *  mean: an installed copy can run the new Setup, a portable copy can
 *  only fetch its successor, and a dev folder gets the release page. */
function detectInstallKind({ isPackaged, platform = process.platform, env = process.env } = {}) {
  if (!isPackaged || platform !== 'win32') return 'dev';
  if (env.PORTABLE_EXECUTABLE_DIR || env.PORTABLE_EXECUTABLE_FILE) return 'portable';
  return 'installed';
}

const assetName = (kind, version) => `TGDrive-${kind === 'portable' ? 'Portable' : 'Setup'}-${version}.exe`;

/** Exactly the two files the build produces, from exactly this repo.
 *  A Setup for the wrong version, a renamed exe, an http link, or an
 *  asset hosted somewhere else all fail the same way: no asset, and
 *  the popup falls back to the release page instead of guessing. */
function pickAssets(assets, version) {
  const pick = (kind) => {
    const name = assetName(kind, version);
    const a = (assets || []).find((x) => x && x.name === name);
    if (!a || typeof a.browser_download_url !== 'string') return null;
    if (!a.browser_download_url.startsWith(RELEASE_DOWNLOAD_PREFIX)) return null;
    if (!a.browser_download_url.endsWith(`/${name}`)) return null;
    const size = Number(a.size);
    if (!Number.isFinite(size) || size <= 0) return null;
    // GitHub sometimes sends "sha256:<hex>". Nice when it's there,
    // never required — size is the check that always runs.
    const digest = typeof a.digest === 'string' && /^sha256:[0-9a-f]{64}$/i.test(a.digest)
      ? a.digest.slice(7).toLowerCase() : null;
    return { name, url: a.browser_download_url, size, sha256: digest };
  };
  return { setup: pick('setup'), portable: pick('portable') };
}

async function checkForUpdates(currentVersion, fetchImpl = globalThis.fetch) {
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': `TGDrive/${currentVersion}` },
    });
    if (res.status === 404) return { status: 'no-releases', currentVersion, message: 'No releases have been published yet. You are on the newest build you have.' };
    if (!res.ok) return { status: 'unavailable', currentVersion, message: `GitHub answered ${res.status}. Try again later.` };
    const r = await res.json();
    const latest = String(r.tag_name || '').replace(/^v/, '');
    if (!latest) return { status: 'no-releases', currentVersion, message: 'The latest release has no version tag.' };
    const assets = pickAssets(r.assets, latest);
    // Only this repo's own pages are ever opened from the popup.
    const releaseUrl = typeof r.html_url === 'string' && r.html_url.startsWith(`https://github.com/${REPO}/releases/`)
      ? r.html_url : `https://github.com/${REPO}/releases/latest`;
    return compareVersions(currentVersion, latest) < 0
      ? { status: 'update-available', currentVersion, latest, name: r.name || latest, notes: r.body || '',
          releaseUrl, url: releaseUrl, assets, publishedAt: r.published_at }
      : { status: 'up-to-date', currentVersion, latest, releaseUrl, message: 'TGDrive is up to date.' };
  } catch (e) {
    return { status: 'unavailable', currentVersion, message: 'Could not reach GitHub. Check your connection.' };
  }
}

/** Should the automatic check actually say anything? Once per version
 *  per session at most, and a version the user put off stays quiet
 *  for a day. A newer version than the dismissed one always speaks —
 *  "Later" was about that release, not about updates in general. */
function shouldPromptUpdate(info, { dismissed = null, sessionPrompted = [], now = Date.now() } = {}) {
  if (!info || info.status !== 'update-available') return false;
  if (sessionPrompted.includes(info.latest)) return false;
  if (dismissed && dismissed.version === info.latest && now - (dismissed.at || 0) < DISMISS_GAP_MS) return false;
  return true;
}

/** Size always, sha256 when GitHub offered one. Returns the reason
 *  instead of a bare false, because "the download was cut short" and
 *  "this isn't the file GitHub described" deserve different words. */
function verifyDownload(asset, { size, sha256 } = {}) {
  if (!asset || !Number.isFinite(size)) return { ok: false, error: 'The download did not finish.' };
  if (size !== asset.size) return { ok: false, error: 'The download was cut short, so TGDrive will not run it. Try again.' };
  if (asset.sha256 && String(sha256 || '').toLowerCase() !== asset.sha256) {
    return { ok: false, error: 'The file does not match what GitHub published, so TGDrive will not run it. Try again.' };
  }
  return { ok: true };
}

/** Stream the exe to a .part file, hash it as it lands, verify, and
 *  only then give it its real name. A dropped connection, a cancel,
 *  or a bad verify leaves nothing behind that anything could run. */
async function downloadAsset(asset, destDir, { onProgress = () => {}, signal, fetchImpl = globalThis.fetch } = {}) {
  if (!asset || !String(asset.url || '').startsWith(RELEASE_DOWNLOAD_PREFIX)) throw new Error('That download did not come from TGDrive\'s GitHub release.');
  await fsp.mkdir(destDir, { recursive: true });
  const dest = path.join(destDir, asset.name);
  const part = `${dest}.part`;
  await fsp.rm(part, { force: true });
  const hash = crypto.createHash('sha256');
  let received = 0, lastSaid = 0;
  try {
    const res = await fetchImpl(asset.url, { redirect: 'follow', signal, headers: { 'User-Agent': 'TGDrive-updater' } });
    if (!res.ok || !res.body) throw new Error(`GitHub answered ${res.status} for the download. Try again.`);
    const out = fs.createWriteStream(part);
    try {
      for await (const chunk of res.body) {
        const buf = Buffer.from(chunk);
        received += buf.length;
        if (received > asset.size) throw new Error('The file is bigger than GitHub said it should be, so TGDrive stopped. Try again.');
        hash.update(buf);
        if (!out.write(buf)) await new Promise((r) => out.once('drain', r));
        const now = Date.now();
        if (now - lastSaid > 150 || received === asset.size) {
          lastSaid = now;
          onProgress({ received, total: asset.size, percent: Math.min(100, Math.round((received / asset.size) * 100)) });
        }
      }
    } finally { await new Promise((r) => out.end(r)); }
    const check = verifyDownload(asset, { size: received, sha256: hash.digest('hex') });
    if (!check.ok) throw new Error(check.error);
    await fsp.rm(dest, { force: true });
    await fsp.rename(part, dest);
    onProgress({ received, total: asset.size, percent: 100 });
    return { file: dest, size: received };
  } catch (e) {
    await fsp.rm(part, { force: true }).catch(() => {});
    if (e && (e.name === 'AbortError' || signal?.aborted)) { const c = new Error('Download cancelled.'); c.cancelled = true; throw c; }
    // fetch's own words ("fetch failed", socket codes) help nobody.
    if (e instanceof TypeError) throw new Error('The connection dropped during the download. Check your internet and try again.');
    throw e;
  }
}

module.exports = { checkForUpdates, compareVersions, pickAssets, assetName, detectInstallKind,
  shouldPromptUpdate, verifyDownload, downloadAsset, REPO, DISMISS_GAP_MS, RELEASE_DOWNLOAD_PREFIX };
