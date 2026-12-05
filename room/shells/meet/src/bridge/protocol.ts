/** Local bridge messages, CONTRACT §5. Only what the My Agent dock sends or shows. */

export type Scope = "canvas" | "transcript";

export interface Hello {
  v: 0;
  type: "hello";
  roomId: string;
  peerId: string;
  origin: string;
  shell: "meet";
}

export interface Transcript {
  v: 0;
  type: "transcript";
  speakerPeerId: string;
  isOwner: true;
  text: string;
  final: boolean;
  ts: number;
  /** The per-tab consent token. §5 does not list it; L3 requires it here. See questions file. */
  token: string;
}

export type PageToAgent = Hello | Transcript;

export type AgentToDock =
  | { type: "consent"; granted: boolean; token: string; scopes: Scope[] }
  | { type: "echo"; heard: string; intent: string }
  | { type: "status"; text: string; checks?: { passed: number; total: number } }
  | { type: "run_request"; id: string; summary: string; estSec: number }
  /** A canvas message the dock cannot show. It was meant for the Room page. */
  | { type: "misrouted"; kind: "propose" | "artifact" };

const MAX_FRAME = 1_000_000;
const clip = (s: string) => s.slice(0, 2000);

/** Everything off the socket is untrusted data: validate, clip, drop the rest. */
export function parseAgentMessage(raw: unknown): AgentToDock | null {
  if (typeof raw !== "string" || raw.length > MAX_FRAME) return null;
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!m || typeof m !== "object" || m.v !== 0) return null;
  switch (m.type) {
    case "consent": {
      if (typeof m.granted !== "boolean") return null;
      const token = typeof m.token === "string" ? m.token : "";
      if (m.granted && !token) return null;
      const scopes = Array.isArray(m.scopes)
        ? m.scopes.filter((s): s is Scope => s === "canvas" || s === "transcript")
        : [];
      return { type: "consent", granted: m.granted, token, scopes };
    }
    case "echo":
      return typeof m.heard === "string" && typeof m.intent === "string"
        ? { type: "echo", heard: clip(m.heard), intent: clip(m.intent) }
        : null;
    case "status": {
      if (typeof m.text !== "string") return null;
      const c = m.checks as { passed?: unknown; total?: unknown } | undefined;
      const checks =
        c && Number.isInteger(c.passed) && Number.isInteger(c.total)
          ? { passed: c.passed as number, total: c.total as number }
          : undefined;
      return { type: "status", text: clip(m.text), checks };
    }
    case "run_request":
      return typeof m.id === "string" && typeof m.summary === "string" && typeof m.estSec === "number"
        ? { type: "run_request", id: clip(m.id), summary: clip(m.summary), estSec: m.estSec }
        : null;
    case "propose":
    case "artifact":
      return { type: "misrouted", kind: m.type };
    default:
      return null;
  }
}
