// Depth presence in the meeting page. Off by default, opt-in on both ends:
//   "Send 3D" publishes your rgbd track next to your normal camera.
//   "3D" on a remote camera tile appears only when depth exists for that person: their own rgbd track, or one the
//   depth bot makes for them from their capture-only phones. It subscribes to that track and replaces the flat
//   video with the head-tracked surface. Turning it off unsubscribes again.
import { isRgbdTrack, rgbdTarget } from './rgbd.mjs';

const SCREEN_CM_KEY = 'hermes.depth.screenWidthCm';
const DEFAULT_SCREEN_CM = 34; // a 15-16" laptop panel; set yours in the 3D tile

export function createDepth({ RoomEvent, Track, button, notice }) {
  let base = null;
  const manifest = fetch('/depth/manifest.json', { cache: 'no-store', credentials: 'omit', redirect: 'error' })
    .then((r) => (r.ok ? r.json() : null))
    .then((m) => { base = typeof m?.base === 'string' && /^\/depth\/vendor\/[0-9a-f]{12}\/$/.test(m.base) ? m.base : null; })
    .catch(() => {});
  let room = null, canPublish = false, sender = null, head = null, headStarting = null, frame = 0;
  const views = new Map(); // person identity -> { on, button, size, stage, renderer, rgbdVideo, track }
  const stats = { sender: null, head: null, views: {} };
  // Read-only diagnostics for tests/browser/depth_proof.py: numbers and the tracking video, never room state.
  globalThis.hermesDepth = {
    stats,
    headVideo: () => head?.video ?? null,
    bitrates: () => Object.fromEntries([...(room?.remoteParticipants.values() ?? [])].flatMap((p) =>
      [...p.trackPublications.values()].filter((pub) => pub.track)
        .map((pub) => [pub.trackName || pub.source, Math.round((pub.track.currentBitrate || 0) / 1000)]))),
  };

  const screenCm = () => Number(localStorage.getItem(SCREEN_CM_KEY)) || DEFAULT_SCREEN_CM;
  const say = (text) => { notice.textContent = text; };
  const view = (identity) => views.get(identity) ?? views.set(identity, { on: false }).get(identity);
  const cameraFigure = (identity) => room?.remoteParticipants.get(identity)?.getTrackPublication(Track.Source.Camera)
    ?.track?.attachedElements?.[0]?.closest('figure');

  // The rgbd publication to draw for a person: the depth bot's (several views) over their own browser's.
  function rgbdFor(identity) {
    let own = null;
    for (const publisher of room?.remoteParticipants.values() ?? []) {
      for (const pub of publisher.trackPublications.values()) {
        if (!isRgbdTrack(pub.trackName) || rgbdTarget(pub.trackName, publisher) !== identity) continue;
        if (publisher.identity !== identity) return pub;
        own = pub;
      }
    }
    return own;
  }

  function syncSendButton() {
    button.hidden = !room || !canPublish || !base;
    button.setAttribute('aria-pressed', String(!!sender));
    button.textContent = sender ? 'Sending 3D' : 'Send 3D';
  }

  async function toggleSend() {
    if (!room) return;
    button.disabled = true;
    say('');
    try {
      if (sender) {
        const s = sender;
        sender = null;
        await s.stop();
      } else {
        const local = room.localParticipant;
        if (!local.isCameraEnabled) await local.setCameraEnabled(true);
        const cameraTrack = local.getTrackPublication(Track.Source.Camera)?.track?.mediaStreamTrack;
        if (!cameraTrack) throw new Error('no camera');
        const { startSender } = await import('./sender.mjs');
        say('Starting 3D: loading the depth model…');
        sender = await startSender({ room, Track, cameraTrack, base });
        stats.sender = sender.stats;
        say('');
      }
    } catch (error) {
      sender = null;
      console.warn('3D send failed:', error?.message || error);
      say('3D sending is unavailable on this device or browser.');
    } finally {
      button.disabled = false;
      syncSendButton();
    }
  }
  button.addEventListener('click', toggleSend);

  // Show the 3D toggle on a person's camera tile exactly when depth exists for them.
  function syncToggle(identity) {
    if (!room || !identity || identity === room.localParticipant.identity) return;
    const v = view(identity);
    const figure = cameraFigure(identity);
    if (!(base && figure && rgbdFor(identity))) {
      if (v.on) void setView(identity, false);
      v.button?.remove();
      v.button = undefined;
      return;
    }
    if (v.on && v.track && rgbdFor(identity)?.track !== v.track) { // a better source appeared (the bot)
      unmount(identity);
      void setView(identity, true);
    }
    if (v.button && figure.contains(v.button)) return;
    v.button?.remove();
    v.button = Object.assign(document.createElement('button'), { type: 'button', className: 'depth-toggle', textContent: '3D' });
    v.button.setAttribute('aria-pressed', String(v.on));
    v.button.addEventListener('click', () => setView(identity, !v.on));
    figure.querySelector('figcaption')?.append(v.button);
  }

  async function setView(identity, on) {
    const v = view(identity);
    v.on = on;
    v.button?.setAttribute('aria-pressed', String(on));
    if (on) {
      try {
        await startHead();
      } catch {
        v.on = false;
        v.button?.setAttribute('aria-pressed', 'false');
        say('3D view needs your camera to follow your head.');
        return;
      }
      const publication = rgbdFor(identity);
      if (!v.on || !publication) return;
      publication.setSubscribed(true);
      if (publication.track) mount(identity, publication.track);
    } else {
      unmount(identity);
      rgbdFor(identity)?.setSubscribed(false);
      if (![...views.values()].some((x) => x.on)) stopHead();
    }
  }

  async function startHead() {
    if (head) return;
    headStarting ??= import('./viewer.mjs').then(({ HeadTracker }) => HeadTracker.start(base));
    try {
      head = await headStarting;
      stats.head = head.stats;
    } finally {
      headStarting = null;
    }
    tick();
  }

  function stopHead() {
    head?.stop();
    head = null;
    stats.head = null;
    cancelAnimationFrame(frame);
  }

  async function mount(identity, track) {
    const v = view(identity);
    const figure = cameraFigure(identity);
    if (!v.on || v.stage || !figure) return;
    const { SurfaceRenderer } = await import('./viewer.mjs');
    if (!v.on || v.stage) return;
    const stage = Object.assign(document.createElement('div'), { className: 'depth-stage' });
    // The rgbd video stays laid out under the canvas so LiveKit's adaptive stream keeps it flowing.
    const rgbdVideo = track.attach();
    rgbdVideo.muted = true;
    rgbdVideo.playsInline = true;
    const canvas = document.createElement('canvas');
    stage.append(rgbdVideo, canvas);
    const flat = figure.querySelector('video');
    flat.hidden = true;
    figure.insertBefore(stage, flat);
    v.size = Object.assign(document.createElement('input'), { type: 'number', min: 15, max: 200, step: 1,
      value: String(screenCm()), className: 'depth-size', title: 'Your screen width in cm, for true-scale depth' });
    v.size.setAttribute('aria-label', 'Screen width (cm)');
    v.size.addEventListener('change', () => { if (Number(v.size.value) >= 15) localStorage.setItem(SCREEN_CM_KEY, v.size.value); });
    figure.querySelector('figcaption')?.append(v.size);
    Object.assign(v, { stage, track, rgbdVideo });
    try {
      v.renderer = new SurfaceRenderer(canvas, rgbdVideo);
      stats.views[identity] = v.renderer.stats;
    } catch {
      unmount(identity);
      say('3D view needs WebGL2.');
    }
  }

  function unmount(identity) {
    const v = views.get(identity);
    if (!v?.stage) return;
    v.renderer?.close();
    v.track?.detach(v.rgbdVideo);
    v.stage.nextElementSibling?.removeAttribute('hidden');
    v.stage.remove();
    v.size?.remove();
    delete stats.views[identity];
    Object.assign(v, { stage: undefined, renderer: undefined, track: undefined, rgbdVideo: undefined, size: undefined });
  }

  function tick() {
    cancelAnimationFrame(frame);
    if (!head) return;
    const cmPerPx = screenCm() / screen.width;
    const pose = head.view();
    for (const v of views.values()) if (v.renderer) v.renderer.draw(pose, cmPerPx);
    if (pose) stats.eye = pose.eye;
    frame = requestAnimationFrame(tick);
  }

  const personOf = (publication, publisher) =>
    isRgbdTrack(publication.trackName) ? rgbdTarget(publication.trackName, publisher) : publisher.identity;

  return {
    owns: (publication) => isRgbdTrack(publication?.trackName),
    async join(joinedRoom, mayPublish) {
      await manifest;
      room = joinedRoom;
      canPublish = mayPublish;
      const remoteChange = (publication, publisher) => syncToggle(personOf(publication, publisher));
      room.on(RoomEvent.TrackPublished, remoteChange);
      room.on(RoomEvent.TrackUnpublished, remoteChange);
      room.on(RoomEvent.TrackSubscribed, (track, publication, publisher) => {
        const identity = personOf(publication, publisher);
        if (!isRgbdTrack(publication.trackName)) return syncToggle(identity);
        if (identity && view(identity).on && rgbdFor(identity) === publication) mount(identity, track);
        else publication.setSubscribed(false);
      });
      room.on(RoomEvent.TrackUnsubscribed, (track, publication, publisher) => {
        const identity = personOf(publication, publisher);
        if (isRgbdTrack(publication.trackName) && views.get(identity)?.track === track) unmount(identity);
        syncToggle(identity);
      });
      room.on(RoomEvent.ParticipantDisconnected, (participant) => {
        unmount(participant.identity);
        views.get(participant.identity)?.button?.remove();
        views.delete(participant.identity);
        for (const identity of views.keys()) syncToggle(identity); // the depth bot may have left
        if (![...views.values()].some((x) => x.on)) stopHead();
      });
      room.on(RoomEvent.LocalTrackUnpublished, (publication) => {
        if (sender && publication.source === Track.Source.Camera) void toggleSend();
      });
      for (const publisher of room.remoteParticipants.values()) {
        for (const publication of publisher.trackPublications.values()) {
          if (isRgbdTrack(publication.trackName) && publication.isSubscribed) publication.setSubscribed(false);
        }
        syncToggle(publisher.identity);
      }
      syncSendButton();
    },
    leave() {
      const s = sender;
      sender = null;
      void s?.stop();
      for (const identity of views.keys()) unmount(identity);
      views.clear();
      stopHead();
      room = null;
      say('');
      syncSendButton();
    },
  };
}
