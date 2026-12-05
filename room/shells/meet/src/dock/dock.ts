/** The "My Agent" dock: one person's controls for their own local Hermes. */
import { OwnerListener, type ListenFailure, type ListenState } from "../audio/listener.ts";
import { frameAllows } from "../audio/mic.ts";
import type { SpeechEngine } from "../audio/recognizer.ts";
import { BridgeClient, type BridgeState } from "../bridge/client.ts";
import type { AgentToDock } from "../bridge/protocol.ts";
import { meetErrorType } from "../meet/sdk.ts";
import { deriveRoomId, parseInvite } from "../room/secret.ts";
import type { DockMessage, RoomAgent, RoomMessage } from "../shell/messages.ts";
import { dockTabUrl } from "./link.ts";
import { DOCK_TEMPLATE } from "./template.ts";

export interface DockOptions {
  root: HTMLElement;
  surface: "side_panel" | "own_tab";
  origin: string;
  pageUrl: string;
  lang: string;
  peerId: string;
  engine: SpeechEngine | null;
  capture?: () => Promise<MediaStreamTrack>;
  bridgeUrl?: string;
  WebSocketImpl?: typeof WebSocket;
  storage?: Pick<Storage, "getItem" | "setItem">;
  /** Side panel only: start the Meet activity and resolve with the room secret in use. */
  startRoom?: (invite: string) => Promise<string>;
  sendToRoom?: (message: DockMessage) => void;
  openTab?: (url: string) => boolean;
  copy?: (text: string) => Promise<void>;
}

type Activity = Exclude<AgentToDock, { type: "consent" }>;
type Shown = Exclude<Activity, { type: "misrouted" }>;

interface Prefs {
  headsDown: boolean;
  ownMuted: boolean;
  mutedAgents: string[];
}

const PREFS_KEY = "hermes-room/dock-prefs";

const BRIDGE_TEXT: Record<BridgeState, string> = {
  disconnected: "Not connected",
  connecting: "Connecting to Hermes on this computer…",
  awaiting_consent: "Waiting for you to approve this room in Hermes. No prompt? Ask your agent to check the Room.",
  granted: "Connected",
  denied: "Hermes declined this room",
  unreachable: "Cannot reach Hermes on this computer",
};

const LISTEN_TEXT: Record<ListenFailure, string> = {
  denied: "Microphone permission was denied.",
  blocked_by_frame: "Meet did not give this panel microphone access. Open the dock in its own tab.",
  no_device: "No microphone is available.",
  failed: "The microphone could not be opened.",
  unsupported: "This browser has no on-device speech recognition. Audio is never sent to a cloud recogniser; type in the whisper box instead.",
  unavailable: "On-device speech recognition is unavailable here (language or frame permission). Try the dock in its own tab, or type.",
  install_failed: "The on-device speech language pack was not installed.",
  recognition_failed: "Speech recognition stopped with an error.",
};

export class Dock {
  peerId: string;
  private secret: string | null = null;
  private roomId = "";
  private bridge: BridgeClient | null = null;
  private bridgeState: BridgeState = "disconnected";
  private listenState: ListenState = "off";
  private readonly listener: OwnerListener;
  private prefs: Prefs;
  private agents: RoomAgent[] = [];
  private held: Shown[] = [];
  private roomEpoch = 0;
  private readonly options: DockOptions;

  constructor(options: DockOptions) {
    this.options = options;
    this.peerId = options.peerId;
    this.prefs = this.loadPrefs();
    options.root.innerHTML = DOCK_TEMPLATE; // static markup only; data goes in via textContent
    this.listener = new OwnerListener({
      engine: options.engine,
      lang: options.lang,
      capture: options.capture,
      onState: (state) => {
        this.listenState = state;
        if (state !== "off") this.text("listen-error", "");
        if (state === "off") this.text("heard-live", "");
        this.render();
      },
      onFailure: (reason) => {
        this.text("listen-error", LISTEN_TEXT[reason]);
        this.render();
      },
      onText: (text, final) => {
        if (this.bridge?.sendTranscript(text, final)) this.text("heard-live", `${final ? "Sent" : "Hearing"}: ${text}`);
      },
    });

    // Without a working Meet session there is nothing to start; an invite can still be used.
    const canStart = !!options.startRoom;
    this.el("start-room").hidden = !canStart;
    this.el("use-invite").hidden = canStart;
    this.el("start-note").hidden = !canStart;
    this.click("start-room", () => void this.startRoom());
    this.click("use-invite", () => void this.useInvite());
    this.click("connect", () => this.connect());
    this.click("disconnect", () => this.disconnect());
    this.click("listen", () => {
      if (this.listenState === "off") void this.listener.start();
      else this.listener.stop();
    });
    this.click("whisper-send", () => this.whisper());
    this.el<HTMLTextAreaElement>("whisper").addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        this.whisper();
      }
    });
    const headsDown = this.el<HTMLInputElement>("heads-down");
    headsDown.checked = this.prefs.headsDown;
    headsDown.addEventListener("change", () => {
      this.prefs.headsDown = headsDown.checked;
      if (!headsDown.checked) this.held.splice(0).forEach((a) => this.show(a));
      this.prefsChanged();
    });
    this.click("open-tab", () => this.openTab());
    this.click("copy-link", () => void this.copyLink());
    this.renderAgents();
    this.render();
  }

  get roomSecret(): string | null {
    return this.secret;
  }

  async setRoom(secret: string): Promise<void> {
    if (secret === this.secret) return;
    const epoch = ++this.roomEpoch;
    const roomId = await deriveRoomId(secret);
    if (epoch !== this.roomEpoch) return;
    this.disconnect();
    this.secret = secret;
    this.roomId = roomId;
    this.render();
  }

  setMeetStatus(text: string): void {
    this.text("meet-status", text);
  }

  handleRoomMessage(message: RoomMessage): void {
    if (message.type === "room.ready") {
      this.sendPrefs();
    } else if (message.type === "room.identity") {
      if (message.peerId === this.peerId) return;
      const reconnect = this.bridge !== null;
      this.disconnect();
      this.peerId = message.peerId;
      if (reconnect) this.text("bridge-hint", "The Room announced your identity. Connect again.");
      this.renderAgents();
    } else {
      this.agents = message.agents;
      this.renderAgents();
      this.sendPrefs();
    }
  }

  connect(): void {
    if (!this.secret || this.bridge) return;
    this.text("bridge-hint", "");
    this.text("misrouted", "");
    const bridge = new BridgeClient({
      roomId: this.roomId,
      peerId: this.peerId,
      origin: this.options.origin,
      url: this.options.bridgeUrl,
      WebSocketImpl: this.options.WebSocketImpl,
      onState: (state) => this.onBridgeState(bridge, state),
      onMessage: (message) => this.onAgent(message),
    });
    this.bridge = bridge;
    bridge.connect();
  }

  /** Stops the microphone first, then closes the socket and forgets the token. */
  disconnect(): void {
    this.listener.stop();
    this.bridge?.disconnect();
    this.held = [];
  }

  destroy(): void {
    this.disconnect();
  }

  private onBridgeState(bridge: BridgeClient, state: BridgeState): void {
    if (this.bridge !== bridge) return;
    this.bridgeState = state;
    if (state === "disconnected" || state === "denied" || state === "unreachable") {
      this.bridge = null;
      this.listener.stop();
    }
    if (state === "unreachable") {
      const blocked = this.options.surface === "side_panel" && frameAllows("loopback-network", this.el("connect").ownerDocument) === false;
      this.text(
        "bridge-hint",
        blocked
          ? "Meet did not let this panel reach your computer. Open the dock in its own tab."
          : "Is Hermes running with the hermes-room plugin, has your agent used a room tool (that starts the bridge), and is this add-on's origin in room_origins? Your browser may also ask to allow local network access.",
      );
    }
    this.render();
  }

  private onAgent(message: Activity): void {
    if (message.type === "misrouted") {
      // Never lose an agent's card silently, whatever the mute settings say.
      this.text("misrouted", `Your agent sent a ${message.kind === "artifact" ? "result" : "card"} to this panel instead of the Room, so it is not on the board. Ask your agent to resend after reconnecting the Room page.`);
      return;
    }
    if (this.prefs.ownMuted) return;
    if (this.prefs.headsDown) {
      this.held = [...this.held.slice(-49), message];
      this.render();
    } else {
      this.show(message);
    }
  }

  private show(message: Shown): void {
    if (message.type === "echo") {
      this.text("echo", `Heard: “${message.heard}” → ${message.intent}`);
    } else if (message.type === "status") {
      const checks = message.checks ? ` (checks ${message.checks.passed}/${message.checks.total})` : "";
      this.text("agent-status", `${message.text}${checks}`);
    } else {
      const item = this.el("runs").ownerDocument.createElement("li");
      item.textContent = `Wants to run: ${message.summary} (about ${message.estSec}s). Approve or deny in Hermes.`;
      this.el("runs").append(item);
      while (this.el("runs").children.length > 5) this.el("runs").firstElementChild!.remove();
    }
  }

  private whisper(): void {
    const box = this.el<HTMLTextAreaElement>("whisper");
    const text = box.value.trim();
    if (!text || this.prefs.ownMuted) return;
    if (this.bridge?.sendTranscript(text.slice(0, 4000), true)) box.value = "";
  }

  private async startRoom(): Promise<void> {
    if (!this.options.startRoom) return;
    const button = this.el<HTMLButtonElement>("start-room");
    button.disabled = true;
    this.text("room-error", "");
    try {
      await this.setRoom(await this.options.startRoom(this.el<HTMLInputElement>("invite").value));
    } catch (error) {
      const type = meetErrorType(error);
      this.text(
        "room-error",
        type === "UserCancelled"
          ? "Cancelled. Press Start Room to try again."
          : `Could not start the Room: ${type || (error as Error).message}`,
      );
    } finally {
      button.disabled = false;
      this.render();
    }
  }

  private async useInvite(): Promise<void> {
    const secret = parseInvite(this.el<HTMLInputElement>("invite").value);
    this.text("room-error", secret ? "" : "That is not a Room invite link.");
    if (secret) await this.setRoom(secret);
  }

  private openTab(): void {
    if (!this.secret) return;
    this.disconnect(); // one listening dock at a time
    const opened = this.options.openTab?.(dockTabUrl(this.options.pageUrl, this.secret, this.peerId));
    this.text("tab-note", opened ? "Dock opened in a new tab." : "Meet blocked the new tab. Copy the link and open it yourself.");
  }

  private async copyLink(): Promise<void> {
    if (!this.secret) return;
    const url = dockTabUrl(this.options.pageUrl, this.secret, this.peerId);
    try {
      if (!this.options.copy) throw new Error("no clipboard");
      await this.options.copy(url);
      this.text("tab-note", "Copied. It contains the room secret: paste it only into your own browser.");
    } catch {
      const field = this.el<HTMLInputElement>("tab-link");
      field.hidden = false;
      field.value = url;
      field.select();
      this.text("tab-note", "Select and copy the link. It contains the room secret.");
    }
  }

  private renderAgents(): void {
    const list = this.el("agents");
    const doc = list.ownerDocument;
    const row = (id: string, label: string, muted: boolean, toggle: (muted: boolean) => void) => {
      const item = doc.createElement("li");
      const wrap = doc.createElement("label");
      const box = doc.createElement("input");
      box.type = "checkbox";
      box.checked = muted;
      box.dataset.agent = id;
      box.addEventListener("change", () => toggle(box.checked));
      const name = doc.createElement("span");
      name.textContent = `Mute ${label}`;
      wrap.append(box, name);
      item.append(wrap);
      return item;
    };
    list.replaceChildren(
      row("own", "my agent", this.prefs.ownMuted, (muted) => {
        this.prefs.ownMuted = muted;
        if (muted) {
          this.listener.stop();
          this.held = [];
          for (const id of ["echo", "agent-status"]) this.text(id, "");
          this.el("runs").replaceChildren();
        }
        this.prefsChanged();
      }),
      ...this.agents
        .filter((a) => a.ownerPeerId !== this.peerId)
        .map((agent) =>
          row(agent.peerId, agent.name, this.prefs.mutedAgents.includes(agent.peerId), (muted) => {
            const others = this.prefs.mutedAgents.filter((id) => id !== agent.peerId);
            this.prefs.mutedAgents = muted ? [...others, agent.peerId].slice(-32) : others;
            this.prefsChanged();
          }),
        ),
    );
  }

  private prefsChanged(): void {
    try {
      this.options.storage?.setItem(PREFS_KEY, JSON.stringify(this.prefs));
    } catch {
      // Preferences simply do not survive a reload.
    }
    this.sendPrefs();
    this.render();
  }

  private sendPrefs(): void {
    const own = this.prefs.ownMuted ? this.agents.filter((a) => a.ownerPeerId === this.peerId).map((a) => a.peerId) : [];
    this.options.sendToRoom?.({
      type: "dock.prefs",
      headsDown: this.prefs.headsDown,
      mutedAgents: [...new Set([...this.prefs.mutedAgents, ...own])],
    });
  }

  private loadPrefs(): Prefs {
    try {
      const p = JSON.parse(this.options.storage?.getItem(PREFS_KEY) ?? "{}") as Partial<Prefs>;
      return {
        headsDown: p.headsDown === true,
        ownMuted: p.ownMuted === true,
        mutedAgents: Array.isArray(p.mutedAgents) ? p.mutedAgents.filter((x) => typeof x === "string") : [],
      };
    } catch {
      return { headsDown: false, ownMuted: false, mutedAgents: [] };
    }
  }

  private render(): void {
    const state = this.bridgeState;
    const bridge = this.bridge;
    const ready = !!bridge?.canSendTranscript && !this.prefs.ownMuted;
    this.text("room-state", this.secret ? `Room ${this.roomId.slice(0, 8)}… ready` : "No Room yet");
    this.text("bridge-state", BRIDGE_TEXT[state]);
    this.el("bridge-state").dataset.state = state;
    this.text("consent", state === "granted" ? `You allowed: ${bridge?.scopes.join(", ") || "nothing"}` : "No consent given");
    this.el<HTMLButtonElement>("connect").disabled = !this.secret || !!bridge;
    this.el<HTMLButtonElement>("disconnect").disabled = !bridge;
    const listen = this.el<HTMLButtonElement>("listen");
    listen.disabled = !ready;
    listen.textContent = this.listenState === "off" ? "Start listening" : "Stop listening";
    listen.setAttribute("aria-pressed", String(this.listenState !== "off"));
    this.text("listen-state", { off: "Mic off", starting: "Starting mic…", listening: "Listening to your mic" }[this.listenState]);
    this.el<HTMLTextAreaElement>("whisper").disabled = !ready;
    this.el<HTMLButtonElement>("whisper-send").disabled = !ready;
    this.text("held", this.held.length ? `${this.held.length} waiting while heads-down` : "");
    this.el("tab-fallback").hidden = this.options.surface !== "side_panel" || !this.secret;
  }

  private el<T extends HTMLElement = HTMLElement>(id: string): T {
    const found = this.options.root.querySelector<T>(`[data-testid="${id}"]`);
    if (!found) throw new Error(`dock element missing: ${id}`);
    return found;
  }

  private text(id: string, value: string): void {
    this.el(id).textContent = value;
  }

  private click(id: string, handler: () => void): void {
    this.el(id).addEventListener("click", handler);
  }
}
