// Is the tab recorded for a self-drive worker still that worker's tab?
// recordedBy: 'id' when the record is under the worker's full id (self:<slug>:<i>), 'wi' when only under the bare index,
// which apps share. A bare index proves nothing about the app, so that tab must be on the worker URL's own host. A full id
// does: the tab may be on any host the app declares. A bank's exit moves the worker tab from its app host to its public
// site; with the exact-host rule the launcher took the slot for empty and opened a second worker beside it, and both
// submitted the login (#1158/2, 12-22). appPatterns null = the app's manifest is not loaded yet: the full id decides alone.
export function isWorkersOwnTab({ tabUrl, workerUrl, recordedBy, appPatterns }) {
  let host = '', own = '';
  try { host = new URL(tabUrl).hostname; own = new URL(workerUrl).hostname; } catch { return false; }
  if (!host) return false;
  if (host === own) return true;
  if (recordedBy !== 'id') return false;
  if (!appPatterns) return true;
  return appPatterns.some((p) => {
    const m = /^[^:]+:\/\/([^/]+)/.exec(String(p));
    if (!m || m[1] === '*') return false;
    return m[1].startsWith('*.') ? (host === m[1].slice(2) || host.endsWith(m[1].slice(1))) : host === m[1];
  });
}
