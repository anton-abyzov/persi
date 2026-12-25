// @effect-diagnostics nodeBuiltinImport:off -- The test damages real files the service downloaded.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { HostProcessArchitecture } from "@specweave-studio/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import {
  LiveAgentHostPlatform,
  LiveAgentWindowsBuild,
} from "../liveAgent/LiveAgentHostPlatform.ts";
import { LiveAgentLocalSpeech } from "../liveAgent/LiveAgentLocalSpeech.ts";
import * as SpeechModelService from "./SpeechModelService.ts";
import { firstLanguage } from "./speechModelRecommendation.ts";
import { SPEECH_MODEL_LOAD_FAILED_MARKER, type SpeechModelAsset } from "./speechModelDownload.ts";

const CHUNK = 16 * 1024;
const DATA = Buffer.alloc(4 * CHUNK, 7);
const TOKENS = Buffer.from("hello 0\nworld 1\n");
const sha256 = (data: Uint8Array) => NodeCrypto.createHash("sha256").update(data).digest("hex");
const ASSETS: ReadonlyArray<SpeechModelAsset> = [
  { file: "encoder.onnx", bytes: DATA.byteLength, sha256: sha256(DATA), urls: ["https://m/e"] },
  { file: "tokens.txt", bytes: TOKENS.byteLength, sha256: sha256(TOKENS), urls: ["https://m/t"] },
];
const SERVED: Record<string, Buffer> = { "https://m/e": DATA, "https://m/t": TOKENS };

let root = "";
let runtime: ManagedRuntime.ManagedRuntime<SpeechModelService.SpeechModelService, never>;

/**
 * Local speech is on and the host can run it, unless a test says otherwise. `pc` runs it as the
 * server of a PC: its host platform and the Windows build switch, with the host check left to the
 * service unless `supportedHost` is given.
 */
const start = (
  fetch: typeof globalThis.fetch,
  offer: {
    readonly localSpeech?: boolean;
    readonly supportedHost?: boolean;
    readonly pc?: {
      readonly host: string;
      readonly windows: boolean;
      readonly arch?: NodeJS.Architecture;
    };
    readonly removeModel?: SpeechModelService.SpeechModelServiceOptions["removeModel"];
    readonly device?: { readonly memoryBytes: number; readonly language: string };
  } = {},
) => {
  const pc = offer.pc;
  const supportedHost = offer.supportedHost ?? (pc ? undefined : true);
  runtime = ManagedRuntime.make(
    SpeechModelService.layerWith({
      assets: ASSETS,
      fetch,
      freeBytes: async () => 2 ** 40,
      ...(supportedHost === undefined ? {} : { supportedHost }),
      device: async () => offer.device ?? { memoryBytes: 16 * 1024 ** 3, language: "en-US" },
      ...(offer.removeModel ? { removeModel: offer.removeModel } : {}),
    }).pipe(
      Layer.provideMerge(
        pc?.arch === undefined ? Layer.empty : Layer.succeed(HostProcessArchitecture, pc.arch),
      ),
      Layer.provideMerge(Layer.succeed(LiveAgentLocalSpeech, offer.localSpeech ?? true)),
      Layer.provideMerge(Layer.succeed(LiveAgentHostPlatform, pc?.host ?? "darwin")),
      Layer.provideMerge(Layer.succeed(LiveAgentWindowsBuild, pc?.windows ?? false)),
      Layer.provideMerge(ServerConfig.layerTest(root, root)),
      Layer.provideMerge(NodeServices.layer),
    ),
  ) as never;
};
const call = <A>(
  pick: (service: SpeechModelService.SpeechModelService["Service"]) => Effect.Effect<A>,
) => runtime.runPromise(Effect.flatMap(SpeechModelService.SpeechModelService, pick));
const status = () => call((service) => service.status);

beforeEach(async () => {
  root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "speech-model-service-"));
});
afterEach(async () => {
  await runtime?.dispose();
  await NodeFSP.rm(root, { recursive: true, force: true });
});

const served = () =>
  vi.fn(async (input: string | URL | Request) => new Response(SERVED[String(input)]!));

describe("SpeechModelService", () => {
  it("refuses to download or verify while local speech is off or the host cannot run it", async () => {
    for (const offer of [{ localSpeech: false }, { supportedHost: false }]) {
      const fetch = served();
      start(fetch as unknown as typeof globalThis.fetch, offer);
      const unavailable = {
        state: "failed",
        receivedBytes: 0,
        error: {
          code: "unavailable",
          message: "The local speech model is not available on this computer.",
        },
      };
      expect(await call((s) => s.download), JSON.stringify(offer)).toMatchObject(unavailable);
      expect(await call((s) => s.verify)).toMatchObject(unavailable);
      expect(fetch).not.toHaveBeenCalled();
      const { directory } = await status();
      await expect(NodeFSP.stat(directory)).rejects.toThrow();
      // A folder left behind can still be removed.
      await NodeFSP.mkdir(directory, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(directory, "encoder.onnx.partial"), "x");
      expect((await status()).receivedBytes).toBe(1);
      expect(await call((s) => s.remove)).toMatchObject(unavailable);
      await expect(NodeFSP.stat(directory)).rejects.toThrow();
      await runtime.dispose();
    }
  });

  it("recommends the model by this Mac's memory and first language, never on a PC", async () => {
    const GIB = 1024 ** 3;
    for (const [device, recommendation] of [
      [{ memoryBytes: 16 * GIB, language: "pt-BR" }, "local"],
      [{ memoryBytes: 8 * GIB, language: "en-US" }, "low_memory"],
      [{ memoryBytes: 64 * GIB, language: "ja-JP" }, "language"],
    ] as const) {
      start(served() as unknown as typeof globalThis.fetch, { device });
      expect(await status(), device.language).toMatchObject({ state: "absent", recommendation });
      await runtime.dispose();
    }
    for (const offer of [
      { supportedHost: false },
      { supportedHost: true, pc: { host: "win32", windows: true } },
    ]) {
      start(served() as unknown as typeof globalThis.fetch, offer);
      expect(await status()).not.toHaveProperty("recommendation");
      await runtime.dispose();
    }
    expect(firstLanguage('(\n    "uk-UA",\n    "en-UA"\n)\n')).toBe("uk-UA");
    expect(firstLanguage("(\n    fr\n)\n")).toBe("fr");
    expect(firstLanguage("")).toBeNull();
  });

  it("offers the model on a PC only with the Windows build switch on, whatever the Mac switch says", async () => {
    const unavailable = { state: "failed", error: { code: "unavailable" } };
    // A PC with the switch on: the local model is its on-device default, so the Mac's local speech
    // switch (off in production) does not hold it back. The same files and hashes are fetched.
    const fetch = served();
    start(fetch as unknown as typeof globalThis.fetch, {
      localSpeech: false,
      supportedHost: true,
      pc: { host: "win32", windows: true },
    });
    expect(await status()).toMatchObject({ state: "absent", error: null });
    await call((s) => s.download);
    await vi.waitFor(async () => expect((await status()).state).toBe("ready"));
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(["https://m/e", "https://m/t"]);
    expect(await call((s) => s.verify)).toMatchObject({ state: "ready", error: null });
    await runtime.dispose();

    // The switch off on a PC is the Mac rule, and the Mac switch is off: nothing is fetched.
    for (const pc of [
      { host: "win32", windows: false },
      { host: "darwin", windows: true },
    ]) {
      const none = served();
      start(none as unknown as typeof globalThis.fetch, { localSpeech: false, pc });
      expect(await call((s) => s.download), JSON.stringify(pc)).toMatchObject(unavailable);
      expect(none).not.toHaveBeenCalled();
      await runtime.dispose();
    }

    // The PC's own host check: a CPU the Windows helper is not built for, or a home that is no
    // drive path (this test's folder is a macOS one), is never offered a download.
    for (const arch of ["ia32", "x64"] as const) {
      const none = served();
      start(none as unknown as typeof globalThis.fetch, {
        pc: { host: "win32", windows: true, arch },
      });
      expect(await call((s) => s.download), arch).toMatchObject(unavailable);
      expect(none).not.toHaveBeenCalled();
      await runtime.dispose();
    }
  });

  it("runs one download per server and reports ready with this machine's folder", async () => {
    const fetch = served();
    start(fetch as unknown as typeof globalThis.fetch);
    await Promise.all([call((s) => s.download), call((s) => s.download)]);
    await vi.waitFor(async () => expect((await status()).state).toBe("ready"));
    expect(fetch).toHaveBeenCalledTimes(ASSETS.length);
    expect(await status()).toEqual({
      model: "parakeet-v3",
      state: "ready",
      receivedBytes: DATA.byteLength + TOKENS.byteLength,
      totalBytes: DATA.byteLength + TOKENS.byteLength,
      directory: NodePath.join(root, "voice", "parakeet-tdt-0.6b-v3-int8"),
      error: null,
      recommendation: "local",
    });
  });

  it("cancel keeps the partial file, so the page offers to continue", async () => {
    start(
      (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(DATA.subarray(0, CHUNK));
            },
          }),
        )) as unknown as typeof globalThis.fetch,
    );
    await call((s) => s.download);
    await vi.waitFor(async () => expect((await status()).receivedBytes).toBe(CHUNK));
    expect(await call((s) => s.cancel)).toMatchObject({
      state: "absent",
      receivedBytes: CHUNK,
      error: null,
    });
  });

  it("checks a model the helper could not load once: damaged files read as corrupt, sound ones as failed", async () => {
    start(served() as unknown as typeof globalThis.fetch);
    await call((s) => s.download);
    await vi.waitFor(async () => expect((await status()).state).toBe("ready"));
    const { directory } = await status();
    const marker = NodePath.join(directory, SPEECH_MODEL_LOAD_FAILED_MARKER);

    await NodeFSP.writeFile(marker, "");
    expect((await status()).error?.code).toBe("failed");
    await expect(NodeFSP.stat(marker)).rejects.toThrow();

    await call((s) => s.remove);
    await call((s) => s.download);
    await vi.waitFor(async () => expect((await status()).state).toBe("ready"));
    await NodeFSP.writeFile(NodePath.join(directory, "encoder.onnx"), Buffer.alloc(DATA.length, 8));
    await NodeFSP.writeFile(marker, "");
    expect(await status()).toMatchObject({ state: "failed", error: { code: "corrupt" } });
    // The marker is gone and the error stays for the next poll.
    await expect(NodeFSP.stat(marker)).rejects.toThrow();
    expect(await status()).toMatchObject({ state: "failed", error: { code: "corrupt" } });
  });

  it("clears a load-failed marker with no model behind it and reports nothing", async () => {
    start(served() as unknown as typeof globalThis.fetch);
    const { directory } = await status();
    await NodeFSP.mkdir(directory, { recursive: true });
    const marker = NodePath.join(directory, SPEECH_MODEL_LOAD_FAILED_MARKER);
    await NodeFSP.writeFile(marker, "");
    expect(await status()).toMatchObject({ state: "absent", error: null });
    await expect(NodeFSP.stat(marker)).rejects.toThrow();
  });

  /** A host that sends one chunk and then holds the body open; records each request's signal. */
  const hanging = (signals: Array<AbortSignal>) =>
    (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(DATA.subarray(0, CHUNK));
          },
        }),
      );
    }) as unknown as typeof globalThis.fetch;

  it("remove stops a running download before it deletes the folder", async () => {
    const signals: Array<AbortSignal> = [];
    start(hanging(signals));
    await call((s) => s.download);
    await vi.waitFor(async () => expect((await status()).receivedBytes).toBe(CHUNK));
    const { directory } = await status();
    expect(await call((s) => s.remove)).toMatchObject({
      state: "absent",
      receivedBytes: 0,
      error: null,
    });
    expect(signals[0]?.aborted).toBe(true);
    await expect(NodeFSP.stat(directory)).rejects.toThrow();
  });

  it("retries a file held open on a PC and names one still in use; a Mac removes as before", async () => {
    const busy = Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    const failing = vi.fn(async () => {
      throw busy;
    });
    start(served() as unknown as typeof globalThis.fetch, {
      supportedHost: true,
      pc: { host: "win32", windows: true },
      removeModel: failing,
    });
    const { directory } = await status();
    expect(await call((s) => s.remove)).toMatchObject({
      state: "failed",
      error: {
        code: "failed",
        message:
          "Part of the speech model is still in use, so it was not removed. Stop Persi Jarvis, then remove it again.",
      },
    });
    expect(failing).toHaveBeenCalledWith(directory, { retries: 5 });
    await runtime.dispose();

    // Any other failure on a PC is the plain one.
    const other = vi.fn(async () => {
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    });
    start(served() as unknown as typeof globalThis.fetch, {
      supportedHost: true,
      pc: { host: "win32", windows: true },
      removeModel: other,
    });
    expect((await call((s) => s.remove)).error).toMatchObject({
      code: "failed",
      message: "The download did not finish. Try again to continue where it stopped.",
    });
    await runtime.dispose();

    // A Mac deletes with no retries, and a busy file is the plain failure there too.
    const mac = vi.fn(async () => {
      throw busy;
    });
    start(served() as unknown as typeof globalThis.fetch, { removeModel: mac });
    expect((await call((s) => s.remove)).error).toMatchObject({
      code: "failed",
      message: "The download did not finish. Try again to continue where it stopped.",
    });
    expect(mac).toHaveBeenCalledWith((await status()).directory, {});
  });

  it("closing the service stops a running download and keeps the partial file", async () => {
    const signals: Array<AbortSignal> = [];
    start(hanging(signals));
    await call((s) => s.download);
    await vi.waitFor(async () => expect((await status()).receivedBytes).toBe(CHUNK));
    const { directory } = await status();
    await runtime.dispose();
    expect(signals[0]?.aborted).toBe(true);
    expect((await NodeFSP.stat(NodePath.join(directory, "encoder.onnx.partial"))).size).toBe(CHUNK);
  });
});

describe("pcRunsSpeechModel", () => {
  const home = "C:\\Users\\alice\\.specwithcode";
  const folder = "C:\\Users\\alice\\.specwithcode\\voice\\parakeet-tdt-0.6b-v3-int8";
  /** The folder the service builds under a PC home: its `Path` is `node:path`, win32 there. */
  const joined = (baseDir: string) =>
    NodePath.win32.join(baseDir, "voice", "parakeet-tdt-0.6b-v3-int8");

  it("takes a CPU the Windows helper is built for and the folder the desktop hands the helper", () => {
    expect(joined(home)).toBe(folder);
    expect(SpeechModelService.pcRunsSpeechModel("x64", home, folder)).toBe(true);
    expect(SpeechModelService.pcRunsSpeechModel("arm64", home, folder)).toBe(true);
    expect(SpeechModelService.pcRunsSpeechModel("ia32", home, folder)).toBe(false);
    // The same drive path written with forward slashes or a trailing separator.
    for (const same of ["C:/Users/alice/.specwithcode", "C:\\Users\\alice\\.specwithcode\\"])
      expect(SpeechModelService.pcRunsSpeechModel("x64", same, joined(same)), same).toBe(true);
    // Only the folder under this home.
    expect(
      SpeechModelService.pcRunsSpeechModel("x64", home, joined("C:\\Users\\bob\\.specwithcode")),
    ).toBe(false);
  });

  it("refuses a home the desktop refuses, though joining it gives a valid-looking folder", () => {
    for (const baseDir of [
      // Joining collapses these to `C:\Users\shared\Persi\voice\...` and the like, a drive path
      // the helper would accept, but the desktop reads the home as given and sends no folder.
      "C:\\Users\\alice\\..\\shared\\Persi",
      "C:\\Users\\alice\\.\\Persi",
      "C:\\Users\\alice/../../Windows",
      "C:persi",
      "persi",
      "\\\\server\\share\\Persi",
      "\\\\?\\C:\\Users\\alice\\Persi",
      "C:\\",
      "/Users/alice/.specwithcode",
    ])
      expect(SpeechModelService.pcRunsSpeechModel("x64", baseDir, joined(baseDir)), baseDir).toBe(
        false,
      );
  });
});
