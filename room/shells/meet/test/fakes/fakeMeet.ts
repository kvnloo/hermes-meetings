/**
 * In-memory Meet add-ons SDK. Every property the shell reads off any SDK object
 * is logged, so tests can assert exactly which SDK surface was touched.
 */
import type { ActivityStartingState, FrameToFrameMessage, MeetSdk } from "../../src/meet/sdk.ts";

export const meetError = (errorType: string) => Object.assign(new Error(errorType), { errorType });

export function fakeMeet() {
  const touched: string[] = [];
  const startCalls: ActivityStartingState[] = [];
  const toMain: string[] = [];
  const toSide: string[] = [];
  const projects: string[] = [];
  const handlers: { side?: (m: FrameToFrameMessage) => void; main?: (m: FrameToFrameMessage) => void } = {};
  let sidePanelLoads = 0;

  const spy = <T extends object>(name: string, target: T): T =>
    new Proxy(target, {
      get(object, key) {
        if (typeof key === "string" && key !== "then") touched.push(`${name}.${key}`);
        return Reflect.get(object, key) as unknown;
      },
    });

  const meet = {
    touched,
    startCalls,
    toMain,
    toSide,
    projects,
    handlers,
    state: null as ActivityStartingState | null,
    startError: null as Error | null,
    get sidePanelLoads() {
      return sidePanelLoads;
    },
    sdk: undefined as unknown as MeetSdk,
  };

  const read = async () => {
    if (!meet.state) throw meetError("NoActivityFound");
    return meet.state;
  };
  const side = spy("sidePanel", {
    getActivityStartingState: read,
    async startActivity(state: ActivityStartingState) {
      startCalls.push(state);
      if (meet.startError) throw meet.startError;
      meet.state = state;
    },
    async notifyMainStage(payload: string) {
      toMain.push(payload);
    },
    on(_: "frameToFrameMessage", handler: (m: FrameToFrameMessage) => void) {
      handlers.side = handler;
    },
  });
  const main = spy("mainStage", {
    getActivityStartingState: read,
    async notifySidePanel(payload: string) {
      toSide.push(payload);
    },
    async loadSidePanel() {
      sidePanelLoads++;
    },
    on(_: "frameToFrameMessage", handler: (m: FrameToFrameMessage) => void) {
      handlers.main = handler;
    },
  });
  const session = spy("session", {
    createSidePanelClient: async () => side,
    createMainStageClient: async () => main,
  });
  meet.sdk = spy("sdk", {
    addon: spy("addon", {
      async createAddonSession({ cloudProjectNumber }: { cloudProjectNumber: string }) {
        projects.push(cloudProjectNumber);
        return session;
      },
    }),
  });
  return meet;
}
