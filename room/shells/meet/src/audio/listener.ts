/** Owner mic -> on-device recognition -> text. Off until the user starts it. */
import { captureOwnerMic, MicError, type MicFailure } from "./mic.ts";
import type { RecognitionSession, SpeechEngine } from "./recognizer.ts";

export type ListenFailure = MicFailure | "unsupported" | "unavailable" | "install_failed" | "recognition_failed";
export type ListenState = "off" | "starting" | "listening";

export interface ListenerOptions {
  engine: SpeechEngine | null;
  lang: string;
  capture?: () => Promise<MediaStreamTrack>;
  onText(text: string, final: boolean): void;
  onState(state: ListenState): void;
  onFailure(reason: ListenFailure): void;
  now?: () => number;
}

const FATAL = new Set(["not-allowed", "service-not-allowed", "language-not-supported", "audio-capture", "phrases-not-supported"]);

export class OwnerListener {
  state: ListenState = "off";
  private track: MediaStreamTrack | null = null;
  private session: RecognitionSession | null = null;
  private generation = 0;
  private restarts: number[] = [];

  private readonly options: ListenerOptions;

  constructor(options: ListenerOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.state !== "off") return;
    const { engine, lang } = this.options;
    if (!engine) return this.options.onFailure("unsupported");
    const generation = ++this.generation;
    const stale = () => generation !== this.generation;
    this.setState("starting");
    try {
      const status = await engine.status(lang);
      if (stale()) return;
      if (status === "unavailable") return this.fail("unavailable");
      // Install before the mic prompt: install() needs the click's user activation.
      if (status !== "available" && !(await engine.install(lang))) {
        return stale() ? undefined : this.fail("install_failed");
      }
      if (stale()) return;
      const track = await (this.options.capture ?? captureOwnerMic)();
      if (stale()) return track.stop(); // stopped while the prompt was open
      this.track = track;
      track.addEventListener?.("ended", () => !stale() && this.fail("no_device"));
      this.restarts = [];
      this.run(generation);
      if (!stale()) this.setState("listening");
    } catch (error) {
      if (!stale()) this.fail(error instanceof MicError ? error.reason : "recognition_failed");
    }
  }

  stop(): void {
    this.generation++;
    const session = this.session;
    this.session = null;
    if (session) {
      session.onresult = session.onerror = session.onend = null;
      session.abort();
    }
    this.track?.stop();
    this.track = null;
    if (this.state !== "off") this.setState("off");
  }

  private run(generation: number): void {
    const session = this.options.engine!.create(this.options.lang);
    this.session = session;
    session.onresult = (event) => {
      if (generation !== this.generation) return;
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i]!;
        const text = result[0]?.transcript.trim();
        if (text) this.options.onText(text, result.isFinal);
      }
    };
    session.onerror = (event) => {
      if (generation === this.generation && FATAL.has(event.error)) this.fail("recognition_failed");
    };
    // Continuous recognition still ends now and then; restart, but not in a tight loop.
    session.onend = () => {
      if (generation !== this.generation) return;
      const now = (this.options.now ?? Date.now)();
      this.restarts = [...this.restarts.filter((t) => now - t < 10_000), now];
      if (this.restarts.length > 5) return this.fail("recognition_failed");
      try {
        this.run(generation);
      } catch {
        this.fail("recognition_failed");
      }
    };
    session.start(this.track!);
  }

  private fail(reason: ListenFailure): void {
    this.stop();
    this.options.onFailure(reason);
  }

  private setState(state: ListenState): void {
    this.state = state;
    this.options.onState(state);
  }
}
