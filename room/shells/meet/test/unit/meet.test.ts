// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dock } from "../../src/dock/dock.ts";
import { ROOM_FRAME_ALLOW, startMainStage } from "../../src/meet/mainstage.ts";
import { connectSidePanel } from "../../src/meet/sidepanel.ts";
import { generateRoomSecret } from "../../src/room/secret.ts";
import { encodeStartingState, readRoomSecret } from "../../src/room/startingState.ts";
import { envelope } from "../../src/shell/messages.ts";
import { fakeMeet, meetError } from "../fakes/fakeMeet.ts";

const PAGE = "https://addon.example.com/sidepanel.html";
const config = { cloudProjectNumber: "000000000000", roomUrl: "https://room.example.com", roomIsPlaceholder: false };
const PEER = "AAAAAAAAAAAAAAAA";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`)!;
const root = () => {
  const el = document.createElement("main");
  document.body.replaceChildren(el);
  return el;
};

async function openSidePanel(meet: ReturnType<typeof fakeMeet>) {
  const el = root();
  return connectSidePanel(meet.sdk, config, PAGE, async (hooks) =>
    new Dock({ root: el, surface: "side_panel", origin: "https://addon.example.com", pageUrl: PAGE, lang: "en-US", peerId: PEER, engine: null, ...hooks }),
  );
}

describe("side panel: Start Room", () => {
  it("creates a session and starts the activity with a fresh secret in the starting state", async () => {
    const meet = fakeMeet();
    const dock = await openSidePanel(meet);
    expect(meet.projects).toEqual(["000000000000"]);
    expect(dock.roomSecret).toBeNull();
    expect(meet.startCalls).toHaveLength(0);
    $("start-room").click();
    await vi.waitFor(() => expect(dock.roomSecret).not.toBeNull());
    expect(meet.startCalls).toHaveLength(1);
    const state = meet.startCalls[0]!;
    expect(state.mainStageUrl).toBe("https://addon.example.com/mainstage.html");
    expect(state.sidePanelUrl).toBe(PAGE);
    expect(readRoomSecret(state)).toBe(dock.roomSecret);
    expect(`${state.mainStageUrl}${state.sidePanelUrl}`).not.toContain(dock.roomSecret);
    expect($("room-state").textContent).toMatch(/ready/);
    expect(document.body.textContent).not.toContain(dock.roomSecret);
  });

  it("uses a pasted invite link, and rejects junk without starting anything", async () => {
    const meet = fakeMeet();
    const dock = await openSidePanel(meet);
    $<HTMLInputElement>("invite").value = "nonsense";
    $("start-room").click();
    await vi.waitFor(() => expect($("room-error").textContent).toMatch(/not a Room invite link/));
    expect(meet.startCalls).toHaveLength(0);
    const secret = generateRoomSecret();
    $<HTMLInputElement>("invite").value = `https://room.example.com/r#${secret}`;
    $("start-room").click();
    await vi.waitFor(() => expect(dock.roomSecret).toBe(secret));
    expect(readRoomSecret(meet.startCalls[0])).toBe(secret);
  });

  it("lets the user retry after cancelling Meet's start dialog", async () => {
    const meet = fakeMeet();
    const dock = await openSidePanel(meet);
    meet.startError = meetError("UserCancelled");
    $("start-room").click();
    await vi.waitFor(() => expect($("room-error").textContent).toMatch(/Cancelled/));
    expect(dock.roomSecret).toBeNull();
    expect($<HTMLButtonElement>("start-room").disabled).toBe(false);
    meet.startError = null;
    $("start-room").click();
    await vi.waitFor(() => expect(dock.roomSecret).not.toBeNull());
  });

  it("joins the running activity's Room instead of replacing it", async () => {
    const meet = fakeMeet();
    const secret = generateRoomSecret();
    meet.state = encodeStartingState(secret, PAGE);
    const dock = await openSidePanel(meet);
    expect(dock.roomSecret).toBe(secret);
    $("start-room").click();
    await vi.waitFor(() => expect($<HTMLButtonElement>("start-room").disabled).toBe(false));
    expect(meet.startCalls).toHaveLength(0);
    $<HTMLInputElement>("invite").value = generateRoomSecret();
    $("start-room").click();
    await vi.waitFor(() => expect($("room-error").textContent).toMatch(/different Room/));
    expect(dock.roomSecret).toBe(secret);
  });

  it("refuses to run without a Cloud project number", async () => {
    const meet = fakeMeet();
    await expect(connectSidePanel(meet.sdk, { ...config, cloudProjectNumber: "" }, PAGE, async () => { throw new Error("unused"); })).rejects.toThrow(/VITE_CLOUD_PROJECT_NUMBER/);
    expect(meet.projects).toEqual([]);
  });
});

describe("main stage", () => {
  const stage = async (meet: ReturnType<typeof fakeMeet>, cfg = config) => {
    const el = root();
    return { el, frame: await startMainStage(meet.sdk, cfg, el) };
  };
  afterEach(() => document.body.replaceChildren());

  it("reads the secret from the starting state and mounts the Room with shell=meet", async () => {
    const meet = fakeMeet();
    const secret = generateRoomSecret();
    meet.state = encodeStartingState(secret, PAGE);
    const { frame } = await stage(meet);
    const url = new URL(frame!.src);
    expect(url.origin).toBe("https://room.example.com");
    expect(url.pathname).toBe("/r");
    expect(url.searchParams.get("shell")).toBe("meet");
    expect(url.hash).toBe(`#${secret}`);
    expect(frame!.referrerPolicy).toBe("no-referrer");
    expect($("placeholder")).toBeNull();
    $("open-dock").click();
    await vi.waitFor(() => expect(meet.sidePanelLoads).toBe(1));
  });

  it("never delegates microphone, camera or display capture to the Room frame", async () => {
    const meet = fakeMeet();
    meet.state = encodeStartingState(generateRoomSecret(), PAGE);
    const { frame } = await stage(meet);
    expect(frame!.allow).toBe(ROOM_FRAME_ALLOW);
    expect(frame!.allow).not.toMatch(/microphone|camera|display-capture/);
  });

  it("clearly marks the placeholder mount when no Ripple canvas build is configured", async () => {
    const meet = fakeMeet();
    meet.state = encodeStartingState(generateRoomSecret(), PAGE);
    const { frame } = await stage(meet, { ...config, roomUrl: "http://localhost:5173", roomIsPlaceholder: true });
    expect($("placeholder").textContent).toMatch(/^PLACEHOLDER MOUNT/);
    expect(frame!.src).toMatch(/^http:\/\/localhost:5173\/r\?shell=meet#/);
  });

  it("mounts nothing without a valid invite", async () => {
    const meet = fakeMeet();
    meet.state = { additionalData: "{}" };
    const { frame } = await stage(meet);
    expect(frame).toBeNull();
    expect(document.querySelector("iframe")).toBeNull();
    expect($("no-room")).not.toBeNull();
  });

  describe("shell message relay", () => {
    let meet: ReturnType<typeof fakeMeet>;
    let frame: HTMLIFrameElement;
    let posted: unknown[][];
    beforeEach(async () => {
      meet = fakeMeet();
      meet.state = encodeStartingState(generateRoomSecret(), PAGE);
      frame = (await stage(meet)).frame!;
      posted = [];
      const inner = { postMessage: (...args: unknown[]) => posted.push(args) };
      Object.defineProperty(frame, "contentWindow", { value: inner, configurable: true });
    });
    const fromRoom = (data: unknown, origin = "https://room.example.com", source: unknown = frame.contentWindow) => {
      const event = new MessageEvent("message", { data, origin });
      Object.defineProperty(event, "source", { value: source });
      window.dispatchEvent(event);
    };

    it("forwards Room messages to the dock only from the Room frame and origin", async () => {
      meet.toSide.length = 0;
      const msg = envelope({ type: "room.identity", peerId: PEER });
      fromRoom(msg, "https://evil.example.com");
      fromRoom(msg, "https://room.example.com", window);
      fromRoom({ type: "room.identity", peerId: PEER });
      fromRoom(msg);
      await vi.waitFor(() => expect(meet.toSide).toHaveLength(1));
      expect(JSON.parse(meet.toSide[0]!)).toEqual(msg);
    });

    it("forwards dock prefs to the Room with an explicit target origin, and replays them", async () => {
      const prefs = envelope({ type: "dock.prefs", headsDown: true, mutedAgents: [PEER] });
      meet.handlers.main!({ originator: "MAIN_STAGE", payload: JSON.stringify(prefs) });
      meet.handlers.main!({ originator: "SIDE_PANEL", payload: "garbage" });
      expect(posted).toHaveLength(0);
      meet.handlers.main!({ originator: "SIDE_PANEL", payload: JSON.stringify(prefs) });
      fromRoom(envelope({ type: "room.ready" }));
      expect(posted).toEqual([[prefs, "https://room.example.com"], [prefs, "https://room.example.com"]]);
    });

    it("replays identity and roster to a reopened dock", async () => {
      fromRoom(envelope({ type: "room.identity", peerId: PEER }));
      fromRoom(envelope({ type: "room.agents", agents: [{ peerId: "BBBBBBBBBBBBBBBB", name: "Sam's agent" }] }));
      await vi.waitFor(() => expect(meet.toSide.length).toBeGreaterThanOrEqual(3));
      meet.toSide.length = 0;
      meet.handlers.main!({ originator: "SIDE_PANEL", payload: JSON.stringify(envelope({ type: "dock.hello" })) });
      await vi.waitFor(() => expect(meet.toSide.map((p) => JSON.parse(p).type)).toEqual(["room.identity", "room.agents", "room.ready"]));
    });
  });
});
