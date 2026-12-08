import {
  COMPUTER_USE_LOCK_APPS,
  COMPUTER_USE_SCREEN_SAVER_APPS,
  type ComputerUseActionResult,
  type ComputerUseReadiness,
  computerUseHostPlatformFor,
  isComputerUseSupportedHostPlatform,
} from "@specweave-studio/contracts";
import { teamRulesToolRefusal } from "@specweave-studio/shared/teamRules";
import * as Effect from "effect/Effect";

import { currentTeamRules } from "../teamRules/TeamRules.ts";
import type { ComputerUseBroker } from "./ComputerUseBroker.ts";

/** How long the probe waits for the desktop before it answers "busy". */
export const READINESS_PROBE_TIMEOUT_MS = 2_500;
/** Every composer on screen asks; one probe answers them all for this long. */
export const READINESS_CACHE_MS = 3_000;

/** Lock and screen saver from the frontmost app; the name itself is not returned. */
export function lockFacts(
  result: Pick<ComputerUseActionResult, "frontmostApplication">,
): Pick<ComputerUseReadiness, "locked" | "screenSaver"> {
  const front = result.frontmostApplication?.trim();
  if (front === undefined || front === "") return {};
  const screenSaver = COMPUTER_USE_SCREEN_SAVER_APPS.includes(front);
  return {
    locked: COMPUTER_USE_LOCK_APPS.includes(front),
    ...(screenSaver ? { screenSaver } : {}),
  };
}

/**
 * Builds the `computerUse.readiness` answer: team rules, then the server's
 * OS, then whether a desktop app hosts, then one `status` probe (no
 * screenshot, input or permission prompt). Probes are shared for a few
 * seconds, and one that waits behind an agent's action answers "busy" with
 * the last reading.
 */
export const makeComputerUseReadiness = (
  broker: ComputerUseBroker["Service"],
  options: {
    readonly nodePlatform: string;
    readonly timeoutMs?: number;
    readonly cacheMs?: number;
  },
) =>
  Effect.gen(function* () {
    const platform = computerUseHostPlatformFor(options.nodePlatform);
    const now = () => new Date().toISOString();
    let last: Pick<ComputerUseReadiness, "permissions" | "locked" | "screenSaver"> = {};
    const probe = broker.invoke({ kind: "status" }).pipe(
      Effect.timeoutOrElse({
        duration: options.timeoutMs ?? READINESS_PROBE_TIMEOUT_MS,
        orElse: () =>
          Effect.succeed({
            state: "busy",
            platform,
            ...last,
            checkedAt: now(),
          } satisfies ComputerUseReadiness),
      }),
      Effect.map((result): ComputerUseReadiness => {
        if ("state" in result) return result;
        last = { permissions: result.permissions, ...lockFacts(result) };
        return { state: "ready", platform, ...last, checkedAt: now() };
      }),
      Effect.catch(() => Effect.succeed({ state: "error", platform, checkedAt: now() } as const)),
    );
    const shared = yield* Effect.cachedWithTTL(probe, `${options.cacheMs ?? READINESS_CACHE_MS} millis`);
    return Effect.gen(function* () {
      const refused = teamRulesToolRefusal(yield* currentTeamRules, "computerUse");
      if (refused !== null) return { state: "team-rules", platform, checkedAt: now() } as const;
      if (!isComputerUseSupportedHostPlatform(platform))
        return { state: "unsupported", platform, checkedAt: now() } as const;
      if (!(yield* broker.hasHost)) return { state: "no-host", platform, checkedAt: now() } as const;
      return yield* shared;
    });
  });
