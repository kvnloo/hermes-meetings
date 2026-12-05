import { ReactFlowProvider, useReactFlow } from "@xyflow/react";
import { UndoManager } from "loro-crdt";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Canvas, type CanvasApi } from "../canvas/Canvas";
import { defaultSize, freeSpot, newId, type Room } from "../model/room";
import type { RoomTransport } from "../model/transport";
import type { AgentToPage, Author, Card, Presence } from "../model/types";
import { BLOB_MAX_BYTES } from "../model/types";
import { sha256Hex } from "../model/transport";
import { Ctx, type RoomCtx, type Toast, useRoom } from "./ctx";
import { AgentTray, addFile, FullArtifact, InstructionBox, Reel, ResumeChip, ToolRail, Toasts, UndoPatchBar } from "./Panels";
import { TopBar } from "./TopBar";
import { ui } from "./ui";

export type AppProps = {
  room: Room;
  transport: RoomTransport;
  me: Author & { color: string };
  agent?: Author;
  /** onlyRenderVisibleElements: null = auto (on above 400 cards) */
  cull: boolean | null;
  test: boolean;
};

export function App(props: AppProps) {
  return (
    <ReactFlowProvider>
      <Inner {...props} />
    </ReactFlowProvider>
  );
}

function b64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function Inner({ room, transport, me, agent, cull, test }: AppProps) {
  const [presences, setPresences] = useState<Presence[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const api = useRef<CanvasApi | null>(null);
  const open = useRef(new Set<string>());
  const last = useRef<{ selection: string[]; cursor: { x: number; y: number } | null; viewport: { x: number; y: number; zoom: number } }>({ selection: [], cursor: null, viewport: { x: 0, y: 0, zoom: 1 } });
  const focusFn = useRef<(id: string) => void>(() => {});
  const eos = useMemo(() => new Map<string, number>(), []);
  const lastEos = useRef<number | null>(null);
  const undoMgr = useMemo(() => new UndoManager(room.doc, { mergeInterval: 500, maxUndoSteps: 200 }), [room]);
  const rf = useReactFlow();

  useEffect(() => transport.onPresence((ps) => setPresences(ps)), [transport]);

  const pushPresence = useCallback(() => {
    const l = last.current;
    transport.setPresence({
      peerId: me.peerId, kind: "human", name: me.name, color: me.color,
      cursor: l.cursor, viewport: l.viewport, selection: [...new Set([...l.selection, ...open.current])],
      headsDown: false,
    });
  }, [transport, me]);
  useEffect(() => { pushPresence(); }, [pushPresence]);

  const toast = useCallback((text: string, kind?: Toast["kind"]) => {
    const id = Math.random();
    setToasts((t) => [...t.slice(-3), { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  }, []);

  const ctx: RoomCtx = useMemo(() => ({
    room, transport, me, agent, presences, toast, eos,
    setOpen: (id, o) => { if (o) open.current.add(id); else open.current.delete(id); pushPresence(); },
    focusCard: (id) => focusFn.current(id),
    registerFocus: (fn) => { focusFn.current = fn; },
    publish: (p) => { last.current = p; pushPresence(); },
    undo: (redo) => { if (redo) undoMgr.redo(); else undoMgr.undo(); },
  }), [room, transport, me, agent, presences, toast, eos, pushPresence, undoMgr]);

  // ---------------------------------------------------------------- echo / point-echo-patch
  const stageEcho = useCallback((heard: string, cardIds: string[], revs: Record<string, number>, intent: string, eosAt: number): Card | undefined => {
    const cards = cardIds.map((id) => room.card(id)).filter(Boolean) as Card[];
    const right = cards.length ? Math.max(...cards.map((c) => c.x + c.w)) : api.current?.center().x ?? 0;
    const bottom = cards.length ? Math.max(...cards.map((c) => c.y + c.h)) : api.current?.center().y ?? 0;
    const rev = cardIds.length === 1 ? revs[cardIds[0]] : revs;
    try {
      // register end-of-speech before the card exists so the first paint can always find it
      const id = newId("ec");
      eos.set(id, eosAt);
      const size = defaultSize("echo");
      const at = freeSpot(room.cards().values(), Math.round(right + 24), Math.round(bottom + 16), size.w, size.h);
      return room.create(me, { id, type: "echo", ...at, data: { heard, target: { cardIds, rev }, intent } });
    } catch (e) { toast((e as Error).message, "error"); return undefined; }
  }, [room, me, eos, toast]);

  const onInstruction = useCallback((text: string, ids: string[], revs: Record<string, number>, eosAt: number) => {
    stageEcho(text, ids, revs, "patch", eosAt);
    const b = transport.bridge;
    if (b) {
      b.send({ v: 0, type: "transcript", speakerPeerId: me.peerId, isOwner: true, text, final: true, ts: eosAt });
      sendContext(ids);
    }
  }, [stageEcho, transport, me]);

  const sendContext = useCallback((ids: string[]) => {
    const b = transport.bridge;
    if (!b) return;
    const vp = rf.getViewport();
    const meta = room.meta();
    b.send({
      v: 0, type: "context",
      selection: ids.map((id) => room.card(id)).filter(Boolean) as Card[],
      viewport: vp,
      offscreen: [...room.cards().values()].filter((c) => !ids.includes(c.id)).slice(0, 200).map((c) => ({ id: c.id, type: c.type, bounds: { x: c.x, y: c.y, w: c.w, h: c.h } })),
      finishLine: meta.finishLine, phase: meta.phase, decisions: room.decisions(),
    });
  }, [transport, rf, room]);

  // ---------------------------------------------------------------- bridge: owner's agent → page
  useEffect(() => {
    const b = transport.bridge;
    if (!b || !agent) return;
    const agentPresence = (status?: Presence["status"]) => transport.setPresence({
      peerId: agent.peerId, kind: "agent", name: agent.name, color: "#7a5af8", ownerPeerId: me.peerId,
      selection: [], headsDown: false, status,
    });
    let lastStatus: Presence["status"] | undefined;
    agentPresence();
    const t = setInterval(() => agentPresence(lastStatus), 1500);
    const off = b.onMessage(async (m: AgentToPage) => {
      try {
        switch (m.type) {
          case "status":
            lastStatus = { text: m.text, ...(m.checks ? { checks: m.checks } : {}) };
            agentPresence(lastStatus);
            break;
          case "echo": {
            const ids = m.target?.cardIds ?? [];
            const revs = typeof m.target?.rev === "number" ? Object.fromEntries(ids.map((id) => [id, m.target.rev as number])) : (m.target?.rev ?? {});
            stageEcho(m.heard, ids, revs as Record<string, number>, m.intent, lastEos.current ?? Date.now());
            break;
          }
          case "propose":
            if (m.patch) {
              const tgt = room.card(m.patch.cardId);
              if (!tgt) throw new Error("patch target missing");
              if (tgt.rev !== m.patch.baseRev) { toast(`agent patch is stale (rev ${m.patch.baseRev} → ${tgt.rev})`, "error"); break; }
              room.proposePatch(agent, m.patch);
            } else if (m.card) {
              const { author: _a, createdAt: _c, rev: _r, ...rest } = m.card;
              void _a; void _c; void _r;
              room.create(agent, { ...rest, state: "ghost" });
            }
            break;
          case "artifact": {
            for (const [sha, b64] of Object.entries(m.blobs ?? {})) {
              const bytes = b64ToBytes(b64);
              if (bytes.byteLength > BLOB_MAX_BYTES) throw new Error("artifact blob over 25 MiB");
              if ((await sha256Hex(bytes)) !== sha) throw new Error("artifact blob hash mismatch");
              const mime = sha === (m.card.data as { snapshot?: { sha256: string } }).snapshot?.sha256 ? "image/png" : "text/html";
              await transport.putBlob(bytes, mime);
            }
            const { author: _a, createdAt: _c, rev: _r, ...rest } = m.card;
            void _a; void _c; void _r;
            room.create(agent, { ...rest, type: "artifact", state: "ghost" });
            break;
          }
          case "run_request":
            ui.set((s) => ({ runRequests: [...s.runRequests, { id: m.id, summary: m.summary, estSec: m.estSec, cardId: m.cardId }] }));
            break;
          case "consent":
            if (!m.granted) toast("agent pairing declined");
            break;
        }
      } catch (e) { toast(`agent: ${(e as Error).message}`, "error"); }
    });
    return () => { off(); clearInterval(t); };
  }, [transport, agent, me, room, stageEcho, toast]);

  // ---------------------------------------------------------------- test hooks
  useEffect(() => {
    if (!test) return;
    (window as unknown as Record<string, unknown>).__room = {
      room, transport, me, agent, bridge: transport.bridge, ui, rf, api, eos,
      transcript: (text: string, final: boolean, ts = Date.now()) => {
        if (final) lastEos.current = ts;
        transport.bridge?.send({ v: 0, type: "transcript", speakerPeerId: me.peerId, isOwner: true, text, final, ts });
      },
    };
  }, [test, room, transport, me, agent, rf, eos]);

  return (
    <Ctx.Provider value={ctx}>
      <div className="app" onDragOver={(e) => e.preventDefault()} onDrop={async (e) => {
        e.preventDefault();
        const f = e.dataTransfer.files?.[0];
        if (f) await addFile(ctx, api, f, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
      }}>
        <TopBar />
        <div className="main">
          <ToolRail api={api} />
          <Canvas apiRef={api} cull={cull} />
          <AgentTray />
        </div>
        <ResumeChip />
        <InstructionBox onSubmit={onInstruction} />
        <UndoPatchBar />
        <Reel />
        <FullArtifact />
        <Toasts toasts={toasts} />
      </div>
    </Ctx.Provider>
  );
}

export { useRoom };
