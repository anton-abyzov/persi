/**
 * ProjectInstructionFileService - read, save and draft a project's repository
 * instruction file (`AGENTS.md`, or `CLAUDE.md` when that is the one in use).
 *
 * Every call runs on the machine that holds the project: a project on another
 * machine is reached through that machine's connection, so its server does the
 * read, the draft and the write. Nothing here commits.
 *
 * @module ProjectInstructionFileService
 */
import {
  INSTRUCTION_RULE_SOURCES_MAX,
  ProjectInstructionFileError,
  type InstructionRuleSource,
  type ModelSelection,
  type ProjectId,
  type ProjectInstructionFile,
  type ProjectInstructionFileDraft,
  type ProjectInstructionFileDraftInput,
  type ProjectInstructionFileReadInput,
  type ProjectInstructionFileSaveInput,
} from "@specweave-studio/contracts";
import { resolveProjectSettings } from "@specweave-studio/shared/projectSettings";
import { projectDraftModelSelection } from "@specweave-studio/shared/modelTracks";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { randomBytes, sha256 } from "../nodeCrypto.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  buildInstructionDraftPrompt,
  checkDraftedRules,
  instructionRuleLines,
  quoteIsInSample,
} from "./InstructionDraft.ts";
import {
  InstructionWriteRefused,
  readRootFile,
  resolveInstructionFile,
  writeInstructionFile,
} from "./InstructionFile.ts";
import {
  collectInstructionSample,
  instructionSampleKind,
  isSecretNamedPath,
} from "./InstructionSample.ts";
import { isScratchWorkspaceRoot } from "./scratchProject.ts";

/** A draft call that takes longer is stopped. */
export const INSTRUCTION_DRAFT_TIMEOUT = Duration.seconds(90);
/** How long a drafted rule's source waits for a save on the server. */
const PENDING_RULE_TTL_MS = 6 * 60 * 60 * 1000;
const PENDING_RULES_MAX = 120;
/** Providers whose one-off call keeps a model from tools only by asking it to. */
const PROMPT_ONLY_TOOL_LIMIT = new Set(["antigravity"]);

const StoredRuleSource = Schema.Struct({
  text: Schema.String,
  source: Schema.String,
  quote: Schema.String,
});
type StoredRuleSource = typeof StoredRuleSource.Type;
const StoredRuleSources = Schema.Struct({
  version: Schema.Literal(1),
  rules: Schema.Array(StoredRuleSource),
});
const decodeStore = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredRuleSources));
const encodeStore = Schema.encodeEffect(Schema.fromJsonString(StoredRuleSources));

export class ProjectInstructionFileService extends Context.Service<
  ProjectInstructionFileService,
  {
    readonly read: (
      input: ProjectInstructionFileReadInput,
    ) => Effect.Effect<ProjectInstructionFile, ProjectInstructionFileError>;
    readonly save: (
      input: ProjectInstructionFileSaveInput,
    ) => Effect.Effect<ProjectInstructionFile, ProjectInstructionFileError>;
    /** Interrupting the effect stops the model call. */
    readonly draft: (
      input: ProjectInstructionFileDraftInput,
    ) => Effect.Effect<ProjectInstructionFileDraft, ProjectInstructionFileError>;
  }
>()("specweave-studio/project/ProjectInstructionFileService") {}

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const generation = yield* TextGeneration.TextGeneration;
  const git = yield* GitVcsDriver.GitVcsDriver;

  const storeDir = path.join(config.stateDir, "instruction-rule-sources");
  /** Sources of drafted rules not yet saved, by rule id. Never sent to a client. */
  const pending = new Map<
    string,
    { readonly projectId: ProjectId; readonly rule: StoredRuleSource; readonly at: number }
  >();

  const fail = (projectId: ProjectId, code: ProjectInstructionFileError["code"], detail?: string) =>
    new ProjectInstructionFileError({
      projectId,
      code,
      ...(detail === undefined ? {} : { detail }),
    });

  /** The project's folder on this machine; refused for chats, the personal assistant and folderless projects. */
  const requireRoot = (projectId: ProjectId) =>
    Effect.gen(function* () {
      const project = yield* projects.get(projectId).pipe(
        Effect.mapError(() => fail(projectId, "failed")),
        Effect.flatMap((value) =>
          Option.isSome(value)
            ? Effect.succeed(value.value)
            : Effect.fail(fail(projectId, "not_found")),
        ),
      );
      if (
        project.workspaceRoot === null ||
        project.workspaceSettings?.kind === "personal" ||
        isScratchWorkspaceRoot(config.baseDir, project.workspaceRoot)
      )
        return yield* fail(projectId, "no_folder");
      return { project, root: project.workspaceRoot };
    });

  const attempt = <A>(projectId: ProjectId, run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        cause instanceof InstructionWriteRefused
          ? fail(projectId, cause.refusal)
          : fail(projectId, "failed"),
    });

  const storeFile = (projectId: ProjectId) =>
    path.join(storeDir, `${sha256([projectId], "hex").slice(0, 32)}.json`);

  const readStore = (projectId: ProjectId) =>
    fs.readFileString(storeFile(projectId)).pipe(
      Effect.flatMap(decodeStore),
      Effect.map((store) => store.rules),
      Effect.orElseSucceed((): ReadonlyArray<StoredRuleSource> => []),
    );

  const writeStore = (projectId: ProjectId, rules: ReadonlyArray<StoredRuleSource>) =>
    Effect.gen(function* () {
      const file = storeFile(projectId);
      yield* fs.makeDirectory(storeDir, { recursive: true });
      const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
      yield* fs.writeFileString(temp, yield* encodeStore({ version: 1, rules }), { mode: 0o600 });
      yield* fs.rename(temp, file).pipe(Effect.onError(() => fs.remove(temp).pipe(Effect.ignore)));
    }).pipe(
      // The file is written already; a lost source list only hides "From …" captions.
      Effect.catchCause((cause) =>
        Effect.logWarning("could not keep instruction rule sources", { cause }),
      ),
    );

  /** Each stored rule still in the file, and whether its quote is still in its source. */
  const ruleSourcesFor = (
    root: string,
    contents: string,
    stored: ReadonlyArray<StoredRuleSource>,
  ) =>
    Effect.promise(async (): Promise<ReadonlyArray<InstructionRuleSource>> => {
      const lines = instructionRuleLines(contents);
      const result: Array<InstructionRuleSource> = [];
      for (const rule of stored) {
        if (!lines.has(rule.text)) continue;
        // A stored source is re-checked against the sample's own rules before it is opened.
        const readable =
          instructionSampleKind(rule.source) !== null && !isSecretNamedPath(rule.source);
        const file = readable ? await readRootFile(root, rule.source).catch(() => null) : null;
        const found = file?.kind === "file" && quoteIsInSample(rule.quote, file.text);
        result.push({ text: rule.text, source: rule.source, state: found ? "found" : "gone" });
      }
      return result;
    });

  const describe = (projectId: ProjectId, root: string) =>
    Effect.gen(function* () {
      const resolved = yield* attempt(projectId, () => resolveInstructionFile(root));
      const state = resolved.state;
      const contents = state.kind === "file" ? state.text : "";
      const stored = yield* readStore(projectId);
      return {
        name: resolved.name,
        reason: resolved.reason,
        exists: state.kind !== "missing",
        contents,
        hash: state.kind === "file" ? state.hash : null,
        locked: state.kind === "locked" ? state.lock : null,
        ruleSources: yield* ruleSourcesFor(root, contents, stored),
      } satisfies ProjectInstructionFile;
    });

  const read: ProjectInstructionFileService["Service"]["read"] = (input) =>
    requireRoot(input.projectId).pipe(
      Effect.flatMap(({ root }) => describe(input.projectId, root)),
      Effect.withSpan("ProjectInstructionFileService.read"),
    );

  const save: ProjectInstructionFileService["Service"]["save"] = (input) =>
    Effect.gen(function* () {
      const { root } = yield* requireRoot(input.projectId);
      yield* attempt(input.projectId, () =>
        writeInstructionFile({
          root,
          name: input.name,
          contents: input.contents,
          expectedHash: input.expectedHash,
        }),
      ).pipe(Effect.uninterruptible);
      const lines = instructionRuleLines(input.contents);
      const now = yield* Clock.currentTimeMillis;
      const drafted: Array<StoredRuleSource> = [];
      for (const kept of input.draftedRules ?? []) {
        const entry = pending.get(kept.id);
        if (entry === undefined || entry.projectId !== input.projectId) continue;
        if (now - entry.at > PENDING_RULE_TTL_MS) continue;
        const text = kept.text.trim();
        // An edited rule keeps its source: the person changed the words, not the evidence.
        if (lines.has(text)) drafted.push({ ...entry.rule, text });
        pending.delete(kept.id);
      }
      const previous = yield* readStore(input.projectId);
      const byText = new Map<string, StoredRuleSource>();
      for (const rule of [...previous, ...drafted])
        if (lines.has(rule.text)) byText.set(rule.text, rule);
      yield* writeStore(input.projectId, [...byText.values()].slice(-INSTRUCTION_RULE_SOURCES_MAX));
      return yield* describe(input.projectId, root);
    }).pipe(Effect.withSpan("ProjectInstructionFileService.save"));

  /** The first model that can draft: the Daily track or project model, then text generation's. */
  const draftModel = (projectId: ProjectId, project: ProjectStore.ProjectRow) =>
    Effect.gen(function* () {
      const settings = resolveProjectSettings(
        yield* serverSettings.getSettings.pipe(Effect.mapError(() => fail(projectId, "failed"))),
        projectId,
        project,
      ).settings;
      const listed = yield* providers.getProviders;
      const candidates = [
        projectDraftModelSelection(settings, listed),
        settings.textGenerationModelSelection,
      ].filter((value): value is ModelSelection => value !== null && value !== undefined);
      for (const selection of candidates) {
        const instance = yield* instances.getInstance(selection.instanceId);
        if (
          instance === undefined ||
          !instance.enabled ||
          PROMPT_ONLY_TOOL_LIMIT.has(instance.driverKind) ||
          instance.textGeneration.generateInstructionRules === undefined
        )
          continue;
        const snapshot = yield* instance.snapshot.getSnapshot;
        if (!snapshot.models.some((model) => model.slug === selection.model)) continue;
        return {
          selection,
          label: `${instance.displayName ?? instance.driverKind} · ${selection.model}`,
        };
      }
      return yield* fail(projectId, "no_model");
    });

  const ignoredBy = (root: string) => (paths: ReadonlyArray<string>) =>
    paths.length === 0
      ? Promise.resolve(new Set<string>())
      : Effect.runPromise(
          git
            .execute({
              operation: "ProjectInstructionFile.checkIgnore",
              cwd: root,
              // -z with --stdin: names go in and come back whole, never quoted or escaped.
              args: ["check-ignore", "-z", "--stdin"],
              stdin: `${paths.join("\0")}\0`,
              allowNonZeroExit: true,
              timeoutMs: 5_000,
            })
            .pipe(
              // Exit 0: some are ignored; 1: none are; anything else: not a repository.
              Effect.map((result) =>
                result.exitCode === 0
                  ? new Set(result.stdout.split("\0").filter((line) => line.length > 0))
                  : new Set<string>(),
              ),
              Effect.orElseSucceed(() => new Set<string>()),
            ),
        );

  const draft: ProjectInstructionFileService["Service"]["draft"] = (input) =>
    Effect.gen(function* () {
      const { project, root } = yield* requireRoot(input.projectId);
      const current = yield* attempt(input.projectId, () => resolveInstructionFile(root));
      if (
        current.state.kind === "locked" ||
        (current.state.kind === "file" && current.state.text.trim().length > 0)
      )
        return yield* fail(input.projectId, "not_empty");
      const model = yield* draftModel(input.projectId, project);
      const sample = yield* attempt(input.projectId, () =>
        collectInstructionSample({
          root,
          ignored: ignoredBy(root),
          exclude: [current.name],
        }),
      );
      if (sample.length === 0) return yield* fail(input.projectId, "nothing_to_sample");
      const prompt = buildInstructionDraftPrompt(sample, randomBytes(9).toString("hex"));
      const generate = generation.generateInstructionRules;
      if (generate === undefined) return yield* fail(input.projectId, "no_model");
      const reply = yield* Effect.scoped(
        Effect.gen(function* () {
          // An empty folder: a provider CLI started for this call reads no project settings or hooks.
          const cwd = yield* fs
            .makeTempDirectoryScoped({ prefix: "studio-instruction-draft-" })
            .pipe(Effect.mapError(() => fail(input.projectId, "failed")));
          return yield* generate({
            cwd,
            projectRoot: root,
            prompt,
            modelSelection: model.selection,
          }).pipe(
            Effect.mapError((cause) => fail(input.projectId, "generation_failed", cause.detail)),
          );
        }),
      ).pipe(
        Effect.timeoutOption(INSTRUCTION_DRAFT_TIMEOUT),
        Effect.flatMap((value) =>
          Option.isSome(value)
            ? Effect.succeed(value.value)
            : Effect.fail(
                fail(input.projectId, "generation_failed", "It took longer than 90 seconds."),
              ),
        ),
      );
      const checked = checkDraftedRules(reply, sample);
      if (checked.rules.length === 0 && checked.leftOut.length === 0)
        return yield* fail(input.projectId, "no_rules");
      const now = yield* Clock.currentTimeMillis;
      for (const [id, entry] of pending)
        if (now - entry.at > PENDING_RULE_TTL_MS || pending.size > PENDING_RULES_MAX)
          pending.delete(id);
      const rules = checked.rules.map((rule) => {
        const id = randomBytes(12).toString("hex");
        pending.set(id, { projectId: input.projectId, rule, at: now });
        return { id, text: rule.text, source: rule.source };
      });
      return {
        rules,
        leftOut: checked.leftOut,
        model: model.label,
        sampledFiles: sample.length,
      } satisfies ProjectInstructionFileDraft;
    }).pipe(Effect.withSpan("ProjectInstructionFileService.draft"));

  return ProjectInstructionFileService.of({ read, save, draft });
});

export const layer = Layer.effect(ProjectInstructionFileService, make);
