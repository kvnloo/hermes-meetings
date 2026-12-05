/**
 * The only audio source in this shell: the local user's own microphone, through
 * getUserMedia. Meeting audio is never read.
 */

export type MicFailure = "denied" | "blocked_by_frame" | "no_device" | "failed";

export class MicError extends Error {
  readonly reason: MicFailure;
  constructor(reason: MicFailure) {
    super(`microphone ${reason}`);
    this.reason = reason;
  }
}

export const OWNER_MIC_CONSTRAINTS: MediaStreamConstraints = {
  // Echo cancellation reduces, but cannot guarantee removal of, speaker bleed from the call.
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  video: false,
};

export async function captureOwnerMic(
  media: Pick<MediaDevices, "getUserMedia"> | undefined = navigator.mediaDevices,
  doc: Document | undefined = globalThis.document,
): Promise<MediaStreamTrack> {
  if (!media?.getUserMedia) throw new MicError("failed");
  let stream: MediaStream;
  try {
    stream = await media.getUserMedia(OWNER_MIC_CONSTRAINTS);
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === "NotAllowedError" || name === "SecurityError") {
      throw new MicError(frameAllows("microphone", doc) === false ? "blocked_by_frame" : "denied");
    }
    throw new MicError(name === "NotFoundError" ? "no_device" : "failed");
  }
  const [track] = stream.getAudioTracks();
  if (!track) throw new MicError("no_device");
  return track;
}

/** Whether the embedding page delegated a feature to this frame. undefined = browser cannot say. */
export function frameAllows(feature: string, doc: Document | undefined = globalThis.document): boolean | undefined {
  const policy = (doc as unknown as { featurePolicy?: { allowsFeature(f: string): boolean } } | undefined)?.featurePolicy;
  return policy?.allowsFeature(feature);
}
