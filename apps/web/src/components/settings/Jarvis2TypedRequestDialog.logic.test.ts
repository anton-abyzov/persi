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
    if (outcome.kind === "error") expect(outcome.text).toMatch(/^Classic Persi Jarvis is running/);
    const thrown = fakeBridge(new Error("boom"));
    expect((await runJarvis2TypedRequest(thrown.bridge, "Open Notes")).kind).toBe("error");
  });
});

describe("refused turns and new desktop error codes", () => {
  it("returns a refused, denied or stopped outcome as a refusal, not a reply", async () => {
    for (const status of ["denied_approval", "planner_error", "blocked_lock", "halted_takeover", "busy"]) {
      const f = fakeBridge({ ok: true, value: { status, replyText: "" } });
      const outcome = await runJarvis2TypedRequest(f.bridge, "Delete the file");
      expect(outcome.kind).toBe("refused");
    }
    const priced = fakeBridge({
      ok: true,
      value: { status: "planner_error", replyText: "Persi Jarvis did not call OpenAI API: no reviewed price." },
    });
    expect(await runJarvis2TypedRequest(priced.bridge, "Open Notes")).toEqual({
      kind: "refused",
      text: "Persi Jarvis did not call OpenAI API: no reviewed price.",
    });
    const done = fakeBridge({ ok: true, value: { status: "completed_planned", replyText: "Opened." } });
    expect(await runJarvis2TypedRequest(done.bridge, "Open Notes")).toEqual({ kind: "reply", text: "Opened." });
  });

  it("explains each new desktop code in plain words, never the raw code", async () => {
    const codes: Record<string, RegExp> = {
      forbidden: /Persi window/,
      approve_on_native_panel: /panel at the top of the screen/,
      consent_required: /Approve who receives/,
      locked: /Unlock this Mac/,
      remote_control: /controls this Mac/,
      remote_view: /viewing this Mac/,
      showing_remote: /screen is still open/,
      jarvis2_turn_in_progress: /Another typed request is still running/,
      local_base_url_not_local: /not on this Mac or your local network/,
      unpriced_model: /no reviewed price/,
    };
    for (const [error, words] of Object.entries(codes)) {
      const outcome = await runJarvis2TypedRequest(fakeBridge({ ok: false, error }).bridge, "Open Notes");
      expect(outcome.kind).toBe("error");
      if (outcome.kind === "error") {
        expect(outcome.text).toMatch(words);
        expect(outcome.text).not.toContain(error);
      }
    }
    const withReason = fakeBridge({
      ok: false,
      error: "unpriced_model",
      refusedReason: "Persi Jarvis did not call OpenRouter: it has no reviewed price for the model \"x\".",
    });
    const outcome = await runJarvis2TypedRequest(withReason.bridge, "Open Notes");
    if (outcome.kind === "error") expect(outcome.text).toContain('for the model "x"');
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
