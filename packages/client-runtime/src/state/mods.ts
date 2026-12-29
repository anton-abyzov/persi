import { WS_METHODS } from "@specweave-studio/contracts";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** What a client asks a host about its mods; spread into the server environment's atoms. */
export function createModsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    /** Studio Mods on this host; only approved mods carry their source. */
    modsList: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mods:list",
      tag: WS_METHODS.modsList,
    }),
    /** Read-only SpecWeave increments for mods with `specweave:read`. */
    modsSpecweave: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mods:specweave",
      tag: WS_METHODS.modsSpecweave,
      staleTimeMs: 0,
      idleTtlMs: 30_000,
    }),
    /** Subscription usage for mods with `usage:read`: names and percentages only. */
    modsUsage: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mods:usage",
      tag: WS_METHODS.modsUsage,
      staleTimeMs: 0,
      idleTtlMs: 30_000,
    }),
    /** Branches and linked pull requests for mods with `git:read`. */
    modsGit: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mods:git",
      tag: WS_METHODS.modsGit,
      staleTimeMs: 0,
      idleTtlMs: 30_000,
    }),
    /** One mod's files for review; the source belongs to the hash beside it. */
    modsRead: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:mods:read",
      tag: WS_METHODS.modsRead,
      staleTimeMs: 0,
      idleTtlMs: 30_000,
    }),
    /** Counts this machine's mod changes; each new value means "list again". */
    modsChanges: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:mods:changes",
      tag: WS_METHODS.modsSubscribeChanges,
    }),
    approveMod: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:mods:approve",
      tag: WS_METHODS.modsApprove,
    }),
    disableMod: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:mods:disable",
      tag: WS_METHODS.modsDisable,
    }),
    /** Downloads the catalog mod a `studio://install-mod` link names; it approves nothing. */
    installModFromLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:mods:installFromLink",
      tag: WS_METHODS.modsInstallFromLink,
    }),
  };
}
