/**
 * The subset of the Meet add-ons SDK this shell calls, typed by hand from the
 * public reference, plus a loader for Google's hosted script.
 *
 * Deliberately absent: anything that touches meeting media. The add-ons SDK
 * has no audio access and the shell does not use the Meet Media API.
 */
import { MEET_SDK_URL } from "../config.ts";

export type FrameType = "SIDE_PANEL" | "MAIN_STAGE";

export interface ActivityStartingState {
  mainStageUrl?: string; // < 512 chars
  sidePanelUrl?: string; // < 512 chars
  additionalData?: string; // < 4096 chars
}

export interface FrameToFrameMessage {
  originator: FrameType;
  payload: string;
}

interface BaseClient {
  getActivityStartingState(): Promise<ActivityStartingState>;
  on(event: "frameToFrameMessage", handler: (message: FrameToFrameMessage) => void): void;
}

export interface SidePanelClient extends BaseClient {
  startActivity(state: ActivityStartingState): Promise<void>;
  notifyMainStage(payload: string): Promise<void>;
}

export interface MainStageClient extends BaseClient {
  notifySidePanel(payload: string): Promise<void>;
  loadSidePanel(): Promise<void>;
}

export interface AddonSession {
  createSidePanelClient(): Promise<SidePanelClient>;
  createMainStageClient(): Promise<MainStageClient>;
}

export interface MeetSdk {
  addon: { createAddonSession(options: { cloudProjectNumber: string }): Promise<AddonSession> };
}

export function meetErrorType(error: unknown): string {
  const type = (error as { errorType?: unknown } | null)?.errorType;
  return typeof type === "string" ? type : "";
}

export function loadMeetSdk(doc: Document = document): Promise<MeetSdk> {
  const win = doc.defaultView as (Window & { meet?: MeetSdk }) | null;
  if (win?.meet?.addon) return Promise.resolve(win.meet);
  return new Promise((resolve, reject) => {
    const script = doc.createElement("script");
    script.src = MEET_SDK_URL;
    script.onload = () => (win?.meet?.addon ? resolve(win.meet) : reject(new Error("Meet SDK loaded without meet.addon")));
    script.onerror = () => reject(new Error("could not load the Meet add-ons SDK"));
    doc.head.append(script);
  });
}
