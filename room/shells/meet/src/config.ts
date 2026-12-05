/** Build-time configuration of the Meet shell. No secrets live here. */

/** CONTRACT §5: the plugin listens here and only here. */
export const BRIDGE_URL = "ws://127.0.0.1:8797/bridge";

/**
 * Google's documented script-tag distribution of the Meet add-ons SDK.
 * We deliberately do not depend on the npm package: its licence is the Google
 * Terms of Service, not a GPL-compatible one. See CONTRACT-QUESTIONS-L4.md.
 */
export const MEET_SDK_URL = "https://www.gstatic.com/meetjs/addons/1.1.0/meet.addons.js";

/** The Vite dev server of Ripple's canvas/ (kvnloo/ripple). Used only while no real Room build is configured. */
export const PLACEHOLDER_ROOM_URL = "http://localhost:5173";

export interface ShellConfig {
  /** Google Cloud project *number*; empty when the build was not configured. */
  cloudProjectNumber: string;
  /** Base URL of the Room web build, no trailing slash. */
  roomUrl: string;
  roomIsPlaceholder: boolean;
}

export function readConfig(env: Record<string, unknown>): ShellConfig {
  const project = String(env.VITE_CLOUD_PROJECT_NUMBER ?? "").trim();
  const configured = String(env.VITE_ROOM_URL ?? "").trim();
  return {
    cloudProjectNumber: /^\d{1,20}$/.test(project) ? project : "",
    roomUrl: normaliseRoomUrl(configured || PLACEHOLDER_ROOM_URL),
    roomIsPlaceholder: configured === "",
  };
}

export function normaliseRoomUrl(raw: string): string {
  const url = new URL(raw);
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("VITE_ROOM_URL must be https (http is allowed for loopback only)");
  }
  if (url.search || url.hash || url.username || url.password) {
    throw new Error("VITE_ROOM_URL must be a plain base URL");
  }
  return url.href.replace(/\/+$/, "");
}
