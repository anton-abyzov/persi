// @effect-diagnostics nodeBuiltinImport:off - isolated destination filesystem.
import * as Fs from "node:fs/promises";
import * as Path from "node:path";
import * as OS from "node:os";
import * as Crypto from "node:crypto";
import { beforeEach, afterEach, it, expect } from "vite-plus/test";
import { CHUNK_BYTES, inboxFolder } from "./files.ts";
import {
  ResumableIncoming,
  walkFolder,
  hashText,
  BulkOffers,
  type BulkAnswer,
} from "./bulkFiles.ts";
let root: string;
beforeEach(async () => {
  root = await Fs.realpath(await Fs.mkdtemp(Path.join(OS.tmpdir(), "bulk-")));
});
afterEach(async () => {
  await Fs.rm(root, { recursive: true, force: true });
});
const scope = () => ({
  roots: [root],
  stateDir: Path.join(root, "state"),
  baseDir: Path.join(root, "state"),
  canChoose: true,
  owner: "one",
});
it("resumes only the contiguous prefix after an interrupted out-of-order write", async () => {
  const final = Path.join(root, "asset");
  const data = Buffer.alloc(CHUNK_BYTES * 2 + 5, 3);
  const digest = Crypto.createHash("sha256").update(data).digest("hex");
  const open = () => ResumableIncoming.open(final, "job", data.length, 10, digest);
  const first = await open();
  await first.write(2, data.subarray(CHUNK_BYTES * 2));
  await first.write(0, data.subarray(0, CHUNK_BYTES));
  await first.close();
  expect(await Fs.readdir(root)).toHaveLength(2);
  const sidecar = Path.join(
    root,
    (await Fs.readdir(root)).find((name) => name.endsWith(".json"))!,
  );
  const record = JSON.parse(await Fs.readFile(sidecar, "utf8"));
  await Fs.writeFile(sidecar, JSON.stringify({ ...record, dev: record.dev + 1 }));
  const second = await open();
  expect(second.next).toBe(1);
  await second.write(1, data.subarray(CHUNK_BYTES, 2 * CHUNK_BYTES));
  await second.write(2, data.subarray(2 * CHUNK_BYTES));
  await second.finish(digest);
  expect((await Fs.readFile(final)).equals(data)).toBe(true);
  expect(await Fs.readdir(root)).toEqual(["asset"]);
});
it("rejects a changed digest and preserves a competing destination", async () => {
  const final = Path.join(root, "asset");
  const open = () => ResumableIncoming.open(final, "job", 3, 1, hashText("xyz"));
  const first = await open();
  await first.write(0, Buffer.from("abc"));
  await expect(first.finish(hashText("xyz"))).rejects.toThrow(/SHA-256/);
  expect(await Fs.readdir(root)).toEqual([]);
  const second = await open();
  await second.write(0, Buffer.from("xyz"));
  await Fs.writeFile(final, "keep");
  await expect(second.finish(hashText("xyz"))).rejects.toThrow();
  expect(await Fs.readFile(final, "utf8")).toBe("keep");
  expect(await Fs.readdir(root)).toEqual(["asset"]);
});
it("starts over on source change and abandons only its own partial", async () => {
  const final = Path.join(root, "asset");
  const first = await ResumableIncoming.open(final, "job", 3, 1, hashText("abc"));
  await first.write(0, Buffer.from("abc"));
  await first.close();
  const second = await ResumableIncoming.open(final, "job", 3, 2, hashText("xyz"));
  expect(second.next).toBe(0);
  await second.close(true);
  expect(await Fs.readdir(root)).toEqual([]);
});
it("lists large files without allocating them and skips protected entries", async () => {
  await Fs.mkdir(Path.join(root, ".git"));
  await Fs.writeFile(Path.join(root, ".env"), "synthetic");
  await Fs.symlink(root, Path.join(root, "link"), "dir");
  const file = Path.join(root, "large");
  await Fs.writeFile(file, "");
  await Fs.truncate(file, 2 ** 32 + 7);
  const tree = await walkFolder(scope(), root);
  expect(tree.entries.filter((e) => e.kind === "skip")).toHaveLength(3);
  expect(tree.entries.find((e) => e.kind === "file")?.size).toBe(2 ** 32 + 7);
});
it("binds sessions to their machine and current roots", async () => {
  const offers = new BulkOffers();
  const id = hashText("job");
  await offers.call(scope(), { id, action: "scan", path: root });
  for (const input of [
    { ...scope(), owner: "other" },
    { ...scope(), roots: [] },
  ])
    await expect(offers.call(input, { id, action: "list", offset: 0 })).resolves.toEqual({
      expired: true,
    });
});
it("refuses protected destinations before creating parent directories", async () => {
  const offers = new BulkOffers();
  await expect(
    offers.call(scope(), {
      action: "destination",
      id: hashText("job"),
      name: "file",
      path: Path.join(root, ".docker", "config.json"),
    }),
  ).rejects.toThrow(/Protected/);
  expect(await Fs.readdir(root)).toEqual([]);
});
it("cleans up a rejected staged file", async () => {
  const data = '{"client_secret":"synthetic"}';
  const staged = await ResumableIncoming.open(
    Path.join(root, "file"),
    "job",
    data.length,
    1,
    hashText(data),
  );
  await staged.write(0, Buffer.from(data));
  await expect(staged.finish(hashText(data))).rejects.toThrow();
  expect(await Fs.readdir(root)).toEqual([]);
});
it("releases an in-flight receive so its staging file can be reopened", async () => {
  const offers = new BulkOffers();
  const id = hashText("closing"),
    digest = hashText("abc");
  const destination = {
    id,
    action: "destination" as const,
    path: Path.join(root, "out"),
    name: "out",
    folder: true,
  };
  const receive = {
    id,
    action: "receive" as const,
    entry: { kind: "file" as const, relative: "asset", size: 3, mtime: 1 },
    digest,
  };
  await offers.call(scope(), destination);
  const first = await offers.call(scope(), receive);
  expect(first.ticket).toBeTruthy();
  await offers.call(scope(), { id, action: "close" });
  const resumed = await ResumableIncoming.open(
    Path.join(destination.path, receive.entry.relative),
    scope().owner + ":" + id,
    receive.entry.size,
    receive.entry.mtime,
    digest,
  );
  expect(resumed.next).toBe(0);
  await resumed.close(true);
  expect(await Fs.readdir(destination.path)).toEqual([]);
});
const abandoning = hashText("abandoning");
async function abandon(offers: BulkOffers, granted: ReturnType<typeof scope>, path?: string) {
  const { ticket } = await offers.call(granted, {
    id: abandoning,
    action: "abandon",
    name: "asset",
    ...(path === undefined ? {} : { path }),
  });
  const answer = async () =>
    offers.call(granted, { id: abandoning, action: "status", ticket: ticket! });
  await expect
    .poll(async () => (await answer().catch((): BulkAnswer => ({}))).ticket)
    .toBeUndefined();
  return answer();
}
/** An open partial of `asset` in `dir`, with the progress file's name. */
async function leave(dir: string) {
  await Fs.mkdir(dir, { recursive: true });
  const partial = await ResumableIncoming.open(
    Path.join(dir, "asset"),
    scope().owner + ":" + abandoning,
    3,
    1,
    hashText("abc"),
  );
  const name = (await Fs.readdir(dir)).find((file) => file.endsWith(".json"))!;
  return { partial, sidecar: Path.join(dir, name) };
}
it("abandons a partial an older version left, in a chosen folder and in the inbox", async () => {
  const out = Path.join(root, "granted", "out");
  const inbox = Path.join(inboxFolder(scope().stateDir), abandoning, "source");
  for (const [dir, path] of [[out, out], [inbox]] as const) {
    const { partial, sidecar } = await leave(dir!);
    await partial.close();
    const { job: _, ...older } = JSON.parse(await Fs.readFile(sidecar, "utf8"));
    // A progress file that does not vouch for the partial keeps both.
    for (const unsure of ["{", JSON.stringify({ ...older, ino: older.ino + 1 })]) {
      await Fs.writeFile(sidecar, unsure);
      expect(await abandon(new BulkOffers(), scope(), path)).toEqual({ count: 0 });
      expect(await Fs.readdir(dir!)).toHaveLength(2);
    }
    await Fs.writeFile(sidecar, JSON.stringify(older));
    expect(await abandon(new BulkOffers(), scope(), path)).toEqual({ count: 1 });
    expect(await Fs.readdir(dir!)).toEqual([]);
  }
});
it("abandons a file still open there only while its folder is granted", async () => {
  const out = Path.join(root, "granted", "out");
  await Fs.mkdir(out, { recursive: true });
  const offers = new BulkOffers();
  const id = abandoning;
  await offers.call(scope(), { id, action: "destination", path: out, name: "out", folder: true });
  await offers.call(scope(), {
    id,
    action: "receive",
    entry: { kind: "file", relative: "asset", size: 3, mtime: 1 },
    digest: hashText("abc"),
  });
  await expect.poll(async () => (await Fs.readdir(out)).length).toBe(2);
  const elsewhere = { ...scope(), roots: [Path.join(root, "other")] };
  await expect(abandon(offers, elsewhere, out)).rejects.toThrow(/outside the granted folders/);
  await expect(abandon(offers, { ...scope(), canChoose: false }, out)).rejects.toThrow(
    /requires full access/,
  );
  expect(await Fs.readdir(out)).toHaveLength(2);
  // Reopened by a resumed copy, then given up under the full grant.
  await offers.call(scope(), { id, action: "destination", path: out, name: "out", folder: true });
  await offers.call(scope(), {
    id,
    action: "receive",
    entry: { kind: "file", relative: "asset", size: 3, mtime: 1 },
    digest: hashText("abc"),
  });
  expect(await abandon(offers, scope(), out)).toEqual({ count: 1 });
  expect(await Fs.readdir(out)).toEqual([]);
});
