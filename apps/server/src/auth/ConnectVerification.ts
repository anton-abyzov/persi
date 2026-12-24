// @effect-diagnostics nodeBuiltinImport:off - fixed system policy path and ownership checks, like TeamRules.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import {
  type ConnectVerification,
  type VerificationGrant,
  hasVerification,
  verifyConnectPolicy,
} from "@specweave-studio/shared/connectVerification";
import { teamRulesMachinePath } from "@specweave-studio/shared/teamRules";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { CLOUD_LINKED_USER_ID } from "../cloud/config.ts";
import type * as ServerSecretStore from "./ServerSecretStore.ts";

export const verificationRequired = "Independent verification is required for this machine.";
type Source = ConnectVerification | "off" | "blocked";
type Reader = () => Promise<Source>;
export interface MachineVerification {
  readonly status: "off" | "blocked" | "active";
  readonly allows: (purpose: VerificationGrant["purpose"], key?: string | null) => boolean;
}

const off: MachineVerification = { status: "off", allows: () => true };
const blocked: MachineVerification = { status: "blocked", allows: () => false };

/** Stable across relinking and a lost environment id. Separate OS accounts
 * and independent installations on one host must never inherit one another's policy. */
export function verificationDirectory(stateDir: string, platform: NodeJS.Platform) {
  let canonical: string;
  try {
    canonical = NodeFS.realpathSync(stateDir);
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) throw cause;
    canonical = NodePath.resolve(stateDir);
  }
  const instance = NodeCrypto.createHash("sha256").update(canonical).digest("hex");
  return NodePath.join(NodePath.dirname(teamRulesMachinePath(platform)), "connect-" + instance);
}

function trustedEntry(target: string, directory: boolean, platform: NodeJS.Platform) {
  const stat = NodeFS.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (
    !(directory ? stat.isDirectory() : stat.isFile()) ||
    (platform !== "win32" && (stat.uid !== 0 || (stat.mode & 0o022) !== 0))
  )
    throw new Error();
  return stat;
}

/** The system directory itself opts in. An empty directory, a missing file,
 * wrong ownership, invalid approval or an unreadable policy never turns it off.
 * On Windows the administrator provisions the ProgramData ACL. */
export function policyReader(stateDir: string, platform: NodeJS.Platform): Reader {
  try {
    return readPolicyDirectory(verificationDirectory(stateDir, platform), platform);
  } catch {
    return async () => "blocked";
  }
}

export function readPolicyDirectory(dir: string, platform: NodeJS.Platform): Reader {
  const file = NodePath.join(dir, "policy.json");
  let enabled = false;
  let previous: { text: string; policy: Promise<Source> } | undefined;
  return async () => {
    try {
      if (!trustedEntry(dir, true, platform)) return enabled ? "blocked" : "off";
      enabled = true;
      if (!trustedEntry(NodePath.dirname(dir), true, platform)) return "blocked";
      const entry = trustedEntry(file, false, platform);
      if (!entry || entry.size > 32_768) return "blocked";
      const text = NodeFS.readFileSync(file, "utf8");
      if (previous?.text !== text) {
        previous = { text, policy: verifyConnectPolicy(text).catch(() => "blocked" as const) };
      }
      return await previous.policy;
    } catch {
      // An invalid first entry is still an opt-in. Removing it cannot restore remote access.
      enabled = true;
      return "blocked";
    }
  };
}

// Tests supply an isolated policy through the same session-store layer.
export const VerificationReader = Context.Reference<
  (stateDir: string, platform: NodeJS.Platform) => Reader
>("persi/auth/VerificationReader", { defaultValue: () => policyReader });

export function machineVerification(
  read: Reader,
  environmentId: string,
  secrets: ServerSecretStore.ServerSecretStore["Service"],
): Effect.Effect<MachineVerification> {
  return Effect.gen(function* () {
    const policy = yield* Effect.tryPromise(read).pipe(
      Effect.orElseSucceed(() => "blocked" as const),
    );
    if (policy === "off") return off;
    if (policy === "blocked") return blocked;
    const owner = yield* secrets
      .get(CLOUD_LINKED_USER_ID)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(owner) || new TextDecoder().decode(owner.value) !== policy.userId)
      return blocked;
    const now = (yield* Clock.currentTimeMillis) / 1000;
    if (
      now < policy.issuedAt ||
      now >= policy.expiresAt ||
      !policy.grants.some((grant) => grant.destination === environmentId)
    )
      return blocked;
    return {
      status: "active",
      allows: (purpose, key) => hasVerification(policy, now, purpose, key, environmentId),
    } satisfies MachineVerification;
  });
}

export function verifiedDevice(state: MachineVerification, key: string): boolean {
  return state.status === "off" || (key.startsWith("jkt:") && state.allows("device", key.slice(4)));
}

/** The local desktop and the process-local CLI additionally require a
 * direct request from this machine. No other bearer, old cookie or dev token
 * is a recovery credential. A device approval never promotes a worker. */
export function verifiedSession(
  state: MachineVerification,
  row: {
    readonly method: string;
    readonly subject: string;
    readonly proofKeyThumbprint?: string | null | undefined;
    readonly principal?: { readonly kind: string } | null | undefined;
    readonly client: { readonly deviceType: string };
  },
  inMemory: boolean,
): boolean {
  if (state.status === "off") return true;
  if (row.method !== "dpop-access-token" || !row.proofKeyThumbprint) {
    return (
      row.method === "bearer-access-token" &&
      !row.proofKeyThumbprint &&
      row.principal?.kind === "device" &&
      ((row.subject === "desktop-bootstrap" && row.client.deviceType !== "bot") ||
        (row.subject === "local-cli-credential" && inMemory))
    );
  }
  const key = row.proofKeyThumbprint;
  if (row.subject === "mcp-client") return state.allows("worker", key);
  if (row.principal?.kind === "coordinator") return state.allows("management", key);
  return (
    (row.subject === "cloud-connect" || row.subject.startsWith("phone-link:")) &&
    state.allows("device", key)
  );
}
