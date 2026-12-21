import { describe, expect, it } from "vite-plus/test";

import type { ComposerImageAttachment, ComposerThreadDraftState } from "./composerDraftStore";
import { imageContextReference } from "./lib/composerContextRecords";
import { formatInlineContextReference } from "./lib/composerContextReferences";
import {
  NO_SINGLE_RECOMMENDED_OPTION,
  planQuestionChatReply,
  RESOLVE_WITH_OPEN_QUESTION,
} from "./questionChatReply";

const image: ComposerImageAttachment = {
  type: "image",
  id: "image-1",
  name: "screenshot.png",
  mimeType: "image/png",
  sizeBytes: 70,
  previewUrl: "blob:screenshot",
  file: new File(["png"], "screenshot.png", { type: "image/png" }),
};

function draft(overrides: Partial<ComposerThreadDraftState>): ComposerThreadDraftState {
  return {
    prompt: "",
    images: [],
    files: [],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    modelSelectionByProvider: {},
    activeProvider: null,
    runtimeMode: null,
    interactionMode: null,
    ...overrides,
  };
}

const plan = (value: ComposerThreadDraftState | null, allowCustomAnswer?: boolean) =>
  planQuestionChatReply({
    draft: value,
    allowCustomAnswer,
    supportsQuestionAttachments: true,
    question: null,
  });

describe("planQuestionChatReply", () => {
  it("lets the picked option answer when the composer is empty", () => {
    expect(plan(null)).toEqual({ kind: "none" });
    expect(plan(draft({ prompt: "   " }))).toEqual({ kind: "none" });
  });

  it("answers with the typed text and every attached file", () => {
    const chip = formatInlineContextReference(imageContextReference(image));
    expect(plan(draft({ prompt: `Use this layout ${chip} `, images: [image] }))).toEqual({
      kind: "reply",
      text: "Use this layout",
      images: [image],
      files: [],
    });
  });

  it("answers with files alone", () => {
    expect(plan(draft({ images: [image] }))).toMatchObject({ kind: "reply", text: "" });
  });

  it("explains what stops a reply instead of dropping it", () => {
    expect(plan(draft({ prompt: "Tall" }), false)).toEqual({
      kind: "blocked",
      reason: "Choose an option above to answer this question.",
    });
    expect(
      planQuestionChatReply({
        draft: draft({ images: [image] }),
        allowCustomAnswer: true,
        supportsQuestionAttachments: false,
        question: null,
      }),
    ).toMatchObject({ kind: "blocked", reason: expect.stringContaining("Update this server") });
    expect(
      plan(
        draft({
          prompt: "See the output",
          terminalContexts: [{} as ComposerThreadDraftState["terminalContexts"][number]],
        }),
      ),
    ).toMatchObject({ kind: "blocked", reason: expect.stringContaining("dismiss the question") });
  });
});

describe("planQuestionChatReply commands", () => {
  const single = {
    options: [{ label: "Tall" }, { label: "Wide", value: "wide", recommended: true }],
  };
  const ask = (
    prompt: string,
    question: Parameters<typeof planQuestionChatReply>[0]["question"],
    allowCustomAnswer?: boolean,
  ) =>
    planQuestionChatReply({
      draft: draft({ prompt }),
      allowCustomAnswer,
      supportsQuestionAttachments: true,
      question,
    });

  it("answers /recommended with the option marked recommended", () => {
    expect(ask("/recommended", single)).toEqual({ kind: "recommended", optionValue: "wide" });
  });

  it("reads a (Recommended) label suffix, the $ form and any case", () => {
    const suffixed = { options: [{ label: "Tall (Recommended)" }, { label: "Wide" }] };
    expect(ask("  $Recommended ", suffixed)).toEqual({
      kind: "recommended",
      optionValue: "Tall (Recommended)",
    });
    expect(ask("/RECOMMENDED", suffixed)).toMatchObject({ kind: "recommended" });
  });

  it("answers /recommended even when typed answers are off", () => {
    expect(ask("/recommended", single, false)).toMatchObject({ kind: "recommended" });
  });

  it("blocks /recommended without exactly one recommended single-select option", () => {
    const blocked = { kind: "blocked", reason: NO_SINGLE_RECOMMENDED_OPTION };
    expect(ask("/recommended", { options: [{ label: "Tall" }, { label: "Wide" }] })).toEqual(
      blocked,
    );
    expect(
      ask("/recommended", {
        options: [{ label: "Tall", recommended: true }, { label: "Wide (Recommended)" }],
      }),
    ).toEqual(blocked);
    expect(ask("/recommended", { ...single, multiSelect: true })).toEqual(blocked);
    expect(ask("/recommended", null)).toEqual(blocked);
  });

  it("makes every caller name the active question", () => {
    // @ts-expect-error A caller that leaves out the question would block `/recommended` forever.
    planQuestionChatReply({
      draft: null,
      allowCustomAnswer: true,
      supportsQuestionAttachments: true,
    });
  });

  it("blocks /resolve while the card is open", () => {
    const blocked = { kind: "blocked", reason: RESOLVE_WITH_OPEN_QUESTION };
    expect(ask("/resolve", single)).toEqual(blocked);
    expect(ask("$Resolve", single, false)).toEqual(blocked);
  });

  it("leaves other text as an ordinary answer", () => {
    expect(ask("Wide please", single)).toMatchObject({ kind: "reply", text: "Wide please" });
    expect(ask("/recommended now", single)).toMatchObject({
      kind: "reply",
      text: "/recommended now",
    });
    expect(ask("/resolve later", single)).toMatchObject({ kind: "reply" });
  });
});
