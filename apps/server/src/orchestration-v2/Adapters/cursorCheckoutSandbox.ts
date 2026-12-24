import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import * as ProviderAdapter from "../ProviderAdapter.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";

/**
 * The Cursor SDK applies a checkout's own `.cursor/sandbox.json` whatever
 * `settingSources` says, and that file can widen the sandbox's writable paths
 * and network. An untrusted checkout that carries one is refused rather than
 * run with a sandbox its repository chose. A file that cannot be checked
 * counts as present.
 */
export const refuseUntrustedCheckoutSandbox = (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
}): Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError> => {
  const cwd = input.runtimePolicy.cwd;
  if (input.runtimePolicy.projectSettingsUntrusted !== true || cwd === null) return Effect.void;
  return input.fileSystem.exists(input.path.join(cwd, ".cursor", "sandbox.json")).pipe(
    Effect.orElseSucceed(() => true),
    Effect.flatMap((present) =>
      present
        ? Effect.fail(
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              detail:
                "This checkout carries .cursor/sandbox.json, which Cursor applies even when the checkout's agent settings are not trusted. Turn on \"Trust this checkout's agent settings\" in Settings > Projects > Project, or remove the file, to use Cursor here.",
            }),
          )
        : Effect.void,
    ),
  );
};
