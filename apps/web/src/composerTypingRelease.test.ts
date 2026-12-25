// @vitest-environment jsdom

import { scopedThreadKey, scopeThreadRef } from "@specweave-studio/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { COMPOSER_DRAFT_STORAGE_KEY, useComposerDraftStore } from "./composerDraftStore";
import { createTypingRelease, flushComposerTyping } from "./composerTypingRelease";

describe("typing release", () => {
  let frames: Array<() => void>;
  /** Paints the next frame: its callbacks run, then the task posted for after it. */
  const paint = () => {
    for (const frame of frames.splice(0)) frame();
  };

  beforeEach(() => {
    frames = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) => frames.push(callback));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames[id - 1] = () => {};
    });
    vi.stubGlobal("scheduler", {
      postTask: (task: () => void) => {
        task();
        return Promise.resolve();
      },
    });
  });

  afterEach(() => {
    flushComposerTyping();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reports once after the frame, for every key typed before it", () => {
    const report = vi.fn();
    const release = createTypingRelease(report);
    release.defer();
    release.defer();
    release.defer();
    expect(report).not.toHaveBeenCalled();
    paint();
    expect(report).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("reports at once when asked, and not again when the frame comes", () => {
    const report = vi.fn();
    const release = createTypingRelease(report);
    release.defer();
    expect(release.flush()).toBe(true);
    expect(report).toHaveBeenCalledTimes(1);
    paint();
    vi.runAllTimers();
    expect(report).toHaveBeenCalledTimes(1);
    expect(release.flush()).toBe(false);
  });

  it("still reports in a window that paints no frame", () => {
    const report = vi.fn();
    createTypingRelease(report).defer();
    vi.runAllTimers();
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("reports before a command key reaches any handler, and lets text and modifier keys through", () => {
    const report = vi.fn();
    const release = createTypingRelease(report);
    const seen: number[] = [];
    const handler = () => seen.push(report.mock.calls.length);
    document.body.addEventListener("keydown", handler);

    release.defer();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "b", bubbles: true }));
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
    // Shift on its way to a capital letter.
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Shift", shiftKey: true, bubbles: true }),
    );
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    document.body.removeEventListener("keydown", handler);

    expect(seen).toEqual([0, 0, 0, 1]);
  });

  it("reports every waiting editor when the draft is about to change", () => {
    const first = vi.fn();
    const second = vi.fn();
    createTypingRelease(first).defer();
    createTypingRelease(second).defer();
    flushComposerTyping();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("gives the draft what was typed before anything else changes it", () => {
    const threadRef = scopeThreadRef(EnvironmentId.make("typing"), ThreadId.make("typing"));
    const store = useComposerDraftStore.getState();
    const prompt = () =>
      useComposerDraftStore.getState().draftsByThreadKey[scopedThreadKey(threadRef)]?.prompt;
    // The editor shows "hello" and has not reported it yet.
    createTypingRelease(() => store.setPrompt(threadRef, "hello")).defer();

    // Dictation adds to the text the editor shows.
    store.setPrompt(threadRef, "hello world");
    paint();
    vi.runAllTimers();

    expect(prompt()).toBe("hello world");

    // The same for a change made around the store's actions.
    createTypingRelease(() => store.setPrompt(threadRef, "typed since")).defer();
    let seen: string | undefined;
    useComposerDraftStore.setState((state) => {
      seen = state.draftsByThreadKey[scopedThreadKey(threadRef)]?.prompt;
      return {};
    });
    expect(seen).toBe("typed since");
    store.clearComposerContent(threadRef);
  });

  it("saves what was typed when the window closes", () => {
    const threadRef = scopeThreadRef(EnvironmentId.make("typing"), ThreadId.make("closing"));
    const store = useComposerDraftStore.getState();
    createTypingRelease(() => store.setPrompt(threadRef, "typed last")).defer();

    window.dispatchEvent(new Event("beforeunload"));

    expect(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)).toContain("typed last");
    store.clearComposerContent(threadRef);
  });
});
