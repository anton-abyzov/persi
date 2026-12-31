import type {
  ServerPrepareServiceUpdateInput,
  ServerPrepareServiceUpdateResult,
} from "@specweave-studio/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const confirm = vi.hoisted(() => vi.fn<(text: string, options?: unknown) => Promise<boolean>>());
vi.mock("../localApi", () => ({ ensureLocalApi: () => ({ dialogs: { confirm } }) }));

import { resetConfirmDialogForTests } from "../confirmDialog";
import { beginRestartPress, resetRestartTrace } from "./restartTrace";
import {
  callPrepare,
  confirmAppRestartForUpdate,
  drainWorkForAppRestart,
  forgetConfirmedPressForTests,
  forgetPreparesForTests,
  registerPrepare,
} from "./serviceUpdateCalls";

// How "Update now" and an app restart reach the service, and what an app
// restart asks when no dialog of the app's own is mounted.

const RUNNING = {
  idle: false,
  stoppedThreads: 0,
  blockers: [
    {
      kind: "run",
      count: 1,
      threadId: "thread-1",
      threadTitle: "Fix login",
      projectId: "project-1",
      projectTitle: "EasyChamp",
    },
  ],
} as unknown as ServerPrepareServiceUpdateResult;
const IDLE: ServerPrepareServiceUpdateResult = { idle: true, stoppedThreads: 0, blockers: [] };

beforeEach(() => {
  (globalThis as { window?: unknown }).window = globalThis;
  forgetPreparesForTests();
  forgetConfirmedPressForTests();
  resetRestartTrace();
  resetConfirmDialogForTests();
  confirm.mockReset();
});

afterEach(() => {
  forgetPreparesForTests();
});

describe("the way to reach the service", () => {
  it("is gone once the only one registered is unregistered", async () => {
    const prepare = vi.fn(async () => RUNNING);
    const unregister = registerPrepare(prepare);
    unregister();
    expect(await callPrepare({ stopWork: false }, 5_000)).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
  });

  it("is the newest one still registered", async () => {
    registerPrepare(async () => RUNNING);
    const unregister = registerPrepare(async () => IDLE);
    expect(await callPrepare({ stopWork: false }, 5_000)).toEqual(IDLE);
    unregister();
    expect(await callPrepare({ stopWork: false }, 5_000)).toEqual(RUNNING);
  });
});

describe("an app restart while work runs, with no dialog of the app's own", () => {
  it("asks the desktop to confirm, and restarts now when the user agrees", async () => {
    registerPrepare(async () => RUNNING);
    confirm.mockResolvedValue(true);
    await expect(confirmAppRestartForUpdate({ version: "0.2.5" })).resolves.toBe("now");
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Fix login"), {
      variant: "destructive",
    });
  });

  it("does not restart when the user declines", async () => {
    registerPrepare(async () => RUNNING);
    confirm.mockResolvedValue(false);
    await expect(confirmAppRestartForUpdate({ version: "0.2.5" })).resolves.toBe("cancel");
  });

  it("asks nothing when nothing runs", async () => {
    registerPrepare(async () => IDLE);
    await expect(confirmAppRestartForUpdate({ version: "0.2.5" })).resolves.toBe("now");
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("the drain before an app restart", () => {
  /** Every call the service gets, with what was running when it came. */
  const recordCalls = (answer: ServerPrepareServiceUpdateResult) => {
    const calls: Array<ServerPrepareServiceUpdateInput> = [];
    registerPrepare(async (input) => {
      calls.push(input);
      return answer;
    });
    return calls;
  };

  it("is interactive once the person chose Restart now for this press", async () => {
    const calls = recordCalls(RUNNING);
    let answer: (agreed: boolean) => void = () => undefined;
    confirm.mockReturnValue(new Promise<boolean>((resolve) => (answer = resolve)));
    beginRestartPress();
    const choice = confirmAppRestartForUpdate({ version: "0.2.5" });
    await vi.waitFor(() => expect(confirm).toHaveBeenCalled());
    // Nothing is stopped while the question is open: only the look went out.
    expect(calls).toEqual([{ stopWork: false }]);
    answer(true);
    await expect(choice).resolves.toBe("now");
    await expect(drainWorkForAppRestart()).resolves.toBe(true);
    expect(calls.at(-1)).toEqual({
      stopWork: true,
      hold: true,
      reason: "app-restart",
      interactive: true,
    });
  });

  it("is interactive for a press that found nothing running and asked nothing", async () => {
    const calls = recordCalls(IDLE);
    beginRestartPress();
    await expect(confirmAppRestartForUpdate({ version: "0.2.5" })).resolves.toBe("now");
    await drainWorkForAppRestart();
    expect(calls.at(-1)?.interactive).toBe(true);
  });

  it("keeps the default budget when a wait for idle comes due later", async () => {
    const calls = recordCalls(RUNNING);
    // The person chose to wait (on this host, declining stands for any choice but now).
    confirm.mockResolvedValue(false);
    beginRestartPress();
    await expect(confirmAppRestartForUpdate({ version: "0.2.5" })).resolves.toBe("cancel");
    // The wait comes due: a new press that asks nobody.
    beginRestartPress("idle wait came due");
    await drainWorkForAppRestart();
    expect(calls.at(-1)).toEqual({ stopWork: true, hold: true, reason: "app-restart" });
  });

  it("never carries one press's confirmation to a later press", async () => {
    const calls = recordCalls(RUNNING);
    confirm.mockResolvedValue(true);
    beginRestartPress();
    await expect(confirmAppRestartForUpdate({ version: "0.2.5" })).resolves.toBe("now");
    beginRestartPress("idle wait came due");
    await drainWorkForAppRestart();
    expect(calls.at(-1)?.interactive).toBeUndefined();
  });

  it("is used once: a second drain for the same press keeps the default budget", async () => {
    const calls = recordCalls(RUNNING);
    confirm.mockResolvedValue(true);
    beginRestartPress();
    await confirmAppRestartForUpdate({ version: "0.2.5" });
    await drainWorkForAppRestart();
    await drainWorkForAppRestart();
    expect(calls.at(-2)?.interactive).toBe(true);
    expect(calls.at(-1)?.interactive).toBeUndefined();
  });

  it("keeps the default budget without a press", async () => {
    const calls = recordCalls(IDLE);
    await confirmAppRestartForUpdate({ version: "0.2.5" });
    await drainWorkForAppRestart();
    expect(calls.at(-1)?.interactive).toBeUndefined();
  });
});
