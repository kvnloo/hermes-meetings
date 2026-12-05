import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { E2E_DIST, ROOM } from "./ports.ts";

export default function build() {
  const root = join(import.meta.dirname, "../..");
  execFileSync(process.execPath, [join(root, "node_modules/vite/bin/vite.js"), "build", "--outDir", E2E_DIST, "--logLevel", "error"], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, VITE_CLOUD_PROJECT_NUMBER: "000000000000", VITE_ROOM_URL: ROOM },
  });
}
