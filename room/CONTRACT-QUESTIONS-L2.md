# CONTRACT v0 — open questions from lane L2 (sync)

Each item: what the contract leaves open, and the reading L2 implemented
(the most conservative one). Owner/other lanes: please confirm or bump the contract.

1. **HKDF parameters (§4).** Salt and output length are unspecified, and
   `password = HKDF(secret, "hermes-room/pw")` does not say how bytes become a
   Trystero password string.
   *Implemented:* salt = empty (RFC 5869 ⇒ 32 zero bytes), IKM = the 32 raw
   secret bytes, L = 32 bytes for both; `roomId = base64url(okm)[:22]`;
   `password = base64url(okm)` (43 chars). Test vector (secret = bytes 0..31,
   `AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8`): roomId `IZZeE1hGPAD-_ZY_X5PwgO`,
   password `r-gwmDAhc8qMRUJwqdo1LtkSvvRmNMaz6HRUgJBN4BM` (room/sync/test/unit/invite.test.ts).

2. **Agent sub-identity signature (§4).** `{agentPub, ownerPub, sig}` — what is signed?
   *Implemented:* `sig = Ed25519(ownerKey, utf8("hermes-room/agent/v0\n") || agentPub(32 raw bytes))`,
   all three fields base64url. Not bound to a room (one cert per agent works across
   rooms). If L3's Python side must produce/verify certs it needs exactly this.

3. **How does the host know an update came from an agent?** Loro updates carry no
   authorship. *Implemented:* every update on action `doc` is signed by a human
   Ed25519 key; agent updates are NOT broadcast — they go to the host only
   (request action `agentup`), signed by the agent key with its owner cert. The
   host applies the §2 rules to a fork; only if accepted does it import and
   re-broadcast (host-signed). Peers never import agent-signed bytes directly, so a
   rejected update never reaches anyone. Consequence: agent edits need the host
   online (consistent with "host offline → read-only").

4. **Which human edits are trusted?** §2 rules apply to agents only. Humans
   holding the secret are trusted to edit anything; the page (L1) must route
   agent output through `session.agent(id).commit()` rather than writing to the
   doc as the human.

5. **"max 3 visible per agent".** Ghosts are hidden in the tray, so "visible" is
   ambiguous. *Implemented:* an agent may have at most 3 cards in `state:"ghost"`
   at once; creates/edits that would exceed it are rejected.

6. **What may an agent do to its own cards?** *Implemented:* edit/move/delete
   its own cards, but never change `id`, `author` or `state` (Drop and folding are
   page actions). Agents may not write `meta`, `decisions`, `events` or any other
   top-level container, may not modify/delete existing edges, and may add edges
   only with `kind:"proposal"` and a non-empty `label` (the "reason").

7. **Who is the host?** *Implemented:* the creator. Guests trust the first peer
   whose signed snapshot has `meta.hostPeerId` equal to its own signing key (TOFU)
   and pin that peerId in IndexedDB per room; later snapshots from anyone else are
   ignored. Host hand-off is not supported. A malicious member who reaches a new
   guest before the real host could win the TOFU race; carrying the host peerId in
   the invite (e.g. `#<secret>.<hostPeerId>`) would close that — needs a contract change.

8. **Read-only semantics.** *Implemented:* while the host is absent (and before
   the first snapshot) the guest's LoroDoc is `detach()`ed, so local edits throw;
   it re-attaches when the host's snapshot arrives. The host is never read-only.

9. **BlobRef.sha256 encoding.** *Implemented:* lowercase hex (64 chars).

10. **Presence of agents.** §4 lists `kind` in presence. *Implemented:* a tab may
    publish presence for itself and for agents whose certs name it as owner (certs
    travel in the signed `hello`); anything else is dropped.

11. **TURN TTL.** "Short-lived" is not quantified and Cloudflare advises the TTL
    exceed the session. *Implemented:* default 4 h, configurable, clamped 5 min–24 h.

12. **Trystero action names / wire format** are not in the contract. L2's are
    documented in room/sync/README.md (`hello`, `doc`, `sync`, `agentup`,
    `presence`, `blobq`, `blobc`). A headless `hermes room join` (L3) must speak them.
