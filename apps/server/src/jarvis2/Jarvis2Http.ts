/**
 * Flag-gated (`JARVIS_2_ENABLED`) desktop-only HTTP routes for Jarvis 2 under `/api/jarvis2/*`.
 *
 * - Off by default: when `JARVIS_2_ENABLED` is unset or false, every route returns 404
 *   `jarvis2_disabled` with zero background work and zero impact on old Persi Jarvis (`liveAgent`).
 * - When enabled: enforces `isOwnApp` + desktop owner/host proof + `AuthOrchestrationOperateScope`,
 *   identical to desktop-only routes.
 */
import { AuthOrchestrationOperateScope } from "@specweave-studio/contracts";
import { HostProcessEnvironment, HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import {
  JARVIS2_ROUTES,
  Jarvis2ConfigPatchSchema,
  isJarvis2Enabled,
  platformRolloutFor,
} from "@specweave-studio/shared/jarvis2/protocol";
import { parseInstantMacCommand } from "@specweave-studio/shared/jarvis2/safetyAndCommands";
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

const MAX_BODY_BYTES = 32 * 1024;
const decodeConfigPatch = Schema.decodeUnknownEffect(Jarvis2ConfigPatchSchema);
const InstantRequestSchema = Schema.Struct({
  transcript: Schema.String,
  isPartial: Schema.optional(Schema.Boolean),
  turnActive: Schema.optional(Schema.Boolean),
});
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeInstantRequest = Schema.decodeUnknownEffect(InstantRequestSchema);
const TurnRequestSchema = Schema.Struct({
  transcript: Schema.String,
  activeApp: Schema.String,
  windowTitle: Schema.String,
  axSummary: Schema.optional(Schema.String),
  hasScreenshot: Schema.optional(Schema.Boolean),
});
const decodeTurnRequest = Schema.decodeUnknownEffect(TurnRequestSchema);


function jsonResponse(body: unknown, status = 200) {
  return HttpServerResponse.jsonUnsafe(body, { status });
}

export interface Jarvis2HttpDecisionInput {
  readonly enabled: boolean;
  readonly ownApp: boolean;
  readonly proofHolds: boolean;
  readonly canOperate: boolean;
}

export function checkJarvis2HttpGate(
  input: Jarvis2HttpDecisionInput,
): { readonly ok: true } | { readonly ok: false; readonly status: number; readonly error: string } {
  if (!input.enabled) {
    return { ok: false, status: 404, error: "jarvis2_disabled" };
  }
  if (!input.ownApp || !input.proofHolds || !input.canOperate) {
    return { ok: false, status: 403, error: "forbidden" };
  }
  return { ok: true };
}

const routeLayer = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const config = yield* ServerConfig.ServerConfig;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;

    const verifierNow = secrets.get(DESKTOP_OWNER_VERIFIER_SECRET).pipe(
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );

    const authorize = Effect.gen(function* () {
      const hostEnv = yield* HostProcessEnvironment;
      const enabled = isJarvis2Enabled(hostEnv);
      if (!enabled) return { ok: false as const, status: 404, error: "jarvis2_disabled" };
      const request = yield* HttpServerRequest.HttpServerRequest;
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
        enabled,
        ownApp: isOwnApp(session.value, request),
        proofHolds: proof !== null,
        canOperate: session.value.scopes.includes(AuthOrchestrationOperateScope),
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

    yield* router.add(
      "GET",
      JARVIS2_ROUTES.status,
      Effect.gen(function* () {
        const gate = yield* authorize;
        if (!gate.ok) return jsonResponse({ error: gate.error }, gate.status);
        const hostPlatform = yield* HostProcessPlatform;
        const snapshot = yield* store.read;
        return jsonResponse({
          enabled: true,
          separateFromLiveAgent: true,
          platform: platformRolloutFor(hostPlatform),
          configVersion: snapshot.config.version,
          consentValid: snapshot.consentValid,
        });
      }),
    );

    yield* router.add(
      "GET",
      JARVIS2_ROUTES.capabilities,
      Effect.gen(function* () {
        const gate = yield* authorize;
        if (!gate.ok) return jsonResponse({ error: gate.error }, gate.status);
        const snapshot = yield* store.read;
        return jsonResponse(
          evaluateJarvis2Capabilities({ config: snapshot.config, keys: snapshot.keys }),
        );
      }),
    );

    yield* router.add(
      "GET",
      JARVIS2_ROUTES.config,
      Effect.gen(function* () {
        const gate = yield* authorize;
        if (!gate.ok) return jsonResponse({ error: gate.error }, gate.status);
        return jsonResponse(yield* store.read);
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
          return jsonResponse({ error: applied.code, message: applied.message }, 422);
        }
        return jsonResponse(applied);
      }),
    );

    yield* router.add(
      "POST",
      JARVIS2_ROUTES.instant,
      Effect.gen(function* () {
        const gate = yield* authorize;
        if (!gate.ok) return jsonResponse({ error: gate.error }, gate.status);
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
        const rawBody = yield* readJsonBody;
        const decoded = yield* decodeTurnRequest(rawBody).pipe(Effect.option);
        if (Option.isNone(decoded)) {
          return jsonResponse({ error: "bad_request" }, 400);
        }
        const snapshot = yield* store.read;
        const result = yield* Effect.promise(() =>
          executeJarvis2PlanTurn({
            config: snapshot.config,
            keys: snapshot.keys,
            turn: {
              transcript: decoded.value.transcript,
              activeApp: decoded.value.activeApp,
              windowTitle: decoded.value.windowTitle,
              axSummary: decoded.value.axSummary ?? "",
              layoutOrientation: null,
              hasScreenshot: decoded.value.hasScreenshot ?? false,
            },
            transport: async () => ({
              replyText: "Local offline transport only; live model transport is not configured.",
              actions: [],
            }),
          }),
        );
        return jsonResponse(result, result.ok ? 200 : 422);
      }),
    );
  }),
);

export const layer = routeLayer.pipe(Layer.provide(Jarvis2ConfigStoreLayer.layer));
