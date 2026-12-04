import { expect, test } from "@playwright/test";
import { startFakeBridge, type FakeBridge } from "../fakes/fakeBridge.ts";
import { ADDON, frameByUrl, HOST, prepare, ROOM, startSites } from "./harness.ts";

let sites: Awaited<ReturnType<typeof startSites>>;
let bridge: FakeBridge;

test.beforeAll(async () => {
  sites = await startSites();
});
test.afterAll(() => sites.close());
test.beforeEach(async () => {
  sites.log.length = 0;
  // The contract's real endpoint: the build under test has no override.
  bridge = await startFakeBridge({ port: 8797, allowedOrigins: [ADDON] });
});
test.afterEach(() => bridge.close());

test("Start Room hands the secret over in starting state; the main stage mounts the Room with shell=meet", async ({ page, context, browser }) => {
  const { problems, external } = await prepare(context);
  page.on("console", (m) => m.type() === "error" && problems.push(m.text()));
  await page.goto(`${HOST}/host.html`);
  const side = page.frameLocator("#side");
  await expect(side.getByTestId("room-state")).toHaveText("No Room yet");
  await side.getByTestId("start-room").click();
  await expect(side.getByTestId("room-state")).toHaveText(/ready/);

  const activity = await page.evaluate(() => (window as any).activity);
  const { secret } = JSON.parse(activity.additionalData);
  expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(activity.mainStageUrl).toBe(`${ADDON}/mainstage.html`);
  expect(activity.sidePanelUrl).toBe(`${ADDON}/sidepanel.html`);

  const room = await frameByUrl(page, `${ROOM}/r`);
  await room.waitForFunction(() => (window as any).seen);
  expect(await room.evaluate(() => (window as any).seen)).toMatchObject({ shell: "meet", secret, href: `${ROOM}/r?shell=meet#${secret}` });
  expect(await room.evaluate(() => (window as any).policy)).toEqual({ microphone: false, camera: false, "display-capture": false });
  const stage = page.frameLocator("#main");
  await expect(stage.getByTestId("placeholder")).toHaveCount(0);
  await expect(stage.getByTestId("room-frame")).toBeVisible();

  // Someone else in the call accepts the activity: same starting state, fresh browser.
  const other = await browser.newContext();
  await prepare(other);
  const joiner = await other.newPage();
  await joiner.goto(`${HOST}/host.html#join=${encodeURIComponent(JSON.stringify(activity))}`);
  const theirRoom = await frameByUrl(joiner, `${ROOM}/r`);
  await theirRoom.waitForFunction(() => (window as any).seen);
  expect(await theirRoom.evaluate(() => (window as any).seen.secret)).toBe(secret);
  await expect(joiner.frameLocator("#side").getByTestId("room-state")).toHaveText(/ready/);
  await other.close();

  // No web server (add-on, Meet host or Room) ever receives the secret in a URL or header.
  expect(sites.log.length).toBeGreaterThan(5);
  expect(sites.log.filter((l) => l.includes(secret))).toEqual([]);
  expect(sites.log.some((l) => l.startsWith(`${ROOM} /r?shell=meet `))).toBe(true);
  expect(new Set(external)).toEqual(new Set(["https://www.gstatic.com/meetjs/addons/1.1.0/meet.addons.js"]));
  expect(problems, "console errors, including CSP violations").toEqual([]);
});

test("dock connects to the local bridge and sends only the owner's getUserMedia mic", async ({ page, context }) => {
  const { problems } = await prepare(context);
  page.on("console", (m) => m.type() === "error" && problems.push(m.text()));
  await page.goto(`${HOST}/host.html`);
  const side = page.frameLocator("#side");
  await side.getByTestId("start-room").click();
  await expect(side.getByTestId("room-state")).toHaveText(/ready/);
  expect(bridge.open).toBe(0);
  await side.getByTestId("connect").click();
  await expect(side.getByTestId("bridge-state")).toHaveText("Connected");
  await expect(side.getByTestId("consent")).toHaveText("You allowed: canvas, transcript");
  expect(bridge.origins).toEqual([ADDON]);
  expect(bridge.paths).toEqual(["/bridge"]);
  expect(bridge.of("hello")[0]).toMatchObject({ v: 0, shell: "meet", origin: ADDON });
  const peerId = bridge.of("hello")[0]!.peerId as string;
  expect(peerId).toMatch(/^[A-Za-z0-9_-]{16}$/);

  const sidebar = await frameByUrl(page, `${ADDON}/sidepanel.html`);
  expect(await sidebar.evaluate(() => (window as any).__media.getUserMedia.length)).toBe(0);
  await side.getByTestId("listen").click();
  await expect(side.getByTestId("listen-state")).toHaveText("Listening to your mic");
  const media = await sidebar.evaluate(() => {
    const m = (window as any).__media;
    return { calls: m.getUserMedia, tracks: m.tracks.map((t: MediaStreamTrack) => [t.id, t.kind, t.readyState]), sessions: m.sessions.map((s: any) => [s.trackId, s.processLocally]) };
  });
  expect(media.calls).toEqual([{ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false }]);
  expect(media.tracks).toHaveLength(1);
  expect(media.tracks[0].slice(1)).toEqual(["audio", "live"]);
  expect(media.sessions).toEqual([[media.tracks[0][0], true]]);

  await sidebar.evaluate(() => (window as any).__say("make the header blue", true));
  await side.getByTestId("whisper").fill("keep it short");
  await side.getByTestId("whisper").press("Enter");
  await expect.poll(() => bridge.of("transcript").length).toBe(2);
  expect(bridge.of("transcript").map((m) => [m.text, m.isOwner, m.final, m.speakerPeerId])).toEqual([
    ["make the header blue", true, true, peerId], ["keep it short", true, true, peerId],
  ]);

  await side.getByTestId("disconnect").click();
  await expect(side.getByTestId("bridge-state")).toHaveText("Not connected");
  await expect.poll(() => bridge.open).toBe(0);
  expect(await sidebar.evaluate(() => (window as any).__media.tracks[0].readyState)).toBe("ended");

  for (const frame of page.frames()) {
    const m = await frame.evaluate(() => (window as any).__media);
    expect([m.displayMedia, m.peerConnections], frame.url()).toEqual([0, 0]);
    if (!frame.url().includes("sidepanel")) expect(m.getUserMedia, frame.url()).toEqual([]);
  }
  expect(problems).toEqual([]);
});

test("identity, roster, mute and heads-down travel between the dock and the Room", async ({ page, context }) => {
  await prepare(context);
  await page.goto(`${HOST}/host.html`);
  const side = page.frameLocator("#side");
  await side.getByTestId("start-room").click();
  const room = await frameByUrl(page, `${ROOM}/r`);
  await room.waitForFunction(() => (window as any).announce);
  await room.evaluate(() => (window as any).announce());
  await side.getByLabel("Mute Sam's agent").check();
  await side.getByTestId("heads-down").check();
  await expect.poll(() => room.evaluate(() => (window as any).seen.prefs.at(-1))).toMatchObject({ headsDown: true, mutedAgents: ["SAMSAGENTSAMSAGE"] });
  await side.getByTestId("connect").click();
  await expect(side.getByTestId("bridge-state")).toHaveText("Connected");
  expect(bridge.of("hello")[0]!.peerId).toBe("ROOMPEERROOMPEER");
  bridge.send({ type: "status", text: "tests running", checks: { passed: 1, total: 2 } });
  await expect(side.getByTestId("held")).toHaveText("1 waiting while heads-down");
  await side.getByTestId("heads-down").uncheck();
  await expect(side.getByTestId("agent-status")).toHaveText("tests running (checks 1/2)");
});

test("a panel without delegated mic access falls back to the dock in its own tab", async ({ page, context }, info) => {
  await prepare(context);
  await page.goto(`${HOST}/host.html?allow=`);
  const side = page.frameLocator("#side");
  await side.getByTestId("start-room").click();
  await expect(side.getByTestId("room-state")).toHaveText(/ready/);
  await side.getByTestId("connect").click();
  await expect(side.getByTestId("bridge-state")).toHaveText("Connected");
  const sidebar = await frameByUrl(page, `${ADDON}/sidepanel.html`);
  // The scripted recogniser is available here; the real mic request is what Chrome's frame policy refuses.
  await side.getByTestId("listen").click();
  await expect(side.getByTestId("listen-error")).toHaveText(/Meet did not give this panel microphone access/);
  expect(await sidebar.evaluate(() => (window as any).__media.sessions.length)).toBe(0);

  const [tab] = await Promise.all([context.waitForEvent("page"), side.getByTestId("open-tab").click()]);
  await expect.poll(() => bridge.open).toBe(0);
  await expect(tab.getByTestId("room-state")).toHaveText(/ready/);
  expect(await tab.evaluate(() => window.opener)).toBeNull();
  await tab.getByTestId("connect").click();
  await expect(tab.getByTestId("bridge-state")).toHaveText("Connected");
  await tab.getByTestId("listen").click();
  await expect(tab.getByTestId("listen-state")).toHaveText("Listening to your mic");
  const [first, second] = bridge.of("hello");
  expect(second).toMatchObject({ roomId: first!.roomId, peerId: first!.peerId, shell: "meet" });
  await tab.setViewportSize({ width: 360, height: 900 });
  await tab.screenshot({ path: info.outputPath("dock.png"), fullPage: true });
});

test("the dock fits a narrow side panel without horizontal scrolling", async ({ page, context }, info) => {
  await prepare(context);
  await page.setViewportSize({ width: 1100, height: 820 });
  await page.goto(`${HOST}/host.html`);
  const side = page.frameLocator("#side");
  await side.getByTestId("start-room").click();
  await side.getByTestId("connect").click();
  await expect(side.getByTestId("bridge-state")).toHaveText("Connected");
  const sidebar = await frameByUrl(page, `${ADDON}/sidepanel.html`);
  expect(await sidebar.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("meet.png") });
});
