// PRIVATE CAPTURE SCOPE (manifest match.only + match.headers: false).
//
// Capture is host-wide by default: every JSON/HTML response from an app's hosts lands in r, with its request and
// response headers. That is right for public sites and wrong for an app that reads the user's own accounts (a bank,
// a card issuer): the login response, the profile and the session cookies would sit in r and in every r backup.
//
// An app can narrow that in its manifest:
//   "match": { "hosts": [...], "only": ["<url regex>", ...], "headers": false }
// - only: a request on the app's hosts is captured only when its URL matches one of these regexes. Everything else
//   on those hosts (documents included) is never stored.
// - headers: false: req_h and resp_h are not stored for the app's rows (cookies, auth tokens).
//
// SHARED BY BOTH CAPTURE BACKENDS so Chrome and Firefox apply the same rule. Fail closed: an `only` list whose
// regexes do not compile captures nothing for that app.

/** Compile [{hostPattern, only, noHeaders}] capture configs into matchers. Only apps that narrow capture are kept. */
export function compileCaptureScopes(cfgs) {
  const out = [];
  for (const c of (cfgs || [])) {
    if (!c?.hostPattern) continue;
    const hasOnly = Array.isArray(c.only) && c.only.length > 0;
    if (!hasOnly && !c.noHeaders) continue;
    let re;
    try { re = new RegExp(c.hostPattern); } catch { continue; }
    let only = null;
    if (hasOnly) {
      try { only = c.only.map((s) => new RegExp(String(s))); } catch { only = []; }   // bad regex: capture nothing
    }
    out.push({ re, only, noHeaders: !!c.noHeaders });
  }
  return out;
}

/**
 * How capture treats this URL under the narrowing apps: { skip, noHeaders }.
 * skip when ANY app whose hosts match declares `only` and the URL matches none of it (privacy wins over a broader
 * app on the same host); noHeaders when any matching app declares headers: false.
 */
export function captureScopeFor(scopes, url) {
  const u = String(url || '');
  let skip = false, noHeaders = false;
  for (const s of scopes) {
    if (!s.re.test(u)) continue;
    if (s.only && !s.only.some((r) => r.test(u))) skip = true;
    if (s.noHeaders) noHeaders = true;
  }
  return { skip, noHeaders };
}

// THE RAW TABLE A CAPTURE GOES TO (#1158/1). A "private": true app's captures are written to its own <prefix>r, which
// only it and the apps the user approved can read (src/db/app-guard.js), never to the shared r (read by every app,
// backed up to r-backup files). Everything else goes to r. Returns a quoted, validated table name.
export function rawTableFor(cfgs, app) {
  const c = app ? (cfgs || []).find((x) => x.slug === app) : null;
  const t = c?.privateRaw;
  if (t && /^[A-Za-z0-9_]+$/.test(t)) return `"${t}"`;
  return 'r';
}
