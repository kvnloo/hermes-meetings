/** Browser wiring shared by the side panel and the own-tab dock. */
import { onDeviceEngine } from "../audio/recognizer.ts";
import { shellPeerId } from "../shell/identity.ts";
import { Dock, type DockOptions } from "./dock.ts";

export async function bootDock(
  extra: Pick<DockOptions, "surface"> & Partial<DockOptions>,
): Promise<Dock> {
  let storage: Storage | undefined;
  try {
    storage = window.localStorage;
  } catch {
    storage = undefined;
  }
  const dock = new Dock({
    root: document.getElementById("app")!,
    origin: location.origin,
    pageUrl: location.href,
    lang: navigator.language || "en-US",
    engine: onDeviceEngine(window),
    storage,
    peerId: extra.peerId ?? (await shellPeerId()),
    openTab: (url) => {
      const tab = window.open(url, "hermes-room-dock");
      if (tab) tab.opener = null;
      return !!tab;
    },
    copy: (text) => navigator.clipboard.writeText(text),
    ...extra,
  });
  window.addEventListener("pagehide", () => dock.destroy());
  return dock;
}
