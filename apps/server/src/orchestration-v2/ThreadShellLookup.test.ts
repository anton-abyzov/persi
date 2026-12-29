import type { OrchestrationV2ThreadShell } from "@specweave-studio/contracts";
import { ThreadId } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { lookUpThreadShell } from "./ThreadShellLookup.ts";

const threadId = ThreadId.make("thread-1");
const shell = (deletedAt: unknown, archivedAt: unknown = null) =>
  ({ id: threadId, deletedAt, archivedAt }) as unknown as OrchestrationV2ThreadShell;
const look = (found: OrchestrationV2ThreadShell | null, record: boolean) =>
  Effect.runPromise(
    lookUpThreadShell({
      threadId,
      getThreadShell: () => Effect.succeed(found),
      hasThreadRecord: () => Effect.succeed(record),
    }),
  );

describe("lookUpThreadShell", () => {
  it("finds an archived thread the live list leaves out", async () => {
    const archived = shell(null, "2026-12-01T00:00:00.000Z");
    expect(await look(archived, true)).toEqual({ status: "found", shell: archived });
  });

  it("tells a deleted thread from one this machine never had", async () => {
    expect(await look(null, true)).toEqual({ status: "deleted" });
    expect(await look(shell("2026-12-01T00:00:00.000Z"), true)).toEqual({ status: "deleted" });
    expect(await look(null, false)).toEqual({ status: "missing" });
  });
});
