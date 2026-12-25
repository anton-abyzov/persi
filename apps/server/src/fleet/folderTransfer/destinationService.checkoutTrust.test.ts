// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - real folders and the production Fetch transport against a local source.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { DestinationCopies } from "./destinationService.ts";
import { SourceTransfers } from "./sourceService.ts";
import { serveSource } from "./sourceTestServer.testkit.ts";

it("keeps an untrusted source's mark on the copy record, from the client or the source, and adds none otherwise", async () => {
  const base = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copy-start-trust-")),
  );
  const source = NodePath.join(base, "source");
  NodeFS.mkdirSync(source);
  NodeFS.writeFileSync(NodePath.join(source, "note.txt"), "source version");
  const sources = new SourceTransfers(NodePath.join(base, "source-state"));
  const served = await serveSource(sources, "source-env");
  const copies = new DestinationCopies(NodePath.join(base, "destination-state"), {
    allowLoopback: true,
    pollMs: 1,
  });
  const start = async (operationId: string, untrustedCheckout?: true, sourceUntrusted?: true) => {
    const offered = await sources.offer({
      operationId,
      projectId: "source-project",
      folder: source,
      mode: "copy-only",
      destinationEnvironmentId: "destination-env",
      ...(sourceUntrusted === undefined ? {} : { untrustedCheckout: sourceUntrusted }),
    });
    const record = await copies.start({
      operationId,
      sourceUrl: served.url,
      token: offered.token,
      sourceEnvironmentId: "source-env",
      sourceProjectId: "source-project",
      sourceMachine: "Mac",
      mode: "copy-only",
      targetFolder: NodePath.join(base, `target-${operationId.slice(-1)}`),
      title: "Copy",
      ...(untrustedCheckout === undefined ? {} : { untrustedCheckout }),
    });
    await copies.waitFor(operationId);
    return { record, stored: await copies.read(operationId) };
  };
  try {
    const untrusted = await start("00000000-0000-4000-8000-000000000a01", true);
    expect(untrusted.record.untrustedCheckout).toBe(true);
    expect(untrusted.stored?.untrustedCheckout).toBe(true);
    const trusted = await start("00000000-0000-4000-8000-000000000a02");
    expect("untrustedCheckout" in trusted.record).toBe(false);
    expect("untrustedCheckout" in (trusted.stored ?? {})).toBe(false);
    // The source's own answer marks it too: a client that leaves the field out
    // still gets an untrusted copy.
    const omitted = await start("00000000-0000-4000-8000-000000000a03", undefined, true);
    expect(omitted.record.untrustedCheckout).toBe(true);
    expect(omitted.stored?.untrustedCheckout).toBe(true);
  } finally {
    await copies.close();
    await served.close();
    NodeFS.rmSync(base, { recursive: true, force: true });
  }
});
