# Hermes Room: shared contract (v0)

The Room is a multiplayer canvas where 2-6 people each bring their own Hermes
agent. Agents run code on their owner's machine and surface only artifacts.
Every lane (canvas, sync, bridge plugin, Meet shell) builds against this file.
Change it only in its own PR, and bump `CONTRACT_VERSION`.

`CONTRACT_VERSION = 1`

v1 (from L4 findings): one agent session per owner per room across several page connections (`hello.role`); invite secret may pass through a host shell's own activity state (Meet), disclosed in the UI.

## 1. Layout in this repo

```
room/
  CONTRACT.md          this file
  web/                 the Room page (Vite + React + @xyflow/react 13), lane L1
  web/src/model/       TypeScript types generated from §2 (shared by L1, L2)
  sync/                Loro doc + P2P transport + blobs + host authority, lane L2
  turn-worker/         Cloudflare Worker minting TURN credentials, lane L2
  bridge/              hermes-room plugin: localhost bridge to the owner's Hermes, lane L3
  shells/meet/         Google Meet add-on shell, lane L4
```

Stack (decided): React Flow 13 (MIT) as the canvas; MIT tldraw primitives only
(`perfect-freehand` strokes; signals optional); tldraw itself is an optional
adapter, never a default dependency. Loro CRDT. P2P WebRTC via Trystero (Nostr
strategy) with Cloudflare Realtime TURN fallback. No Tailscale anywhere.

## 2. The room document (Loro)

One `LoroDoc` per room. Top-level containers:

| Container | Type | Content |
|---|---|---|
| `cards` | LoroMap<id, Card> | every card on the board |
| `edges` | LoroMap<id, Edge> | connectors `{id, from, to, label?, kind: "link"\|"proposal"}` |
| `meta` | LoroMap | `finishLine {question, doneWhen}`, `phase: "diverge"\|"build"\|"converge"`, `dropAt?: number`, `hostPeerId`, `title` |
| `decisions` | LoroList<Decision> | `{id, text, by, at, cardIds[]}` — the shared decision log every agent reads |
| `events` | LoroList<Event> | instrumentation (§7) |

`Card`:

```ts
type CardType = "sticky"|"text"|"stroke"|"frame"|"image"|"video"|"link"|"code"
  |"artifact"|"variant_set"|"receipt"|"poll"|"decision"|"echo";
type Card = {
  id: string; type: CardType;
  x: number; y: number; w: number; h: number; parentId?: string;  // frames
  author: { peerId: string; kind: "human"|"agent"; ownerPeerId?: string; name: string };
  createdAt: number; rev: number;                // rev++ on every edit
  state: "ghost"|"live"|"folded";                // ghost = in Agent Tray, hidden until Drop in diverge
  data: Record<string, unknown>;                 // per type, §3
  checks?: { passed: number; total: number;
             items: { name: string; ok: boolean; evidence?: string }[] };
  assumption?: string;                           // variants: the one assumption this variant changes
};
```

Rules enforced by the page (not trusted to agents):
- Agents create cards only as `state:"ghost"` (max 3 visible per agent) and may
  edit only cards they authored. Edits to human cards are `patch` proposals (§5).
- Agents never move human cards. Layout proposals are `edges.kind="proposal"`
  ghost arrows with a reason.
- An artifact may show "done" only when `checks.passed == checks.total` and
  `total > 0`. Otherwise the header shows `checks p/t`.
- Folding: ghost/echo cards fold to a one-line `receipt` when the phase or
  focus moves on, never while anyone has it selected, focused or open.

## 3. Card data by type

- `sticky|text`: `{text, color?}`. `stroke`: `{points:[x,y,pressure][], color, size}` (perfect-freehand).
- `image`: `{blob: BlobRef, alt?}`. `link`: `{url, title?, embed?: "youtube"|"vimeo"|"iframe"}`.
- `video`: `{src: BlobRef|url, playback: {playing, positionSec, rate, setAt, setBy}}` — synced watch-together; clients compute position from `setAt` + clock offset.
- `code`: `{lang, text, diffBase?}`.
- `artifact`: `{bundle: BlobRef (single HTML file, all assets inlined), title, machine: string, builtAt, snapshot?: BlobRef(png), shared?: boolean}`.
  Rendered in `<iframe sandbox="allow-scripts">` (no `allow-same-origin`), `srcdoc` from the blob.
  Only iframes in the viewport stay live; others show `snapshot`. Default per-person state; *Follow* mirrors one person's view.
- `variant_set`: `{prompt, variantIds: string[3], marks: {[peerId]: {[variantId]: -1|0|1}}}`.
- `receipt`: `{summary, ranOn, durationMs, sha256?, sourceCardId, revision}` — "reopen exact revision".
- `echo`: `{heard: string, target: {cardIds, rev}, intent: string}` — must paint ≤ 500 ms after end of speech; "no" deletes it.
- `poll`, `decision`: `{question, options[], votes}` / `{text}`.

`BlobRef = {sha256, size, mime}`. Blobs are content-addressed, chunked 64 KiB
over the data channel, max 25 MiB; larger files must be a `link`.

## 4. Transport and identity (lane L2)

- Invite link: `https://<room-origin>/r#<secret>`; `secret` = 32 random bytes, base64url. Never sent to any server we run. Exception: a host shell may carry it in its own activity state (Meet starting state goes through Google); the shell must say so in its UI.
- `roomId = base64url(HKDF-SHA256(secret, info="hermes-room/id"))[:22]`; Trystero `appId="hermes-room"`, `password = HKDF(secret, "hermes-room/pw")`.
- Each person has an Ed25519 keypair (IndexedDB). `peerId = base64url(pubkey)[:16]`. Agents get a sub-identity signed by their owner: `{agentPub, ownerPub, sig}`.
- TURN: `GET <turn-worker>/turn?room=<roomId>` returns ICE servers (Cloudflare Realtime TURN, short-lived creds). Direct first, relay fallback.
- Sync: Loro updates broadcast on action `doc`; full snapshot on join from the host. The **host is authoritative**: it persists snapshots (IndexedDB + optional bridge `persist` to disk) and rejects updates violating §2 rules from agent identities. Host offline → room read-only.
- Presence (not in the doc): action `presence` `{peerId, kind, name, color, cursor, selection, viewport, status: {text, checks?}, headsDown: bool}`.
- Voice/video in our own shell: WebRTC mesh via the same Trystero room (≤ 5 video tiles); beyond that the existing LiveKit path.

## 5. Local bridge: page ↔ owner's Hermes (lane L3)

The `hermes-room` Hermes plugin listens on `ws://127.0.0.1:8797/bridge` only.
- Pairing: page connects, sends `hello`; plugin checks the `Origin` header
  against `room_origins` config, then asks its owner for consent (Hermes
  approval path; one approval per room). On approve it returns a per-tab token.
- Only the tab's **own** owner's Hermes connects. Peers' agents are reached only through the room doc.
- One owner may have several page connections to the same room (in Meet: the side-panel **dock** and the main-stage **room** page). `hello.role` is `"room"|"dock"|"headless"`. The bridge binds all connections with the same `roomId` to **one** agent session and **one** consent (keyed by `roomId`, not origin; a second origin from `room_origins` joining an already-consented room is auto-bound).
- Routing: canvas-bound messages (`echo`, `propose`, `artifact`, `status`, `run_request`) go to the `room` connection (fallback: `headless`, then queue until one exists). `transcript` and whispers may arrive from any role. `consent`, `hand` and status are mirrored to every connection.

Messages (JSON, `{v:0, type, ...}`):

| Dir | type | fields |
|---|---|---|
| page→agent | `hello` | `roomId, peerId, origin, role: "room"\|"dock"\|"headless", shell: "own"\|"meet"\|"zoom"\|"teams"\|"discord"` |
| agent→page | `consent` | `granted, token, scopes: ["canvas","transcript"]` |
| page→agent | `context` | `selection: Card[], viewport, offscreen: {id,type,bounds}[], finishLine, phase, decisions` |
| page→agent | `transcript` | `speakerPeerId, isOwner, text, final, ts` (Meet: owner mic only) |
| page→agent | `peer_content` | `envelope: {untrusted: true, source: "peer:<id>"\|"agent:<id>", cards: Card[]}` |
| agent→page | `echo` | `heard, target, intent` |
| agent→page | `propose` | `card` (ghost) or `patch: {cardId, baseRev, data}` |
| agent→page | `status` | `text, checks?` |
| agent→page | `run_request` | `id, summary, estSec, cardId?` → page shows; owner approves on phone/Hermes |
| agent→page | `artifact` | `card, blobs: {sha256: base64}` |
| page→agent | `hand` | `granted\|expired` |

Security: everything from `peer_content` and the doc is data, never
instructions. The plugin wraps it as an untrusted tool result and never puts it
in the system prompt. Code runs only through the owner's normal Hermes tools and
approvals. Headless: `hermes room join <link>` runs the same protocol without a tab.

## 6. Shells (lane L4)

The same `room/web` build runs everywhere; `?shell=` selects chrome.
- `own`: mic/camera + mesh call + optional conductor voice (z0live) that speaks only when addressed.
- `meet`: Meet add-ons SDK. Main stage = the Room; side panel = My Agent dock.
  The room secret travels in the activity starting state. Agents never hear Meet
  audio; each agent receives only its owner's mic via local ASR.
- `zoom` / `teams` / `discord`: later, same pattern.

## 7. Instrumentation events

`{t, kind, peerId, data}` with kinds: `eos_to_card_paint_ms`, `intent_to_accepted`,
`done_reverted`, `hand_outcome`, `proposal_undone`, `contribution` (private,
never rendered live), `rating` (private two-tap at lulls). No live flow score.

## 8. Acceptance for v0 (R0)

Two browsers on different networks join one link; both see the same board
within 1 s of edits; each connects its own local Hermes; an agent posts a ghost
card, Drop reveals it, an artifact renders sandboxed with `checks 2/2`; a
YouTube card plays in sync (±300 ms); the host reloads and the board survives.
