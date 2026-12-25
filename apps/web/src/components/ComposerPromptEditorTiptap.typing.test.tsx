// @vitest-environment jsdom
import type { Editor } from "@tiptap/core";
import { act, createRef, useCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { flushComposerTyping } from "~/composerTypingRelease";

import { EMPTY_COMPOSER_CONTEXT_RECORDS } from "./composerContextPresentation";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

/** What each thread's composer was told, in order. */
let told: Array<[thread: string, value: string]>;
/** For each report, whether it was of typing the composer heard of as it was typed. */
let typedEarlier: boolean[];
let root: Root;
let container: HTMLElement;
const noSkills: never[] = [];

/** The composer of one thread: a new `onChange` per thread, as the chat composer hands over. */
function Composer({ thread, value }: { thread: string; value: string }) {
  const onChange = useCallback(
    (
      next: string,
      _cursor: number,
      _expandedCursor: number,
      _adjacentToMention: boolean,
      _contextIds: string[],
      earlier: boolean,
    ) => {
      told.push([thread, next]);
      typedEarlier.push(earlier);
    },
    [thread],
  );
  return (
    <ComposerPromptEditorTiptap
      value={value}
      cursor={value.length}
      contextRecords={EMPTY_COMPOSER_CONTEXT_RECORDS}
      skills={noSkills}
      disabled={false}
      placeholder=""
      onChange={onChange}
      onPaste={noPaste}
      editorRef={editorRef}
    />
  );
}
const noPaste = () => {};
const editorRef = createRef<ComposerPromptEditorHandle>();

const show = (thread: string, value: string) =>
  act(async () => root.render(<Composer thread={thread} value={value} />));
const editor = () =>
  (container.querySelector("[data-testid=composer-editor]") as unknown as { editor: Editor })
    .editor;
/** A key that inserts text: the editor holds it and reports it after the next frame. */
const type = (text: string) => {
  const { view, state } = editor();
  view.dispatch(state.tr.insertText(text));
};

beforeEach(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  // No frame is painted in these tests: typing stays unreported until something asks.
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  told = [];
  typedEarlier = [];
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await show("a", "hello");
});

afterEach(async () => {
  await act(async () => root.unmount());
  flushComposerTyping();
  container.remove();
  vi.unstubAllGlobals();
});

describe("typing the composer has not been told of yet", () => {
  it("goes to the thread it was typed in when another thread takes the editor", async () => {
    type(" there");
    expect(told).toEqual([]);

    // The other thread's draft reads the same as this one did before the typing.
    await show("b", "hello");

    expect(told).toEqual([["a", "hello there"]]);
    expect(editor().getText()).toBe("hello");
  });

  it("is reported when the editor goes away", async () => {
    type("!");
    await act(async () => root.render(null));
    expect(told).toEqual([["a", "hello!"]]);
  });

  it("is marked when reported, so the owner keeps a prompt it has set since", () => {
    type(" there");
    flushComposerTyping();
    // A paste was never told as it happened.
    const { view, state } = editor();
    view.dispatch(state.tr.insertText("!").setMeta("uiEvent", "paste"));

    expect(told).toEqual([
      ["a", "hello there"],
      ["a", "hello there!"],
    ]);
    expect(typedEarlier).toEqual([true, false]);
  });

  it("is reported before the owner's value replaces it", async () => {
    type(" there");
    // The owner shows an empty prompt for a while (an approval takes the composer).
    await show("a", "");
    expect(told).toEqual([["a", "hello there"]]);
    expect(editor().getText()).toBe("");
  });
});
