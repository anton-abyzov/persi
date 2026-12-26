/**
 * Flag-gated (`JARVIS_2_ENABLED`) desktop main-process registration for Jarvis 2.
 *
 * - Off by default: registers zero hotkeys, opens zero windows, spawns zero native helpers,
 *   and leaves legacy `DesktopLiveAgent` completely undisturbed.
 * - When enabled: wires the isolated platform adapter (Mac first, Windows next, Linux after),
 *   mutual-exclusion lock, and echo-safe voice coordinator without touching `liveAgent`.
 */
import { HostProcessEnvironment, HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import {
  JARVIS2_DEFAULT_CONFIG,
  JARVIS2_ENV_FLAG,
  isJarvis2Enabled,
  platformRolloutFor,
  type Jarvis2PlatformRollout,
} from "@specweave-studio/shared/jarvis2/protocol";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { createPlatformAdapterForHost } from "./Jarvis2HelperPipe.ts";
import { Jarvis2EngineLock, Jarvis2TurnEngine } from "./Jarvis2TurnEngine.ts";
import { Jarvis2VoiceCoordinator } from "./Jarvis2VoiceCoordinator.ts";

export interface Jarvis2DesktopStatus {
  readonly flagName: string;
  readonly enabled: boolean;
  readonly separateFromLiveAgent: true;
  readonly platform: Jarvis2PlatformRollout;
  readonly lockOwner: "none" | "legacy" | "jarvis2";
}

class DesktopJarvis2 extends Context.Service<
  DesktopJarvis2,
  {
    readonly status: Effect.Effect<Jarvis2DesktopStatus>;
  }
>()("@specweave-studio/desktop/jarvis2/Jarvis2DesktopService/DesktopJarvis2") {}

const make = Effect.gen(function* () {
  const hostEnv = yield* HostProcessEnvironment;
  const hostPlatform = yield* HostProcessPlatform;
  const enabled = isJarvis2Enabled(hostEnv);
  const platform = platformRolloutFor(hostPlatform);
  const lock = new Jarvis2EngineLock();

  // Only instantiate runtime wiring when explicitly enabled via JARVIS_2_ENABLED=1.
  if (enabled) {
    const adapter = createPlatformAdapterForHost(hostPlatform);
    const voice = new Jarvis2VoiceCoordinator({
      transport: {
        startListening: async () => {},
        stopListening: async () => {},
        speak: async () => {},
        stopSpeaking: async () => {},
      },
      speechEngine: JARVIS2_DEFAULT_CONFIG.speechInput,
      voiceOutput: JARVIS2_DEFAULT_CONFIG.voiceOutput,
      voiceName: JARVIS2_DEFAULT_CONFIG.voiceName,
      halfDuplexEchoSafe: JARVIS2_DEFAULT_CONFIG.halfDuplexEchoSafe,
    });
    const clock = yield* Clock.Clock;
    const nowMs = () => clock.currentTimeMillisUnsafe();
    // Keep engine ready for future flag-gated IPC invocation without registering any global shortcut yet.
    const _engine = new Jarvis2TurnEngine({
      adapter,
      voice,
      lock,
      nowMs,
      requestPlan: async () => ({ replyText: "", actions: [] }),
      awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
    });
    void _engine;
  }

  return DesktopJarvis2.of({
    status: Effect.sync(() => ({
      flagName: JARVIS2_ENV_FLAG,
      enabled,
      separateFromLiveAgent: true as const,
      platform,
      lockOwner: lock.currentOwner,
    })),
  });
});

export const layer = Layer.effect(DesktopJarvis2, make);
