# hermes-room: the local bridge

A standalone Hermes plugin that connects a [Room](../CONTRACT.md) page to **its
own owner's** Hermes, over `ws://127.0.0.1:8797/bridge` and nothing else. It
implements `CONTRACT.md` §5 (v0). Where the contract leaves something open, the
reading implemented here is in
[`CONTRACT-QUESTIONS-L3.md`](../CONTRACT-QUESTIONS-L3.md).

**Page authors:** every message after `consent` must carry `token`.

## Install

Needs Hermes ≥ 0.23.5 (tested on 0.23.6). Python dependencies: `websockets` and
`jsonschema` (`hermes plugins install` asks before installing them).

Once this directory is on the repository's default branch:

```bash
hermes plugins install kvnloo/hermes-meetings/room/bridge --enable
```

Before then, from a clone with the branch checked out (this is the form the
tests exercise; the GitHub shorthand above has not been run):

```bash
hermes plugins install "file://$PWD#room/bridge" --enable
```

Then, **only on a profile that nobody but you can talk to**:

```bash
hermes config set plugins.entries.hermes-room.settings.owner_only true
hermes config set plugins.entries.hermes-room.settings.room_origins '["https://your-room.example"]'
```

## Use

1. Open your Room page.
2. Ask your Hermes to "connect to my room". It calls `room_context` (usually
   with `wait_seconds`), which starts the bridge.
3. Click connect in the page. Hermes shows an approval prompt naming the room and
   the page's origin. Approve it.

Hermes can only prompt from inside a running turn, so a tab that connects while
your agent is idle waits (up to 10 minutes) until the agent next calls a
`room_*` tool. The server lives as long as that Hermes process; only one process
on a machine can hold port 8797.

### Tools (toolset `room`)

| Tool | Sends | Notes |
|---|---|---|
| `room_context` | nothing | your speech plus the board as an untrusted block; `wait_seconds` ≤ 60 |
| `room_propose_card` | `propose.card` | always `state: "ghost"`, always authored as your agent |
| `room_propose_patch` | `propose.patch` | refused if the selected card has moved past `baseRev`; cannot move cards |
| `room_status` | `status` | `checks` counts are computed from the items |
| `room_echo` | `echo` | defaults to your last utterance and the selection frozen when you began it |
| `room_request_run` | `run_request`, `status` | blocks for your answer; **runs nothing** |
| `room_publish_artifact` | `artifact` | one inlined HTML file ≤ 25 MiB, optional PNG; `done` refused unless there are checks and all pass |

`checks` are what the agent reports. The bridge enforces the arithmetic, not the
truth of each item.

### Config (`plugins.entries.hermes-room.settings`)

| Key | Default | |
|---|---|---|
| `owner_only` | `false` | tools and `hermes room` stay off until `true` |
| `room_origins` | `[]` | exact origins (`https://…`, or `http://localhost:port` for development). Empty allows none |
| `room_guard` | `approve` | `approve`, `block` or `off`; see below |
| `room_guard_tools` | `[]` | extra tool names to guard (e.g. specific MCP tools) |
| `room_artifact_roots` | `[]` | extra absolute directories `html_path`/`snapshot_path` may read |
| `room_machine_name` | OS-arch | label on artifacts; the hostname is never sent by default |

Artifact files may also come from the session's working directory (unless it is
`$HOME` or contains it) and `<hermes home>/plugin-data/hermes-room/outbox/`.
Dot-files, dot-directories, symlinks that leave a root and hard-linked files are
refused.

## Headless: `hermes room join`

```bash
HERMES_ROOM_LINK='https://your-room.example/r#<secret>' hermes room join - --transport stdio
```

Parses the invite, derives `roomId` (HKDF-SHA256), asks `[y/N]` on the terminal,
then speaks §5 as JSON lines: page→agent on stdin (after the answer line),
agent→page on stdout. Passing `-` keeps the secret out of the process list. Exit
status: 0 ended, 1 not approved, 2 cannot join, 3 protocol violation.

**What is missing for a real headless participant:**

- `--transport p2p` (the default) is a stub that exits 2. It needs lane L2 in
  Python: Trystero-compatible Nostr signalling and WebRTC data channels with
  TURN; a Loro document mapped to `context`/`peer_content` and back from agent
  messages; the Ed25519 identity and signed agent sub-identity; chunked blobs;
  and a source for your own transcript. `headless.Transport` is the interface to
  implement.
- The command does not run agent turns. It receives and validates; no model reads
  what arrives. Driving a Hermes session from it is still to be designed.

## Security model

**Who can connect**

- Binds `127.0.0.1` only; the server class refuses any other address.
- Before the WebSocket opens: path must be `/bridge`, `Host` must be
  `127.0.0.1:8797` (DNS rebinding), `Origin` must exactly match `room_origins`.
- Pairing needs your approval through Hermes's approval gate, once per
  `(roomId, origin, peerId)` per bridge process. An approval Hermes grants
  without asking (`--yolo`, `approvals.mode: off`, single-query or cron
  auto-approve) is **refused**. A session/always answer you gave earlier counts.
- Each connection gets its own random token, required on every later message.

**What room content can do**

- Board, selection, peer cards, other people's speech, finish line and decisions
  reach the model only inside `room_context`'s result, in an
  `<untrusted_tool_result>` block. Invisible and bidi characters are removed,
  role markers and tool-call vocabulary are broken, and `<`/`>` are escaped, so
  the data cannot forge a delimiter or a special token.
- No system prompt section, no `pre_llm_call` context, no injected messages, no
  tool dispatch by the plugin.
- "Your" speech is trusted only when `isOwner` and `speakerPeerId` is your own
  peer id. It is shown outside the untrusted block (still defanged).
- **Guard:** after a conversation has read room data, `terminal`, `process`,
  `execute_code`, `write_file`, `patch`, `memory`, `skill_manage`,
  `delegate_task`, cron, `send_message`, `computer_use` and browser-exec calls
  are sent to you for approval (each distinct call separately).
- `run_request` approval is per request. A `hand` message from the page can void
  a run, never approve one. The bridge executes no code.

**Limits: read these**

- Defanging lowers the odds that a model obeys injected text; it cannot make
  them zero. The guard is the backstop.
- The guard does **not** cover reading or the network: a fooled model could read
  a file and put it on the board with `room_propose_card`, or leak it through a
  web tool. MCP and other plugins' tools are unguarded unless listed in
  `room_guard_tools`.
- With `room_guard: approve`, `--yolo` or `approvals.mode: off` auto-approves the
  guarded calls. Use `block` if that matters.
- `Origin` is only meaningful from a browser. Another local process (including
  another user on a shared machine) can forge it. It still needs your approval,
  but after you approve a room, a local process that knows that `roomId` and
  `peerId` can connect without a new prompt until Hermes restarts, receive what
  your agent posts, and send transcript marked as yours.
- Tested only with in-process plugins (the default). Under
  `plugins.isolation: host`, `hermes room` is not registered and approvals are
  untested.
- `hermes plugins validate` passes with one warning: `consent.py` imports
  Hermes's approval gate (`approval.gate`, `approval.context`), which is not on
  the public plugin API. The public `pre_tool_call` "approve" directive cannot
  raise a pairing prompt for a tab that connects while a tool is waiting. If a
  Hermes release moves the gate, pairing and runs fail closed.
- Not tested with a real browser. Browsers may require a local-network
  permission for a public page to reach loopback, and an embedded frame (Meet)
  may need it delegated; L4/L5 should check.

## Protocol quick reference

Close codes: `4400` bad message · `4401` token / before consent · `4403` denied
or policy · `4408` timeout · `4429` too many waiting. Inbound frames ≤ 4 MiB; 16
connections; 4 rooms awaiting approval. Schemas: [`protocol.py`](protocol.py).

## Tests

```bash
python3 -m venv /tmp/roomvenv && /tmp/roomvenv/bin/pip install -r room/bridge/tests/requirements.txt
/tmp/roomvenv/bin/python -B -m pytest -c room/bridge/tests/pytest.ini room/bridge/tests
```

`tests/test_hermes.py` runs against the Hermes installed on the machine, in a
throwaway `HERMES_HOME` with a scrubbed environment, and skips if there is none
(`-m "not hermes"` to leave it out; it takes a few minutes because each
throwaway home prepares its own dependencies). It covers `plugins validate`,
`plugins doctor`, install from git, `hermes room join`, the real approval gate
(gateway, CLI and unattended), and a full agent loop in which a stand-in model
reads a hostile card, tries to run a command and is stopped at the owner.

The repository root is itself a Hermes plugin, so its install scan reads this
directory. Hostile fixture strings must stay in `test_*.py` files: in a data
file under `room/` they make the root `hermes-meetings` plugin scan as
`dangerous`. A test guards this.

Repository CI does not run these yet (`.github/` is outside this lane).

Licence: GPL-3.0-only, like the repository. `websockets` is BSD-3-Clause,
`jsonschema` is MIT.
