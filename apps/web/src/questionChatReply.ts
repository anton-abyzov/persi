import {
  isRecommendedOption,
  type RecommendationQuestionLike,
} from "@specweave-studio/shared/questionRecommendation";

import type {
  ComposerFileAttachment,
  ComposerImageAttachment,
  ComposerThreadDraftState,
} from "./composerDraftStore";
import { stripInlineContextReferences } from "./lib/composerContextReferences";

export type QuestionChatReply =
  /** Nothing typed or attached: the option picked on the card answers. */
  | { readonly kind: "none" }
  | { readonly kind: "blocked"; readonly reason: string }
  | {
      readonly kind: "reply";
      readonly text: string;
      readonly images: ReadonlyArray<ComposerImageAttachment>;
      readonly files: ReadonlyArray<ComposerFileAttachment>;
    }
  /** `/recommended`: pick this option as a press on the card would (1988 AC-03). */
  | { readonly kind: "recommended"; readonly optionValue: string };

const RECOMMENDED_COMMAND = /^[/$]recommended$/i;
const RESOLVE_COMMAND = /^[/$]resolve$/i;

export const NO_SINGLE_RECOMMENDED_OPTION =
  "This question has no single recommended option. Choose one above.";
export const RESOLVE_WITH_OPEN_QUESTION =
  "Answer or dismiss the open question before you resolve this thread.";

/**
 * What a send from the chat composer does while a question card waits: the
 * thread draft, text and files, becomes the answer to the active question.
 */
export function planQuestionChatReply(input: {
  readonly draft:
    | Pick<
        ComposerThreadDraftState,
        | "prompt"
        | "images"
        | "files"
        | "terminalContexts"
        | "previewAnnotations"
        | "reviewComments"
        | "threadContexts"
      >
    | null
    | undefined;
  readonly allowCustomAnswer: boolean | undefined;
  readonly supportsQuestionAttachments: boolean;
  /**
   * The active question, null when none is shown: `/recommended` answers with
   * its one recommended option. Required so no caller forgets it.
   */
  readonly question: RecommendationQuestionLike | null;
}): QuestionChatReply {
  const draft = input.draft;
  if (!draft) return { kind: "none" };
  const text = stripInlineContextReferences(draft.prompt).trim();
  const hasFiles = draft.images.length > 0 || draft.files.length > 0;
  const hasOtherContext =
    draft.terminalContexts.length > 0 ||
    draft.previewAnnotations.length > 0 ||
    draft.reviewComments.length > 0 ||
    draft.threadContexts.length > 0;
  if (text.length === 0 && !hasFiles && !hasOtherContext) return { kind: "none" };
  // The `/recommended` and `/resolve` skills typed alone are commands to the
  // card, never an answer, whether or not the question takes typed answers.
  if (!hasFiles && !hasOtherContext) {
    if (RESOLVE_COMMAND.test(text)) return { kind: "blocked", reason: RESOLVE_WITH_OPEN_QUESTION };
    if (RECOMMENDED_COMMAND.test(text)) return planRecommendedAnswer(input.question);
  }
  if (input.allowCustomAnswer === false) {
    return { kind: "blocked", reason: "Choose an option above to answer this question." };
  }
  if (hasOtherContext) {
    return {
      kind: "blocked",
      reason:
        "An answer carries text, images and files. Remove the other context, or dismiss the question to send it as a message.",
    };
  }
  if (hasFiles && !input.supportsQuestionAttachments) {
    return { kind: "blocked", reason: "Update this server to send files with question answers." };
  }
  return { kind: "reply", text, images: draft.images, files: draft.files };
}

/** Only one recommended option on a single-select question can answer for the person. */
function planRecommendedAnswer(question: RecommendationQuestionLike | null): QuestionChatReply {
  const recommended = question?.options.filter(isRecommendedOption) ?? [];
  const [option] = recommended;
  if (question?.multiSelect === true || recommended.length !== 1 || !option) {
    return { kind: "blocked", reason: NO_SINGLE_RECOMMENDED_OPTION };
  }
  return { kind: "recommended", optionValue: option.value ?? option.label };
}
