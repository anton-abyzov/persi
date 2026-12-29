import {
  ProviderDriverKind,
  ProviderInstanceId,
  ServerConfigProviderStatusesPatchedPayload,
  type ServerProvider,
} from "@specweave-studio/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { applyProviderStatusesPatch, providerStatusesPatch } from "./providerStatusPatch.ts";

const skill = (name: string) => ({ name, path: `/skills/${name}/SKILL.md`, enabled: true });
const skills = Array.from({ length: 400 }, (_, index) => skill(`skill-${index}`));
const provider = (id: string, fields: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(id),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-24T21:00:00.000Z",
  models: [],
  slashCommands: [{ name: "help" }],
  skills,
  workspaceSnapshots: [
    { cwd: "/work", checkedAt: "2026-12-24T20:00:00.000Z", slashCommands: [], skills },
  ],
  ...fields,
});

const wire = Schema.toCodecJson(ServerConfigProviderStatusesPatchedPayload);
/** What a client that holds `sent` has after the server moves to `next`. */
function sendPatch(sent: readonly ServerProvider[], next: readonly ServerProvider[]) {
  const patch = providerStatusesPatch(sent, { providers: next })!;
  const frame = JSON.stringify(Schema.encodeSync(wire)(patch));
  const received = Schema.decodeUnknownSync(wire)(JSON.parse(frame));
  return { bytes: frame.length, ...applyProviderStatusesPatch(sent, received) };
}

describe("provider status patches", () => {
  const sent = [provider("claude"), provider("codex"), provider("gemini")];

  it("sends a moved check time without the catalogs, and leaves the other providers alone", () => {
    const later = "2026-12-24T21:05:00.000Z";
    const next = [sent[0]!, { ...sent[1]!, checkedAt: later }, sent[2]!];
    const { bytes, providers } = sendPatch(sent, next);
    expect(providers).toEqual(next);
    expect(bytes).toBeLessThan(1_000);
    expect(providers[0]).toBe(sent[0]);
    expect(providers[2]).toBe(sent[2]);
    expect(providers[1]!.skills).toBe(sent[1]!.skills);
  });

  it.each([
    ["an emptied catalog", [sent[0]!, provider("codex", { skills: [], slashCommands: [] })]],
    ["a changed catalog", [sent[0]!, provider("codex", { skills: [skill("new")] })]],
    ["a dropped optional catalog", [sent[0]!, without(sent[1]!, "workspaceSnapshots")]],
    ["a field that went away", [provider("claude", { message: "Checking" }), sent[1]!]],
    ["a new provider", [...sent, provider("grok")]],
    ["a removed provider and a new order", [sent[2]!, sent[0]!]],
  ])("rebuilds the list after %s", (_, next) => {
    expect(sendPatch(sent, next).providers).toEqual(next);
    // And back again, which turns every addition into a removal.
    expect(sendPatch(next, sent).providers).toEqual(sent);
  });
});

function without(value: ServerProvider, key: "workspaceSnapshots"): ServerProvider {
  const { [key]: _dropped, ...rest } = value;
  return rest;
}
