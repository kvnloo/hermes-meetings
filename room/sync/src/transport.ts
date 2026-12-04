/**
 * RoomTransport: what the Room page (L1, room/web) needs from sync.
 *
 * room/web/src/model/transport.ts did not exist on `room/contract` when L2 was
 * built, so the interface is defined here (as the lane brief specifies). If L1
 * lands its own copy it should be structurally identical; `RoomSession`
 * implements this.
 */
import type { LoroDoc } from 'loro-crdt'
import type { BlobRef, Presence } from './model'

export type RoomStatus = {
  roomId: string
  peerId: string
  isHost: boolean
  /** true when the host is not connected (and we are not the host): the doc is detached and edits throw. */
  readOnly: boolean
  hostPresent: boolean
  hostPeerId: string | null
  /** verified peers currently connected (excluding self) */
  peers: number
  /** a host snapshot has been received (or we are the host) */
  synced: boolean
}

export interface RoomTransport {
  /** The one LoroDoc for this room. Same instance for the whole session. Call `doc.commit()` after edits. */
  getDoc(): LoroDoc
  /** Presence of everyone else (not in the doc). Called with the full list on every change. */
  onPresence(cb: (others: Presence[]) => void): () => void
  /** Merge into and broadcast our presence. */
  setPresence(p: Partial<Presence>): void
  /** Store locally (content-addressed) and make available to peers. Max 25 MiB. */
  putBlob(bytes: Uint8Array, mime: string): Promise<BlobRef>
  /** Local copy or fetched from peers (64 KiB chunks, resumable, sha256-verified). */
  getBlob(ref: BlobRef): Promise<Uint8Array>
  readonly isHost: boolean
  readonly readOnly: boolean
  onStatus(cb: (s: RoomStatus) => void): () => void
}
