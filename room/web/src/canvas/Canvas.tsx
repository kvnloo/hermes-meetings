import {
  Background, MiniMap, ReactFlow, SelectionMode, useReactFlow, ViewportPortal,
  type Edge as RFEdge, type NodeChangeset, type OnNodeDrag,
} from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tryRule, useCardsVersion, useDocLists, useMeta, useRoom } from "../app/ctx";
import { ui, useUi } from "../app/ui";
import { nodeTypes } from "../cards";
import { strokePath } from "../cards/basic";
import type { Card } from "../model/types";
import { buildNodes, canvasCards, dragMoves, type FlowNode } from "./nodes";

export type CanvasApi = {
  createAt: (type: Card["type"], data: Record<string, unknown>, at?: { x: number; y: number }, extra?: Partial<Card>) => Card | undefined;
  center: () => { x: number; y: number };
  selection: () => string[];
};

const isTyping = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
};

export function Canvas({ apiRef, cull: cullProp }: { apiRef: React.MutableRefObject<CanvasApi | null>; cull: boolean | null }) {
  const ctx = useRoom();
  const { room, me } = ctx;
  const ver = useCardsVersion(room);
  const meta = useMeta(room);
  const phase = meta.phase ?? "diverge";
  const { edges: docEdges } = useDocLists(room);
  const rf = useReactFlow();
  const tool = useUi((s) => s.tool);
  const editingId = useUi((s) => s.editingId);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [overrides, setOverrides] = useState<Map<string, { x: number; y: number }>>(new Map());
  const cache = useRef(new Map());
  const cursor = useRef<{ x: number; y: number } | null>(null);
  const wrap = useRef<HTMLDivElement>(null);

  const list = useMemo(() => canvasCards(room.cards(), phase), [room, ver, phase]);
  const cull = cullProp ?? list.length > 400;
  const nodes = useMemo(() => buildNodes(list, selected, overrides, cache.current, editingId), [list, selected, overrides, editingId]);
  const edges = useMemo<RFEdge[]>(() => docEdges.map((e) => ({
    id: e.id, source: e.from, target: e.to, label: e.label,
    className: e.kind === "proposal" ? "edge-proposal" : "edge-link",
    animated: e.kind === "proposal",
  })), [docEdges]);

  // ---------------------------------------------------------------- api for toolbar/keyboard
  const center = useCallback(() => {
    const r = wrap.current?.getBoundingClientRect();
    if (!r) return { x: 0, y: 0 };
    return rf.screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
  }, [rf]);
  const createAt = useCallback<CanvasApi["createAt"]>((type, data, at, extra) => {
    const p = at ?? cursor.current ?? center();
    return tryRule(ctx, () => room.create(me, { type, x: Math.round(p.x), y: Math.round(p.y), data, ...extra }));
  }, [ctx, room, me, center]);
  useEffect(() => { apiRef.current = { createAt, center, selection: () => [...selected] }; }, [apiRef, createAt, center, selected]);

  // drop selection entries for cards that vanished
  useEffect(() => {
    let changed = false;
    const next = new Set<string>();
    for (const id of selected) if (room.card(id)) next.add(id); else changed = true;
    if (changed) setSelected(next);
  }, [ver]);

  // ---------------------------------------------------------------- presence (selection, cursor, viewport)
  const pub = useRef<() => void>(() => {});
  pub.current = () => ctx.publish({ selection: [...selected, ...(editingId ? [editingId] : [])], cursor: cursor.current, viewport: rf.getViewport() });
  useEffect(() => { pub.current(); }, [selected, editingId]);
  const lastCursorPub = useRef(0);
  const pubCursor = () => {
    const t = performance.now();
    if (t - lastCursorPub.current > 60) { lastCursorPub.current = t; pub.current(); }
  };

  // ---------------------------------------------------------------- React Flow handlers
  const onNodesChange = useCallback((changes: NodeChangeset<FlowNode>) => {
    let sel: Set<string> | null = null;
    let ov: Map<string, { x: number; y: number }> | null = null;
    for (const ch of changes) {
      if (ch.type === "select") {
        sel ??= new Set(selected);
        if (ch.selected) sel.add(ch.id); else sel.delete(ch.id);
      } else if (ch.type === "position" && ch.position) {
        ov ??= new Map(overrides);
        ov.set(ch.id, ch.position);
      }
    }
    if (sel) setSelected(sel);
    if (ov) setOverrides(ov);
  }, [selected, overrides]);

  const onNodeDragStop = useCallback<OnNodeDrag<FlowNode>>((_e, _n, dragged) => {
    const moves = dragMoves(dragged.map((d) => ({ id: d.id, position: d.position, parentId: d.parentId })), room.cards());
    tryRule(ctx, () => room.move(me, moves));
    setOverrides(new Map());
  }, [ctx, room, me]);

  const onSelectionEnd = useCallback(() => {
    // lasso finished: open the instruction box if anything is selected
    const ids = rf.getNodes().filter((n) => n.selected).map((n) => n.id);
    if (ids.length) openInstruction(ids);
  }, [rf]);

  const openInstruction = useCallback((ids: string[], draft?: string) => {
    const cards = ids.map((id) => room.card(id)).filter(Boolean) as Card[];
    if (!cards.length) return;
    const right = Math.max(...cards.map((c) => c.x + c.w));
    const top = Math.min(...cards.map((c) => c.y));
    ui.set({ instruction: { cardIds: cards.map((c) => c.id), revs: Object.fromEntries(cards.map((c) => [c.id, c.rev])), anchor: { x: right + 24, y: top }, draft } });
  }, [room]);

  // ---------------------------------------------------------------- keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target) || ui.get().editingId) return;
      if (e.ctrlKey || e.metaKey) {
        if (e.key.toLowerCase() === "z") { e.preventDefault(); ctx.undo(e.shiftKey); }
        return;
      }
      if (e.altKey) return;
      if (e.key === "Escape") { setSelected(new Set()); ui.set({ instruction: null, tool: "select" }); return; }
      if ((e.key === "Delete" || e.key === "Backspace") && selected.size) {
        e.preventDefault();
        tryRule(ctx, () => room.remove(me, [...selected]));
        setSelected(new Set());
        return;
      }
      if (e.key.length !== 1 || e.key === " ") return;
      e.preventDefault();
      if (selected.size && e.key !== "n" && e.key !== "N") {
        // typing with a selection = instruction for that selection
        openInstruction([...selected], e.key);
        return;
      }
      const text = e.key === "n" || e.key === "N" ? "" : e.key;
      const c = createAt("sticky", { text });
      if (c) { setSelected(new Set([c.id])); ui.set({ editingId: c.id }); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ctx, room, me, selected, createAt, openInstruction]);

  // ---------------------------------------------------------------- focus helper
  useEffect(() => {
    ctx.registerFocus((id: string) => {
      const c = room.card(id);
      if (!c) return;
      // defer: a click inside another card (e.g. receipt "reopen") selects that card first
      requestAnimationFrame(() => setSelected(new Set([id])));
      void rf.fitBounds({ x: c.x, y: c.y, width: c.w, height: c.h }, { padding: 0.5, duration: 250 });
    });
  }, [rf, room, ctx]);

  return (
    <div ref={wrap} className={`canvas tool-${tool}`} data-testid="canvas"
      onPointerMove={(e) => { cursor.current = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }); pubCursor(); }}>
      <ReactFlow<FlowNode>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onNodeDragStop={onNodeDragStop}
        onSelectionEnd={onSelectionEnd}
        onPaneClick={() => { setSelected(new Set()); ui.set({ instruction: null }); }}
        onNodeDoubleClick={(_e, n) => { if (["sticky", "text", "code", "decision"].includes(n.type ?? "")) ui.set({ editingId: n.id }); }}
        onMoveEnd={() => pub.current()}
        selectionOnDrag={tool === "select"}
        selectionMode={SelectionMode.Partial}
        panOnDrag={tool === "hand" ? true : [1, 2]}
        panOnScroll
        zoomOnDoubleClick={false}
        panActivationKeyCode="Space"
        deleteKeyCode={null}
        selectionKeyCode={null}
        multiSelectionKeyCode="Shift"
        minZoom={0.05}
        maxZoom={4}
        onlyRenderVisibleElements={cull}
        proOptions={{ hideAttribution: false }}
        fitView={false}
      >
        <Background gap={24} />
        {!cull && <MiniMap pannable zoomable />}
        <RemoteCursors />
        {tool === "pen" && <PenLayer />}
      </ReactFlow>
    </div>
  );
}

function RemoteCursors() {
  const { presences, me } = useRoom();
  return (
    <ViewportPortal>
      {presences.filter((p) => p.peerId !== me.peerId && p.cursor && p.kind === "human").map((p) => (
        <div key={p.peerId} className="remote-cursor" style={{ transform: `translate(${p.cursor!.x}px, ${p.cursor!.y}px)`, color: p.color }}>
          ▲<span>{p.name}</span>
        </div>
      ))}
    </ViewportPortal>
  );
}

/** Freehand pen: perfect-freehand points in flow coordinates → `stroke` card. */
function PenLayer() {
  const ctx = useRoom();
  const rf = useReactFlow();
  const [pts, setPts] = useState<[number, number, number][]>([]);
  const screen = useRef<[number, number, number][]>([]);
  const flow = useRef<[number, number, number][]>([]);
  const drawing = useRef(false);
  const size = 6;
  const add = (e: React.PointerEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const pr = e.pressure || 0.5;
    screen.current.push([e.clientX - r.left, e.clientY - r.top, pr]);
    const f = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    flow.current.push([f.x, f.y, pr]);
    setPts([...screen.current]);
  };
  const finish = () => {
    if (!drawing.current) return;
    drawing.current = false;
    const p = flow.current;
    if (p.length > 1) {
      const xs = p.map((q) => q[0]), ys = p.map((q) => q[1]);
      const x0 = Math.min(...xs) - size, y0 = Math.min(...ys) - size;
      const w = Math.max(...xs) - x0 + size, h = Math.max(...ys) - y0 + size;
      const rel = p.map(([x, y, pr]) => [Math.round((x - x0) * 10) / 10, Math.round((y - y0) * 10) / 10, pr]);
      tryRule(ctx, () => ctx.room.create(ctx.me, { type: "stroke", x: Math.round(x0), y: Math.round(y0), w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)), data: { points: rel, color: "#1d1d1f", size } }));
    }
    screen.current = []; flow.current = []; setPts([]);
  };
  return (
    <div className="pen-layer" data-testid="pen-layer"
      onPointerDown={(e) => { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); drawing.current = true; add(e); }}
      onPointerMove={(e) => { if (drawing.current) add(e); }}
      onPointerUp={finish} onPointerCancel={finish}>
      <svg width="100%" height="100%"><path d={strokePath(pts, size)} fill="#1d1d1f" /></svg>
    </div>
  );
}
