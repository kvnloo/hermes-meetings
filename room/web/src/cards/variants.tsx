import { memo, useState } from "react";
import { tryRule, useCard, useRoom } from "../app/ctx";
import { checksLabel } from "../model/rules";
import type { ArtifactData, Card, Mark, VariantSetData } from "../model/types";
import { ArtifactFrame, useInViewport } from "./artifact";
import type { CardNodeProps } from "./basic";
import { AuthorBadge, CardShell } from "./shell";

const LETTERS = ["A", "B", "C"];

function VariantBody({ v, setCard }: { v: Card; setCard: Card }) {
  const live = useInViewport(setCard);
  const d = v.data as Record<string, unknown>;
  if (v.type === "artifact") {
    return (
      <div className="variant-body">
        <div className="checks">{checksLabel(v.checks)}</div>
        {live ? <ArtifactFrame data={d as ArtifactData} title={String(d.title)} /> : <div className="placeholder">{String(d.title)}</div>}
      </div>
    );
  }
  return <div className="variant-body text-view">{String(d.text ?? d.title ?? d.prompt ?? v.type)}</div>;
}

function Variant({ id, idx, set, marks, picked, onPick }: {
  id: string; idx: number; set: Card; marks: VariantSetData["marks"]; picked: boolean; onPick: () => void;
}) {
  const ctx = useRoom();
  const v = useCard(id);
  const mine = marks?.[ctx.me.peerId]?.[id];
  const others = Object.entries(marks ?? {}).filter(([p]) => p !== ctx.me.peerId).map(([p, m]) => [p, m[id]] as const).filter(([, m]) => m !== undefined);
  const name = (p: string) => ctx.presences.find((x) => x.peerId === p)?.name ?? p.slice(0, 6);
  const mark = (m: Mark) => tryRule(ctx, () => ctx.room.setMark(ctx.me, set.id, id, m));
  return (
    <div className="variant" data-variant={LETTERS[idx]} data-variant-id={id}>
      <div className="variant-head">
        <label className="nodrag"><input type="checkbox" checked={picked} onChange={onPick} /> <b>{LETTERS[idx]}</b></label>
        <button className="assumption linklike" title="the one assumption this variant changes (click to edit)" onClick={() => {
          if (!v) return;
          const a = prompt(`Assumption ${LETTERS[idx]} changes`, v.assumption ?? "");
          if (a !== null) tryRule(ctx, () => ctx.room.update(ctx.me, v.id, { assumption: a }));
        }}>{v?.assumption || "(label the assumption)"}</button>
      </div>
      {v ? <VariantBody v={v} setCard={set} /> : <div className="placeholder">missing card {id}</div>}
      <div className="marks nodrag">
        {([-1, 0, 1] as Mark[]).map((m) => (
          <button key={m} className={mine === m ? "on" : ""} aria-pressed={mine === m} data-mark={m} onClick={() => mark(m)}>
            {m === -1 ? "−1" : m === 0 ? "0" : "+1"}
          </button>
        ))}
        <span className="other-marks">{others.map(([p, m]) => <span key={p} className="mark-chip">{name(p)} {m! > 0 ? "+1" : m}</span>)}</span>
      </div>
    </div>
  );
}

export const VariantSetNode = memo(function VariantSetNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  const ctx = useRoom();
  const d = c.data as VariantSetData;
  const [picked, setPicked] = useState<string[]>([]);
  const ids = (d.variantIds ?? []).slice(0, 3);
  const markedAll = ids.every((id) => d.marks?.[ctx.me.peerId]?.[id] !== undefined);
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id].slice(-2)));
  const cross = () => {
    const [a, b] = picked;
    const la = LETTERS[ids.indexOf(a)], lb = LETTERS[ids.indexOf(b)];
    const msg = { v: 0 as const, type: "propose_request" as const, kind: "cross" as const, cardId: c.id, variantIds: [a, b], prompt: `cross ${la} with ${lb}: ${d.prompt}` };
    if (ctx.transport.bridge) { ctx.transport.bridge.send(msg); ctx.toast(`asked your agent to cross ${la} with ${lb}`); }
    else ctx.toast(`cross ${la} with ${lb}: no agent connected (stub)`);
    (window as unknown as { __lastCross?: unknown }).__lastCross = msg;
  };
  const pl = picked.map((p) => LETTERS[ids.indexOf(p)]).sort();
  return (
    <CardShell card={c} selected={selected} header={
      <div className="card-head"><b>Variants</b> <span className="prompt">{d.prompt}</span> <AuthorBadge card={c} />
        {!markedAll && <span className="hint">mark all three before refining</span>}
        <button className="nodrag" disabled={picked.length !== 2} onClick={cross} data-testid="cross">
          {picked.length === 2 ? `cross ${pl[0]} with ${pl[1]}` : "cross…"}
        </button>
      </div>}>
      <div className="variants">
        {ids.map((id, i) => <Variant key={id} id={id} idx={i} set={c} marks={d.marks} picked={picked.includes(id)} onPick={() => toggle(id)} />)}
      </div>
    </CardShell>
  );
});
