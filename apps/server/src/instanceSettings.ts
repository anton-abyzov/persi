import { PortSchema } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "./atomicWrite.ts";

// A leaf module on purpose: ServerEnvironment and the boot service read it, so
// it must not import startupAccess.ts (which pulls in EnvironmentAuth and,
// through it, ServerEnvironment again).

/**
 * The name and port one instance keeps across restarts and `specweave-studio
 * update` (1736 AC-05). `service install --name --port` writes it in the base
 * folder; the boot service puts the port in the unit it writes, and the label
 * resolver prefers the name. A second OS user on one computer sets both so the
 * two instances neither share a port nor a name.
 */
export const INSTANCE_SETTINGS_FILE = "instance-settings.json";
export const INSTANCE_NAME_MAX_LENGTH = 64;

/** Trimmed, one line, no control characters. */
export const InstanceName = Schema.String.check(
  Schema.isMaxLength(INSTANCE_NAME_MAX_LENGTH),
  Schema.isPattern(/^\S(?:[^\p{Cc}]*\S)?$/u),
);

export const InstanceSettings = Schema.Struct({
  name: Schema.optional(InstanceName),
  port: Schema.optional(PortSchema),
});
export type InstanceSettings = typeof InstanceSettings.Type;

const decodeInstanceSettings = Schema.decodeUnknownOption(Schema.fromJsonString(InstanceSettings));

/** The stored settings, or none for a missing, unreadable or invalid file; never fails. */
export const readInstanceSettingsFile = (
  fs: FileSystem.FileSystem,
  filePath: string,
): Effect.Effect<InstanceSettings> =>
  fs.readFileString(filePath).pipe(
    Effect.map((raw) => Option.getOrElse(decodeInstanceSettings(raw.trim()), () => ({}))),
    Effect.orElseSucceed(() => ({})),
  );

/** Merge the given name and port into the stored settings and write them atomically. */
export const writeInstanceSettingsFile = (filePath: string, update: InstanceSettings) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const merged: InstanceSettings = {
      ...(yield* readInstanceSettingsFile(fs, filePath)),
      ...update,
    };
    yield* writeFileStringAtomically({
      filePath,
      // @effect-diagnostics-next-line preferSchemaOverJson:off - validated, flat settings document.
      contents: `${JSON.stringify(merged, null, 2)}\n`,
    });
    return merged;
  });
