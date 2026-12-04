import "@xyflow/react/dist/style.css";
import "./styles.css";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { createBroadcastTransport } from "./model/broadcastTransport";
import { MemoryHub } from "./model/memoryTransport";
import { MockBridge } from "./model/mockBridge";
import { ensureMeta, Room } from "./model/room";
import type { RoomTransport } from "./model/transport";
import type { Author } from "./model/types";

const q = new URLSearchParams(location.search);
const COLORS = ["#e5484d", "#30a46c", "#0090ff", "#f76b15", "#8e4ec6", "#12a594"];

function peerId(): string {
  const fromUrl = q.get("peer");
  if (fromUrl) return fromUrl;
  let id = sessionStorage.getItem("hm-peer");
  if (!id) {
    const b = crypto.getRandomValues(new Uint8Array(12));
    id = btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").slice(0, 16);
    sessionStorage.setItem("hm-peer", id);
  }
  return id;
}

const pid = peerId();
const name = q.get("name") ?? `Guest ${pid.slice(0, 3)}`;
const color = COLORS[[...pid].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];
const me: Author & { color: string } = { peerId: pid, kind: "human", name, color };
const bridge = q.get("bridge") === "mock" ? new MockBridge({ peerId: `${pid}-hermes`, name: `${name}'s Hermes` }) : undefined;
const agent: Author | undefined = bridge ? { peerId: bridge.agent.peerId, kind: "agent", ownerPeerId: pid, name: bridge.agent.name } : undefined;
const roomId = q.get("room") ?? "dev";
const self = { peerId: pid, name, color };
const transport: RoomTransport = q.get("t") === "mem"
  ? new MemoryHub().connect(self, { roomId, bridge })
  : createBroadcastTransport({ roomId, self, bridge });

const room = new Room(transport.getDoc());
// give a BroadcastChannel peer a moment to send its snapshot before seeding defaults
setTimeout(() => ensureMeta(room, me, { phase: "diverge", title: q.get("title") ?? "Room" }), q.get("t") === "mem" ? 0 : 150);

const cullParam = q.get("cull");
const test = q.has("test");
createRoot(document.getElementById("root")!).render(
  <App room={room} transport={transport} me={me} agent={agent} cull={cullParam === null ? null : cullParam === "1"} test={test} />,
);
