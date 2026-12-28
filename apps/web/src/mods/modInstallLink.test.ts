import { parseModApproveRequestId } from "@specweave-studio/contracts";
import { assert, describe, it } from "vite-plus/test";

import { modApprovalOutcome } from "./modApproval";
import { modInstallCardItem, modInstallView, queueModLink } from "./modInstallLink";

const SHA = "a".repeat(64);
const OTHER = "b".repeat(64);

describe("the notice of a mod install link", () => {
  it("shows a card only for a mod saved at the link's hash", () => {
    assert.deepEqual(modInstallView({ status: "review", name: "pr-board", sha256: SHA }), {
      kind: "card",
      name: "pr-board",
      sha256: SHA,
      saved: false,
      created: false,
    });
    // Only a call that says it wrote the files has the notice take them away again.
    assert.deepInclude(
      modInstallView({ status: "review", name: "pr-board", sha256: SHA, saved: true }),
      { kind: "card", saved: true, created: false },
    );
    assert.deepInclude(
      modInstallView({
        status: "review",
        name: "pr-board",
        sha256: SHA,
        saved: true,
        created: true,
      }),
      { kind: "card", saved: true, created: true },
    );
    for (const view of [
      modInstallView({ status: "discarded", name: "pr-board", removed: true }),
      modInstallView({ status: "discarded", name: "pr-board", removed: false }),
      modInstallView({ status: "approved", name: "pr-board", sha256: SHA }),
      modInstallView({ status: "refused", message: "Nothing was saved." }),
      modInstallView({ status: "starter", name: "quota-gauge", hidden: false }),
      modInstallView({ status: "starter", name: "quota-gauge", hidden: true }),
    ]) {
      assert.equal(view.kind, "message");
    }
  });

  it("says what became of a declined mod: removed, or still pending", () => {
    const of = (removed: boolean) =>
      modInstallView({ status: "discarded", name: "pr-board", removed });
    assert.deepInclude(of(true), {
      tone: "info",
      text: "Its files were removed from your mods folder again.",
    });
    // Kept because a person approved it, turned it off or changed it: nothing
    // is claimed about a state only the machine knows.
    const kept = of(false);
    assert.deepInclude(kept, {
      tone: "info",
      title: "pr-board was kept",
      text: "Its files were left in your mods folder. Check its status in Settings > Mods.",
    });
    if (kept.kind === "message") {
      assert.notMatch(`${kept.title} ${kept.text}`, /not installed|pending|does not run/u);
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

  it("queues the same mod at the same hash once, and no more than the limit", () => {
    const link = { machine: "m1", slug: "pr-board", sha256: SHA, id: 1 };
    const queue = queueModLink([], link, 3);
    assert.deepEqual(queue, [link]);
    assert.strictEqual(queueModLink(queue, { ...link, id: 2 }, 3), queue);
    // Another hash, another mod and another machine are other links.
    const more = [
      { ...link, sha256: OTHER, id: 3 },
      { ...link, slug: "headroom", id: 4 },
      { ...link, machine: "m2", id: 5 },
    ].reduce((held, next) => queueModLink(held, next, 3), queue);
    assert.deepEqual(
      more.map((item) => item.id),
      [1, 3, 4],
    );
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
