// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket as NodeWebSocket } from "ws";
import { MicError } from "../../src/audio/mic.ts";
import { Dock, type DockOptions } from "../../src/dock/dock.ts";
import { generateRoomSecret } from "../../src/room/secret.ts";
import type { DockMessage } from "../../src/shell/messages.ts";
import { startFakeBridge, type FakeBridge, type FakeBridgeOptions } from "../fakes/fakeBridge.ts";
import { fakeEngine, fakeTrack } from "../fakes/fakeSpeech.ts";

const PEER = "AAAAAAAAAAAAAAAA";
let bridge: FakeBridge | undefined;
let dock: Dock | undefined;
afterEach(async () => {
  dock?.destroy();
  await bridge?.close();
  bridge = dock = undefined;
});

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`)!;
const button = (id: string) => $<HTMLButtonElement>(id);
const state = () => $("bridge-state").dataset.state;

async function setup(bridgeOptions: FakeBridgeOptions = {}, extra: Partial<DockOptions> = {}) {
  bridge = await startFakeBridge(bridgeOptions);
  const root = document.createElement("main");
  document.body.replaceChildren(root);
  const engine = fakeEngine();
  const tracks: ReturnType<typeof fakeTrack>[] = [];
  const toRoom: DockMessage[] = [];
  const stored = new Map<string, string>();
  dock = new Dock({
    root, surface: "side_panel", origin: "https://addon.example.com", pageUrl: "https://addon.example.com/sidepanel.html",
    lang: "en-US", peerId: PEER, engine, bridgeUrl: bridge.url, WebSocketImpl: NodeWebSocket as unknown as typeof WebSocket,
    capture: async () => (tracks.push(fakeTrack()), tracks.at(-1)!),
    sendToRoom: (m) => toRoom.push(m),
    storage: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => void stored.set(k, v) },
    ...extra,
  });
  return { dock, bridge, engine, tracks, toRoom, stored };
}

async function connected(options: FakeBridgeOptions = {}, extra: Partial<DockOptions> = {}) {
  const ctx = await setup(options, extra);
  await ctx.dock.setRoom(generateRoomSecret());
  button("connect").click();
  await vi.waitFor(() => expect(state()).toBe("granted"));
  return ctx;
}

async function listening() {
  const ctx = await connected();
  button("listen").click();
  await vi.waitFor(() => expect($("listen-state").textContent).toBe("Listening to your mic"));
  return ctx;
}

describe("My Agent dock", () => {
  it("does not touch the bridge or mic until the user asks", async () => {
    const { dock, bridge, tracks } = await setup();
    expect(button("connect").disabled).toBe(true);
    await dock.setRoom(generateRoomSecret());
    await new Promise((r) => setTimeout(r, 50));
    expect(bridge.open).toBe(0);
    expect(tracks).toHaveLength(0);
    expect(button("listen").disabled).toBe(true);
  });

  it("shows pending approval, then the granted consent scopes", async () => {
    const { dock, bridge } = await setup({ approval: "manual" });
    await dock.setRoom(generateRoomSecret());
    button("connect").click();
    await vi.waitFor(() => expect($("bridge-state").textContent).toMatch(/approve/));
    expect($("consent").textContent).toBe("No consent given");
    expect(button("listen").disabled).toBe(true);
    expect(button("disconnect").disabled).toBe(false);
    bridge.consent(true);
    await vi.waitFor(() => expect(state()).toBe("granted"));
    expect($("consent").textContent).toBe("You allowed: canvas, transcript");
    expect(bridge.of("hello")[0]).toMatchObject({ shell: "meet", peerId: PEER, origin: "https://addon.example.com" });
    expect((bridge.of("hello")[0]!.roomId as string)).toHaveLength(22);
  });

  it("sends owner transcripts, interim and final, from the mic track", async () => {
    const { bridge, engine, tracks } = await listening();
    expect(engine.sessions[0]!.track).toBe(tracks[0]);
    engine.say("make the", false);
    engine.say("make the header blue", true);
    await vi.waitFor(() => expect(bridge.of("transcript")).toHaveLength(2));
    expect(bridge.of("transcript").map((m) => [m.text, m.final, m.isOwner, m.speakerPeerId])).toEqual([
      ["make the", false, true, PEER], ["make the header blue", true, true, PEER],
    ]);
  });

  it("whispers typed text to the owner's agent", async () => {
    const { bridge } = await connected();
    $<HTMLTextAreaElement>("whisper").value = "  try a darker variant  ";
    button("whisper-send").click();
    await vi.waitFor(() => expect(bridge.of("transcript")).toHaveLength(1));
    expect(bridge.of("transcript")[0]).toMatchObject({ text: "try a darker variant", final: true, isOwner: true });
    expect($<HTMLTextAreaElement>("whisper").value).toBe("");
  });

  it("disconnect stops the mic, closes the socket and disables input", async () => {
    const { bridge, engine, tracks } = await listening();
    button("disconnect").click();
    expect(tracks[0]!.stopped).toBe(true);
    expect(engine.sessions[0]!.aborted).toBe(true);
    await vi.waitFor(() => expect(bridge.open).toBe(0));
    expect(state()).toBe("disconnected");
    expect(button("listen").disabled).toBe(true);
    expect(button("whisper-send").disabled).toBe(true);
  });

  it("stops the mic when Hermes goes away", async () => {
    const { bridge, tracks } = await listening();
    await bridge.close();
    await vi.waitFor(() => expect(state()).toBe("disconnected"));
    expect(tracks[0]!.stopped).toBe(true);
  });

  it("muting my agent stops the mic, blocks whispers and hides its messages", async () => {
    const { bridge, tracks, stored } = await listening();
    document.querySelector<HTMLInputElement>('[data-agent="own"]')!.click();
    expect(tracks[0]!.stopped).toBe(true);
    expect(button("listen").disabled).toBe(true);
    $<HTMLTextAreaElement>("whisper").value = "psst";
    button("whisper-send").click();
    bridge.send({ type: "status", text: "muted noise" });
    await new Promise((r) => setTimeout(r, 80));
    expect(bridge.of("transcript")).toHaveLength(0);
    expect($("agent-status").textContent).toBe("");
    expect(JSON.parse(stored.get("hermes-room/dock-prefs")!).ownMuted).toBe(true);
  });

  it("mutes peers' agents one at a time and tells the Room", async () => {
    const { dock, toRoom } = await connected();
    dock.handleRoomMessage({ type: "room.agents", agents: [
      { peerId: "MINEMINEMINEMINE", name: "Mine", ownerPeerId: PEER },
      { peerId: "BBBBBBBBBBBBBBBB", name: "<img src=x onerror=alert(1)>" },
      { peerId: "CCCCCCCCCCCCCCCC", name: "Cleo's agent" },
    ] });
    expect([...document.querySelectorAll<HTMLInputElement>("[data-agent]")].map((b) => b.dataset.agent)).toEqual(["own", "BBBBBBBBBBBBBBBB", "CCCCCCCCCCCCCCCC"]);
    expect(document.querySelector("img")).toBeNull(); // peer-supplied names are text
    document.querySelector<HTMLInputElement>('[data-agent="CCCCCCCCCCCCCCCC"]')!.click();
    expect(toRoom.at(-1)).toEqual({ type: "dock.prefs", headsDown: false, mutedAgents: ["CCCCCCCCCCCCCCCC"] });
    document.querySelector<HTMLInputElement>('[data-agent="own"]')!.click();
    expect(toRoom.at(-1)).toEqual({ type: "dock.prefs", headsDown: false, mutedAgents: ["CCCCCCCCCCCCCCCC", "MINEMINEMINEMINE"] });
  });

  it("heads-down holds agent messages until switched off, and tells the Room", async () => {
    const { bridge, toRoom } = await connected();
    $<HTMLInputElement>("heads-down").click();
    expect(toRoom.at(-1)).toMatchObject({ type: "dock.prefs", headsDown: true });
    bridge.send({ type: "echo", heard: "blue header", intent: "patch card" });
    bridge.send({ type: "run_request", id: "r1", summary: "run tests", estSec: 20 });
    await vi.waitFor(() => expect($("held").textContent).toBe("2 waiting while heads-down"));
    expect($("echo").textContent).toBe("");
    expect($("runs").children).toHaveLength(0);
    $<HTMLInputElement>("heads-down").click();
    expect($("echo").textContent).toContain("blue header");
    expect($("runs").textContent).toContain("Approve or deny in Hermes");
    expect($("held").textContent).toBe("");
    // The dock never answers a run request itself.
    expect(bridge.received.map((m) => m.type)).toEqual(["hello"]);
  });

  it("offers invite entry instead of a dead Start Room button without a Meet session", async () => {
    const { dock } = await setup();
    expect(button("start-room").hidden).toBe(true);
    const secret = generateRoomSecret();
    $<HTMLInputElement>("invite").value = secret;
    button("use-invite").click();
    await vi.waitFor(() => expect(dock.roomSecret).toBe(secret));
  });

  it("says so when a card meant for the Room page lands in the dock", async () => {
    const { bridge } = await connected();
    document.querySelector<HTMLInputElement>('[data-agent="own"]')!.click();
    bridge.send({ type: "propose", card: { id: "c" } });
    await vi.waitFor(() => expect($("misrouted").textContent).toMatch(/not on the board/));
  });

  it("adopts the identity announced by the Room and asks to reconnect", async () => {
    const { dock, bridge } = await connected();
    dock.handleRoomMessage({ type: "room.identity", peerId: "ZZZZZZZZZZZZZZZZ" });
    expect(state()).toBe("disconnected");
    button("connect").click();
    await vi.waitFor(() => expect(bridge.of("hello")).toHaveLength(2));
    expect(bridge.of("hello")[1]!.peerId).toBe("ZZZZZZZZZZZZZZZZ");
  });

  it("offers the own-tab fallback when the panel cannot get the mic, and disconnects before opening it", async () => {
    const opened: string[] = [];
    const { dock, bridge } = await connected({}, {
      capture: async () => { throw new MicError("blocked_by_frame"); },
      openTab: (url) => (opened.push(url), true),
    });
    button("listen").click();
    await vi.waitFor(() => expect($("listen-error").textContent).toMatch(/own tab/));
    button("open-tab").click();
    await vi.waitFor(() => expect(bridge.open).toBe(0));
    expect(opened[0]).toBe(`https://addon.example.com/dock.html#room=${dock.roomSecret}&peer=${PEER}`);
  });

  it("shows the link to copy by hand when the clipboard is blocked", async () => {
    const { dock } = await connected({}, { copy: async () => { throw new Error("blocked"); } });
    button("copy-link").click();
    await vi.waitFor(() => expect($<HTMLInputElement>("tab-link").hidden).toBe(false));
    expect($<HTMLInputElement>("tab-link").value).toContain(dock.roomSecret!);
  });
});
