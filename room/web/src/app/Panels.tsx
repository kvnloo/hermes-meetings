import { useViewport, useReactFlow } from "@xyflow/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CanvasApi } from "../canvas/Canvas";
import { ArtifactFrame } from "../cards/artifact";
import { decisionsMarkdown, toJSONCanvas } from "../model/reel";
import { visibleGhosts, receiptLine, ghostCount } from "../model/rules";
import type { ArtifactData, Card, Mark } from "../model/types";
import { BLOB_MAX_BYTES } from "../model/types";
import { tryRule, useCardsVersion, useDocLists, useMeta, useRoom } from "./ctx";
import { ui, useUi, type Tool } from "./ui";

// ------------------------------------------------------------------ tool rail
export function ToolRail({ api }: { api: React.MutableRefObject<CanvasApi | null> }) {
  const ctx = useRoom();
  const tool = useUi((s) => s.tool);
  const file = useRef<HTMLInputElement>(null);
  const mk = (type: Card["type"], data: Record<string, unknown>, extra?: Partial<Card>) => {
    const c = api.current?.createAt(type, data, api.current.center(), extra);
    if (c && ["sticky", "text", "code", "frame"].includes(type)) ui.set({ editingId: c.id });
    return c;
  };
  const tools: [Tool, string, string][] = [["select", "Sel", "Select / lasso"], ["hand", "Pan", "Pan"], ["pen", "Pen", "Pen"]];
  const sel = () => api.current?.selection() ?? [];
  return (
    <nav className="toolrail" aria-label="tools">
      {tools.map(([t, icon, label]) => (
        <button key={t} className={tool === t ? "on" : ""} title={label} aria-label={label} aria-pressed={tool === t} onClick={() => ui.set({ tool: t })}>{icon}</button>
      ))}
      <hr />
      <button title="Sticky (N)" aria-label="Sticky" onClick={() => mk("sticky", { text: "" })}>Stk</button>
      <button title="Text" aria-label="Text" onClick={() => mk("text", { text: "" })}>T</button>
      <button title="Frame" aria-label="Frame" onClick={() => mk("frame", { title: "" })}>Frm</button>
      <button title="Code" aria-label="Code" onClick={() => mk("code", { lang: "ts", text: "" })}>{"{}"}</button>
      <button title="Link / YouTube" aria-label="Link" onClick={() => {
        const url = prompt("Link URL (YouTube links embed)");
        if (url && /^https?:\/\//.test(url)) mk("link", { url, embed: /youtu\.?be/.test(url) ? "youtube" : undefined });
      }}>Lnk</button>
      <button title="Poll" aria-label="Poll" onClick={() => {
        const q = prompt("Poll question");
        if (!q) return;
        const opts = (prompt("Options, comma separated", "yes, no") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        mk("poll", { question: q, options: opts, votes: {} });
      }}>Pol</button>
      <button title="Decision (logs selection)" aria-label="Decision" onClick={() => {
        const t = prompt("Decision");
        if (!t) return;
        const ids = sel();
        const c = mk("decision", { text: t });
        if (c) tryRule(ctx, () => ctx.room.addDecision(ctx.me, t, [c.id, ...ids]));
      }}>Dec</button>
      <button title="Variants from 3 selected cards" aria-label="Variants" onClick={() => {
        const ids = sel().filter((id) => ctx.room.card(id)?.type !== "variant_set");
        if (ids.length !== 3) { ctx.toast("select exactly 3 cards to make a variant set"); return; }
        const p = prompt("What are these variants answering?") ?? "variants";
        const first = ctx.room.card(ids[0])!;
        const marks: Record<string, Record<string, Mark>> = {};
        api.current?.createAt("variant_set", { prompt: p, variantIds: ids, marks }, { x: first.x, y: first.y });
      }}>Var</button>
      <button title="Upload image / video / HTML artifact" aria-label="Upload" onClick={() => file.current?.click()}>Up</button>
      <input ref={file} type="file" hidden data-testid="upload" accept="image/*,video/*,.html,text/html" onChange={async (e) => {
        const f = e.target.files?.[0];
        e.target.value = "";
        if (f) await addFile(ctx, api, f);
      }} />
      <hr />
      <button title="Reel export" aria-label="Reel" onClick={() => ui.set({ reelOpen: true })}>Reel</button>
    </nav>
  );
}

export async function addFile(ctx: ReturnType<typeof useRoom>, api: React.MutableRefObject<CanvasApi | null>, f: File, at?: { x: number; y: number }) {
  if (f.size > BLOB_MAX_BYTES) { ctx.toast(`${f.name} is over 25 MiB: share it as a link card instead`, "error"); return; }
  const bytes = new Uint8Array(await f.arrayBuffer());
  const mime = f.type || (f.name.endsWith(".html") ? "text/html" : "application/octet-stream");
  const ref = await ctx.transport.putBlob(bytes, mime);
  const p = at ?? api.current?.center();
  if (mime.startsWith("image/")) return api.current?.createAt("image", { blob: ref, alt: f.name }, p);
  if (mime.startsWith("video/")) return api.current?.createAt("video", { src: ref, playback: { playing: false, positionSec: 0, rate: 1, setAt: Date.now(), setBy: ctx.me.peerId } }, p);
  if (mime === "text/html") {
    const data: ArtifactData = { bundle: ref, title: f.name, machine: "uploaded", builtAt: Date.now() };
    return api.current?.createAt("artifact", data as never, p);
  }
  ctx.toast(`unsupported file type ${mime}`, "error");
}

// ------------------------------------------------------------------ agent tray
export function AgentTray() {
  const ctx = useRoom();
  const { room, presences, me } = ctx;
  const ver = useCardsVersion(room);
  const meta = useMeta(room);
  const runs = useUi((s) => s.runRequests);
  const agents = useMemo(() => {
    const m = new Map<string, { peerId: string; name: string; status?: string }>();
    for (const p of presences) if (p.kind === "agent") m.set(p.peerId, { peerId: p.peerId, name: p.name, status: p.status?.text });
    for (const c of room.cards().values()) if (c.state === "ghost" && !m.has(c.author.peerId)) m.set(c.author.peerId, { peerId: c.author.peerId, name: c.author.name });
    return [...m.values()];
  }, [presences, room, ver]);
  return (
    <aside className="tray" data-testid="tray" aria-label="Agent Tray">
      <h3>Agent Tray</h3>
      {(meta.phase ?? "diverge") === "diverge" && <p className="hint">Ghosts stay off the board until Drop.</p>}
      {runs.map((r) => (
        <div key={r.id} className="run-request">Run request: {r.summary} (~{r.estSec}s) <small>approve on your phone / Hermes</small>
          <button onClick={() => ui.set((s) => ({ runRequests: s.runRequests.filter((x) => x.id !== r.id) }))}>dismiss</button></div>
      ))}
      {agents.length === 0 && <p className="hint">No agents yet.</p>}
      {agents.map((a) => {
        const shown = visibleGhosts(room.cards().values(), a.peerId);
        const total = ghostCount(room.cards().values(), a.peerId);
        return (
          <section key={a.peerId} className="tray-agent" data-agent={a.peerId}>
            <header><b>◆ {a.name}</b> {a.status && <small>{a.status}</small>}</header>
            {shown.map((g) => (
              <div key={g.id} className="ghost" data-ghost-id={g.id}>
                <div className="ghost-text">{g.data.patchOf ? "patch → " : ""}{receiptLine(g)}</div>
                <div className="ghost-actions">
                  <button onClick={() => {
                    if (!g.data.patchOf) { tryRule(ctx, () => room.accept(me, g.id)); return; }
                    const tok = tryRule(ctx, () => room.applyPatch(me, g.id));
                    if (tok) ui.set((s) => ({ applied: [...s.applied, tok] }));
                  }}>{g.data.patchOf ? "Apply" : "Accept"}</button>
                  <button onClick={() => tryRule(ctx, () => room.remove(me, [g.id]))}>Dismiss</button>
                </div>
              </div>
            ))}
            {total > shown.length && <small className="more">+{total - shown.length} queued</small>}
          </section>
        );
      })}
    </aside>
  );
}

// ------------------------------------------------------------------ resume chip
export function ResumeChip() {
  const ctx = useRoom();
  const meta = useMeta(ctx.room);
  const { decisions } = useDocLists(ctx.room);
  const ver = useCardsVersion(ctx.room);
  const last = decisions.length ? [...decisions].sort((a, b) => a.at - b.at)[decisions.length - 1] : undefined;
  const jumpId = useMemo(() => {
    const fromDecision = last?.cardIds.find((id) => ctx.room.card(id));
    if (fromDecision) return fromDecision;
    let best: Card | undefined;
    for (const c of ctx.room.cards().values()) if (c.state !== "ghost" && (!best || c.createdAt > best.createdAt)) best = c;
    return best?.id;
  }, [last, ver, ctx.room]);
  return (
    <div className="resume-chip" data-testid="resume">
      <b>Resume here</b>
      <span>last decision: {last ? <i>{last.text}</i> : "none yet"}</span>
      <span>open: {meta.finishLine?.question ? <i>{meta.finishLine.question}</i> : "no finish line"}</span>
      <button disabled={!jumpId} onClick={() => jumpId && ctx.focusCard(jumpId)}>jump →</button>
    </div>
  );
}

// ------------------------------------------------------------------ instruction box (point, echo, patch)
export function InstructionBox({ onSubmit }: { onSubmit: (text: string, ids: string[], revs: Record<string, number>, eosAt: number) => void }) {
  const ins = useUi((s) => s.instruction);
  const rf = useReactFlow();
  useViewport();
  const [text, setText] = useState("");
  const [listening, setListening] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { setText(ins?.draft ?? ""); setTimeout(() => input.current?.focus(), 0); }, [ins?.cardIds.join(","), ins?.draft]);
  if (!ins) return null;
  const pos = rf.flowToScreenPosition(ins.anchor);
  const submit = (t: string, eosAt = Date.now()) => {
    if (!t.trim()) return;
    onSubmit(t.trim(), ins.cardIds, ins.revs, eosAt);
    ui.set({ instruction: null });
  };
  const SR = (window as unknown as { SpeechRecognition?: new () => SpeechRec; webkitSpeechRecognition?: new () => SpeechRec });
  const Rec = SR.SpeechRecognition ?? SR.webkitSpeechRecognition;
  const speak = () => {
    if (!Rec) return;
    const r = new Rec();
    r.interimResults = true;
    r.onresult = (e) => {
      const res = e.results[e.results.length - 1];
      setText(res[0].transcript);
      if (res.isFinal) submit(res[0].transcript, Date.now());
    };
    r.onend = () => setListening(false);
    setListening(true);
    r.start();
  };
  return (
    <div className="instruction" data-testid="instruction" style={{ left: pos.x, top: pos.y }}>
      <div className="ins-head">{ins.cardIds.length} card{ins.cardIds.length === 1 ? "" : "s"} frozen at {ins.cardIds.map((id) => `r${ins.revs[id]}`).join(", ")}</div>
      <form onSubmit={(e) => { e.preventDefault(); submit(text); }}>
        <input ref={input} value={text} placeholder="say or type what to change…" aria-label="instruction"
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") ui.set({ instruction: null }); }} />
        <button type="button" disabled={!Rec} title={Rec ? "speak" : "speech recognition unavailable"} onClick={speak}>{listening ? "rec" : "mic"}</button>
        <button type="submit">Send</button>
      </form>
    </div>
  );
}
type SpeechRec = { interimResults: boolean; onresult: (e: { results: { isFinal: boolean; 0: { transcript: string } }[] & { length: number } }) => void; onend: () => void; start(): void };

// ------------------------------------------------------------------ reel export
function download(name: string, text: string, mime: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: mime }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function Reel() {
  const ctx = useRoom();
  const open = useUi((s) => s.reelOpen);
  const ver = useCardsVersion(ctx.room);
  const { decisions, edges } = useDocLists(ctx.room);
  const meta = useMeta(ctx.room);
  const out = useMemo(() => {
    if (!open) return null;
    const canvas = JSON.stringify(toJSONCanvas(ctx.room.cards().values(), edges), null, 2);
    const names = (id: string) => ctx.presences.find((p) => p.peerId === id)?.name ?? id;
    return { canvas, md: decisionsMarkdown(meta, decisions, names) };
  }, [open, ver, edges, decisions, meta, ctx]);
  if (!open || !out) return null;
  const slug = (meta.title ?? "room").replace(/[^a-z0-9]+/gi, "-").toLowerCase();
  return (
    <div className="modal" role="dialog" aria-label="Reel export" data-testid="reel">
      <div className="modal-body">
        <header><b>Reel</b><button onClick={() => ui.set({ reelOpen: false })}>close</button></header>
        <div className="reel-cols">
          <section><h4>JSON Canvas</h4><button onClick={() => download(`${slug}.canvas`, out.canvas, "application/json")}>Download .canvas</button><pre data-testid="reel-canvas">{out.canvas}</pre></section>
          <section><h4>Decisions</h4><button onClick={() => download(`${slug}-decisions.md`, out.md, "text/markdown")}>Download .md</button><pre data-testid="reel-md">{out.md}</pre></section>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ full artifact
export function FullArtifact() {
  const ctx = useRoom();
  const id = useUi((s) => s.fullId);
  const c = id ? ctx.room.card(id) : undefined;
  if (!c) return null;
  const close = () => { ctx.setOpen(c.id, false); ui.set({ fullId: null }); };
  return (
    <div className="modal" role="dialog" aria-label="artifact" onKeyDown={(e) => e.key === "Escape" && close()}>
      <div className="modal-body full">
        <header><b>{String(c.data.title)}</b><button onClick={close}>close</button></header>
        <ArtifactFrame data={c.data as ArtifactData} title={String(c.data.title)} full />
      </div>
    </div>
  );
}

export function Toasts({ toasts }: { toasts: { id: number; text: string; kind?: string }[] }) {
  return <div className="toasts" aria-live="polite">{toasts.map((t) => <div key={t.id} className={`toast ${t.kind ?? ""}`}>{t.text}</div>)}</div>;
}

// ------------------------------------------------------------------ undo for applied patches
export function UndoPatchBar() {
  const ctx = useRoom();
  const applied = useUi((s) => s.applied);
  const last = applied[applied.length - 1];
  if (!last) return null;
  const drop = () => ui.set((s) => ({ applied: s.applied.slice(0, -1) }));
  return (
    <div className="undo-bar" data-testid="undo-patch">
      Patch applied to {receiptLine(ctx.room.card(last.targetId) ?? ({ type: "sticky", author: { name: "?" }, data: {} } as never))}
      <button onClick={() => { if (tryRule(ctx, () => ctx.room.undoPatch(ctx.me, last))) drop(); }}>Undo</button>
      <button onClick={drop}>keep</button>
    </div>
  );
}
