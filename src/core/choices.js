'use strict';
/** Small shared choices: drive letters and size slider stops.
 *  The main process requires this file; the renderer loads it with a
 *  plain script tag, so both sides always agree on the stops. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TGChoices = api;
})(typeof self !== 'undefined' ? self : this, function () {
  // Tried from the end of the alphabet down, because the letters
  // Windows and other apps reach for first live at the start.
  const LETTER_ORDER = 'ZYXWVUTSRQPONMLKJIHGFED'.split('').map((l) => `${l}:`);

  function normalizeLetter(letter) {
    const l = String(letter || '').trim().toUpperCase().replace(/:.*$/, '');
    return /^[A-Z]$/.test(l) ? `${l}:` : null;
  }

  /** The chosen letter if it's free, otherwise the first free one
   *  from Z: down. Returns { letter, requested, fallback }, or a
   *  null letter when Windows has genuinely run out. */
  function pickDriveLetter(preferred, taken) {
    const requested = normalizeLetter(preferred) || 'Z:';
    const busy = new Set([...(taken || [])].map(normalizeLetter).filter(Boolean));
    if (!busy.has(requested)) return { letter: requested, requested, fallback: false };
    const letter = LETTER_ORDER.find((l) => !busy.has(l)) || null;
    return { letter, requested, fallback: !!letter };
  }

  // Slider stops in GB. Even spacing on the bar, useful sizes in life.
  // 5 GB is the cache ceiling: more than that mostly buys a full
  // Windows drive, because the default cache lives in AppData on C:.
  const CACHE_STOPS_GB = [0.25, 0.5, 1, 2, 5];
  const MAX_CACHE_GB = 5;
  const DEFAULT_CACHE_GB = 1;

  function clampCacheGB(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return DEFAULT_CACHE_GB;
    return Math.min(MAX_CACHE_GB, Math.max(CACHE_STOPS_GB[0], v));
  }

  /** Where a Windows cache path lives, so Settings can warn about C:
   *  loudly and leave a cache on another drive alone. UNC and
   *  non-Windows paths are simply "unknown" — no letter to judge. */
  function cacheLocation(cachePath) {
    const m = /^([A-Za-z]):[\\/]/.exec(String(cachePath || '').trim());
    if (!m) return { letter: null, onSystemDrive: false, known: false };
    const letter = `${m[1].toUpperCase()}:`;
    return { letter, onSystemDrive: letter === 'C:', known: true };
  }
  const CHUNK_STOPS_MB = [512, 1024, 1536, 1900]; // 1.9 GB is the ceiling, full stop

  /** Index of the stop closest to a saved value, so an old setting
   *  that isn't a stop anymore lands somewhere sensible. */
  function stopIndex(stops, value) {
    let best = 0;
    stops.forEach((s, i) => { if (Math.abs(s - value) < Math.abs(stops[best] - value)) best = i; });
    return best;
  }

  function cacheLabel(gb) {
    return gb < 1 ? `${Math.round(gb * 1024)} MB` : `${gb} GB`;
  }
  function chunkLabel(mb) {
    return mb < 1024 ? `${mb} MB` : `${(mb / 1024).toFixed(mb % 1024 ? 1 : 0)} GB`;
  }

  return { LETTER_ORDER, normalizeLetter, pickDriveLetter, CACHE_STOPS_GB, MAX_CACHE_GB, DEFAULT_CACHE_GB, clampCacheGB, cacheLocation, CHUNK_STOPS_MB, stopIndex, cacheLabel, chunkLabel };
});
