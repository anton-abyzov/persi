import { LIVE_AGENT_SHARE_SCREEN } from "@specweave-studio/shared/liveAgent/protocol";
import { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../i18n", () => ({
  useTx: () => (s: string, values?: Record<string, string>) =>
    s.replace(/\{(\w+)\}/g, (all, key: string) => values?.[key] ?? all),
}));
// Base UI's select needs a DOM this renderer does not have: the trigger keeps its props.
vi.mock("../ui/select", () => ({
  Select: ({ children }: { children: unknown }) => <div>{children as never}</div>,
  SelectTrigger: (props: Record<string, unknown>) => (
    <button aria-label={props["aria-label"] as string}>{props.children as never}</button>
  ),
  SelectPopup: () => null,
  SelectGroup: () => null,
  SelectGroupLabel: () => null,
  SelectItem: () => null,
}));

import { SharePicker } from "./SharePicker";
import { TalkKeys, talkKeyParts } from "./TalkShortcut";
import type { HandsBridge } from "./liveAgentBridge";

let tree: ReactTestRenderer;
beforeEach(() => {
  const events = new EventTarget();
  vi.stubGlobal("window", events);
  vi.stubGlobal("document", new EventTarget());
});
afterEach(() => {
  act(() => tree.unmount());
  vi.unstubAllGlobals();
});

const textOf = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");

describe("TalkKeys on Windows", () => {
  const render = (shortcut: string, platform?: "windows") =>
    act(() => {
      tree = create(
        <TalkKeys
          shortcut={shortcut}
          tested={null}
          unavailable={false}
          {...(platform ? { platform } : {})}
        />,
      );
    });

  it("names the keys Ctrl, Alt and Shift with no Mac glyphs", () => {
    render("Control+Alt+H", "windows");
    const keys = tree.root.findAll((node) => node.type === "kbd").map(textOf);
    expect(keys).toEqual(["Ctrl", "Alt", "H"]);
    const json = JSON.stringify(tree.toJSON());
    expect(json).not.toMatch(/[⌃⌥⌘⇧]|Option|Command|Control/);
    const picture = tree.root.find((node) => node.props.role === "img");
    expect(picture.props["aria-label"]).toBe("Ctrl + Alt + H");
    expect(json).toContain("Ctrl + Alt + H");
  });

  it("reads CmdOrCtrl as Ctrl and Super as the Windows key on a PC", () => {
    expect(talkKeyParts("CommandOrControl+Shift+Space", "windows")).toEqual([
      { label: "Ctrl", codes: ["ControlLeft", "ControlRight"] },
      { label: "Shift", codes: ["ShiftLeft", "ShiftRight"] },
      { label: "Space", codes: ["Space"] },
    ]);
    expect(talkKeyParts("Super+Return", "windows").map((part) => part.label)).toEqual([
      "Win",
      "Enter",
    ]);
  });

  it("says the same PC key names as the caps it draws", () => {
    render("Super+Return", "windows");
    const label = () => tree.root.find((node) => node.props.role === "img").props["aria-label"];
    expect(label()).toBe("Win + Enter");
    act(() => tree.unmount());
    render("Command+Control+Option+H", "windows");
    expect(tree.root.findAll((node) => node.type === "kbd").map(textOf)).toEqual([
      "Win",
      "Ctrl",
      "Alt",
      "H",
    ]);
    expect(label()).toBe("Win + Ctrl + Alt + H");
    expect(JSON.stringify(tree.toJSON())).not.toMatch(/Command|Option|Control|Super|Return/);
  });

  it("lights a key from its PC key code", () => {
    render("CommandOrControl+Shift+Space", "windows");
    act(() => {
      window.dispatchEvent(
        Object.assign(new Event("keydown"), { code: "ControlLeft", repeat: false }),
      );
    });
    const held = tree.root
      .findAll((node) => node.type === "kbd")
      .map((node) => node.props["data-held"] === true);
    expect(held).toEqual([true, false, false]);
  });

  it("keeps the Mac glyphs and names without the platform", () => {
    render("Control+Alt+H");
    const keys = tree.root.findAll((node) => node.type === "kbd").map(textOf);
    expect(keys).toEqual(["⌃Control", "⌥Option", "H"]);
    expect(tree.root.find((node) => node.props.role === "img").props["aria-label"]).toBe(
      "Control + Option + H",
    );
    expect(talkKeyParts("Control+Alt+H")).toEqual(talkKeyParts("Control+Alt+H", "macos"));
  });
});

describe("SharePicker on Windows", () => {
  const bridge = {} as HandsBridge;
  const label = () => tree.root.findByType("button").props["aria-label"];

  it("names what leaves this PC, and this Mac without the platform", () => {
    act(() => {
      tree = create(
        <SharePicker
          bridge={bridge}
          share={LIVE_AGENT_SHARE_SCREEN}
          busy={false}
          choose={() => {}}
          platform="windows"
        />,
      );
    });
    expect(label()).toBe("What leaves this PC: Whole screen");
    act(() => tree.unmount());
    act(() => {
      tree = create(
        <SharePicker
          bridge={bridge}
          share={LIVE_AGENT_SHARE_SCREEN}
          busy={false}
          choose={() => {}}
        />,
      );
    });
    expect(label()).toBe("What leaves this Mac: Whole screen");
  });

  it("never rewrites the shared app's own name", () => {
    act(() => {
      tree = create(
        <SharePicker
          bridge={{ shareableApps: vi.fn(async () => ({ ok: true, value: [] })) } as never}
          share={{ kind: "app", bundleId: "macmail.exe", name: "Mac Mail", path: "C:\\x.exe" }}
          busy={false}
          choose={() => {}}
          platform="windows"
        />,
      );
    });
    expect(label()).toBe("What leaves this PC: Only Mac Mail");
  });
});
