import {
  parseConfigPatch,
  type LiveAgentBridge,
  type LiveAgentBridgeResult,
  type LiveAgentConfig,
  type LiveAgentConfigPatch,
} from "@specweave-studio/shared/liveAgent/protocol";

import { shortcutAfter, type LiveAgentShortcut } from "./liveAgentShortcut.ts";

type Result = LiveAgentBridgeResult<
  LiveAgentConfig & { readonly shortcutTaken?: true; readonly altGrClash?: boolean }
>;
const unavailable = { ok: false, error: "unavailable" } as const;
const taken = { ok: false, error: "shortcut_taken" } as const;

/**
 * One queue for all app windows. A read or a later save must not see a half-installed shortcut.
 * On Windows a read or save also says whether the saved talk shortcut types a character with
 * AltGr on the active keyboard layout (`altGrClash`); elsewhere it never asks. `platform` is the
 * host's, which main passes; left out, the bridge reads as on macOS, whatever runs the tests.
 */
export function makeLiveAgentSettingsBridge(
  server: Pick<LiveAgentBridge, "getConfig" | "saveConfig">,
  shortcut: LiveAgentShortcut,
  onSaved: (config: LiveAgentConfig | null) => void,
  platform: NodeJS.Platform = "darwin",
) {
  let tail = Promise.resolve();
  let saving = 0;
  let closed = false;
  const enqueue = (work: () => Promise<Result>): Promise<Result> => {
    const result = tail.then(() => (closed ? unavailable : work())).catch(() => unavailable);
    tail = result.then(() => undefined);
    return result;
  };

  // Off Windows the result passes through as it is, with no extra wait.
  const withAltGr = (result: Result): Result | Promise<Result> => {
    if (platform !== "win32" || !result.ok) return result;
    const value = result.value;
    // A failed or missing check leaves the result as it was: absent means no warning.
    return Promise.resolve()
      .then(() => shortcut.altGrClash(value.shortcut))
      .then(
        (altGrClash): Result =>
          altGrClash === undefined ? result : { ok: true, value: { ...value, altGrClash } },
        () => result,
      );
  };

  const persist = async (patch: LiveAgentConfigPatch): Promise<Result> => {
    const result = await server.saveConfig(patch).catch(() => unavailable);
    // Any write (including a restore) can invalidate a session's grant.
    onSaved(result.ok ? result.value : null);
    return result;
  };

  const save = async (patch: LiveAgentConfigPatch): Promise<Result> => {
    // Turning off must still work during recording or if the initial read fails.
    const current = patch.enabled === false ? null : await server.getConfig();
    if (closed || (current && !current.ok)) return unavailable;
    const before = current?.value ?? null;
    const wanted = shortcutAfter(patch, before) ?? null;
    // A disabled preference can still be edited while another window records.
    // Recording releases all chords temporarily, so only probe outside that interval.
    if (!wanted && patch.shortcut && !shortcut.recording() && !shortcut.admits(patch)) return taken;
    const reservation = shortcut.reserve(wanted);
    if (!reservation.ok) return taken;
    const result = await persist(patch);
    if (!result.ok) {
      reservation.rollback();
      return result;
    }
    if (reservation.commit(result.value)) return result;

    // On first enable there is no old OS registration. Restore the disabled preference
    // even if the caller supplied both enabled and shortcut. Never copy other settings.
    if (before && !before.enabled && result.value.enabled) {
      const restored = await persist({ enabled: false, shortcut: before.shortcut });
      if (!restored.ok || restored.value.enabled || restored.value.shortcut !== before.shortcut)
        return unavailable;
      shortcut.release();
    } else {
      // Recording may have cost us the original chord too. Undo the write
      // even then, without claiming the old shortcut still works.
      const retained = shortcut.retained();
      const prior = retained ?? before?.shortcut;
      if (prior === undefined) return unavailable;
      if (prior !== result.value.shortcut) {
        const restored = await persist({ shortcut: prior });
        if (!restored.ok || restored.value.shortcut !== prior) return unavailable;
      }
      if (retained === null) return unavailable;
    }
    return taken;
  };

  return {
    getConfig: () =>
      enqueue(async () => {
        const result = await server.getConfig();
        // Keep the saved settings editable even when macOS refused the saved chord.
        if (!closed && result.ok && !shortcut.sync(result.value) && !shortcut.recording())
          return withAltGr({ ok: true, value: { ...result.value, shortcutTaken: true } });
        return withAltGr(result);
      }),
    saveConfig: (input: unknown): Promise<Result> => {
      // A PC may save a Windows app share; this bridge exists there only with the switch on.
      const patch = parseConfigPatch(input, platform === "win32" ? "windows" : "macos");
      if (!patch) return Promise.resolve({ ok: false, error: "bad_request" });
      saving++;
      const work = platform === "win32" ? () => save(patch).then(withAltGr) : () => save(patch);
      return enqueue(work).finally(() => {
        saving--;
        if (closed) shortcut.release();
      });
    },
    saving: () => saving > 0,
    close: () => {
      closed = true;
      shortcut.release();
    },
  };
}
