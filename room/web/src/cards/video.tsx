import { memo, useEffect, useRef, useState } from "react";
import { tryRule, useBlobUrl, useRoom } from "../app/ctx";
import { expectedPosition, safeUrl, youtubeId } from "../model/playback";
import type { BlobRef, Card, Playback, VideoData } from "../model/types";
import type { CardNodeProps } from "./basic";
import { CardShell } from "./shell";

/** Minimal player surface both <video> and the YouTube IFrame API satisfy. */
export interface Player {
  play(): void;
  pause(): void;
  seek(sec: number): void;
  time(): number;
  playing(): boolean;
  setRate(r: number): void;
  destroy(): void;
}

function htmlPlayer(v: HTMLVideoElement): Player {
  return {
    play: () => { void v.play().catch(() => {}); },
    pause: () => v.pause(),
    seek: (s) => { v.currentTime = s; },
    time: () => v.currentTime,
    playing: () => !v.paused,
    setRate: (r) => { v.playbackRate = r; },
    destroy: () => {},
  };
}

type YTPlayer = {
  playVideo(): void; pauseVideo(): void; seekTo(s: number, allow: boolean): void; getCurrentTime(): number;
  getPlayerState(): number; setPlaybackRate(r: number): void; destroy(): void;
};
type YTNamespace = { Player: new (el: HTMLElement, opts: Record<string, unknown>) => YTPlayer; PlayerState?: { PLAYING: number } };
declare global { interface Window { YT?: YTNamespace; onYouTubeIframeAPIReady?: () => void } }

let ytLoading: Promise<YTNamespace> | null = null;
export function loadYouTubeApi(): Promise<YTNamespace> {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (ytLoading) return ytLoading;
  ytLoading = new Promise((resolve) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => { prev?.(); resolve(window.YT!); };
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    document.head.appendChild(s);
  });
  return ytLoading;
}

function ytPlayer(p: YTPlayer): Player {
  return {
    play: () => p.playVideo(),
    pause: () => p.pauseVideo(),
    seek: (s) => p.seekTo(s, true),
    time: () => p.getCurrentTime() ?? 0,
    playing: () => p.getPlayerState() === 1,
    setRate: (r) => p.setPlaybackRate(r),
    destroy: () => p.destroy(),
  };
}

/** Drive a local player toward the doc's playback state. Exported for tests. */
export function reconcile(player: Player, pb: Playback, nowMs: number, offsetMs: number, tolSec = 0.15): "seek" | "ok" {
  const want = expectedPosition(pb, nowMs, offsetMs);
  if (pb.playing && !player.playing()) player.play();
  if (!pb.playing && player.playing()) player.pause();
  if (Math.abs(player.time() - want) > tolSec) { player.seek(want); return "seek"; }
  return "ok";
}

function useSync(card: Card, player: Player | null) {
  const ctx = useRoom();
  const pb = (card.data as VideoData).playback;
  useEffect(() => {
    if (!player || !pb) return;
    const off = ctx.transport.clockOffsetMs?.() ?? 0;
    player.setRate(pb.rate || 1);
    reconcile(player, pb, Date.now(), off);
    const t = setInterval(() => reconcile(player, pb, Date.now(), off), 250);
    return () => clearInterval(t);
  }, [player, pb?.playing, pb?.positionSec, pb?.setAt, pb?.rate, ctx.transport]);
}

function Controls({ card, player }: { card: Card; player: Player | null }) {
  const ctx = useRoom();
  const pb = (card.data as VideoData).playback ?? { playing: false, positionSec: 0, rate: 1, setAt: 0, setBy: "" };
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 500); return () => clearInterval(t); }, []);
  const now = () => Date.now() + (ctx.transport.clockOffsetMs?.() ?? 0);
  const set = (playing: boolean, positionSec: number) =>
    tryRule(ctx, () => ctx.room.setPlayback(ctx.me, card.id, { playing, positionSec: Math.max(0, positionSec), rate: pb.rate || 1 }, now()));
  const pos = player ? player.time() : expectedPosition(pb, Date.now(), ctx.transport.clockOffsetMs?.() ?? 0);
  return (
    <div className="video-controls nodrag">
      <button data-testid="vplay" onClick={() => set(!pb.playing, player ? player.time() : expectedPosition(pb, Date.now()))}>{pb.playing ? "Pause" : "Play"}</button>
      <button onClick={() => set(pb.playing, pos - 10)}>−10s</button>
      <button onClick={() => set(pb.playing, pos + 10)}>+10s</button>
      <span className="pos" data-testid="vpos">{pos.toFixed(1)}s</span>
      <span className="who">{pb.setBy ? `by ${ctx.presences.find((p) => p.peerId === pb.setBy)?.name ?? pb.setBy.slice(0, 6)}` : ""}</span>
    </div>
  );
}

function BlobOrUrlVideo({ card, src }: { card: Card; src: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [player, setPlayer] = useState<Player | null>(null);
  useEffect(() => { if (ref.current) setPlayer(htmlPlayer(ref.current)); }, [src]);
  useSync(card, player);
  return (
    <>
      <video ref={ref} src={src} muted playsInline preload="auto" className="nodrag" data-testid="video-el" />
      <Controls card={card} player={player} />
    </>
  );
}

function YouTubeVideo({ card, id }: { card: Card; id: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [player, setPlayer] = useState<Player | null>(null);
  useEffect(() => {
    let p: YTPlayer | null = null, dead = false;
    loadYouTubeApi().then((YT) => {
      if (dead || !host.current) return;
      const el = document.createElement("div");
      host.current.appendChild(el);
      p = new YT.Player(el, {
        videoId: id, width: "100%", height: "100%",
        playerVars: { controls: 0, disablekb: 1, playsinline: 1, mute: 1, rel: 0 },
        events: { onReady: () => { if (!dead) setPlayer(ytPlayer(p!)); } },
      });
    });
    return () => { dead = true; p?.destroy(); };
  }, [id]);
  useSync(card, player);
  return (
    <>
      <div ref={host} className="yt-host nodrag" data-testid="yt-host" />
      <Controls card={card} player={player} />
    </>
  );
}

export const VideoNode = memo(function VideoNode({ data, selected }: CardNodeProps) {
  const c = data.card;
  const d = c.data as VideoData;
  const isRef = typeof d.src === "object" && d.src !== null;
  const blobUrl = useBlobUrl(isRef ? (d.src as BlobRef) : null);
  const url = !isRef ? safeUrl(d.src) : null;
  const yt = url ? youtubeId(url) : null;
  return (
    <CardShell card={c} selected={selected}>
      {yt ? <YouTubeVideo card={c} id={yt} /> : isRef ? (blobUrl ? <BlobOrUrlVideo card={c} src={blobUrl} /> : <div className="placeholder">loading video…</div>)
        : url ? <BlobOrUrlVideo card={c} src={url} /> : <div className="placeholder">blocked: not an http(s) URL</div>}
    </CardShell>
  );
});
