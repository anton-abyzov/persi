// @effect-diagnostics nodeBuiltinImport:off - Fakes write archive members and temp folders.
/**
 * Fakes for the Windows helper packaging tests: pins that match fake bytes, a fetch and an
 * extract that record their calls, a temp folder and an environment for Effect's config. Shared
 * by `windows-live-control.test.ts` and `../build-desktop-artifact-windows.test.ts`, which tests
 * the build script outside this folder (apps/desktop's typecheck includes `scripts/lib`, and the
 * build script imports files it does not list).
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import type {
  WindowsLiveControlArch,
  WindowsLocalSpeechExtract,
  WindowsLocalSpeechFetch,
  WindowsLocalSpeechPin,
} from "./windows-live-control.ts";

export const sha256 = (value: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

export const LIBRARY_BYTES: Record<string, string> = {
  "sherpa-onnx-c-api.dll": "fake sherpa-onnx C API",
  "onnxruntime.dll": "fake ONNX Runtime",
};
export const ARCHIVE_BYTES = "fake sherpa-onnx archive";

/** Pins that match the fake bytes, for both CPUs. */
export const TEST_PINS: Record<WindowsLiveControlArch, WindowsLocalSpeechPin> = Object.fromEntries(
  (["x64", "arm64"] as const).map((arch) => [
    arch,
    {
      version: "v0.0.0-test",
      archiveUrl: `https://example.invalid/sherpa-onnx-test-${arch}.tar.bz2`,
      archiveSha256: sha256(ARCHIVE_BYTES),
      archiveBytes: ARCHIVE_BYTES.length,
      archiveRoot: `sherpa-onnx-test-${arch}`,
      libraries: {
        "sherpa-onnx-c-api.dll": sha256(LIBRARY_BYTES["sherpa-onnx-c-api.dll"]!),
        "onnxruntime.dll": sha256(LIBRARY_BYTES["onnxruntime.dll"]!),
      },
    },
  ]),
) as Record<WindowsLiveControlArch, WindowsLocalSpeechPin>;

export function fakeFetch(body: string, status = 200) {
  const calls: string[] = [];
  const fetch: WindowsLocalSpeechFetch = async (url) => {
    calls.push(url);
    return {
      ok: status >= 200 && status < 300,
      status,
      arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer,
    };
  };
  return { fetch, calls };
}

/** Writes each requested member with `bytes` (default: the bytes the test pins expect). */
export function fakeExtract(bytes: Record<string, string> = LIBRARY_BYTES) {
  const calls: Array<ReadonlyArray<string>> = [];
  const extract: WindowsLocalSpeechExtract = async (_archive, destination, members) => {
    calls.push(members);
    for (const member of members) {
      const file = NodePath.join(destination, ...member.split("/"));
      await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
      await NodeFSP.writeFile(file, bytes[NodePath.basename(member)] ?? "");
    }
  };
  return { extract, calls };
}

export function tempDir(): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "windows-live-control-test-"));
}

export const withEnv = (env: Record<string, string>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));
