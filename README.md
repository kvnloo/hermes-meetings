# Hermes Meetings

Host a private LiveKit room from Hermes. Room management and notes do not require z0live. The optional media bot can transcribe locally, answer guest questions in room chat, and bridge the owner's microphone to a separately configured z0live adapter. This is not a Claude integration.

## Start a room

- Use Hermes 0.23.5 or newer, macOS or Linux, `lsof`, and an operator-installed [LiveKit Server](https://docs.livekit.io/home/self-hosting/local/) (tested on 1.13.11). The repo does not bundle the server. Set `meetings_livekit_bin` if it is not on `PATH`.
- Install with `hermes plugins install https://github.com/kvnloo/hermes-meetings --ref <reviewed-commit> --enable`. In `plugins.entries.hermes-meetings.settings`, set `owner_only: true` **only** for a private, authenticated owner profile. This is a profile opt-in, not caller authentication. Do not enable it on shared, guest, unattended or remotely accessible agent profiles.
- In one Hermes session/controller, call `meetings_start` (`bot: false` is the default), `meetings_invite` (`view` or `full`), `meetings_status` and `meetings_leave`. Leave before restarting Hermes. Loopback invites default to a trusted, separately hosted [LiveKit Meet](https://github.com/livekit-examples/meet) client at `http://127.0.0.1:3000/custom`. Do not substitute a third-party hosted client; the link contains a bearer credential. Give it privately to the intended guest. Loopback clients must be on the same machine.
- For a private Tailscale room, choose `mode: tailnet`, configure `meetings_web_origin` for your trusted HTTPS frontend, and run the shipped browser service in the separate media environment below. Tailscale DNS and a browser-trusted TLS certificate are required; this does not provision a tunnel, public reverse proxy or certificate. For local browser use, set `meetings_web_origin` to `http://127.0.0.1:<port>` and run the browser service with `--loopback --port <port>` instead. A view token cannot publish; a full token can publish and use room chat. The Hermes tool never issues an owner token.

## Media, browser and notes (optional)

Install `requirements.txt` into a separate Python 3.14 media environment, not the Hermes environment. Point `meetings_bot_python` to that environment's absolute Python executable before requesting `bot: true`. The HTTPS browser uses only aiohttp; from a checkout named `hermes_meetings`, run `python -m hermes_meetings.web --help` from its parent directory. Use `--state-dir` pointing to the owning profile's `plugin-data/hermes-meetings` directory. Optionally give `--notes-dir` for the `notes` subdirectory and `--export-dir` for explicitly approved local JSON/ICS exports. Start and stop this browser process yourself. The vendored LiveKit JS 2.18.5 browser SDK is Apache-2.0 and is checked against its SHA-256 at load time.

The bot can send short in-memory audio clips to an operator-run loopback STT service using the LFM-style API. `meetings_guest_asr_url` enables diarized SQLite transcript and notes storage. `meetings_notes` and `meetings_recall` return metadata and authenticated owner page paths, not transcript or notes text. Use only with participants' knowledge and consent. The local guest lane uses a dedicated, credentialless loopback OpenAI-compatible model endpoint (`meetings_guest_provider_url` and `meetings_guest_model`). It sends the current guest question plus a fixed prompt and has no tools, owner history, or fallback. It does not start another Hermes profile. With STT and the guest lane configured, the signed owner can say “Switch to paired brainstorming mode” or “Turn off paired mode.” Use the browser CLI with `--owner-token` (alias `--owner-link`) plus the same origin and state-directory flags to print the browser address and a short-lived owner token at your private terminal. The tool never mints it. Open the address in a fresh browser window yourself and paste the token into the token field; the page never accepts owner access from a link. Do not pass the token to an agent or another participant.

For optional owner voice set `meetings_voice_url` to a trusted loopback adapter and configure `MEETINGS_VOICE_TOKEN` as a Hermes secret. Only the signed owner microphone is bridged to the adapter. An independently run adapter may send the owner's voice/context to its configured provider. Leave this setting empty for local-only operation. LiveKit Cloud is an integration surface for an embedding caller supplying keys through Hermes secret scope; it is not enabled by the tools or standalone browser CLI. If enabled by an embedding application, participant media goes to the caller's LiveKit Cloud project.

## Room modes

| hermes-meetings | z0live | Meaning in this room |
|---|---|---|
| `owner` | `active` | Default. Only the owner microphone reaches the voice leg. |
| `listening` | `listening` | Brainstorm capture. Guest speech stays local context, as in `owner`. |
| `paired` | `paired` | Guest lane and/or read-only guest context, when configured. |

Only the signed owner changes mode. By voice (needs local STT), say one of these as a whole utterance: “listen mode”, “listening mode”, “brainstorm mode”, “just listen”, “active mode”, “owner mode”, “paired mode” (or the longer “paired brainstorming mode” forms). In the browser, the owner has an Owner/Paired/Listening toggle (`POST /api/mode` with `{"mode": ...}`: 200 applied, 400 invalid, 403 not the owner, 409 refused by the bot because the owner is not in the room or paired mode has no guest host, 503 no live bot). The browser service hands the request to the bot through a short-lived owner-only file in the state directory. Everyone sees the mode badge, which the bot publishes as its `hermes.mode` participant attribute. The mode returns to `owner` when the owner leaves.

On the voice leg's `oai-events` channel the bot sends `session.mode.set` (`mode`, `epoch`) when the call starts and after each local change. It applies `session.mode.state` from z0live without echoing it, ignoring an `epoch` older than the last one it sent. `session.mode.note` (`text`, `note` or `content`) is saved to the notes store under the speaker `z0-note` and shown as one scrubbed chat line. The adapter must support these three messages.

Ghost cards: in listening or paired mode z0live does not speak a late answer or an explicit owner ask on its own. It sends `session.mode.candidate` (`status` shown/withheld/accepted/dismissed, `id`, `kind` answer/ask, scrubbed `preview`, `request`, `epoch`). The bot keeps the pending cards in its status file for the owner's browser only (never room chat), counts each transition and logs it (metadata only) in the notes record under `candidates`. The owner's page shows a "Hand raised" badge with Accept and Dismiss for each card. `GET /api/candidate` lists the pending cards and `POST /api/candidate` with `{"id", "action": "accept"|"dismiss"}` acts on one. The bot sends `session.mode.candidate.act` on the voice leg (with the card's own `epoch`, echoed back so z0live can tell a reused id apart, not a mode-switch guard) and answers the request only once z0live replies: 200 when the card's `accepted` or `dismissed` transition comes back; 409 with `{"error"}` when the card is unknown or final, the owner is absent, or z0live refused the act (`refused:<why>`, e.g. `refused:final` after another tab settled it or `refused:unspoken` when the voice could not say it yet); 503 when the voice leg is closed, z0live did not answer within 2.5 s, or there is no live bot; 400 invalid and 403 not the owner. z0live's refusals update the bot's copy too (a card z0live does not have is dropped). The bot keeps cards in the order z0live made them. The page tells the owner the outcome and refreshes. Guests never see a card or its buttons.

Notes records also list `ideas` (brainstorm proposals and takeaways) and `asks` (the owner's explicit “make a project for …”, “file an issue about …”, “add a task for …”). Both are data only: nothing runs them. Asks come only from the speaker the bot recorded as the meeting owner, so records without that binding have none.

## What runs and what it stores

- Room tools run `livekit-server`, `lsof` and, for tailnet mode only, `tailscale ip -4`. The server starts a TCP signaling listener (7880) and UDP RTC listener (7882), restricted to loopback or one tailnet IPv4. A separately started browser process binds its configured private IP and port. The optional media bot connects to LiveKit and the explicitly configured loopback services. No service is installed at login; `meetings_leave` stops the LiveKit server and media bot it owns.
- The controller creates its own per-room LiveKit signing key in an owner-only runtime file so the optional browser process can verify tokens. It is rotated on start and removed on leave. The voice bearer is read with `agent.secret_scope.get_secret` and passed to the media child over stdin, not via files, argv or inherited credentials. The optional HTTPS browser reads only the operator-selected TLS certificate/key and its room state. No other profile is read.
- State, process logs, bot status, optional transcripts/notes and approved local exports are written locally. **No audio is stored by the plugin.** Operator-run STT, LiveKit, and voice services have their own policies. No telemetry, self-update, calendar/network export or unattended approval. Keep room links, logs and the notes directory private.

## Tests and license

`python -B run_tests.py` and `node --test web_codec_test.mjs web_approvals_test.mjs`. GPL-3.0-only except the separately licensed LiveKit browser SDK. Extracted from the Meetings work in z0live, not a replacement for the z0live plugin.

### Loopback browser regression (local)

The browser check requires a stock Hermes source checkout and its Python environment, a separate Python 3.14 media environment with `requirements.txt`, Chrome or Chromium, `lsof` and LiveKit Server on `PATH`. It needs TCP 7880 and UDP 7882 available. The unit CI does not provision these integration dependencies.

Run only from a disposable, credential-free OS environment and Hermes profile. The check opts that profile into the six tools, seeds a synthetic note (not speech), uses separate headless browser profiles, and tears down its room and browsers. Do not run against an existing profile.

```sh
export HERMES_HOME="$(mktemp -d)"
export HERMES_QA_SOURCE=/absolute/path/to/hermes-source
export MEETINGS_QA_CHROME=/absolute/path/to/chrome
export MEETINGS_QA_MEDIA_PYTHON=/absolute/path/to/media-venv/bin/python
touch "$HERMES_HOME/.meetings-browser-qa"
hermes plugins install https://github.com/kvnloo/hermes-meetings --ref "$PIN" --enable
"$HERMES_PYTHON" -IB tests/browser/qualify.py "$PIN" "$HERMES_HOME/results"
```

Set `PIN` to the full revision under test and `HERMES_PYTHON` to the Hermes environment's Python executable. Run once per fresh profile. Exit 2 means a named regression assertion failed; setup errors are not browser results. `checks.json` and credential-free screenshots go to the chosen results directory; do not share the disposable profiles or raw room logs.

## Credential-free Turbo candidate

Turbo is off by default. On an isolated owner-only profile set `meetings_turbo_enabled: true` and `meetings_web_origin` to the loopback browser origin. Explicitly create a `meetings_start` room with `privacy: oss_prototyping`, `mode: loopback`, and `bot: false`. That classification cannot change in a running room. On the loopback browser gateway, the owner joins by pasting an owner token and taps the Turbo consent button. Guests receive browser invites with disclosure, including people who join later. Consent and the bounded Turbo transcript live in the gateway process and do not carry over to a restarted gateway or a new room. No guest message, room audio, or transcription can enable Turbo.

For local replay only, start the browser gateway with `--loopback --turbo-fixtures /path/to/product.json`. A product has `selector` (a loopback HTTP URL), `recipe` (existing selector model ID), `decisions` (exact allowlisted decision values), `fast` (one or two bindings) and `deep` (one binding or null). Each binding contains `alias`, `url`, `provider`, `account`, `model`, `tier`, and `expires_at` (Unix seconds). All URLs must be explicit `http://127.0.0.1:PORT/...` fixture endpoints. The selector returns `X-Vsr-Selected-Model` and `X-Vsr-Selected-Decision`. A binding streams `data: {"delta":"..."}` SSE events followed by a terminal `data: {"served":{"provider":"...","account":"...","model":"...","tier":"..."}}` event. The terminal values must report what was served and exactly match the binding. Fixtures attest synthetic responses; the optional gateway below attests the model it actually observed upstream.

An explicit Turbo send shares that text with the room and sends it to the configured fixtures. Only the synthetic ask and a room-local speaker/turn ordinal enter the inference payload. No owner profile, notes, audio, guest chat history or room token enters it. Do not paste secrets or private text; blocking recognizable secret formats cannot detect arbitrary sensitive prose. Private rooms continue to use the existing path. There is no paid fallback and no production selector configuration in this build.

### Optional loopback gateway for free hosted lanes (`turbo_gateway.py`)

The plugin never holds a provider credential and only talks to `127.0.0.1`. To reach free hosted models for OSS prototyping, run the separate gateway yourself, in front of an OpenAI-compatible router that holds the credentials:

```
python3 turbo_gateway.py --router http://ROUTER:PORT \
  --fast vllm-sr/b/groq-gpt-oss-20b --fast-model openai/gpt-oss-20b \
  --deep vllm-sr/b/groq-gpt-oss-20b --deep-model openai/gpt-oss-20b --port 18931
```

It forwards only the plugin's bounded two-message packet with a fixed low reasoning effort (gpt-oss reasoning tokens otherwise consume the whole budget and return no visible text), follows no redirects, stops a lane after any 402/429 and after `--max-requests` (default 300), and emits the `served` receipt only when the stream's observed model equals the expected one. Its `/selector` is a static pick of the admitted lane; a typed ideation recipe on the router is a later step and is not required here. The room shows **Turbo on** and the disclosure to every participant, including late joiners. Verify end to end with `python3 turbo_live_loopback.py ROUTER_URL out.json fixture.json` (synthetic text only).
