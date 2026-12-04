/**
 * RoomTransport: the only thing the canvas needs from the network.
 *
 * Lane L1 ships two implementations (memory, BroadcastChannel). Lane L2 supplies
 * the real P2P one (Trystero + host authority). Keep this interface small.
 *
 * Contract for implementers:
 * - `getDoc()` returns one long-lived LoroDoc for the room. The transport owns
 *   sync: it must import remote updates into it and ship local updates out
 *   (e.g. via `doc.subscribeLocalUpdates`). The page calls `doc.commit()` after
 *   every local mutation and never replaces the doc.
 * - Presence is ephemeral (not in the doc). `setPresence` publishes this tab's
 *   presence or that of the tab's own agent (one record per `peerId`).
 *   `onPresence` fires with the full current list (self included) whenever it
 *   changes; it returns an unsubscribe function.
 * - Blobs are content-addressed: `putBlob` hashes (SHA-256), stores and returns
 *   the BlobRef; `getBlob` resolves locally or from peers and must verify the
 *   hash. Max 25 MiB (`BLOB_MAX_BYTES`); larger files must be a `link` card.
 * - `bridge` is present only when this tab's own owner's Hermes is paired (§5).
 * - `clockOffsetMs` (optional, L1 addition): estimated `hostClock - Date.now()`
 *   used for synced video. Defaults to 0.
 */
import type { LoroDoc } from "loro-crdt";
import type { AgentToPage, BlobRef, PageToAgent, Presence } from "./types";

export interface BridgeClient {
  send(msg: PageToAgent): void;
  /** Subscribe to messages from the owner's agent. Returns unsubscribe. */
  onMessage(handler: (msg: AgentToPage) => void): () => void;
  /** The agent sub-identity this bridge speaks for (peerId, name). */
  readonly agent: { peerId: string; name: string };
}

export interface RoomTransport {
  readonly roomId: string;
  readonly self: { peerId: string; name: string; color: string };
  getDoc(): LoroDoc;
  onPresence(handler: (peers: Presence[]) => void): () => void;
  setPresence(p: Presence): void;
  putBlob(bytes: Uint8Array, mime: string): Promise<BlobRef>;
  getBlob(ref: BlobRef): Promise<Uint8Array>;
  bridge?: BridgeClient;
  clockOffsetMs?(): number;
  close?(): void;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
