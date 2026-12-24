import { SCREEN_SHARE_RECORD } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";
import { live, makeDevice, rig, SID } from "./screenShareSession.testkit.ts";
import { promptHtml } from "./screenShareWindows.logic.ts";

describe("Can unlock consent", () => {
  it("warns before the unchecked choice is confirmed", async () => {
    const r = rig({ control: true });
    const viewer = await live(r, await makeDevice());
    await viewer.tell(SCREEN_SHARE_RECORD.controlRequest, {});
    const html = promptHtml(r.prompts.at(-1)!);
    expect(html).toContain(".check:has(input:checked) ~ .warning");
    expect(html).toMatch(/class="warning small" role="alert">[^<]+<\/p>.*id="always"/s);
  });

  it.each(["controlGrants", "unlockGrants"])(
    "reports a failed %s save without another approval button",
    async (field) => {
      const r = rig({ control: true });
      const d = await makeDevice();
      const viewer = await live(r, d);
      await viewer.tell(SCREEN_SHARE_RECORD.controlRequest, {});
      r.file.failWhen = (stored) => JSON.stringify(stored).includes(`"${field}":[{`);
      await r.sessions.answerPrompt(SID, "always", true);
      await viewer.drain();
      expect(r.store.hasUnlockGrant(d.device.thumbprint)).toBe(false);
      expect(r.store.hasControlGrant(d.device.thumbprint)).toBe(field === "unlockGrants");
      expect(r.state.promptVisible).toBe(true);
      const html = promptHtml(r.prompts.at(-1)!);
      expect(html).toContain('role="alert"');
      expect(html).not.toContain("<button");
      await r.advance(15_000);
      expect(r.state.promptVisible).toBe(false);
    },
  );

  it.each([true, false])(
    "binds the checkbox (%s) to one authenticated control prompt",
    async (unlock) => {
      const r = rig({ control: true });
      const device = await makeDevice();
      const viewer = await live(r, device);
      await viewer.tell(SCREEN_SHARE_RECORD.controlRequest, {});
      await r.sessions.answerPrompt(SID, "always", unlock);
      await viewer.drain();
      expect(r.authReasons).toHaveLength(2);
      expect(r.authReasons[1]?.includes("and unlock")).toBe(unlock);
      expect(r.store.hasControlGrant(device.device.thumbprint)).toBe(true);
      expect(r.store.hasUnlockGrant(device.device.thumbprint)).toBe(unlock);
      expect(r.store.audit[0]?.lock?.[0]?.event).toBe(unlock ? "unlock_grant_added" : undefined);
    },
  );

  it("requires system confirmation even with a checked answer", async () => {
    const r = rig({ control: true });
    const d = await makeDevice();
    const viewer = await live(r, d);
    await viewer.tell(SCREEN_SHARE_RECORD.controlRequest, {});
    r.state.auth = async () => false;
    await r.sessions.answerPrompt(SID, "always", true);
    expect(r.store.unlockGrants).toEqual([]);
    expect(r.store.controlGrants).toEqual([]);
  });

  it("uses authentication only for enabling and records both toggles at the same instant", async () => {
    const r = rig({ control: true });
    const { device } = await makeDevice();
    const tp = device.thumbprint;
    expect(await r.sessions.setUnlockGrant(tp, true)).toBe(false);
    r.store.addControlGrant(device);
    expect(await r.sessions.setUnlockGrant(tp, true)).toBe(true);
    expect(r.store.hasUnlockGrant(tp)).toBe(true);
    expect(await r.sessions.setUnlockGrant(tp, false)).toBe(true);
    expect(r.store.hasUnlockGrant(tp)).toBe(false);
    expect(r.store.hasControlGrant(tp)).toBe(true);
    expect(r.authReasons).toHaveLength(1);
    expect(r.authReasons[0]).toContain(device.shortId);
    expect(r.store.audit.map((e) => e.lock?.[0]?.event)).toEqual([
      "unlock_grant_added",
      "unlock_grant_removed",
    ]);
  });

  it.each(["deny", "remove", "disable", "untick"])(
    "discards a late approval after %s",
    async (action) => {
      const r = rig({ control: true });
      const { device } = await makeDevice();
      const tp = device.thumbprint;
      r.store.addControlGrant(device);
      const prompt = Promise.withResolvers<boolean>();
      r.state.auth = () => prompt.promise;
      const pending = r.sessions.setUnlockGrant(tp, true);
      if (action === "remove") r.sessions.removeGrant(tp);
      if (action === "disable") await r.sessions.setEnabled(false);
      if (action === "untick") await r.sessions.setUnlockGrant(tp, false);
      prompt.resolve(action !== "deny");
      expect(await pending).toBe(false);
      expect(r.store.hasUnlockGrant(tp)).toBe(false);
    },
  );
});
