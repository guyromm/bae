// WHICH OF AN APP'S TABLES THE ENGINE SHARES OVER P2P: the one rule, used both where the engine decides what to seed
// (snapshot-transfer.js) and where the Apps and Home pages say what an app shares (app-developers.js appSharing), so
// the label cannot drift from what is done. A "private": true app shares none of its data; otherwise every snapshot
// table is shared with trusted peers unless its snapshotMap entry says "p2p": false. The app's code (its git
// repository) is always offered. This covers the engine's P2P only: an app's own code can still reach the network.
export function tableSharedOverP2p(manifestRaw, snapshotEntry) {
  return manifestRaw?.private !== true && snapshotEntry?.p2p !== false;
}
