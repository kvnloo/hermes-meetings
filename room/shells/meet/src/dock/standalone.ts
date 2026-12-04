/** dock.html: the dock as a top-level tab. No Meet SDK here. */
import "../styles.css";
import { bootDock } from "./boot.ts";
import { parseDockHash } from "./link.ts";

const { secret, peerId } = parseDockHash(location.hash);
const dock = await bootDock({ surface: "own_tab", peerId: peerId ?? undefined });
dock.setMeetStatus("Own-tab mode: not connected to the Meet panel. Mute and heads-down apply to this tab only.");
if (secret) await dock.setRoom(secret);
