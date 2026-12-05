// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OwnerListener, type ListenFailure } from "../../src/audio/listener.ts";
import { captureOwnerMic, MicError, OWNER_MIC_CONSTRAINTS } from "../../src/audio/mic.ts";
import { onDeviceEngine } from "../../src/audio/recognizer.ts";
import { Dock } from "../../src/dock/dock.ts";
import { startMainStage } from "../../src/meet/mainstage.ts";
import { connectSidePanel } from "../../src/meet/sidepanel.ts";
import { fakeMeet } from "../fakes/fakeMeet.ts";
import { fakeEngine, fakeTrack } from "../fakes/fakeSpeech.ts";

afterEach(() => vi.unstubAllGlobals());

const media = (track: MediaStreamTrack) => ({ getUserMedia: vi.fn(async () => ({ getAudioTracks: () => [track] }) as unknown as MediaStream) });

describe("owner-mic-only capture", () => {
  it("asks getUserMedia for this device's audio only", async () => {
    const track = fakeTrack();
    const m = media(track);
    expect(await captureOwnerMic(m)).toBe(track);
    expect(m.getUserMedia).toHaveBeenCalledExactlyOnceWith(OWNER_MIC_CONSTRAINTS);
    expect(OWNER_MIC_CONSTRAINTS.video).toBe(false);
    expect(JSON.stringify(OWNER_MIC_CONSTRAINTS)).not.toMatch(/deviceId|chromeMediaSource|display/);
  });

  it("tells a frame-policy block apart from a user denial", async () => {
    const deny = { getUserMedia: async () => { throw Object.assign(new Error(), { name: "NotAllowedError" }); } };
    const doc = (allowed: boolean) => ({ featurePolicy: { allowsFeature: () => allowed } }) as unknown as Document;
    await expect(captureOwnerMic(deny, doc(false))).rejects.toMatchObject({ reason: "blocked_by_frame" });
    await expect(captureOwnerMic(deny, doc(true))).rejects.toMatchObject({ reason: "denied" });
  });

  it("end to end with a recording fake SDK: the mic comes only from getUserMedia, and no Meet media surface is touched", async () => {
    const meet = fakeMeet();
    const track = fakeTrack();
    const m = media(track);
    const display = vi.fn();
    const peer = vi.fn();
    vi.stubGlobal("navigator", { language: "en-US", mediaDevices: { ...m, getDisplayMedia: display } });
    vi.stubGlobal("RTCPeerConnection", peer);
    const engine = fakeEngine();
    const root = document.createElement("main");
    document.body.replaceChildren(root);
    const config = { cloudProjectNumber: "000000000000", roomUrl: "https://room.example.com", roomIsPlaceholder: false };
    const page = "https://addon.example.com/sidepanel.html";
    class Socket {
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose = null;
      onerror = null;
      sent: string[] = [];
      static last: Socket;
      constructor() { Socket.last = this; queueMicrotask(() => this.onopen?.()); }
      send(data: string) {
        this.sent.push(data);
        if (JSON.parse(data).type === "hello") queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ v: 0, type: "consent", granted: true, token: "t", scopes: ["transcript"] }) }));
      }
      close() {}
    }
    const dock = await connectSidePanel(meet.sdk, config, page, async (hooks) =>
      // No `capture` override: this exercises the real captureOwnerMic.
      new Dock({ root, surface: "side_panel", origin: "https://addon.example.com", pageUrl: page, lang: "en-US", peerId: "AAAAAAAAAAAAAAAA", engine, WebSocketImpl: Socket as unknown as typeof WebSocket, ...hooks }),
    );
    const $ = (id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
    $("start-room").click();
    await vi.waitFor(() => expect(dock.roomSecret).not.toBeNull());
    $("connect").click();
    await vi.waitFor(() => expect($("bridge-state").dataset.state).toBe("granted"));
    expect(m.getUserMedia).not.toHaveBeenCalled();
    $("listen").click();
    await vi.waitFor(() => expect(engine.sessions).toHaveLength(1));
    engine.say("hello", true);
    expect(Socket.last.sent.map((s) => JSON.parse(s).type)).toEqual(["hello", "transcript"]);
    expect(m.getUserMedia).toHaveBeenCalledExactlyOnceWith(OWNER_MIC_CONSTRAINTS);
    expect(engine.sessions[0]!.track).toBe(track);
    const stage = document.createElement("main");
    document.body.append(stage);
    await startMainStage(meet.sdk, config, stage);
    expect(display).not.toHaveBeenCalled();
    expect(peer).not.toHaveBeenCalled();
    expect(m.getUserMedia).toHaveBeenCalledTimes(1);

    const allowed = new Set([
      "sdk.addon", "addon.createAddonSession", "session.createSidePanelClient", "session.createMainStageClient",
      "sidePanel.getActivityStartingState", "sidePanel.startActivity", "sidePanel.notifyMainStage", "sidePanel.on",
      "mainStage.getActivityStartingState", "mainStage.notifySidePanel", "mainStage.loadSidePanel", "mainStage.on",
    ]);
    expect(meet.touched.length).toBeGreaterThan(5);
    expect([...new Set(meet.touched)].filter((t) => !allowed.has(t))).toEqual([]);
    dock.destroy();
    expect(track.stopped).toBe(true);
  });

  it("source contains no other capture path and no Meet media API", () => {
    const src = join(import.meta.dirname, "../../src");
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(15);
    const forbidden = /getDisplayMedia|RTCPeerConnection|RTCDataChannel|captureStream|createMediaStreamSource|createMediaElementSource|MediaRecorder|MeetMediaApi|meet\.googleapis\.com|media-api|createCoWatchingClient|createCoDoingClient/;
    const users: string[] = [];
    for (const file of files) {
      const text = readFileSync(join(src, file), "utf8");
      expect(text, file).not.toMatch(forbidden);
      if (/\.getUserMedia\(/.test(text)) users.push(file);
    }
    expect(users).toEqual([join("audio", "mic.ts")]);
    const pkg = JSON.parse(readFileSync(join(src, "../package.json"), "utf8"));
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(Object.keys(pkg.devDependencies)).not.toContain("@googleworkspace/meet-addons");
  });
});

describe("on-device recognition only", () => {
  function recognitionClass({ local }: { local: boolean }) {
    const calls: unknown[] = [];
    class Recognition {
      static available = local ? async (o: unknown) => (calls.push(o), "downloadable") : undefined;
      static install = local ? async (o: unknown) => (calls.push(o), true) : undefined;
      lang = ""; continuous = false; interimResults = false;
    }
    if (local) Object.defineProperty(Recognition.prototype, "processLocally", { value: false, writable: true });
    return { Recognition, calls };
  }

  it("offers no engine where speech could only go to a cloud service", () => {
    expect(onDeviceEngine({})).toBeNull();
    expect(onDeviceEngine({ webkitSpeechRecognition: recognitionClass({ local: false }).Recognition })).toBeNull();
  });

  it("demands processLocally for availability, install and every session", async () => {
    const { Recognition, calls } = recognitionClass({ local: true });
    const engine = onDeviceEngine({ webkitSpeechRecognition: Recognition })!;
    await engine.status("en-US");
    await engine.install("en-US");
    expect(calls).toEqual([{ langs: ["en-US"], processLocally: true }, { langs: ["en-US"], processLocally: true }]);
    expect(engine.create("en-US")).toMatchObject({ processLocally: true, continuous: true, interimResults: true, lang: "en-US" });
  });

  function listener(engine: ReturnType<typeof fakeEngine> | null, capture?: () => Promise<MediaStreamTrack>) {
    const failures: ListenFailure[] = [];
    const texts: string[] = [];
    const track = fakeTrack();
    let now = 0;
    const l = new OwnerListener({ engine, lang: "en-US", capture: capture ?? (async () => track), onText: (t) => texts.push(t), onState: () => {}, onFailure: (r) => failures.push(r), now: () => (now += 100) });
    return { l, failures, texts, track };
  }

  it("never opens the mic if recognition cannot run locally", async () => {
    const capture = vi.fn();
    const none = listener(null, capture);
    await none.l.start();
    const unavailable = listener(fakeEngine("unavailable"), capture);
    await unavailable.l.start();
    const engine = fakeEngine("downloadable");
    engine.installResult = false;
    const failed = listener(engine, capture);
    await failed.l.start();
    expect([none.failures, unavailable.failures, failed.failures]).toEqual([["unsupported"], ["unavailable"], ["install_failed"]]);
    expect(capture).not.toHaveBeenCalled();
  });

  it("releases a mic granted after the user already pressed stop", async () => {
    let grant!: (t: MediaStreamTrack) => void;
    const engine = fakeEngine();
    const { l, track } = listener(engine, () => new Promise((r) => (grant = r)));
    const started = l.start();
    await vi.waitFor(() => expect(grant).toBeDefined());
    l.stop();
    grant(track);
    await started;
    expect(track.stopped).toBe(true);
    expect(engine.sessions).toHaveLength(0);
  });

  it("restarts an ended session on the same track but gives up on a tight loop", async () => {
    const engine = fakeEngine();
    const { l, failures, track } = listener(engine);
    await l.start();
    engine.sessions.at(-1)!.onend!();
    expect(engine.sessions).toHaveLength(2);
    expect(engine.sessions[1]!.track).toBe(track);
    for (let i = 0; i < 10; i++) engine.sessions.at(-1)!.onend?.();
    expect(failures).toEqual(["recognition_failed"]);
    expect(l.state).toBe("off");
    expect(track.stopped).toBe(true);
  });

  it("stops on fatal recognition errors, ignores silence, and reports mic errors", async () => {
    const engine = fakeEngine();
    const a = listener(engine);
    await a.l.start();
    engine.sessions[0]!.onerror!({ error: "no-speech" });
    expect(a.l.state).toBe("listening");
    engine.sessions[0]!.onerror!({ error: "service-not-allowed" });
    expect(a.failures).toEqual(["recognition_failed"]);
    const b = listener(fakeEngine(), async () => { throw new MicError("denied"); });
    await b.l.start();
    expect(b.failures).toEqual(["denied"]);
  });
});
