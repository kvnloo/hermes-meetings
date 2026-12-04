import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without types
import { render } from "../../deploy/render.mjs";
import { isPeerId, peerIdFromPublicKey, shellPeerId } from "../../src/shell/identity.ts";
import { envelope, parseDockMessage, parseRoomMessage } from "../../src/shell/messages.ts";

const root = join(import.meta.dirname, "../..");
const env = { ADDON_BASE_URL: "https://addon.example.com/meet", VITE_ROOM_URL: "https://room.example.com/app" };

describe("shell identity (CONTRACT §4)", () => {
  it("is base64url(Ed25519 pubkey)[:16]", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const raw = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey));
    expect(await peerIdFromPublicKey(pair.publicKey)).toBe(raw.toString("base64url").slice(0, 16));
    expect(isPeerId(await shellPeerId(undefined))).toBe(true);
  });
});

describe("shell messages", () => {
  it("accepts only well-formed, namespaced messages", () => {
    const ok = envelope({ type: "dock.prefs", headsDown: false, mutedAgents: ["AAAAAAAAAAAAAAAA", "bad"] });
    expect(parseDockMessage(ok)).toEqual({ type: "dock.prefs", headsDown: false, mutedAgents: ["AAAAAAAAAAAAAAAA"] });
    for (const bad of [null, 1, "x", {}, { type: "dock.hello" }, { ...ok, v: 1 }, { ...ok, headsDown: "yes" }]) expect(parseDockMessage(bad)).toBeNull();
    expect(parseRoomMessage(envelope({ type: "room.identity", peerId: "short" }))).toBeNull();
    expect(parseRoomMessage(ok)).toBeNull();
    const many = Array.from({ length: 40 }, () => ({ peerId: "AAAAAAAAAAAAAAAA", name: "n".repeat(100) }));
    const parsed = parseRoomMessage(envelope({ type: "room.agents", agents: many }));
    expect(parsed?.type === "room.agents" && [parsed.agents.length, parsed.agents[0]!.name.length]).toEqual([12, 60]);
  });
});

describe("deployment files", () => {
  it("renders a manifest with both origins and hosting headers", () => {
    const { manifest, headers } = render(env);
    expect(manifest.addOns.meet.web).toEqual({
      sidePanelUrl: "https://addon.example.com/meet/sidepanel.html",
      supportsScreenSharing: false,
      addOnOrigins: ["https://addon.example.com", "https://room.example.com"],
      logoUrl: "https://addon.example.com/meet/logo.png",
      darkModeLogoUrl: "https://addon.example.com/meet/logo-dark.png",
    });
    expect(headers).toContain("connect-src ws://127.0.0.1:8797;");
    expect(headers).toContain("frame-src https://room.example.com;");
    expect(headers).toContain("frame-ancestors https://meet.google.com");
    expect(headers).not.toContain("{{");
    expect(render({ ...env, VITE_ROOM_URL: "https://addon.example.com" }).manifest.addOns.meet.web.addOnOrigins).toHaveLength(1);
  });

  it("rejects insecure or missing values and Google trademarks in the name", () => {
    expect(() => render({})).toThrow(/ADDON_BASE_URL is required/);
    expect(() => render({ ...env, ADDON_BASE_URL: "http://addon.example.com" })).toThrow(/https/);
    expect(() => render({ ...env, ADDON_NAME: "Room for Meet" })).toThrow(/Google product names/);
    expect(() => render({ ...env, FRAME_ANCESTORS: "https://a.example.com; script-src *" })).toThrow();
  });

  it("runs as a script", () => {
    const out = mkdtempSync(join(tmpdir(), "meet-deploy-"));
    try {
      execFileSync(process.execPath, [join(root, "deploy/render.mjs"), out], { env: { PATH: process.env.PATH, ...env } });
      expect(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")).addOns.common.name).toBe("Hermes Room");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("keeps the filled-in env file out of git, and the example is safe to source", () => {
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toContain("deploy/project.env\n");
    const out = execFileSync("bash", ["-euc", 'set -a; . deploy/project.env.example; printf %s "$ADDON_NAME"'], { cwd: root, env: { PATH: process.env.PATH } });
    expect(String(out)).toBe("Hermes Room");
  });

  it("commits only placeholders, never a real project number or id", () => {
    const example = readFileSync(join(root, "deploy/project.env.example"), "utf8");
    expect(example).toContain("VITE_CLOUD_PROJECT_NUMBER=000000000000");
    for (const file of ["deploy/project.env.example", "deploy/manifest.template.json", "deploy/headers.template"]) {
      expect(readFileSync(join(root, file), "utf8")).not.toMatch(/(?<!0)[1-9]\d{9,}|\.apps\.googleusercontent\.com/);
    }
  });
});
