// The extension's own folder on disk, as the user picked it (#37/18). The handle is kept in IndexedDB; Chrome keeps the
// permission across restarts once the user answered "Allow on every visit".
const idb = (mode, f) => new Promise((ok, no) => {
  const r = indexedDB.open('own-folder', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('h');
  r.onerror = () => no(r.error);
  r.onsuccess = () => { const q = f(r.result.transaction('h', mode).objectStore('h')); q.onsuccess = () => { r.result.close(); ok(q.result); }; q.onerror = () => { r.result.close(); no(q.error); }; };
});
export const getDir = async () => { try { return (await idb('readonly', (s) => s.get('dir'))) || null; } catch { return null; } };
const putDir = (h) => idb('readwrite', (s) => s.put(h, 'dir'));

export async function writeFile(dir, path, data) {
  const parts = path.split('/'), name = parts.pop(); let d = dir;
  for (const p of parts) d = await d.getDirectoryHandle(p, { create: true });
  const w = await (await d.getFileHandle(name, { create: true })).createWritable();
  try { await w.write(data); await w.close(); } catch (e) { try { await w.abort(); } catch {} throw e; }
}
export async function readText(dir, path) { try { return await (await (await dir.getFileHandle(path)).getFile()).text(); } catch { return ''; } }

// Is this the folder this extension runs from? Its manifest must be ours, and a file written there must be readable as one of
// our own files. Nothing is written before the manifest matches.
export async function isOwnFolder(dir) {
  let m = null; try { m = JSON.parse(await readText(dir, 'manifest.json')); } catch {}
  const me = chrome.runtime.getManifest();
  if (!m || m.name !== me.name || m.manifest_version !== me.manifest_version) return false;
  const name = 'folder-check.txt', want = crypto.randomUUID();
  try {
    await writeFile(dir, name, want);
    const r = await fetch(chrome.runtime.getURL(name), { cache: 'no-store' });
    return r.ok && (await r.text()) === want;
  } catch (e) { if (e?.name === 'NotAllowedError') throw e; return false; } finally { try { await dir.removeEntry(name); } catch {} }
}
// Both need a click. pick -> 'granted' | 'wrong-folder' | 'cancelled'; allow -> the permission Chrome gave
export async function pickFolder() {
  let dir; try { dir = await showDirectoryPicker({ id: 'bae-folder', mode: 'readwrite' }); } catch (e) { if (e?.name === 'AbortError') return 'cancelled'; throw e; }
  if (!(await isOwnFolder(dir))) return 'wrong-folder';
  await putDir(dir); return 'granted';
}
export async function allowFolder() { const d = await getDir(); return d ? d.requestPermission({ mode: 'readwrite' }) : 'none'; }
