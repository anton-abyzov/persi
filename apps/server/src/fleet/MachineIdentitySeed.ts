import { MachineNickname } from "@specweave-studio/contracts";
import {
  isAutomaticMachineNickname,
  nextMachineNicknameStamp,
} from "@specweave-studio/shared/machineNicknames";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";

/**
 * A new Persi account on a computer has a server of its own with a new environment id, so
 * the name, color and icon a person gave this computer in the account it was added from
 * would not show. The desktop app leaves a copy in this file in the new account's state
 * folder once; this server applies it and leaves the marker, so it never comes twice.
 */
export const MACHINE_IDENTITY_SEED_FILE = "machine-identity-seed.json";
export const MACHINE_IDENTITY_SEEDED_FILE = "machine-identity-seeded";

const SeedFile = Schema.Struct({ version: Schema.Literal(1), entry: MachineNickname });
const decodeSeed = Schema.decodeUnknownOption(SeedFile);

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * Applies the seed in `stateDir`, if any. A name this account already has from a person is
 * never replaced; one the machine gave itself is. True when the name changed.
 */
export const applyMachineIdentitySeed = (stateDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const seedPath = path.join(stateDir, MACHINE_IDENTITY_SEED_FILE);
    const markerPath = path.join(stateDir, MACHINE_IDENTITY_SEEDED_FILE);
    const text = yield* fs.readFileString(seedPath).pipe(Effect.orElseSucceed(() => null));
    if (text === null) return false;
    const done = yield* fs.exists(markerPath).pipe(Effect.orElseSucceed(() => false));
    let applied = false;
    const seed = decodeSeed(parse(text));
    if (!done && Option.isSome(seed)) {
      const settings = yield* ServerSettings.ServerSettingsService;
      const environment = yield* ServerEnvironment.ServerEnvironment;
      const { environmentId } = yield* environment.getDescriptor;
      const own = (yield* settings.getSettings).machineNicknames?.[environmentId];
      if (own === undefined || isAutomaticMachineNickname(own)) {
        const now = yield* Clock.currentTimeMillis;
        // Stamped now: it is the person's choice from the other account, and it wins a sync.
        yield* settings.updateSettings({
          machineNicknames: {
            [environmentId]: { ...seed.value.entry, updatedAt: nextMachineNicknameStamp(own, now) },
          },
        });
        applied = true;
      }
    }
    // Read once, applied or not: the marker first, so a seed left behind is never applied.
    yield* fs.writeFileString(markerPath, "").pipe(Effect.ignore);
    yield* fs.remove(seedPath, { force: true }).pipe(Effect.ignore);
    return applied;
  });

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    yield* applyMachineIdentitySeed(config.stateDir).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("could not apply this computer's name from another account", { cause }),
      ),
    );
  }),
);
