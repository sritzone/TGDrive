'use strict';
/** Windows network-drive mappings, as pure text parsing.
 *
 *  An early TGDrive mount used rclone's --network-mode, and Windows
 *  remembered it as a persistent network drive: a red-X
 *  "TGDrive (\\server) (Z:)" ghost under Network locations that
 *  outlives the mount and keeps the letter reserved. Cleaning that
 *  up safely means first knowing exactly which mappings are ours,
 *  so this file only parses and matches — driveMount.js does the
 *  actual deleting, and only for mappings this file calls ours. */

/** Parse `net use` output. The status and provider words change with
 *  the Windows display language, so the parser anchors on the two
 *  things that don't: a drive letter followed by a UNC path.
 *  Lines without a letter (remembered connections to a share) and
 *  headers simply don't match. */
function parseNetUse(output) {
  const mappings = [];
  for (const raw of String(output || '').split(/\r?\n/)) {
    const m = /^\s*(.*?)\s+([A-Za-z]:)\s+(\\\\\S+)(?:\s+(.*\S))?\s*$/.exec(raw);
    if (m) {
      mappings.push({
        letter: `${m[2][0].toUpperCase()}:`,
        remote: m[3],
        status: (m[1] || '').trim(),
        provider: (m[4] || '').trim(),
        source: 'net use',
      });
      continue;
    }
    // net use wraps a long provider name onto the next line, indented
    // to its column. Fold that back into the mapping above it.
    const cont = /^\s{10,}(\S.*\S)\s*$/.exec(raw);
    if (cont && mappings.length && !cont[1].startsWith('\\\\')) {
      const last = mappings[mappings.length - 1];
      last.provider = `${last.provider} ${cont[1]}`.trim();
    }
  }
  return mappings;
}

/** Parse `reg query HKCU\Network /s`. This is where Windows keeps
 *  the remembered mappings, including disconnected ones that
 *  `net use` occasionally doesn't show. */
function parseNetworkRegistry(output) {
  const mappings = [];
  let current = null;
  for (const raw of String(output || '').split(/\r?\n/)) {
    const key = /^HKEY_CURRENT_USER\\Network\\([A-Za-z])\s*$/i.exec(raw.trim());
    if (key) {
      current = { letter: `${key[1].toUpperCase()}:`, remote: '', status: '', provider: '', source: 'registry' };
      mappings.push(current);
      continue;
    }
    if (!current) continue;
    const value = /^\s+(\S+)\s+REG_\w+\s+(.*\S)\s*$/.exec(raw);
    if (!value) continue;
    if (/^RemotePath$/i.test(value[1])) current.remote = value[2].trim();
    else if (/^ProviderName$/i.test(value[1])) current.provider = value[2].trim();
  }
  return mappings.filter((m) => m.remote);
}

/** One mapping per letter. `net use` knows the live status, so it
 *  wins; the registry only fills in letters net use didn't mention. */
function mergeMappings(...lists) {
  const byLetter = new Map();
  for (const list of lists) {
    for (const m of list || []) {
      if (!m || !m.letter || !m.remote) continue;
      if (!byLetter.has(m.letter)) byLetter.set(m.letter, m);
    }
  }
  return [...byLetter.values()];
}

/** Is this mapping the ghost of TGDrive's old network-mode mount?
 *
 *  The old share was exactly \\server\TGDrive — rclone's default
 *  server name with our --volname — so that path is ours outright.
 *  A TGDrive share under some other server name only counts when
 *  the provider says rclone/WinFsp made it. A NAS folder that
 *  happens to be called TGDrive, or any other network drive the
 *  user has, never matches and is never touched. */
function isTGDriveMapping(mapping) {
  if (!mapping || !mapping.remote) return false;
  const remote = String(mapping.remote).trim().replace(/[\\/]+$/, '');
  const m = /^\\\\([^\\]+)\\([^\\]+)(?:\\.*)?$/.exec(remote);
  if (!m) return false;
  const server = m[1].toLowerCase();
  const share = m[2].toLowerCase();
  if (share !== 'tgdrive') return false;
  if (server === 'server') return true;
  return /rclone|winfsp|fuse/i.test(String(mapping.provider || ''));
}

/** Letters Windows won't give us: real drives that exist on disk,
 *  plus every remaining network mapping — disconnected ones too,
 *  because Windows keeps their letters reserved. Call this after
 *  cleanup, so a removed ghost frees its letter again. */
function lettersInUse(existingLetters, mappings) {
  const letters = new Set();
  for (const l of existingLetters || []) {
    const m = /^([A-Za-z]):?$/.exec(String(l).trim());
    if (m) letters.add(`${m[1].toUpperCase()}:`);
  }
  for (const m of mappings || []) if (m && m.letter) letters.add(m.letter);
  return [...letters];
}

module.exports = { parseNetUse, parseNetworkRegistry, mergeMappings, isTGDriveMapping, lettersInUse };
