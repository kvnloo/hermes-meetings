/** A stand-in for the L3 hermes-room bridge, speaking CONTRACT §5 on a loopback socket. */
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export interface Received {
  type: string;
  [key: string]: unknown;
}

export interface FakeBridgeOptions {
  port?: number;
  /** Mimics the `room_origins` config: other Origin headers are refused. */
  allowedOrigins?: string[];
  /** "manual" leaves the owner's approval pending until consent() is called. */
  approval?: "grant" | "deny" | "manual";
  scopes?: string[];
}

export async function startFakeBridge(options: FakeBridgeOptions = {}) {
  const received: Received[] = [];
  const origins: (string | undefined)[] = [];
  const paths: string[] = [];
  const sockets = new Set<WebSocket>();
  let closed = 0;
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: options.port ?? 0,
    path: "/bridge",
    verifyClient: ({ origin }: { origin: string }) =>
      !options.allowedOrigins || options.allowedOrigins.includes(origin),
  });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });

  const send = (message: object) => {
    for (const socket of sockets) socket.send(JSON.stringify({ v: 0, ...message }));
  };
  const consent = (granted: boolean) =>
    send({ type: "consent", granted, token: granted ? "tab-token-1" : "", scopes: granted ? (options.scopes ?? ["canvas", "transcript"]) : [] });

  server.on("connection", (socket, request) => {
    sockets.add(socket);
    origins.push(request.headers.origin);
    paths.push(request.url ?? "");
    socket.on("message", (data) => {
      const message = JSON.parse(String(data)) as Received;
      received.push(message);
      const approval = options.approval ?? "grant";
      if (message.type === "hello" && approval !== "manual") consent(approval === "grant");
    });
    socket.on("close", () => {
      sockets.delete(socket);
      closed++;
    });
  });

  const port = (server.address() as AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/bridge`,
    received,
    origins,
    paths,
    send,
    sendRaw: (text: string) => sockets.forEach((s) => s.send(text)),
    consent,
    get open() {
      return sockets.size;
    },
    get closedCount() {
      return closed;
    },
    of: (type: string) => received.filter((m) => m.type === type),
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.terminate();
        server.close(() => resolve());
      }),
  };
}

export type FakeBridge = Awaited<ReturnType<typeof startFakeBridge>>;
