# room/sync — notes, limits, things we hit

## Trystero
- Pinned to **trystero 0.27.0** (MIT). 0.27 is a large rewrite vs. the 0.2x API most examples
  show: `makeAction(ns)` returns `{send, onMessage}` objects, request/response actions, its own
  ECDSA P-256 user identities, roles, plugins. We set `identity: "none"` and run our own Ed25519
  layer on top (the contract requires Ed25519). Expect API churn on upgrades; `src/net.ts` is the
  only file that touches Trystero.
- Trystero's own per-message cap defaults to 256 MiB; we lower it to 64 MiB (`maxReceiveBytes`).
  Snapshots and blob chunks are far below that.
- Peer-leave detection: a reload/navigation is noticed in well under a second, but an abrupt
  tab kill (Playwright `page.close()`) takes **~10 s** before `onPeerLeave` fires (connection
  timeout). Until then guests still think the host is present; agent requests fail with
  "host unreachable" in that window. The e2e read-only test waits for this.

## Nostr signalling
- Trystero's default relay list is 30 public relays (redundancy 5). Public relays rate-limit,
  drop ephemeral kinds or go away; Trystero backs off and retires failing relays. For the Room we
  should run or pick 2–3 known relays and pass `relayUrls`. Not tested against public relays
  (tests are local-only by design).
- Signalling content is encrypted by Trystero with the room password, so relays see only the
  hashed topic and opaque blobs; the secret never leaves the fragment.
- The test relay (`test/support/nostr-relay.mjs`) implements only NIP-01 REQ/EVENT/CLOSE with
  `kinds`/`since`/`#x` filters and stores nothing (Trystero uses ephemeral kinds 20000–29999).
  It does not verify event signatures.

## WebRTC / TURN
- Tests pass `iceServers: []` so nothing contacts Google/Cloudflare STUN; same-machine Chromium
  contexts connect over host candidates (asserted: selected pairs are never `relay`).
- TURN fallback is proven with a loopback coturn and `iceTransportPolicy: "relay"` (selected
  pairs are `relay`, edits still sync). The real Cloudflare TURN API is only exercised through the
  worker's mocked tests; no account was used.
- Credentials are fetched once at join. A call longer than the TTL (default 4 h) will lose relayed
  connections when TURN allocations refresh; re-fetch + `setConfiguration` + ICE restart is not
  implemented.

## Sync / host authority
- Agent updates are checked by diffing `doc.toJSON()` before/after on a fork: O(doc size) per
  agent update. Fine for v0 boards (thousands of cards); revisit if agents stream many updates.
- An agent update whose Loro deps the host lacks is rejected ("depends on history"), not queued.
  The owner tab now waits for its own outgoing human updates before sending an agent update, which
  avoids the obvious race; the in-memory test could not reproduce the race without the fix either,
  so that guard is not proven by a failing-then-passing test.
- Host persistence is a full snapshot to IndexedDB, debounced 150 ms after each change, plus a
  best-effort write on `pagehide`. A crash within the debounce window loses those edits on the
  host, but guests still hold them and resend via version-vector sync when the host returns
  (covered by the reload tests).
- No host hand-off; if the host never returns the room stays read-only. Guests do not persist the
  doc (only the pinned host peerId).
- Host identity is trust-on-first-use (see CONTRACT-QUESTIONS-L2.md #7).

## Blobs
- Integrity is checked once over the whole blob (no per-chunk manifest in the contract). A bad
  chunk makes the whole blob fail verification; it is dropped and refetched, but the sending peer
  is not identified.
- Holders must have the complete blob; partial holders do not serve.
- 10 MiB over loopback WebRTC: 0.23–1.2 s across the e2e runs on this box.

## Mesh
- Mesh tested with Chromium fake devices (3 peers, each receives 2 remote streams with audio +
  video). Bandwidth/CPU at 5 real video tiles not measured.
