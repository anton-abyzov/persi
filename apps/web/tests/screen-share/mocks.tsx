// Stand-ins for what the card's screen line reads (increment 2081): the other machine's
// readiness, its answer to "Remind me on", this app's record of that machine, and the toasts.
// `?state=` picks what the machine says first, `?answer=` what it says to a press.
import type {
  ScreenShareAskState,
  ScreenShareMachineReadiness,
  ScreenShareReadiness,
} from "@specweave-studio/contracts";

import type {
  AskSetupAnswer,
  MachineReadinessAnswer,
} from "../../src/components/screenShare/screenShareReadiness.logic";

const params = new URLSearchParams(location.search);
const answerKind = params.get("answer") ?? "queued";
const state = params.get("state") ?? "one-step";
const linux = state === "linux-off";
export const MACHINE = linux ? "Office Linux" : "Studio Mac";

const SENT = Date.parse("2026-12-10T09:01:00.000Z");
const SEEN = Date.parse("2026-12-10T09:04:00.000Z");
const HELD = { state: "held", at: SENT } satisfies ScreenShareAskState;
const QUEUED = { state: "queued", at: SENT } satisfies ScreenShareAskState;
const SHOWN = { state: "shown", at: SENT, seenAt: SEEN } satisfies ScreenShareAskState;

const mac = (screenRecording: boolean) =>
  ({
    screenRecording,
    control: null,
    controlList: "accessibility",
    controlWasAllowed: false,
  }) satisfies ScreenShareReadiness;

const OFF: ScreenShareMachineReadiness = {
  app: "attached",
  supported: true,
  enabled: false,
  readiness: mac(true),
};
const CLOSED: ScreenShareMachineReadiness = {
  app: "not_running",
  supported: false,
  enabled: false,
};
const CLOSED_HELD: ScreenShareMachineReadiness = { ...CLOSED, ask: HELD };
const LINUX_OFF: ScreenShareMachineReadiness = {
  app: "attached",
  supported: true,
  enabled: false,
  platform: "linux",
  readiness: {
    screenRecording: true,
    control: null,
    controlList: "",
    controlWasAllowed: false,
    platform: "linux",
  },
};

const STATES: Record<string, MachineReadinessAnswer> = {
  "one-step": OFF,
  "two-steps": { ...OFF, readiness: mac(false) },
  closed: CLOSED,
  "linux-off": LINUX_OFF,
  "ask-held": CLOSED_HELD,
  "ask-queued": { ...OFF, ask: QUEUED },
  "ask-shown": { ...OFF, ask: SHOWN },
};

/** Each answer to a press, and what the machine's readiness says after it. */
const ANSWERS: Record<
  string,
  { readonly result: AskSetupAnswer | null; readonly after?: MachineReadinessAnswer }
> = {
  queued: { result: { asked: true, delivery: "queued" }, after: { ...OFF, ask: QUEUED } },
  shown: { result: { asked: true, delivery: "shown" }, after: { ...OFF, ask: SHOWN } },
  held: { result: { asked: false, reason: "not_running", delivery: "held" }, after: CLOSED_HELD },
  no_answer: { result: { asked: false, reason: "not_running", delivery: "no_answer" } },
  too_soon: {
    result: { asked: false, reason: "too_soon", retryInMs: 7 * 60_000 },
    after: { ...OFF, ask: QUEUED },
  },
  unconfirmed: { result: { asked: true } },
  refused: { result: "refused", after: "refused" },
  unreachable: { result: "unreachable", after: "unreachable" },
  not_connected: { result: null, after: "unreachable" },
};

let readiness: MachineReadinessAnswer = STATES[state]!;

/** Read by verify.mjs. */
export const calls = { reads: 0, asks: 0 };

export const readMachineReadiness = async (): Promise<MachineReadinessAnswer> => {
  calls.reads++;
  return readiness;
};
export const askMachineToSetUp = async (): Promise<AskSetupAnswer | null> => {
  calls.asks++;
  const { result, after } = ANSWERS[answerKind]!;
  // Long enough to see the button wait for the answer.
  await new Promise((done) => setTimeout(done, 250));
  if (after !== undefined) readiness = after;
  return result;
};

const CONFIGS = new Map([
  [
    "machine-other",
    {
      environment: {
        platform: { os: linux ? "linux" : "darwin" },
        capabilities: { screenShare: true },
      },
    },
  ],
]);
export const useServerConfigs = () => CONFIGS;
/** This window is connected to it: a machine it is not connected to is not read. */
const ENVIRONMENTS = {
  environments: [{ environmentId: "machine-other", connection: { phase: "connected" } }],
};
export const useEnvironments = () => ENVIRONMENTS;
export const readStoredBrowserDpopKey = () => {
  throw new Error("Read only with a desktop bridge, which the card scenes have none of.");
};

/** The words of each toast, listed in the page. Where toasts sit is not this fixture's subject. */
export const toastManager = {
  add(toast: { type: string; title: string; description?: string }) {
    const item = document.createElement("li");
    item.dataset.fixtureToast = toast.type;
    for (const words of [toast.title, toast.description]) {
      if (words === undefined) continue;
      const line = document.createElement("p");
      line.textContent = words;
      item.append(line);
    }
    document.querySelector("[data-fixture-toasts]")!.append(item);
  },
};
