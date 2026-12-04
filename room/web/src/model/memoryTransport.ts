/**
 * In-memory RoomTransport. A `MemoryHub` links any number of transports in one
 * JS realm (unit tests, single-tab dev). Updates are delivered synchronously.
 */
import { LoroDoc } from "loro-crdt";
import type { BridgeClient, RoomTransport } from "./transport";
import { sha256Hex } from "./transport";
import type { BlobRef, Presence } from "./types";
import { BLOB_MAX_BYTES } from "./types";

export class MemoryHub {
  docs = new Set<LoroDoc>();
  presence = new Map<string, Presence>();
  blobs = new Map<string, Uint8Array>();
  presenceListeners = new Set<(p: Presence[]) => void>();

  connect(self: { peerId: string; name: string; color?: string }, opts: { roomId?: string; bridge?: BridgeClient } = {}): RoomTransport {
    const doc = new LoroDoc();
    // join: take the current state from any existing peer
    for (const other of this.docs) { doc.import(other.export({ mode: "snapshot" })); break; }
    this.docs.add(doc);
    const unsub = doc.subscribeLocalUpdates((u) => {
      for (const other of this.docs) if (other !== doc) other.import(u);
    });
    const hub = this;
    const myIds = new Set<string>();
    return {
      roomId: opts.roomId ?? "memory",
      self: { peerId: self.peerId, name: self.name, color: self.color ?? "#888" },
      bridge: opts.bridge,
      getDoc: () => doc,
      onPresence(h) {
        hub.presenceListeners.add(h);
        h([...hub.presence.values()]);
        return () => hub.presenceListeners.delete(h);
      },
      setPresence(p) {
        myIds.add(p.peerId);
        hub.presence.set(p.peerId, p);
        const all = [...hub.presence.values()];
        for (const l of hub.presenceListeners) l(all);
      },
      async putBlob(bytes, mime): Promise<BlobRef> {
        if (bytes.byteLength > BLOB_MAX_BYTES) throw new Error("blob exceeds 25 MiB; use a link card");
        const sha256 = await sha256Hex(bytes);
        hub.blobs.set(sha256, bytes);
        return { sha256, size: bytes.byteLength, mime };
      },
      async getBlob(ref) {
        const b = hub.blobs.get(ref.sha256);
        if (!b) throw new Error(`blob ${ref.sha256} not found`);
        return b;
      },
      clockOffsetMs: () => 0,
      close() {
        unsub();
        hub.docs.delete(doc);
        for (const id of myIds) hub.presence.delete(id);
        const all = [...hub.presence.values()];
        for (const l of hub.presenceListeners) l(all);
      },
    };
  }
}
