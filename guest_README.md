# Meetings guest lane

Optional. The trusted room host calls `await GuestHermes.start(provider_url="http://127.0.0.1:<port>/v1", model="<exact id>", timeout=30.0)` from `meetings.guest_client`, passes `answer` to the guest lane only, and `await client.aclose()` at teardown. `start` makes no network call; a bad route/model/timeout raises `GuestUnavailable`. Launch options never come from participants.

Each `answer(text)` is one `POST <provider_url>/chat/completions` carrying only: the fixed system prompt (`guest_profile.py`), the guest question (≤4096 UTF-8 bytes), `model`, `stream:false`, `max_tokens:256`. No tools, history, speaker identity, transcript, owner context, credentials (no `Authorization`), env vars, or files. The route must be an `http` loopback IP literal (`127.0.0.1`/`[::1]`) with explicit port; no proxies (`trust_env` off), no redirects, no retries, no fallback lane.

Fails closed with `GuestUnavailable` on: non-200, non-JSON, malformed/oversize (64 KiB body, 4096-byte answer) responses, `finish_reason != stop`, any tool/function call, multiple choices, timeout, connect error, concurrent call (busy), or closed lane. Never send that question to another lane. `aclose()` cancels an in-flight question. `identity` reports `profile`, `route`, `provider`, `model`, `tools: []`.

This is not an OS sandbox: do not point it at a server that forwards or retains guest text.

Tests (synthetic loopback, no model): `python3 -B -m unittest meetings.guest_test`. Optional real-server proof: `python3 -I -B meetings/guest_verify.py --provider-url http://127.0.0.1:<port>/v1 --model <id>`.
