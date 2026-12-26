import {
  OrchestratorMcpFailure,
  type MachineNeeds,
  type OrchestratorMcpMachinePlatform,
} from "@specweave-studio/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { IosSimulatorSupport } from "../device/iosSimulatorSupport.ts";
import { XcodeBuildSupport } from "../device/xcodeBuildSupport.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ProgramSupport } from "./programSupport.ts";
import { localMachinePlatform, programsFor, resolveNeeds, unmetNeeds } from "./launchNeeds.ts";

/**
 * What this machine reports about itself to the others and to its agents:
 * its operating system and whether iOS Simulators and full Xcode builds run
 * here. Undefined without a server environment; never waits for either check.
 */
export const thisMachinePlatform: Effect.Effect<OrchestratorMcpMachinePlatform | undefined> =
  Effect.gen(function* () {
    const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    if (Option.isNone(environment)) return undefined;
    const descriptor = yield* environment.value.getDescriptor;
    // Test servers may describe themselves without a platform.
    if (descriptor.platform === undefined) return undefined;
    if (descriptor.platform.os !== "darwin")
      return localMachinePlatform(descriptor.platform, false, false);
    const simulators = yield* IosSimulatorSupport;
    const xcode = yield* XcodeBuildSupport;
    return localMachinePlatform(descriptor.platform, simulators.current(), xcode.current());
  });

/** Constrained launches refresh only the checks they require. No cached inventory. */
export const platformForNeeds = (needs: MachineNeeds | undefined) =>
  Effect.gen(function* () {
    const reported = yield* thisMachinePlatform;
    if (!needs?.length) return reported;
    // Background jobs and handoff fibers may run without the descriptor service.
    // The local process is authoritative for its own OS, never for a peer.
    const platform =
      reported ??
      localMachinePlatform(
        {
          os:
            process.platform === "win32"
              ? "windows"
              : process.platform === "darwin" || process.platform === "linux"
                ? process.platform
                : "unknown",
          arch: process.arch === "arm64" || process.arch === "x64" ? process.arch : "other",
        },
        undefined,
      );
    const support = yield* ProgramSupport;
    const observedAt = yield* Clock.currentTimeMillis;
    const programs = yield* Effect.forEach(
      programsFor(needs, platform.os),
      (name) =>
        Effect.tryPromise(() => support.check(name, platform.os)).pipe(
          Effect.timeout("2 seconds"),
          Effect.orElseSucceed(() => "unknown" as const),
          Effect.map((status) => ({ name, status, observedAt })),
        ),
      { concurrency: 3 },
    );
    const refresh = (
      probe: { refresh?: () => Promise<boolean | undefined> },
      current: boolean | undefined,
    ) =>
      probe.refresh
        ? Effect.tryPromise(probe.refresh).pipe(Effect.orElseSucceed(() => undefined))
        : Effect.succeed(current);
    const mac = platform.os === "darwin";
    return {
      ...platform,
      ...(mac && needs.includes("ios_simulator")
        ? { iosSimulators: yield* refresh(yield* IosSimulatorSupport, platform.iosSimulators) }
        : {}),
      ...(mac && needs.includes("xcode")
        ? { xcodeBuild: yield* refresh(yield* XcodeBuildSupport, platform.xcodeBuild) }
        : {}),
      ...(programs.length ? { programs, sampledAt: yield* Clock.currentTimeMillis } : {}),
    };
  });

export const requiredNeeds = (declared?: MachineNeeds, title?: string, message?: string) =>
  Effect.gen(function* () {
    const { needs, unknown, uncertain } = resolveNeeds(declared, title, message);
    if (uncertain)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: uncertain + " Nothing was started.",
      });
    if (unknown)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "Cannot verify required program " +
          unknown +
          " on any machine. This program has no supported check. Nothing was started.",
      });
    return needs.length ? needs : undefined;
  });

export const checkLocalNeeds = (needs: MachineNeeds | undefined) =>
  Effect.gen(function* () {
    if (!needs?.length) return;
    const missing = unmetNeeds(
      needs,
      yield* platformForNeeds(needs),
      yield* Clock.currentTimeMillis,
    );
    if (missing.length)
      return yield* new OrchestratorMcpFailure({
        code: "machine_unsupported",
        message:
          "This machine cannot run this work: " + missing.join(", ") + ". Nothing was started.",
      });
  });
