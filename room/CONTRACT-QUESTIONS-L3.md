# Contract questions from lane L3 (bridge)

`CONTRACT.md` was not changed. Each item below is a gap or ambiguity, and the
conservative reading `room/bridge` implements. L1 (page), L2 (sync) and L5
(integration) need to agree with these or change the contract in its own PR.

## Affects the page (L1/L4): please read before integrating

1. **Where the per-tab token goes.** §5 returns a token in `consent` but no
   page→agent row lists it. **Reading:** every page→agent message after
   `consent` must carry `"token": "<token>"`. It is bound to that one
   connection; a reconnect sends `hello` again and gets a new token.
2. **No error message type.** **Reading:** the bridge invents none. A violation
   closes the socket with a code: `4400` malformed or schema-invalid message,
   `4401` missing/wrong token or message before consent, `4403` consent denied
   or policy violation, `4408` hello or consent timeout, `4429` too many pending
   pairings or connections. A bad `Origin`, `Host` or path is refused at the
   HTTP handshake (403/404).
3. **Denied consent shape.** `{"v":0,"type":"consent","granted":false,"token":"","scopes":[]}`, then close `4403`.
4. **`hand` has no field name.** §5 says `granted|expired`. **Reading:**
   `{"v":0,"type":"hand","state":"granted"|"expired","id"?: "<run_request id>","token":…}`.
   A `hand` message **never** approves a run. `expired` with a run id voids that run.
5. **No message reports the outcome of `run_request`.** **Reading:** the bridge
   sends a `status` message, `text: "run <id>: approved"` or `"run <id>: not approved"`.
6. **Unknown fields.** Messages and `Card` objects are validated with
   `additionalProperties: false`. `Card.data`, `viewport` and offscreen
   `bounds` are free-form.
7. **Shapes §5 leaves open.** `finishLine` is required but may be `null`.
   `viewport` is any object. `offscreen[].bounds` is an object or array.
   `Decision` is `{id,text,by,at,cardIds}` as in §2.
8. **Id formats.** `roomId` = 22 base64url chars and `peerId` = 16, as in §4.
   Card, run and decision ids: `^[A-Za-z0-9_.:-]{1,128}$`.
9. **Size limits** are not stated. Inbound frames are capped at 4 MiB. A
   `context` with very large strokes must be trimmed by the page.
10. **`hello.origin`** must equal the HTTP `Origin` header, which is the
    authoritative value.

## Consent and approval

11. **"One approval per room."** **Reading:** one per `(roomId, origin, peerId)`,
    held in memory by the bridge process. Hermes's own "session"/"always"
    answers also apply. A different origin or peerId asks again.
12. **When the prompt appears.** Hermes can only ask its owner from inside a
    running agent turn. A `hello` for an unapproved room waits (up to 10 min)
    until the owner's Hermes calls any `room_*` tool, which raises the prompt.
    The bridge server also starts on that first call. A prompt from an idle
    agent would need a contract or Hermes change.
13. **Approval bypasses are not consent.** `--yolo`, `approvals.mode: off`, and
    single-query/cron auto-approve return "approved" without asking. For pairing
    and `run_request` the bridge requires evidence that a person answered (or
    had earlier answered session/always) and otherwise denies.
14. **`transcript.isOwner`** is believed only when `speakerPeerId == hello.peerId`.
    In `shell:"meet"` any other transcript closes the socket (`4403`).

## Agent → page

15. **Agent identity.** §4 wants an owner-signed agent sub-identity; keys live in
    the page/L2. **Reading:** cards carry `author.kind="agent"`,
    `author.ownerPeerId=<hello.peerId>`, `author.peerId="agent:<hello.peerId>"`
    as a placeholder. The page/host should overwrite it with the signed identity
    and must not trust it.
16. **`propose`** carries exactly one of `card` or `patch`.
17. **Blob encoding.** `BlobRef.sha256` is lowercase hex; `blobs` values are
    standard base64. `builtAt` and `createdAt` are Unix milliseconds.
18. **`checks`** is always derived from `items`: `total = len(items)`,
    `passed = count(ok)`. An artifact published with no checks carries
    `{passed:0,total:0,items:[]}` and cannot be reported done.
19. **`echo.target`** is `{cardIds: string[], rev: number}`, where `rev` is the
    highest rev among the cards selected when the utterance started (0 if none).
    The ≤ 500 ms paint budget in §3 cannot be guaranteed by an LLM tool call; the
    page should paint a provisional echo from local ASR if it needs that bound.

## Headless (§5 last line, §4)

20. **HKDF salt** is not specified. **Reading:** HKDF-SHA256 with an empty salt
    (RFC 5869 default); `roomId` = first 22 chars of base64url of 32 output bytes.
    L2 must use the same.
21. There is no `shell` value for headless; the bridge uses `"own"`.

## Not specified, so not built

22. **`persist`.** §4 mentions an "optional bridge `persist` to disk" for the
    host's snapshots, but §5 has no `persist` message. The bridge does not
    persist anything. If L2 wants it, the contract needs the message (fields,
    size limit, and where on disk).
