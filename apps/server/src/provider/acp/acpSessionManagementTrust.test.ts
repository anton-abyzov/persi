import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { ProviderInstance } from "../ProviderDriver.ts";
import { acpCheckoutUntrusted, withCheckoutTrust } from "./acpSessionManagementTrust.ts";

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
    yield* callAll(withCheckoutTrust(recorded.manager, true));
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

it("hands a trusted checkout the manager unchanged", () => {
  const recorded = recordingManager();
  assert.strictEqual(withCheckoutTrust(recorded.manager, false), recorded.manager);
});

const judge = (untrustedFolders: ReadonlyArray<string>) => {
  const asked: string[] = [];
  return {
    asked,
    folderOwnerUntrusted: (folder: string) =>
      Effect.sync(() => {
        asked.push(folder);
        return untrustedFolders.includes(folder);
      }),
  };
};

it.effect("judges a project's own mark first and then the projects that hold its folder", () =>
  Effect.gen(function* () {
    const own = judge([]);
    const marked = {
      workspaceRoot: "/repos/clone",
      workspaceSettings: { trustCheckoutSettings: false },
    } as never;
    assert.isTrue(yield* acpCheckoutUntrusted(marked, own.folderOwnerUntrusted));
    // A trusted or unset project inside an untrusted one, or a worktree of an
    // untrusted clone, is untrusted by the folder judgment.
    const held = judge(["/repos/clone/sub"]);
    for (const workspaceSettings of [{ trustCheckoutSettings: true }, null, undefined]) {
      assert.isTrue(
        yield* acpCheckoutUntrusted(
          { workspaceRoot: "/repos/clone/sub", workspaceSettings } as never,
          held.folderOwnerUntrusted,
        ),
      );
    }
    assert.deepStrictEqual(held.asked, [
      "/repos/clone/sub",
      "/repos/clone/sub",
      "/repos/clone/sub",
    ]);
    const free = judge([]);
    assert.isFalse(
      yield* acpCheckoutUntrusted(
        { workspaceRoot: "/repos/mine", workspaceSettings: null } as never,
        free.folderOwnerUntrusted,
      ),
    );
    // No project: calls run in the server's own folder.
    assert.isFalse(yield* acpCheckoutUntrusted(undefined, free.folderOwnerUntrusted));
    assert.deepStrictEqual(free.asked, ["/repos/mine"]);
  }),
);
