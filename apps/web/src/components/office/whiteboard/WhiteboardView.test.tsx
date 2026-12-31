import { whiteboardRevision } from "@specweave-studio/shared/officeWhiteboard";
import { act, type ComponentProps } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { WHITEBOARD_HOST_PROPERTY, type WhiteboardFrameElement } from "./bridge";
import { whiteboardDraft, type WhiteboardSaveOutcome, WhiteboardView } from "./WhiteboardView";

it("loads the latest disk revision when it arrived while the frame was starting", () => {
  const frame = {} as WhiteboardFrameElement;
  const view = (text: string) => <WhiteboardView name="Sketch" text={text} mode="light" />;
  const latest = JSON.stringify({ type: "excalidraw", elements: [], appState: { gridSize: 20 } });
  let renderer!: ReactTestRenderer;
  vi.stubGlobal("window", new EventTarget());
  try {
    act(() => {
      renderer = create(view(""), {
        createNodeMock: (node) => (node.type === "iframe" ? frame : null),
      });
    });
    act(() => renderer.update(view(latest)));
    const load = vi.fn();
    act(() =>
      frame[WHITEBOARD_HOST_PROPERTY]!.onReady({
        load,
        setTheme: vi.fn(),
        setViewOnly: vi.fn(),
        serialize: vi.fn(),
        exportPng: vi.fn(),
        exportSvg: vi.fn(),
        focus: vi.fn(),
        key: vi.fn(),
      }),
    );
    expect(load).toHaveBeenCalledExactlyOnceWith(latest);
  } finally {
    act(() => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});

describe("whiteboard drawings", () => {
  const board = (id: string) =>
    JSON.stringify({ type: "excalidraw", elements: [{ id, type: "rectangle" }], appState: {} });
  const DISK = board("disk");
  const NEWER = board("newer");
  const DRAWN = board("drawn");
  const mounted = new Set<ReactTestRenderer>();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", new EventTarget());
  });
  afterEach(async () => {
    for (const renderer of mounted) await act(async () => renderer.unmount());
    mounted.clear();
    vi.unstubAllGlobals();
  });

  type ViewProps = Pick<ComponentProps<typeof WhiteboardView>, "text" | "onSave" | "draftKey">;

  /** A mounted view whose frame has started; its drawing reads as `DRAWN`. */
  function openBoard(props: ViewProps) {
    const frame = {} as WhiteboardFrameElement;
    const element = (next: ViewProps) => <WhiteboardView name="Sketch" mode="light" {...next} />;
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(element(props), {
        createNodeMock: (node) => (node.type === "iframe" ? frame : null),
      });
    });
    mounted.add(renderer);
    const host = frame[WHITEBOARD_HOST_PROPERTY]!;
    const load = vi.fn();
    act(() =>
      host.onReady({
        load,
        setTheme: vi.fn(),
        setViewOnly: vi.fn(),
        serialize: () => DRAWN,
        exportPng: vi.fn(),
        exportSvg: vi.fn(),
        focus: vi.fn(),
        key: vi.fn(),
      }),
    );
    return {
      host,
      load,
      draw: () => act(() => host.onEdit()),
      changeOnDisk: (text: string) => act(() => renderer.update(element({ ...props, text }))),
      conflicts: () =>
        renderer.root.findAll((node) => node.props["data-whiteboard-conflict"] !== undefined)
          .length,
      close: async () => {
        mounted.delete(renderer);
        await act(async () => renderer.unmount());
      },
    };
  }

  const refusedSave = () =>
    vi.fn(
      async (_contents: string, _expected: string): Promise<WhiteboardSaveOutcome> => "conflict",
    );

  /** Leaves `DRAWN` as the file's kept draft: closed before autosave, and that save refused. */
  async function leaveDraft(draftKey: string) {
    const onSave = refusedSave();
    const editor = openBoard({ text: DISK, onSave, draftKey });
    editor.draw();
    await editor.close();
    expect(onSave).toHaveBeenCalledExactlyOnceWith(DRAWN, whiteboardRevision(DISK));
    expect(whiteboardDraft(draftKey)?.contents).toBe(DRAWN);
  }

  it("survive a view-only open, which neither shows nor drops them", async () => {
    await leaveDraft("host:view-only");
    const viewer = openBoard({ text: DISK, draftKey: "host:view-only" });
    expect(viewer.host.text).toBe(DISK);
    await viewer.close();
    expect(whiteboardDraft("host:view-only")?.contents).toBe(DRAWN);
  });

  it("come back under the conflict banner when the file moved on meanwhile", async () => {
    await leaveDraft("host:moved");
    const editor = openBoard({ text: NEWER, onSave: refusedSave(), draftKey: "host:moved" });
    expect(editor.host.text).toBe(DRAWN);
    expect(editor.conflicts()).toBe(1);
  });

  it("are not replaced by a change on disk, which raises the banner instead", async () => {
    const onSave = refusedSave();
    const editor = openBoard({ text: DISK, onSave, draftKey: "host:changed" });
    editor.draw();
    editor.changeOnDisk(NEWER);
    expect(editor.load).not.toHaveBeenCalled();
    expect(editor.conflicts()).toBe(1);
    await editor.close();
    expect(onSave).not.toHaveBeenCalled();
    expect(whiteboardDraft("host:changed")?.contents).toBe(DRAWN);
  });

  it("stay and ask when the file breaks on disk, even with nothing unsaved", () => {
    const editor = openBoard({ text: DISK, onSave: refusedSave() });
    editor.changeOnDisk("{ broken");
    expect(editor.load).not.toHaveBeenCalled();
    expect(editor.conflicts()).toBe(1);
  });
});
