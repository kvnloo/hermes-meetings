// Served in place of Google's hosted SDK. Talks to the fake Meet host (the parent page).
(() => {
  const pending = new Map();
  const handlers = [];
  let next = 0;
  addEventListener("message", (event) => {
    const m = event.data;
    if (event.source !== parent || !m || m.fake !== "meet") return;
    if (m.event === "frameToFrameMessage") return handlers.forEach((h) => h(m.message));
    const wait = pending.get(m.id);
    pending.delete(m.id);
    if (!wait) return;
    if (m.errorType) wait.reject(Object.assign(new Error(m.errorType), { errorType: m.errorType }));
    else wait.resolve(m.result);
  });
  const call = (method, arg) =>
    new Promise((resolve, reject) => {
      const id = ++next;
      pending.set(id, { resolve, reject });
      parent.postMessage({ fake: "meet", id, method, arg }, "*");
    });
  const base = {
    getActivityStartingState: () => call("getActivityStartingState"),
    on: (_, handler) => handlers.push(handler),
  };
  window.meet = {
    addon: {
      async createAddonSession(options) {
        await call("createAddonSession", options);
        return {
          createSidePanelClient: async () => ({
            ...base,
            startActivity: (state) => call("startActivity", state),
            notifyMainStage: (payload) => call("notifyMainStage", payload),
          }),
          createMainStageClient: async () => ({
            ...base,
            notifySidePanel: (payload) => call("notifySidePanel", payload),
            loadSidePanel: () => call("loadSidePanel"),
          }),
        };
      },
    },
  };
})();
