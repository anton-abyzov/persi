import { parseModApproveRequestId } from "@specweave-studio/contracts";
import { assert, describe, it } from "vite-plus/test";

import { modApprovalOutcome } from "./modApproval";
import { modInstallCardItem, modInstallView } from "./modInstallLink";

const SHA = "a".repeat(64);
const OTHER = "b".repeat(64);

describe("the notice of a mod install link", () => {
  it("shows a card only for a mod saved at the link's hash", () => {
    assert.deepEqual(modInstallView({ status: "review", name: "pr-board", sha256: SHA }), {
      kind: "card",
      name: "pr-board",
      sha256: SHA,
    });
    for (const view of [
      modInstallView({ status: "approved", name: "pr-board", sha256: SHA }),
      modInstallView({ status: "refused", message: "Nothing was saved." }),
      modInstallView({ status: "starter", name: "quota-gauge", hidden: false }),
      modInstallView({ status: "starter", name: "quota-gauge", hidden: true }),
    ]) {
      assert.equal(view.kind, "message");
    }
  });

  it("asks before another mod of the name is replaced, with both hashes", () => {
    assert.deepEqual(
      modInstallView({ status: "replace", name: "pr-board", sha256: SHA, existingSha256: OTHER }),
      { kind: "replace", name: "pr-board", sha256: SHA, existingSha256: OTHER },
    );
  });

  it("says a refusal in the machine's own words, and sends a starter to Settings", () => {
    const refused = modInstallView({ status: "refused", message: "Nothing was saved." });
    assert.deepInclude(refused, { tone: "error", text: "Nothing was saved." });
    assert.notProperty(refused, "showInSettings");
    for (const hidden of [false, true]) {
      assert.deepInclude(modInstallView({ status: "starter", name: "quota-gauge", hidden }), {
        tone: "info",
        showInSettings: "quota-gauge",
      });
    }
  });

  it("builds a card for exactly the mod and the hash, and for no project", () => {
    const item = modInstallCardItem({ name: "pr-board", sha256: SHA }, "link-r1", null);
    assert.deepEqual(parseModApproveRequestId(item.requestId), { name: "pr-board", sha256: SHA });
    assert.equal(modApprovalOutcome(item), "waiting");
    assert.isUndefined(item.threadId);
  });

  it("reads an answer the way a thread's card does", () => {
    const mod = { name: "pr-board", sha256: SHA };
    assert.equal(modApprovalOutcome(modInstallCardItem(mod, "link-r1", "approved")), "approved");
    assert.equal(modApprovalOutcome(modInstallCardItem(mod, "link-r1", "declined")), "declined");
  });
});
