import { afterEach, describe, expect, it } from "vitest";
import { createBroadcastTransport } from "../src/model/broadcastTransport";
import { MemoryHub } from "../src/model/memoryTransport";
import { Room } from "../src/model/room";
import type { RoomTransport } from "../src/model/transport";
import type { Presence } from "../src/model/types";

const until = async (fn: () => boolean, ms = 2000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const open: RoomTransport[] = [];
afterEach(() => { while (open.length) open.pop()!.close?.(); });
const bc = (peerId: string, roomId: string) => {
  const t = createBroadcastTransport({ roomId, self: { peerId, name: peerId, color: "#000" } });
  open.push(t);
  return t;
};
const pres = (peerId: string): Presence => ({ peerId, kind: "human", name: peerId, color: "#000", selection: [], headsDown: false });

describe("BroadcastChannel transport", () => {
  it("syncs docs both ways and snapshots late joiners", async () => {
    const room = `t${Math.random()}`;
    const a = bc("a", room), b = bc("b", room);
    const A = new Room(a.getDoc()), B = new Room(b.getDoc());
    const c = A.create({ peerId: "a", kind: "human", name: "a" }, { type: "sticky", data: { text: "hi" } });
    await until(() => B.card(c.id)?.data.text === "hi");
    B.update({ peerId: "b", kind: "human", name: "b" }, c.id, { data: { text: "yo" } });
    await until(() => A.card(c.id)?.data.text === "yo");
    const late = new Room(bc("c", room).getDoc());
    await until(() => late.card(c.id)?.data.text === "yo");
  });
  it("is isolated per room id", async () => {
    const a = bc("a", `r1${Math.random()}`), b = bc("b", `r2${Math.random()}`);
    new Room(a.getDoc()).create({ peerId: "a", kind: "human", name: "a" }, { type: "sticky", data: { text: "x" } });
    await new Promise((r) => setTimeout(r, 100));
    expect(new Room(b.getDoc()).cards().size).toBe(0);
  });
  it("presence propagates and blobs fetch with hash check", async () => {
    const room = `p${Math.random()}`;
    const a = bc("a", room), b = bc("b", room);
    let seen: Presence[] = [];
    b.onPresence((p) => (seen = p));
    a.setPresence(pres("a"));
    await until(() => seen.some((p) => p.peerId === "a"));
    const ref = await a.putBlob(new TextEncoder().encode("<h1>hi</h1>"), "text/html");
    expect(ref.sha256).toMatch(/^[0-9a-f]{64}$/);
    const got = await b.getBlob(ref);
    expect(new TextDecoder().decode(got)).toBe("<h1>hi</h1>");
  });
});

describe("Memory transport", () => {
  it("rejects blobs over 25 MiB", async () => {
    const t = new MemoryHub().connect({ peerId: "a", name: "a" });
    await expect(t.putBlob(new Uint8Array(25 * 1024 * 1024 + 1), "application/octet-stream")).rejects.toThrow(/25 MiB/);
  });
});
