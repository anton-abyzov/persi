import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderSessionId,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
  type SkillUseStamp,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { vskillContentSha } from "../project/projectSkillsInventory.ts";
import { readSkillFileFacts } from "../project/projectSkillsScan.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import {
  makeIngestSkillUseStamper,
  makeSkillUseStamper,
  skillFilePath,
  type SkillUseStamperDeps,
} from "./skillUseStamp.ts";
import { findSkillFile, type KnownSkill } from "./skillUseFile.ts";
import { projectTurnItemForWire } from "./WireProjection.ts";

const now = DateTime.makeUnsafe("2026-12-10T12:00:00.000Z");
const THREAD = ThreadId.make("thread:skill-stamp");

function toolItem(fields: {
  readonly id?: string;
  readonly toolName: string | null;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly status?: "running" | "completed" | "failed";
  readonly nativeId?: string;
  readonly skillUse?: SkillUseStamp;
}): Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> {
  return {
    id: TurnItemId.make(fields.id ?? "turn-item:skill"),
    threadId: THREAD,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: fields.nativeId
      ? { driver: "acpRegistry" as never, nativeId: fields.nativeId, strength: "strong" as never }
      : null,
    parentItemId: null,
    ordinal: 1,
    status: fields.status ?? "completed",
    title: fields.toolName,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "dynamic_tool",
    toolName: fields.toolName,
    input: fields.input ?? {},
    ...(fields.output === undefined ? {} : { output: fields.output }),
    ...(fields.skillUse === undefined ? {} : { skillUse: fields.skillUse }),
  };
}

function commandItem(
  input: string,
): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> {
  return {
    id: TurnItemId.make("turn-item:command"),
    threadId: THREAD,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "command_execution",
    input,
    output: "---\nname: notes-helper\n---\n",
    exitCode: 0,
  };
}

const noContext = { cwd: null, folderSkills: [], machineSkills: [] };

/** A stamper over a temp folder: real file reads, injected skills and session folder. */
const fileStamper = (options: {
  readonly skills?: ReadonlyArray<KnownSkill>;
  readonly cwd?: string | null;
  readonly overrides?: Partial<SkillUseStamperDeps>;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return makeSkillUseStamper({
      homeDir: null,
      runContext: () =>
        Effect.succeed({
          cwd: options.cwd ?? null,
          folderSkills: options.skills ?? [],
          machineSkills: [],
        }),
      findSkill: (use, context) =>
        findSkillFile(use, context, null).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        ),
      storedStamp: () => Effect.succeed(undefined),
      readFacts: (skillPath) =>
        readSkillFileFacts([skillPath]).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.map((facts) => facts.get(skillPath)),
        ),
      ...options.overrides,
    });
  });

const writeSkill = (root: string, name: string, content: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = path.join(root, name);
    yield* fs.makeDirectory(folder, { recursive: true });
    const file = path.join(folder, "SKILL.md");
    yield* fs.writeFileString(file, content);
    return { folder, file };
  });

it.layer(NodeServices.layer)("skillUseStamp", (it) => {
  it.effect(
    "stamps a Claude Skill call with path, version and hash from the provider's skills",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const temp = yield* fs.makeTempDirectoryScoped({ prefix: "skill-stamp-" });
        const content = "---\nname: sw-review\nversion: 2.4.0\n---\nReview the work.\n";
        const { file } = yield* writeSkill(temp, "sw-review", content);
        const stamp = yield* fileStamper({ skills: [{ name: "sw-review", path: file }] });

        const item = toolItem({
          toolName: "Skill",
          input: { skill: "sw-review" },
          output: { success: true, commandName: "sw-review" },
        });
        const stamped = yield* stamp(item);
        assert.deepStrictEqual(stamped.type === "dynamic_tool" ? stamped.skillUse : undefined, {
          name: "sw-review",
          kind: "skill_tool",
          path: file,
          version: "2.4.0",
          digest: vskillContentSha(content),
        });

        // The stamp survives the wire projection to the client.
        const wire = projectTurnItemForWire(stamped);
        assert.strictEqual(wire.type === "dynamic_tool" ? wire.skillUse?.version : null, "2.4.0");
      }),
  );

  it.effect("stamps a Gemini activation with the folder its text names", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "skill-stamp-" });
      const content = "---\nname: sw-review\n---\nReview.\n";
      const { folder, file } = yield* writeSkill(temp, "sw-review", content);
      const stamp = yield* fileStamper({});
      const stamped = yield* stamp(
        toolItem({
          toolName: '"sw-review": Adversarial review of an increment',
          nativeId: "activate_skill__call_1",
          output: `Skill **sw-review** activated. Resources loaded from \`${folder}\`:\n- SKILL.md`,
        }),
      );
      assert.deepStrictEqual(stamped.type === "dynamic_tool" ? stamped.skillUse : undefined, {
        name: "sw-review",
        kind: "activate_skill",
        path: file,
        version: null,
        digest: vskillContentSha(content),
      });
    }),
  );

  it.effect("resolves a relative SKILL.md read against the session folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "skill-stamp-" });
      const content = "---\nname: notes-helper\nversion: '  '\n---\nNotes.\n";
      const { file } = yield* writeSkill(`${temp}/.agents/skills`, "notes-helper", content);
      const stamp = yield* fileStamper({ cwd: temp });
      const stamped = yield* stamp(commandItem("cat .agents/skills/notes-helper/SKILL.md"));
      // A blank version stays null instead of breaking the event's schema.
      assert.deepStrictEqual(stamped.type === "command_execution" ? stamped.skillUse : undefined, {
        name: "notes-helper",
        kind: "skill_file_read",
        path: file,
        version: null,
        digest: vskillContentSha(content),
      });
    }),
  );

  it.effect("stores null folder, version and hash for a skill it cannot resolve", () =>
    Effect.gen(function* () {
      const stamp = yield* fileStamper({ skills: [{ name: "other", path: "acp://command/x" }] });
      const stamped = yield* stamp(
        toolItem({ toolName: "Using skill: notes-helper", input: { skill: "notes-helper" } }),
      );
      assert.deepStrictEqual(stamped.type === "dynamic_tool" ? stamped.skillUse : undefined, {
        name: "notes-helper",
        kind: "acp_skill",
        path: null,
        version: null,
        digest: null,
      });
    }),
  );

  it.effect("leaves an item without a skill use unchanged and reads nothing", () =>
    Effect.gen(function* () {
      let reads = 0;
      const stamp = makeSkillUseStamper({
        homeDir: null,
        runContext: () => Effect.sync(() => ((reads += 1), noContext)),
        storedStamp: () => Effect.sync(() => ((reads += 1), undefined)),
        readFacts: () => Effect.sync(() => ((reads += 1), undefined)),
      });
      const grep = toolItem({ toolName: "Grep", input: { pattern: "SKILL.md" } });
      assert.strictEqual(yield* stamp(grep), grep);
      const running = toolItem({ toolName: "Skill", input: { skill: "x" }, status: "running" });
      assert.strictEqual(yield* stamp(running), running);
      assert.strictEqual(reads, 0);
    }),
  );

  it.effect("keeps an incoming stamp, the first resolution and the stored stamp", () =>
    Effect.gen(function* () {
      let resolutions = 0;
      const stored: SkillUseStamp = {
        name: "sw-review",
        kind: "skill_tool",
        path: "/skills/sw-review/SKILL.md",
        version: "1.0.0",
        digest: "stored-digest",
      };
      const stamp = makeSkillUseStamper({
        homeDir: null,
        runContext: () => Effect.succeed(noContext),
        storedStamp: (item) =>
          Effect.succeed(item.id === TurnItemId.make("turn-item:stored") ? stored : undefined),
        readFacts: () =>
          Effect.sync(() => {
            resolutions += 1;
            return { realPath: "/skills/x", digest: `digest-${resolutions}`, fileVersion: null };
          }),
      });

      const incoming = toolItem({
        toolName: "Skill",
        input: { skill: "sw-review" },
        skillUse: { ...stored, digest: "incoming" },
      });
      assert.strictEqual(yield* stamp(incoming), incoming);

      const fromStore = yield* stamp(
        toolItem({ id: "turn-item:stored", toolName: "Skill", input: { skill: "sw-review" } }),
      );
      assert.deepStrictEqual(
        fromStore.type === "dynamic_tool" ? fromStore.skillUse : undefined,
        stored,
      );

      const first = toolItem({
        id: "turn-item:fresh",
        toolName: "Skill",
        input: { skill: "sw-review" },
        output: "Base directory for this skill: /skills/sw-review",
      });
      const once = yield* stamp(first);
      const again = yield* stamp({ ...first, updatedAt: now });
      assert.strictEqual(resolutions, 1);
      assert.deepStrictEqual(
        again.type === "dynamic_tool" ? again.skillUse : undefined,
        once.type === "dynamic_tool" ? once.skillUse : undefined,
      );
    }),
  );

  it.effect("never fails when a resolver throws or fails", () =>
    Effect.gen(function* () {
      const boom = () => {
        throw new Error("boom");
      };
      const stamp = makeSkillUseStamper({
        homeDir: null,
        runContext: () => Effect.sync(boom),
        storedStamp: () => Effect.fail("unreadable"),
        readFacts: () => Effect.sync(boom),
      });
      const viaRegistry = yield* stamp(toolItem({ toolName: "Skill", input: { skill: "a" } }));
      assert.deepStrictEqual(
        viaRegistry.type === "dynamic_tool" ? viaRegistry.skillUse : undefined,
        { name: "a", kind: "skill_tool", path: null, version: null, digest: null },
      );
      const viaPath = yield* stamp(
        toolItem({
          id: "turn-item:path",
          toolName: "Skill",
          input: { skill: "b" },
          output: "Base directory for this skill: /skills/b",
        }),
      );
      assert.strictEqual(
        viaPath.type === "dynamic_tool" ? viaPath.skillUse?.path : undefined,
        "/skills/b/SKILL.md",
      );
    }),
  );

  it.effect("the ingest stamper reads the session folder and the provider's skills", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "skill-stamp-" });
      const content = "---\nname: notes-helper\nversion: 0.3.0\n---\nNotes.\n";
      const { file } = yield* writeSkill(temp, "notes-helper", content);
      const instanceId = ProviderInstanceId.make("copilot");
      const sessionId = ProviderSessionId.make("session:one");
      const projections = {
        getTurnItem: () => Effect.succeed(null),
        getThreadProviderContext: () =>
          Effect.succeed({
            thread: { worktreePath: null },
            providerSessions: [{ id: sessionId, cwd: temp }],
            providerThreads: [],
          }),
      } as unknown as Pick<ProjectionStoreV2Shape, "getTurnItem" | "getThreadProviderContext">;
      const stampIngest = yield* makeIngestSkillUseStamper({
        projections,
        getProviders: Effect.succeed([
          {
            instanceId,
            skills: [],
            workspaceSnapshots: [
              { cwd: temp, skills: [{ name: "notes-helper", path: file, enabled: true }] },
            ],
          },
        ] as never),
      });
      const stamped = yield* stampIngest(
        { providerSessionId: sessionId, providerInstanceId: instanceId, threadId: THREAD },
        toolItem({ toolName: "Using skill: notes-helper", input: { skill: "notes-helper" } }),
      );
      assert.deepStrictEqual(stamped.type === "dynamic_tool" ? stamped.skillUse : undefined, {
        name: "notes-helper",
        kind: "acp_skill",
        path: file,
        version: "0.3.0",
        digest: vskillContentSha(content),
      });
    }),
  );
});

/** One Claude skill call in `cwd`, stamped by the ingestor's stamper; the machine list belongs to another folder. */
const stampClaudeCall = (options: {
  readonly name: string;
  readonly cwd: string;
  readonly homeDir: string;
  readonly machine?: ReadonlyArray<KnownSkill>;
  readonly folder?: ReadonlyArray<KnownSkill>;
  /** The folder's snapshot repeats the machine-wide list. */
  readonly folderIsMachine?: boolean;
}) =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const sessionId = ProviderSessionId.make("session:claude");
    const projections = {
      getTurnItem: () => Effect.succeed(null),
      getThreadProviderContext: () =>
        Effect.succeed({
          thread: { worktreePath: null },
          providerSessions: [{ id: sessionId, cwd: options.cwd }],
          providerThreads: [],
        }),
    } as unknown as Pick<ProjectionStoreV2Shape, "getTurnItem" | "getThreadProviderContext">;
    const stampIngest = yield* makeIngestSkillUseStamper({
      projections,
      homeDir: options.homeDir,
      getProviders: Effect.succeed([
        {
          instanceId,
          skills: options.machine ?? [],
          workspaceSnapshots: options.folder
            ? [
                {
                  cwd: options.cwd,
                  skills: options.folder,
                  ...(options.folderIsMachine ? { skillsDiscovery: "machine" } : {}),
                },
              ]
            : [],
        },
      ] as never),
    });
    const stamped = yield* stampIngest(
      { providerSessionId: sessionId, providerInstanceId: instanceId, threadId: THREAD },
      toolItem({ toolName: "Skill", input: { skill: options.name } }),
    );
    return stamped.type === "dynamic_tool" ? stamped.skillUse : undefined;
  });

const skillText = (name: string, version: string) =>
  `---\nname: ${name}\nversion: ${version}\n---\n${name} ${version}.\n`;

it.layer(NodeServices.layer)("the skill file a name means", (it) => {
  /** A home folder and two projects, `a1` (where the server started) and `b2`, both Git repositories. */
  const twoProjects = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temp = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "skill-stamp-folders-" }),
    );
    const folder = (name: string) => path.join(temp, name);
    for (const name of ["a1", "b2"])
      yield* fs.makeDirectory(path.join(folder(name), ".git"), { recursive: true });
    const put = (owner: string, name: string, version: string) =>
      writeSkill(path.join(folder(owner), ".claude/skills"), name, skillText(name, version));
    return { fs, path, homeDir: folder("home"), a1: folder("a1"), b2: folder("b2"), folder, put };
  });

  it.effect("is the session folder's own file, not one from the folder the server started in", () =>
    Effect.gen(function* () {
      const { homeDir, b2, put } = yield* twoProjects;
      const { file: other } = yield* put("a1", "launch-page", "1.0.0");
      const { file } = yield* put("b2", "launch-page", "1.1.0");
      const machine = [{ name: "launch-page", path: other, scope: "project" }];
      assert.deepStrictEqual(
        yield* stampClaudeCall({ name: "launch-page", cwd: b2, homeDir, machine }),
        {
          name: "launch-page",
          kind: "skill_tool",
          path: file,
          version: "1.1.0",
          digest: vskillContentSha(skillText("launch-page", "1.1.0")),
        },
      );
    }),
  );

  it.effect("is not recorded when only an unrelated folder has the name", () =>
    Effect.gen(function* () {
      const { fs, path, homeDir, b2, put } = yield* twoProjects;
      const { file: other } = yield* put("a1", "launch-page", "1.0.0");
      for (const scope of ["project", "repo", "local", undefined, "user"]) {
        const machine = [{ name: "launch-page", path: other, ...(scope ? { scope } : {}) }];
        assert.deepStrictEqual(
          yield* stampClaudeCall({ name: "launch-page", cwd: b2, homeDir, machine }),
          { name: "launch-page", kind: "skill_tool", path: null, version: null, digest: null },
        );
      }
      // A project kept under a dot folder of the home folder is still a project.
      yield* fs.makeDirectory(path.join(homeDir, ".work/a3/.git"), { recursive: true });
      const { file: hidden } = yield* put("home/.work/a3", "launch-page", "1.0.0");
      const nested = yield* stampClaudeCall({
        name: "launch-page",
        cwd: b2,
        homeDir,
        machine: [{ name: "launch-page", path: hidden, scope: "user" }],
      });
      assert.strictEqual(nested?.path, null);
      const repeated = yield* stampClaudeCall({
        name: "launch-page",
        cwd: b2,
        homeDir,
        folder: [{ name: "launch-page", path: other, scope: "project" }],
        folderIsMachine: true,
      });
      assert.strictEqual(repeated?.path, null);
      // Nor does a name reach outside the skill folders.
      const escaped = yield* stampClaudeCall({
        name: "../../../a1/.claude/skills/launch-page",
        cwd: b2,
        homeDir,
      });
      assert.strictEqual(escaped?.path, null);
    }),
  );

  it.effect("follows Claude's order: the user copy, the repository root, then deeper folders", () =>
    Effect.gen(function* () {
      const { fs, path, homeDir, b2, put } = yield* twoProjects;
      const { file: user, folder: userFolder } = yield* put("home", "notes", "9.0.0");
      // A skill cloned into the user's folder is a repository of its own.
      yield* fs.makeDirectory(path.join(userFolder, ".git"));
      const { file: root } = yield* put("b2", "notes", "1.0.0");
      yield* put("b2/apps/web", "notes", "2.0.0");
      const { file: deep } = yield* put("b2/apps/web", "deep", "3.0.0");
      const cwd = path.join(b2, "apps/web");
      const machine = [{ name: "notes", path: user, scope: "user" }];
      const pathOf = (name: string, listed: ReadonlyArray<KnownSkill>) =>
        stampClaudeCall({ name, cwd, homeDir, machine: listed }).pipe(
          Effect.map((stamp) => stamp?.path),
        );
      assert.strictEqual(yield* pathOf("notes", machine), user);
      assert.strictEqual(yield* pathOf("notes", []), root);
      assert.strictEqual(yield* pathOf("deep", []), deep);
      // A config folder outside the home's dot folders is the user's too.
      const { file: custom } = yield* put("claude-work", "deep", "9.0.0");
      assert.strictEqual(
        yield* pathOf("deep", [{ name: "deep", path: custom, scope: "user" }]),
        custom,
      );
    }),
  );

  it.effect("is the folder a prefix names, never the session folder's bare copy", () =>
    Effect.gen(function* () {
      const { fs, path, homeDir, b2, folder, put } = yield* twoProjects;
      const { file: main } = yield* put("b2", "sw-done", "1.0.0");
      // A linked worktree of b2 that carries its own copy.
      const gitDir = path.join(b2, ".git/worktrees/task");
      yield* fs.makeDirectory(gitDir, { recursive: true });
      yield* fs.writeFileString(path.join(gitDir, "commondir"), "../..\n");
      const { file: own } = yield* put("task", "sw-done", "2.0.0");
      yield* fs.writeFileString(path.join(folder("task"), ".git"), `gitdir: ${gitDir}\n`);
      const pathOf = (name: string) =>
        stampClaudeCall({
          name,
          cwd: folder("task"),
          homeDir,
          folder: [{ name: "sw-done", path: own, scope: "project" }],
        }).pipe(Effect.map((stamp) => stamp?.path));
      assert.strictEqual(yield* pathOf("sw-done"), own);
      assert.strictEqual(yield* pathOf("B2:sw-done"), main);
      assert.strictEqual(yield* pathOf("elsewhere:sw-done"), null);
    }),
  );

  it.effect("is the nearest project copy for an ACP agent, in that agent's folders", () =>
    Effect.gen(function* () {
      const { path, homeDir, b2 } = yield* twoProjects;
      const cwd = path.join(b2, "apps/web");
      yield* writeSkill(path.join(b2, ".github/skills"), "notes", skillText("notes", "1.0.0"));
      const near = yield* writeSkill(
        path.join(cwd, ".agents/skills"),
        "notes",
        skillText("notes", "2.0.0"),
      );
      const { file: reported } = yield* writeSkill(
        path.join(cwd, ".gemini/skills"),
        "other",
        skillText("other", "1.0.0"),
      );
      const find = (name: string, folderSkills: ReadonlyArray<KnownSkill> = []) =>
        findSkillFile(
          { name, kind: "acp_skill", path: null },
          { cwd, folderSkills, machineSkills: [] },
          homeDir,
        );
      assert.strictEqual(yield* find("notes"), near.file);
      assert.strictEqual(yield* find("other"), null);
      // The agent's own report of the folder outranks the usual folders.
      assert.strictEqual(yield* find("notes", [{ name: "notes", path: reported }]), reported);
    }),
  );

  it.effect("takes a plugin from the machine list only when it is installed for this folder", () =>
    Effect.gen(function* () {
      const { fs, path, homeDir, a1, b2, put } = yield* twoProjects;
      const plugins = path.join(homeDir, ".claude/plugins");
      const installPath = path.join(plugins, "cache/market/notes/1.2.0");
      const { file } = yield* writeSkill(
        path.join(installPath, "skills"),
        "notes",
        skillText("notes", "1.2.0"),
      );
      const machine = [{ name: "notes:notes", path: file, scope: "plugin" }];
      const pathWith = (...installs: ReadonlyArray<object>) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(
            path.join(plugins, "installed_plugins.json"),
            JSON.stringify({
              plugins: { "notes@market": installs.map((install) => ({ installPath, ...install })) },
            }),
          );
          const stamp = yield* stampClaudeCall({ name: "notes:notes", cwd: b2, homeDir, machine });
          return stamp?.path;
        });
      // A folder named like the plugin does not take its skill.
      yield* put("b2/notes", "notes", "0.1.0");
      assert.strictEqual(yield* pathWith({ scope: "user" }), file);
      assert.strictEqual(yield* pathWith({ scope: "project", projectPath: b2 }), file);
      // The project's own install of the plugin runs instead of the user's.
      const newer = path.join(plugins, "cache/market/notes/2.0.0");
      yield* fs.makeDirectory(newer, { recursive: true });
      assert.strictEqual(
        yield* pathWith(
          { scope: "user" },
          { scope: "project", projectPath: b2, installPath: newer },
        ),
        null,
      );
      yield* fs.remove(path.join(b2, "notes"), { recursive: true });
      assert.strictEqual(yield* pathWith({ scope: "project", projectPath: a1 }), null);
    }),
  );
});

it("turns folders, home and relative paths into an absolute SKILL.md", () => {
  const options = { cwd: "/work/app", homeDir: "/home/me" };
  assert.strictEqual(skillFilePath("/s/x/", options), "/s/x/SKILL.md");
  assert.strictEqual(skillFilePath("/s/x/SKILL.md", options), "/s/x/SKILL.md");
  assert.strictEqual(
    skillFilePath("~/.agents/skills/x", options),
    "/home/me/.agents/skills/x/SKILL.md",
  );
  assert.strictEqual(skillFilePath("skills/x/SKILL.md", options), "/work/app/skills/x/SKILL.md");
  assert.strictEqual(skillFilePath("skills/x", { cwd: null, homeDir: null }), null);
  assert.strictEqual(skillFilePath("acp://command/x", options), null);
});

const layerStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);
const layerSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerStores, SqlitePersistence.layerMemory)),
);
const layerIngest = Layer.mergeAll(
  layerStores,
  layerSink,
  IdAllocator.layer,
  ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerStores, layerSink, IdAllocator.layer, ThreadCommandExecutor.layer),
    ),
  ),
).pipe(Layer.provideMerge(NodeServices.layer));

it.layer(layerIngest)("skillUseStamp in the ingestor", (it) => {
  it.effect("stores the stamp, stamps once and leaves older history unstamped", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "skill-stamp-" });
      const content = "---\nname: sw-review\nversion: 5.0.0\n---\nReview.\n";
      const { folder, file } = yield* writeSkill(temp, "sw-review", content);

      const instanceId = ProviderInstanceId.make("claude");
      const driver = ProviderDriverKind.make("claudeAgent");
      const projectId = yield* ids.allocate.project({ fixtureName: "skill-stamp" });
      const threadId = yield* ids.allocate.thread({ fixtureName: "skill-stamp", projectId });
      const thread: OrchestrationV2AppThread = {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId,
        title: "Skill stamp",
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "claude-test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        branchPullRequest: null,
        activeOrderKey: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      yield* sink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: thread,
          },
        ],
      });
      const providerSessionId = yield* ids.allocate.providerSession({
        providerInstanceId: instanceId,
        threadId,
      });
      const ingest = (turnItem: OrchestrationV2TurnItem) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: instanceId,
          threadId,
          event: { type: "turn_item.updated", driver, turnItem },
        });

      const used = {
        ...toolItem({
          id: "turn-item:skill-stamp:used",
          toolName: "Skill",
          input: { skill: "sw-review" },
          output: `Base directory for this skill: ${folder}`,
        }),
        threadId,
      };
      const first = yield* ingest(used);
      assert.strictEqual(first.length, 1);
      const stored = yield* store.getTurnItem({ threadId, itemId: used.id });
      assert.deepStrictEqual(stored?.type === "dynamic_tool" ? stored.skillUse : undefined, {
        name: "sw-review",
        kind: "skill_tool",
        path: file,
        version: "5.0.0",
        digest: vskillContentSha(content),
      });
      // The same item again changes nothing, so nothing is stored again.
      assert.deepStrictEqual(yield* ingest(used), []);

      // A use stored before stamping existed keeps no version when it is updated.
      const older = { ...used, id: TurnItemId.make("turn-item:skill-stamp:older") };
      yield* sink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: older,
          },
        ],
      });
      yield* ingest({ ...older, updatedAt: DateTime.makeUnsafe("2026-12-10T13:00:00.000Z") });
      const kept = yield* store.getTurnItem({ threadId, itemId: older.id });
      assert.strictEqual(kept?.type === "dynamic_tool" ? kept.skillUse : null, undefined);
    }),
  );
});
