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
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  Jarvis2NativeRequestSchema,
  type Jarvis2LayoutOrientation,
  type Jarvis2NativeElementInfo,
  type Jarvis2NativeEvent,
  type Jarvis2NativeRequest,
  type Jarvis2PermissionSnapshot,
  type Jarvis2ProposedAction,
} from "@specweave-studio/shared/jarvis2/safetyAndCommands";

export interface Jarvis2ScreenLook {
  readonly bundleId: string;
  readonly appName: string;
  readonly windowTitle: string;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly displayOriginX?: number;
  readonly displayOriginY?: number;
  readonly imageWidth?: number;
  readonly imageHeight?: number;
  readonly axSummary: string;
  readonly hasScreenshot: boolean;
  readonly layoutOrientation: Jarvis2LayoutOrientation | null;
  readonly screenHash?: string;
  readonly screenshotBase64?: string | null;
  readonly captureMs?: number;
}

export interface Jarvis2ScreenFingerprint {
  readonly bundleId: string;
  readonly appName: string;
  readonly windowTitle: string;
  readonly screenHash: string;
}

export interface Jarvis2ExecutionReceipt {
  readonly ok: boolean;
  readonly detail: string;
}

export interface Jarvis2VoicePermissionRequestResult {
  readonly ok: boolean;
  readonly detail: string;
  readonly permissions: Jarvis2PermissionSnapshot | null;
}

export const JARVIS2_VOICE_PERMISSION_PROMPT_TIMEOUT_MS = 120_000;

export interface Jarvis2ExecuteOptions {
  /** open_url only: the user approved this exact step with a physical click. */
  readonly approvedLocal?: boolean;
}

export interface Jarvis2PlatformAdapter {
  readonly rollout: Jarvis2PlatformRollout;
  readonly openApp: (canonicalApp: string) => Promise<Jarvis2ExecutionReceipt>;
  /** Where the installed Persi release is, checked by bundle id. Opens nothing. */
  readonly locatePersi?: () => Promise<Jarvis2ExecutionReceipt>;
  /** Launches or brings forward only the installed Persi release, checked by bundle id. */
  readonly openPersi?: () => Promise<Jarvis2ExecutionReceipt>;
  readonly captureLook: (
    includeAx: boolean,
    options?: { readonly includeScreenshot?: boolean },
  ) => Promise<Jarvis2ScreenLook>;
  readonly screenFingerprint?: () => Promise<Jarvis2ScreenFingerprint | null>;
  readonly elementAtPoint?: (x: number, y: number) => Promise<Jarvis2NativeElementInfo | null>;
  /** The element under the live pointer, where a scroll lands; null when none can be read. */
  readonly elementUnderPointer?: () => Promise<Jarvis2NativeElementInfo | null>;
  readonly permissions?: () => Promise<Jarvis2PermissionSnapshot | null>;
  readonly requestVoicePermissions?: (options?: {
    readonly includeSpeech?: boolean;
  }) => Promise<Jarvis2VoicePermissionRequestResult>;
  readonly executeAction: (
    action: Jarvis2ProposedAction,
    options?: Jarvis2ExecuteOptions,
  ) => Promise<Jarvis2ExecutionReceipt>;
  readonly cancelTurn?: () => Promise<void>;
  readonly haltExecution: () => Promise<void>;
  readonly showHud?: (statusText: string) => Promise<void>;
  readonly hideHud?: () => Promise<void>;
  readonly showApproval?: (approvalId: string, summary: string, reason: string) => Promise<void>;
  readonly hideApproval?: () => Promise<void>;
  readonly startTakeoverMonitor?: () => Promise<void>;
  readonly stopTakeoverMonitor?: () => Promise<void>;
}

export interface Jarvis2HelperPipeTransport {
  readonly send: (
    request: Jarvis2NativeRequest,
    options?: { readonly timeoutMs?: number },
  ) => Promise<Jarvis2NativeEvent>;
}

const decodeNativeRequestOption = Schema.decodeUnknownOption(Jarvis2NativeRequestSchema);

/** Gesture and open requests are checked against the helper schema bounds before they are sent. */
async function sendChecked(
  transport: Jarvis2HelperPipeTransport,
  request: unknown,
): Promise<Jarvis2ExecutionReceipt> {
  const decoded = decodeNativeRequestOption(request);
  if (Option.isNone(decoded)) {
    return { ok: false, detail: "invalid_helper_request" };
  }
  return asReceipt(await transport.send(decoded.value));
}

function asReceipt(event: Jarvis2NativeEvent): Jarvis2ExecutionReceipt {
  if (event.event === "response") {
    return { ok: event.ok, detail: event.detail };
  }
  return { ok: false, detail: `unexpected_helper_event:${event.event}` };
}

export function createMacHelperAdapter(
  transport: Jarvis2HelperPipeTransport,
  options?: {
    readonly captureLook?: (
      includeAx: boolean,
      opts?: { readonly includeScreenshot?: boolean },
    ) => Promise<Jarvis2ScreenLook>;
    readonly screenFingerprint?: () => Promise<Jarvis2ScreenFingerprint | null>;
    readonly elementAtPoint?: (x: number, y: number) => Promise<Jarvis2NativeElementInfo | null>;
    readonly elementUnderPointer?: () => Promise<Jarvis2NativeElementInfo | null>;
    readonly executeAction?: (
      action: Jarvis2ProposedAction,
      options?: Jarvis2ExecuteOptions,
    ) => Promise<Jarvis2ExecutionReceipt>;
    readonly nowMs?: () => number;
  },
): Jarvis2PlatformAdapter {
  let seq = 0;
  const nextId = () => `j2-${++seq}`;
  const rollout = platformRolloutFor("darwin");
  const nowMs = options?.nowMs ?? (() => 0);

  return {
    rollout,
    openApp: async (canonicalApp) => {
      const event = await transport.send({
        id: nextId(),
        op: "open_app",
        appName: canonicalApp,
      });
      return asReceipt(event);
    },
    locatePersi: async () => asReceipt(await transport.send({ id: nextId(), op: "locate_persi" })),
    openPersi: async () => asReceipt(await transport.send({ id: nextId(), op: "open_persi" })),
    captureLook: async (includeAx, lookOptions) => {
      if (options?.captureLook !== undefined) {
        return options.captureLook(includeAx, lookOptions);
      }
      const event = await transport.send({
        id: nextId(),
        op: "capture_look",
        includeAx,
        includeScreenshot: lookOptions?.includeScreenshot ?? true,
      });
      if (event.event === "response" && event.look !== undefined && event.look !== null) {
        const payload = event.look;
        const layoutOrientation: Jarvis2LayoutOrientation | null =
          payload.zones.length > 0 || payload.layoutSummary.length > 0
            ? {
                bundleId: payload.bundleId,
                appName: payload.appName,
                windowTitle: payload.windowTitle,
                viewportWidth: payload.viewportWidth,
                viewportHeight: payload.viewportHeight,
                regions: payload.zones.map((z) => ({
                  zone: z.zone,
                  label: z.label,
                  x: z.frame.x,
                  y: z.frame.y,
                  width: z.frame.width,
                  height: z.frame.height,
                })),
                summary: payload.layoutSummary,
                capturedAtMs: nowMs(),
              }
            : null;
        return {
          bundleId: payload.bundleId,
          appName: payload.appName,
          windowTitle: payload.windowTitle,
          viewportWidth: payload.viewportWidth,
          viewportHeight: payload.viewportHeight,
          ...(payload.displayOriginX !== undefined
            ? { displayOriginX: payload.displayOriginX }
            : {}),
          ...(payload.displayOriginY !== undefined
            ? { displayOriginY: payload.displayOriginY }
            : {}),
          ...(payload.imageWidth !== undefined ? { imageWidth: payload.imageWidth } : {}),
          ...(payload.imageHeight !== undefined ? { imageHeight: payload.imageHeight } : {}),
          axSummary: payload.axSummary,
          hasScreenshot:
            typeof payload.screenshotBase64 === "string" && payload.screenshotBase64.length > 0,
          layoutOrientation,
          screenHash: payload.screenHash,
          screenshotBase64: payload.screenshotBase64 ?? null,
          captureMs: payload.captureMs,
        };
      }
      return {
        bundleId: "unknown",
        appName: "Unknown",
        windowTitle: "",
        viewportWidth: 0,
        viewportHeight: 0,
        axSummary: event.event === "response" ? event.detail : "",
        hasScreenshot: false,
        layoutOrientation: null,
      };
    },
    screenFingerprint: async () => {
      if (options?.screenFingerprint !== undefined) {
        return options.screenFingerprint();
      }
      const event = await transport.send({
        id: nextId(),
        op: "screen_fingerprint",
      });
      if (
        event.event === "response" &&
        event.ok &&
        event.look !== undefined &&
        event.look !== null
      ) {
        return {
          bundleId: event.look.bundleId,
          appName: event.look.appName,
          windowTitle: event.look.windowTitle,
          screenHash: event.look.screenHash,
        };
      }
      return null;
    },
    elementAtPoint: async (x, y) => {
      if (options?.elementAtPoint !== undefined) {
        return options.elementAtPoint(x, y);
      }
      const event = await transport.send({
        id: nextId(),
        op: "element_at_point",
        x,
        y,
      });
      if (
        event.event === "response" &&
        event.ok &&
        event.element !== undefined &&
        event.element !== null
      ) {
        return event.element;
      }
      return null;
    },
    elementUnderPointer: async () => {
      if (options?.elementUnderPointer !== undefined) {
        return options.elementUnderPointer();
      }
      const event = await transport.send({ id: nextId(), op: "element_under_pointer" });
      if (
        event.event === "response" &&
        event.ok &&
        event.element !== undefined &&
        event.element !== null
      ) {
        return event.element;
      }
      return null;
    },
    permissions: async () => {
      const event = await transport.send({
        id: nextId(),
        op: "permissions",
      });
      if (
        event.event === "response" &&
        event.permissions !== undefined &&
        event.permissions !== null
      ) {
        return event.permissions;
      }
      return null;
    },
    requestVoicePermissions: async (reqOptions) => {
      const event = await transport.send(
        {
          id: nextId(),
          op: "request_voice_permissions",
          includeSpeech: reqOptions?.includeSpeech ?? true,
        },
        { timeoutMs: JARVIS2_VOICE_PERMISSION_PROMPT_TIMEOUT_MS },
      );
      if (event.event === "response") {
        return {
          ok: event.ok,
          detail: event.detail,
          permissions: event.permissions ?? null,
        };
      }
      return {
        ok: false,
        detail: `unexpected_helper_event:${event.event}`,
        permissions: null,
      };
    },
    executeAction: async (action, executeOptions) => {
      if (options?.executeAction !== undefined) {
        return executeOptions === undefined
          ? options.executeAction(action)
          : options.executeAction(action, executeOptions);
      }
      switch (action.kind) {
        case "open_app":
          if (!action.targetApp) return { ok: false, detail: "missing_target_app" };
          return asReceipt(
            await transport.send({ id: nextId(), op: "open_app", appName: action.targetApp }),
          );
        case "focus_app":
          if (!action.targetApp) return { ok: false, detail: "missing_target_app" };
          return asReceipt(
            await transport.send({ id: nextId(), op: "focus_app", appName: action.targetApp }),
          );
        case "click":
          if (action.x === undefined || action.y === undefined) {
            return { ok: false, detail: "missing_click_coordinates" };
          }
          return asReceipt(
            await transport.send({ id: nextId(), op: "click", x: action.x, y: action.y }),
          );
        case "type_text":
          if (!action.text) return { ok: false, detail: "missing_text" };
          return asReceipt(
            await transport.send({ id: nextId(), op: "type_text", text: action.text }),
          );
        case "hotkey":
          if (!action.hotkey) return { ok: false, detail: "missing_hotkey" };
          return asReceipt(
            await transport.send({ id: nextId(), op: "hotkey", hotkey: action.hotkey }),
          );
        case "scroll":
          return asReceipt(
            await transport.send({
              id: nextId(),
              op: "scroll",
              deltaX: action.deltaX ?? 0,
              deltaY: action.deltaY ?? 0,
            }),
          );
        case "move_pointer":
          if (action.x === undefined || action.y === undefined) {
            return { ok: false, detail: "missing_pointer_coordinates" };
          }
          return sendChecked(transport, {
            id: nextId(),
            op: "move_pointer",
            x: action.x,
            y: action.y,
          });
        case "drag":
          if (
            action.x === undefined ||
            action.y === undefined ||
            action.toX === undefined ||
            action.toY === undefined
          ) {
            return { ok: false, detail: "missing_drag_coordinates" };
          }
          return sendChecked(transport, {
            id: nextId(),
            op: "drag",
            x: action.x,
            y: action.y,
            toX: action.toX,
            toY: action.toY,
          });
        case "draw":
          if (action.points === undefined) return { ok: false, detail: "missing_draw_points" };
          return sendChecked(transport, {
            id: nextId(),
            op: "draw",
            points: action.points.map((p) => ({ x: p.x, y: p.y })),
          });
        case "open_url":
          if (!action.url) return { ok: false, detail: "missing_url" };
          return sendChecked(transport, {
            id: nextId(),
            op: "open_url",
            url: action.url,
            ...(executeOptions?.approvedLocal === true ? { approvedLocal: true } : {}),
          });
        case "open_path":
          if (!action.path) return { ok: false, detail: "missing_path" };
          return sendChecked(transport, { id: nextId(), op: "open_path", path: action.path });
        default:
          return { ok: false, detail: `mac_helper_action_unwired:${action.kind}` };
      }
    },
    cancelTurn: async () => {
      await transport.send({ id: nextId(), op: "cancel_turn" });
    },
    haltExecution: async () => {
      await transport.send({ id: nextId(), op: "halt" });
    },
    showHud: async (statusText) => {
      await transport.send({ id: nextId(), op: "show_hud", statusText });
    },
    hideHud: async () => {
      await transport.send({ id: nextId(), op: "hide_hud" });
    },
    showApproval: async (approvalId, summary, reason) => {
      await transport.send({ id: nextId(), op: "show_approval", approvalId, summary, reason });
    },
    hideApproval: async () => {
      await transport.send({ id: nextId(), op: "hide_approval" });
    },
    startTakeoverMonitor: async () => {
      await transport.send({ id: nextId(), op: "start_takeover_monitor" });
    },
    stopTakeoverMonitor: async () => {
      await transport.send({ id: nextId(), op: "stop_takeover_monitor" });
    },
  };
}

function createPlannedPlatformStub(
  platform: Exclude<Jarvis2Platform, "macos">,
): Jarvis2PlatformAdapter {
  const rollout = platformRolloutFor(platform === "windows" ? "win32" : "linux");
  const notReady = `Persi Jarvis on ${platform} is ${rollout.status} (priority #${rollout.priorityRank}; Mac ships first).`;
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
