const ADDON = "http://127.0.0.1:4410";
window.seen = { href: location.href, shell: new URLSearchParams(location.search).get("shell"), secret: location.hash.slice(1), prefs: [] };
window.policy = Object.fromEntries(["microphone", "camera", "display-capture"].map((f) => [f, document.featurePolicy.allowsFeature(f)]));
document.getElementById("info").textContent = `shell=${window.seen.shell}`;
const send = (m) => parent.postMessage({ ns: "hermes-room/shell", v: 0, ...m }, ADDON);
addEventListener("message", (e) => {
  if (e.origin === ADDON && e.data?.type === "dock.prefs") window.seen.prefs.push(e.data);
});
window.announce = () => {
  send({ type: "room.identity", peerId: "ROOMPEERROOMPEER" });
  send({ type: "room.agents", agents: [{ peerId: "SAMSAGENTSAMSAGE", name: "Sam's agent" }] });
};
send({ type: "room.ready" });
