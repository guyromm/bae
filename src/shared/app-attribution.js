// Which app does a captured request belong to?
//
// SHARED BY BOTH CAPTURE BACKENDS (Chrome's CDP path and Firefox's webRequest path) on purpose. If
// the two engines attributed rows differently, `r.app` would mean different things depending on the
// browser — and every per-app view, the volume histogram and the backup/retire selection all key on
// it. One definition, one behaviour.
//
// Matched against the SAME host patterns capture used to accept the request. Returns 'unknown'
// (never null) when nothing matches, so "not yet backfilled" (NULL) stays distinguishable from
// "genuinely unattributable" — the backfill job needs that difference to know when it is done.
export function appForUrlWith(byApp, url, pageUrl) {
  // MOST SPECIFIC APP WINS (#355/7, 12-15): when several apps' host patterns match, the one with the fewest alternatives
  // (a site-specific app over a multi-site one) takes the row, not whichever came first in runtime order.
  const pick = (hay) => {
    let best = null, bestN = Infinity;
    for (const a of byApp) {
      try {
        if (!a.re.test(hay)) continue;
        const n = (a.re.source.match(/\|/g) || []).length;
        if (n < bestN) { best = a.slug; bestN = n; }
      } catch {}
    }
    return best;
  };
  return pick(String(pageUrl || url || '')) || pick(String(url || '')) || 'unknown';
}

/** Compile [{slug, hostPattern}] capture configs into [{slug, re}] matchers, skipping bad patterns. */
export function compileAppMatchers(cfgs) {
  const out = [];
  for (const c of (cfgs || [])) {
    if (!c?.slug || !c?.hostPattern) continue;
    try { out.push({ slug: c.slug, re: new RegExp(c.hostPattern) }); } catch {}
  }
  return out;
}
