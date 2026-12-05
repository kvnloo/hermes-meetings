import type { NodeProps } from "@xyflow/react";
import { getStroke } from "perfect-freehand";
import { memo, useEffect, useRef } from "react";
import { tryRule, useBlobUrl, useRoom } from "../app/ctx";
import { ui, useUi } from "../app/ui";
import { receiptLine } from "../model/rules";
import type { Card, CodeData, ImageData, LinkData, PollData, ReceiptData, StickyData, StrokeData } from "../model/types";
import { safeUrl, youtubeId } from "../model/playback";
import { AuthorBadge, CardShell } from "./shell";

export type CardNodeData = { card: Card };
export type CardNodeProps = NodeProps & { data: CardNodeData };

function EditableText({ card, field = "text", multiline = true, placeholder }: { card: Card; field?: string; multiline?: boolean; placeholder?: string }) {
  const ctx = useRoom();
  const editing = useUi((s) => s.editingId === card.id);
  const ref = useRef<HTMLTextAreaElement>(null);
  const value = String((card.data as Record<string, unknown>)[field] ?? "");
  useEffect(() => {
    if (editing && ref.current) {
      ref.current.focus();
      const n = ref.current.value.length;
      ref.current.setSelectionRange(n, n);
    }
  }, [editing]);
  const commit = (v: string) => {
    if (v !== value) tryRule(ctx, () => ctx.room.update(ctx.me, card.id, { data: { [field]: v } }));
  };
  if (!editing) {
    return (
      <div className="text-view" onDoubleClick={() => ui.set({ editingId: card.id })}>
        {value || <span className="placeholder">{placeholder ?? "double-click to edit"}</span>}
      </div>
    );
  }
  return (
    <textarea
      ref={ref}
      className="text-edit nodrag nowheel"
      defaultValue={value}
      rows={multiline ? undefined : 1}
      onBlur={(e) => { commit(e.currentTarget.value); ui.set({ editingId: null }); }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey || !multiline))) e.currentTarget.blur();
      }}
    />
  );
}

export const StickyNode = memo(function StickyNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  const d = c.data as StickyData;
  return (
    <CardShell card={c} selected={selected} style={{ background: d.color ?? (c.type === "sticky" ? "#fff3a6" : "transparent") }}>
      {c.author.kind === "agent" && <AuthorBadge card={c} />}
      <EditableText card={c} />
    </CardShell>
  );
});

export const FrameNode = memo(function FrameNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  return (
    <CardShell card={c} selected={selected}>
      <div className="frame-title"><EditableText card={c} field="title" multiline={false} placeholder="Frame" /></div>
    </CardShell>
  );
});

export function strokePath(points: [number, number, number][], size: number): string {
  const outline = getStroke(points, { size, thinning: 0.6, smoothing: 0.5, streamline: 0.5, simulatePressure: points.every((p) => p[2] === 0.5) });
  if (!outline.length) return "";
  const d = outline.reduce<(string | number)[]>((acc, [x0, y0], i, arr) => {
    const [x1, y1] = arr[(i + 1) % arr.length];
    acc.push(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
    return acc;
  }, ["M", ...outline[0], "Q"]);
  return d.join(" ") + " Z";
}

export const StrokeNode = memo(function StrokeNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  const d = c.data as StrokeData;
  return (
    <div className={`card card-stroke ${selected ? "selected" : ""}`} data-card-id={c.id} data-card-type="stroke" data-state={c.state}>
      <svg width={c.w} height={c.h}><path d={strokePath(d.points ?? [], d.size ?? 6)} fill={d.color ?? "#222"} /></svg>
    </div>
  );
});

export const ImageNode = memo(function ImageNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  const d = c.data as ImageData;
  const url = useBlobUrl(d.blob);
  return (
    <CardShell card={c} selected={selected}>
      {url ? <img src={url} alt={d.alt ?? ""} draggable={false} /> : <div className="placeholder">loading image…</div>}
    </CardShell>
  );
});

export const LinkNode = memo(function LinkNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  const ctx = useRoom();
  const d = c.data as LinkData;
  const href = safeUrl(d.url);
  const yt = href ? youtubeId(href) : null;
  const watch = () => tryRule(ctx, () => ctx.room.create(ctx.me, {
    type: "video", x: c.x + c.w + 30, y: c.y,
    data: { src: href, playback: { playing: false, positionSec: 0, rate: 1, setAt: Date.now(), setBy: ctx.me.peerId } },
  }));
  return (
    <CardShell card={c} selected={selected} header={
      <div className="card-head">
        {href ? <a href={href} target="_blank" rel="noopener noreferrer" className="nodrag">{d.title ?? href}</a> : <span title="blocked: not an http(s) URL">{d.title ?? String(d.url)}</span>}
        {yt && <button className="nodrag" onClick={watch}>Watch together</button>}
      </div>}>
      {yt ? (
        <iframe className="nodrag" title={d.title ?? "YouTube"} src={`https://www.youtube-nocookie.com/embed/${encodeURIComponent(yt)}`}
          allow="encrypted-media; picture-in-picture" referrerPolicy="strict-origin-when-cross-origin" />
      ) : <div className="link-url">{d.url}</div>}
    </CardShell>
  );
});

/** Minimal line diff (LCS) for code cards with diffBase. */
export function lineDiff(a: string, b: string): { op: " " | "-" | "+"; line: string }[] {
  const A = a.split("\n"), B = b.split("\n");
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: { op: " " | "-" | "+"; line: string }[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ op: " ", line: A[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ op: "-", line: A[i++] });
    else out.push({ op: "+", line: B[j++] });
  }
  while (i < n) out.push({ op: "-", line: A[i++] });
  while (j < m) out.push({ op: "+", line: B[j++] });
  return out;
}

export const CodeNode = memo(function CodeNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  const d = c.data as CodeData;
  const editing = useUi((s) => s.editingId === c.id);
  return (
    <CardShell card={c} selected={selected} header={<div className="card-head"><span className="lang">{d.lang}</span><AuthorBadge card={c} /></div>}>
      {d.diffBase !== undefined && !editing ? (
        <pre className="code diff nowheel" onDoubleClick={() => ui.set({ editingId: c.id })}>
          {lineDiff(d.diffBase, d.text).map((l, i) => <div key={i} className={`diff-${l.op === "+" ? "add" : l.op === "-" ? "del" : "ctx"}`}>{l.op} {l.line}</div>)}
        </pre>
      ) : <div className="code nowheel"><EditableText card={c} /></div>}
    </CardShell>
  );
});

export const ReceiptNode = memo(function ReceiptNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  const ctx = useRoom();
  const d = c.data as ReceiptData;
  const src = ctx.room.card(d.sourceCardId);
  return (
    <CardShell card={c} selected={selected}>
      <div className="receipt-line">
        <span>🧾 {d.summary} · {d.ranOn} · {Math.round(d.durationMs)} ms{d.sha256 ? ` · ${d.sha256.slice(0, 8)}` : ""}</span>
        <button className="nodrag" disabled={!src} onClick={() => ctx.focusCard(d.sourceCardId)}
          title={src && src.rev !== d.revision ? `card is now rev ${src.rev}; receipt is rev ${d.revision}` : "reopen exact revision"}>
          reopen r{d.revision}{src && src.rev !== d.revision ? ` (now r${src.rev})` : ""}
        </button>
      </div>
    </CardShell>
  );
});

export const FoldedNode = memo(function FoldedNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  const ctx = useRoom();
  return (
    <div className={`card card-folded ${selected ? "selected" : ""}`} data-card-id={c.id} data-card-type={c.type} data-state="folded">
      <span className="receipt-line">↳ {receiptLine(c)}</span>
      <button className="nodrag" onClick={() => tryRule(ctx, () => ctx.room.unfold(ctx.me, c.id))}>reopen</button>
    </div>
  );
});

export const PollNode = memo(function PollNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  const ctx = useRoom();
  const d = c.data as PollData;
  const votes = d.votes ?? {};
  const counts = (d.options ?? []).map((_, i) => Object.values(votes).filter((v) => v === i).length);
  const mine = votes[ctx.me.peerId];
  return (
    <CardShell card={c} selected={selected} header={<div className="card-head"><b>Poll</b> {d.question}</div>}>
      <ul className="poll">
        {(d.options ?? []).map((o, i) => (
          <li key={i}><button className={`nodrag ${mine === i ? "on" : ""}`} onClick={() => tryRule(ctx, () => ctx.room.vote(ctx.me, c.id, i))}>{o}</button> <span className="count">{counts[i]}</span></li>
        ))}
      </ul>
    </CardShell>
  );
});

export const DecisionNode = memo(function DecisionNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  return (
    <CardShell card={c} selected={selected} header={<div className="card-head"><b>Decision</b></div>}>
      <EditableText card={c} />
    </CardShell>
  );
});
