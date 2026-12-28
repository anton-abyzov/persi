import type { DesktopJarvis2Result } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import { cancelJarvis2PendingAction, runJarvis2TypedRequest } from "./Jarvis2TypedRequestDialog";

function fakeBridge(result: DesktopJarvis2Result | Error) {
  const sent: string[] = [];
  return {
    sent,
    bridge: {
      runTurn: async (transcript: string) => {
        sent.push(transcript);
        if (result instanceof Error) throw result;
        return result;
      },
    },
  };
}

describe("runJarvis2TypedRequest", () => {
  it("sends the typed text through runTurn, the spoken-turn handler", async () => {
    const f = fakeBridge({ ok: true, value: { replyText: "Opened Calculator." } });
    expect(await runJarvis2TypedRequest(f.bridge, "  Open Calculator  ")).toEqual({
      kind: "reply",
      text: "Opened Calculator.",
    });
    expect(f.sent).toEqual(["Open Calculator"]);
  });

  it("sends nothing for empty text", async () => {
    const f = fakeBridge({ ok: true, value: {} });
    expect(await runJarvis2TypedRequest(f.bridge, "   ")).toEqual({ kind: "empty" });
    expect(f.sent).toEqual([]);
  });

  it("shows the gate refusals in plain words", async () => {
    const off = fakeBridge({ ok: false, error: "jarvis2_preview_disabled" });
    expect((await runJarvis2TypedRequest(off.bridge, "Open Notes")).kind).toBe("error");
    const legacy = fakeBridge({ ok: false, error: "old_jarvis_running" });
    const outcome = await runJarvis2TypedRequest(legacy.bridge, "Open Notes");
    expect(outcome).toMatchObject({ kind: "error" });
    if (outcome.kind === "error") expect(outcome.text).toMatch(/Persi Jarvis is running/);
    const thrown = fakeBridge(new Error("boom"));
    expect((await runJarvis2TypedRequest(thrown.bridge, "Open Notes")).kind).toBe("error");
  });
});

describe("cancelJarvis2PendingAction", () => {
  it("only ever sends a cancel and reports whether it went through", async () => {
    const calls: Array<[string, boolean]> = [];
    const ok = {
      approveAction: async (id: string, approved: boolean) => {
        calls.push([id, approved]);
        return { ok: true as const, value: {} };
      },
    };
    expect(await cancelJarvis2PendingAction(ok, "a1")).toBe(true);
    expect(calls).toEqual([["a1", false]]);
    const refused = {
      approveAction: async () => ({ ok: false as const, error: "approval_not_found" }),
    };
    expect(await cancelJarvis2PendingAction(refused, "a1")).toBe(false);
    const thrown = {
      approveAction: async (): Promise<DesktopJarvis2Result> => {
        throw new Error("ipc gone");
      },
    };
    expect(await cancelJarvis2PendingAction(thrown, "a1")).toBe(false);
  });
});
