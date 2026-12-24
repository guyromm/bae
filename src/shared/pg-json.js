// JSON for a Postgres receiver. Postgres text cannot hold U+0000 ("\u0000 cannot be converted to text", 22P05), and one such
// character in one row makes PostgREST refuse the whole batch, so the export stops there (2026-12-24: an Instagram name that
// began with one). It is left out of what is SENT; the stored row keeps the text exactly as captured.
const NUL = /\u0000/g;
export const pgJson = (value) => JSON.stringify(value, (_k, v) => (typeof v === 'string' && v.includes('\u0000') ? v.replace(NUL, '') : v));
