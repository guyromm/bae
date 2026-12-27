// The type of a downloaded picture. Some sites send pictures without a type or as "application/octet-stream" (a venue's
// .jfif files, 12-27); browsers show them anyway. Only then the file's first bytes decide; any other label stays as sent, so an
// HTML error page is still refused.
export function pictureType(mime, b64) {
  if (mime && !/^(application|binary)\/octet-stream$/i.test(mime)) return mime;
  let h; try { h = atob(String(b64 || '').slice(0, 24)); } catch { return mime; }
  if (h.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (h.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (/^GIF8[79]a/.test(h)) return 'image/gif';
  if (h.startsWith('RIFF') && h.slice(8, 12) === 'WEBP') return 'image/webp';
  if (h.slice(4, 12) === 'ftypavif') return 'image/avif';
  return mime;
}
