import { useEffect, useState } from "react";
import type { Presence } from "../model/types";
import { PHASES } from "../model/types";
import { tryRule, useCardsVersion, useMeta, useRoom } from "./ctx";
import { ui } from "./ui";

function Halo({ p }: { p: Presence }) {
  const st = p.headsDown ? "heads-down" : p.status?.text ? "working" : "idle";
  const ch = p.status?.checks;
  return (
    <div className={`person halo-${st} kind-${p.kind}`} data-peer={p.peerId} title={`${p.name} (${p.kind})`}>
      <span className="avatar" style={{ borderColor: p.color }}>{p.kind === "agent" ? "◆" : (p.name[0] ?? "?").toUpperCase()}</span>
      <span className="pname">{p.name}</span>
      {(p.status?.text || ch) && (
        <span className="pstatus" data-testid="pstatus">
          {p.status?.text}{ch ? ` · checks ${ch.passed}/${ch.total}` : ""}
        </span>
      )}
    </div>
  );
}

function FinishLine() {
  const ctx = useRoom();
  const meta = useMeta(ctx.room);
  const fl = meta.finishLine ?? { question: "", doneWhen: "" };
  const [q, setQ] = useState(fl.question);
  const [d, setD] = useState(fl.doneWhen);
  useEffect(() => { setQ(fl.question); setD(fl.doneWhen); }, [fl.question, fl.doneWhen]);
  const save = () => {
    if (q !== fl.question || d !== fl.doneWhen) tryRule(ctx, () => ctx.room.setFinishLine(ctx.me, { question: q, doneWhen: d }));
  };
  const human = ctx.me.kind === "human";
  const keys = (e: React.KeyboardEvent<HTMLInputElement>) => { e.stopPropagation(); if (e.key === "Enter") e.currentTarget.blur(); };
  return (
    <div className="finish-line" data-testid="finish-line">
      <span className="fl-label">Finish line</span>
      <input aria-label="finish line question" placeholder="the one question we are answering" value={q} readOnly={!human}
        onChange={(e) => setQ(e.target.value)} onBlur={save} onKeyDown={keys} />
      <span className="fl-label">done when</span>
      <input aria-label="done when" placeholder="observable done-when" value={d} readOnly={!human}
        onChange={(e) => setD(e.target.value)} onBlur={save} onKeyDown={keys} />
    </div>
  );
}

export function TopBar() {
  const ctx = useRoom();
  const { room, me, presences } = ctx;
  const meta = useMeta(room);
  useCardsVersion(room);
  const phase = meta.phase ?? "diverge";
  let ghosts = 0;
  for (const c of room.cards().values()) if (c.state === "ghost") ghosts++;
  const people = [...presences].sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "human" ? -1 : 1));
  const end = () => {
    tryRule(ctx, () => room.foldAll(me, presences));
    ui.set({ reelOpen: true });
  };
  return (
    <header className="topbar">
      <div className="title">{meta.title ?? "Room"}</div>
      <div className="people" data-testid="people">{people.map((p) => <Halo key={p.peerId} p={p} />)}</div>
      <FinishLine />
      <div className="phase" role="group" aria-label="phase" data-testid="phase">
        {PHASES.map((p) => (
          <button key={p} className={`chip ${p === phase ? "on" : ""}`} aria-pressed={p === phase}
            onClick={() => p !== phase && tryRule(ctx, () => room.setPhase(me, p, presences))}>{p}</button>
        ))}
      </div>
      <button className="drop" data-testid="drop" disabled={ghosts === 0} onClick={() => {
        const n = tryRule(ctx, () => room.drop(me));
        if (n) ctx.toast(`Dropped ${n} card${n === 1 ? "" : "s"}`);
      }}>Drop{ghosts ? ` (${ghosts})` : ""}</button>
      <button className="end" data-testid="end" onClick={end}>End</button>
    </header>
  );
}
