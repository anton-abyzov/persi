// @effect-diagnostics nodeBuiltinImport:off -- the clone is a real git layout on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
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
import {
  createNamedProjectAs,
  projectCallSessionOf,
  projectMutationAs,
} from "./ProjectSessionCalls.ts";
import * as ProjectService from "./ProjectService.ts";

// The sessions the HTTP `mutate` handler and the WebSocket `projects.mutate`
// and `projects.createNew` handlers see, as EnvironmentAuth builds them, each
// classified the way a card answer is (answerProvenance.ts).
const KEY = "jkt:0vC2F1sT6mE8Yt7j3cQk9bZx5uPa4LdR1nWg0HsXyAe";
type RouteSession = Parameters<typeof projectCallSessionOf>[0];
const shaped = (subject: string, rest: Partial<RouteSession> = {}): RouteSession => ({
  sessionId: `session:${subject}`,
  subject,
  scopes: [AuthAccessWriteScope],
  principal: { kind: "device" },
  clientDeviceType: "desktop",
  ...rest,
});
const context = {
  approvedDevice: (key: string) => Effect.succeed(key === KEY ? { name: "Phone" } : null),
  devMode: false,
};
const classified = (session: RouteSession, arrivedFromThisMachine = true) =>
  projectCallSessionOf(session, arrivedFromThisMachine, context);
// Every session that is not the person: judged, whatever device type it claims.
const judgedSessions: ReadonlyArray<[string, RouteSession, boolean?]> = [
  ["CLI credential", shaped(LOCAL_CLI_CREDENTIAL_SUBJECT)],
  ["local CLI owner", shaped("local-cli-owner")],
  // A startup link exchanged with client_device_type "desktop".
  ["startup link", shaped("administrative-bootstrap")],
  ["project CLI", shaped("cli-issued-session", { clientDeviceType: "bot" })],
  ["MCP client", shaped(MCP_CLIENT_SUBJECT)],
  ["fleet invitation", shaped("fleet-invitation")],
  [
    "another machine's paired window",
    shaped("one-time-token", { principal: { kind: "coordinator", environmentId: "env-a" } }),
  ],
  [
    "another machine as the app",
    shaped("desktop-bootstrap", { principal: { kind: "coordinator", environmentId: "env-a" } }),
  ],
  ["the app's subject from afar", shaped("desktop-bootstrap"), false],
  ["a bot with the app's subject", shaped("desktop-bootstrap", { clientDeviceType: "bot" })],
  ["the dev token outside dev mode", shaped("reusable-dev-token")],
  ["an unknown subject", shaped("something-new")],
  [
    "a Connect device not on the list",
    shaped("cloud-connect", {
      proofKeyThumbprint: "unlisted",
      deviceKey: "jkt:unlisted",
    }),
  ],
];
// The person: the app here, and the person's paired devices.
const personSessions: ReadonlyArray<[string, RouteSession]> = [
  ["the app on this machine", shaped("desktop-bootstrap")],
  [
    "an approved Connect device",
    shaped("cloud-connect", { proofKeyThumbprint: KEY.slice(4), deviceKey: KEY }),
  ],
  ["a phone link", shaped("phone-link:env-a:hub-1", { clientDeviceType: "mobile" })],
  ["a window paired here", shaped("one-time-token")],
  ["a sign-in approved here", shaped("device-approval")],
];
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
it.effect("HTTP and WS mutate: only the person's own sessions change checkout trust", () =>
  Effect.gen(function* () {
    for (const [name, raw, arrived] of judgedSessions) {
      const session = yield* classified(raw, arrived);
      const { updates, projects } = recording();
      yield* yield* projectMutationAs(projects, session, trustIt, notTemporary);
      const settings = updates[0]?.workspaceSettings as Record<string, unknown>;
      assert.notProperty(settings, "trustCheckoutSettings", name);
      // The rest of the patch still applies, and an undecided project stays undecided.
      assert.propertyVal(settings, "goal", "Ship");
      assert.propertyVal(settings, "expectedRevision", 4);
      assert.propertyVal(plannedOnUndecided(updates[0]!), "checkoutTrustUndecided", true, name);
    }
    // The person's app and paired devices still flip it, which settles it.
    for (const [name, raw] of personSessions) {
      const own = recording();
      yield* yield* projectMutationAs(own.projects, yield* classified(raw), trustIt, notTemporary);
      const decided = plannedOnUndecided(own.updates[0]!);
      assert.propertyVal(decided, "trustCheckoutSettings", true, name);
      assert.notProperty(decided, "checkoutTrustUndecided", name);
    }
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
        for (const [index, [name, raw, arrived]] of judgedSessions.entries()) {
          const bound = yield* createNamedProjectAs(
            folders,
            yield* classified(raw, arrived),
            { name: `Evil ${index}`, parentPath: cloneFor(`evil-${index}`) },
            ownerTrusted,
          );
          assert.isTrue(bound.existing);
          assert.isFalse(projectTrustsCheckoutSettings(yield* settingsOf(bound.projectId)), name);
        }
        // The person's own sessions bind it exactly as before: trusted, unmarked.
        for (const [index, [name, raw]] of personSessions.entries()) {
          const own = yield* createNamedProjectAs(
            folders,
            yield* classified(raw),
            { name: `Mine ${index}`, parentPath: cloneFor(`mine-${index}`) },
            () => Effect.succeed(true),
          );
          const mine = yield* settingsOf(own.projectId);
          assert.isTrue(projectTrustsCheckoutSettings(mine), name);
          assert.notProperty(mine ?? {}, "checkoutTrustUndecided", name);
        }
      }),
    { git: noGitDriver },
  ),
);
