/** Main stage logic: mount the Room web build and relay shell messages. */
import type { ShellConfig } from "../config.ts";
import { readRoomSecret } from "../room/startingState.ts";
import { roomPageUrl } from "../room/url.ts";
import { envelope, parseDockMessage, parseRoomMessage, type DockMessage, type RoomMessage } from "../shell/messages.ts";
import type { MeetSdk } from "./sdk.ts";

/**
 * Features passed on to the Room frame. No microphone, camera or display
 * capture: in Meet the call is Meet's, and only the dock hears the owner.
 * A frame can only pass on what Meet delegated to us.
 */
export const ROOM_FRAME_ALLOW = "loopback-network; local-network-access; autoplay; clipboard-write; fullscreen; encrypted-media";

export async function startMainStage(
  sdk: MeetSdk,
  config: ShellConfig,
  root: HTMLElement,
): Promise<HTMLIFrameElement | null> {
  if (!config.cloudProjectNumber) throw new Error("this build has no VITE_CLOUD_PROJECT_NUMBER");
  const session = await sdk.addon.createAddonSession({ cloudProjectNumber: config.cloudProjectNumber });
  const client = await session.createMainStageClient();
  const doc = root.ownerDocument;
  const win = doc.defaultView!;

  let secret: string | null = null;
  try {
    secret = readRoomSecret(await client.getActivityStartingState());
  } catch {
    secret = null;
  }

  const bar = doc.createElement("nav");
  const openDock = doc.createElement("button");
  openDock.textContent = "My Agent dock";
  openDock.dataset.testid = "open-dock";
  openDock.addEventListener("click", () => void client.loadSidePanel().catch(() => {}));
  bar.append(openDock);

  if (!secret) {
    const note = doc.createElement("p");
    note.dataset.testid = "no-room";
    note.textContent = "This activity carries no Room invite. Open My Agent and press Start Room.";
    root.replaceChildren(bar, note);
    return null;
  }

  if (config.roomIsPlaceholder) {
    const warning = doc.createElement("strong");
    warning.dataset.testid = "placeholder";
    warning.textContent = `PLACEHOLDER MOUNT: no Room build configured (VITE_ROOM_URL); loading Ripple's canvas dev server at ${config.roomUrl}`;
    bar.append(warning);
  }

  const frame = doc.createElement("iframe");
  frame.title = "Hermes Room";
  frame.dataset.testid = "room-frame";
  frame.allow = ROOM_FRAME_ALLOW;
  frame.referrerPolicy = "no-referrer";
  frame.src = roomPageUrl(config.roomUrl, secret);
  const roomOrigin = new URL(config.roomUrl).origin;

  let prefs: DockMessage | null = null;
  let identity: RoomMessage | null = null;
  let agents: RoomMessage | null = null;
  const toDock = (message: RoomMessage) =>
    void Promise.resolve()
      .then(() => client.notifySidePanel(JSON.stringify(envelope(message))))
      .catch(() => {}); // side panel closed
  const toRoom = (message: DockMessage) => frame.contentWindow?.postMessage(envelope(message), roomOrigin);

  win.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== frame.contentWindow || event.origin !== roomOrigin) return;
    const message = parseRoomMessage(event.data);
    if (!message) return;
    if (message.type === "room.identity") identity = message;
    if (message.type === "room.agents") agents = message;
    if (message.type === "room.ready" && prefs) toRoom(prefs);
    toDock(message);
  });

  client.on("frameToFrameMessage", (incoming) => {
    if (incoming.originator !== "SIDE_PANEL") return;
    const message = parseDockMessage(incoming.payload);
    if (!message) return;
    if (message.type === "dock.prefs") {
      prefs = message;
      toRoom(message);
    } else {
      // A (re)opened dock: replay what the Room has told us.
      if (identity) toDock(identity);
      if (agents) toDock(agents);
      toDock({ type: "room.ready" });
    }
  });

  root.replaceChildren(bar, frame);
  toDock({ type: "room.ready" });
  return frame;
}
