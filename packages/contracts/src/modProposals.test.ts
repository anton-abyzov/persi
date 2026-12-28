import { assert, describe, it } from "vite-plus/test";

import { isPersonOnlyQuestionCard } from "./cardAnswerProvenance.ts";
import { modApproveRequestId, parseModApproveRequestId } from "./modProposals.ts";
import { isSameMod } from "./mods.ts";

const SHA = "a".repeat(64);

describe("mod approval card ids", () => {
  it("keeps a machine mod's id as it was", () => {
    const id = modApproveRequestId("usage-pane", SHA, "n1");
    assert.equal(id, `mod-approve:usage-pane:${SHA}:n1`);
    assert.deepEqual(parseModApproveRequestId(id), { name: "usage-pane", sha256: SHA });
  });

  it("carries the project of a project mod, whatever characters its id holds", () => {
    for (const projectId of ["project:atlas", "a/b c:é✓", "p.x:y:z", "0"]) {
      const id = modApproveRequestId("usage-pane", SHA, "n1", projectId);
      assert.match(id, /^mod-approve:usage-pane:[a-f0-9]{64}:n1:p\.[A-Za-z0-9_-]+$/u, projectId);
      assert.deepEqual(parseModApproveRequestId(id), {
        name: "usage-pane",
        sha256: SHA,
        projectId,
      });
      assert.deepEqual(parseModApproveRequestId(`update-reopen:${id}`)?.projectId, projectId);
      // Still a card only a person answers.
      assert.isTrue(isPersonOnlyQuestionCard(id));
    }
  });

  it("is not a card when the project part is anything but the one spelling written", () => {
    const base = `mod-approve:usage-pane:${SHA}:n1`;
    for (const tail of [":", ":p.", ":project", ":p.****", ":p.YQ==", ":p.YQ:extra", ":P.YQ"]) {
      assert.isNull(parseModApproveRequestId(`${base}${tail}`), tail);
    }
    // "YR" decodes to the same byte as "YQ" in a lenient decoder; only "YQ" is written.
    assert.deepEqual(parseModApproveRequestId(`${base}:p.YQ`)?.projectId, "a");
    assert.isNull(parseModApproveRequestId(`${base}:p.YR`));
  });
});

describe("mod identity", () => {
  it("matches a mod by name and origin project together", () => {
    const machine = { name: "pane" };
    const shared = { name: "pane", project: { id: "p" } };
    assert.isTrue(isSameMod(machine, { name: "pane" }));
    assert.isFalse(isSameMod(machine, { name: "pane", projectId: "p" }));
    assert.isTrue(isSameMod(shared, { name: "pane", projectId: "p" }));
    assert.isFalse(isSameMod(shared, { name: "pane" }));
    assert.isFalse(isSameMod(shared, { name: "pane", projectId: "q" }));
  });
});
