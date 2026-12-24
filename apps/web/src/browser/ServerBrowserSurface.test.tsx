// @vitest-environment jsdom
import type {
  PreviewStreamControl,
  PreviewStreamEvents,
  PreviewStreamInput,
} from "@specweave-studio/client-runtime/preview/server-browser-stream";
import { EnvironmentId } from "@specweave-studio/contracts";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface FakeSocket {
  readonly events: PreviewStreamEvents;
  readonly sent: PreviewStreamInput[];
  stopped: boolean;
}

const stream = vi.hoisted(() => ({
  sockets: [] as FakeSocket[],
  access: { wsBase: "ws://studio-host", httpBase: "http://studio-host", credentials: false },
}));

vi.mock(
  "@specweave-studio/client-runtime/preview/server-browser-stream",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    createPreviewFramePainter: () => ({ paint: () => undefined, stop: () => undefined }),
    createPreviewStreamClient: (_target: unknown, events: PreviewStreamEvents) => {
      const socket: FakeSocket = { events, sent: [], stopped: false };
      stream.sockets.push(socket);
      return {
        send: (input: PreviewStreamInput) => {
          socket.sent.push(input);
          return true;
        },
        stop: () => {
          socket.stopped = true;
        },
      };
    },
  }),
);
vi.mock("~/state/previewStream", () => ({
  usePreviewStreamAccess: () => stream.access,
  refreshPreviewStreamAccess: () => undefined,
}));
vi.mock("~/components/ui/toast", () => ({ toastManager: { add: vi.fn(), close: vi.fn() } }));
vi.mock("~/components/CommandBlock", () => ({ CommandBlock: () => null }));
vi.mock("~/components/preview/AgentBrowserCursor", () => ({ AgentCursorMark: () => null }));
vi.mock("~/components/ui/input", () => ({ Input: () => null }));
vi.mock("~/components/ui/button", () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & {
    variant?: string;
    size?: string;
  }) => <button type="button" {...props} />,
}));

import { ServerBrowserSurface } from "./ServerBrowserSurface";

const DRIVING = "You're driving. The agent waits.";
const environmentId = EnvironmentId.make("environment-1");
let size = { width: 440, height: 300 };
let resized: Array<() => void> = [];
let roots: Array<{ root: Root; host: HTMLElement }> = [];

const mount = async (tabId: string) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  roots.push({ root, host });
  await act(async () => {
    root.render(
      <ServerBrowserSurface
        environmentId={environmentId}
        threadId="thread-1"
        tabId={tabId}
        visible
      />,
    );
  });
  await resize(size.width, size.height);
  return { root, host };
};
const unmount = async (root: Root) => {
  await act(async () => root.unmount());
  roots = roots.filter((entry) => entry.root !== root);
};
/** The surface's box changes; the debounce passes. */
const resize = async (width: number, height: number) => {
  size = { width, height };
  await act(async () => {
    for (const notify of resized) notify();
    vi.advanceTimersByTime(200);
  });
};
const latest = () => stream.sockets.at(-1)!;
const control = (controller: PreviewStreamControl["controller"], canOperate = true) =>
  act(async () =>
    latest().events.onControl?.({ canOperate, controller, generation: 1, dialog: null }),
  );
/** The stream client drops its socket and opens the next one by itself. */
const dropSocket = () => act(async () => latest().events.onConnectedChange(false));
const takes = (socket = latest()) => socket.sent.filter((input) => input.type === "takeControl");
const status = (host: HTMLElement) => host.querySelector('[role="status"]')?.textContent;
const press = (host: HTMLElement, pointerType?: string) =>
  act(async () => {
    const button = host.querySelector("button")!;
    if (pointerType)
      button.dispatchEvent(
        Object.assign(new Event("pointerdown", { bubbles: true }), { pointerType }),
      );
    button.click();
  });
/** Take over an agent-owned tab and receive control. */
const drive = async (tabId: string) => {
  const mounted = await mount(tabId);
  await control("agent");
  await press(mounted.host);
  await control("you");
  return mounted;
};

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  stream.sockets.length = 0;
  size = { width: 440, height: 300 };
  resized = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly notify: () => void) {}
      observe() {
        resized.push(this.notify);
      }
      disconnect() {
        resized = resized.filter((notify) => notify !== this.notify);
      }
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ left: 0, top: 0, ...size }) as DOMRect,
  );
});
afterEach(async () => {
  for (const { root } of roots) await unmount(root);
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ServerBrowserSurface control", () => {
  it("takes control back once on each new socket while the user is driving", async () => {
    const { host } = await drive("tab-retake");
    const first = latest();
    expect(status(host)).toBe(DRIVING);

    // The surface outgrows its frame cap, which replaces the socket.
    await resize(900, 700);
    expect(first.stopped).toBe(true);
    expect(latest()).not.toBe(first);
    await control("agent");
    await control("agent");
    expect(takes()).toHaveLength(1);
    await control("you");
    expect(status(host)).toBe(DRIVING);

    // The client's own retry after a dropped socket.
    await dropSocket();
    await control("another-viewer");
    expect(takes()).toHaveLength(1);
    await control("agent");
    expect(takes()).toHaveLength(2);
  });

  it("leaves the tab with the agent after Hand back, and never takes a view-only tab", async () => {
    const { host } = await drive("tab-hand-back");
    await press(host);
    expect(latest().sent.at(-1)).toEqual({ type: "releaseControl" });
    await control("agent");
    await dropSocket();
    await control("agent");
    await resize(900, 700);
    await control("agent");
    expect(stream.sockets.flatMap((socket) => takes(socket))).toHaveLength(1);

    const viewOnly = await drive("tab-view-only");
    await dropSocket();
    await control("agent", false);
    expect(takes()).toHaveLength(1);
    expect(status(viewOnly.host)).toBe("View only");
  });

  it("gives up when someone else still drives after 5 seconds or wins the take", async () => {
    await drive("tab-other-viewer");
    await dropSocket();
    await control("another-viewer");
    vi.advanceTimersByTime(5_001);
    // The other viewer hands back much later: the tab is the agent's.
    await control("agent");
    expect(takes()).toHaveLength(1);

    await drive("tab-lost-race");
    await dropSocket();
    await control("agent");
    expect(takes()).toHaveLength(2);
    await control("another-viewer");
    await dropSocket();
    await control("agent");
    expect(takes()).toHaveLength(2);
  });

  it("keeps a Take over whose answer a reconnect overtook", async () => {
    const { host } = await mount("tab-early-resize");
    await control("agent");
    await press(host);
    await resize(900, 700);
    await control("agent");
    expect(takes()).toHaveLength(1);
  });

  it("does not take the tab from the agent when control was never asked for", async () => {
    // An unclaimed tab is handed to its viewer; the agent claims it while the socket is down.
    await mount("tab-granted");
    await control("you");
    await dropSocket();
    await control("agent");
    expect(takes()).toHaveLength(0);
  });

  it("keeps the user driving when the tab's surface is replaced within 5 seconds", async () => {
    const docked = await drive("tab-dock");
    await unmount(docked.root);
    vi.advanceTimersByTime(4_000);
    await mount("tab-dock");
    await control("agent");
    expect(takes()).toHaveLength(1);

    const closed = await drive("tab-late");
    await unmount(closed.root);
    vi.advanceTimersByTime(5_001);
    await mount("tab-late");
    await control("agent");
    expect(takes()).toHaveLength(0);
  });

  it("moves the keyboard to the page after Take over, except after a touch", async () => {
    const page = (host: HTMLElement) => host.querySelector('textarea[aria-label="Browser page"]');
    const mouse = await drive("tab-keys");
    expect(document.activeElement).toBe(page(mouse.host));
    await unmount(mouse.root);

    const touch = await mount("tab-touch");
    await control("agent");
    await press(touch.host, "touch");
    await control("you");
    expect(status(touch.host)).toBe(DRIVING);
    expect(document.activeElement).not.toBe(page(touch.host));
  });
});
