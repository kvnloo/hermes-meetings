/** A BridgeClient stand-in for tests and dev (`?bridge=mock`). Records sent messages. */
import type { BridgeClient } from "./transport";
import type { AgentToPage, PageToAgent } from "./types";

export class MockBridge implements BridgeClient {
  sent: PageToAgent[] = [];
  private handlers = new Set<(m: AgentToPage) => void>();
  constructor(public agent: { peerId: string; name: string }) {}
  send(msg: PageToAgent): void { this.sent.push(msg); }
  onMessage(h: (m: AgentToPage) => void): () => void {
    this.handlers.add(h);
    return () => this.handlers.delete(h);
  }
  /** Simulate a message from the owner's agent. */
  emit(msg: AgentToPage): void { for (const h of this.handlers) h(msg); }
}
