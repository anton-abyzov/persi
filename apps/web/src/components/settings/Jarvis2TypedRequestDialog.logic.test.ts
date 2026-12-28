import type { DesktopJarvis2Result } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import { runJarvis2TypedRequest } from "./Jarvis2TypedRequestDialog";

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
