/**
 * Desktop-only HTTP routes for Jarvis 2 under `/api/jarvis2/*`.
 *
 * - Default on for macOS, off on Windows and Linux (`resolveJarvis2Enabled`; the user's explicit
 *   choice in `jarvis2-config.json` wins, and "Use classic Persi Jarvis" records an explicit off):
 *   - Hard-disabled (`JARVIS_2_ENABLED=0`) returns 404 `jarvis2_disabled` on every route.
 *   - Config/status/capabilities routes are desktop-only (`isOwnApp` + desktop owner proof +
 *     `AuthOrchestrationOperateScope`, refusing requests with `cookie` or `origin` headers) so
 *     Settings > Persi Jarvis can display and toggle the optional Mac preview without disturbing
 *     old Persi Jarvis (`liveAgent`).
 *   - Execution routes (`/instant`, `/turn`, `/speak`) refuse with 409 `jarvis2_preview_disabled`
 *     while the effective `previewEnabled` is off (unless `JARVIS_2_ENABLED=1`), and `/turn` and
 *     `/speak` enforce explicit recipient consent (`409 consent_required`) before sending screen
 *     or audio data to any cloud provider. `/speak` always needs consent for the cloud voice,
 *     also while spoken replies are off. Both stop their provider call when the request goes away.
 */
import { AuthOrchestrationOperateScope } from "@specweave-studio/contracts";
import { HostProcessEnvironment, HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import {
  JARVIS2_ROUTES,
  JARVIS2_SECRET_SLOTS,
  Jarvis2ConfigPatchSchema,
  isJarvis2Enabled,
  isJarvis2HardDisabled,
  jarvis2ConsentValid,
  jarvis2RecipientsOf,
  platformRolloutFor,
  type Jarvis2Config,
  type Jarvis2SecretSlot,
} from "@specweave-studio/shared/jarvis2/protocol";
import {
  Jarvis2StepHistoryEntrySchema,
  parseInstantMacCommand,
} from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import { DESKTOP_OWNER_VERIFIER_SECRET, desktopOwnerProofOf } from "../auth/deviceApprover.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { isOwnApp, ownAppProofKind } from "../auth/personDevice.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Jarvis2ConfigStoreLayer from "./Jarvis2ConfigStore.ts";
import { evaluateJarvis2Capabilities, executeJarvis2PlanTurn } from "./Jarvis2Router.ts";
import {
  createLiveJarvis2Transport,
  probeLocalCodexBinary,
  synthesizeJarvis2CloudVoice,
} from "./Jarvis2Transports.ts";
import {
  JARVIS2_PLANNER_REFUSAL_CODES,
  JARVIS2_SPEND_REFUSAL_PREFIX,
  createJarvis2SpendMeter,
} from "./Jarvis2Spend.ts";
import { createJarvis2TimingsLog } from "./Jarvis2Timings.ts";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const VALID_SECRET_SLOTS = new Set<string>(Object.values(JARVIS2_SECRET_SLOTS));
const decodeConfigPatch = Schema.decodeUnknownEffect(Jarvis2ConfigPatchSchema);
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const KeyPatchSchema = Schema.Struct({
  slot: Schema.String,
  apiKey: Schema.NullOr(Schema.String),
});
const decodeKeyPatch = Schema.decodeUnknownEffect(KeyPatchSchema);

const InstantRequestSchema = Schema.Struct({
  transcript: Schema.String,
  isPartial: Schema.optional(Schema.Boolean),
  turnActive: Schema.optional(Schema.Boolean),
});
const decodeInstantRequest = Schema.decodeUnknownEffect(InstantRequestSchema);

const TurnRequestSchema = Schema.Struct({
  transcript: Schema.String,
  activeApp: Schema.String,
  bundleId: Schema.optional(Schema.String),
  windowTitle: Schema.String,
  axSummary: Schema.optional(Schema.String),
  layoutSummary: Schema.optional(Schema.String),
  hasScreenshot: Schema.optional(Schema.Boolean),
  screenshotBase64: Schema.optional(Schema.String),
  viewportWidth: Schema.optional(Schema.Number),
  viewportHeight: Schema.optional(Schema.Number),
  imageWidth: Schema.optional(Schema.Number),
  imageHeight: Schema.optional(Schema.Number),
  stepIndex: Schema.optional(Schema.Number),
  stepHistory: Schema.optional(Schema.Array(Jarvis2StepHistoryEntrySchema)),
});
const decodeTurnRequest = Schema.decodeUnknownEffect(TurnRequestSchema);

const SpeakRequestSchema = Schema.Struct({
  text: Schema.String,
  voiceName: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeSpeakRequest = Schema.decodeUnknownEffect(SpeakRequestSchema);

function jsonResponse(body: unknown, status = 200) {
  return HttpServerResponse.jsonUnsafe(body, { status });
}

export interface Jarvis2HttpDecisionInput {
  readonly enabled: boolean;
  readonly ownApp: boolean;
  readonly proofHolds: boolean;
  readonly canOperate: boolean;
  readonly hasCookieOrOrigin?: boolean;
}

/** Runs a planner promise; `signal` aborts when the HTTP request goes away (fiber interrupted). */
export function runJarvis2PlannerEffect<A>(
  run: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, string> {
  return Effect.tryPromise({
    try: (signal) => run(signal),
    catch: (err) => (err instanceof Error ? err.message : String(err)),
  });
}

/** Planner refusals that carry a Persi message after `<code>:`; other errors pass through. */
const PLANNER_REFUSAL_CODES = [
  JARVIS2_SPEND_REFUSAL_PREFIX.slice(0, -1),
  ...JARVIS2_PLANNER_REFUSAL_CODES,
] as const;

export function jarvis2PlannerRefusalOf(message: string): {
  readonly error: string;
  readonly refusedReason: string;
} {
  for (const code of PLANNER_REFUSAL_CODES) {
    if (message.startsWith(`${code}:`)) {
      return { error: code, refusedReason: message.slice(code.length + 1) };
    }
  }
  return { error: message, refusedReason: message };
}

export function checkJarvis2HttpGate(
  input: Jarvis2HttpDecisionInput,
): { readonly ok: true } | { readonly ok: false; readonly status: number; readonly error: string } {
  if (!input.enabled) {
    return { ok: false, status: 404, error: "jarvis2_disabled" };
  }
  if (input.hasCookieOrOrigin === true) {
    return { ok: false, status: 403, error: "forbidden" };
  }
  if (!input.ownApp || !input.proofHolds || !input.canOperate) {
    return { ok: false, status: 403, error: "forbidden" };
  }
  return { ok: true };
}

/**
 * Consent for `/speak`: the spoken text goes to the configured voice provider even when
 * `speakReplies` is off, so that provider always needs the same consent as every other recipient.
 */
export function checkJarvis2SpeakConsent(
  config: Jarvis2Config,
): { readonly ok: true } | { readonly ok: false; readonly recipients: readonly string[] } {
  const speaking = { ...config, speakReplies: true };
  return jarvis2ConsentValid(speaking)
    ? { ok: true }
    : { ok: false, recipients: jarvis2RecipientsOf(speaking) };
}

const routeLayer = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const config = yield* ServerConfig.ServerConfig;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
    const runLogFork = Effect.runForkWith(yield* Effect.context<never>());
    const spendMeter = createJarvis2SpendMeter({
      stateDir: config.stateDir,
      onSaveError: (error) => {
        runLogFork(
          Effect.logWarning(
            "Persi Jarvis could not save its spend total; the charge is still counted in memory.",
            { error: String(error) },
          ),
        );
      },
    });
    const timingsLog = createJarvis2TimingsLog({ stateDir: config.stateDir });

    /** This month's estimated per-token spend and the stage summary for Settings. */
    const meterSnapshot = Effect.promise(async () => {
      const [month, timings] = await Promise.all([
        spendMeter.month().catch(() => null),
        timingsLog.summary().catch(() => null),
      ]);
      return {
        spend:
          month === null
            ? null
            : {
                month: month.month,
                usd: month.usd,
                reservedUsd: month.reservedUsd,
                calls: month.calls,
                estimate: true as const,
              },
        timings,
      };
    });

    const verifierNow = secrets.get(DESKTOP_OWNER_VERIFIER_SECRET).pipe(
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );

    const authorize = Effect.gen(function* () {
      const hostEnv = yield* HostProcessEnvironment;
      if (isJarvis2HardDisabled(hostEnv)) {
        return { ok: false as const, status: 404, error: "jarvis2_disabled" };
      }
      const request = yield* HttpServerRequest.HttpServerRequest;
      const hasCookieOrOrigin =
        request.headers.cookie !== undefined || request.headers.origin !== undefined;
      if (hasCookieOrOrigin) {
        return { ok: false as const, status: 403, error: "forbidden" };
      }
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
      if (Option.isNone(session)) {
        return { ok: false as const, status: 401, error: "unauthorized" };
      }
      const verifier = yield* verifierNow;
      const nowMs = yield* Clock.currentTimeMillis;
      const rawProof = desktopOwnerProofOf(request);
      const proof =
        rawProof === undefined
          ? null
          : ownAppProofKind({
              proof: rawProof,
              launchSecret: config.desktopBootstrapSecret,
              verifier,
              nowMs,
            });
      return checkJarvis2HttpGate({
        enabled: true,
        ownApp: isOwnApp(session.value, request),
        proofHolds: proof !== null,
        canOperate: session.value.scopes.includes(AuthOrchestrationOperateScope),
        hasCookieOrOrigin,
      });
    });

    const readJsonBody = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const text = yield* request.text.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
        Effect.option,
      );
      if (Option.isNone(text)) return null;
      const parsed = yield* decodeUnknownJson(text.value).pipe(Effect.option);
      return Option.getOrNull(parsed);
    });

    const readSecretAsync = (slot: Jarvis2SecretSlot) =>
      Effect.runPromise(store.getKey(slot));

    yield* router.add(
      "GET",
      JARVIS2_ROUTES.status,
      Effect.gen(function* () {
        const gate = yield* authorize;
        if (!gate.ok) return jsonResponse({ error: gate.error }, gate.status);
        const hostEnv = yield* HostProcessEnvironment;
        const hostPlatform = yield* HostProcessPlatform;
        const snapshot = yield* store.read;
        const previewActive = snapshot.config.previewEnabled || isJarvis2Enabled(hostEnv);
        return jsonResponse({
          enabled: previewActive,
          previewEnabled: snapshot.config.previewEnabled,
          enabledSource: snapshot.enabledSource,
          separateFromLiveAgent: true,
          platform: platformRolloutFor(hostPlatform),
          configVersion: snapshot.config.version,
          consentValid: snapshot.consentValid,
          recipients: snapshot.recipients,
        });
      }),
    );

    yield* router.add(
      "GET",
      JARVIS2_ROUTES.capabilities,
      Effect.gen(function* () {
        const gate = yield* authorize;
        if (!gate.ok) return jsonResponse({ error: gate.error }, gate.status);
        const hostEnv = yield* HostProcessEnvironment;
        const snapshot = yield* store.read;
        const codex = yield* Effect.promise(() => probeLocalCodexBinary("codex", hostEnv));
        const caps = evaluateJarvis2Capabilities({ config: snapshot.config, keys: snapshot.keys });
        return jsonResponse({ ...caps, codexCli: codex });
      }),
    );

    yield* router.add(
      "GET",
      JARVIS2_ROUTES.config,
      Effect.gen(function* () {
        const gate = yield* authorize;
        if (!gate.ok) return jsonResponse({ error: gate.error }, gate.status);
        const snapshot = yield* store.read;
        return jsonResponse({ ...snapshot, ...(yield* meterSnapshot) });
      }),
    );

    yield* router.add(
      "POST",
      JARVIS2_ROUTES.timings,
      Effect.gen(function* () {
        const gate = yield* authorize;
        if (!gate.ok) return jsonResponse({ error: gate.error }, gate.status);
        const rawBody = yield* readJsonBody;
        const written = yield* Effect.promise(() => timingsLog.append(rawBody).catch(() => null));
        if (written === null) return jsonResponse({ ok: false, error: "storage_write_failed" }, 500);
        if (!written) return jsonResponse({ error: "bad_request" }, 400);
        return jsonResponse({ ok: true });
      }),
    );

    yield* router.add(
      "POST",
      JARVIS2_ROUTES.config,
      Effect.gen(function* () {
        const gate = yield* authorize;
        if (!gate.ok) return jsonResponse({ error: gate.error }, gate.status);
        const rawBody = yield* readJsonBody;
        const decoded = yield* decodeConfigPatch(rawBody).pipe(Effect.option);
        if (Option.isNone(decoded)) {
          return jsonResponse({ error: "bad_request" }, 400);
        }
        const applied = yield* store.patch(decoded.value);
        if (!applied.ok) {
          return jsonResponse(
            { error: applied.code, message: applied.message },
            applied.code === "storage_write_failed" ? 500 : 422,
          );
        }
        return jsonResponse(applied);
      }),
    );

    yield* router.add(
      "POST",
      JARVIS2_ROUTES.keys,
      Effect.gen(function* () {
        const gate = yield* authorize;
        if (!gate.ok) return jsonResponse({ error: gate.error }, gate.status);
        const rawBody = yield* readJsonBody;
        const decoded = yield* decodeKeyPatch(rawBody).pipe(Effect.option);
        if (Option.isNone(decoded) || !VALID_SECRET_SLOTS.has(decoded.value.slot)) {
          return jsonResponse({ error: "bad_request" }, 400);
        }
        const ok = yield* store.setKey(decoded.value.slot as Jarvis2SecretSlot, decoded.value.apiKey);
        const snapshot = yield* store.read;
        if (!ok) {
          return jsonResponse(
            { ok: false, error: "secret_store_write_failed", keys: snapshot.keys },
            500,
          );
        }
        return jsonResponse({ ok: true, keys: snapshot.keys });
      }),
    );

    yield* router.add(
      "POST",
      JARVIS2_ROUTES.instant,
      Effect.gen(function* () {
        const gate = yield* authorize;
        if (!gate.ok) return jsonResponse({ error: gate.error }, gate.status);
        const hostEnv = yield* HostProcessEnvironment;
        const snapshot = yield* store.read;
        if (!snapshot.config.previewEnabled && !isJarvis2Enabled(hostEnv)) {
          return jsonResponse({ error: "jarvis2_preview_disabled" }, 409);
        }
        const rawBody = yield* readJsonBody;
        const decoded = yield* decodeInstantRequest(rawBody).pipe(Effect.option);
        if (Option.isNone(decoded)) {
          return jsonResponse({ error: "bad_request" }, 400);
        }
        return jsonResponse(
          parseInstantMacCommand(decoded.value.transcript, {
            isPartial: decoded.value.isPartial ?? false,
            turnActive: decoded.value.turnActive ?? false,
          }),
        );
      }),
    );

    yield* router.add(
      "POST",
      JARVIS2_ROUTES.turn,
      Effect.gen(function* () {
        const gate = yield* authorize;
        if (!gate.ok) return jsonResponse({ error: gate.error }, gate.status);
        const hostEnv = yield* HostProcessEnvironment;
        const snapshot = yield* store.read;
        if (!snapshot.config.previewEnabled && !isJarvis2Enabled(hostEnv)) {
          return jsonResponse({ error: "jarvis2_preview_disabled" }, 409);
        }
        if (!snapshot.consentValid) {
          return jsonResponse(
            {
              ok: false,
              error: "consent_required",
              refusedReason: `Explicit recipient consent is required before sending screen or audio data to: ${snapshot.recipients.join(", ")}.`,
              recipients: snapshot.recipients,
            },
            409,
          );
        }
        const rawBody = yield* readJsonBody;
        const decoded = yield* decodeTurnRequest(rawBody).pipe(Effect.option);
        if (Option.isNone(decoded)) {
          return jsonResponse({ error: "bad_request" }, 400);
        }
        const result = yield* runJarvis2PlannerEffect((signal) =>
          executeJarvis2PlanTurn({
            config: snapshot.config,
            keys: snapshot.keys,
            turn: {
              transcript: decoded.value.transcript,
              activeApp: decoded.value.activeApp,
              ...(decoded.value.bundleId !== undefined ? { bundleId: decoded.value.bundleId } : {}),
              windowTitle: decoded.value.windowTitle,
              axSummary: decoded.value.axSummary ?? "",
              layoutOrientation: null,
              ...(decoded.value.layoutSummary !== undefined
                ? { layoutSummary: decoded.value.layoutSummary }
                : {}),
              hasScreenshot: decoded.value.hasScreenshot ?? false,
              ...(decoded.value.screenshotBase64 !== undefined
                ? { screenshotBase64: decoded.value.screenshotBase64 }
                : {}),
              ...(decoded.value.viewportWidth !== undefined
                ? { viewportWidth: decoded.value.viewportWidth }
                : {}),
              ...(decoded.value.viewportHeight !== undefined
                ? { viewportHeight: decoded.value.viewportHeight }
                : {}),
              ...(decoded.value.imageWidth !== undefined
                ? { imageWidth: decoded.value.imageWidth }
                : {}),
              ...(decoded.value.imageHeight !== undefined
                ? { imageHeight: decoded.value.imageHeight }
                : {}),
              ...(decoded.value.stepIndex !== undefined
                ? { stepIndex: decoded.value.stepIndex }
                : {}),
              ...(decoded.value.stepHistory !== undefined
                ? { stepHistory: decoded.value.stepHistory }
                : {}),
            },
            transport: createLiveJarvis2Transport({
              readSecret: readSecretAsync,
              hostEnv,
              spend: { meter: spendMeter, capUsd: snapshot.config.monthlySpendCapUsd },
              signal,
            }),
          }),
        ).pipe(
          Effect.catch((msg) =>
            Effect.succeed({
              ok: false,
              ...jarvis2PlannerRefusalOf(msg),
              provider: snapshot.config.modelProvider,
              model: snapshot.config.modelName,
              fallbackAttempted: false as const,
              replyText: "",
              actions: [],
              prompt: { stablePrefix: "", dynamicContext: "", promptHypothesisNote: "" },
            }),
          ),
        );
        if (!result.ok) {
          return jsonResponse(
            {
              ...result,
              error: result.error ?? result.refusedReason ?? "turn_refused",
            },
            422,
          );
        }
        return jsonResponse(result, 200);
      }),
    );

    yield* router.add(
      "POST",
      JARVIS2_ROUTES.speak,
      Effect.gen(function* () {
        const gate = yield* authorize;
        if (!gate.ok) return jsonResponse({ error: gate.error }, gate.status);
        const hostEnv = yield* HostProcessEnvironment;
        const snapshot = yield* store.read;
        if (!snapshot.config.previewEnabled && !isJarvis2Enabled(hostEnv)) {
          return jsonResponse({ error: "jarvis2_preview_disabled" }, 409);
        }
        const speakConsent = checkJarvis2SpeakConsent(snapshot.config);
        if (!speakConsent.ok) {
          return jsonResponse(
            {
              ok: false,
              error: "consent_required",
              refusedReason: `Explicit recipient consent is required before sending text to be spoken to: ${speakConsent.recipients.join(", ")}.`,
              recipients: speakConsent.recipients,
            },
            409,
          );
        }
        const rawBody = yield* readJsonBody;
        const decoded = yield* decodeSpeakRequest(rawBody).pipe(Effect.option);
        if (Option.isNone(decoded)) {
          return jsonResponse({ error: "bad_request" }, 400);
        }
        const provider = snapshot.config.voiceOutput;
        if (provider !== "elevenlabs-tts" && provider !== "openai-tts") {
          return jsonResponse({ ok: false, error: "local_voice_handled_on_desktop" }, 422);
        }
        // Never a 500: the synthesizer reports every failure, and anything else is caught here.
        const synth = yield* Effect.tryPromise({
          try: (signal) =>
            synthesizeJarvis2CloudVoice({
              provider,
              text: decoded.value.text,
              voiceName: decoded.value.voiceName ?? snapshot.config.voiceName,
              readSecret: readSecretAsync,
              signal,
            }),
          catch: () => "speak_failed",
        }).pipe(Effect.catch((error) => Effect.succeed({ ok: false as const, error })));
        return jsonResponse(synth, synth.ok ? 200 : 422);
      }),
    );
  }),
);

export const layer = routeLayer.pipe(Layer.provide(Jarvis2ConfigStoreLayer.layer));
