/** One dock connection to the owner's local Hermes (CONTRACT §5). */
import { BRIDGE_URL } from "../config.ts";
import { parseAgentMessage, type AgentToDock, type Hello, type Scope, type Transcript } from "./protocol.ts";

export type BridgeState =
  | "disconnected"
  | "connecting"
  | "awaiting_consent"
  | "granted"
  | "denied"
  | "unreachable";

export interface BridgeOptions {
  roomId: string;
  peerId: string;
  origin: string;
  url?: string;
  WebSocketImpl?: typeof WebSocket;
  onState(state: BridgeState): void;
  onMessage(message: Exclude<AgentToDock, { type: "consent" }>): void;
}

export class BridgeClient {
  state: BridgeState = "disconnected";
  scopes: Scope[] = [];
  private socket: WebSocket | null = null;
  private token = "";

  private readonly options: BridgeOptions;

  constructor(options: BridgeOptions) {
    this.options = options;
  }

  get canSendTranscript(): boolean {
    return this.state === "granted" && this.scopes.includes("transcript");
  }

  connect(): void {
    if (this.socket) return;
    const Impl = this.options.WebSocketImpl ?? WebSocket;
    this.setState("connecting");
    let socket: WebSocket;
    try {
      socket = new Impl(this.options.url ?? BRIDGE_URL);
    } catch {
      this.setState("unreachable");
      return;
    }
    this.socket = socket;
    let opened = false;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      opened = true;
      const { roomId, peerId, origin } = this.options;
      const hello: Hello = { v: 0, type: "hello", roomId, peerId, origin, shell: "meet" };
      socket.send(JSON.stringify(hello));
      this.setState("awaiting_consent");
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      const message = parseAgentMessage(event.data);
      if (!message) return;
      if (message.type === "consent") {
        if (message.granted) {
          this.token = message.token;
          this.scopes = message.scopes;
          this.setState("granted");
        } else {
          this.drop("denied");
        }
      } else if (this.state === "granted") {
        this.options.onMessage(message);
      }
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.drop(opened ? "disconnected" : "unreachable");
    };
    socket.onerror = () => {}; // onclose follows and carries the outcome
  }

  disconnect(): void {
    this.drop("disconnected");
  }

  /** Returns false (and sends nothing) without consent for the transcript scope. */
  sendTranscript(text: string, final: boolean, ts = Date.now()): boolean {
    if (!this.canSendTranscript || !this.socket || this.socket.readyState !== 1) return false;
    const message: Transcript = {
      v: 0,
      type: "transcript",
      speakerPeerId: this.options.peerId,
      isOwner: true,
      text,
      final,
      ts,
      token: this.token,
    };
    this.socket.send(JSON.stringify(message));
    return true;
  }

  private drop(state: BridgeState): void {
    const socket = this.socket;
    this.socket = null;
    this.token = "";
    this.scopes = [];
    socket?.close(1000);
    this.setState(state);
  }

  private setState(state: BridgeState): void {
    this.state = state;
    this.options.onState(state);
  }
}
