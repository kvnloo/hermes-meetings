import { expect, test } from "@playwright/test";
import { startFakeBridge, type FakeBridge } from "../fakes/fakeBridge.ts";
import { ADDON, HOST, prepare, startSites } from "./harness.ts";

/**
 * Chrome's Local Network Access gate, with the test pages treated as public
 * sites. This is why the own-tab dock exists. It says nothing about which
 * features real Meet delegates to add-on frames: that needs a private install.
 */
let sites: Awaited<ReturnType<typeof startSites>>;
let bridge: FakeBridge;
test.beforeAll(async () => {
  sites = await startSites();
  bridge = await startFakeBridge({ port: 8797 });
});
test.afterAll(async () => {
  await bridge.close();
  await sites.close();
});

test("an add-on frame without loopback delegation cannot reach Hermes, and says what to do", async ({ page, context }) => {
  await prepare(context);
  await page.goto(`${HOST}/host.html?allow=microphone`);
  const side = page.frameLocator("#side");
  await side.getByTestId("start-room").click();
  await side.getByTestId("connect").click();
  await expect(side.getByTestId("bridge-state")).toHaveText("Cannot reach Hermes on this computer");
  await expect(side.getByTestId("bridge-hint")).toHaveText(/Meet did not let this panel reach your computer/);
  await expect(side.getByTestId("open-tab")).toBeVisible();
  expect(bridge.received).toEqual([]);
});

test("the own-tab dock is blocked until the user allows local access, then connects", async ({ page, context, browser }) => {
  await prepare(context);
  const secret = "A".repeat(43);
  await page.goto(`${ADDON}/dock.html#room=${secret}`);
  await page.getByTestId("connect").click();
  await expect(page.getByTestId("bridge-state")).toHaveText("Cannot reach Hermes on this computer");
  expect(bridge.received).toEqual([]);

  // Stands in for the user clicking "Allow" on Chrome's prompt, which headless Chrome cannot show.
  const cdp = await browser.newBrowserCDPSession();
  const { targetInfo } = await (await context.newCDPSession(page)).send("Target.getTargetInfo");
  await cdp.send("Browser.setPermission", {
    permission: { name: "loopback-network" }, setting: "granted", origin: ADDON, browserContextId: targetInfo.browserContextId,
  });
  await page.getByTestId("connect").click();
  await expect(page.getByTestId("bridge-state")).toHaveText("Connected");
  expect(bridge.of("hello")).toHaveLength(1);
});
