/**
 * Live sessions and "Trust this checkout's agent settings". Only Claude,
 * Cursor and ACP agents act on the switch: Claude and Cursor leave the
 * checkout's settings unloaded, every ACP agent is told the folder is
 * untrusted for Gemini, and Claude Agent and Cursor over ACP are refused.
 * Other drivers never see the flag, so a trust change leaves their sessions
 * and load keys alone.
 */
import type { ProviderAdapterV2RuntimePolicy } from "./ProviderAdapter.ts";

const COVERED_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "cursor", "acpRegistry"]);

/** Whether `driver` acts on the checkout trust switch. */
export const checkoutTrustCoversDriver = (driver: string): boolean => COVERED_DRIVERS.has(driver);

/**
 * Why a reused session that fixes its settings at start must restart: its
 * checkout trust changed (with or without its access mode, so the wait for
 * background work is never skipped), only its access mode changed, or neither.
 */
const sameDirList = (
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): boolean => {
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

export const sessionPolicyChange = (
  live: {
    readonly runtimeMode: ProviderAdapterV2RuntimePolicy["runtimeMode"];
    readonly projectSettingsUntrusted: boolean;
    readonly projectAdditionalDirectories?: ReadonlyArray<string> | undefined;
  },
  policy: ProviderAdapterV2RuntimePolicy,
): "runtime_mode" | "checkout_trust" | null =>
  live.projectSettingsUntrusted !== (policy.projectSettingsUntrusted === true)
    ? "checkout_trust"
    : live.runtimeMode !== policy.runtimeMode ||
        !sameDirList(live.projectAdditionalDirectories, policy.projectAdditionalDirectories)
      ? "runtime_mode"
      : null;

/** A trust change waits for background work as well as turns, so a shell or subagent is not cut. */
export const CHECKOUT_TRUST_BUSY =
  "This checkout's agent settings trust changed. Persi restarts the session when the turns and background work still running on it finish. Send this message again then.";
