// PRIVATE TOKENS IN STORED PAGES (#355/15/38, 01-01). Pages are stored whole and shared with peers, and a site may leave somebody's secret in a page's
// data (an organiser's Meta access token, seen on a ticket site). Before a page is stored verbatim the secret's value is replaced; everything
// around it stays, so parsers keep working. Keys made for browsers (map keys, widget keys) are left alone.
const GONE = 'REMOVED';
// A quoted field, also when the JSON sits in an attribute or in a string: "x":"…", \"x\":\"…\", &quot;x&quot;:&quot;…&quot;, &q;x&q;:&q;…&q;
const Q = String.raw`(\\*["']|&quot;|&q;|&#34;)`;
const FIELD = new RegExp(String.raw`${Q}([\w-]*(?:access_?token|secret|private_?key|passw(?:or)?d)[\w-]*)\1(\s*:\s*)\1(?!https?:|\/\/)([^\s"'&\\<>]{16,})(?=\1)`, 'gi');
// A Meta access token as a whole quoted value: the same letters also turn up inside base64 pictures.
const META = new RegExp(String.raw`${Q}EAA[A-Za-z0-9]{60,}(?=\1)`, 'g');
// A signed login token whose content names an email address.
const JWT = /eyJ[\w-]{10,}\.(eyJ[\w-]{10,})\.[\w-]{10,}/g;
const namesMail = (part) => { try { return /[\w.+-]+@[\w-]+\.\w|"e-?mail"/i.test(atob(part.replace(/-/g, '+').replace(/_/g, '/'))); } catch { return false; } };

// `removed(name, count)` is told once per kind: the field's name, 'meta-token' or 'login-token'; never a value.
export function stripPrivateTokens(text, removed) {
  if (typeof text !== 'string') return text;
  const n = {}, gone = (k) => { n[k] = (n[k] || 0) + 1; return GONE; };
  const out = text
    .replace(FIELD, (m, q, name, colon) => `${q}${name}${q}${colon}${q}${gone(name.slice(0, 60))}`)
    .replace(META, (m, q) => `${q}${gone('meta-token')}`)
    .replace(JWT, (m, body) => (namesMail(body) ? gone('login-token') : m));
  if (removed) for (const [k, c] of Object.entries(n)) removed(k, c);
  return out;
}

// The log of it: one line per page and field, with the site, the field's name and how many; never a value.
export const removedLogger = (exec) => (url) => (field, n) => {
  let site = ''; try { site = new URL(url).host; } catch {}
  Promise.resolve().then(() => exec(`INSERT INTO app_log (scope, source, level, event, msg, fields) VALUES ('engine', 'capture', 'info', 'capture.private_token_removed', ?, ?)`,
    [`${site}: ${n} x ${field} removed before storing`, JSON.stringify({ site, field, n })])).catch(() => {});
};
