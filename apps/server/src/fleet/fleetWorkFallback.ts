/**
 * A Tailscale address that only this server's work calls may fall back to, for
 * a machine added over Persi alone.
 *
 * It is kept beside `studio-fleet.json`, never inside it. A Tailscale address
 * in the machine's own entry does more than carry traffic: open windows pair
 * with the machine by themselves and phones are offered it as a route, and both
 * open new sessions there. Here the entry stays as it was, so nothing that
 * reads it can tell the difference. Only `RemoteStudioMcpClient` asks for this
 * address, with worker access the owner already allowed. Anything unreadable,
 * out of date or unexpected here means there is no fallback.
 */
import {
  teamRulesMachineLinkRefusal,
  teamRulesMachineRefusal,
  teamRulesReachRefusal,
} from "@specweave-studio/shared/teamRules";

import {
  FLEET_WORK_FALLBACK_FILE,
  FleetError,
  type FleetTarget,
  parseFleetConfig,
  readFleetConfigSource,
  readPrivateFleetFile,
} from "../studioFleet.ts";
import { writePrivateFleetFile } from "../studioFleetJoin.ts";
import { readMachineTeamRules } from "../teamRules/TeamRules.ts";
import { parseFleetOrigin } from "./fleetOrigin.ts";
import { type FleetLink, makeFleetAddressBook, reachFleetMachine } from "./fleetTransport.ts";

export class FleetWorkFallbackError extends Error {}

const refuse = (message: string): never => {
  throw new FleetWorkFallbackError(message);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface Fallback {
  readonly environmentId: string;
  /** The Persi address the machine had when this was saved; another one ends the fallback. */
  readonly connectUrl: string;
  readonly tailscaleUrl: string;
}

const isOrigin = (value: unknown, transport: "tailnet" | "connect"): value is string => {
  if (typeof value !== "string") return false;
  const parsed = parseFleetOrigin(value);
  return parsed?.transport === transport && parsed.origin === value;
};

/** Every saved fallback. Throws when the file is not exactly what this module writes. */
async function readFallbacks(baseDir: string): Promise<ReadonlyArray<Fallback>> {
  const source = await readPrivateFleetFile(baseDir, FLEET_WORK_FALLBACK_FILE);
  if (source === null) return [];
  if (!isRecord(source) || source.version !== 1 || !Array.isArray(source.machines))
    throw new FleetError("config");
  const fallbacks = source.machines.map((entry: unknown): Fallback => {
    if (
      !isRecord(entry) ||
      typeof entry.environmentId !== "string" ||
      !isOrigin(entry.connectUrl, "connect") ||
      !isOrigin(entry.tailscaleUrl, "tailnet")
    )
      throw new FleetError("config");
    return {
      environmentId: entry.environmentId,
      connectUrl: entry.connectUrl,
      tailscaleUrl: entry.tailscaleUrl,
    };
  });
  if (new Set(fallbacks.map((entry) => entry.environmentId)).size !== fallbacks.length)
    throw new FleetError("config");
  return fallbacks;
}

const writeFallbacks = (baseDir: string, machines: ReadonlyArray<Fallback>) =>
  writePrivateFleetFile(baseDir, FLEET_WORK_FALLBACK_FILE, { version: 1, machines });

type Entry = Pick<FleetTarget, "url" | "connectUrl" | "environmentId">;

const isConnectOnly = (target: Entry) =>
  target.connectUrl === undefined && parseFleetOrigin(target.url)?.transport === "connect";

/** The address saved for `target` as it is configured now, or undefined. Never throws. */
export async function readFleetWorkFallback(
  baseDir: string,
  target: Entry,
): Promise<string | undefined> {
  if (!isConnectOnly(target)) return undefined;
  const fallbacks = await readFallbacks(baseDir).catch((): ReadonlyArray<Fallback> => []);
  return fallbacks.find(
    (entry) =>
      entry.environmentId === String(target.environmentId) && entry.connectUrl === target.url,
  )?.tailscaleUrl;
}

/** The configured machine by id, else by its one matching name. Reads the list, never writes it. */
async function findMachine(baseDir: string, name: string) {
  const source = await readFleetConfigSource(baseDir);
  if (source === null) return refuse("No other machines are configured here.");
  const { machines } = parseFleetConfig(source, { tolerant: true });
  const wanted = name.trim().toLowerCase();
  const byId = machines.find((machine) => machine.id === wanted);
  const named = machines.filter((machine) => machine.label.trim().toLowerCase() === wanted);
  if (byId === undefined && named.length > 1)
    return refuse("More than one configured machine has that name. Use its id from `fleet list`.");
  const target = byId ?? named[0] ?? refuse("No configured machine has that name.");
  return { target, machines };
}

export interface FleetWorkFallbackResult {
  readonly id: string;
  readonly label: string;
  readonly environmentId: string;
  readonly tailscaleUrl: string;
  /** checked: it can be saved, and nothing was written. */
  readonly change: "saved" | "unchanged" | "checked";
}

/**
 * Saves the fallback after the address answers as the configured machine. No
 * credential is read, sent or written.
 */
export async function addFleetWorkFallback(input: {
  readonly baseDir: string;
  readonly machine: string;
  readonly address: string;
  readonly link: FleetLink;
  /** Verify only; write nothing. */
  readonly check?: boolean | undefined;
}): Promise<FleetWorkFallbackResult> {
  const rules = (input.link.teamRules ?? readMachineTeamRules)();
  // With Connect turned off the fallback is never used either, so none is saved.
  const linkRefused = teamRulesMachineLinkRefusal(rules) ?? teamRulesReachRefusal(rules, "connect");
  if (linkRefused !== null) throw new FleetError("team-rules", linkRefused.message);

  const address = parseFleetOrigin(input.address.trim());
  if (address === null || address.transport !== "tailnet")
    return refuse(
      "The address must be the machine's private https://<name>.ts.net address, with no path, query or credentials.",
    );
  const { target, machines } = await findMachine(input.baseDir, input.machine);
  if (!isConnectOnly(target))
    return refuse(`${target.label} already has a Tailscale address of its own.`);
  if (machines.some((other) => other.url === address.origin))
    return refuse("Another configured machine already uses this address.");

  // No token is passed, so none is sent. The empty address book forces a live answer.
  const reached = await reachFleetMachine(
    { ...input.link, book: makeFleetAddressBook() },
    { url: address.origin, environmentId: target.environmentId },
  );
  const peerRefused = teamRulesMachineRefusal(rules, {
    label: reached.machineName ?? target.label,
    fingerprint: reached.peerRules?.teamRules?.fingerprint,
  });
  if (peerRefused !== null) throw new FleetError("team-rules", peerRefused.message);

  const entry: Fallback = {
    environmentId: String(target.environmentId),
    connectUrl: target.url,
    tailscaleUrl: address.origin,
  };
  const result = {
    id: target.id,
    label: target.label,
    environmentId: entry.environmentId,
    tailscaleUrl: entry.tailscaleUrl,
  };
  if ((await readFleetWorkFallback(input.baseDir, target)) === entry.tailscaleUrl)
    return { ...result, change: "unchanged" };
  // Read strictly here: a file this module did not write is never replaced.
  const saved = await readFallbacks(input.baseDir);
  if (input.check) return { ...result, change: "checked" };
  // The check can take seconds: the machine may have been removed or moved meanwhile.
  const { machines: now } = await findMachine(input.baseDir, target.id);
  if (!now.some((m) => m.environmentId === target.environmentId && m.url === target.url))
    return refuse("The machine changed during the check. Nothing was saved; try again.");
  await writeFallbacks(input.baseDir, [
    ...saved.filter((other) => other.environmentId !== entry.environmentId),
    entry,
  ]);
  return { ...result, change: "saved" };
}

/** Forgets the fallback of one environment; whether there was one. */
export async function removeFleetWorkFallback(
  baseDir: string,
  environmentId: string,
): Promise<boolean> {
  const saved = await readFallbacks(baseDir);
  const kept = saved.filter((entry) => entry.environmentId !== environmentId);
  if (kept.length === saved.length) return false;
  await writeFallbacks(baseDir, kept);
  return true;
}

/** `removeFleetWorkFallback` for a configured machine named by id or name. */
export async function removeFleetWorkFallbackOf(baseDir: string, machine: string) {
  const { target } = await findMachine(baseDir, machine);
  return {
    label: target.label,
    removed: await removeFleetWorkFallback(baseDir, String(target.environmentId)),
  };
}
