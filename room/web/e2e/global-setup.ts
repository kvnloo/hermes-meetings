import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** Generate a 60 s VP9 test-pattern clip for the video sync test (needs ffmpeg). */
export default function globalSetup() {
  const dir = join(import.meta.dirname, ".fixtures");
  const out = join(dir, "clip.webm");
  if (existsSync(out)) return;
  mkdirSync(dir, { recursive: true });
  execFileSync("ffmpeg", [
    "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=60:size=320x180:rate=25",
    "-c:v", "libvpx-vp9", "-b:v", "150k", "-g", "25", "-deadline", "realtime", "-cpu-used", "8", out,
  ]);
}
