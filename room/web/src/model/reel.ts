/**
 * Reel export: JSON Canvas 1.0 (https://jsoncanvas.org/spec/1.0/) + decisions markdown.
 */
import { receiptLine } from "./rules";
import type { Card, Decision, Edge, Meta } from "./types";

export type JCNode =
  | { id: string; type: "text"; x: number; y: number; width: number; height: number; text: string; color?: string }
  | { id: string; type: "link"; x: number; y: number; width: number; height: number; url: string; color?: string }
  | { id: string; type: "file"; x: number; y: number; width: number; height: number; file: string; color?: string }
  | { id: string; type: "group"; x: number; y: number; width: number; height: number; label?: string; color?: string };
export type JCEdge = { id: string; fromNode: string; toNode: string; label?: string; toEnd?: "none" | "arrow"; color?: string };
export type JSONCanvas = { nodes: JCNode[]; edges: JCEdge[] };

const int = (n: number) => Math.round(n);

function cardText(c: Card): string {
  const d = c.data as Record<string, unknown>;
  switch (c.type) {
    case "sticky": case "text": case "decision": return String(d.text ?? "");
    case "code": return "```" + String(d.lang ?? "") + "\n" + String(d.text ?? "") + "\n```";
    case "artifact": {
      const ch = c.checks ? ` (checks ${c.checks.passed}/${c.checks.total})` : "";
      return `**${String(d.title ?? "artifact")}**${ch}\nbuilt on ${String(d.machine ?? "?")}`;
    }
    case "variant_set": return `**${String(d.prompt ?? "variants")}**`;
    case "receipt": return `Receipt: ${String(d.summary ?? "")} (ran on ${String(d.ranOn ?? "?")}, ${String(d.durationMs ?? "?")} ms)`;
    case "poll": return `**Poll:** ${String(d.question ?? "")}\n` + ((d.options as string[]) ?? []).map((o) => `- ${o}`).join("\n");
    case "echo": return `Heard: "${String(d.heard ?? "")}" → ${String(d.intent ?? "")}`;
    case "stroke": return "(drawing)";
    case "image": return `Image ${(d.blob as { sha256?: string })?.sha256?.slice(0, 12) ?? ""}${d.alt ? `: ${String(d.alt)}` : ""}`;
    case "video": return typeof d.src === "string" ? String(d.src) : "(video)";
    default: return receiptLine(c);
  }
}

/** Ghost cards are not exported (they were never revealed). Folded cards export as one line. */
export function toJSONCanvas(cards: Iterable<Card>, edges: Edge[]): JSONCanvas {
  const list = [...cards].filter((c) => c.state !== "ghost");
  // groups first so they render beneath (spec: nodes ordered by z-index, ascending)
  list.sort((a, b) => (a.type === "frame" ? 0 : 1) - (b.type === "frame" ? 0 : 1) || a.createdAt - b.createdAt);
  const ids = new Set(list.map((c) => c.id));
  const nodes: JCNode[] = list.map((c) => {
    const base = { id: c.id, x: int(c.x), y: int(c.y), width: Math.max(1, int(c.w)), height: Math.max(1, int(c.h)) };
    const color = typeof (c.data as { color?: unknown }).color === "string" ? { color: (c.data as { color: string }).color } : {};
    if (c.state === "folded") return { ...base, height: 40, type: "text", text: receiptLine(c) };
    if (c.type === "frame") return { ...base, type: "group", label: String((c.data as { title?: string }).title ?? "") || undefined, ...color };
    if (c.type === "link") return { ...base, type: "link", url: String((c.data as { url: string }).url), ...color };
    if (c.type === "video" && typeof (c.data as { src: unknown }).src === "string") return { ...base, type: "link", url: (c.data as { src: string }).src };
    return { ...base, type: "text", text: cardText(c), ...color };
  });
  const jcEdges: JCEdge[] = edges
    .filter((e) => ids.has(e.from) && ids.has(e.to) && e.kind === "link")
    .map((e) => ({ id: e.id, fromNode: e.from, toNode: e.to, toEnd: "arrow" as const, ...(e.label ? { label: e.label } : {}) }));
  return { nodes, edges: jcEdges };
}

export function decisionsMarkdown(meta: Meta, decisions: Decision[], nameOf: (peerId: string) => string = (p) => p): string {
  const lines: string[] = [];
  lines.push(`# ${meta.title ?? "Room"}: decisions`, "");
  if (meta.finishLine) {
    lines.push(`**Finish line:** ${meta.finishLine.question}`, `**Done when:** ${meta.finishLine.doneWhen}`, "");
  }
  if (decisions.length === 0) lines.push("_No decisions logged._");
  for (const d of [...decisions].sort((a, b) => a.at - b.at)) {
    const when = new Date(d.at).toISOString();
    const cards = d.cardIds.length ? ` (cards: ${d.cardIds.join(", ")})` : "";
    lines.push(`- ${when} — **${d.text}** — ${nameOf(d.by)}${cards}`);
  }
  return lines.join("\n") + "\n";
}
