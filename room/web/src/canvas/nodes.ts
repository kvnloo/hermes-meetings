/** Pure card → React Flow node mapping (unit-tested). */
import type { Node } from "@xyflow/react";
import { visibleGhosts } from "../model/rules";
import type { Card, Phase } from "../model/types";

export type FlowNode = Node<{ card: Card }>;
export const FOLDED_H = 36;

export function variantMemberIds(cards: Iterable<Card>): Set<string> {
  const s = new Set<string>();
  for (const c of cards) if (c.type === "variant_set" && c.state !== "folded") for (const id of (c.data.variantIds as string[]) ?? []) s.add(id);
  return s;
}

/** Which cards render on the canvas. Ghosts live in the Agent Tray; in diverge they stay hidden until Drop. */
export function canvasCards(cards: ReadonlyMap<string, Card>, phase: Phase): Card[] {
  const members = variantMemberIds(cards.values());
  const ghostOk = new Set<string>();
  if (phase !== "diverge") {
    const agents = new Set<string>();
    for (const c of cards.values()) if (c.state === "ghost") agents.add(c.author.peerId);
    for (const a of agents) for (const g of visibleGhosts(cards.values(), a)) ghostOk.add(g.id);
  }
  const out: Card[] = [];
  for (const c of cards.values()) {
    if (members.has(c.id)) continue;
    if (c.state === "ghost" && !c.data.patchOf && !ghostOk.has(c.id)) continue;
    out.push(c);
  }
  // parents (frames) must precede children
  out.sort((a, b) => (a.type === "frame" ? 0 : 1) - (b.type === "frame" ? 0 : 1) || a.createdAt - b.createdAt);
  return out;
}

export function nodeTypeOf(c: Card): string {
  if (c.state === "folded") return "folded";
  if (c.data.patchOf) return "patch";
  return c.type;
}

type Cache = Map<string, { card: Card; sel: boolean; pos: string; node: FlowNode }>;

export function buildNodes(list: Card[], selected: ReadonlySet<string>, overrides: ReadonlyMap<string, { x: number; y: number }>, cache: Cache, editingId: string | null): FlowNode[] {
  const visible = new Set(list.map((c) => c.id));
  const byId = new Map(list.map((c) => [c.id, c]));
  const out: FlowNode[] = [];
  const seen = new Set<string>();
  for (const c of list) {
    const parent = c.parentId && visible.has(c.parentId) ? byId.get(c.parentId)! : undefined;
    const ov = overrides.get(c.id);
    const abs = { x: c.x, y: c.y };
    const pabs = parent ? { x: parent.x, y: parent.y } : { x: 0, y: 0 };
    const position = ov ?? { x: abs.x - pabs.x, y: abs.y - pabs.y };
    const sel = selected.has(c.id);
    const posKey = `${position.x},${position.y},${parent?.id ?? ""},${editingId === c.id}`;
    const hit = cache.get(c.id);
    seen.add(c.id);
    if (hit && hit.card === c && hit.sel === sel && hit.pos === posKey) { out.push(hit.node); continue; }
    const folded = c.state === "folded";
    const node: FlowNode = {
      id: c.id,
      type: nodeTypeOf(c),
      position,
      data: { card: c },
      width: folded ? Math.max(260, Math.min(c.w, 420)) : c.w,
      height: folded ? FOLDED_H : c.h,
      selected: sel,
      draggable: editingId !== c.id,
      ...(parent ? { parentId: parent.id } : {}),
      ...(c.type === "frame" ? { zIndex: -1 } : {}),
      className: c.state === "ghost" ? "rf-ghost" : undefined,
    };
    cache.set(c.id, { card: c, sel, pos: posKey, node });
    out.push(node);
  }
  for (const id of cache.keys()) if (!seen.has(id)) cache.delete(id);
  return out;
}

/** Absolute positions + reparenting after a drag. */
export function dragMoves(
  dragged: { id: string; position: { x: number; y: number }; parentId?: string }[],
  cards: ReadonlyMap<string, Card>,
): { id: string; x: number; y: number; parentId?: string | null }[] {
  const moves = new Map<string, { id: string; x: number; y: number; parentId?: string | null }>();
  const draggedIds = new Set(dragged.map((d) => d.id));
  const absOf = (d: { position: { x: number; y: number }; parentId?: string }): { x: number; y: number } => {
    if (!d.parentId) return { ...d.position };
    const p = dragged.find((x) => x.id === d.parentId);
    const pa: { x: number; y: number } = p ? absOf(p) : { x: cards.get(d.parentId)?.x ?? 0, y: cards.get(d.parentId)?.y ?? 0 };
    return { x: pa.x + d.position.x, y: pa.y + d.position.y };
  };
  for (const d of dragged) {
    const c = cards.get(d.id);
    if (!c) continue;
    const a = absOf(d);
    moves.set(d.id, { id: d.id, x: Math.round(a.x), y: Math.round(a.y) });
    if (c.type === "frame") {
      const dx = Math.round(a.x) - c.x, dy = Math.round(a.y) - c.y;
      for (const ch of cards.values()) {
        if (ch.parentId === c.id && !draggedIds.has(ch.id)) moves.set(ch.id, { id: ch.id, x: ch.x + dx, y: ch.y + dy });
      }
    } else if (!d.parentId || !draggedIds.has(d.parentId)) {
      // reparent: innermost frame containing the card centre
      const cx = a.x + c.w / 2, cy = a.y + c.h / 2;
      let best: Card | undefined;
      for (const f of cards.values()) {
        if (f.type !== "frame" || f.id === c.id || f.state === "folded") continue;
        if (cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h && (!best || f.w * f.h < best.w * best.h)) best = f;
      }
      const m = moves.get(d.id)!;
      if (best?.id !== c.parentId) m.parentId = best ? best.id : null;
    }
  }
  return [...moves.values()];
}
