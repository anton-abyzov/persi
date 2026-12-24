// @effect-diagnostics nodeBuiltinImport:off -- A pair of streams stands in for the socket.
/**
 * 2018: the windows program only draws and passes clicks back. A banner counts for the service
 * only while the one it last asked for is ready, and the program ends with its connection.
 */
import * as NodeStream from "node:stream";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { ScreenShareWindowHandlers } from "../ScreenShareWindows.ts";
import { DesktopLineReader } from "./desktopSocket.ts";
import type { Fields } from "./linkFields.ts";
import { runWindowsProgram } from "./screenShareWindowsProgram.logic.ts";

const SID = "0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9";
const view = { label: "Work laptop", shortId: "Q4MX", startedAt: 0 };
const settled = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));

describe("the windows program", () => {
  let service: NodeStream.Duplex;
  let heard: Array<Fields>;
  let calls: Array<string>;
  let quits: number;
  let canShow: boolean;
  let waits: Array<(ready: boolean) => void>;
  let handlers: ScreenShareWindowHandlers;
  let finish: () => void;

  const tell = async (message: unknown) => {
    service.write(`${JSON.stringify(message)}\n`);
    await settled();
  };

  beforeEach(async () => {
    const [near, far] = NodeStream.duplexPair();
    service = far;
    heard = [];
    calls = [];
    quits = 0;
    canShow = true;
    waits = [];
    const reader = new DesktopLineReader();
    far.on("data", (chunk: Buffer) => reader.push(chunk, (value) => heard.push(value)));
    far.on("error", () => undefined);
    finish = runWindowsProgram({
      stream: near,
      windows: (given) => {
        handlers = given;
        return {
          showPrompt: () => calls.push("prompt"),
          hidePrompt: () => calls.push("prompt gone"),
          showBanner: () => {
            calls.push("banner");
            return canShow;
          },
          hideBanner: () => calls.push("banner gone"),
          whenReady: () => new Promise((resolve) => waits.push(resolve)),
          dispose: () => calls.push("dispose"),
        };
      },
      quit: () => {
        quits += 1;
      },
    });
    await settled();
  });
  afterEach(() => finish());

  it("says who it is, shows a prompt and passes the click back", async () => {
    await tell({ t: "prompt", view: { ...view, sid: SID, stage: "ask", expiresAt: 1 } });
    handlers.answer(SID, "always", true);
    handlers.stop();
    await settled();
    expect(calls).toEqual(["prompt"]);
    expect(heard).toEqual([
      { t: "hello", v: 1, role: "windows" },
      { t: "answer", sid: SID, answer: "always", unlock: true },
      { t: "stop" },
    ]);
  });

  it("reports only the banner last asked for as ready, and never a lost one", async () => {
    await tell({ t: "banner", id: 1, displays: 1, view });
    await tell({ t: "banner", id: 2, displays: 1, view: { ...view, controlling: true } });
    for (const ready of waits.splice(0)) ready(true);
    await settled();
    expect(heard.slice(1)).toEqual([{ t: "banner_ready", id: 2 }]);

    await tell({ t: "banner", id: 3, displays: 1, view });
    handlers.bannerLost();
    handlers.bannerLost();
    for (const ready of waits.splice(0)) ready(true);
    await settled();
    expect(heard.slice(2)).toEqual([{ t: "banner_lost", id: 3 }]);

    canShow = false;
    await tell({ t: "banner", id: 4, displays: 1, view });
    expect(heard.slice(3)).toEqual([{ t: "banner_lost", id: 4 }]);
  });

  it.each([
    ["the service goes away", () => service.end()],
    ["the service says something it cannot", () => service.write('{"t":"run","file":"x"}\n')],
  ])("takes its windows down and quits when %s", async (_name, end) => {
    end();
    await settled();
    expect(calls).toEqual(["dispose"]);
    expect(quits).toBe(1);
  });
});
