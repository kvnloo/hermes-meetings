import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { extname, join, normalize } from "node:path";
import type { BrowserContext, Page } from "@playwright/test";
import { MEET_SDK_URL } from "../../src/config.ts";
import { ADDON, E2E_DIST, HOST, ROOM } from "./ports.ts";

export { ADDON, HOST, ROOM };

const here = import.meta.dirname;
const root = join(here, "../..");
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png" };

/** The production header template, with test origins filled in, so the real CSP is exercised. */
function addonHeaders(): Record<string, string> {
  const text = readFileSync(join(root, "deploy/headers.template"), "utf8")
    .replace("{{ROOM_ORIGIN}}", ROOM)
    .replace("{{FRAME_ANCESTORS}}", HOST);
  return Object.fromEntries(
    text.split("\n").filter((l) => l.startsWith("  ")).map((l) => [l.slice(2, l.indexOf(":")), l.slice(l.indexOf(":") + 2)]),
  );
}

function serve(origin: string, resolve: (path: string) => string | null, headers: Record<string, string>, log: string[]) {
  const server = createServer((req, res) => {
    log.push(`${origin} ${req.url} ${JSON.stringify(req.headers)}`);
    const path = new URL(req.url!, origin).pathname;
    const file = resolve(normalize(path));
    try {
      const body = readFileSync(file!);
      res.writeHead(200, { "content-type": TYPES[extname(file!)] ?? "application/octet-stream", ...headers });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise<Server>((done, fail) => {
    server.once("error", fail);
    server.listen(Number(new URL(origin).port), "127.0.0.1", () => done(server));
  });
}

export async function startSites() {
  const log: string[] = [];
  const named = (names: Record<string, string>) => (path: string) => (names[path] ? join(here, names[path]!) : null);
  const servers = await Promise.all([
    serve(ADDON, (path) => join(root, E2E_DIST, path), addonHeaders(), log),
    serve(HOST, named({ "/host.html": "host.html", "/host.js": "host.js" }), {}, log),
    serve(ROOM, named({ "/r": "room.html", "/room.js": "room.js" }), {}, log),
  ]);
  // Extensionless /r still needs an HTML content type.
  servers[2]!.prependListener("request", (req, res) => {
    if (req.url?.startsWith("/r?")) res.setHeader("content-type", "text/html");
  });
  return {
    log,
    close: () => Promise.all(servers.map((s) => new Promise((done) => (s.closeAllConnections(), s.close(done))))),
  };
}

/** Records capture calls in every frame and installs a scripted on-device recogniser. */
function instrument() {
  const w = window as any;
  w.__media = { getUserMedia: [], tracks: [], displayMedia: 0, peerConnections: 0, sessions: [] };
  const devices = navigator.mediaDevices;
  if (devices) {
    const real = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async (constraints) => {
      w.__media.getUserMedia.push(constraints);
      const stream = await real(constraints);
      w.__media.tracks.push(...stream.getTracks());
      return stream;
    };
    devices.getDisplayMedia = async () => {
      w.__media.displayMedia++;
      throw new Error("forbidden");
    };
  }
  w.RTCPeerConnection = class {
    constructor() {
      w.__media.peerConnections++;
    }
  };
  class Recognition {
    static available = async () => "available";
    static install = async () => true;
    lang = "";
    onresult: ((e: unknown) => void) | null = null;
    onend = null;
    onerror = null;
    start(track: MediaStreamTrack) {
      w.__media.sessions.push({ session: this, trackId: track?.id, processLocally: (this as any).processLocally });
    }
    abort() {}
  }
  Object.defineProperty(Recognition.prototype, "processLocally", { value: false, writable: true });
  w.SpeechRecognition = w.webkitSpeechRecognition = Recognition;
  w.__say = (text: string, isFinal: boolean) =>
    w.__media.sessions.at(-1).session.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal })] });
}

export async function prepare(context: BrowserContext) {
  const problems: string[] = [];
  const external: string[] = [];
  await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => {
    const url = route.request().url();
    external.push(url);
    if (url === MEET_SDK_URL) return route.fulfill({ contentType: "text/javascript", body: readFileSync(join(here, "fakeSdk.js")) });
    return route.abort();
  });
  await context.addInitScript(instrument);
  const watch = (page: Page) => {
    page.on("console", (m) => {
      if (m.type() === "error") problems.push(m.text());
    });
    page.on("pageerror", (e) => problems.push(e.message));
  };
  context.on("page", watch);
  return { problems, external };
}

export async function frameByUrl(page: Page, prefix: string) {
  for (let i = 0; i < 100; i++) {
    const frame = page.frames().find((f) => f.url().startsWith(prefix));
    if (frame) return frame;
    await page.waitForTimeout(100);
  }
  throw new Error(`no frame ${prefix}: ${page.frames().map((f) => f.url()).join(", ")}`);
}
