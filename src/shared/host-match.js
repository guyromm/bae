// Which app does a page's host belong to? Used by the service worker's dead-tab recovery.

// Length of the longest of `hosts` that is `h` or a parent domain of it; 0 = none.
export function hostMatchLength(hosts, h) {
  let best = 0;
  if (h) for (const x of hosts) if (x && (h === x || h.endsWith('.' + x)) && x.length > best) best = x.length;
  return best;
}

// The app whose hosts name `h` most exactly (the first one on a tie), or undefined.
export function mostSpecificApp(apps, h, hostsOf) {
  let best, len = 0;
  for (const a of apps) { const n = hostMatchLength(hostsOf(a), h); if (n > len) { best = a; len = n; } }
  return best;
}
