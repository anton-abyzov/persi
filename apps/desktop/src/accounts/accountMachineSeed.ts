// @effect-diagnostics nodeBuiltinImport:off -- Reads and writes two small files in account homes.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  isEnvironmentMachineKind,
  MachineNicknames,
  type MachineNickname,
} from "@specweave-studio/contracts";
import {
  assignMachineColors,
  normalizeMachineNickname,
} from "@specweave-studio/shared/machineNicknames";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Each account's server has its own environment id, so the name, color and icon a person
 * gave this computer in one account mean nothing in another. A new account gets a copy
 * once, in this file in its state folder; its server applies it (`MachineIdentitySeed`).
 */
export const MACHINE_IDENTITY_SEED_FILE = "machine-identity-seed.json";
/** Left by the server once it read a seed, applied or not: no second copy comes. */
export const MACHINE_IDENTITY_SEEDED_FILE = "machine-identity-seeded";

const decodeNicknames = Schema.decodeUnknownOption(MachineNicknames);

/** The entry to copy from a settings file and its environment id, or null when there is none. */
export function machineIdentitySeed(
  settingsText: string | null,
  sourceEnvironmentId: string,
): MachineNickname | null {
  if (settingsText === null || sourceEnvironmentId === "") return null;
  let settings: unknown;
  try {
    settings = JSON.parse(settingsText);
  } catch {
    return null;
  }
  if (typeof settings !== "object" || settings === null) return null;
  const record = settings as { machineNicknames?: unknown; environmentIcon?: unknown };
  const nicknames: MachineNicknames = Option.getOrElse(
    decodeNicknames(record.machineNicknames ?? {}),
    () => ({}),
  );
  const entry = nicknames[sourceEnvironmentId];
  if (entry === undefined) return null;
  const name = normalizeMachineNickname(entry.name);
  if (name === "") return null;
  // Unchosen, the color is the one the source account shows, from its id.
  const color =
    entry.color ?? assignMachineColors([sourceEnvironmentId], nicknames).get(sourceEnvironmentId);
  const icon =
    entry.icon ??
    (isEnvironmentMachineKind(record.environmentIcon) ? record.environmentIcon : undefined);
  return {
    name,
    updatedAt: entry.updatedAt,
    ...(color === undefined ? {} : { color }),
    ...(icon === undefined ? {} : { icon }),
    ...(entry.short === undefined ? {} : { short: entry.short }),
  };
}

const readText = (path: string) => NodeFSP.readFile(path, "utf8").catch(() => null);

/**
 * Writes the seed for a new account from the source account's server state folder. True
 * when a seed was written; false when there is nothing to copy, or the target already had a
 * seed or applied one (a reused "Add account" home).
 */
export async function writeAccountMachineSeed(input: {
  readonly sourceStateDir: string;
  readonly targetStateDir: string;
}): Promise<boolean> {
  const seeded = await NodeFSP.access(
    NodePath.join(input.targetStateDir, MACHINE_IDENTITY_SEEDED_FILE),
  ).then(
    () => true,
    () => false,
  );
  if (seeded) return false;
  const sourceId = (await readText(NodePath.join(input.sourceStateDir, "environment-id")))?.trim();
  const entry = machineIdentitySeed(
    await readText(NodePath.join(input.sourceStateDir, "settings.json")),
    sourceId ?? "",
  );
  if (entry === null) return false;
  await NodeFSP.mkdir(input.targetStateDir, { recursive: true });
  try {
    await NodeFSP.writeFile(
      NodePath.join(input.targetStateDir, MACHINE_IDENTITY_SEED_FILE),
      `${JSON.stringify({ version: 1, entry })}\n`,
      { flag: "wx" },
    );
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/** The environment id kept in a server state folder, or null before its server first ran. */
export async function readEnvironmentId(stateDir: string): Promise<string | null> {
  const text = (await readText(NodePath.join(stateDir, "environment-id")))?.trim();
  return text === undefined || text === "" ? null : text;
}
