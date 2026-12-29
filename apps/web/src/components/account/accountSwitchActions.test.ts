import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AccountSwitchOutcome } from "../../cloud/accountSwitcher";

const runtime = vi.hoisted(() => ({
  switchTo: vi.fn<(accountId: string) => Promise<AccountSwitchOutcome>>(),
  add: vi.fn<() => Promise<AccountSwitchOutcome>>(),
  toasts: [] as Array<{
    readonly id: string;
    readonly title: string;
    readonly description?: string;
    readonly retry: boolean;
  }>,
  closed: [] as Array<string>,
}));
vi.mock("../../cloud/accountSwitcher", () => ({
  getAccountSwitcher: () => ({
    getState: () => ({
      accounts: [
        { id: "main", name: "Ada", email: null, current: true },
        { id: "b", name: "Work", email: null, current: false },
      ],
    }),
    switchTo: runtime.switchTo,
    add: runtime.add,
  }),
}));
vi.mock("../ui/toast", () => ({
  toastManager: {
    add: (toast: { title: string; description?: string; actionProps?: unknown }) => {
      const id = `t${runtime.toasts.length + 1}`;
      runtime.toasts.push({
        id,
        title: toast.title,
        ...(toast.description === undefined ? {} : { description: toast.description }),
        retry: toast.actionProps !== undefined,
      });
      return id;
    },
    close: (id: string) => void runtime.closed.push(id),
  },
}));

const { addAccount, SWITCH_ANSWER_CAP_MS, switchToAccount } =
  await import("./accountSwitchActions");

/** A promise the test settles by hand. */
function answer() {
  let settle: (outcome: AccountSwitchOutcome) => void = () => undefined;
  const promise = new Promise<AccountSwitchOutcome>((resolve) => (settle = resolve));
  return { promise, settle };
}

const errors = () => runtime.toasts.filter((toast) => toast.title.startsWith("Could not"));

describe("account switch actions", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    runtime.switchTo.mockReset();
    runtime.add.mockReset();
    runtime.toasts.length = 0;
    runtime.closed.length = 0;
  });
  afterEach(() => vi.useRealTimers());

  it("runs one switch at a time: a second click, shortcut or add waits for the first", async () => {
    const first = answer();
    runtime.switchTo.mockReturnValueOnce(first.promise);
    switchToAccount("b");
    switchToAccount("b");
    addAccount();
    expect(runtime.switchTo).toHaveBeenCalledOnce();
    expect(runtime.add).not.toHaveBeenCalled();
    first.settle("ok");
    await vi.runAllTimersAsync();
    runtime.add.mockResolvedValueOnce("ok");
    addAccount();
    expect(runtime.add).toHaveBeenCalledOnce();
  });

  it("stops waiting after the cap, and closes its error once the app says ok after all", async () => {
    const late = answer();
    runtime.switchTo.mockReturnValueOnce(late.promise);
    switchToAccount("b");
    await vi.advanceTimersByTimeAsync(SWITCH_ANSWER_CAP_MS);
    const [failure] = errors();
    expect(failure).toMatchObject({ title: "Could not open Work", retry: true });
    // Not stuck: the next switch starts.
    runtime.switchTo.mockReturnValueOnce(new Promise(() => undefined));
    switchToAccount("b");
    expect(runtime.switchTo).toHaveBeenCalledTimes(2);
    late.settle("ok");
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.closed).toContain(failure!.id);
    await vi.advanceTimersByTimeAsync(SWITCH_ANSWER_CAP_MS);
  });

  it("asks for a service update, with Try again for afterwards", async () => {
    runtime.add.mockResolvedValueOnce("service-outdated");
    addAccount();
    await vi.advanceTimersByTimeAsync(0);
    expect(errors()).toEqual([
      expect.objectContaining({ title: "Could not add an account", retry: true }),
    ]);
    expect(errors()[0]!.description).toContain("Update at the bottom of the sidebar");
  });
});
