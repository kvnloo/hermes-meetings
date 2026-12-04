import { memo, useLayoutEffect } from "react";
import { tryRule, useRoom } from "../app/ctx";
import type { EchoData } from "../model/types";
import type { CardNodeProps } from "./basic";
import { CardShell } from "./shell";

/**
 * Echo: what was heard, shown <= 500 ms after end of speech. "no" deletes it.
 * The tab that saw end-of-speech keeps the timestamp (ctx.eos) and logs
 * `eos_to_card_paint_ms` after the first paint of the card.
 */
export const EchoNode = memo(function EchoNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  const ctx = useRoom();
  const d = c.data as EchoData;
  useLayoutEffect(() => {
    const eos = ctx.eos.get(c.id);
    if (eos === undefined) return;
    ctx.eos.delete(c.id);
    // first frame after this commit = painted
    requestAnimationFrame(() => {
      const ms = Math.round(performance.timeOrigin + performance.now() - eos);
      ctx.room.logEvent("eos_to_card_paint_ms", ctx.me.peerId, { cardId: c.id, ms });
    });
  }, [c.id, ctx]);
  const n = d.target?.cardIds?.length ?? 0;
  return (
    <CardShell card={c} selected={selected} header={<div className="card-head"><b>Heard</b> <span className="intent">{d.intent}</span> <span className="target">{n} card{n === 1 ? "" : "s"}</span></div>}>
      <div className="echo-heard">“{d.heard}”</div>
      <button className="nodrag echo-no" onClick={() => tryRule(ctx, () => ctx.room.remove(ctx.me, [c.id]))}>no</button>
    </CardShell>
  );
});
