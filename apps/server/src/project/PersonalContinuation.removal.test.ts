// @effect-diagnostics nodeBuiltinImport:off
/**
 * Continuing a chat on a machine the owner removed here while that removal still waits
 * (1448 AC-07): the server's own wiring (`PersonalContinuation.layer`), with the removal
 * note written on disk as Settings and the CLI write it. The link, the switch and the
 * grant all still allow the copy, so only the note can stop it.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  DEFAULT_PROJECT_WORKSPACE_SETTINGS,
  EnvironmentId,
  type PersonalContinuationPlan,
  ProjectId,
  ThreadId,
} from "@specweave-studio/contracts";
import * as KeyedLock from "@specweave-studio/shared/KeyedLock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { WorkGrants } from "../fleet/WorkGrants.ts";
import { unscopedGrant } from "../fleet/workGrantPolicy.ts";
import { HandoffPeers } from "../handoff/handoffPeers.ts";
import { CommandReceiptStoreV2 } from "../orchestration-v2/CommandReceiptStore.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { EventStoreV2 } from "../orchestration-v2/EventStore.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Continuation from "./PersonalContinuation.ts";
import { ProjectAdmission } from "./ProjectAdmission.ts";
import { ProjectService } from "./ProjectService.ts";
import { projectFixture } from "./ProjectWorkspace.testkit.ts";
import { PersonalContinuation } from "./personalContinuationAccess.ts";
import { personalLinkIdForAccount } from "./personalLinkId.ts";
import { makePersonalRemovalNotes, notePersonalRemoval } from "./personalRemovalNotes.ts";

const ACCOUNT = "user_owner_1";
const here = EnvironmentId.make("env-here");
const removed = EnvironmentId.make("env-removed");
const seatHere = ProjectId.make("persi-here");
const seatThere = ProjectId.make("persi-there");
const threadId = ThreadId.make("project-coordinator:persi-here");
const owner = Effect.succeed(Number.MAX_SAFE_INTEGER);

const plan: PersonalContinuationPlan = {
  sourceEnvironmentId: removed,
  sourceProjectId: seatThere,
  threadId,
  targetEnvironmentId: here,
  targetProjectId: seatHere,
  linkId: personalLinkIdForAccount(ACCOUNT),
  digest: "d".repeat(64),
};

const assistant = projectFixture(seatHere, {
  workspaceRoot: null,
  workspaceSettings: {
    ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
    kind: "personal",
    logicalProject: {
      id: personalLinkIdForAccount(ACCOUNT),
      title: "Persi",
      coordinatorId: "c",
      members: [
        { environmentId: here, projectId: seatHere, coordinatorThreadId: threadId },
        {
          environmentId: removed,
          projectId: seatThere,
          coordinatorThreadId: ThreadId.make("project-coordinator:persi-there"),
        },
      ],
    },
  },
});

/** The server's continuation service over `stateDir`; `reads` counts reads of the chat. */
const serviceOn = (stateDir: string, reads: { count: number }) => {
  const manager = {
    sessionId: AuthSessionId.make("management"),
    principal: { kind: "coordinator", environmentId: removed },
    subject: "fleet-invitation",
    scopes: ["access:write"],
    issuedAt: DateTime.makeUnsafe("2026-12-13T00:00:00Z"),
    expiresAt: DateTime.makeUnsafe("2070-01-01T00:00:00Z"),
  };
  const deps = Layer.mergeAll(
    ServerSettings.layerTest({
      aideEnabled: true,
      personalAssistantShared: { enabled: true, machines: [removed] },
    }),
    Layer.effect(ProjectAdmission, KeyedLock.make<ProjectId>()),
    Layer.succeed(ServerConfig, { stateDir } as never),
    Layer.succeed(ServerEnvironment, { getEnvironmentId: Effect.succeed(here) } as never),
    Layer.succeed(ProjectService, {
      snapshot: Effect.succeed({ projects: [assistant] }),
    } as never),
    Layer.succeed(WorkGrants, {
      enabled: true,
      managers: Effect.succeed(new Set([removed])),
      peekPolicy: () =>
        Effect.succeed({
          ...unscopedGrant(removed),
          legacy: false,
          createdAt: "2026-12-13T00:00:00Z",
          updatedAt: "2026-12-14T00:00:00Z",
          endsAt: null,
          runtimeCap: null,
          revokedAt: null,
          interruptAt: null,
          interruptedAt: null,
        }),
    } as never),
    Layer.succeed(EnvironmentAuth, { listSessions: () => Effect.succeed([manager]) } as never),
    Layer.succeed(ServerSecretStore, {
      get: () => Effect.succeed(Option.some(new TextEncoder().encode(ACCOUNT))),
    } as never),
    Layer.succeed(HandoffPeers, {
      personalContinuation: () => Effect.die("no call to a removed machine"),
    } as never),
    Layer.succeed(ProviderRegistry, {} as never),
    Layer.succeed(ProjectionStoreV2, {
      getThreadRecords: () =>
        Effect.suspend(() => {
          reads.count += 1;
          return Effect.fail("unreadable" as never);
        }),
    } as never),
    Layer.succeed(EventStoreV2, { latestSequence: () => Effect.succeed(1) } as never),
    Layer.succeed(CommandReceiptStoreV2, {} as never),
    Layer.succeed(EventSinkV2, {} as never),
  );
  return Effect.gen(function* () {
    return yield* PersonalContinuation;
  }).pipe(Effect.provide(Continuation.layer.pipe(Layer.provide(deps))));
};

const folder = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-continue-"))),
  (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
);

it.effect("stops a chat copy to and from a machine whose removal here still waits", () =>
  Effect.gen(function* () {
    const stateDir = yield* folder;
    const reads = { count: 0 };
    const service = yield* serviceOn(stateDir, reads);
    const preview = service.preview({ threadId, targetEnvironmentId: removed }, owner);
    const prepare = service.prepare(
      { plan, requestId: "8f004d37-868a-4c5b-80af-3a0233cc3481" },
      owner,
    );
    // Before the removal both directions are allowed: the chat is read, a permit is issued.
    expect((yield* preview.pipe(Effect.flip)).code).toBe("snapshot_failed");
    expect(reads.count).toBe(1);
    expect(yield* prepare).toHaveProperty("permit");

    // The owner removes it while this server runs; the link itself still lists it.
    yield* Effect.promise(() => notePersonalRemoval(stateDir, removed, "2026-12-20T08:00:00.000Z"));
    expect((yield* preview.pipe(Effect.flip)).code).toBe("not_linked");
    expect((yield* prepare.pipe(Effect.flip)).code).toBe("not_linked");
    expect(reads.count).toBe(1);

    // Carried out: from here the link's own list decides, not the note.
    const notes = makePersonalRemovalNotes(stateDir);
    yield* notes.settle((yield* notes.all)[0]!);
    expect((yield* preview.pipe(Effect.flip)).code).toBe("snapshot_failed");
  }).pipe(Effect.scoped),
);

it.effect("stops it too when the removals cannot be read", () =>
  Effect.gen(function* () {
    const stateDir = yield* folder;
    NodeFS.writeFileSync(NodePath.join(stateDir, "personal-removals"), "a file");
    const reads = { count: 0 };
    const service = yield* serviceOn(stateDir, reads);
    const refusal = yield* service
      .preview({ threadId, targetEnvironmentId: removed }, owner)
      .pipe(Effect.flip);
    expect(refusal.code).toBe("not_linked");
    expect(reads.count).toBe(0);
  }).pipe(Effect.scoped),
);
