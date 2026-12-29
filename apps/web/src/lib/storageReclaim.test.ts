import type { StorageReclaimCategory } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import { describeStorageReclaimOffer, storageReclaimRows } from "./storageReclaim";

const empty = { heldBytes: null, safeBytes: 0, safeCount: 0, offered: [], note: null };

describe("storage reclaim offers", () => {
  it("names Git work first, and falls back to the server's sentences for a reason it does not know", () => {
    expect(
      describeStorageReclaimOffer({ reasons: ["git-work", "no-worktree"], detail: "Detail." }),
    ).toBe("Unsaved Git work · No Git worktree left");
    // A newer server's reason must never read as nothing to worry about.
    expect(
      describeStorageReclaimOffer({
        reasons: ["no-worktree", "signed-build"],
        detail: "It holds a signed build.",
      }),
    ).toBe("It holds a signed build.");
  });

  it("lists offer-only rows after the categories, and none from an older server", () => {
    const scratch: StorageReclaimCategory = { key: "scratch", available: true, ...empty };
    expect(storageReclaimRows({ categories: [scratch] }).map((row) => row.key)).toEqual([
      "scratch",
    ]);
    expect(
      storageReclaimRows({
        categories: [scratch],
        offerCategories: [{ key: "build-caches", available: true, ...empty }],
      }).map((row) => row.key),
    ).toEqual(["scratch", "build-caches"]);
  });
});
