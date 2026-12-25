// TRYSTERO ROOM LIMIT (2026-12-25, #393/10). One connection per peer carries every room, and each side announces its rooms on
// it. Trystero drops the whole connection when the other side announces more than 64 ("too many advertised rooms"): an
// install whose 65th room came with one more app lost ALL its peers within a second, and every reconnect ended the same way.
// Now up to 1024 rooms are accepted. A peer on an older build still drops us at 65, so ours are announced in two steps:
//   - first a marker ('bae:many-rooms', to an older build just one more unknown room) and 40 rooms;
//   - a peer that sends the marker gets all the rest; from an older one only the rooms it announced itself are answered,
//     never more than 63 beside the marker.
// The reason a connection is dropped goes to globalThis.__p2pPeerDropped (p2p-node.js writes it to the log).
const EDITS = [
    ['if (shared.isClosing || isPeerUnderlyingStale(shared.peer)) return;\n\t\tshared.peer.sendData(wrapRoomPresenceFrame(roomToken, isPresent));',
     `if (shared.isClosing || isPeerUnderlyingStale(shared.peer)) return;
\t\tconst sent = shared.sentRooms ??= new Set();
\t\tif (!shared.saidMany) { shared.saidMany = true; shared.peer.sendData(wrapRoomPresenceFrame('bae:many-rooms', true)); }
\t\tif (isPresent) {
\t\t\tif (!shared.manyRooms && !sent.has(roomToken) && sent.size >= (shared.remoteRoomTokens.has(roomToken) ? 63 : 40)) return;
\t\t\tsent.add(roomToken);
\t\t} else if (!sent.delete(roomToken)) return;
\t\tshared.peer.sendData(wrapRoomPresenceFrame(roomToken, isPresent));`],
    ['if (decoded.isPresent) {\n',
     `if (decoded.roomToken === 'bae:many-rooms') {
\t\t\t\tshared.manyRooms = true;
\t\t\t\tfor (const room of this.rooms.get(shared.appId)?.values() ?? []) if (room.active && room.token && !shared.sentRooms?.has(room.token)) this.sendRoomPresence(shared, room.token, true);
\t\t\t\treturn;
\t\t\t}
\t\t\tif (decoded.isPresent) {\n`],
    ['shared.remoteRoomTokens.size >= 64)', 'shared.remoteRoomTokens.size >= 1024)'],
    ['if (registration.token === decoded.roomToken) this.attachRoom(shared.appId, roomId, registration, shared);',
     `if (registration.token === decoded.roomToken) {
\t\t\t\t\tif (registration.active && !shared.sentRooms?.has(decoded.roomToken)) this.sendRoomPresence(shared, decoded.roomToken, true);
\t\t\t\t\tthis.attachRoom(shared.appId, roomId, registration, shared);
\t\t\t\t}`],
    ['console.warn(`${libName}: ${reason}; disconnecting peer ${shared.peerId}`);',
     'console.warn(`${libName}: ${reason}; disconnecting peer ${shared.peerId}`);\n\t\ttry { globalThis.__p2pPeerDropped?.(reason, shared.peerId); } catch {}'],
];
export function applyManyRooms(code) {
  for (const [a, b] of EDITS) {
    if (code.split(a).length !== 2) throw new Error('trystero-many-rooms: shared-peer.mjs changed — re-verify the room limit patch');
    code = code.replace(a, () => b);
  }
  return code;
}
export const trysteroManyRoomsPlugin = () => ({
  name: 'trystero-many-rooms',
  transform: (code, id) => (/@trystero-p2p[\\/]core[\\/]dist[\\/]shared-peer\.mjs$/.test(id) ? applyManyRooms(code) : null),
});
