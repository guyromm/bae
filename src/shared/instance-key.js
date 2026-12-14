// INSTANCE IDENTITY KEY (#884/2, forum stage 0, 2026-12-14; design: board doc p2p-forum-design section 1).
// A peer id is a session address (Trystero selfId, new on every restart) and a display name is self-declared, so
// nothing on the P2P network could prove which instance wrote something. Each install now has ONE long-lived Ed25519
// key: generated at first boot by the worker, stored in _meta.instance_key (declared secret; kept by the config export
// and backup so a restore keeps the identity). The private key never leaves the worker: everyone else asks it to sign.
// The key's FINGERPRINT is the instance's stable id. What gets signed is a canonical JSON (keys sorted at every depth,
// no whitespace), so any peer re-derives the exact signed bytes from the object.
// WebCrypto Ed25519 only (the same API src/shared/sshsig.js already uses): no new dependency.

const enc = new TextEncoder();
const ED = { name: 'Ed25519' };

export function b64u(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromB64u(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Canonical JSON: object keys sorted at every depth, arrays in order, no whitespace; undefined members dropped. */
export function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map((x) => canonical(x === undefined ? null : x)).join(',') + ']';
  return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}

/** Fingerprint of a raw Ed25519 public key (b64url): 'ik1:' + b64url(first 16 bytes of SHA-256). */
export async function fingerprint(pubB64u) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', fromB64u(pubB64u)));
  return 'ik1:' + b64u(d.subarray(0, 16));
}

/** A new key: { v, pub (raw, b64url), priv (pkcs8, b64url), fp, created }. */
export async function generateInstanceKey() {
  const kp = await crypto.subtle.generateKey(ED, true, ['sign', 'verify']);
  const pub = b64u(await crypto.subtle.exportKey('raw', kp.publicKey));
  const priv = b64u(await crypto.subtle.exportKey('pkcs8', kp.privateKey));
  return { v: 1, pub, priv, fp: await fingerprint(pub), created: new Date().toISOString() };
}

/** True when a stored key object is complete and its fingerprint matches its public key. */
export async function validInstanceKey(k) {
  if (!k || k.v !== 1 || !k.pub || !k.priv || !k.fp) return false;
  try { return (await fingerprint(k.pub)) === k.fp; } catch { return false; }
}

/** Sign an object's canonical form with a stored key. Returns the signature (b64url). */
export async function signObject(key, obj) {
  const pk = await crypto.subtle.importKey('pkcs8', fromB64u(key.priv), ED, false, ['sign']);
  return b64u(await crypto.subtle.sign(ED, pk, enc.encode(canonical(obj))));
}

/** Verify sig (b64url) over obj's canonical form with a raw public key (b64url). Never throws: false on any error. */
export async function verifyObject(pubB64u, obj, sig) {
  try {
    const k = await crypto.subtle.importKey('raw', fromB64u(pubB64u), ED, false, ['verify']);
    return await crypto.subtle.verify(ED, k, fromB64u(sig), enc.encode(canonical(obj)));
  } catch { return false; }
}

// ---- PRIVATE MESSAGES (#884/3/1, doc:p2p-forum-design section 3a) ----
// A second per-instance key, X25519 (WebCrypto ECDH), kept inside the instance key object as `enc` {pub, priv} (raw /
// pkcs8, b64url), so the same age-encrypted backup carries it. Its public half is published in the author's signed
// profile (facts.enc_pub). A sealed message: AES-256-GCM over the plaintext under a random content key; that key is
// wrapped once per reader with AES-256-GCM under HKDF-SHA256(ECDH(one-time key, reader's enc pub)), salt = the one-time
// public key, info = 'forum-pm-v1|' + reader fingerprint. Only a reader's private enc key can unwrap its slot.
const X = { name: 'X25519' };
const te = new TextEncoder(), td = new TextDecoder();

export async function generateEncKey() {
  const kp = await crypto.subtle.generateKey(X, true, ['deriveBits']);
  return { pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)), priv: b64u(await crypto.subtle.exportKey('pkcs8', kp.privateKey)) };
}
async function slotKey(myPriv, theirPubB64u, saltB64u, readerFp, usage) {
  const bits = await crypto.subtle.deriveBits({ name: 'X25519', public: await crypto.subtle.importKey('raw', fromB64u(theirPubB64u), X, false, []) }, myPriv, 256);
  const hk = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: fromB64u(saltB64u), info: te.encode('forum-pm-v1|' + readerFp) },
    hk, { name: 'AES-GCM', length: 256 }, false, [usage]);
}
/** Seal plaintext (string) to readers [{fp, encPub}]. Returns { eph_pub, iv, ciphertext, wrapped: [{fp, iv, key}] } (b64url). */
export async function sealFor(readers, plaintext) {
  const eph = await crypto.subtle.generateKey(X, true, ['deriveBits']);
  const ephPub = b64u(await crypto.subtle.exportKey('raw', eph.publicKey));
  const cek = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ck = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, ck, te.encode(plaintext));
  const wrapped = [];
  for (const r of readers) {
    const k = await slotKey(eph.privateKey, r.encPub, ephPub, r.fp, 'encrypt');
    const wiv = crypto.getRandomValues(new Uint8Array(12));
    wrapped.push({ fp: r.fp, iv: b64u(wiv), key: b64u(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: wiv }, k, cek)) });
  }
  return { eph_pub: ephPub, iv: b64u(iv), ciphertext: b64u(ct), wrapped };
}
/** Open a sealed message with this instance's key (needs key.enc). Returns the plaintext string, or null if no slot is ours / it fails. */
export async function openSealed(key, sealed) {
  try {
    const slot = (sealed.wrapped || []).find((w) => w.fp === key.fp);
    if (!slot || !key.enc) return null;
    const priv = await crypto.subtle.importKey('pkcs8', fromB64u(key.enc.priv), X, false, ['deriveBits']);
    const k = await slotKey(priv, sealed.eph_pub, sealed.eph_pub, key.fp, 'decrypt');
    const cek = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64u(slot.iv) }, k, fromB64u(slot.key));
    const ck = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
    return td.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64u(sealed.iv) }, ck, fromB64u(sealed.ciphertext)));
  } catch { return null; }
}
