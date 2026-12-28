/**
 * Jarvis 2 server router: evaluates honest capabilities across all four modular slots
 * (voice input, text/intent parser, planner model, output voice), enforces zero silent paid
 * fallback, builds stable-prefix Mac system prompts for unfamiliar apps (including screenshot
 * coordinate dimensions and cached layout summaries), and executes turns through an injectable
 * planner transport (offline-testable with zero live paid API calls).
 */
import {
  JARVIS2_MODEL_CATALOG,
  JARVIS2_PLATFORM_MATRIX,
  JARVIS2_PLATFORM_ORDER,
  JARVIS2_SPEECH_INPUT_CATALOG,
  JARVIS2_TEXT_PARSER_CATALOG,
  JARVIS2_VOICE_OUTPUT_CATALOG,
  type Jarvis2CapabilityState,
  type Jarvis2Config,
  type Jarvis2ModelProviderId,
} from "@specweave-studio/shared/jarvis2/protocol";
import {
  classifyJarvis2Action,
  formatJarvis2StepHistory,
  type Jarvis2LayoutOrientation,
  type Jarvis2ProposedAction,
  type Jarvis2SafetyVerdict,
  type Jarvis2StepHistoryEntry,
} from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import { buildPersiKnowledgeText } from "@specweave-studio/shared/jarvis2/persiKnowledge";
import type { Jarvis2KeyPresence } from "./Jarvis2ConfigStore.ts";
import { persiLibraryContextFor } from "./Jarvis2PersiLibrary.ts";

export interface Jarvis2SlotReadiness {
  readonly id: string;
  readonly readiness: "ready" | "missing_key" | "not_installed" | "blocked_tos" | "unverified_unknown";
  readonly capability: Jarvis2CapabilityState;
  readonly gaps: readonly string[];
}

export interface Jarvis2CapabilityReport {
  readonly platformOrder: typeof JARVIS2_PLATFORM_ORDER;
  readonly platforms: typeof JARVIS2_PLATFORM_MATRIX;
  readonly planner: Jarvis2SlotReadiness;
  readonly speechInput: Jarvis2SlotReadiness;
  readonly textParser: Jarvis2SlotReadiness;
  readonly voiceOutput: Jarvis2SlotReadiness;
  readonly ultraFastStatus: Jarvis2CapabilityState;
  readonly skydiveInternals: "unknown";
  readonly gaps: readonly string[];
}

export interface Jarvis2SystemPromptPacket {
  readonly stablePrefix: string;
  readonly dynamicContext: string;
  readonly promptHypothesisNote: string;
}

export interface Jarvis2TurnInput {
  readonly transcript: string;
  readonly activeApp: string;
  readonly bundleId?: string | undefined;
  readonly windowTitle: string;
  readonly axSummary: string;
  readonly layoutOrientation: Jarvis2LayoutOrientation | null;
  readonly layoutSummary?: string | undefined;
  readonly hasScreenshot: boolean;
  readonly screenshotBase64?: string | undefined;
  readonly viewportWidth?: number | undefined;
  readonly viewportHeight?: number | undefined;
  readonly imageWidth?: number | undefined;
  readonly imageHeight?: number | undefined;
  /** Multi-step loop: 1-based step number and the concise history of earlier steps. */
  readonly stepIndex?: number | undefined;
  readonly stepHistory?: readonly Jarvis2StepHistoryEntry[] | undefined;
}

export interface Jarvis2CheckedAction {
  readonly action: Jarvis2ProposedAction;
  readonly safety: Jarvis2SafetyVerdict;
}

export interface Jarvis2TurnPlanResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly provider: Jarvis2ModelProviderId;
  readonly model: string;
  readonly fallbackAttempted: false;
  readonly refusedReason?: string;
  readonly replyText: string;
  readonly actions: readonly Jarvis2CheckedAction[];
  readonly done?: boolean;
  readonly progressNote?: string;
  readonly prompt: Jarvis2SystemPromptPacket;
}

export type Jarvis2PlannerTransport = (request: {
  readonly provider: Jarvis2ModelProviderId;
  readonly model: string;
  readonly baseUrl: string | null;
  readonly speedMode: Jarvis2Config["speedMode"];
  readonly prompt: Jarvis2SystemPromptPacket;
  readonly transcript: string;
  readonly hasScreenshot: boolean;
  readonly screenshotBase64?: string | undefined;
}) => Promise<{
  readonly replyText: string;
  readonly actions: readonly Jarvis2ProposedAction[];
  readonly done?: boolean;
  readonly progressNote?: string;
}>;

export function evaluateJarvis2Capabilities(input: {
  readonly config: Jarvis2Config;
  readonly keys: Jarvis2KeyPresence;
  readonly localWeightsPresent?: Readonly<Record<string, boolean>>;
}): Jarvis2CapabilityReport {
  const { config, keys } = input;
  const weights = input.localWeightsPresent ?? {};
  const gaps: string[] = [];

  const modelDesc = JARVIS2_MODEL_CATALOG[config.modelProvider];
  const plannerGaps: string[] = [];
  let plannerReadiness: Jarvis2SlotReadiness["readiness"] = "ready";

  if (modelDesc.status === "blocked_tos") {
    plannerReadiness = "blocked_tos";
    plannerGaps.push(modelDesc.notes);
  } else if (modelDesc.secretSlot !== null && !keys[modelDesc.secretSlot]) {
    plannerReadiness = "missing_key";
    plannerGaps.push(
      `Missing isolated secret slot ${modelDesc.secretSlot}; zero silent paid fallback is enforced.`,
    );
  } else if (modelDesc.status === "unverified_unknown") {
    plannerReadiness = "unverified_unknown";
    plannerGaps.push(modelDesc.notes);
  }

  if (config.speedMode === "ultra-fast" && modelDesc.ultraFastMode === "unverified_unknown") {
    plannerGaps.push(
      `Ultra-fast subscription/API parity for ${config.modelProvider} is unverified_unknown; Skydive's native GPT-6.1 Terra video-stream engine has no third-party API.`,
    );
  }

  const speechDesc = JARVIS2_SPEECH_INPUT_CATALOG[config.speechInput];
  const speechGaps: string[] = [];
  let speechReadiness: Jarvis2SlotReadiness["readiness"] = "ready";
  if (!speechDesc.desktopWired) {
    speechReadiness = "unverified_unknown";
    speechGaps.push(`${speechDesc.label} is not wired on this Mac yet. ${speechDesc.notes}`);
  } else if (speechDesc.secretSlot !== null && !keys[speechDesc.secretSlot]) {
    speechReadiness = "missing_key";
    speechGaps.push(`Missing secret slot ${speechDesc.secretSlot} for ${speechDesc.label}.`);
  } else if (speechDesc.requiresLocalWeights) {
    const installed =
      config.speechModelPath !== null && weights[config.speechModelPath] === true;
    if (!installed) {
      speechReadiness = "not_installed";
      speechGaps.push(
        `${speechDesc.label} weights are not installed locally; downloads are held in this local build.`,
      );
    }
  }

  const textDesc = JARVIS2_TEXT_PARSER_CATALOG[config.textParser];
  const textGaps: string[] = [];
  const textReadiness: Jarvis2SlotReadiness["readiness"] =
    textDesc.status === "unverified_unknown" ? "unverified_unknown" : "ready";
  if (textReadiness === "unverified_unknown") {
    textGaps.push(textDesc.notes);
  }

  const voiceDesc = JARVIS2_VOICE_OUTPUT_CATALOG[config.voiceOutput];
  const voiceGaps: string[] = [];
  let voiceReadiness: Jarvis2SlotReadiness["readiness"] = "ready";
  if (voiceDesc.secretSlot !== null && !keys[voiceDesc.secretSlot]) {
    voiceReadiness = "missing_key";
    voiceGaps.push(`Missing secret slot ${voiceDesc.secretSlot} for ${voiceDesc.label}.`);
  } else if (voiceDesc.requiresLocalWeights) {
    const installed =
      config.voiceModelPath !== null && weights[config.voiceModelPath] === true;
    if (!installed) {
      voiceReadiness = "not_installed";
      voiceGaps.push(
        `${voiceDesc.label} weights are not installed locally; downloads are held in this local build.`,
      );
    }
  }

  gaps.push(...plannerGaps, ...speechGaps, ...textGaps, ...voiceGaps);

  return {
    platformOrder: JARVIS2_PLATFORM_ORDER,
    platforms: JARVIS2_PLATFORM_MATRIX,
    planner: {
      id: config.modelProvider,
      readiness: plannerReadiness,
      capability: modelDesc.status,
      gaps: plannerGaps,
    },
    speechInput: {
      id: config.speechInput,
      readiness: speechReadiness,
      capability: speechDesc.status,
      gaps: speechGaps,
    },
    textParser: {
      id: config.textParser,
      readiness: textReadiness,
      capability: textDesc.status,
      gaps: textGaps,
    },
    voiceOutput: {
      id: config.voiceOutput,
      readiness: voiceReadiness,
      capability: voiceDesc.status,
      gaps: voiceGaps,
    },
    ultraFastStatus: modelDesc.ultraFastMode,
    skydiveInternals: "unknown",
    gaps,
  };
}

/**
 * Builds a compact, cache-friendly stable-prefix system prompt tailored to fast macOS operation
 * and unfamiliar-program screenshot orientation.
 */
export function buildMacSystemPrompt(input: Jarvis2TurnInput): Jarvis2SystemPromptPacket {
  const stablePrefix = [
    "You are Persi Jarvis 2 operating on macOS.",
    "Prioritize fast, direct Mac actions: open apps via OS launch, batch harmless UI steps, and keep spoken replies under 15 words.",
    "For unfamiliar apps with sparse Accessibility trees, orient on visual zones (menu_bar, toolbar, sidebar, canvas, inspector, modal) from the screenshot.",
    "Never click, type, scroll or press keys in Persi's own windows; to move within Persi use navigate_persi only. Always set label accurately on every click, and set irreversibleHint=true on any step that sends, deletes, pays, submits auth, or changes system settings.",
    buildPersiKnowledgeText(),
    "Multi-step tasks: after your actions run you get a fresh screenshot and the prior steps. Set done=false only when more steps are needed after seeing the new screen; set done=true when the request is finished or cannot progress.",
  ].join("\n");

  const resolvedLayoutSummary =
    input.layoutOrientation !== null
      ? `Cached Layout (${input.layoutOrientation.appName}): ${input.layoutOrientation.summary}`
      : input.layoutSummary && input.layoutSummary.trim().length > 0
        ? `Cached Layout (${input.activeApp}): ${input.layoutSummary.trim()}`
        : "Cached Layout: none (first look; orient visual zones if app is unfamiliar).";

  const coordLine =
    input.hasScreenshot && input.imageWidth && input.imageHeight
      ? `Screenshot Coordinates: ${Math.round(input.imageWidth)}x${Math.round(input.imageHeight)} px (display points: ${Math.round(input.viewportWidth ?? input.imageWidth)}x${Math.round(input.viewportHeight ?? input.imageHeight)}). Both the screenshot and AX @(x,y,wxh) frames use screenshot pixel coordinates; give click x, y in screenshot pixels.`
      : input.viewportWidth && input.viewportHeight
        ? `Active Display Local Points: ${Math.round(input.viewportWidth)}x${Math.round(input.viewportHeight)} pt. AX @(x,y,wxh) frames are in active-display-local points (origin 0,0); give click x, y in active-display-local points.`
        : null;

  const persiLibraryLookup = persiLibraryContextFor(input.transcript);
  const stepHistory =
    input.stepHistory !== undefined && input.stepHistory.length > 0
      ? formatJarvis2StepHistory(input.stepHistory)
      : "";
  const stepLines =
    input.stepIndex !== undefined && input.stepIndex > 1
      ? [`Step: ${Math.round(input.stepIndex)}`, `Prior Steps:\n${stepHistory || "none"}`]
      : [];

  const dynamicContext = [
    ...stepLines,
    `Active App: ${input.activeApp}${input.bundleId ? ` (${input.bundleId})` : ""}`,
    `Window Title: ${input.windowTitle}`,
    `Screenshot Attached: ${input.hasScreenshot ? "yes" : "no"}`,
    ...(coordLine ? [coordLine] : []),
    resolvedLayoutSummary,
    `AX Summary: ${input.axSummary || "empty"}`,
    ...(persiLibraryLookup ? [persiLibraryLookup] : []),
  ].join("\n");

  return {
    stablePrefix,
    dynamicContext,
    promptHypothesisNote:
      "Skydive's internal system prompts are unknown; this prompt uses stable-prefix caching and layout-zone orientation for measurable benchmarking.",
  };
}

/**
 * Enforces subscription/key isolation (zero silent paid fallback) and runs every planner-returned
 * action through the deterministic safety gate with the real OS foreground app context before
 * returning to the desktop executor.
 */
export async function executeJarvis2PlanTurn(input: {
  readonly config: Jarvis2Config;
  readonly keys: Jarvis2KeyPresence;
  readonly turn: Jarvis2TurnInput;
  readonly transport: Jarvis2PlannerTransport;
}): Promise<Jarvis2TurnPlanResult> {
  const prompt = buildMacSystemPrompt(input.turn);
  const report = evaluateJarvis2Capabilities({ config: input.config, keys: input.keys });

  if (report.planner.readiness === "blocked_tos" || report.planner.readiness === "missing_key") {
    return {
      ok: false,
      error: report.planner.readiness,
      provider: input.config.modelProvider,
      model: input.config.modelName,
      fallbackAttempted: false,
      refusedReason: report.planner.gaps[0] ?? report.planner.readiness,
      replyText: "",
      actions: [],
      prompt,
    };
  }

  const raw = await input.transport({
    provider: input.config.modelProvider,
    model: input.config.modelName,
    baseUrl: input.config.baseUrl,
    speedMode: input.config.speedMode,
    prompt,
    transcript: input.turn.transcript,
    hasScreenshot: input.turn.hasScreenshot,
    ...(input.turn.screenshotBase64 !== undefined
      ? { screenshotBase64: input.turn.screenshotBase64 }
      : {}),
  });

  const checked: Jarvis2CheckedAction[] = raw.actions.map((action) => ({
    action,
    safety: classifyJarvis2Action(action, {
      frontmostApp: input.turn.activeApp,
      frontmostBundleId: input.turn.bundleId,
    }),
  }));

  return {
    ok: true,
    provider: input.config.modelProvider,
    model: input.config.modelName,
    fallbackAttempted: false,
    replyText: raw.replyText,
    actions: checked,
    ...(raw.done !== undefined ? { done: raw.done } : {}),
    ...(raw.progressNote !== undefined ? { progressNote: raw.progressNote } : {}),
    prompt,
  };
}
