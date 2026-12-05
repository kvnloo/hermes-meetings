/**
 * The Meet dock (real build, real Chrome) against lane L3's real bridge server.
 * The bridge lives in kvnloo/ripple (plugin/bridge); skips unless ROOM_BRIDGE_DIR points at it.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { expect, test } from "@playwright/test";
import { ADDON, frameByUrl, HOST, prepare, startSites } from "../e2e/harness.ts";

const here = import.meta.dirname;
const bridgeDir = resolve(process.env.ROOM_BRIDGE_DIR ?? "");
test.skip(!existsSync(join(bridgeDir, "server.py")), `no L3 bridge at ${bridgeDir} (set ROOM_BRIDGE_DIR to ripple's plugin/bridge)`);

let sites: Awaited<ReturnType<typeof startSites>>;
let hermes: ChildProcessWithoutNullStreams;
let lines: AsyncIterableIterator<string>;
let scratch: string;
let stderr = "";

async function next(): Promise<any> {
  const { value, done } = await lines.next();
  if (done) throw new Error(`bridge host exited:\n${stderr}`);
  return JSON.parse(value);
}
async function agent(tool: string, args: object = {}) {
  hermes.stdin.write(`${JSON.stringify({ tool, args })}\n`);
  return next();
}

test.beforeAll(async () => {
  sites = await startSites();
  scratch = mkdtempSync(join(tmpdir(), "meet-l3-"));
  hermes = spawn(process.env.ROOM_BRIDGE_PYTHON ?? "python3", ["-B", join(here, "l3_bridge_host.py"), bridgeDir, ADDON, scratch]);
  hermes.stderr.on("data", (d) => (stderr += d));
  lines = createInterface({ input: hermes.stdout })[Symbol.asyncIterator]();
  expect(await next()).toEqual({ ready: "ws://127.0.0.1:8797/bridge" });
});
test.afterAll(async () => {
  hermes?.stdin.end();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  await sites?.close();
});

test("pairs with the real bridge, delivers owner speech, and shows the agent's replies", async ({ page, context }) => {
  await prepare(context);
  await page.goto(`${HOST}/host.html`);
  const side = page.frameLocator("#side");
  await side.getByTestId("start-room").click();
  await side.getByTestId("connect").click();
  await expect(side.getByTestId("bridge-state")).toHaveText(/Waiting for you to approve/);

  const paired = await agent("room_context", { wait_seconds: 3 });
  expect(paired.asked).toEqual(["room_pair"]);
  await expect(side.getByTestId("bridge-state")).toHaveText("Connected");
  await expect(side.getByTestId("consent")).toHaveText("You allowed: canvas, transcript");

  await side.getByTestId("listen").click();
  await expect(side.getByTestId("listen-state")).toHaveText("Listening to your mic");
  const sidebar = await frameByUrl(page, `${ADDON}/sidepanel.html`);
  await sidebar.evaluate(() => (window as any).__say("make the header blue", true));
  await side.getByTestId("whisper").fill("and keep it small");
  await side.getByTestId("whisper-send").click();

  await expect.poll(async () => (await agent("room_context")).result).toMatch(/make the header blue[\s\S]*and keep it small/);

  await agent("room_echo", { intent: "recolour the header" });
  await expect(side.getByTestId("echo")).toContainText("recolour the header");
  await agent("room_status", { text: "checking", checks: [{ name: "builds", ok: true }, { name: "tests", ok: false }] });
  await expect(side.getByTestId("agent-status")).toHaveText("checking (checks 1/2)");
  const run = await agent("room_request_run", { summary: "run the unit tests", estSec: 15 });
  expect(run.asked).toContain("room_request_run");
  await expect(side.getByTestId("runs")).toContainText("run the unit tests (about 15s)");
  await expect(side.getByTestId("agent-status")).toHaveText(/run .*: approved/);

  // The bridge closes a tab on any schema or token violation: still connected means none happened.
  await expect(side.getByTestId("bridge-state")).toHaveText("Connected");
  expect(stderr).not.toMatch(/closing tab|refused connection/);
});
