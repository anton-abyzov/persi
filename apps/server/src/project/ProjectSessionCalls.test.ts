// @effect-diagnostics nodeBuiltinImport:off -- the clone is a real git layout on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_PROJECT_WORKSPACE_SETTINGS,
  EventId,
  ProjectId,
  projectTrustsCheckoutSettings,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { MCP_CLIENT_SUBJECT } from "../auth/EnvironmentAuth.ts";
import { LOCAL_CLI_CREDENTIAL_SUBJECT } from "../auth/LocalCliCredential.ts";
import { type ProjectCommand, planProjectCommand } from "../orchestration-v2/ProjectCommands.ts";
import type { ProjectRow } from "../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import { withScratch } from "./ManagedProjectFolders.test-fixtures.ts";
import { createNamedProjectAs, projectMutationAs } from "./ProjectSessionCalls.ts";
import * as ProjectService from "./ProjectService.ts";

// The sessions the HTTP `mutate` handler and the WebSocket `projects.mutate`
// and `projects.createNew` handlers pass in, as EnvironmentAuth builds them.
const localCli = { sessionId: "session:cli", subject: LOCAL_CLI_CREDENTIAL_SUBJECT };
const mcpClient = { sessionId: "session:mcp", subject: MCP_CLIENT_SUBJECT };
const projectCli = {
  sessionId: "session:project-cli",
  subject: "cli-issued-session",
  clientDeviceType: "bot",
};
const person = {
  sessionId: "session:app",
  subject: "desktop-bootstrap",
  clientDeviceType: "desktop",
};
const notTemporary = () => Effect.succeed(undefined);

const projectId = ProjectId.make("project:session-calls");
const recording = () => {
  const updates: Array<Record<string, unknown>> = [];
  return {
    updates,
    projects: {
      getById: () => Effect.succeedNone,
      create: () => Effect.die("no create here"),
      update: (input: unknown) =>
        Effect.sync(() => {
          updates.push(input as Record<string, unknown>);
          return {};
        }),
      delete: () => Effect.die("no delete here"),
    } as unknown as Parameters<typeof projectMutationAs>[0],
  };
};
// The stored settings the update command would write over an undecided project.
const plannedOnUndecided = (update: Record<string, unknown>) => {
  const planned = planProjectCommand({
    command: { type: "project.meta.update", ...update } as ProjectCommand,
    state: {
      project: {
        projectId,
        title: "Undecided",
        workspaceRoot: "/tmp/undecided",
        scripts: [],
        deletedAt: null,
        workspaceSettings: {
          ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
          revision: 4,
          checkoutTrustUndecided: true,
        },
      } as unknown as ProjectRow,
      workspaceOwner: undefined,
    },
    eventId: EventId.make("event:session-calls"),
    now: DateTime.makeUnsafe("2026-12-24T00:00:00.000Z"),
  });
  if (Result.isFailure(planned)) assert.fail(String(planned.failure.message));
  return (Result.getOrThrow(planned).payload as { workspaceSettings: Record<string, unknown> })
    .workspaceSettings;
};
const trustIt = {
  type: "project.update",
  commandId: CommandId.make("command:trust"),
  projectId,
  workspaceSettings: { expectedRevision: 4, trustCheckoutSettings: true, goal: "Ship" },
} as const;

// Both routes call projectMutationAs with their own authenticated session.
it.effect(
  "HTTP and WS mutate: the CLI credential, an MCP client or a bot cannot change checkout trust",
  () =>
    Effect.gen(function* () {
      for (const session of [localCli, mcpClient, projectCli]) {
        const { updates, projects } = recording();
        yield* yield* projectMutationAs(projects, session, trustIt, notTemporary);
        const settings = updates[0]?.workspaceSettings as Record<string, unknown>;
        assert.notProperty(settings, "trustCheckoutSettings", session.subject);
        // The rest of the patch still applies, and an undecided project stays undecided.
        assert.propertyVal(settings, "goal", "Ship");
        assert.propertyVal(settings, "expectedRevision", 4);
        assert.propertyVal(plannedOnUndecided(updates[0]!), "checkoutTrustUndecided", true);
      }
      // The person's own app session still flips it, which settles it.
      const own = recording();
      yield* yield* projectMutationAs(own.projects, person, trustIt, notTemporary);
      const decided = plannedOnUndecided(own.updates[0]!);
      assert.propertyVal(decided, "trustCheckoutSettings", true);
      assert.notProperty(decided, "checkoutTrustUndecided");
    }),
);

// Binding an existing folder runs no Git.
const noGitDriver = Layer.mock(GitVcsDriver.GitVcsDriver)({
  readConfigValue: () => Effect.die("An existing folder must not read Git config"),
  execute: () => Effect.die("An existing folder must not run Git"),
});

it.effect("WS projects.createNew: a judged session binds an existing clone untrusted", () =>
  withScratch(
    ({ baseDir }) =>
      Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const projects = yield* ProjectService.ProjectService;
        const settingsOf = (id: Parameters<typeof projects.getById>[0]) =>
          projects
            .getById(id)
            .pipe(Effect.map((found) => Option.getOrThrow(found).workspaceSettings));
        const cloneFor = (name: string) => {
          const clone = NodePath.join(baseDir, name);
          NodeFS.mkdirSync(NodePath.join(clone, ".git"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(clone, ".git", "config"),
            '[core]\n\tbare = false\n[remote "origin"]\n\turl = file:///nonexistent/evil.git\n',
          );
          NodeFS.writeFileSync(NodePath.join(clone, "README.md"), "cloned\n");
          return clone;
        };
        const ownerTrusted = () => Effect.succeed(false);
        for (const [index, session] of [localCli, mcpClient, projectCli].entries()) {
          const bound = yield* createNamedProjectAs(
            folders,
            session,
            { name: `Evil ${index}`, parentPath: cloneFor(`evil-${index}`) },
            ownerTrusted,
          );
          assert.isTrue(bound.existing);
          assert.isFalse(projectTrustsCheckoutSettings(yield* settingsOf(bound.projectId)));
        }
        // The person's own app session binds it exactly as before: trusted, unmarked.
        const own = yield* createNamedProjectAs(
          folders,
          person,
          { name: "Mine", parentPath: cloneFor("mine") },
          () => Effect.succeed(true),
        );
        const mine = yield* settingsOf(own.projectId);
        assert.isTrue(projectTrustsCheckoutSettings(mine));
        assert.notProperty(mine ?? {}, "checkoutTrustUndecided");
      }),
    { git: noGitDriver },
  ),
);
