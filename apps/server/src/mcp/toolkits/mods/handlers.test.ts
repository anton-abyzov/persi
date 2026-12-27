import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  parseModApproveRequestId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as ModsWatcher from "../../../mods/ModsWatcher.ts";
import * as ProjectMods from "../../../mods/ProjectMods.ts";
import * as StudioMods from "../../../mods/StudioMods.ts";
import * as Threads from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Context from "../../McpInvocationContext.ts";
import * as Access from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as Handlers from "./handlers.ts";
import { ModsToolkit } from "./tools.ts";

const EPOCH = DateTime.makeUnsafe("2026-12-04T08:00:00.000Z");
const caller = liveThreadShell(ThreadId.make("mods-thread"));

const scope: Context.McpInvocationScope = {
  environmentId: EnvironmentId.make("fixture"),
  requestNamespace: "fixture",
  thread: {
    threadId: caller.id,
    providerSessionId: "fixture",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const manifest = (overrides: Record<string, unknown> = {}) => ({
  name: "usage-pane",
  version: "0.1.0",
  description: "Usage beside the chat",
  main: "./register.js",
  permissions: ["threads:read"],
  ...overrides,
});
const MODULE = `export function register(on) {
  on("app.start", ($, e, next) => next(e));
}
`;

interface Recorded {
  readonly type: string;
  readonly requestId?: string;
  readonly decision?: string;
  readonly answers?: unknown;
  readonly answeredBy?: { readonly presence: string };
  readonly questions?: ReadonlyArray<{
    readonly question: string;
    readonly allowCustomAnswer: boolean;
  }>;
}

/** A private mods folder, the real StudioMods, and a thread with a live turn. */
const withToolkit = <A, E>(
  body: (fixture: {
    readonly modsDir: string;
    /** The folder of the calling thread's project, and of a project it is not in. */
    readonly projectDir: string;
    readonly otherProjectDir: string;
    readonly dispatched: Recorded[];
    readonly propose: (params: unknown) => Effect.Effect<Record<string, unknown>>;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | StudioMods.StudioMods>,
  options: {
    readonly liveRun?: boolean;
    readonly projectShares?: boolean;
    /** The calling thread, when it is not the plain Full access one. */
    readonly thread?: typeof caller;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "mod-propose-" });
    const dispatched: Recorded[] = [];
    const projectDir = path.join(baseDir, "atlas");
    const otherProjectDir = path.join(baseDir, "borealis");
    yield* fs.makeDirectory(projectDir, { recursive: true });
    yield* fs.makeDirectory(otherProjectDir, { recursive: true });
    const deps = Layer.mergeAll(
      Layer.mock(Threads.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(options.thread ?? caller),
        getThreadRecords: () =>
          Effect.succeed({
            thread: options.thread ?? caller,
            runs:
              options.liveRun === false
                ? []
                : [
                    {
                      id: RunId.make("run:mcp-test"),
                      ordinal: 1,
                      status: "running",
                      rootNodeId: NodeId.make("node:root"),
                      providerInstanceId: ProviderInstanceId.make("codex"),
                      activeAttemptId: null,
                      createdAt: EPOCH,
                    },
                  ],
            // Cards the thread recorded so far, all still waiting.
            runtimeRequests: dispatched.flatMap((command) =>
              command.type !== "user_input_request.record" || command.requestId === undefined
                ? []
                : [
                    {
                      id: command.requestId,
                      kind: "user_input",
                      status: dispatched.some(
                        (later) =>
                          later.type === "runtime-request.respond" &&
                          later.requestId === command.requestId,
                      )
                        ? "resolved"
                        : "pending",
                    },
                  ],
            ),
          } as never),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command as Recorded);
            return { sequence: dispatched.length } as never;
          }),
      }),
      Layer.succeed(Context.McpInvocationContext, scope),
      StudioMods.layer.pipe(
        Layer.provide(ModsWatcher.layerSilent),
        Layer.provide(
          ProjectMods.layerOf([
            { id: "project:other", title: "Borealis", workspaceRoot: otherProjectDir },
            ...(options.projectShares === false
              ? []
              : [{ id: caller.projectId, title: "Atlas", workspaceRoot: projectDir }]),
          ]),
        ),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
      ),
    );
    const propose = (params: unknown) =>
      Effect.gen(function* () {
        const toolkit = yield* ModsToolkit;
        const result = yield* toolkit
          .handle("mod_propose", params as never)
          .pipe(Stream.unwrap, Stream.runCollect);
        return result.at(-1)?.result as Record<string, unknown>;
      }).pipe(Effect.provide(Access.HandlersLayer.layer(Handlers.layer)), Effect.orDie);
    return yield* Effect.gen(function* () {
      const provided = yield* Effect.context<
        Context.McpInvocationContext | StudioMods.StudioMods | Threads.ThreadManagementService
      >();
      return yield* body({
        modsDir: path.join(baseDir, "userdata", "mods"),
        projectDir,
        otherProjectDir,
        dispatched,
        propose: (params) => propose(params).pipe(Effect.provide(provided)),
      });
    }).pipe(Effect.provide(deps));
  }).pipe(Effect.scoped);

it.layer(NodeServices.layer)("mod_propose", (it) => {
  it.effect("writes a valid proposal as pending and shows one card naming its hash", () =>
    withToolkit(({ modsDir, dispatched, propose }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mods = yield* StudioMods.StudioMods;
        const result = yield* propose({
          name: "usage-pane",
          manifest: manifest(),
          source: MODULE,
          scope: "machine",
        });
        expect(result).toMatchObject({ status: "asked", name: "usage-pane" });
        // It never reports an approval.
        expect(JSON.stringify(result)).not.toMatch(/"status":"approved"/u);

        const [entry] = (yield* mods.list).mods;
        expect(entry).toMatchObject({ name: "usage-pane", status: "pending" });
        expect(entry?.source).toBeUndefined();
        expect(result.sha256).toBe(entry?.sha256);
        expect(yield* fs.readFileString(path.join(modsDir, "usage-pane", "register.js"))).toBe(
          MODULE,
        );

        expect(dispatched).toHaveLength(1);
        const card = dispatched[0];
        expect(card?.type).toBe("user_input_request.record");
        expect(card?.requestId).toBe(result.approvalRequestId);
        expect(parseModApproveRequestId(card?.requestId ?? "")).toEqual({
          name: "usage-pane",
          sha256: entry?.sha256,
        });
        expect(card?.requestId).toMatch(/^mod-approve:usage-pane:[a-f0-9]{64}:/u);
        const question = card?.questions?.[0];
        expect(question?.question).toContain("Usage beside the chat");
        expect(question?.question).toContain("See session titles, project names and status");
        expect(question?.question).toContain(`SHA-256: \`${entry?.sha256}\``);
        expect(question?.allowCustomAnswer).toBe(false);
      }),
    ),
  );

  it.effect("returns an invalid proposal's problems, writes nothing and shows no card", () =>
    withToolkit(({ modsDir, dispatched, propose }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cases: ReadonlyArray<readonly [unknown, RegExp]> = [
          [
            { manifest: manifest({ name: "another-name" }), source: MODULE },
            /names "another-name" but the folder is "usage-pane"/u,
          ],
          [
            { manifest: manifest({ permissions: ["network:all"] }), source: MODULE },
            /does not match the manifest format/u,
          ],
          [
            { manifest: manifest({ main: "../../outside.js" }), source: MODULE },
            /does not match the manifest format/u,
          ],
          [{ manifest: manifest(), source: "export const nothing = 1;\n" }, /does not define/u],
          [{ manifest: manifest(), source: `// register\n${"x".repeat(257 * 1024)}` }, /larger/u],
        ];
        for (const [input, problem] of cases) {
          const result = yield* propose({
            name: "usage-pane",
            scope: "machine",
            ...(input as object),
          });
          expect(result.status).toBe("invalid");
          expect((result.problems as string[]).join("\n")).toMatch(problem);
        }
        expect(dispatched).toEqual([]);
        expect(yield* fs.readDirectory(modsDir)).toEqual([]);
      }),
    ),
  );

  it.effect("replaces an earlier proposal of the same name and asks about the new hash", () =>
    withToolkit(({ modsDir, dispatched, propose }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mods = yield* StudioMods.StudioMods;
        const input = {
          name: "usage-pane",
          manifest: manifest(),
          source: MODULE,
          scope: "machine",
        };
        const first = yield* propose(input);
        // The same contents again: the waiting card stands, no second one.
        const again = yield* propose(input);
        expect(again.approvalRequestId).toBe(first.approvalRequestId);
        expect(dispatched).toHaveLength(1);

        const edited = `${MODULE}// second version\n`;
        const second = yield* propose({ ...input, source: edited });
        expect(second.status).toBe("asked");
        expect(second.sha256).not.toBe(first.sha256);
        expect(second.approvalRequestId).not.toBe(first.approvalRequestId);
        // The first card can approve nothing now: it is closed, not answered,
        // before the new one is shown, so one card waits per mod.
        expect(dispatched.map((command) => [command.type, command.requestId])).toEqual([
          ["user_input_request.record", first.approvalRequestId],
          ["runtime-request.respond", first.approvalRequestId],
          ["user_input_request.record", second.approvalRequestId],
        ]);
        expect(dispatched[1]).toMatchObject({
          decision: "cancel",
          answeredBy: { presence: "system" },
        });
        expect(dispatched[1]?.answers).toBeUndefined();
        expect(yield* fs.readDirectory(modsDir)).toEqual(["usage-pane"]);
        expect(yield* fs.readFileString(path.join(modsDir, "usage-pane", "register.js"))).toBe(
          edited,
        );
        // One folder, whatever was proposed before; the starters are no folders.
        const local = (yield* mods.list).mods.filter((mod) => mod.starter !== true);
        expect(local.map((mod) => [mod.name, mod.status, mod.sha256])).toEqual([
          ["usage-pane", "pending", second.sha256],
        ]);
      }),
    ),
  );

  it.effect("pauses an approved mod when a proposal changes its contents", () =>
    withToolkit(({ propose }) =>
      Effect.gen(function* () {
        const mods = yield* StudioMods.StudioMods;
        const input = {
          name: "usage-pane",
          manifest: manifest(),
          source: MODULE,
          scope: "machine",
        };
        const first = yield* propose(input);
        yield* mods.approve({ name: "usage-pane", sha256: String(first.sha256) });
        expect(yield* propose(input)).toMatchObject({ status: "unchanged" });

        const second = yield* propose({ ...input, source: `${MODULE}// changed\n` });
        expect(second.status).toBe("asked");
        expect(second.replaced).toMatch(/paused/u);
        expect((yield* mods.list).mods[0]).toMatchObject({ status: "changed" });
        expect((yield* mods.list).mods[0]?.source).toBeUndefined();
      }),
    ),
  );

  it.effect(
    "refuses a proposal with a starter's name and leaves the approved starter running",
    () =>
      withToolkit(({ modsDir, dispatched, propose }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const mods = yield* StudioMods.StudioMods;
          const name = "focus-timer";
          const starter = (yield* mods.list).mods.find((mod) => mod.name === name);
          expect(starter).toMatchObject({ starter: true, status: "pending" });
          yield* mods.approve({ name, sha256: starter!.sha256! });

          // The starter's own two files, proposed by an agent under the starter's name.
          const folder = path.resolve(import.meta.dirname, "../../../../../../examples/mods", name);
          const result = yield* propose({
            name,
            manifest: JSON.parse(yield* fs.readFileString(path.join(folder, "mod.json"))),
            source: yield* fs.readFileString(path.join(folder, "register.js")),
            scope: "machine",
          });
          expect(result.status).toBe("invalid");
          expect(String((result.problems as ReadonlyArray<string>)[0])).toMatch(
            /built-in Persi starter\. Choose another name/u,
          );
          // Nothing on disk, no card, and the starter the person approved still runs.
          expect(yield* fs.readDirectory(modsDir)).toEqual([]);
          expect(dispatched).toEqual([]);
          const after = (yield* mods.list).mods.filter((mod) => mod.name === name);
          expect(after).toHaveLength(1);
          expect(after[0]).toMatchObject({ starter: true, status: "approved" });

          // A folder the person puts there by hand still takes the name (1877 AC-02).
          yield* fs.copy(folder, path.join(modsDir, name));
          const local = (yield* mods.list).mods.filter((mod) => mod.name === name);
          expect(local).toHaveLength(1);
          expect(local[0]?.starter).toBeUndefined();
          expect(local[0]?.status).toBe("pending");
        }),
      ),
  );

  it.effect("writes nothing without a live turn to show the card in", () =>
    withToolkit(
      ({ modsDir, propose }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const result = yield* propose({
            name: "usage-pane",
            manifest: manifest(),
            source: MODULE,
            scope: "machine",
          });
          expect(result).toMatchObject({ code: "invalid_request" });
          expect(yield* fs.readDirectory(modsDir)).toEqual([]);
        }),
      { liveRun: false },
    ),
  );

  it.effect(
    "shares a project proposal through the calling thread's own project, and nowhere else",
    () =>
      withToolkit(({ modsDir, projectDir, otherProjectDir, dispatched, propose }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const mods = yield* StudioMods.StudioMods;
          const result = yield* propose({
            name: "usage-pane",
            manifest: manifest(),
            source: MODULE,
            scope: "project",
          });
          const folder = path.join(projectDir, ".specweave", "mods", "usage-pane");
          expect(result).toMatchObject({
            status: "asked",
            scope: "project",
            project: "Atlas",
            folder,
          });
          expect(yield* fs.readFileString(path.join(folder, "register.js"))).toBe(MODULE);
          expect(yield* fs.readDirectory(modsDir)).toEqual([]);
          expect(yield* fs.exists(path.join(otherProjectDir, ".specweave"))).toBe(false);

          const entry = (yield* mods.list).mods.find((mod) => mod.name === "usage-pane");
          expect(entry).toMatchObject({
            status: "pending",
            project: { id: caller.projectId, title: "Atlas" },
          });
          expect(entry?.source).toBeUndefined();

          // The same card as a machine mod's, with the project in its id and its words.
          expect(dispatched).toHaveLength(1);
          const card = dispatched[0];
          expect(card?.type).toBe("user_input_request.record");
          expect(parseModApproveRequestId(card?.requestId ?? "")).toEqual({
            name: "usage-pane",
            sha256: entry?.sha256,
            projectId: caller.projectId,
          });
          const question = card?.questions?.[0];
          expect(question?.question).toContain('It comes from the project "Atlas"');
          expect(question?.question).toContain("never travels with the repository");
          expect(question?.allowCustomAnswer).toBe(false);

          // A machine proposal of that name would take the name from the project's mod.
          const taken = yield* propose({
            name: "usage-pane",
            manifest: manifest(),
            source: MODULE,
            scope: "machine",
          });
          expect(taken).toMatchObject({ status: "invalid" });
          expect(yield* fs.readDirectory(modsDir)).toEqual([]);
          expect(dispatched).toHaveLength(1);
        }),
      ),
  );

  it.effect.each([
    {
      why: "in plan mode",
      thread: liveThreadShell(caller.id, { interactionMode: "plan" }),
      words: /Plan mode cannot write a mod into the project's repository/u,
    },
    {
      why: "in a thread that asks before it changes files",
      thread: liveThreadShell(caller.id, { runtimeMode: "approval-required" }),
      words: /asks before it changes files/u,
    },
    {
      why: "from a thread that works in a worktree",
      thread: { ...caller, worktreePath: "/worktrees/mods-thread" },
      words: /works in a worktree/u,
    },
  ])("refuses to write a project mod $why, and still takes a machine one", ({ thread, words }) =>
    withToolkit(
      ({ modsDir, projectDir, dispatched, propose }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const failure = (yield* propose({
            name: "usage-pane",
            manifest: manifest(),
            source: MODULE,
            scope: "project",
          })) as { code?: string; message?: string };
          expect(failure?.code).toBe("capability_denied");
          expect(failure?.message).toMatch(words);
          // It says what to do instead.
          expect(failure?.message).toContain('scope "machine"');
          expect(yield* fs.exists(path.join(projectDir, ".specweave"))).toBe(false);
          expect(dispatched).toHaveLength(0);

          const machine = yield* propose({
            name: "usage-pane",
            manifest: manifest(),
            source: MODULE,
            scope: "machine",
          });
          expect(machine).toMatchObject({ status: "asked", scope: "machine" });
          expect(yield* fs.readDirectory(modsDir)).toEqual(["usage-pane"]);
        }),
      { thread },
    ),
  );

  it.effect("writes nothing for a project the machine reads no mods from", () =>
    withToolkit(
      ({ modsDir, projectDir, otherProjectDir, dispatched, propose }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const result = yield* propose({
            name: "usage-pane",
            manifest: manifest(),
            source: MODULE,
            scope: "project",
          });
          expect(result).toMatchObject({ status: "invalid" });
          expect(String((result.problems as ReadonlyArray<string>)[0])).toMatch(
            /does not share mods/u,
          );
          expect(dispatched).toEqual([]);
          expect(yield* fs.readDirectory(modsDir)).toEqual([]);
          for (const folder of [projectDir, otherProjectDir]) {
            expect(yield* fs.exists(path.join(folder, ".specweave"))).toBe(false);
          }
        }),
      { projectShares: false },
    ),
  );
});
