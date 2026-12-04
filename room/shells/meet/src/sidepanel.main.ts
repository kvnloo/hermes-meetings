import "./styles.css";
import { readConfig } from "./config.ts";
import { bootDock } from "./dock/boot.ts";
import type { Dock } from "./dock/dock.ts";
import { loadMeetSdk } from "./meet/sdk.ts";
import { connectSidePanel } from "./meet/sidepanel.ts";

let dock: Dock | undefined;
try {
  const config = readConfig(import.meta.env);
  await connectSidePanel(await loadMeetSdk(), config, location.href, async (hooks) => {
    dock = await bootDock({ surface: "side_panel", ...hooks });
    return dock;
  });
} catch (error) {
  dock ??= await bootDock({ surface: "side_panel" });
  dock.setMeetStatus(`Not connected to Meet: ${(error as Error).message}`);
}
