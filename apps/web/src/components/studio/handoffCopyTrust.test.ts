import { describe, expect, it } from "vite-plus/test";
import type { FolderCopyOffer } from "@specweave-studio/contracts";
import { type CopyCommands, startCopy } from "../../studio/addToMachineCopy";
import { copyStartInput } from "./handoffCopyAuto";
import type { PendingCopy } from "./handoffFolderCopyPending";

const offer = {
  operationId: "00000000-0000-4000-8000-000000000a11",
  sourceEnvironmentId: "source-env",
  sourceProjectId: "source-project",
  sourceUrl: "https://source.example.ts.net",
  sourceMachine: "M4",
  token: "token",
  title: "Widgets",
  mode: "copy-only",
} as unknown as FolderCopyOffer;
const untrustedOffer = { ...offer, untrustedCheckout: true } as FolderCopyOffer;
const saved = {
  operationId: offer.operationId,
  environmentId: "destination-env",
  mode: "copy-only",
  targetFolder: "/Users/me/widgets",
  projectId: null,
} as PendingCopy;

describe("checkout trust on a relayed copy", () => {
  it("the Copy files dialog passes an untrusted source's mark, and nothing otherwise", () => {
    expect(copyStartInput(untrustedOffer, saved, ["tracked"]).untrustedCheckout).toBe(true);
    expect("untrustedCheckout" in copyStartInput(offer, saved, ["tracked"])).toBe(false);
  });

  it("Add to machine passes an untrusted source's mark, and nothing otherwise", async () => {
    const started: Array<Record<string, unknown>> = [];
    const commands = {
      start: async (request: { input: Record<string, unknown> }) => {
        started.push(request.input);
        return { _tag: "Success", value: {} };
      },
      status: async () => ({ _tag: "Success", value: { state: "previewed" } }),
    } as unknown as CopyCommands;
    const input = {
      destinationEnvironmentId: "destination-env",
      targetFolder: "/Users/me/widgets",
      selection: ["tracked"],
    } as unknown as Omit<Parameters<typeof startCopy>[1], "offer">;
    await startCopy(commands, { ...input, offer: untrustedOffer });
    await startCopy(commands, { ...input, offer });
    expect(started[0]?.untrustedCheckout).toBe(true);
    expect("untrustedCheckout" in (started[1] ?? {})).toBe(false);
  });
});
