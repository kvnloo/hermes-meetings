/**
 * Page-side rules from CONTRACT §2 ("enforced by the page, not trusted to agents").
 * Pure functions with no DOM or Loro dependency so lane L2's host authority can
 * reuse `checkCardChange` to reject agent updates.
 */
import type { Author, Card, Checks, Edge, Meta, Presence } from "./types";
import { CARD_TYPES } from "./types";

export const MAX_VISIBLE_GHOSTS_PER_AGENT = 3;

export type RuleCode =
  | "author_mismatch" | "agent_must_ghost" | "ghost_limit" | "agent_edit_foreign"
  | "agent_move_human" | "agent_reveal" | "agent_meta" | "agent_edge" | "immutable_field"
  | "bad_card" | "bad_checks" | "done_without_checks" | "stale_patch" | "not_found"
  | "agent_delete_foreign" | "selected_fold";

export class RuleViolation extends Error {
  constructor(public code: RuleCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "RuleViolation";
  }
}

const fail = (code: RuleCode, msg: string): never => {
  throw new RuleViolation(code, msg);
};

/** An artifact may show "done" only when every check passed and there is at least one. */
export function isDone(checks: Checks | undefined | null): boolean {
  if (!checks) return false;
  if (!(checks.total > 0) || checks.passed !== checks.total) return false;
  if (checks.items && checks.items.length > 0) {
    return checks.items.length === checks.total && checks.items.every((i) => i.ok);
  }
  return true;
}

/** Header label: never a percentage. */
export function checksLabel(checks: Pick<Checks, "passed" | "total"> | undefined | null): string {
  if (!checks || !(checks.total > 0)) return "checks 0/0";
  if (isDone(checks as Checks)) return `done · checks ${checks.passed}/${checks.total}`;
  return `checks ${checks.passed}/${checks.total}`;
}

export function validateChecks(checks: Checks): void {
  const { passed, total, items } = checks;
  if (!Number.isInteger(passed) || !Number.isInteger(total) || passed < 0 || total < 0 || passed > total) {
    fail("bad_checks", `passed=${passed} total=${total}`);
  }
  if (items && items.length > 0) {
    if (items.length !== total) fail("bad_checks", `items.length=${items.length} != total=${total}`);
    const ok = items.filter((i) => i.ok).length;
    if (ok !== passed) fail("bad_checks", `ok items=${ok} != passed=${passed}`);
  }
}

export function isAgent(a: Pick<Author, "kind">): boolean {
  return a.kind === "agent";
}

/** Ghosts of one agent that the tray shows: oldest first, at most 3. */
/** Ids referenced by any variant_set: they render inside their set, not as separate cards. */
export function variantMembers(cards: Iterable<Card>): Set<string> {
  const s = new Set<string>();
  for (const c of cards) if (c.type === "variant_set") for (const id of (c.data as { variantIds?: string[] }).variantIds ?? []) s.add(id);
  return s;
}

export function visibleGhosts(cards: Iterable<Card>, agentPeerId: string): Card[] {
  const list = [...cards];
  const members = variantMembers(list);
  const g: Card[] = [];
  for (const c of list) if (c.state === "ghost" && c.author.peerId === agentPeerId && !members.has(c.id)) g.push(c);
  g.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  return g.slice(0, MAX_VISIBLE_GHOSTS_PER_AGENT);
}

/**
 * Ghosts that count toward the per-agent limit. A variant_set counts once: its three
 * variant cards are shown inside it (L1 reading, see CONTRACT-QUESTIONS-L1.md).
 */
export function ghostCount(cards: Iterable<Card>, agentPeerId: string): number {
  const list = [...cards];
  const members = variantMembers(list);
  let n = 0;
  for (const c of list) if (c.state === "ghost" && c.author.peerId === agentPeerId && !members.has(c.id)) n++;
  return n;
}

function validateShape(card: Card): void {
  if (!card.id || typeof card.id !== "string") fail("bad_card", "missing id");
  if (!(CARD_TYPES as readonly string[]).includes(card.type)) fail("bad_card", `unknown type ${card.type}`);
  for (const k of ["x", "y", "w", "h"] as const) {
    if (typeof card[k] !== "number" || !Number.isFinite(card[k])) fail("bad_card", `${k} not finite`);
  }
  if (card.w <= 0 || card.h <= 0) fail("bad_card", "w/h must be > 0");
  if (!["ghost", "live", "folded"].includes(card.state)) fail("bad_card", `bad state ${card.state}`);
  if (card.checks) validateChecks(card.checks);
}

const IMMUTABLE: (keyof Card)[] = ["id", "type", "createdAt"];

/**
 * Validate one card change by `actor`. `before`/`after` undefined = create/delete.
 * `all` is the board before the change (for the ghost limit).
 */
export function checkCardChange(
  actor: Author,
  before: Card | undefined,
  after: Card | undefined,
  all: Iterable<Card>,
): void {
  const agent = isAgent(actor);
  if (!before && !after) return;
  if (!before && after) {
    validateShape(after);
    if (after.author.peerId !== actor.peerId || after.author.kind !== actor.kind) {
      fail("author_mismatch", `card author ${after.author.peerId} != actor ${actor.peerId}`);
    }
    if (agent) {
      if (after.state !== "ghost") fail("agent_must_ghost", "agents create cards only as ghosts");
      const list = [...all];
      const isMember = variantMembers(list).has(after.id);
      if (!isMember && ghostCount(list, actor.peerId) >= MAX_VISIBLE_GHOSTS_PER_AGENT) {
        fail("ghost_limit", `agent ${actor.peerId} already has ${MAX_VISIBLE_GHOSTS_PER_AGENT} ghosts`);
      }
    }
    return;
  }
  if (before && !after) {
    if (agent && before.author.peerId !== actor.peerId) fail("agent_delete_foreign", "agents delete only their own cards");
    return;
  }
  const b = before!, a = after!;
  validateShape(a);
  for (const k of IMMUTABLE) if (a[k] !== b[k]) fail("immutable_field", `${String(k)} cannot change`);
  if (JSON.stringify(a.author) !== JSON.stringify(b.author)) fail("immutable_field", "author cannot change");
  if (agent) {
    if (b.author.peerId !== actor.peerId) {
      const moved = a.x !== b.x || a.y !== b.y || a.parentId !== b.parentId;
      if (moved && b.author.kind === "human") fail("agent_move_human", "agents never move human cards");
      fail("agent_edit_foreign", "agents edit only cards they authored; propose a patch instead");
    }
    if (b.state === "ghost" && a.state !== "ghost") fail("agent_reveal", "only humans reveal ghosts (Drop/accept)");
    if (b.state !== "ghost" && a.state === "live" && b.state !== "live") fail("agent_reveal", "agents cannot unfold to live");
  }
}

export function checkMetaChange(actor: Author, key: keyof Meta): void {
  if (isAgent(actor)) fail("agent_meta", `agents cannot change meta.${String(key)}`);
}

export function checkEdgeChange(actor: Author, edge: Edge): void {
  if (isAgent(actor) && (edge.kind !== "proposal" || !edge.label)) {
    fail("agent_edge", "agents add only proposal edges with a reason label");
  }
}

/** Ids that anyone has selected, focused or open. */
export function heldIds(presences: Iterable<Presence>): Set<string> {
  const s = new Set<string>();
  for (const p of presences) for (const id of p.selection ?? []) s.add(id);
  return s;
}

/** Fold rule: ghost/echo cards fold when phase/focus moves on, never while held. */
export function isFoldable(card: Card, held: Set<string>): boolean {
  if (card.state === "folded") return false;
  if (!(card.state === "ghost" || card.type === "echo")) return false;
  if (held.has(card.id)) return false;
  if (card.type === "echo") {
    const t = (card.data as { target?: { cardIds?: string[] } }).target;
    if (t?.cardIds?.some((id) => held.has(id))) return false;
  }
  return true;
}

export function foldCandidates(cards: Iterable<Card>, presences: Iterable<Presence>, only?: (c: Card) => boolean): string[] {
  const held = heldIds(presences);
  const out: string[] = [];
  for (const c of cards) if (isFoldable(c, held) && (!only || only(c))) out.push(c.id);
  return out;
}

/** One-line receipt text for a folded card. */
export function receiptLine(card: Card): string {
  const d = card.data as Record<string, unknown>;
  const who = card.author.name || card.author.peerId;
  const body =
    (d.text as string) ?? (d.heard as string) ?? (d.title as string) ?? (d.summary as string) ??
    (d.prompt as string) ?? (d.question as string) ?? (d.url as string) ?? card.type;
  const one = String(body).replace(/\s+/g, " ").trim();
  return `${card.type} · ${who}: ${one.length > 80 ? one.slice(0, 79) + "…" : one}`;
}
