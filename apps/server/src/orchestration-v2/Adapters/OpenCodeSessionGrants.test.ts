import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeOpenCodeSessionGrants } from "./OpenCodeSessionGrants.ts";

describe("OpenCode 1.x session grants", () => {
  it("covers only the root session it was given in", () => {
    const grants = makeOpenCodeSessionGrants(() => Effect.void);
    grants.grant("ses_old", { permission: "bash", always: ["npm *"] });
    assert.isTrue(grants.covers("ses_old", { permission: "bash", patterns: ["npm test"] }));
    // A session that replaces a lowered one starts without the old grants.
    assert.isFalse(grants.covers("ses_new", { permission: "bash", patterns: ["npm test"] }));
  });

  it("covers a request only when every pattern matches a grant of its permission", () => {
    const grants = makeOpenCodeSessionGrants(() => Effect.void);
    grants.grant("root", { permission: "bash", always: ["npm *", "git status"] });
    assert.isTrue(
      grants.covers("root", { permission: "bash", patterns: ["npm test", "git status"] }),
    );
    assert.isFalse(grants.covers("root", { permission: "bash", patterns: ["npm test", "ls"] }));
    assert.isFalse(grants.covers("root", { permission: "edit", patterns: ["npm test"] }));
    assert.isFalse(grants.covers("root", { permission: "bash", patterns: [] }));
  });
});
