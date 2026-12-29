// @effect-diagnostics nodeBuiltinImport:off - Test-only: the temp folder stands in for the home.
import * as NodeOS from "node:os";

import * as Layer from "effect/Layer";

import { SensitivePathsHomeDirectory } from "./WorkspaceSensitivePaths.ts";

/**
 * A private home for the sensitive-path guard. Without it a test walks the developer's own
 * credential folders and live app state, and its result depends on what they hold.
 */
export const layerPrivateHome = Layer.succeed(SensitivePathsHomeDirectory, NodeOS.tmpdir());
