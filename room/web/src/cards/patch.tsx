import { memo } from "react";
import { tryRule, useCard, useRoom } from "../app/ctx";
import { ui } from "../app/ui";
import type { PatchOf } from "../model/room";
import type { CardNodeProps } from "./basic";
import { AuthorBadge, CardShell } from "./shell";

/** A staged patch proposal beside its target: preview + Apply / Discard. */
export const PatchNode = memo(function PatchNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  const ctx = useRoom();
  const po = c.data.patchOf as PatchOf;
  const target = useCard(po.cardId);
  const stale = !target || target.rev !== po.baseRev;
  const changed = Object.entries(c.data).filter(([k, v]) => k !== "patchOf" && JSON.stringify(target?.data[k]) !== JSON.stringify(v));
  const apply = () => {
    const tok = tryRule(ctx, () => ctx.room.applyPatch(ctx.me, c.id));
    if (tok) ui.set((s) => ({ applied: [...s.applied, tok] }));
  };
  return (
    <CardShell card={c} selected={selected} className="patch" header={
      <div className="card-head"><b>Patch</b> <AuthorBadge card={c} /> <span className="hint">→ {target ? `rev ${po.baseRev}` : "missing target"}</span></div>}>
      <div className="patch-diff">
        {changed.length === 0 && <div className="placeholder">no changes</div>}
        {changed.map(([k, v]) => (
          <div key={k} className="patch-field">
            <span className="k">{k}</span>
            <del>{String(target?.data[k] ?? "")}</del>
            <ins>{typeof v === "string" ? v : JSON.stringify(v)}</ins>
          </div>
        ))}
      </div>
      <div className="patch-actions nodrag">
        <button disabled={stale} onClick={apply} data-testid="apply-patch">{stale ? "stale" : "Apply"}</button>
        <button onClick={() => tryRule(ctx, () => ctx.room.remove(ctx.me, [c.id]))}>Discard</button>
      </div>
    </CardShell>
  );
});
