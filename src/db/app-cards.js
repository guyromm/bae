// APP CARDS (#37/10): what an app is, for the Home and Apps pages: name, texts, category, sites, logo, what it shares.
// An installed app's card is read from its own code. An app only offered by a peer has no code here yet, so its card is
// asked from that peer (p2p-node.js reqcard/sendcard) and kept in p2p_app_card.
import { checkoutScraper } from './scraper-git.js';
import { appSharing } from './app-developers.js';

export const MAX_ICON = 64 * 1024;          // characters of the data URL; the 43 logos on a dev host are at most 24 KB
export const MAX_ASK = 10;                  // cards per message
const TEXT = { name: 60, tagline: 200, description: 1500, category: 40 };
const ICON_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const DOMAIN_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

// DOMAINS (the maintainer 12-16: "a list of domains covered by each app sans the www. or api."): from the app's capture
// globs, reduced to the registrable domain (two labels, three under a second-level suffix such as co.il).
const SL2 = /^(co|org|net|ac|gov|muni|k12|com|edu)\.[a-z]{2}$/;
function domainsOf(manifest) {
  const doms = new Set();
  for (const h of (manifest?.match?.hosts || manifest?.collector?.matches || [])) {
    const host = String(h).replace(/^[^:]*:\/\//, '').replace(/\/.*$/, '').replace(/^\*\.?/, '').toLowerCase();
    const parts = host.split('.').filter(Boolean);
    if (parts.length < 2 || parts.some((x) => x.includes('*'))) continue;
    doms.add(parts.slice(-(parts.length >= 3 && SL2.test(parts.slice(-2).join('.')) ? 3 : 2)).join('.'));
  }
  return [...doms].sort();
}

// The card of an installed app version, computed once per (app, sha): reading 34 trees and logos took 4.2 s (12-16).
const cache = new Map();
export async function installedCard(db, slug, sha) {
  const none = { gallery: null, icon: null, domains: [], sharing: null };
  if (!sha) return none;
  const key = `${slug}@${sha}`;
  if (cache.has(key)) return cache.get(key);
  const co = await checkoutScraper(db, slug), g = co.manifest?.gallery, card = { ...none, domains: domainsOf(co.manifest) };
  try { const sh = appSharing(co); card.sharing = { usesP2p: sh.usesP2p, private: sh.private, shared: sh.tables.filter((x) => x.shared).map((x) => x.table) }; } catch {}
  if (g && typeof g === 'object') {
    card.gallery = { name: String(g.name || ''), tagline: String(g.tagline || ''), description: String(g.description || ''), category: String(g.category || '') };
    const f = g.icon ? co.files.get(String(g.icon)) : null;
    if (f && f.length && f.length < 256 * 1024) {
      let s = ''; for (let i = 0; i < f.length; i += 0x8000) s += String.fromCharCode.apply(null, f.subarray(i, i + 0x8000));
      const ext = String(g.icon).split('.').pop().toLowerCase();
      card.icon = `data:${ext === 'svg' ? 'image/svg+xml' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png'};base64,${btoa(s)}`;
    }
  }
  cache.set(key, card);
  return card;
}

// What we answer a peer that asks: our own cards for these apps (the caller has checked that we advertise them).
export async function exportCards(db, slugs) {
  const out = [];
  for (const slug of [...new Set(slugs)].filter((s) => SLUG_RE.test(s) && s !== 'engine').slice(0, MAX_ASK)) {
    const r = (await db.query(`SELECT id, name, description, installed_sha FROM scraper WHERE id = ?`, [slug])).rows?.[0];
    if (!r) continue;
    try {
      const c = await installedCard(db, slug, r.installed_sha);
      out.push(cleanCard({ slug, head: r.installed_sha, name: c.gallery?.name || r.name, tagline: c.gallery?.tagline || r.description, description: c.gallery?.description, category: c.gallery?.category, domains: c.domains, icon: c.icon }));
    } catch {}
  }
  return out.filter(Boolean);
}

// A card as it may be stored and shown: plain text of bounded length, real domain names, a small bitmap logo or none.
export function cleanCard(c) {
  if (!c || typeof c !== 'object' || typeof c.slug !== 'string' || !SLUG_RE.test(c.slug)) return null;
  const out = { slug: c.slug, head: typeof c.head === 'string' && /^[0-9a-f]{40,64}$/.test(c.head) ? c.head : null };
  // Control and direction-override characters could make a stranger's text read as something else.
  for (const [k, n] of Object.entries(TEXT)) out[k] = (typeof c[k] === 'string' ? c[k] : '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+/g, ' ').trim().slice(0, n);
  out.domains = (Array.isArray(c.domains) ? c.domains : []).slice(0, 100).filter((d) => typeof d === 'string' && d.length <= 100 && DOMAIN_RE.test(d));
  out.icon = typeof c.icon === 'string' && c.icon.length <= MAX_ICON && ICON_RE.test(c.icon) ? c.icon : null;
  return out;
}

// Which of a peer's offered apps still need a card: not installed here, and no card for that version. A stranger is not
// asked again for an app a trusted peer already described.
export async function missingCards(db, apps, trusted) {
  const have = new Set(((await db.query(`SELECT id FROM scraper`)).rows || []).map((r) => r.id));
  const cards = new Map(((await db.query(`SELECT slug, head, trusted FROM p2p_app_card`)).rows || []).map((r) => [r.slug, r]));
  return apps.filter((a) => {
    if (!SLUG_RE.test(a?.slug || '') || a.slug === 'engine' || have.has(a.slug)) return false;
    const c = cards.get(a.slug);
    return !c || (c.head !== a.head && (trusted || !c.trusted)) || (trusted && !c.trusted);
  }).map((a) => a.slug);
}

export async function storeCards(db, cards, { from = null, trusted = false } = {}) {
  let n = 0;
  for (const raw of (cards || []).slice(0, MAX_ASK)) {
    const c = cleanCard(raw); if (!c) continue;
    await db.query(`INSERT INTO p2p_app_card (slug, head, name, tagline, description, category, domains, icon, from_name, trusted, fetched_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT (slug) DO UPDATE SET head = excluded.head, name = excluded.name, tagline = excluded.tagline, description = excluded.description, category = excluded.category,
        domains = excluded.domains, icon = excluded.icon, from_name = excluded.from_name, trusted = excluded.trusted, fetched_at = excluded.fetched_at
      WHERE excluded.trusted >= p2p_app_card.trusted`,
    [c.slug, c.head, c.name, c.tagline, c.description, c.category, JSON.stringify(c.domains), c.icon, from ? String(from).slice(0, 128) : null, trusted ? 1 : 0]);
    n++;
  }
  return n;
}

// The stored cards of offered apps, in the gallery's shape.
export async function offeredCards(db) {
  const m = new Map();
  for (const r of (await db.query(`SELECT slug, name, tagline, description, category, domains, icon, from_name, trusted FROM p2p_app_card`)).rows || []) {
    let domains = []; try { domains = JSON.parse(r.domains || '[]'); } catch {}
    m.set(r.slug, { name: r.name || r.slug, description: r.tagline || '', gallery: { name: r.name || '', tagline: r.tagline || '', description: r.description || '', category: r.category || '' }, domains, icon: r.icon || null, cardFrom: r.from_name, cardTrusted: !!Number(r.trusted) });
  }
  return m;
}
