import { describe, expect, it, vi } from "vite-plus/test";

import { AccountChild } from "./AccountChild.ts";
import type { ChildMessage, HubMessage } from "./hubProtocol.ts";

function harness() {
  let receive: (raw: unknown) => void = () => undefined;
  let disconnect: () => void = () => undefined;
  const sent: Array<ChildMessage> = [];
  const own = {
    show: vi.fn(async () => undefined),
    hide: vi.fn(),
    publish: vi.fn(),
    openLink: vi.fn(),
    signOut: vi.fn(),
    holdIdle: vi.fn(async () => true),
    releaseIdle: vi.fn(),
    quit: vi.fn(),
    exit: vi.fn(),
  };
  const child = new AccountChild({
    pipe: {
      send: (message) => void sent.push(message),
      onMessage: (listener) => (receive = listener),
      onDisconnect: (listener) => (disconnect = listener),
    },
    own,
    hardExitMs: 1,
  });
  return {
    child,
    own,
    sent,
    receive: (message: HubMessage) => receive(message),
    disconnect: () => disconnect(),
  };
}

describe("AccountChild", () => {
  it("says a window is shown only when it is", async () => {
    const { own, sent, receive } = harness();
    receive({ _tag: "show", placement: null });
    await vi.waitFor(() => expect(sent).toEqual([{ _tag: "shown" }]));
    own.show.mockRejectedValueOnce(new Error("no window"));
    receive({ _tag: "show", placement: null });
    await Promise.resolve();
    expect(sent).toHaveLength(1);
  });

  it("matches answers to requests, and gives up on all of them when the hub goes away", async () => {
    const { child, own, sent, receive, disconnect } = harness();
    const added = child.request({ _tag: "add" });
    const removed = child.request({ _tag: "remove", accountId: "b" });
    const [, second] = sent.flatMap((message) =>
      message._tag === "request" ? [message.request] : [],
    );
    receive({ _tag: "response", request: second!, response: { _tag: "done" } });
    expect(await removed).toEqual({ _tag: "done" });
    disconnect();
    expect(await added).toBeNull();
    expect(own.quit).toHaveBeenCalledOnce();
    // A quit that hangs still ends: nothing may outlive the main account's process.
    await vi.waitFor(() => expect(own.exit).toHaveBeenCalledOnce());
    expect(await child.request({ _tag: "add" })).toBeNull();
  });

  it("asks the hub to quit every account only for a quit the person asked for", () => {
    const { child, sent, receive } = harness();
    // A failed start, a signal: this account ends, the others run on.
    expect(child.quitThroughHub(true)).toBe(false);
    expect(sent).toEqual([]);
    expect(child.quitThroughHub(false)).toBe(true);
    expect(sent).toEqual([{ _tag: "request", request: 1, body: { _tag: "quit-all" } }]);
    // The hub's own stop then ends this process without asking again.
    receive({ _tag: "stop" });
    expect(child.quitThroughHub(false)).toBe(false);
    expect(sent).toHaveLength(1);
  });
});
