'use strict';
/** Update check against GitHub Releases. Deliberately quiet when the
 *  repository doesn't exist yet or the user is offline: "couldn't check"
 *  is a normal state, not an error dialog. */
const REPO = 'sritzone/TGDrive';

function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
  }
  return 0;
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
    // A release carries Setup and Portable; the update link should
    // land on the installer, whatever order GitHub lists them in.
    const exes = (r.assets || []).filter((a) => /\.exe$/i.test(a.name));
    const asset = exes.find((a) => /setup/i.test(a.name)) || exes[0];
    return compareVersions(currentVersion, latest) < 0
      ? { status: 'update-available', currentVersion, latest, name: r.name || latest, notes: r.body || '', url: (asset && asset.browser_download_url) || r.html_url, publishedAt: r.published_at }
      : { status: 'up-to-date', currentVersion, latest, message: 'TGDrive is up to date.' };
  } catch (e) {
    return { status: 'unavailable', currentVersion, message: 'Could not reach GitHub. Check your connection.' };
  }
}
module.exports = { checkForUpdates, compareVersions, REPO };
