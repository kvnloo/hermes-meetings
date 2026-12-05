/** Synced watch-together (CONTRACT §3 video): position from setAt + clock offset. */
import type { Playback } from "./types";

export const SYNC_TOLERANCE_SEC = 0.3;

/** Expected media position (seconds) at local time `nowMs`. */
export function expectedPosition(pb: Playback, nowMs: number, clockOffsetMs = 0): number {
  if (!pb.playing) return pb.positionSec;
  const elapsed = (nowMs + clockOffsetMs - pb.setAt) / 1000;
  return Math.max(0, pb.positionSec + Math.max(0, elapsed) * (pb.rate || 1));
}

/** Should a local player at `actualSec` seek to match? */
export function needsSeek(pb: Playback, actualSec: number, nowMs: number, clockOffsetMs = 0, tol = SYNC_TOLERANCE_SEC / 2): boolean {
  return Math.abs(expectedPosition(pb, nowMs, clockOffsetMs) - actualSec) > tol;
}

export function youtubeId(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.hostname === "youtu.be") return u.pathname.slice(1) || null;
    if (/(^|\.)youtube(-nocookie)?\.com$/.test(u.hostname)) {
      if (u.pathname === "/watch") return u.searchParams.get("v");
      const m = u.pathname.match(/^\/(embed|shorts|live)\/([^/?#]+)/);
      if (m) return m[2];
    }
  } catch { /* not a URL */ }
  return null;
}

/** Only http(s) URLs from the doc are ever used as links/media (doc content is untrusted). */
export function safeUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch { return null; }
}
