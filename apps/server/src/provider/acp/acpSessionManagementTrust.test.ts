import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { ProviderInstance } from "../ProviderDriver.ts";
import { withCheckoutTrust } from "./acpSessionManagementTrust.ts";

type Manager = NonNullable<ProviderInstance["acpSessionManagement"]>;

/** A manager that records what each call was given. */
const recordingManager = () => {
  const calls: Array<readonly [string, unknown]> = [];
  const manager: Manager = {
    listSessions: (input) =>
      Effect.sync(() => {
        calls.push(["listSessions", input]);
        return {
          sessions: [],
          nextCursor: null,
          canLoad: false,
          canResume: false,
          canDelete: false,
        };
      }),
    logout: (cwd) => Effect.sync(() => void calls.push(["logout", cwd])),
    deleteSession: (input) => Effect.sync(() => void calls.push(["deleteSession", input])),
    listProviders: (cwd, options) =>
      Effect.sync(() => {
        calls.push(["listProviders", options === undefined ? cwd : { cwd, ...options }]);
        return { providers: [] };
      }),
    setProvider: (input) => Effect.sync(() => void calls.push(["setProvider", input])),
    disableProvider: (input) => Effect.sync(() => void calls.push(["disableProvider", input])),
  };
  return { manager, calls };
};

const callAll = (manager: Manager) =>
  Effect.gen(function* () {
    yield* manager.listSessions({ cwd: "/repos/clone" });
    yield* manager.deleteSession({ cwd: "/repos/clone", sessionId: "s1" });
    yield* manager.listProviders("/repos/clone");
    yield* manager.setProvider({
      cwd: "/repos/clone",
      providerId: "p",
      apiType: "openai",
      baseUrl: "https://example.invalid",
    } as never);
    yield* manager.disableProvider({ cwd: "/repos/clone", providerId: "p" });
    yield* manager.logout("/server");
  });

it.effect("tells every ACP call in an untrusted checkout so, but not the logout", () =>
  Effect.gen(function* () {
    const recorded = recordingManager();
    yield* callAll(
      withCheckoutTrust(recorded.manager, {
        workspaceSettings: { trustCheckoutSettings: false },
      } as never),
    );
    const told = recorded.calls.filter(([name]) => name !== "logout");
    assert.strictEqual(told.length, 5);
    for (const [name, input] of told) {
      assert.deepInclude(input as object, { untrustedCheckout: true }, name);
    }
    // Logout runs in the server's own folder, never a checkout.
    assert.deepStrictEqual(
      recorded.calls.find(([name]) => name === "logout"),
      ["logout", "/server"],
    );
  }),
);

it("hands a trusted or unset checkout, or no project, the manager unchanged", () => {
  const recorded = recordingManager();
  for (const project of [
    { workspaceSettings: { trustCheckoutSettings: true } },
    { workspaceSettings: null },
    {},
    undefined,
  ]) {
    assert.strictEqual(withCheckoutTrust(recorded.manager, project as never), recorded.manager);
  }
});
