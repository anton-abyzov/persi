// @effect-diagnostics nodeBuiltinImport:off -- The downloader writes real files; the test reads them back.
// @effect-diagnostics globalDate:off -- A fixed manifest time, injected through `now`.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  PARAKEET_V3_ASSETS,
  SPEECH_MODEL_MANIFEST,
  SpeechModelDownloadError,
  downloadSpeechModel,
  isSpeechModelReady,
  verifySpeechModel,
  type SpeechModelAsset,
} from "./speechModelDownload.ts";

// Only a handle opened for a `.partial` file can be told to fail, with ENOSPC unless a test says otherwise.
const diskFull = vi.hoisted(() => ({ on: false, code: "ENOSPC" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open: typeof actual.open = async (...args) => {
    const handle = await actual.open(...args);
    if (diskFull.on && String(args[0]).endsWith(".partial")) {
      handle.write = (async () => {
        throw Object.assign(new Error("write failed"), { code: diskFull.code });
      }) as never;
    }
    return handle;
  };
  return { ...actual, open, default: { ...actual, open } };
});

const CHUNK = 16 * 1024;

const pattern = (bytes: number, seed: number) => {
  const data = Buffer.alloc(bytes);
  for (let index = 0; index < bytes; index += 1) data[index] = (index * 31 + seed) % 251;
  return data;
};
const sha256 = (data: Uint8Array) => NodeCrypto.createHash("sha256").update(data).digest("hex");

const ENCODER = pattern(200_000, 1);
const TOKENS = pattern(5_000, 2);

const asset = (file: string, data: Buffer): SpeechModelAsset => ({
  file,
  bytes: data.byteLength,
  sha256: sha256(data),
  urls: [`https://models.test/pinned/${file}`, `https://models.test/main/${file}`],
});
const ASSETS = [asset("encoder.onnx", ENCODER), asset("tokens.txt", TOKENS)];

/** A body sent in 16 KB chunks, like a real response. */
const chunked = (data: Uint8Array) => {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= data.byteLength) return controller.close();
      controller.enqueue(data.slice(at, at + CHUNK));
      at += CHUNK;
    },
  });
};

type Served = Record<string, Buffer>;
type Seen = { readonly url: string; readonly range: string | null };

/** A host that answers Range with 206 unless told otherwise; unknown paths are 404. */
function host(
  served: Served,
  options: { readonly ignoreRange?: boolean; readonly rangeSkew?: number } = {},
) {
  const seen: Array<Seen> = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const range = (init?.headers as Record<string, string> | undefined)?.range ?? null;
    seen.push({ url, range });
    const data = served[url];
    if (data === undefined) {
      return new Response("Entry not found", {
        status: 404,
        headers: { "x-error-code": "EntryNotFound" },
      });
    }
    const start = range === null ? null : Number(/^bytes=(\d+)-$/.exec(range)?.[1]);
    if (start === null || options.ignoreRange) return new Response(chunked(data));
    const from = start + (options.rangeSkew ?? 0);
    return new Response(chunked(data.subarray(from)), {
      status: 206,
      headers: { "content-range": `bytes ${from}-${data.byteLength - 1}/${data.byteLength}` },
    });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, seen, calls: fetch };
}

const pinned = (file: string, data: Buffer) => ({ [`https://models.test/pinned/${file}`]: data });
const both: Served = { ...pinned("encoder.onnx", ENCODER), ...pinned("tokens.txt", TOKENS) };
const plenty = async () => 64 * 1024 * 1024 * 1024;

let root = "";
let directory = "";
beforeEach(async () => {
  root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "speech-model-"));
  directory = NodePath.join(root, "voice", "model");
  diskFull.on = false;
  diskFull.code = "ENOSPC";
});
afterEach(async () => {
  vi.useRealTimers();
  await NodeFSP.rm(root, { recursive: true, force: true });
});

const failure = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(SpeechModelDownloadError);
  return error as SpeechModelDownloadError;
};
const mode = async (path: string) => (await NodeFSP.stat(path)).mode & 0o777;
const partialOf = (file: string) => NodePath.join(directory, `${file}.partial`);

describe("downloadSpeechModel", () => {
  it("verifies every file, keeps them private and writes the manifest", async () => {
    const { fetch } = host(both);
    const progress: Array<number> = [];
    await downloadSpeechModel({
      directory,
      assets: ASSETS,
      fetch,
      freeBytes: plenty,
      now: () => new Date("2026-12-17T00:00:00.000Z"),
      onProgress: (p) => progress.push(p.receivedBytes),
    });
    expect(await NodeFSP.readFile(NodePath.join(directory, "encoder.onnx"))).toEqual(ENCODER);
    expect(await NodeFSP.readFile(NodePath.join(directory, "tokens.txt"))).toEqual(TOKENS);
    expect(await mode(directory)).toBe(0o700);
    for (const file of ["encoder.onnx", "tokens.txt", SPEECH_MODEL_MANIFEST]) {
      expect(await mode(NodePath.join(directory, file)), file).toBe(0o600);
    }
    expect(await isSpeechModelReady(directory, ASSETS)).toBe(true);
    expect(progress.at(-1)).toBe(ENCODER.byteLength + TOKENS.byteLength);
  });

  it("takes a file from the next source when the first does not have it", async () => {
    const { fetch, seen } = host({
      ...pinned("encoder.onnx", ENCODER),
      "https://models.test/main/tokens.txt": TOKENS,
    });
    await downloadSpeechModel({ directory, assets: ASSETS, fetch, freeBytes: plenty });
    expect(seen.map((request) => request.url)).toEqual([
      "https://models.test/pinned/encoder.onnx",
      "https://models.test/pinned/tokens.txt",
      "https://models.test/main/tokens.txt",
    ]);
    expect(await isSpeechModelReady(directory, ASSETS)).toBe(true);
  });

  it("says the model is no longer published, never to check the connection, after 404 everywhere", async () => {
    const { fetch } = host({});
    const error = await failure(
      downloadSpeechModel({ directory, assets: ASSETS, fetch, freeBytes: plenty }),
    );
    expect(error.code).toBe("not_published");
    expect(error.message).not.toMatch(/connection/i);
  });

  it("asks our copy first, then the pinned revision, for every Parakeet file", () => {
    for (const { file, urls } of PARAKEET_V3_ASSETS) {
      expect(urls).toEqual([
        `https://github.com/anton-abyzov/persi-models/releases/download/parakeet-tdt-0.6b-v3-int8/${file}`,
        `https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/47ae16ffe8296c615b38407145d645adf5f9e8c0/${file}`,
      ]);
    }
  });

  /** The first source does `first`; the second serves Range as usual. */
  const twoSources = (first: () => Promise<Response>) => {
    const second = host({ "https://models.test/main/encoder.onnx": ENCODER });
    const fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes("/pinned/")
        ? await first()
        : await second.fetch(input, init)) as unknown as typeof globalThis.fetch;
    return { fetch, second };
  };

  it("takes the next source when the first refuses, fails or cannot be reached", async () => {
    for (const first of [
      async () => new Response("", { status: 401 }),
      async () => new Response("", { status: 403 }),
      async () => new Response("", { status: 451 }),
      async () => new Response("", { status: 429 }),
      async () => new Response("", { status: 503 }),
      async () => {
        throw new TypeError("fetch failed");
      },
    ]) {
      const { fetch, second } = twoSources(first);
      await downloadSpeechModel({ directory, assets: [ASSETS[0]!], fetch, freeBytes: plenty });
      expect(second.seen).toHaveLength(1);
      expect(await isSpeechModelReady(directory, [ASSETS[0]!])).toBe(true);
      await NodeFSP.rm(directory, { recursive: true });
    }
  });

  it("continues on the next source from where a dropped connection stopped", async () => {
    let sent = 0;
    const { fetch, second } = twoSources(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent === 3) return controller.error(new TypeError("terminated"));
              controller.enqueue(ENCODER.subarray(sent * CHUNK, (sent + 1) * CHUNK));
              sent += 1;
            },
          }),
        ),
    );
    await downloadSpeechModel({ directory, assets: [ASSETS[0]!], fetch, freeBytes: plenty });
    expect(second.seen.map((request) => request.range)).toEqual([`bytes=${3 * CHUNK}-`]);
    expect(await NodeFSP.readFile(NodePath.join(directory, "encoder.onnx"))).toEqual(ENCODER);
  });

  it("continues on the next source when the first stops sending", async () => {
    const { fetch, second } = twoSources(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(ENCODER.subarray(0, CHUNK));
            },
          }),
        ),
    );
    await downloadSpeechModel({
      directory,
      assets: [ASSETS[0]!],
      fetch,
      freeBytes: plenty,
      stallMs: 50,
    });
    expect(second.seen.map((request) => request.range)).toEqual([`bytes=${CHUNK}-`]);
    expect(await NodeFSP.readFile(NodePath.join(directory, "encoder.onnx"))).toEqual(ENCODER);
  });

  it("continues on the next source when the first ends early without an error", async () => {
    const { fetch, second } = twoSources(async () => new Response(ENCODER.subarray(0, CHUNK)));
    await downloadSpeechModel({ directory, assets: [ASSETS[0]!], fetch, freeBytes: plenty });
    expect(second.seen.map((request) => request.range)).toEqual([`bytes=${CHUNK}-`]);
    expect(await isSpeechModelReady(directory, [ASSETS[0]!])).toBe(true);
  });

  it("never asks the next source after wrong bytes or a full disk", async () => {
    const wrong = Buffer.from(ENCODER);
    wrong[10] = (wrong[10]! + 1) % 256;
    const changed = twoSources(async () => new Response(chunked(wrong)));
    const options = { directory, assets: [ASSETS[0]!], freeBytes: plenty };
    expect((await failure(downloadSpeechModel({ ...options, fetch: changed.fetch }))).code).toBe(
      "changed",
    );
    expect(changed.second.seen).toEqual([]);
    diskFull.on = true;
    const full = twoSources(async () => new Response(chunked(ENCODER)));
    expect((await failure(downloadSpeechModel({ ...options, fetch: full.fetch }))).code).toBe(
      "disk_full",
    );
    expect(full.second.seen).toEqual([]);
  });

  it("reports a file it cannot write, without asking another source for it", async () => {
    const options = { directory, assets: [ASSETS[0]!], freeBytes: plenty };
    diskFull.on = true;
    diskFull.code = "EIO";
    const first = twoSources(async () => new Response(chunked(ENCODER)));
    expect((await failure(downloadSpeechModel({ ...options, fetch: first.fetch }))).code).toBe(
      "failed",
    );
    expect(first.second.seen).toEqual([]);
    // The first source's own error does not hide the disk's.
    const second = twoSources(async () => new Response("", { status: 503 }));
    expect((await failure(downloadSpeechModel({ ...options, fetch: second.fetch }))).code).toBe(
      "failed",
    );
  });

  it("reports the most useful error when every source fails", async () => {
    const answers = (first: number | null, second: number | null) =>
      (async (input: string | URL | Request) => {
        const status = String(input).includes("/pinned/") ? first : second;
        if (status === null) throw new TypeError("fetch failed");
        return new Response("", { status });
      }) as unknown as typeof globalThis.fetch;
    for (const [first, second, code, status] of [
      [404, 503, "http", 503],
      [403, null, "http", 403],
      [404, null, "offline", null],
      [null, 404, "offline", null],
    ] as const) {
      const error = await failure(
        downloadSpeechModel({
          directory,
          assets: [ASSETS[0]!],
          fetch: answers(first, second),
          freeBytes: plenty,
        }),
      );
      expect([error.code, error.status], `${first} ${second}`).toEqual([code, status]);
    }
  });

  it("discards a file whose bytes do not match the pinned hash", async () => {
    const wrong = Buffer.from(TOKENS);
    wrong[10] = (wrong[10]! + 1) % 256;
    const { fetch } = host({ ...pinned("tokens.txt", wrong) });
    const error = await failure(
      downloadSpeechModel({ directory, assets: [ASSETS[1]!], fetch, freeBytes: plenty }),
    );
    expect(error.code).toBe("changed");
    expect(await NodeFSP.readdir(directory)).toEqual([]);
  });

  it("stops a download that receives nothing for stallMs and keeps the partial file", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const firstChunk = Promise.withResolvers<void>();
    const fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(ENCODER.subarray(0, CHUNK));
          },
        }),
      )) as unknown as typeof globalThis.fetch;
    const run = downloadSpeechModel({
      directory,
      assets: [{ ...ASSETS[0]!, urls: ASSETS[0]!.urls.slice(0, 1) }],
      fetch,
      freeBytes: plenty,
      stallMs: 5_000,
      onProgress: (p) => {
        if (p.receivedBytes === CHUNK) firstChunk.resolve();
      },
    });
    await firstChunk.promise;
    vi.advanceTimersByTime(5_000);
    const error = await failure(run);
    expect(error.code).toBe("stalled");
    expect((await NodeFSP.stat(partialOf("encoder.onnx"))).size).toBe(CHUNK);
  });

  it("resumes a cancelled download with Range and verifies the whole file", async () => {
    const { fetch, seen } = host(pinned("encoder.onnx", ENCODER));
    const cancel = new AbortController();
    const error = await failure(
      downloadSpeechModel({
        directory,
        assets: [ASSETS[0]!],
        fetch,
        freeBytes: plenty,
        signal: cancel.signal,
        onProgress: (p) => {
          if (p.receivedBytes >= 3 * CHUNK) cancel.abort();
        },
      }),
    );
    expect(error.code).toBe("cancelled");
    const kept = (await NodeFSP.stat(partialOf("encoder.onnx"))).size;
    expect(kept).toBe(3 * CHUNK);

    await downloadSpeechModel({ directory, assets: [ASSETS[0]!], fetch, freeBytes: plenty });
    expect(seen[1]).toEqual({
      url: "https://models.test/pinned/encoder.onnx",
      range: `bytes=${kept}-`,
    });
    expect(await NodeFSP.readFile(NodePath.join(directory, "encoder.onnx"))).toEqual(ENCODER);
    expect(await isSpeechModelReady(directory, [ASSETS[0]!])).toBe(true);
  });

  it("starts over when the server ignores Range and sends the whole file", async () => {
    await NodeFSP.mkdir(directory, { recursive: true });
    await NodeFSP.writeFile(partialOf("encoder.onnx"), ENCODER.subarray(0, 4 * CHUNK));
    const { fetch, seen } = host(pinned("encoder.onnx", ENCODER), { ignoreRange: true });
    await downloadSpeechModel({ directory, assets: [ASSETS[0]!], fetch, freeBytes: plenty });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.range).toBe(`bytes=${4 * CHUNK}-`);
    expect(await NodeFSP.readFile(NodePath.join(directory, "encoder.onnx"))).toEqual(ENCODER);
  });

  it("keeps the partial file when the host answers a resume with a server error", async () => {
    await NodeFSP.mkdir(directory, { recursive: true });
    const kept = ENCODER.subarray(0, 4 * CHUNK);
    await NodeFSP.writeFile(partialOf("encoder.onnx"), kept);
    const fetch = (async () =>
      new Response("busy", { status: 503 })) as unknown as typeof globalThis.fetch;
    const error = await failure(
      downloadSpeechModel({ directory, assets: [ASSETS[0]!], fetch, freeBytes: plenty }),
    );
    expect(error.code).toBe("http");
    expect(error.message).toBe(
      "The download server answered with an error (HTTP 503). Try again later.",
    );
    expect(await NodeFSP.readFile(partialOf("encoder.onnx"))).toEqual(kept);
  });

  it("refuses a range that does not continue the partial file and starts over", async () => {
    await NodeFSP.mkdir(directory, { recursive: true });
    await NodeFSP.writeFile(partialOf("encoder.onnx"), ENCODER.subarray(0, 4 * CHUNK));
    const { fetch, seen } = host(pinned("encoder.onnx", ENCODER), { rangeSkew: 100 });
    await downloadSpeechModel({ directory, assets: [ASSETS[0]!], fetch, freeBytes: plenty });
    expect(seen.map((request) => request.range)).toEqual([`bytes=${4 * CHUNK}-`, null]);
    expect(await NodeFSP.readFile(NodePath.join(directory, "encoder.onnx"))).toEqual(ENCODER);
  });

  it("hashes a file of the pinned size when no manifest vouches for it, and replaces wrong bytes", async () => {
    await NodeFSP.mkdir(directory, { recursive: true });
    const tokens = NodePath.join(directory, "tokens.txt");
    await NodeFSP.writeFile(tokens, Buffer.alloc(TOKENS.byteLength, 0x41));
    // A right file copied in by hand is kept without a request.
    await NodeFSP.writeFile(NodePath.join(directory, "encoder.onnx"), ENCODER);
    const { fetch, seen } = host(both);
    await downloadSpeechModel({ directory, assets: ASSETS, fetch, freeBytes: plenty });
    expect(seen.map((request) => request.url)).toEqual(["https://models.test/pinned/tokens.txt"]);
    expect(await NodeFSP.readFile(tokens)).toEqual(TOKENS);
    expect(await isSpeechModelReady(directory, ASSETS)).toBe(true);
  });

  it("accepts a 206 that covers the whole file on a fresh download", async () => {
    const fetch = (async () =>
      new Response(chunked(TOKENS), {
        status: 206,
        headers: { "content-range": `bytes 0-${TOKENS.byteLength - 1}/${TOKENS.byteLength}` },
      })) as unknown as typeof globalThis.fetch;
    await downloadSpeechModel({ directory, assets: [ASSETS[1]!], fetch, freeBytes: plenty });
    expect(await NodeFSP.readFile(NodePath.join(directory, "tokens.txt"))).toEqual(TOKENS);
  });

  it("checks free space before asking the host for anything", async () => {
    const { fetch, calls } = host(both);
    const error = await failure(
      downloadSpeechModel({ directory, assets: ASSETS, fetch, freeBytes: async () => 1024 }),
    );
    expect(error.code).toBe("no_space");
    expect(error.message).toBe("Not enough free disk space. The model needs 513 MB free.");
    expect(calls).not.toHaveBeenCalled();
  });

  it("says the disk filled up when a write fails with ENOSPC", async () => {
    diskFull.on = true;
    const { fetch } = host(both);
    const error = await failure(
      downloadSpeechModel({ directory, assets: ASSETS, fetch, freeBytes: plenty }),
    );
    expect(error.code).toBe("disk_full");
  });
});

describe("verifySpeechModel", () => {
  it("removes a damaged installed file and the manifest, so the model is no longer ready", async () => {
    const { fetch } = host(both);
    await downloadSpeechModel({ directory, assets: ASSETS, fetch, freeBytes: plenty });
    const encoder = NodePath.join(directory, "encoder.onnx");
    const damaged = Buffer.from(ENCODER);
    damaged[1_000] = (damaged[1_000]! + 1) % 256;
    await NodeFSP.writeFile(encoder, damaged);

    expect(await verifySpeechModel(directory, ASSETS)).toBe("corrupt");
    expect((await NodeFSP.readdir(directory)).sort()).toEqual(["tokens.txt"]);
    expect(await isSpeechModelReady(directory, ASSETS)).toBe(false);
  });
});
