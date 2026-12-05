# Contract questions from lane L4 (Meet shell)

> The contract now lives in Ripple:
> [`docs/CONTRACT.md`](https://github.com/kvnloo/ripple/blob/main/docs/CONTRACT.md).
> Contract v1 answers item 1 (one agent session per owner per room, `hello.role`).
> `room/web` below is now Ripple's `canvas/`; the commit ids are as written then.

`CONTRACT.md` was not changed. Each item is a gap, conflict or risk, followed by
the conservative reading `room/shells/meet` implements.

## 1. Meet gives one person two bridge connections, and the bridge cannot route between them (blocks L5)

In Meet the dock (side panel) and the Room page (main stage) are separate
frames. The dock must connect (it sends the owner's `transcript`); the Room page
must connect to send `context` and receive `propose`/`artifact`. §5 assumes one
page per person.

Reproduced against L3 at `c316519` with
`room/shells/meet/test/interop/l3_two_tabs_probe.py`:

| Setup | approval prompts | agent sees speech and canvas together | `propose` reaches |
|---|---|---|---|
| add-on and Room on different origins | 2 | no (speech only, in that order of connection) | the dock |
| same origin | 1 | yes | the dock (latest tab), not the Room |

**Reading:** the dock connects only when the user clicks Connect, ignores canvas
messages, and shows a visible warning if one arrives so a card is never lost
silently. This does not fix routing.

**Proposed change (needs a contract PR and L1 + L3 work):** add
`hello.role: "canvas"|"voice"` (`CONTRACT_VERSION` 1). The bridge pairs on
`(roomId, peerId)` with one approval that names both origins, merges state,
sends `propose`/`artifact` to the canvas, and sends `echo`/`status`/`run_request`
to both. L3 rejects unknown fields, so L4 cannot add `role` unilaterally.

## 2. §4 "secret is never sent to any server" conflicts with §6 "secret travels in the activity starting state"

The Meet starting state is delivered by Google to every participant who joins
the activity. **Reading:** follow §6, which is specific to Meet. The secret is
only in `additionalData` (never a URL our servers see), Start Room makes a fresh
secret unless the user pastes an invite, and the panel says so before the
button is used. Consequence the owner accepts: Google can see the secret, and
anyone in the call who joins the activity can open that board, including later.
The contract should say this, and may want per-meeting secrets to be mandatory.

## 3. Whether a Meet add-on frame may use the mic or reach 127.0.0.1 is undocumented

Chrome blocks both in a cross-origin frame unless the embedder delegates
`microphone`, `loopback-network` and, for on-device speech,
`on-device-speech-recognition`. Google's Meet add-on docs that L4 read do not
say what Meet delegates. Mic and loopback blocking were observed in Chrome 151
(`test/e2e`); this cannot be answered without a private install in real Meet.
§6 assumes it works. **Reading:** try in the panel, and offer the same dock as a
top-level tab (`dock.html`) when it fails. If Meet delegates none of the three,
the own-tab dock is the only way, and the Room page inside the main stage also
cannot reach the bridge, which then needs a contract answer (for example the
dock relaying canvas messages).

## 4. Who owns the person's identity across frames

§4 puts one Ed25519 key in IndexedDB but names no database, and the dock and
Room page may be on different origins. **Reading:** the dock makes its own key
by the §4 formula, and adopts the Room page's `peerId` when it announces one
(item 5). The own-tab link carries that `peerId`. At `2101bc5`, `room/web` uses a
random per-tab id (or `?peer=`), not an Ed25519 key.

## 5. Dock to Room messages are not in the contract

§5 has nothing for heads-down, per-agent mute, roster or identity. **Reading:**
a shell-local envelope `{ns:"hermes-room/shell", v:0, type}` over Meet
frame-to-frame messaging and `window.postMessage` (see
`room/shells/meet/README.md`). L1 does not implement it yet, so muting a peer's
agent and heads-down presence have no effect on the board until it does.

## 6. Integration gaps in `room/web` at `2101bc5`

It does not yet read `?shell=meet`, take the secret from the URL fragment, or
speak the item 5 messages. The Meet shell passes `/r?shell=meet#<secret>`.

## 7. Where the consent token goes

§5 lists no `token` on page→agent rows. **Reading:** include `token` on every
message after consent. L3 independently requires exactly this.

## 8. HKDF parameters

**Reading:** empty salt, 32 output bytes, then `[:22]`. L2 and L3 agree.

## 9. Whisper and "post audio to the bridge"

§5 has no audio message and no way to mark typed text. **Reading:** no audio
leaves the dock. Speech is recognised on-device only (`processLocally`), and a
whisper is sent as `transcript` with `isOwner:true, final:true`, so the agent
cannot tell typed from spoken. Browsers without on-device recognition get the
whisper box only; there is no cloud recogniser fallback.

## 10. Meet mute is invisible to the add-on

The add-ons SDK surface exposes no meeting mic state, so the dock keeps
listening while the user is muted in Meet. **Reading:** mic off until the user
presses Start listening, with a visible warning. §6 may want push-to-talk.

## 11. Disconnect is not revocation

§5 has no revoke message. Disconnect closes the socket and forgets the token,
but L3 remembers approval per `(roomId, origin, peerId)` until Hermes restarts,
so reconnecting does not ask again.

## 12. The Meet SDK is not GPL-compatible

`@googleworkspace/meet-addons` is licensed under Google's terms of service, so
it is not a dependency and nothing of it is committed. The pages load Google's
documented hosted script at run time, and `src/meet/sdk.ts` is our own typing of
the calls used. Whether shipping a GPL page that loads that script is
acceptable is the owner's call.
