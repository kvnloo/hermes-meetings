/** The room invite travels to other participants in the activity starting state (CONTRACT §6). */
import type { ActivityStartingState } from "../meet/sdk.ts";
import { isRoomSecret } from "./secret.ts";

const APP = "hermes-room";

/** `base` is the URL of any add-on page; sibling pages resolve against it. */
export function encodeStartingState(secret: string, base: string): ActivityStartingState {
  if (!isRoomSecret(secret)) throw new Error("invalid room secret");
  const page = (name: string) => {
    const url = new URL(name, base);
    url.search = "";
    url.hash = "";
    return url.href;
  };
  const state = {
    mainStageUrl: page("mainstage.html"),
    sidePanelUrl: page("sidepanel.html"),
    // The secret goes only here, never into a URL.
    additionalData: JSON.stringify({ app: APP, v: 0, secret }),
  };
  if (state.mainStageUrl.length >= 512 || state.sidePanelUrl.length >= 512) {
    throw new Error("add-on URL too long for the Meet starting state (limit 512)");
  }
  return state;
}

export function readRoomSecret(state: ActivityStartingState | null | undefined): string | null {
  const raw = state?.additionalData;
  if (typeof raw !== "string" || raw.length >= 4096) return null;
  try {
    const data = JSON.parse(raw) as { app?: unknown; v?: unknown; secret?: unknown } | null;
    return data?.app === APP && data.v === 0 && isRoomSecret(data.secret) ? data.secret : null;
  } catch {
    return null;
  }
}
