import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";

import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_PROJECT_WORKSPACE_SETTINGS,
  EnvironmentId,
  OrchestratorMcpFailure,
  type OrchestratorMcpMachineStatus,
  ProjectId,
  type RepositoryIdentity,
  ThreadId,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as RemoteWorkers from "../../../fleet/RemoteWorkers.ts";
import { projectFixture } from "../../../project/ProjectWorkspace.testkit.ts";
import { withCopiesElsewhere } from "./copiesElsewhere.ts";

const checkout = (id: string, rootPath: string, repository = "widgets") =>
  projectFixture(ProjectId.make(id), {
    title: id,
    workspaceRoot: rootPath,
    repositoryIdentity: {
      canonicalKey: `github.com/example/${repository}`,
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: `https://github.com/example/${repository}.git`,
      },
      rootPath,
    } as RepositoryIdentity,
  });

const sharedThere = {
  ...checkout("shared-there", "/srv/widgets"),
  workspaceSettings: {
    ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
    logicalProject: {
      id: "logical:widgets",
      title: "Widgets",
      coordinatorId: "coordinator:logical:widgets",
      members: ["shared-there", "elsewhere"].map((id) => ({
        environmentId: EnvironmentId.make(`env-${id}`),
        projectId: ProjectId.make(id),
        coordinatorThreadId: ThreadId.make(`project-coordinator:${id}`),
      })),
    },
  },
};

type Answer = ReadonlyArray<unknown> | "offline" | "silent" | OrchestratorMcpMachineStatus;

/** A fleet whose machines answer their project list with `answers`, by label. */
const fleet = (answers: Readonly<Record<string, Answer>>): RemoteWorkers.RemoteWorkersShape => ({
  ...RemoteWorkers.RemoteWorkers.defaultValue(),
  enabled: true,
  listMachines: () =>
    Effect.succeed({
      local: { id: "local", label: "studio-host", environmentId: EnvironmentId.make("env-local") },
      machines: Object.entries(answers).map(([label, answer]) => ({
        id: label.toLowerCase(),
        label,
        environmentId: EnvironmentId.make(`env-${label}`),
        status:
          typeof answer === "string" && answer !== "offline" && answer !== "silent"
            ? answer
            : "ready",
        access: null,
        grantExpiresAt: null,
      })),
      projectWorkerMachine: null,
    }),
  proxy: ({ machine }) => {
    const answer = answers[machine.label];
    if (answer === "silent") return Effect.never;
    return typeof answer === "object"
      ? Effect.succeed({ projects: answer, nextCursor: null })
      : Effect.fail(
          new OrchestratorMcpFailure({ code: "orchestration_error", message: "Offline." }),
        );
  },
});

const report = (answers: Readonly<Record<string, Answer>>) =>
  withCopiesElsewhere(checkout("new", "/work/widgets")).pipe(
    Effect.provideService(RemoteWorkers.RemoteWorkers, fleet(answers)),
  );

describe("copies of a project just registered here", () => {
  it.effect("names each one with the call that links it, from the machine that keeps it", () =>
    Effect.gen(function* () {
      const result = yield* report({
        M1: [
          checkout("alone-there", "/home/example/widgets"),
          checkout("other", "/srv/other", "gadgets"),
        ],
        M2: [sharedThere],
      });
      expect(result).toMatchObject({
        id: "new",
        copiesElsewhere: {
          copies: [
            { machine: "M1", projectId: "alone-there", shared: false },
            { machine: "M2", projectId: "shared-there", shared: true },
          ],
          notChecked: [],
        },
      });
      const hint = "linkHint" in result ? result.linkHint : "";
      expect(hint).toContain('{machine:"M1", projectId:"new", linkExisting:"alone-there"}');
      expect(hint).toContain(
        '{machine:"studio-host", projectId:"shared-there", linkExisting:"new"}',
      );
    }),
  );

  it.effect("never fails or waits on a machine that does not answer, and names it", () =>
    Effect.gen(function* () {
      const asking = yield* Effect.forkChild(
        report({ M1: "offline", M2: "silent", M3: "needs_grant", M4: [] }),
      );
      // The folder's real path is read from disk first, outside the test clock: each
      // disk read here lets that one finish before the clock moves again.
      for (let turn = 0; turn < 20; turn++) {
        yield* Effect.promise(() => realpath(tmpdir()));
        yield* TestClock.adjust("5 seconds");
      }
      expect(yield* Fiber.join(asking)).toMatchObject({
        id: "new",
        copiesElsewhere: { copies: [], notChecked: ["M1", "M2", "M3"] },
      });
    }),
  );

  it.effect("adds nothing when every machine answered and none has it", () =>
    Effect.gen(function* () {
      expect(yield* report({ M1: [] })).toEqual(checkout("new", "/work/widgets"));
    }),
  );
});
