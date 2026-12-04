# room/sync — Room P2P sync, identity, blobs (lane L2)

TypeScript package consumed by `room/web` (L1). Implements CONTRACT §2 (host-enforced
agent rules) and §4 (transport, identity, TURN, sync, presence, mesh call).

```ts
import { createRoom, joinRoom, loadOrCreateAgentIdentity, createMesh } from '@hermes-room/sync'

const room = await createRoom()                 // host; room.link(location.origin) -> https://…/r#<secret>
const room = await joinRoom(location.href, {    // guest (or the host again after a reload)
  turnUrl: 'https://turn.example',              // room/turn-worker; optional
})
const doc = room.getDoc()                       // one LoroDoc for the session; call doc.commit() after edits
room.onStatus(s => …)                           // {isHost, readOnly, hostPresent, peers, synced, …}
room.setPresence({ cursor, selection, viewport, status, headsDown })
room.onPresence(list => …)
const ref = await room.putBlob(bytes, 'image/png')   // {sha256, size, mime}
const bytes = await room.getBlob(ref)

const agent = room.agent(await loadOrCreateAgentIdentity(store, room.identity, 'hermes'))
await agent.commit(d => d.getMap('cards').set(id, ghostCard))  // -> {ok:true} | {ok:false, reason}
```

`RoomSession` implements `RoomTransport` (`src/transport.ts`): `getDoc()`, `onPresence(cb)`,
`setPresence(p)`, `putBlob(bytes, mime)`, `getBlob(ref)`, `isHost`, `readOnly`, `onStatus(cb)`.
`room/web/src/model/transport.ts` did not exist on `room/contract`, so the interface lives here;
an L1 copy must stay structurally identical.

## What it does

| Piece | Where | Notes |
|---|---|---|
| Invite secret, `roomId`, Trystero password | `src/invite.ts` | HKDF-SHA256, details + test vector in `room/CONTRACT-QUESTIONS-L2.md` |
| Ed25519 identities | `src/identity.ts` | WebCrypto, non-extractable private key in IndexedDB, `peerId = b64u(pub)[:16]` |
| Agent sub-identity | `src/identity.ts` | `{agentPub, ownerPub, sig}`; `signAgentCert` also certifies keys made by a headless Hermes |
| Host rules for agent updates | `src/rules.ts` | fork + diff; pure, unit-tested |
| Doc sync, host authority, read-only, presence | `src/session.ts` | |
| Blobs | `src/blobs.ts` | sha256 hex, 64 KiB chunks, 25 MiB cap, resumable, verified |
| Transport | `src/net.ts` | Trystero 0.27 Nostr strategy, `appId="hermes-room"`; in-memory hub for tests |
| TURN client | `src/turn.ts` | `GET <turnUrl>/turn?room=`; failures fall back to direct-only |
| Mesh call (`own` shell) | `src/media.ts` | ≤ 5 participants, else `{ok:false, reason:"over-capacity"}` → LiveKit |

## Wire protocol (Trystero actions)

| action | payload | who |
|---|---|---|
| `hello` | `{v:0, tid, pub, host, agents: AgentCert[], sig}`; sig over `hermes-room/hello/v0\n<roomId>\n<tid>\n<0/1>\n<agentPubs,>` | everyone, per connection |
| `doc` | Loro bytes + metadata `{k:"u"\|"snap", pub, sig}`; sig over `hermes-room/doc/v0\n<roomId>\n<k>\n` ‖ bytes | humans (`u`), host (`snap`, to each new peer) |
| `sync` | `{vv: b64u(VersionVector), reply}` → missing updates as `doc`/`u` | on connect + every 10 s guest→host |
| `agentup` | request: Loro bytes + `{cert, sig}` (sig by agent key over `hermes-room/agent-update/v0\n<roomId>\n` ‖ bytes) → `{ok, reason?}` | agent → host only |
| `presence` | CONTRACT §4 Presence | everyone |
| `blobq` / `blobc` | request `{sha}` → `{has}` / `{sha, i}` → 64 KiB chunk | blob fetch |

Peers import `u` from any human key, `snap` only from the pinned host, and never import
agent-signed bytes: those reach everyone only after the host accepts and re-signs them.

## Using it from Vite (L1)

`loro-crdt` ships wasm. Either add `vite-plugin-wasm` + `vite-plugin-top-level-await`, or alias
`loro-crdt` → `loro-crdt/base64` (what the e2e bundle does with esbuild; costs ~33% wasm size).
Edits must be committed (`doc.commit()`) to be broadcast. While `readOnly` the doc is detached
and edits throw — gate the UI on `onStatus`.

## Tests

```
npm ci
npx playwright install chromium     # once
npm test            # Vitest: invite/HKDF, identities, rules, blobs, TURN client, sessions over an in-memory net
npm run typecheck
npm run test:e2e    # Playwright: 3 headless Chromium contexts, real WebRTC, local Nostr relay (test/support/nostr-relay.mjs)
```

The e2e web server (`test/e2e/serve.mjs`) starts the local relay on :7447, the page on :4317 and,
if `turnserver` (coturn) is installed, a loopback TURN server on :3479 for the relay-only test
(otherwise that test is skipped). Nothing in the tests talks to a public relay, STUN or TURN server.

Limits and caveats: [NOTES.md](NOTES.md).
