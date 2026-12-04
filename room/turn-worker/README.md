# room/turn-worker

Cloudflare Worker that mints short-lived Cloudflare Realtime TURN credentials
for the Room (CONTRACT §4). **Not deployed by this repo.**

```
GET /turn?room=<22-char roomId>   (Origin must be in ALLOWED_ORIGINS)
200 {"iceServers": [{urls: [...]}, {urls: [...], username, credential}], "ttl": 14400}
```

- Calls `POST https://rtc.live.cloudflare.com/v1/turn/keys/$TURN_KEY_ID/credentials/generate-ice-servers`
  with `Authorization: Bearer $TURN_KEY_API_TOKEN` and `{"ttl": TURN_TTL_SECONDS}`.
- Secrets are env bindings: `wrangler secret put TURN_KEY_ID`, `wrangler secret put TURN_KEY_API_TOKEN`.
- CORS: exact-match allowlist `ALLOWED_ORIGINS` (comma-separated). Missing/foreign `Origin` → 403
  before any upstream call. Responses are `cache-control: no-store`.
- Rate limit per room: `ROOM_LIMITER` Workers Rate Limiting binding if bound (see commented block in
  `wrangler.toml`), else a best-effort in-isolate fixed window of `RATE_LIMIT_PER_MINUTE` (default 30).
- TTL default 4 h (clamped 300 s–24 h). Cloudflare says the TTL should exceed the TURN session;
  a relayed call longer than the TTL loses its relay when the allocation refreshes.
- Upstream errors → 502 with a generic message (the token is never echoed).

Client side: `room/sync` `RoomOptions.turnUrl` fetches this and appends the servers to Trystero's
`turnConfig`, so ICE still tries direct (host/STUN) candidates first and only relays as a fallback.

## Test

```
npm ci
npm test               # Vitest + Miniflare (workerd), Cloudflare API mocked via outboundService
npm run typecheck
npm run check:config   # wrangler deploy --dry-run (builds, no upload, no account)
```
