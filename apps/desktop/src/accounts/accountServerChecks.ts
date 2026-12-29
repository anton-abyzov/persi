// @effect-diagnostics globalTimers:off globalDate:off -- Polls files, waits on startup between process starts and dates the boot, outside any Effect fiber.
import * as NodeOS from "node:os";

import {
  parseServerRuntimeState,
  supportsAccountHomes,
  type RunningServerRuntimeState,
} from "../backend/localServiceAttach.ts";

/** `DATABASE_OWNER_FILE` in apps/server/src/persistence/liveServiceOwner.ts. */
export const DATABASE_OWNER_FILE = "database-owner.json";
const RUNTIME_FILE = "server-runtime.json";
/** `BOOT_SLACK_MS` in apps/server/src/persistence/processIdentity.ts. */
const BOOT_SLACK_MS = 60_000;

export interface AccountServerGoneDependencies {
  /** The account home's `userdata` folder. */
  readonly stateDir: string;
  readonly join: (...parts: ReadonlyArray<string>) => string;
  /** Null when the file is missing or unreadable. */
  readonly readFile: (path: string) => Promise<string | null>;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly portInUse: (port: number) => Promise<boolean>;
  readonly sleep?: (ms: number) => Promise<void>;
  /** When this computer started, in wall-clock ms. */
  readonly bootedAtMs?: number;
  readonly limitMs?: number;
  readonly stepMs?: number;
}

/**
 * The pid in `database-owner.json`, or null. A record written before this boot is null too:
 * its pid can be another program's by now, as the server judges it (`liveRecordedProcess`).
 */
function ownerPid(text: string | null, bootedAtMs: number): number | null {
  if (text === null) return null;
  try {
    const { pid, startedAt } = JSON.parse(text) as { pid?: unknown; startedAt?: unknown };
    const writtenAtMs = typeof startedAt === "string" ? Date.parse(startedAt) : Number.NaN;
    if (writtenAtMs < bootedAtMs - BOOT_SLACK_MS) return null;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Resolves once no server of an earlier process runs on an account's home, so the next one
 * never opens its database beside it. A server still serving (its runtime record, a live pid
 * and its port taken) past the limit rejects. One that has stopped serving but still closes
 * the database (its `database-owner.json` names a live pid) is waited for up to the limit,
 * then passed: after a crash that pid may be another program's for good, and the new server
 * checks the record itself before it opens the database.
 */
export async function waitForAccountServerGone(deps: AccountServerGoneDependencies): Promise<void> {
  const limitMs = deps.limitMs ?? 20_000;
  const stepMs = deps.stepMs ?? 200;
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const bootedAtMs = deps.bootedAtMs ?? Date.now() - NodeOS.uptime() * 1_000;
  const holder = async (): Promise<"server" | "database" | null> => {
    const text = await deps.readFile(deps.join(deps.stateDir, RUNTIME_FILE));
    const runtime = text === null ? null : parseServerRuntimeState(text);
    // The port too: another program may have the process id by now.
    if (
      runtime !== null &&
      deps.isProcessAlive(runtime.pid) &&
      (await deps.portInUse(runtime.port))
    )
      return "server";
    const owner = ownerPid(
      await deps.readFile(deps.join(deps.stateDir, DATABASE_OWNER_FILE)),
      bootedAtMs,
    );
    return owner !== null && deps.isProcessAlive(owner) ? "database" : null;
  };
  for (let waitedMs = 0; ; waitedMs += stepMs) {
    const held = await holder();
    if (held === null) return;
    if (waitedMs >= limitMs) {
      if (held === "database") return;
      throw new Error("the account's previous server still runs");
    }
    await sleep(stepMs);
  }
}

/**
 * Whether extra accounts may start beside the main account's server: only one that knows
 * other accounts (`accountHomes` in its runtime record). Until startup has decided on that
 * server (`serverKnown`, waited for up to `waitMs`) the answer is no: a background service
 * that restarts, updates or does not answer yet may be older, and so may one no receipt names
 * (a systemd unit). The hub asks again later.
 */
export async function othersMayStart(input: {
  readonly serverKnown: Promise<void>;
  readonly waitMs: number;
  /** The attached server's record as it is now, else the one attached; null without one. */
  readonly attachedRuntime: () => Promise<RunningServerRuntimeState | null>;
}): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const known = await Promise.race([
    input.serverKnown.then(() => true),
    new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), input.waitMs))),
  ]);
  clearTimeout(timer);
  const attached = await input.attachedRuntime();
  if (attached !== null) return supportsAccountHomes(attached);
  // Without an attached server the app runs its own, which is this build.
  return known;
}
