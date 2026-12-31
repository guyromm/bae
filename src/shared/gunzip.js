// A gzip file (not a Content-Encoding, which the browser undoes itself) as text. `raw` is a binary string, as atob gives it.
export const isGzip = (raw) => raw.charCodeAt(0) === 0x1f && raw.charCodeAt(1) === 0x8b;

// Stops at `max` bytes: a small file can unpack to gigabytes.
export async function gunzipText(raw, max) {
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0)), dec = new TextDecoder();
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  let out = '', n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out + dec.decode();
    n += value.length;
    if (n > max) { await reader.cancel(); throw new Error(`more than ${max} bytes unpacked`); }
    out += dec.decode(value, { stream: true });
  }
}
