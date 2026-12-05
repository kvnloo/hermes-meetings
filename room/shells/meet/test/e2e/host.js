// The Meet side of the fake: hosts both add-on frames and keeps the activity state.
const params = new URLSearchParams(location.search);
const allow = params.get("allow") ?? "microphone; loopback-network; local-network-access; on-device-speech-recognition";
const ADDON = "http://127.0.0.1:4410";
window.calls = [];
// A joiner's state arrives in the fragment so this fake never puts the secret on the wire itself.
const join = new URLSearchParams(location.hash.slice(1)).get("join");
window.activity = join ? JSON.parse(join) : null;
const frames = {};

function mount(name, url, parentNode) {
  const frame = document.createElement("iframe");
  frame.id = name;
  frame.name = name;
  frame.allow = allow;
  frame.src = url;
  parentNode.append(frame);
  frames[name] = frame;
}

mount("side", `${ADDON}/sidepanel.html`, document.body);
if (window.activity) mount("main", window.activity.mainStageUrl, document.getElementById("stage"));

addEventListener("message", (event) => {
  const m = event.data;
  const from = Object.keys(frames).find((n) => frames[n].contentWindow === event.source);
  if (!from || event.origin !== ADDON || m?.fake !== "meet") return;
  window.calls.push({ from, method: m.method, arg: m.arg });
  const reply = (body) => event.source.postMessage({ fake: "meet", id: m.id, ...body }, ADDON);
  const forward = (to, originator) => {
    if (!frames[to]) return reply({ errorType: "DestinationNotReady" });
    frames[to].contentWindow.postMessage({ fake: "meet", event: "frameToFrameMessage", message: { originator, payload: m.arg } }, ADDON);
    reply({});
  };
  switch (m.method) {
    case "createAddonSession":
      return reply({});
    case "getActivityStartingState":
      return window.activity ? reply({ result: window.activity }) : reply({ errorType: "NoActivityFound" });
    case "startActivity":
      if (window.activity) return reply({ errorType: "ActivityIsOngoing" });
      window.activity = m.arg;
      mount("main", m.arg.mainStageUrl, document.getElementById("stage"));
      return reply({});
    case "notifyMainStage":
      return forward("main", "SIDE_PANEL");
    case "notifySidePanel":
      return forward("side", "MAIN_STAGE");
    case "loadSidePanel":
      return reply({});
    default:
      return reply({ errorType: "InternalError" });
  }
});
