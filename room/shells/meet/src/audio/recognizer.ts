/**
 * On-device speech recognition only (CONTRACT §6: "via local ASR").
 * Browsers' default Web Speech path may upload audio to a cloud service, so an
 * engine is offered only where `processLocally` can be demanded. There is no
 * cloud fallback.
 */

export type EngineStatus = "available" | "downloadable" | "downloading" | "unavailable";

export interface RecognitionSession {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  processLocally: boolean;
  onresult: ((event: RecognitionResultEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(track: MediaStreamTrack): void;
  abort(): void;
}

export interface RecognitionResultEvent {
  resultIndex: number;
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
}

export interface SpeechEngine {
  status(lang: string): Promise<EngineStatus>;
  /** Needs transient user activation when a language pack must be downloaded. */
  install(lang: string): Promise<boolean>;
  create(lang: string): RecognitionSession;
}

interface RecognitionConstructor {
  new (): RecognitionSession;
  available?(options: { langs: string[]; processLocally: boolean }): Promise<EngineStatus>;
  install?(options: { langs: string[]; processLocally: boolean }): Promise<boolean>;
}

export function onDeviceEngine(win: object = globalThis): SpeechEngine | null {
  const w = win as { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor };
  const Recognition = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  if (!Recognition || typeof Recognition.available !== "function" || typeof Recognition.install !== "function") return null;
  if (!("processLocally" in new Recognition())) return null;
  const options = (lang: string) => ({ langs: [lang], processLocally: true });
  return {
    status: (lang) => Recognition.available!(options(lang)),
    install: (lang) => Recognition.install!(options(lang)),
    create(lang) {
      const session = new Recognition();
      session.lang = lang;
      session.continuous = true;
      session.interimResults = true;
      session.processLocally = true;
      return session;
    },
  };
}
