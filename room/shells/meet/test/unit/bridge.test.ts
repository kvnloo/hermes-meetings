import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket as NodeWebSocket } from "ws";
import { BridgeClient, type BridgeState } from "../../src/bridge/client.ts";
import { parseAgentMessage } from "../../src/bridge/protocol.ts";
import { BRIDGE_URL } from "../../src/config.ts";
import { startFakeBridge, type FakeBridge, type FakeBridgeOptions } from "../fakes/fakeBridge.ts";

let bridge: FakeBridge | undefined;
afterEach(async () => {
  await bridge?.close();
  bridge = undefined;
});

async function client(options: FakeBridgeOptions = {}) {
  bridge = await startFakeBridge(options);
  const states: BridgeState[] = [];
  const messages: unknown[] = [];
  const c = new BridgeClient({
    roomId: "room-id", peerId: "AAAAAAAAAAAAAAAA", origin: "https://addon.example.com", url: bridge.url,
    WebSocketImpl: NodeWebSocket as unknown as typeof WebSocket,
    onState: (s) => states.push(s), onMessage: (m) => messages.push(m),
  });
  return { c, states, messages, bridge };
}

describe("bridge client (CONTRACT §5)", () => {
  it("targets the contract's loopback endpoint", () => {
    expect(BRIDGE_URL).toBe("ws://127.0.0.1:8797/bridge");
  });

  it("sends hello, waits for the owner's approval, and sends nothing before it", async () => {
    const { c, states, bridge } = await client({ approval: "manual" });
    c.connect();
    await vi.waitFor(() => expect(bridge.received).toHaveLength(1));
    expect(bridge.received[0]).toEqual({ v: 0, type: "hello", roomId: "room-id", peerId: "AAAAAAAAAAAAAAAA", origin: "https://addon.example.com", shell: "meet" });
    expect(c.state).toBe("awaiting_consent");
    expect(c.sendTranscript("too early", true)).toBe(false);
    bridge.consent(true);
    await vi.waitFor(() => expect(c.state).toBe("granted"));
    expect(c.scopes).toEqual(["canvas", "transcript"]);
    expect(states).toEqual(["connecting", "awaiting_consent", "granted"]);
    expect(c.sendTranscript("build the thing", true, 123)).toBe(true);
    await vi.waitFor(() => expect(bridge.of("transcript")).toHaveLength(1));
    expect(bridge.of("transcript")[0]).toEqual({ v: 0, type: "transcript", speakerPeerId: "AAAAAAAAAAAAAAAA", isOwner: true, text: "build the thing", final: true, ts: 123, token: "tab-token-1" });
    expect(bridge.received.map((m) => m.type)).toEqual(["hello", "transcript"]);
  });

  it("sends no transcript without the transcript scope", async () => {
    const { c, bridge } = await client({ scopes: ["canvas"] });
    c.connect();
    await vi.waitFor(() => expect(c.state).toBe("granted"));
    expect(c.sendTranscript("x", true)).toBe(false);
    expect(bridge.of("transcript")).toHaveLength(0);
  });

  it("closes on denial", async () => {
    const { c, bridge } = await client({ approval: "deny" });
    c.connect();
    await vi.waitFor(() => expect(c.state).toBe("denied"));
    await vi.waitFor(() => expect(bridge.open).toBe(0));
    expect(c.sendTranscript("x", true)).toBe(false);
  });

  it("forgets consent on disconnect and requires a new hello", async () => {
    const { c, bridge } = await client();
    c.connect();
    await vi.waitFor(() => expect(c.state).toBe("granted"));
    c.disconnect();
    expect(c.state).toBe("disconnected");
    expect(c.sendTranscript("x", true)).toBe(false);
    await vi.waitFor(() => expect(bridge.open).toBe(0));
    c.connect();
    await vi.waitFor(() => expect(bridge.of("hello")).toHaveLength(2));
  });

  it("reports a bridge that refuses this origin as unreachable", async () => {
    const { c } = await client({ allowedOrigins: ["https://other.example.com"] });
    c.connect();
    await vi.waitFor(() => expect(c.state).toBe("unreachable"));
  });

  it("drops malformed frames", async () => {
    const { c, bridge, messages } = await client();
    c.connect();
    await vi.waitFor(() => expect(c.state).toBe("granted"));
    bridge.sendRaw("not json");
    bridge.sendRaw("null");
    bridge.send({ type: "echo", heard: 1 });
    bridge.send({ v: 1, type: "status", text: "wrong version" });
    bridge.send({ type: "status", text: "ok", checks: { passed: 1, total: 2 } });
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toEqual({ type: "status", text: "ok", checks: { passed: 1, total: 2 } });
    expect(parseAgentMessage(JSON.stringify({ v: 0, type: "consent", granted: true }))).toBeNull();
  });
});
