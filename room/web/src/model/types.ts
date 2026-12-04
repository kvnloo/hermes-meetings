/**
 * Room document types, transcribed from room/CONTRACT.md §2-§5, §7 (CONTRACT_VERSION = 0).
 *
 * This file is shared by lane L1 (canvas) and lane L2 (sync). Keep it a pure
 * transcription of the contract: anything that is an L1 choice the contract
 * does not pin down is marked "L1:" and listed in room/CONTRACT-QUESTIONS-L1.md.
 */

export const CONTRACT_VERSION = 0 as const;

// ---------------------------------------------------------------- §3 blobs
/** Content-addressed blob. Chunked 64 KiB over the data channel, max 25 MiB. */
export type BlobRef = { sha256: string; size: number; mime: string };
export const BLOB_MAX_BYTES = 25 * 1024 * 1024;
export const BLOB_CHUNK_BYTES = 64 * 1024;

// ---------------------------------------------------------------- §2 cards
export const CARD_TYPES = [
  "sticky", "text", "stroke", "frame", "image", "video", "link", "code",
  "artifact", "variant_set", "receipt", "poll", "decision", "echo",
] as const;
export type CardType = (typeof CARD_TYPES)[number];

export type AuthorKind = "human" | "agent";
export type Author = { peerId: string; kind: AuthorKind; ownerPeerId?: string; name: string };
export type CardState = "ghost" | "live" | "folded";

export type CheckItem = { name: string; ok: boolean; evidence?: string };
export type Checks = { passed: number; total: number; items: CheckItem[] };

export type Card<D = Record<string, unknown>> = {
  id: string;
  type: CardType;
  /** L1: absolute board coordinates, even when parentId is set (see questions file). */
  x: number; y: number; w: number; h: number;
  parentId?: string; // frames
  author: Author;
  createdAt: number;
  rev: number; // rev++ on every edit
  state: CardState; // ghost = in Agent Tray, hidden until Drop in diverge
  data: D; // per type, §3
  checks?: Checks;
  assumption?: string; // variants: the one assumption this variant changes
};

// ---------------------------------------------------------------- §3 data by type
export type StickyData = { text: string; color?: string };
export type TextData = StickyData;
/** points: [x, y, pressure][] relative to the card's x/y (L1). */
export type StrokeData = { points: [number, number, number][]; color: string; size: number };
/** L1: frames carry an optional title; the contract gives frames no data fields. */
export type FrameData = { title?: string };
export type ImageData = { blob: BlobRef; alt?: string };
export type LinkEmbed = "youtube" | "vimeo" | "iframe";
export type LinkData = { url: string; title?: string; embed?: LinkEmbed };
export type Playback = { playing: boolean; positionSec: number; rate: number; setAt: number; setBy: string };
export type VideoData = { src: BlobRef | string; playback: Playback };
export type CodeData = { lang: string; text: string; diffBase?: string };
export type ArtifactData = {
  bundle: BlobRef; // single HTML file, all assets inlined
  title: string;
  machine: string;
  builtAt: number;
  snapshot?: BlobRef; // png
  shared?: boolean;
};
export type Mark = -1 | 0 | 1;
export type VariantSetData = {
  prompt: string;
  variantIds: [string, string, string];
  marks: Record<string, Record<string, Mark>>; // {[peerId]: {[variantId]: mark}}
};
export type ReceiptData = {
  summary: string; ranOn: string; durationMs: number; sha256?: string;
  sourceCardId: string; revision: number;
};
export type EchoTarget = { cardIds: string[]; rev: number | Record<string, number> };
export type EchoData = { heard: string; target: EchoTarget; intent: string };
/** votes: L1 shape {[peerId]: optionIndex}; the contract leaves it open. */
export type PollData = { question: string; options: string[]; votes: Record<string, number> };
export type DecisionCardData = { text: string };

export type CardDataByType = {
  sticky: StickyData; text: TextData; stroke: StrokeData; frame: FrameData;
  image: ImageData; video: VideoData; link: LinkData; code: CodeData;
  artifact: ArtifactData; variant_set: VariantSetData; receipt: ReceiptData;
  poll: PollData; decision: DecisionCardData; echo: EchoData;
};
export type TypedCard<T extends CardType> = Card<CardDataByType[T]> & { type: T };

// ---------------------------------------------------------------- §2 edges, meta, decisions
export type EdgeKind = "link" | "proposal";
export type Edge = { id: string; from: string; to: string; label?: string; kind: EdgeKind };

export type Phase = "diverge" | "build" | "converge";
export const PHASES: Phase[] = ["diverge", "build", "converge"];
export type FinishLine = { question: string; doneWhen: string };
export type Meta = {
  finishLine?: FinishLine;
  phase?: Phase;
  dropAt?: number;
  hostPeerId?: string;
  title?: string;
};

export type Decision = { id: string; text: string; by: string; at: number; cardIds: string[] };

// ---------------------------------------------------------------- §7 events
export const EVENT_KINDS = [
  "eos_to_card_paint_ms", "intent_to_accepted", "done_reverted", "hand_outcome",
  "proposal_undone", "contribution", "rating",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
export type RoomEvent = { t: number; kind: EventKind; peerId: string; data: Record<string, unknown> };
/** Private kinds: never rendered live. */
export const PRIVATE_EVENT_KINDS: EventKind[] = ["contribution", "rating"];

// ---------------------------------------------------------------- §4 presence
export type Presence = {
  peerId: string;
  kind: AuthorKind;
  name: string;
  color: string;
  cursor?: { x: number; y: number } | null;
  /** L1: ids the peer has selected, focused or open (fold rule reads this). */
  selection: string[];
  viewport?: { x: number; y: number; zoom: number } | null;
  status?: { text: string; checks?: { passed: number; total: number } };
  headsDown: boolean;
  /** L1: for agents, the owner's peerId (not in the contract's presence list). */
  ownerPeerId?: string;
};

// ---------------------------------------------------------------- §5 bridge messages
export type Shell = "own" | "meet" | "zoom" | "teams" | "discord";
export type Bounds = { x: number; y: number; w: number; h: number };
export type Patch = { cardId: string; baseRev: number; data: Record<string, unknown> };

export type PageToAgent =
  | { v: 0; type: "hello"; roomId: string; peerId: string; origin: string; shell: Shell }
  | { v: 0; type: "context"; selection: Card[]; viewport: unknown; offscreen: { id: string; type: CardType; bounds: Bounds }[]; finishLine?: FinishLine; phase?: Phase; decisions: Decision[] }
  | { v: 0; type: "transcript"; speakerPeerId: string; isOwner: boolean; text: string; final: boolean; ts: number }
  | { v: 0; type: "peer_content"; envelope: { untrusted: true; source: string; cards: Card[] } }
  | { v: 0; type: "hand"; state: "granted" | "expired" }
  /** L1 (not in contract §5): "cross A with C" request from a variant_set. See questions file. */
  | { v: 0; type: "propose_request"; kind: "cross"; cardId: string; variantIds: string[]; prompt: string };

export type AgentToPage =
  | { v: 0; type: "consent"; granted: boolean; token: string; scopes: ("canvas" | "transcript")[] }
  | { v: 0; type: "echo"; heard: string; target: EchoTarget; intent: string }
  | { v: 0; type: "propose"; card?: Card; patch?: Patch }
  | { v: 0; type: "status"; text: string; checks?: { passed: number; total: number } }
  | { v: 0; type: "run_request"; id: string; summary: string; estSec: number; cardId?: string }
  | { v: 0; type: "artifact"; card: Card; blobs: Record<string, string> };
