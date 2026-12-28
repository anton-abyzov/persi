/**
 * Text generation told each folder's "Trust this checkout's agent settings".
 * Commit messages, PR text, branch names, handoff notes, prompt suggestions,
 * eval cases and skills run a provider in the checkout, so each call finds
 * the folder's project with checkoutUntrustedForCwd and, for an untrusted
 * one, sets `untrustedCheckout`. A trusted or unset checkout's input passes
 * through untouched. Provided over TextGeneration.layer, so no caller changes.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { checkoutUntrustedForCwd, dataFolder } from "./checkoutTrustForCwd.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

type Service = TextGeneration.TextGeneration["Service"];

export const layerTextGenerationCheckoutTrust = Layer.effect(
  TextGeneration.TextGeneration,
  Effect.gen(function* () {
    const inner = yield* TextGeneration.TextGeneration;
    const context = yield* Effect.context<
      ProjectStore.ProjectStoreV2 | ProjectionStore.ProjectionStoreV2
    >();
    const baseDir = yield* dataFolder;
    const told =
      <I extends TextGeneration.CheckoutTrustInput & { readonly cwd: string }, A, E>(
        run: (input: I) => Effect.Effect<A, E>,
      ) =>
      (input: I): Effect.Effect<A, E> =>
        checkoutUntrustedForCwd(input.cwd, baseDir).pipe(
          Effect.provideContext(context),
          Effect.flatMap((untrusted) =>
            run(untrusted ? { ...input, untrustedCheckout: true } : input),
          ),
        );
    const optional = <I extends TextGeneration.CheckoutTrustInput & { readonly cwd: string }, A, E>(
      run: ((input: I) => Effect.Effect<A, E>) | undefined,
    ) => (run === undefined ? undefined : told(run));
    const generateSkill = optional(inner.generateSkill);
    const generateEvalCases = optional(inner.generateEvalCases);
    const generateHandoffNote = optional(inner.generateHandoffNote);
    const generatePromptSuggestion = optional(inner.generatePromptSuggestion);
    // Runs in an empty folder, so it reads no checkout's agent settings: passed through.
    const generateInstructionRules = inner.generateInstructionRules;
    return TextGeneration.TextGeneration.of({
      generateCommitMessage: told(inner.generateCommitMessage),
      generatePrContent: told(inner.generatePrContent),
      generateBranchName: told(inner.generateBranchName),
      generateThreadTitle: told(inner.generateThreadTitle),
      ...(generateSkill === undefined ? {} : { generateSkill }),
      ...(generateEvalCases === undefined ? {} : { generateEvalCases }),
      ...(generateHandoffNote === undefined ? {} : { generateHandoffNote }),
      ...(generatePromptSuggestion === undefined ? {} : { generatePromptSuggestion }),
      ...(generateInstructionRules === undefined ? {} : { generateInstructionRules }),
    } satisfies Service);
  }),
);

/**
 * TextGeneration.layer with the checkout trust above it. Every place that
 * built TextGeneration.layer builds this instead; one shared value, so the
 * graph still makes one service.
 */
export const layerTextGenerationWithCheckoutTrust = layerTextGenerationCheckoutTrust.pipe(
  Layer.provide(TextGeneration.layer),
  Layer.provide(Layer.merge(ProjectStore.layer, ProjectionStore.layer)),
);
