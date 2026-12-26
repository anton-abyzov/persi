/**
 * Cross-platform adapter contract for Jarvis 2:
 * - Priority 1: macOS (`native/jarvis2-control` JSONL helper pipe)
 * - Priority 2: Windows (`planned_next` stub behind identical interface)
 * - Priority 3: Linux (`planned_after_windows` stub behind identical interface)
 */
import {
  platformRolloutFor,
  type Jarvis2Platform,
  type Jarvis2PlatformRollout,
} from "@specweave-studio/shared/jarvis2/protocol";
import type {
  Jarvis2LayoutOrientation,
  Jarvis2NativeEvent,
  Jarvis2NativeRequest,
  Jarvis2ProposedAction,
} from "@specweave-studio/shared/jarvis2/safetyAndCommands";

export interface Jarvis2ScreenLook {
  readonly bundleId: string;
  readonly appName: string;
  readonly windowTitle: string;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly axSummary: string;
  readonly hasScreenshot: boolean;
  readonly layoutOrientation: Jarvis2LayoutOrientation | null;
}

export interface Jarvis2ExecutionReceipt {
  readonly ok: boolean;
  readonly detail: string;
}

export interface Jarvis2PlatformAdapter {
  readonly rollout: Jarvis2PlatformRollout;
  readonly openApp: (canonicalApp: string) => Promise<Jarvis2ExecutionReceipt>;
  readonly captureLook: (includeAx: boolean) => Promise<Jarvis2ScreenLook>;
  readonly executeAction: (action: Jarvis2ProposedAction) => Promise<Jarvis2ExecutionReceipt>;
  readonly haltExecution: () => Promise<void>;
}

export interface Jarvis2HelperPipeTransport {
  readonly send: (request: Jarvis2NativeRequest) => Promise<Jarvis2NativeEvent>;
}

export function createMacHelperAdapter(
  transport: Jarvis2HelperPipeTransport,
  options?: {
    readonly captureLook?: (includeAx: boolean) => Promise<Jarvis2ScreenLook>;
    readonly executeAction?: (action: Jarvis2ProposedAction) => Promise<Jarvis2ExecutionReceipt>;
  },
): Jarvis2PlatformAdapter {
  let seq = 0;
  const nextId = () => `j2-${++seq}`;
  const rollout = platformRolloutFor("darwin");

  return {
    rollout,
    openApp: async (canonicalApp) => {
      const event = await transport.send({
        id: nextId(),
        op: "open_app",
        appName: canonicalApp,
      });
      if (event.event === "response") {
        return { ok: event.ok, detail: event.detail };
      }
      return { ok: false, detail: `Unexpected helper event: ${event.event}` };
    },
    captureLook: async (includeAx) => {
      if (options?.captureLook !== undefined) {
        return options.captureLook(includeAx);
      }
      const event = await transport.send({
        id: nextId(),
        op: "capture_look",
        includeAx,
      });
      return {
        bundleId: "unknown",
        appName: "Unknown",
        windowTitle: "",
        viewportWidth: 0,
        viewportHeight: 0,
        axSummary: event.event === "response" ? event.detail : "",
        hasScreenshot: event.event === "response" && event.ok,
        layoutOrientation: null,
      };
    },
    executeAction: async (action) => {
      if (options?.executeAction !== undefined) {
        return options.executeAction(action);
      }
      if (action.kind === "open_app" && action.targetApp !== undefined) {
        const event = await transport.send({
          id: nextId(),
          op: "open_app",
          appName: action.targetApp,
        });
        return event.event === "response"
          ? { ok: event.ok, detail: event.detail }
          : { ok: false, detail: "unexpected_helper_event" };
      }
      return { ok: false, detail: `mac_helper_action_unwired:${action.kind}` };
    },
    haltExecution: async () => {
      await transport.send({ id: nextId(), op: "stop_speaking" });
    },
  };
}

function createPlannedPlatformStub(platform: Exclude<Jarvis2Platform, "macos">): Jarvis2PlatformAdapter {
  const rollout = platformRolloutFor(platform === "windows" ? "win32" : "linux");
  const notReady = `Jarvis 2 on ${platform} is ${rollout.status} (priority #${rollout.priorityRank}; Mac ships first).`;
  return {
    rollout,
    openApp: async () => ({ ok: false, detail: notReady }),
    captureLook: async () => ({
      bundleId: "",
      appName: "",
      windowTitle: "",
      viewportWidth: 0,
      viewportHeight: 0,
      axSummary: notReady,
      hasScreenshot: false,
      layoutOrientation: null,
    }),
    executeAction: async () => ({ ok: false, detail: notReady }),
    haltExecution: async () => {},
  };
}

export function createPlatformAdapterForHost(
  nodePlatform: string,
  macTransport?: Jarvis2HelperPipeTransport,
): Jarvis2PlatformAdapter {
  const rollout = platformRolloutFor(nodePlatform);
  if (rollout.platform === "macos") {
    const transport: Jarvis2HelperPipeTransport = macTransport ?? {
      send: async (req) => ({
        event: "response",
        id: req.id,
        ok: false,
        detail: "native_helper_not_started",
      }),
    };
    return createMacHelperAdapter(transport);
  }
  return createPlannedPlatformStub(rollout.platform);
}
