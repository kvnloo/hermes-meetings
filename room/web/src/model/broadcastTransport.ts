/**
 * Two-tab RoomTransport over BroadcastChannel (same origin, same browser).
 * For local multiplayer tests only; lane L2 ships the real P2P transport.
 *
 * Wire messages on channel `hermes-room:<roomId>`:
 *   {t:"hello", from}                 joiner asks for state
 *   {t:"snap", from, to, bytes}       full snapshot reply
 *   {t:"doc", from, bytes}            incremental Loro update
 *   {t:"presence", from, p}           presence (heartbeat 1 s, expiry 4 s)
 *   {t:"bye", from, ids}              tab closing
 *   {t:"blob?", from, sha}            blob request
 *   {t:"blob", from, sha, mime, bytes} blob reply (hash verified on receipt)
 */
import { LoroDoc } from "loro-crdt";
import type { BridgeClient, RoomTransport } from "./transport";
import { sha256Hex } from "./transport";
import type { BlobRef, Presence } from "./types";
import { BLOB_MAX_BYTES } from "./types";

type Msg =
  | { t: "hello"; from: string }
  | { t: "snap"; from: string; to: string; bytes: Uint8Array }
  | { t: "doc"; from: string; bytes: Uint8Array }
  | { t: "presence"; from: string; p: Presence }
  | { t: "bye"; from: string; ids: string[] }
  | { t: "blob?"; from: string; sha: string }
  | { t: "blob"; from: string; sha: string; bytes: Uint8Array };

const PRESENCE_TTL_MS = 4000;

export function createBroadcastTransport(opts: {
  roomId: string;
  self: { peerId: string; name: string; color: string };
  bridge?: BridgeClient;
  channelFactory?: (name: string) => BroadcastChannel;
}): RoomTransport {
  const tabId = `${opts.self.peerId}:${Math.random().toString(36).slice(2, 8)}`;
  const ch = (opts.channelFactory ?? ((n) => new BroadcastChannel(n)))(`hermes-room:${opts.roomId}`);
  const doc = new LoroDoc();
  const presence = new Map<string, { p: Presence; seen: number; local: boolean }>();
  const listeners = new Set<(p: Presence[]) => void>();
  const blobs = new Map<string, Uint8Array>();
  const waiting = new Map<string, ((b: Uint8Array) => void)[]>();
  const post = (m: Msg) => ch.postMessage(m);

  const emitPresence = () => {
    const all = [...presence.values()].map((v) => v.p);
    for (const l of listeners) l(all);
  };

  const unsubLocal = doc.subscribeLocalUpdates((bytes) => post({ t: "doc", from: tabId, bytes }));

  ch.onmessage = async (ev: MessageEvent<Msg>) => {
    const m = ev.data;
    if (!m || m.from === tabId) return;
    switch (m.t) {
      case "hello":
        post({ t: "snap", from: tabId, to: m.from, bytes: doc.export({ mode: "snapshot" }) });
        for (const v of presence.values()) if (v.local) post({ t: "presence", from: tabId, p: v.p });
        break;
      case "snap":
        if (m.to === tabId) doc.import(m.bytes);
        break;
      case "doc":
        doc.import(m.bytes);
        break;
      case "presence":
        presence.set(m.p.peerId, { p: m.p, seen: Date.now(), local: false });
        emitPresence();
        break;
      case "bye":
        for (const id of m.ids) presence.delete(id);
        emitPresence();
        break;
      case "blob?": {
        const b = blobs.get(m.sha);
        if (b) post({ t: "blob", from: tabId, sha: m.sha, bytes: b });
        break;
      }
      case "blob": {
        if (blobs.has(m.sha)) break;
        if ((await sha256Hex(m.bytes)) !== m.sha) break; // untrusted: verify
        blobs.set(m.sha, m.bytes);
        for (const r of waiting.get(m.sha) ?? []) r(m.bytes);
        waiting.delete(m.sha);
        break;
      }
    }
  };
  post({ t: "hello", from: tabId });

  const hb = setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const [id, v] of presence) {
      if (v.local) post({ t: "presence", from: tabId, p: v.p });
      else if (now - v.seen > PRESENCE_TTL_MS) { presence.delete(id); changed = true; }
    }
    if (changed) emitPresence();
  }, 1000);

  const close = () => {
    clearInterval(hb);
    unsubLocal();
    post({ t: "bye", from: tabId, ids: [...presence.values()].filter((v) => v.local).map((v) => v.p.peerId) });
    ch.close();
  };
  if (typeof window !== "undefined") window.addEventListener("pagehide", close, { once: true });

  return {
    roomId: opts.roomId,
    self: opts.self,
    bridge: opts.bridge,
    getDoc: () => doc,
    onPresence(h) {
      listeners.add(h);
      h([...presence.values()].map((v) => v.p));
      return () => listeners.delete(h);
    },
    setPresence(p) {
      presence.set(p.peerId, { p, seen: Date.now(), local: true });
      post({ t: "presence", from: tabId, p });
      emitPresence();
    },
    async putBlob(bytes, mime): Promise<BlobRef> {
      if (bytes.byteLength > BLOB_MAX_BYTES) throw new Error("blob exceeds 25 MiB; use a link card");
      const sha256 = await sha256Hex(bytes);
      blobs.set(sha256, bytes);
      return { sha256, size: bytes.byteLength, mime };
    },
    getBlob(ref) {
      const b = blobs.get(ref.sha256);
      if (b) return Promise.resolve(b);
      return new Promise((resolve, reject) => {
        const list = waiting.get(ref.sha256) ?? [];
        list.push(resolve);
        waiting.set(ref.sha256, list);
        post({ t: "blob?", from: tabId, sha: ref.sha256 });
        setTimeout(() => reject(new Error(`blob ${ref.sha256} not found`)), 10000);
      });
    },
    clockOffsetMs: () => 0,
    close,
  };
}
