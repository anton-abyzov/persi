// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - disposable made-up secrets on loopback only.
/**
 * What a source serves once the approval for a copy's secrets is gone: nothing, in
 * clear or sealed, whatever step the copy had reached. The secrets and keys here are
 * made up for each run. A withdrawal is placed inside a request by the two seams every
 * read passes: the home folder lookup just before the file is opened, and the
 * sent-secrets ledger just before the answer.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { it as effectIt } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import { attempt, sourceStatus } from "../FolderCopyHandoff.ts";
import { newReceivingKey, unseal } from "../fileTransfer/seal.ts";
import { DestinationCopies, type DestinationRecord } from "./destinationService.ts";
import { readJson } from "./durable.ts";
import { write } from "./folderFixture.testkit.ts";
import { noSecretsPeer, stageSealedSecrets, type SealedSecretsSource } from "./sealedSecrets.ts";
import { handleSourceRequest } from "./sourceRoutes.ts";
import { SourceTransfers, type SourceOperationRecord } from "./sourceService.ts";
import { serveSource } from "./sourceTestServer.testkit.ts";
import type { TransferRefusal } from "./transferAuthority.ts";
import { SEALED_SECRET_CONTENT_TYPE } from "./wire.ts";

/** Runs once, while a copy's record is being saved: just before the write, or just after it. */
const saving = vi.hoisted(() => ({
  before: null as (() => Promise<unknown>) | null,
  after: null as (() => Promise<unknown>) | null,
}));
vi.mock("./durable.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./durable.ts")>();
  const once = async (step: "before" | "after") => {
    const run = saving[step];
    saving[step] = null;
    await run?.();
  };
  return {
    ...original,
    writeJson: async (...args: Parameters<typeof original.writeJson>) => {
      if (!args[0].endsWith("operation.json")) return original.writeJson(...args);
      await once("before");
      await original.writeJson(...args);
      await once("after");
    },
  };
});

const SOURCE = "env-source";
const DESTINATION = "env-destination";
const FILES = [".env", "apps/.env", "services/api/.env"];
const canaries = new Map(
  FILES.map((path) => [path, `SWC_CANARY_${NodeCrypto.randomBytes(12).toString("hex")}`]),
);

let base: string;
let folder: string;
let transfers: SourceTransfers;
let served: Awaited<ReturnType<typeof serveSource>>;
/** Runs once, inside the next request for a secret, just before its file is opened. */
let duringRead: (() => void) | null = null;
let authority: () => Promise<TransferRefusal | null> = async () => null;

beforeAll(async () => {
  base = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "swc-withdraw-")));
  folder = NodePath.join(base, "project");
  write(NodePath.join(folder, "README.md"), "# Project\n");
  for (const [path, value] of canaries) write(NodePath.join(folder, path), `TOKEN=${value}\n`);
  transfers = new SourceTransfers(NodePath.join(base, "source-state"), {
    authority: () => authority(),
    home: () => {
      const run = duringRead;
      duringRead = null;
      run?.();
      return base;
    },
  });
  served = await serveSource(transfers, SOURCE);
}, 60_000);

afterAll(async () => {
  await served?.close();
  if (base) NodeFS.rmSync(base, { recursive: true, force: true });
});

beforeEach(() => {
  duringRead = null;
  saving.before = null;
  saving.after = null;
  authority = async () => null;
});

async function offer(source = transfers) {
  const operationId = NodeCrypto.randomUUID();
  const { token } = await source.offer({
    operationId,
    projectId: "project-source",
    folder,
    mode: "copy-only",
    destinationEnvironmentId: DESTINATION,
  });
  await vi.waitFor(async () => expect((await source.read(operationId))?.state).toBe("scanned"), {
    timeout: 20_000,
  });
  const ask = async (method: "GET" | "POST", action: string, body: unknown = {}) => {
    const answer = await handleSourceRequest(source, SOURCE, {
      method,
      path: `/${operationId}/${action}`,
      authorization: `Bearer ${token}`,
      body: async () => new TextEncoder().encode(JSON.stringify(body)),
    });
    return { ...answer, text: Buffer.from(answer.body).toString("utf8") };
  };
  return { operationId, token, ask, pull: (path: string) => ask("POST", "secret", { path }) };
}

const approve = (operationId: string, paths: ReadonlyArray<string>, sealTo?: string) =>
  transfers.approveSecrets({
    operationId,
    paths,
    destinationLabel: "M3",
    ...(sealTo === undefined ? {} : { sealTo }),
  });

/** Refused, with neither the value nor ciphertext of it in the answer. */
const expectNothingSent = (
  answer: { readonly status: number; readonly contentType: string; readonly text: string },
  status = 403,
) => {
  for (const value of canaries.values()) expect(answer.text).not.toContain(value);
  expect(answer.contentType).toBe("application/json");
  expect(answer.status).toBe(status);
};

describe("a source whose secrets approval is withdrawn", () => {
  it("sends nothing when it is withdrawn while the file is being read", async () => {
    const copy = await offer();
    await approve(copy.operationId, FILES, newReceivingKey().publicKey);
    let withdrawn: Promise<unknown> = Promise.resolve();
    duringRead = () => {
      withdrawn = approve(copy.operationId, []);
    };
    expectNothingSent(await copy.pull(".env"));
    await withdrawn;
    // Refused before the ledger says it left.
    const sent = await transfers.sentSecrets.list(DESTINATION);
    expect(sent.filter((entry) => entry.operationId === copy.operationId)).toEqual([]);
    expectNothingSent(await copy.pull(".env"));
  });

  it("sends nothing when it is withdrawn just before the answer", async () => {
    const copy = await offer();
    await approve(copy.operationId, FILES, newReceivingKey().publicKey);
    const record = transfers.sentSecrets.record.bind(transfers.sentSecrets);
    const spy = vi.spyOn(transfers.sentSecrets, "record").mockImplementationOnce(async (entry) => {
      await record(entry);
      await approve(copy.operationId, []);
    });
    expectNothingSent(await copy.pull(".env"));
    expect(spy).toHaveBeenCalledOnce();
    spy.mockRestore();
  });

  it("sends nothing when it is withdrawn before the first secret", async () => {
    const copy = await offer();
    await approve(copy.operationId, FILES, newReceivingKey().publicKey);
    await approve(copy.operationId, []);
    expect(JSON.parse((await copy.ask("GET", "secrets")).text)).toEqual({ files: [] });
    for (const path of FILES) expectNothingSent(await copy.pull(path));
  });

  it("sends the first secret sealed and nothing after a withdrawal between two", async () => {
    const copy = await offer();
    const key = newReceivingKey();
    await approve(copy.operationId, FILES, key.publicKey);
    const first = await copy.pull(".env");
    expect(first.contentType).toBe(SEALED_SECRET_CONTENT_TYPE);
    expect(first.text).not.toContain(canaries.get(".env"));
    expect(unseal(first.text, key).toString("utf8")).toBe(`TOKEN=${canaries.get(".env")}\n`);
    await approve(copy.operationId, []);
    expectNothingSent(await copy.pull("apps/.env"));
    expectNothingSent(await copy.pull(".env"));
  });

  it("does not send a file read under a sealed approval once another replaced it", async () => {
    for (const replacement of [undefined, newReceivingKey().publicKey]) {
      const copy = await offer();
      await approve(copy.operationId, FILES, newReceivingKey().publicKey);
      let replaced: Promise<unknown> = Promise.resolve();
      duringRead = () => {
        replaced = approve(copy.operationId, FILES, replacement);
      };
      expectNothingSent(await copy.pull(".env"));
      await replaced;
    }
  });

  it("sends nothing when the copy is cancelled while the file is being read", async () => {
    const copy = await offer();
    await approve(copy.operationId, FILES, newReceivingKey().publicKey);
    let cancelled: Promise<unknown> = Promise.resolve();
    duringRead = () => {
      cancelled = transfers.cancel(copy.operationId, "Stopped here.");
    };
    expectNothingSent(await copy.pull(".env"), 409);
    await cancelled;
  });

  it("sends nothing when this machine's own decision turns or cannot be read meanwhile", async () => {
    const copy = await offer();
    await approve(copy.operationId, FILES, newReceivingKey().publicKey);
    authority = async () => ({ status: 401, code: "unauthorized" });
    expectNothingSent(await copy.pull(".env"), 401);
    authority = async () => {
      throw new Error("The device list cannot be read.");
    };
    expectNothingSent(await copy.pull(".env"), 500);
    authority = async () => null;
    expect((await copy.pull(".env")).contentType).toBe(SEALED_SECRET_CONTENT_TYPE);
  });
});

describe("an approval that arrives after a withdrawal", () => {
  /** The copy service's half of the sealed path, over the real source. */
  const source: SealedSecretsSource = {
    copyDestination: () => Effect.succeed(DESTINATION),
    copySecrets: (input) =>
      attempt(() => transfers.approveSecrets(input)).pipe(Effect.map(sourceStatus)),
    copySecretsSealedTo: (input, sealTo, ticket) =>
      attempt(() => transfers.approveSecrets({ ...input, sealTo, ticket })).pipe(
        Effect.map(sourceStatus),
      ),
  };

  const stage = (
    peer: Parameters<typeof stageSealedSecrets>[1],
    input: Parameters<typeof stageSealedSecrets>[2],
  ) => Effect.suspend(() => stageSealedSecrets(source, peer, input, transfers.secretsTicket()));

  effectIt.effect("stages nothing when the destination's key comes back after the withdrawal", () =>
    Effect.gen(function* () {
      const copy = yield* Effect.promise(() => offer());
      const asked = yield* Deferred.make<void>();
      const key = yield* Deferred.make<string>();
      const peer = {
        ...noSecretsPeer,
        receivingKey: () =>
          Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(key))),
      };
      const input = { operationId: copy.operationId, destinationLabel: "M3" };
      const late = yield* stage(peer, { ...input, paths: FILES }).pipe(
        Effect.exit,
        Effect.forkChild,
      );
      yield* Deferred.await(asked);
      yield* stage(peer, { ...input, paths: [] });
      yield* Deferred.succeed(key, newReceivingKey().publicKey);
      const exit = yield* Fiber.join(late);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.stringify(exit)).toContain("changed while");
      const stored = yield* Effect.promise(() => transfers.read(copy.operationId));
      expect(stored?.secrets).toBeNull();
      for (const path of FILES) expectNothingSent(yield* Effect.promise(() => copy.pull(path)));
      // Ticked again afterwards, it is a new approval and goes sealed.
      yield* stage(peer, { ...input, paths: FILES });
      const again = yield* Effect.promise(() => copy.pull(".env"));
      expect(again.contentType).toBe(SEALED_SECRET_CONTENT_TYPE);
    }),
  );

  it("does not bring back a file a later request left out", async () => {
    const copy = await offer();
    // Listed after the scan, so the first request waits on the disk while the second lands.
    write(NodePath.join(folder, "late/.env"), "TOKEN=made-up-late\n");
    const { publicKey } = newReceivingKey();
    const [older, newer] = await Promise.allSettled([
      approve(copy.operationId, [".env", "late/.env"], publicKey),
      approve(copy.operationId, ["apps/.env"], publicKey),
    ]);
    expect(newer.status).toBe("fulfilled");
    expect(older.status).toBe("rejected");
    expectNothingSent(await copy.pull(".env"));
    expectNothingSent(await copy.pull("late/.env"));
  });

  it("keeps a withdrawal made while the service stops", async () => {
    const state = NodePath.join(base, "closing-state");
    const first = new SourceTransfers(state, { home: () => base });
    const copy = await offer(first);
    const input = { operationId: copy.operationId, destinationLabel: "M3" };
    await first.approveSecrets({ ...input, paths: FILES, sealTo: newReceivingKey().publicKey });
    await first.close();
    // Started again, it stops while the withdrawal is still reading the copy's record.
    const second = new SourceTransfers(state, { home: () => base });
    const withdrawn = second.approveSecrets({ ...input, paths: [] });
    await second.close();
    // The process may end here, before anyone waited for the withdrawal itself.
    const saved = JSON.parse(
      NodeFS.readFileSync(
        NodePath.join(state, "folder-sources", copy.operationId, "operation.json"),
        "utf8",
      ),
    ) as SourceOperationRecord;
    expect(saved.secrets).toBeNull();
    expect((await withdrawn).secrets).toBeNull();
  });

  /** A copy whose approval is on disk, and the service started again with nothing loaded. */
  async function restarted(name: string, hooks: ConstructorParameters<typeof SourceTransfers>[1]) {
    const state = NodePath.join(base, name);
    const first = new SourceTransfers(state, { home: () => base });
    const copy = await offer(first);
    const input = { operationId: copy.operationId, destinationLabel: "M3" };
    const { publicKey } = newReceivingKey();
    await first.approveSecrets({ ...input, paths: FILES, sealTo: publicKey });
    await first.close();
    return {
      ...copy,
      input,
      publicKey,
      service: new SourceTransfers(state, { home: () => base, ...hooks }),
      onDisk: () =>
        JSON.parse(
          NodeFS.readFileSync(
            NodePath.join(state, "folder-sources", copy.operationId, "operation.json"),
            "utf8",
          ),
        ) as SourceOperationRecord,
    };
  }

  it("keeps a cancel made while the service stops", async () => {
    const copy = await restarted("closing-cancel", {});
    const cancelled = copy.service.cancel(copy.operationId, "Stopped here.");
    await copy.service.close();
    expect(copy.onDisk().state).toBe("cancelled");
    expect(copy.onDisk().grant.revokedAt).not.toBeNull();
    await cancelled;
  });

  it("takes the secrets back at once for a cancel that cannot finish before the service stops", async () => {
    let finish: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const asked = Promise.withResolvers<void>();
    const copy = await restarted("closing-held-cancel", {
      release: async () => {
        asked.resolve();
        await held;
      },
    });
    // A moving copy's cancel gives its coordinator back first, which hangs here.
    const loaded = await copy.service.read(copy.operationId);
    Object.assign(loaded!, { mode: "copy-and-move" });
    const cancelled = copy.service.cancel(copy.operationId, "Stopped here.");
    await asked.promise;
    const answer = await handleSourceRequest(copy.service, SOURCE, {
      method: "POST",
      path: `/${copy.operationId}/secret`,
      authorization: `Bearer ${copy.token}`,
      body: async () => new TextEncoder().encode(JSON.stringify({ path: ".env" })),
    });
    expectNothingSent({ ...answer, text: Buffer.from(answer.body).toString("utf8") });
    await copy.service.close();
    expect(copy.onDisk().secrets).toBeNull();
    finish();
    expect((await cancelled).state).toBe("cancelled");
  });

  /** A moving copy whose cancels each wait in the coordinator hand-back until let go. */
  async function movingCopy(name: string) {
    const holds: Array<PromiseWithResolvers<void>> = [];
    let arrived = Promise.withResolvers<void>();
    const copy = await restarted(name, {
      release: () => {
        const hold = Promise.withResolvers<void>();
        holds.push(hold);
        arrived.resolve();
        return hold.promise;
      },
    });
    Object.assign((await copy.service.read(copy.operationId))!, { mode: "copy-and-move" });
    return {
      ...copy,
      cancel: () => copy.service.cancel(copy.operationId, "Stopped here."),
      /** The next hand-back that started. */
      held: async () => {
        await arrived.promise;
        arrived = Promise.withResolvers<void>();
        return holds.at(-1)!;
      },
      pull: async () => {
        const answer = await handleSourceRequest(copy.service, SOURCE, {
          method: "POST",
          path: `/${copy.operationId}/secret`,
          authorization: `Bearer ${copy.token}`,
          body: async () => new TextEncoder().encode(JSON.stringify({ path: ".env" })),
        });
        return { ...answer, text: Buffer.from(answer.body).toString("utf8") };
      },
    };
  }

  it("drops an approval whose write is running when a cancel is asked for, also at shutdown", async () => {
    for (const name of ["widened", "new-key"]) {
      const copy = await movingCopy(`cancel-${name}`);
      const { input, service } = copy;
      const keep = name === "widened";
      if (keep) await service.approveSecrets({ ...input, paths: [".env"], sealTo: copy.publicKey });
      else await service.approveSecrets({ ...input, paths: [] });
      let cancelled: Promise<unknown> = Promise.resolve();
      saving.after = async () => {
        // The new list is on disk, and not served yet.
        expect(copy.onDisk().secrets?.files).toHaveLength(FILES.length);
        cancelled = copy.cancel();
        await copy.held();
      };
      await expect(
        service.approveSecrets({ ...input, paths: FILES, sealTo: copy.publicKey }),
      ).rejects.toThrow("changed while");
      expectNothingSent(await copy.pull());
      await service.close();
      expect(copy.onDisk().secrets).toBeNull();
      void cancelled;
    }
  });

  it("accepts no approval while a cancel waits, and brings none back when it fails", async () => {
    const copy = await movingCopy("cancel-fails");
    const cancelled = copy.cancel();
    const hold = await copy.held();
    await expect(
      copy.service.approveSecrets({ ...copy.input, paths: FILES, sealTo: copy.publicKey }),
    ).rejects.toThrow("being stopped");
    hold.reject(new Error("The coordinator did not answer."));
    await expect(cancelled).rejects.toThrow("did not answer");
    expectNothingSent(await copy.pull());
    expect(copy.onDisk().secrets).toBeNull();
    await copy.service.close();
  });

  it("stays stopped for a second cancel when the first one fails", async () => {
    const copy = await movingCopy("cancel-twice");
    const first = copy.cancel();
    const hold = await copy.held();
    const second = copy.cancel();
    hold.reject(new Error("The coordinator did not answer."));
    await expect(first).rejects.toThrow("did not answer");
    const next = await copy.held();
    expectNothingSent(await copy.pull());
    await expect(
      copy.service.approveSecrets({ ...copy.input, paths: FILES, sealTo: copy.publicKey }),
    ).rejects.toThrow("being stopped");
    next.resolve();
    expect((await second).state).toBe("cancelled");
    await copy.service.close();
    expect(copy.onDisk().secrets).toBeNull();
  });

  it("refuses a cancel that arrives once the service has stopped", async () => {
    const copy = await restarted("cancel-after-close", {});
    await copy.service.close();
    await expect(copy.service.cancel(copy.operationId, "Late.")).rejects.toThrow("stopped");
  });

  it("keeps a file a newer list left out while the service stops", async () => {
    const release = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const copy = await restarted("closing-narrowed", {
      release: () => {
        asked.resolve();
        return release.promise;
      },
    });
    // The stop begins while only another copy is loaded, and waits for its cancel.
    const other = await offer(copy.service);
    // Its measuring is saved, so the next save is the narrowed list's.
    await copy.service.checkScan(other.operationId);
    Object.assign((await copy.service.read(other.operationId))!, { mode: "copy-and-move" });
    const cancelled = copy.service.cancel(other.operationId, "Stopped here.");
    await asked.promise;
    let closed = false;
    const closing = copy.service.close().then(() => {
      closed = true;
    });
    let closedBeforeSaved: boolean | null = null;
    saving.before = async () => {
      release.resolve();
      await cancelled;
      // Lets a stop that does not wait for this save finish first.
      await new Promise((resolve) => setImmediate(resolve));
      closedBeforeSaved = closed;
    };
    await expect(
      copy.service.approveSecrets({ ...copy.input, paths: [".env"], sealTo: copy.publicKey }),
    ).rejects.toThrow("stopped");
    await closing;
    expect(closedBeforeSaved).toBe(false);
    expect(copy.onDisk().secrets?.files.map((file) => file.path)).toEqual([".env"]);
  });

  it("serves nothing from an approval that could not be saved", async () => {
    const copy = await offer();
    const file = NodePath.join(
      base,
      "source-state",
      "folder-sources",
      copy.operationId,
      "operation.json",
    );
    NodeFS.rmSync(file);
    NodeFS.mkdirSync(NodePath.join(file, "blocked"), { recursive: true });
    const whileSaving = vi.fn(async () => expectNothingSent(await copy.pull(".env")));
    saving.before = whileSaving;
    await expect(approve(copy.operationId, FILES, newReceivingKey().publicKey)).rejects.toThrow();
    expect(whileSaving).toHaveBeenCalledOnce();
    expectNothingSent(await copy.pull(".env"));
    // The next save of this copy does not write the failed approval either.
    NodeFS.rmSync(file, { recursive: true });
    await approve(copy.operationId, []);
    expect((await readJson<SourceOperationRecord>(file))?.secrets).toBeNull();
  });

  it("serves an approval only once it is on disk, and never one withdrawn during its write", async () => {
    const copy = await offer();
    const file = NodePath.join(
      base,
      "source-state",
      "folder-sources",
      copy.operationId,
      "operation.json",
    );
    const onDisk = () =>
      (JSON.parse(NodeFS.readFileSync(file, "utf8")) as SourceOperationRecord).secrets ?? null;
    const key = newReceivingKey().publicKey;
    const whileSaving = vi.fn(async () => {
      expect(onDisk()).toBeNull();
      expectNothingSent(await copy.pull(".env"));
    });
    saving.before = whileSaving;
    await approve(copy.operationId, FILES, key);
    expect(whileSaving).toHaveBeenCalledOnce();
    expect(onDisk()?.files).toHaveLength(FILES.length);
    expect((await copy.pull(".env")).contentType).toBe(SEALED_SECRET_CONTENT_TYPE);
    await approve(copy.operationId, []);

    // Its write is done but it is not served yet when the withdrawal arrives.
    let withdrawn: Promise<unknown> = Promise.resolve();
    saving.after = async () => {
      expect(onDisk()?.files).toHaveLength(FILES.length);
      withdrawn = approve(copy.operationId, []);
    };
    await expect(approve(copy.operationId, FILES, key)).rejects.toThrow("changed while");
    // Taken off the disk by the refused approval itself, before the withdrawal's own save.
    expect(onDisk()).toBeNull();
    await withdrawn;
    expect(onDisk()).toBeNull();
    for (const path of FILES) expectNothingSent(await copy.pull(path));
  });

  it("stops a file the newer list leaves out, also when that list cannot be saved", async () => {
    const copy = await offer();
    const key = newReceivingKey().publicKey;
    await approve(copy.operationId, FILES, key);
    const file = NodePath.join(
      base,
      "source-state",
      "folder-sources",
      copy.operationId,
      "operation.json",
    );
    NodeFS.rmSync(file);
    NodeFS.mkdirSync(NodePath.join(file, "blocked"), { recursive: true });
    await expect(approve(copy.operationId, [".env"], key)).rejects.toThrow();
    expectNothingSent(await copy.pull("apps/.env"));
    expect((await copy.pull(".env")).contentType).toBe(SEALED_SECRET_CONTENT_TYPE);
  });
});

describe("the destination of a copy whose secrets approval is withdrawn", () => {
  /** A real destination over loopback; every answer to a secret request is kept. */
  async function begin(name: string, onSecret: (request: number) => Response | null = () => null) {
    const operationId = NodeCrypto.randomUUID();
    const { token } = await transfers.offer({
      operationId,
      projectId: "project-source",
      folder,
      mode: "copy-only",
      destinationEnvironmentId: DESTINATION,
    });
    const answers: Array<{ status: number; contentType: string; text: string }> = [];
    let requests = 0;
    let onSleep: () => Promise<unknown> = async () => undefined;
    const copies = new DestinationCopies(NodePath.join(base, name), {
      allowLoopback: true,
      sleep: () => onSleep().then(() => undefined),
      pollMs: 20,
      home: () => base,
      fetch: async (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (!url.endsWith("/secret")) return fetch(input, init);
        const stand = onSecret(++requests);
        if (stand) return stand;
        const response = await fetch(input, init);
        answers.push({
          status: response.status,
          contentType: response.headers.get("content-type") ?? "",
          text: await response.clone().text(),
        });
        return response;
      },
    });
    const target = NodePath.join(base, `${name}-target`);
    await copies.start({
      operationId,
      sourceUrl: served.url,
      token,
      sourceEnvironmentId: SOURCE,
      sourceProjectId: "project-source",
      sourceMachine: "M4MAX",
      mode: "copy-only",
      targetFolder: target,
      title: "Project",
    });
    const until = async (...states: Array<string>): Promise<DestinationRecord> => {
      await vi.waitFor(
        async () => {
          await copies.waitFor(operationId);
          expect(states).toContain((await copies.read(operationId))?.state);
        },
        { timeout: 30_000 },
      );
      return (await copies.read(operationId))!;
    };
    expect((await until("previewed", "failed")).error).toBeNull();
    await approve(operationId, FILES, await copies.secretsKey(operationId, SOURCE));
    return {
      operationId,
      copies,
      target,
      answers,
      until,
      whileWaiting: (run: () => Promise<unknown>) => {
        onSleep = run;
      },
      arrived: () => FILES.filter((path) => NodeFS.existsSync(NodePath.join(target, path))),
    };
  }

  const expectRefused = (record: DestinationRecord, files: number) => {
    expect(record.state).toBe("failed");
    expect(record.committed).toBe(false);
    expect(record.error?.code).toBe("refused");
    expect(record.error?.message).toContain(
      `${files} secret ${files === 1 ? "file" : "files"} approved for this copy`,
    );
    expect(record.error?.message).toContain("no longer offered by M4MAX");
  };

  it("ends refused when the approval goes between two secrets, and Retry brings none", async () => {
    const copy = await begin("between", (request) => {
      // The second file's request is already on its way when the approval goes.
      if (request === 2)
        duringRead = () => {
          void approve(copy.operationId, []);
        };
      return null;
    });
    await copy.copies.approve(copy.operationId, { expectedSecrets: FILES });
    expectRefused(await copy.until("applied", "failed"), 2);
    expect(copy.arrived()).toEqual([".env"]);
    expect(copy.answers.map((answer) => answer.status)).toEqual([200, 403]);
    expect(copy.answers[0]!.contentType).toContain(SEALED_SECRET_CONTENT_TYPE);
    for (const answer of copy.answers)
      for (const value of canaries.values()) expect(answer.text).not.toContain(value);

    await copy.copies.retry(copy.operationId);
    expectRefused(await copy.until("applied", "failed"), 2);
    expect(copy.arrived()).toEqual([".env"]);
    expect(copy.answers).toHaveLength(2);
    await copy.copies.close();
  });

  it("ends refused when the approval goes while a failed request waits to be sent again", async () => {
    const copy = await begin("retrying", (request) =>
      request === 1 ? new Response("", { status: 503 }) : null,
    );
    copy.whileWaiting(() => approve(copy.operationId, []));
    await copy.copies.approve(copy.operationId, { expectedSecrets: FILES });
    expectRefused(await copy.until("applied", "failed"), 3);
    expect(copy.arrived()).toEqual([]);
    expect(copy.answers).toHaveLength(1);
    expectNothingSent(copy.answers[0]!);
    await copy.copies.close();
  });

  it("counts every file the copy was approved with, not only those still offered", async () => {
    const copy = await begin("narrowed");
    await approve(
      copy.operationId,
      [".env"],
      await copy.copies.secretsKey(copy.operationId, SOURCE),
    );
    duringRead = () => {
      void approve(copy.operationId, []);
    };
    await copy.copies.approve(copy.operationId, { expectedSecrets: FILES });
    expectRefused(await copy.until("applied", "failed"), 3);
    expect(copy.arrived()).toEqual([]);
    for (const answer of copy.answers) expectNothingSent(answer);
    await copy.copies.close();
  });

  it("ends refused when the copy is approved after the withdrawal", async () => {
    const copy = await begin("late");
    await approve(copy.operationId, []);
    await copy.copies.approve(copy.operationId, { expectedSecrets: FILES });
    expectRefused(await copy.until("applied", "failed"), 3);
    expect(copy.arrived()).toEqual([]);
    expect(copy.answers).toEqual([]);
    await copy.copies.close();
  });
});
