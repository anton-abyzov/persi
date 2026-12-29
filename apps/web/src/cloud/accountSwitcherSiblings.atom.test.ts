import type { DesktopAccountsBridge, DesktopAccountsState } from "@specweave-studio/contracts";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  subscribed: 0,
  push: (_state: unknown): void => undefined,
}));

vi.mock("./accountSwitcher", async (importActual) => {
  const actual = await importActual<typeof import("./accountSwitcher")>();
  const bridge = {
    getState: () => new Promise<never>(() => undefined),
    onState: (listener: (state: DesktopAccountsState) => void) => {
      harness.push = listener as (state: unknown) => void;
      return () => undefined;
    },
  } as unknown as DesktopAccountsBridge;
  const switcher = actual.createDesktopAccountSwitcher(bridge);
  return {
    ...actual,
    getAccountSwitcher: () => ({
      ...switcher,
      subscribe: (listener: () => void) => {
        harness.subscribed += 1;
        // A subscription made while the store is telling its listeners must not be told
        // in the same pass: that never ends.
        if (harness.subscribed > 50) throw new Error("subscribed without end");
        return switcher.subscribe(listener);
      },
    }),
  };
});

const { sameComputerAccountsAtom } = await import("./accountSwitcherSiblings");

const state = (environmentId: string): DesktopAccountsState =>
  ({
    accounts: [
      { id: "main", name: "A", email: null, imageUrl: null, signedIn: true, current: true },
      {
        id: "work",
        name: "B",
        email: null,
        imageUrl: null,
        signedIn: true,
        current: false,
        environmentId,
      },
    ],
    canAdd: true,
    adding: false,
  }) as unknown as DesktopAccountsState;

it("follows the account list without subscribing again in the same notification", () => {
  const registry = AtomRegistry.make();
  const seen: Array<ReadonlyMap<string, string>> = [];
  const stop = registry.subscribe(sameComputerAccountsAtom, (value) => void seen.push(value), {
    immediate: true,
  });
  harness.push(state("env-1"));
  harness.push(state("env-2"));
  harness.push(state("env-2"));
  expect([...registry.get(sameComputerAccountsAtom)]).toEqual([["env-2", "B"]]);
  expect(harness.subscribed).toBeLessThanOrEqual(4);
  expect(seen.length).toBeGreaterThanOrEqual(2);
  stop();
});
