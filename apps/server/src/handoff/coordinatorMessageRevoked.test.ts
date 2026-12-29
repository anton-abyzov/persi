/**
 * A real revoke, from both ends (1427 AC-12): linux-mini's outbox posts through
 * the real peer client to M5's real route, sign-ins, work grants and receiver.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ThreadId,
} from "@specweave-studio/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as Config from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ORIGIN, target } from "../fleet/fleetMachine.testkit.ts";
import * as FleetTargets from "../fleet/FleetTargets.ts";
import * as FleetWorkerGrants from "../fleet/FleetWorkerGrants.ts";
import * as RemoteWorkers from "../fleet/RemoteWorkers.ts";
import * as WorkGrants from "../fleet/WorkGrants.ts";
import { workerClientName } from "../fleet/workerGrantMint.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Outbox from "../project/CoordinatorMessageOutbox.ts";
import { membershipOf } from "../project/CoordinatorMessageFrame.ts";
import * as Receiver from "../project/CoordinatorMessageReceiver.ts";
import {
  body,
  LINUX,
  M5,
  outgoing,
  PROJECT,
  projectOf,
} from "../project/CoordinatorMessageReceiver.testkit.ts";
import * as Store from "../project/CoordinatorMessageStore.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { type TeamRulesShape, TeamRules } from "../teamRules/TeamRules.ts";
import { layer as handoffPeersLayer } from "./handoffPeers.ts";
import { HandoffReceiver } from "./HandoffReceiver.ts";
import * as HandoffRoute from "./handoffRoute.ts";

const LINUX_PROJECT = "project-linux" as typeof PROJECT;
const REVOKED =
  "M5 no longer takes messages from linux-mini. The user can allow it on M5 in Settings > Machines.";

const machineNamed = (environmentId: typeof M5, label: string) =>
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(environmentId),
    getDescriptor: Effect.succeed({ environmentId, label }),
  } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

const projectsWith = (project: ReturnType<typeof projectOf>) =>
  Layer.mock(ProjectService)({
    getById: (id) => Effect.succeed(id === project.id ? Option.some(project) : Option.none()),
  });

/** A finding M5 sent linux-mini, naming one report on M5. */
const REPORT = ".specweave/increments/0001-release/reports/notes.md";
const reportFromM5 = outgoing("finding-from-m5", "finding", {
  direction: "incoming",
  peerEnvironmentId: M5,
  projectId: LINUX_PROJECT,
  outgoingMembership: undefined,
  refs: [{ kind: "report", environmentId: M5, path: REPORT, bytes: 10 }],
  admittedUnder: {
    grantStamp: "grant",
    operate: false,
    capabilities: ["coordinator-message.v1"],
    sessionId: "session",
    membership: membershipOf(projectOf(LINUX_PROJECT), M5, LINUX)!,
  },
});

/** M5 with one linux-mini sign-in, and linux-mini's outbox pointed at it. */
const pair = Effect.gen(function* () {
  let rules: Effect.Success<TeamRulesShape["current"]> = { status: "none" };
  const config = Config.layerTest(process.cwd(), { prefix: "studio-message-revoked-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  const auth = EnvironmentAuth.layer.pipe(
    Layer.provide(Sqlite.layerMemory),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(M5),
      }),
    ),
    Layer.provide(config),
  );
  const m5 = yield* Layer.build(
    Receiver.layer.pipe(
      Layer.provideMerge(WorkGrants.layer),
      Layer.provideMerge(auth),
      Layer.provideMerge(
        Layer.mergeAll(
          config,
          NodeServices.layer,
          machineNamed(M5, "M5"),
          Store.layerMemory(),
          projectsWith(projectOf(PROJECT)),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(HandoffReceiver)({}),
          Layer.succeed(RemoteWorkers.RemoteWorkers, {
            machineLabels: Effect.succeed(
              new Map<string, string>([
                [M5, "M5"],
                [LINUX, "linux-mini"],
              ]),
            ),
          } as unknown as RemoteWorkers.RemoteWorkersShape),
          Layer.succeed(TeamRules, {
            current: Effect.sync(() => rules),
            forFolder: () => Effect.sync(() => rules),
          }),
        ),
      ),
    ),
  );
  const web = HttpRouter.toWebHandler(
    HandoffRoute.layer.pipe(
      Layer.provideMerge(Layer.succeedContext(m5)),
      Layer.provideMerge(
        HttpPlatform.layer.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(Etag.layerWeak),
        ),
      ),
    ) as never,
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));

  const signIn = yield* Context.get(m5, EnvironmentAuth.EnvironmentAuth).issueSession({
    subject: EnvironmentAuth.MCP_CLIENT_SUBJECT,
    principal: { kind: "coordinator", environmentId: LINUX },
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    label: workerClientName(LINUX),
  });
  const grants = Context.get(m5, WorkGrants.WorkGrants);
  yield* grants.forCoordinator(LINUX);

  const answers: number[] = [];
  const bodies: string[] = [];
  let access: "held" | "revoked" | "expired" | "not_allowed" = "held";
  const machine = { ...target, id: "m5", label: "M5", environmentId: M5 };
  const fetcher = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/.well-known/studio/environment")
      return Response.json({
        environmentId: M5,
        label: "M5",
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "1.2.0",
        capabilities: { repositoryIdentity: true },
      });
    const answer = await (web.handler as (request: Request) => Promise<Response>)(
      new Request(`${ORIGIN}${url.pathname}`, init),
    );
    answers.push(answer.status);
    bodies.push(await answer.clone().text());
    return answer;
  }) as typeof fetch;
  const linux = yield* Layer.build(
    Outbox.layer.pipe(
      Layer.provide(handoffPeersLayer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(FleetTargets.FleetTargets, {
            load: Effect.succeed({ version: 1 as const, machines: [machine] }),
            fetch: fetcher,
          }),
          Layer.mock(FleetWorkerGrants.FleetWorkerGrants)({
            credential: () =>
              access === "held"
                ? Effect.succeed({
                    target: machine,
                    accessToken: signIn.token,
                    access: "auto" as const,
                    expiresAt: "2070-01-01T00:00:00.000Z",
                  })
                : Effect.fail(new FleetWorkerGrants.FleetWorkerGrantError({ reason: access })),
            // The real store drops a sign-in the other machine turned away.
            reportRejected: () => Effect.sync(() => void (access = "revoked")),
          }),
          machineNamed(LINUX, "linux-mini"),
          projectsWith(projectOf(LINUX_PROJECT)),
        ),
      ),
      Layer.provideMerge(Store.layerMemory([reportFromM5])),
    ),
  );
  const outbox = Context.get(linux, Outbox.CoordinatorMessageOutbox);
  return {
    grants,
    answers,
    bodies,
    lose: (reason: "expired" | "not_allowed") => void (access = reason),
    rule: (next: typeof rules) => void (rules = next),
    send: (clientRequestId: string) =>
      outbox.send({
        projectId: LINUX_PROJECT,
        threadId: ThreadId.make(`project-coordinator:${LINUX_PROJECT}`),
        runId: "run-linux",
        machine: "M5",
        clientRequestId,
        message: body({ refs: [], userStep: undefined }),
      }),
    read: outbox.read({
      projectId: LINUX_PROJECT,
      threadId: ThreadId.make(`project-coordinator:${LINUX_PROJECT}`),
      messageId: reportFromM5.id,
      path: REPORT,
      offset: 0,
    }),
  };
});

describe("a coordinator message M5 refuses, as linux-mini's agent reads it (1427 AC-12)", () => {
  it.live("names both machines once the owner revokes linux-mini", () =>
    Effect.gen(function* () {
      const { grants, answers, bodies, send } = yield* pair;
      expect((yield* send("before")).state, bodies.join("\n")).toBe("delivered");
      yield* grants.revoke(LINUX);
      // The revoke ended the sign-in, so M5 answers before it knows who asks.
      expect((yield* Effect.flip(send("after"))).message).toBe(REVOKED);
      expect(answers).toEqual([200, 401]);
      // The dropped sign-in keeps the same sentence, and nothing goes out.
      expect((yield* Effect.flip(send("again"))).message).toBe(REVOKED);
      expect(answers).toEqual([200, 401]);
    }).pipe(Effect.scoped),
  );

  it.live("names both machines when a revoked linux-mini reads a report M5 named", () =>
    Effect.gen(function* () {
      const { grants, answers, read } = yield* pair;
      yield* grants.revoke(LINUX);
      expect((yield* Effect.flip(read)).message).toBe(
        "M5 no longer lets linux-mini read its reports. The user can allow it on M5 in Settings > Machines.",
      );
      expect(answers).toEqual([401]);
    }).pipe(Effect.scoped),
  );

  it.live("names both machines when linux-mini's own Team rules hold its messages", () =>
    Effect.gen(function* () {
      const { answers, read, send } = yield* pair;
      const held = {
        current: Effect.succeed({ status: "hold", source: "machine", issues: [] } as never),
        forFolder: () => Effect.succeed({ status: "none" } as never),
      } satisfies TeamRulesShape;
      const page = yield* Effect.flip(read).pipe(Effect.provideService(TeamRules, held));
      expect(page.message).toMatch(/^linux-mini could not read this report on M5: /);
      const sent = yield* Effect.flip(send("held")).pipe(Effect.provideService(TeamRules, held));
      expect(sent.message).toMatch(/^linux-mini could not send M5 this message: /);
      expect(answers).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live("names both machines when linux-mini's access ran out or was never given", () =>
    Effect.gen(function* () {
      const { lose, send } = yield* pair;
      lose("expired");
      expect((yield* Effect.flip(send("expired"))).message).toBe(REVOKED);
      lose("not_allowed");
      expect((yield* Effect.flip(send("none"))).message).toBe(
        "M5 takes no messages from linux-mini: linux-mini has no grant on M5.",
      );
    }).pipe(Effect.scoped),
  );

  it.live("names both machines when M5's Team rules turn linux-mini away", () =>
    Effect.gen(function* () {
      const { answers, read, rule, send } = yield* pair;
      rule({
        status: "active",
        source: "machine",
        fingerprint: "f".repeat(64),
        rules: { reach: { machines: "none" } },
      } as never);
      const refused = (yield* Effect.flip(read)).message;
      const { message } = yield* Effect.flip(send("ruled"));
      expect(message).toMatch(/^M5 refused linux-mini: .*turn off working across machines/);
      expect(refused).toBe(message);
      expect(answers).toEqual([403, 403]);
    }).pipe(Effect.scoped),
  );
});
