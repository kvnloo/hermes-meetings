/** Side panel logic, with the SDK injected so it can be driven by a fake. */
import type { Dock } from "../dock/dock.ts";
import { generateRoomSecret, parseInvite } from "../room/secret.ts";
import { encodeStartingState, readRoomSecret } from "../room/startingState.ts";
import { envelope, parseRoomMessage, type DockMessage } from "../shell/messages.ts";
import type { ShellConfig } from "../config.ts";
import { meetErrorType, type MeetSdk, type SidePanelClient } from "./sdk.ts";

export interface SidePanelHooks {
  startRoom(invite: string): Promise<string>;
  sendToRoom(message: DockMessage): void;
}

export async function connectSidePanel(
  sdk: MeetSdk,
  config: ShellConfig,
  pageUrl: string,
  makeDock: (hooks: SidePanelHooks) => Promise<Dock>,
): Promise<Dock> {
  if (!config.cloudProjectNumber) throw new Error("this build has no VITE_CLOUD_PROJECT_NUMBER");
  const session = await sdk.addon.createAddonSession({ cloudProjectNumber: config.cloudProjectNumber });
  const client: SidePanelClient = await session.createSidePanelClient();

  const existing = async () => {
    try {
      return readRoomSecret(await client.getActivityStartingState());
    } catch {
      return null; // no activity yet
    }
  };
  // No main stage open yet is normal; the Room asks again when it loads.
  const sendToRoom = (message: DockMessage) =>
    void Promise.resolve()
      .then(() => client.notifyMainStage(JSON.stringify(envelope(message))))
      .catch(() => {});

  const dock = await makeDock({
    sendToRoom,
    async startRoom(invite) {
      const wanted = invite.trim() ? parseInvite(invite) : null;
      if (invite.trim() && !wanted) throw new Error("that is not a Room invite link");
      const current = await existing();
      if (current) {
        if (wanted && wanted !== current) throw new Error("this activity is already running a different Room");
        return current;
      }
      const secret = wanted ?? generateRoomSecret();
      try {
        await client.startActivity(encodeStartingState(secret, pageUrl));
      } catch (error) {
        const ongoing = meetErrorType(error) === "ActivityIsOngoing" ? await existing() : null;
        if (ongoing) return ongoing;
        throw error;
      }
      return secret;
    },
  });

  client.on("frameToFrameMessage", (frame) => {
    if (frame.originator !== "MAIN_STAGE") return;
    const message = parseRoomMessage(frame.payload);
    if (message) dock.handleRoomMessage(message);
  });

  const joined = await existing();
  if (joined) await dock.setRoom(joined);
  sendToRoom({ type: "dock.hello" });
  return dock;
}
