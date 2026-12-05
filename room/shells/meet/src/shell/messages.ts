/**
 * Shell-local messages between the dock (side panel) and the Room page (main
 * stage), relayed over Meet frame-to-frame messaging and window.postMessage.
 * Not part of CONTRACT §5; see CONTRACT-QUESTIONS-L4.md.
 */
import { isPeerId } from "./identity.ts";

export const SHELL_NS = "hermes-room/shell";

export interface RoomAgent {
  peerId: string;
  name: string;
  /** peerId of the human who owns the agent; lets the dock recognise its own. */
  ownerPeerId?: string;
}

export type DockMessage =
  | { type: "dock.hello" }
  | { type: "dock.prefs"; headsDown: boolean; mutedAgents: string[] };

export type RoomMessage =
  | { type: "room.ready" }
  | { type: "room.identity"; peerId: string }
  | { type: "room.agents"; agents: RoomAgent[] };

type Envelope<T> = T & { ns: typeof SHELL_NS; v: 0 };

export const envelope = <T extends DockMessage | RoomMessage>(message: T): Envelope<T> => ({
  ...message,
  ns: SHELL_NS,
  v: 0,
});

function open(value: unknown): Record<string, unknown> | null {
  let data = value;
  if (typeof data === "string") {
    if (data.length > 100_000) return null;
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  const m = data as Record<string, unknown> | null;
  return m && typeof m === "object" && m.ns === SHELL_NS && m.v === 0 ? m : null;
}

const peerIds = (value: unknown) => (Array.isArray(value) ? value.filter(isPeerId).slice(0, 32) : null);

export function parseDockMessage(value: unknown): DockMessage | null {
  const m = open(value);
  if (m?.type === "dock.hello") return { type: "dock.hello" };
  if (m?.type === "dock.prefs" && typeof m.headsDown === "boolean") {
    const mutedAgents = peerIds(m.mutedAgents);
    if (mutedAgents) return { type: "dock.prefs", headsDown: m.headsDown, mutedAgents };
  }
  return null;
}

export function parseRoomMessage(value: unknown): RoomMessage | null {
  const m = open(value);
  if (m?.type === "room.ready") return { type: "room.ready" };
  if (m?.type === "room.identity" && isPeerId(m.peerId)) return { type: "room.identity", peerId: m.peerId };
  if (m?.type === "room.agents" && Array.isArray(m.agents)) {
    const agents = (m.agents as Partial<RoomAgent>[])
      .filter((a): a is RoomAgent => !!a && isPeerId(a.peerId) && typeof a.name === "string")
      .slice(0, 12)
      .map((a) => ({
        peerId: a.peerId,
        name: a.name.slice(0, 60),
        ownerPeerId: isPeerId(a.ownerPeerId) ? a.ownerPeerId : undefined,
      }));
    return { type: "room.agents", agents };
  }
  return null;
}
