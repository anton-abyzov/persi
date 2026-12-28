// @effect-diagnostics nodeBuiltinImport:off - one synchronous path lookup before the server starts anything.
/**
 * Names the data folder a process was started from. Several Persi servers can run under one OS
 * user, each with its own data: the installed app, extra accounts, a second copy on a scratch
 * folder. A thread id alone does not say whose process it is, so every agent process also
 * carries its server's owner id, and cleanup stops only what carries its own (see
 * resourceTelemetry/LeftoverProcesses.ts). Not a security boundary: any program of the user
 * can set it.
 *
 * @module processOwner
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const PROCESS_OWNER_ENV = "SPECWEAVE_STUDIO_PROCESS_OWNER";
const THREAD_ID_ENV = "SPECWEAVE_STUDIO_THREAD_ID";
const KEEP_PROCESS_ENV = "PERSI_KEEP_PROCESS";

/**
 * A digest of the data folder's real path: the same through a symlink and across restarts,
 * different for a copy of the data elsewhere, and free of the spaces that `ps` cannot delimit.
 */
export function processOwnerId(stateDir: string): string {
  let real = NodePath.resolve(stateDir);
  try {
    real = NodeFS.realpathSync.native(real);
  } catch {
    // Not created yet: the path as given.
  }
  return NodeCrypto.createHash("sha256").update(real).digest("hex").slice(0, 16);
}

let own: string | undefined;

/**
 * Called once, before the server starts any process. A server opened from an agent's shell
 * inherits that agent's thread, owner, and keep flag. They are dropped, so a terminal of this
 * server is never taken for that thread's work and provider roots never inherit `PERSI_KEEP_PROCESS`.
 */
export function applyProcessOwner(stateDir: string, env: NodeJS.ProcessEnv = process.env): void {
  own = processOwnerId(stateDir);
  delete env[PROCESS_OWNER_ENV];
  delete env[THREAD_ID_ENV];
  delete env[KEEP_PROCESS_ENV];
}

/** This server's owner id; undefined until applyProcessOwner ran. Never an inherited value. */
export const ownProcessOwnerId = (): string | undefined => own;

/** The owner id for an agent's environment. */
export const processOwnerEnvironment = (): Readonly<Record<string, string>> =>
  own === undefined ? {} : { [PROCESS_OWNER_ENV]: own };
