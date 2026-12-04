import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Room } from "../model/room";
import type { RoomTransport } from "../model/transport";
import type { Author, Card, Meta, Presence } from "../model/types";

export type Toast = { id: number; text: string; kind?: "info" | "error" };

export type RoomCtx = {
  room: Room;
  transport: RoomTransport;
  me: Author & { color: string };
  agent?: Author;
  presences: Presence[];
  toast: (text: string, kind?: Toast["kind"]) => void;
  /** ids this tab has open (full-screen artifact etc.), merged into presence.selection */
  setOpen: (id: string, open: boolean) => void;
  focusCard: (id: string) => void;
  registerFocus: (fn: (id: string) => void) => void;
  publish: (p: { selection: string[]; cursor: { x: number; y: number } | null; viewport: { x: number; y: number; zoom: number } }) => void;
  undo: (redo: boolean) => void;
  /** pending end-of-speech timestamps per echo card (local, not in doc) */
  eos: Map<string, number>;
};

export const Ctx = createContext<RoomCtx | null>(null);
export function useRoom(): RoomCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("no room context");
  return c;
}

/** Version counter bumped on any card change; components read room.cards(). */
export function useCardsVersion(room: Room): number {
  const ver = useRef(0);
  const sub = useMemo(() => (cb: () => void) => room.subscribe((s) => { if (s) { ver.current++; cb(); } }), [room]);
  return useSyncExternalStore(sub, () => ver.current);
}

export function useCard(id: string | undefined): Card | undefined {
  const { room } = useRoom();
  const sub = useMemo(() => (cb: () => void) => room.subscribe((s) => { if (!s || (id && s.has(id))) cb(); }), [room, id]);
  return useSyncExternalStore(sub, () => (id ? room.card(id) : undefined));
}

export function useMeta(room: Room): Meta {
  const [meta, setMeta] = useState<Meta>(() => room.meta());
  useEffect(() => room.subscribe((s) => { if (!s) setMeta(room.meta()); }), [room]);
  return meta;
}

export function useDocLists(room: Room) {
  const [v, setV] = useState(0);
  useEffect(() => room.subscribe((s) => { if (!s) setV((x) => x + 1); }), [room]);
  return useMemo(() => ({ decisions: room.decisions(), edges: room.edges() }), [room, v]);
}

export function useBlobUrl(ref: { sha256: string; mime: string } | undefined | null): string | null {
  const { transport } = useRoom();
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!ref?.sha256) { setUrl(null); return; }
    let u: string | null = null;
    let dead = false;
    transport.getBlob(ref as never).then((bytes) => {
      if (dead) return;
      u = URL.createObjectURL(new Blob([bytes as BlobPart], { type: ref.mime }));
      setUrl(u);
    }).catch(() => setUrl(null));
    return () => { dead = true; if (u) URL.revokeObjectURL(u); };
  }, [ref?.sha256, ref?.mime, transport]);
  return url;
}

const textCache = new Map<string, string>();
export function useBlobText(ref: { sha256: string } | undefined | null): string | null {
  const { transport } = useRoom();
  const [text, setText] = useState<string | null>(() => (ref ? textCache.get(ref.sha256) ?? null : null));
  useEffect(() => {
    if (!ref?.sha256) { setText(null); return; }
    const hit = textCache.get(ref.sha256);
    if (hit !== undefined) { setText(hit); return; }
    let dead = false;
    transport.getBlob(ref as never).then((b) => {
      const s = new TextDecoder().decode(b);
      textCache.set(ref.sha256, s);
      if (!dead) setText(s);
    }).catch(() => {});
    return () => { dead = true; };
  }, [ref?.sha256, transport]);
  return text;
}

export function timeAgo(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function tryRule<T>(ctx: Pick<RoomCtx, "toast">, fn: () => T): T | undefined {
  try { return fn(); } catch (e) { ctx.toast((e as Error).message, "error"); return undefined; }
}
