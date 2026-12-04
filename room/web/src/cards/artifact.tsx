import { useViewportStore, type ViewportStore } from "@xyflow/react";
import { memo, useEffect, useState } from "react";
import { timeAgo, tryRule, useBlobText, useBlobUrl, useRoom } from "../app/ctx";
import { ui } from "../app/ui";
import { checksLabel, isDone } from "../model/rules";
import type { ArtifactData, Card } from "../model/types";
import type { CardNodeProps } from "./basic";
import { CardShell } from "./shell";

/** The only sandbox we ever give artifacts. Never add allow-same-origin. */
export const ARTIFACT_SANDBOX = "allow-scripts";

/** True while the card's rect intersects the React Flow viewport. */
export function useInViewport(card: Card, margin = 0): boolean {
  return useViewportStore((s: ViewportStore) => {
    const [tx, ty, z] = s.transform;
    const x0 = card.x * z + tx, y0 = card.y * z + ty;
    const x1 = x0 + card.w * z, y1 = y0 + card.h * z;
    return x1 >= -margin && y1 >= -margin && x0 <= s.width + margin && y0 <= s.height + margin;
  });
}

export function ArtifactFrame({ data, title, full }: { data: ArtifactData; title: string; full?: boolean }) {
  const html = useBlobText(data.bundle);
  if (html === null) return <div className="placeholder">loading bundle…</div>;
  return (
    <iframe
      className={`artifact-frame nodrag nowheel ${full ? "full" : ""}`}
      title={title}
      sandbox={ARTIFACT_SANDBOX}
      referrerPolicy="no-referrer"
      srcDoc={html}
    />
  );
}

function Snapshot({ data }: { data: ArtifactData }) {
  const url = useBlobUrl(data.snapshot);
  if (!data.snapshot) return <div className="artifact-snapshot placeholder" data-snapshot="none">{data.title}<br /><small>off-screen · no snapshot</small></div>;
  return url ? <img className="artifact-snapshot" data-snapshot="img" src={url} alt={`${data.title} snapshot`} draggable={false} /> : <div className="artifact-snapshot placeholder">snapshot…</div>;
}

export const ArtifactNode = memo(function ArtifactNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  const ctx = useRoom();
  const d = c.data as ArtifactData;
  const live = useInViewport(c);
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 30000); return () => clearInterval(t); }, []);
  const owner = c.author.kind === "agent" ? (c.author.ownerPeerId ? nameOf(ctx.presences, c.author.ownerPeerId) ?? c.author.name : c.author.name) : c.author.name;
  const done = isDone(c.checks);
  const fork = () => tryRule(ctx, () => ctx.room.create(ctx.me, {
    type: "artifact", x: c.x + 40, y: c.y + c.h + 40, w: c.w, h: c.h,
    // checks are not inherited: a fork must be measured again
    data: { ...d, title: `${d.title} (fork)` },
  }));
  return (
    <CardShell card={c} selected={selected} header={
      <div className="card-head artifact-head">
        <span className="title" title={d.title}>{d.title}</span>
        <span className="owner">{owner}</span>
        <span className="machine">{d.machine}</span>
        <span className="ago">{d.builtAt ? timeAgo(d.builtAt) : ""}</span>
        <span className={`checks ${done ? "done" : ""}`} data-testid="checks">{checksLabel(c.checks)}</span>
        <span className="actions">
          <button className="nodrag" onClick={() => { ui.set({ fullId: c.id }); ctx.setOpen(c.id, true); }}>Open full</button>
          <button className="nodrag" onClick={fork}>Fork</button>
          <button className="nodrag" title="Promote is a stub in v0" onClick={() => ctx.toast("Promote: not wired in v0 (stub)")}>Promote</button>
        </span>
      </div>}>
      <div className="artifact-body" data-live={live ? "1" : "0"}>
        {live ? <ArtifactFrame data={d} title={d.title} /> : <Snapshot data={d} />}
      </div>
    </CardShell>
  );
});

function nameOf(ps: { peerId: string; name: string }[], id: string) {
  return ps.find((p) => p.peerId === id)?.name;
}
