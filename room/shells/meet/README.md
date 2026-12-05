# Hermes Room: Google Meet shell

A Meet add-on around the Room (Ripple's
[`docs/CONTRACT.md`](https://github.com/kvnloo/ripple/blob/main/docs/CONTRACT.md) §6).
The Room itself lives in [kvnloo/ripple](https://github.com/kvnloo/ripple): the
canvas page in `canvas/`, sync in `sync/`, the `hermes-room` bridge plugin in
`plugin/bridge/`. Only this shell stays in hermes-meetings.

- **Side panel** (`sidepanel.html`): the *My Agent* dock. Connects to your own
  Hermes at `ws://127.0.0.1:8797/bridge`, shows consent, listens to your mic
  when you ask it to, has a whisper box, Disconnect, per-agent mute and
  heads-down. **Start Room** starts the Meet activity with the invite secret in
  its starting state.
- **Main stage** (`mainstage.html`): reads the secret and mounts
  `<room>/r?shell=meet#<secret>` in a frame.
- **Own-tab dock** (`dock.html`): the same dock as a normal tab, for when Meet's
  frame will not grant the mic or local network access.

**Status: not yet run inside real Google Meet.** Everything is tested against a
fake Meet SDK. Read [Limits](#limits) first, then [PUBLISH.md](PUBLISH.md).

## Run and test

```sh
cd room/shells/meet
npm ci
npm run typecheck
npm test              # Vitest: mocked Meet SDK, fake bridge
npm run test:e2e      # Playwright in installed Google Chrome (PW_CHANNEL=chromium to override)
npm run build         # needs VITE_CLOUD_PROJECT_NUMBER and VITE_ROOM_URL for a real deployment
```

The browser tests use ports 4410-4412 and the contract's 8797, so stop any
running bridge first. The `l3-interop` project runs the dock against the real
bridge server from a Ripple checkout (`plugin/bridge/`) and **skips unless
`ROOM_BRIDGE_DIR` points at it**:

```sh
git clone https://github.com/kvnloo/ripple /tmp/ripple
python3 -m venv /tmp/l3venv && /tmp/l3venv/bin/pip install -r /tmp/ripple/plugin/bridge/tests/requirements.txt
ROOM_BRIDGE_DIR=/tmp/ripple/plugin/bridge ROOM_BRIDGE_PYTHON=/tmp/l3venv/bin/python npm run test:e2e
```

Without `VITE_ROOM_URL` the main stage mounts `http://localhost:5173`
(the dev server of Ripple's `canvas/`, `npm run dev`) under a yellow
**PLACEHOLDER MOUNT** banner.

## Layout

| Path | What |
|---|---|
| `src/meet/` | the only Meet-specific code: hand-typed SDK subset, side panel and main stage logic |
| `src/dock/` | the My Agent dock |
| `src/bridge/` | CONTRACT §5 client |
| `src/audio/` | owner mic (`mic.ts` is the only `getUserMedia` caller) and on-device recognition |
| `src/room/` | invite secret, `roomId`, starting state, Room URL |
| `src/shell/` | shell identity and dock ↔ Room messages |
| `deploy/` | manifest and header templates, renderer, placeholder env file |
| `test/` | `unit/`, `e2e/`, `interop/`, `fakes/` |

## What the Room page needs to implement (lane L1)

Besides reading `?shell=meet` and the secret in `#`, these messages with the
embedding page (`window.parent`). All carry `ns:"hermes-room/shell", v:0`.
Check `event.origin` and `event.source`.

| Direction | type | fields |
|---|---|---|
| Room → shell | `room.ready` | sent on load; the shell replays dock prefs |
| Room → shell | `room.identity` | `peerId` (16 base64url chars, §4) |
| Room → shell | `room.agents` | `agents: [{peerId, name, ownerPeerId?}]` |
| shell → Room | `dock.prefs` | `headsDown`, `mutedAgents: peerId[]` → presence `headsDown`; hide or quiet those agents |

The Room frame is given no microphone, camera or display-capture permission.

## Listening: owner mic only

- The only audio source is `getUserMedia` on your own device. The shell never
  touches meeting audio: it calls no media API of the add-ons SDK, creates no
  peer connection and captures no screen or tab. Tests assert this at run time
  and by scanning the source.
- That one track is handed to the browser's recogniser with
  `processLocally = true`. If the browser cannot promise on-device recognition,
  nothing is recorded and there is no cloud fallback; use the whisper box.
- Text goes to your local bridge as `transcript` with `isOwner:true`. What your
  Hermes then sends to a model provider is your Hermes configuration.

## Limits

**Unverified, needs a private install in real Meet**

- Whether Meet's add-on frames are delegated `microphone`, `loopback-network`
  and `on-device-speech-recognition`. Without them Chrome blocks the panel (mic
  and loopback blocking reproduced locally). The own-tab dock is the fallback;
  whether Meet lets the panel open it is also unverified (Copy dock link is the
  last resort).
- The `Content-Security-Policy` in `deploy/headers.template`, in particular
  `frame-ancestors https://meet.google.com` and `connect-src`.
- **Speech to text has only been tested with a scripted recogniser.** On the
  headless test box, Chrome 151 installed its on-device pack and accepted the
  mic track, but produced no results for synthesised speech. Confirm with a real
  mic.

**Known problems**

- With the current bridge, the dock and the Room page being two connections
  sends the agent's cards to the wrong one. See item 1 of
  [`../../CONTRACT-QUESTIONS-L4.md`](../../CONTRACT-QUESTIONS-L4.md).
- The dock keeps listening while you are **muted in Meet**.
- With speakers, other people's voices can reach your mic and be attributed to
  you. Echo cancellation reduces this; use headphones.
- The own-tab dock cannot talk to the Meet panel or Room, so peer mute and
  heads-down stay in that tab.
- Disconnect does not revoke the approval your Hermes already gave.

**Platform**

- The add-ons SDK gives no access to meeting audio. The
  [Meet Media API](https://developers.google.com/workspace/meet) was the route
  to it; its developer preview is discontinued and its endpoints shut down on
  **2027-01-15**. The shell does not use it and cannot be extended with it.
- The dock needs a desktop browser with Hermes on the same machine. On-device
  recognition needs the Web Speech `processLocally` API (tested for presence in
  Chrome 151 only).
- The invite secret passes through Google in the activity starting state, and
  everyone who joins the activity gets it.

## Configuring Hermes (lane L3)

The bridge accepts only exact origins listed in `room_origins`. Add the add-on
origin (for the dock) and the Room origin (for the Room page). The bridge starts,
and the approval prompt appears, only when your agent calls a `room_*` tool.

## Licences

GPL-3.0-only. No runtime npm dependencies. Development only: Vite, Vitest,
happy-dom, ws (MIT); TypeScript, Playwright (Apache-2.0); Vite pulls in `lightningcss` (MPL-2.0). Google's add-ons SDK
is loaded from `gstatic.com` at run time under Google's terms and is not
vendored (item 12 of the questions file).
