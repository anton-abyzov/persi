import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId } from "@specweave-studio/contracts";
import { createModelSelection } from "@specweave-studio/shared/model";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { layerTextGenerationCheckoutTrust } from "./textGenerationCheckoutTrust.ts";

const row = (id: string, workspaceRoot: string, trustCheckoutSettings?: boolean) =>
  ({
    projectId: ProjectId.make(id),
    workspaceRoot,
    deletedAt: null,
    workspaceSettings: trustCheckoutSettings === undefined ? null : { trustCheckoutSettings },
  }) as unknown as ProjectStore.ProjectRow;
const rows = [
  row("trusted", "/repos/trusted", true),
  row("unset", "/repos/unset"),
  row("clone", "/repos/clone", false),
];
const stores = (failProjects = false) =>
  Layer.mergeAll(
    Layer.mock(ProjectStore.ProjectStoreV2)({
      list: () => (failProjects ? Effect.die("unreadable") : Effect.succeed(rows)),
      findActiveByWorkspaceRoot: (root) =>
        failProjects
          ? Effect.die("unreadable")
          : Effect.succeed(Option.fromUndefinedOr(rows.find((r) => r.workspaceRoot === root))),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getShellSnapshot: () =>
        Effect.succeed({
          schemaVersion: 1,
          snapshotSequence: 0,
          threads: [{ projectId: "clone", worktreePath: "/worktrees/clone-1", deletedAt: null }],
          archivedThreads: [],
        }) as never,
    }),
  );

const modelSelection = createModelSelection(ProviderInstanceId.make("claudeAgent"), "sonnet");

/** A text generation service that records what each operation was asked. */
const recording = () => {
  const seen: Array<{ readonly op: string; readonly input: object }> = [];
  const record =
    <A>(op: string, output: A) =>
    (input: object) =>
      Effect.sync(() => {
        seen.push({ op, input });
        return output;
      });
  const layer = Layer.succeed(TextGeneration.TextGeneration)({
    generateSkill: record("generateSkill", { name: "n", description: "d", instructions: "i" }),
    generateEvalCases: record("generateEvalCases", { cases: [] }),
    generateCommitMessage: record("generateCommitMessage", { subject: "s", body: "" }),
    generatePrContent: record("generatePrContent", { title: "t", body: "" }),
    generateBranchName: record("generateBranchName", { branch: "b" }),
    generateThreadTitle: record("generateThreadTitle", { title: "t" }),
    generateHandoffNote: record("generateHandoffNote", { done: "", next: "", openQuestions: "" }),
    generatePromptSuggestion: record("generatePromptSuggestion", { suggestion: "" }),
  });
  return { layer, seen };
};

const callEveryOperation = (service: TextGeneration.TextGeneration["Service"], cwd: string) =>
  Effect.gen(function* () {
    yield* service.generateSkill!({ cwd, prompt: "p", modelSelection });
    yield* service.generateEvalCases!({ cwd, prompt: "p", count: 1, modelSelection });
    yield* service.generateCommitMessage({
      cwd,
      branch: null,
      stagedSummary: "",
      stagedPatch: "",
      modelSelection,
    });
    yield* service.generatePrContent({
      cwd,
      baseBranch: "main",
      headBranch: "b",
      commitSummary: "",
      diffSummary: "",
      diffPatch: "",
      modelSelection,
    });
    yield* service.generateBranchName({ cwd, message: "m", modelSelection });
    yield* service.generateThreadTitle({ cwd, message: "m", modelSelection });
    yield* service.generateHandoffNote!({ cwd, transcript: "", maxWords: 10, modelSelection });
    yield* service.generatePromptSuggestion!({ cwd, transcript: "", modelSelection });
  });

const build = (inner: Layer.Layer<TextGeneration.TextGeneration>, failProjects = false) =>
  Layer.build(
    Layer.empty.pipe(
      Layer.provideMerge(layerTextGenerationCheckoutTrust),
      Layer.provideMerge(stores(failProjects)),
      Layer.provideMerge(inner),
    ),
  ).pipe(Effect.map((context) => Context.get(context, TextGeneration.TextGeneration)));

it.effect("tells every text generation operation in an untrusted checkout so", () =>
  Effect.gen(function* () {
    for (const cwd of ["/repos/clone", "/repos/clone/packages/app", "/worktrees/clone-1"]) {
      const inner = recording();
      yield* callEveryOperation(yield* build(inner.layer), cwd);
      assert.strictEqual(inner.seen.length, 8);
      for (const { op, input } of inner.seen) {
        assert.deepInclude(input, { cwd, untrustedCheckout: true }, `${op} in ${cwd}`);
      }
    }
  }).pipe(Effect.scoped),
);

it.effect("passes a trusted or unset checkout's input through untouched", () =>
  Effect.gen(function* () {
    for (const cwd of ["/repos/trusted", "/repos/unset", "/elsewhere"]) {
      const inner = recording();
      yield* callEveryOperation(yield* build(inner.layer), cwd);
      assert.strictEqual(inner.seen.length, 8);
      for (const { op, input } of inner.seen) {
        assert.notProperty(input, "untrustedCheckout", `${op} in ${cwd}`);
      }
    }
  }).pipe(Effect.scoped),
);

it.effect("treats a checkout whose project could not be read as untrusted", () =>
  Effect.gen(function* () {
    const inner = recording();
    yield* callEveryOperation(yield* build(inner.layer, true), "/repos/trusted");
    for (const { input } of inner.seen) {
      assert.deepInclude(input, { untrustedCheckout: true });
    }
  }).pipe(Effect.scoped),
);

it.effect("keeps an operation the provider lacks missing", () =>
  Effect.gen(function* () {
    const inner = Layer.succeed(TextGeneration.TextGeneration)({
      generateCommitMessage: () => Effect.succeed({ subject: "s", body: "" }),
      generatePrContent: () => Effect.succeed({ title: "t", body: "" }),
      generateBranchName: () => Effect.succeed({ branch: "b" }),
      generateThreadTitle: () => Effect.succeed({ title: "t" }),
    });
    const service = yield* build(inner);
    assert.isUndefined(service.generateHandoffNote);
    assert.isUndefined(service.generatePromptSuggestion);
    assert.isUndefined(service.generateEvalCases);
    assert.isUndefined(service.generateSkill);
  }).pipe(Effect.scoped),
);

it.effect("keeps the instruction draft, which runs in an empty folder", () =>
  Effect.gen(function* () {
    const seen: Array<unknown> = [];
    const inner = Layer.succeed(TextGeneration.TextGeneration)({
      generateCommitMessage: () => Effect.succeed({ subject: "s", body: "" }),
      generatePrContent: () => Effect.succeed({ title: "t", body: "" }),
      generateBranchName: () => Effect.succeed({ branch: "b" }),
      generateThreadTitle: () => Effect.succeed({ title: "t" }),
      generateInstructionRules: (input) =>
        Effect.sync(() => {
          seen.push(input);
          return { rules: [] };
        }),
    });
    const service = yield* build(inner);
    const input = { cwd: "/tmp/empty", projectRoot: "/repos/clone", prompt: "p", modelSelection };
    yield* service.generateInstructionRules!(input);
    assert.deepStrictEqual(seen, [input]);
  }).pipe(Effect.scoped),
);
