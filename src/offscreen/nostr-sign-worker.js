// Signs the P2P connection messages (Nostr events) away from the offscreen page's own thread. See nostr-sign.js.
import { schnorr } from '@noble/secp256k1';
self.onmessage = async ({ data: { n, id, key } }) => {
  try { self.postMessage({ n, sig: await schnorr.signAsync(id, key) }); } catch (e) { self.postMessage({ n, error: String(e?.message || e) }); }
};
