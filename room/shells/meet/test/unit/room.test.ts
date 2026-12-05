import { hkdfSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { normaliseRoomUrl, readConfig } from "../../src/config.ts";
import { dockTabUrl, parseDockHash } from "../../src/dock/link.ts";
import { deriveRoomId, generateRoomSecret, isRoomSecret, parseInvite } from "../../src/room/secret.ts";
import { encodeStartingState, readRoomSecret } from "../../src/room/startingState.ts";
import { roomPageUrl } from "../../src/room/url.ts";

const base = "https://addon.example.com/meet/sidepanel.html?meet_sdk=1#x";

describe("room secret (CONTRACT §4)", () => {
  it("is 32 random bytes in canonical base64url", () => {
    const a = generateRoomSecret();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a, "base64url")).toHaveLength(32);
    expect(generateRoomSecret()).not.toBe(a);
    expect(isRoomSecret(a)).toBe(true);
    for (const bad of ["", a.slice(1), `${a}A`, "!".repeat(43), "_".repeat(43), 7, null]) expect(isRoomSecret(bad)).toBe(false);
  });

  it("derives roomId as HKDF-SHA256(secret, 'hermes-room/id'), checked against node:crypto", async () => {
    const secret = Buffer.alloc(32, 7).toString("base64url");
    const expected = Buffer.from(hkdfSync("sha256", Buffer.alloc(32, 7), Buffer.alloc(0), "hermes-room/id", 32))
      .toString("base64url")
      .slice(0, 22);
    expect(await deriveRoomId(secret)).toBe(expected);
  });

  it("parses invite links and bare secrets only", () => {
    const s = generateRoomSecret();
    expect(parseInvite(` https://room.example.com/r#${s} `)).toBe(s);
    expect(parseInvite(s)).toBe(s);
    expect(parseInvite(`https://room.example.com/other#${s}`)).toBeNull();
    expect(parseInvite(`https://room.example.com/r?k=${s}`)).toBeNull();
    expect(parseInvite("hello")).toBeNull();
  });
});

describe("activity starting state (CONTRACT §6)", () => {
  it("carries the secret in additionalData and never in a URL, within Meet's limits", () => {
    const s = generateRoomSecret();
    const state = encodeStartingState(s, base);
    expect(state.mainStageUrl).toBe("https://addon.example.com/meet/mainstage.html");
    expect(state.sidePanelUrl).toBe("https://addon.example.com/meet/sidepanel.html");
    expect(`${state.mainStageUrl} ${state.sidePanelUrl}`).not.toContain(s);
    expect(state.additionalData!.length).toBeLessThan(4096);
    expect(readRoomSecret(state)).toBe(s);
  });

  it("rejects foreign or malformed starting state", () => {
    const s = generateRoomSecret();
    for (const additionalData of [undefined, "", "not json", "null", "[]", JSON.stringify({ secret: s }),
      JSON.stringify({ app: "hermes-room", v: 1, secret: s }), JSON.stringify({ app: "hermes-room", v: 0, secret: "short" }),
      "x".repeat(5000)]) {
      expect(readRoomSecret({ additionalData })).toBeNull();
    }
    expect(readRoomSecret(undefined)).toBeNull();
  });

  it("refuses URLs over Meet's 512-character limit", () => {
    expect(() => encodeStartingState(generateRoomSecret(), `https://a.example.com/${"p".repeat(520)}/x.html`)).toThrow(/512/);
  });
});

describe("room URL and config", () => {
  it("puts shell=meet in the query and the secret only in the fragment", () => {
    const s = generateRoomSecret();
    const url = new URL(roomPageUrl("https://room.example.com", s));
    expect(url.pathname).toBe("/r");
    expect(url.search).toBe("?shell=meet");
    expect(url.hash).toBe(`#${s}`);
  });

  it("marks the dev-server fallback as a placeholder", () => {
    expect(readConfig({})).toEqual({ cloudProjectNumber: "", roomUrl: "http://localhost:5173", roomIsPlaceholder: true });
    expect(readConfig({ VITE_ROOM_URL: "https://room.example.com/", VITE_CLOUD_PROJECT_NUMBER: "000000000000" })).toEqual({
      cloudProjectNumber: "000000000000", roomUrl: "https://room.example.com", roomIsPlaceholder: false,
    });
    expect(() => normaliseRoomUrl("http://room.example.com")).toThrow(/https/);
    expect(() => normaliseRoomUrl("javascript:alert(1)")).toThrow();
    expect(() => normaliseRoomUrl("https://room.example.com/?a=1")).toThrow();
  });

  it("round-trips the own-tab dock link through the fragment", () => {
    const s = generateRoomSecret();
    const url = new URL(dockTabUrl(base, s, "abcdefghij_-0123"));
    expect(url.pathname).toBe("/meet/dock.html");
    expect(url.search).toBe("");
    expect(parseDockHash(url.hash)).toEqual({ secret: s, peerId: "abcdefghij_-0123" });
    expect(parseDockHash("#room=bad&peer=bad")).toEqual({ secret: null, peerId: null });
  });
});
