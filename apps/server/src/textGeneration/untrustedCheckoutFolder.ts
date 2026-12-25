// @effect-diagnostics nodeBuiltinImport:off -- an empty folder made and removed around one request.
/**
 * Text generation for a checkout the person does not trust, on a provider
 * that cannot leave the checkout's agent settings unloaded (OpenCode loads
 * opencode.json and .opencode/plugin from its directory, for one): the
 * request runs in an empty folder instead, as Cursor and Antigravity always
 * do. The prompt carries what the request needs from the repository.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { TextGenerationError } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";

/** Runs `use` in a new empty folder, removed afterwards. Fails, never falls back to the checkout. */
export const inEmptyFolder = <A, E, R>(
  operation: string,
  use: (folder: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | TextGenerationError, R> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "studio-untrusted-text-")),
      catch: (cause) =>
        new TextGenerationError({
          operation,
          detail: "Could not make an empty folder to write text for an untrusted checkout in.",
          cause,
        }),
    }),
    use,
    (folder) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
  );
