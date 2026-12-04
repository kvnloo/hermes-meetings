import type { EngineStatus, RecognitionSession, SpeechEngine } from "../../src/audio/recognizer.ts";

export function fakeTrack() {
  const listeners: (() => void)[] = [];
  const track = {
    kind: "audio",
    stopped: false,
    stop() {
      track.stopped = true;
    },
    addEventListener(_: string, fn: () => void) {
      listeners.push(fn);
    },
    end: () => listeners.forEach((fn) => fn()),
  };
  return track as typeof track & MediaStreamTrack;
}

export function fakeEngine(initial: EngineStatus = "available") {
  const sessions: (RecognitionSession & { track?: MediaStreamTrack; aborted: boolean })[] = [];
  const engine = {
    sessions,
    installs: 0,
    installResult: true,
    status: async () => initial,
    async install() {
      engine.installs++;
      return engine.installResult;
    },
    create(lang: string) {
      const session = {
        lang,
        continuous: true,
        interimResults: true,
        processLocally: true,
        aborted: false,
        track: undefined as MediaStreamTrack | undefined,
        onresult: null,
        onerror: null,
        onend: null,
        start(track: MediaStreamTrack) {
          session.track = track;
        },
        abort() {
          session.aborted = true;
        },
      } as RecognitionSession & { track?: MediaStreamTrack; aborted: boolean };
      sessions.push(session);
      return session;
    },
    say(text: string, isFinal: boolean) {
      sessions.at(-1)!.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal })] });
    },
  };
  return engine satisfies SpeechEngine & Record<string, unknown>;
}
