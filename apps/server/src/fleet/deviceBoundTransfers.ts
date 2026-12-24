/**
 * What a Connect device or linked phone asks this machine to mint (1327): a
 * folder-copy bearer, an asset or upload URL. Each carries the device's
 * binding on its own record, so Remove stops it and a damaged or repaired
 * device list refuses it instead of reading it as unbound.
 */
import { AuthSessionId } from "@specweave-studio/contracts";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { arrivedFromThisMachine } from "../auth/deviceApprover.ts";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ConnectDeviceTrust from "./ConnectDeviceTrust.ts";

/**
 * The approved device behind this call: its RPC connection's, else the MCP
 * client session's. An MCP client a device approved is that device's even
 * where no request context was passed down, so it is never read as exempt.
 */
export const currentRequestDevice: Effect.Effect<string | null> = Effect.gen(function* () {
  const device = yield* ConnectDeviceTrust.RequestDevice;
  if (device !== null) return device;
  const invocation = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  return Option.isSome(invocation) ? (invocation.value.client?.deviceKey ?? null) : null;
});

// Keep the existing signed URL and persisted folder-copy envelope. The reserved
// key cannot collide with a jkt: or link: device. An agent approved by a device
// must retain both its own live session and that device's original approval.
const sessionClaim = Schema.fromJsonString(
  Schema.Struct({
    sessionId: AuthSessionId,
    kind: Schema.Literals(["worker", "owner"]),
    device: Schema.optionalKey(ConnectDeviceTrust.DeviceBinding),
  }),
);
const encodeSession = Schema.encodeSync(sessionClaim);
const decodeSession = Schema.decodeUnknownOption(sessionClaim);
const decodeId = Schema.decodeUnknownOption(AuthSessionId);
const sessionKey = "transfer:session";

// The optional segment is part of the signed portion of each view URL. Parse
// only after MAC validation and never treat invalid data as a local credential.
const viewClaim = Schema.fromJsonString(ConnectDeviceTrust.DeviceBinding);
const encodeView = Schema.encodeSync(viewClaim);
const decodeView = Schema.decodeUnknownOption(viewClaim);
export const viewClaimSuffix = (binding?: ConnectDeviceTrust.DeviceBinding) =>
  binding ? "." + Buffer.from(encodeView(binding)).toString("base64url") : "";
export const viewRefused = (
  trust: ConnectDeviceTrust.ConnectDeviceTrustShape,
  segment: string | undefined,
) => {
  if (segment === undefined) return bindingRefused(trust, undefined);
  const binding = decodeView(Buffer.from(segment, "base64url").toString("utf8"));
  return Option.isNone(binding) ? Effect.succeed(true) : bindingRefused(trust, binding.value);
};

const requestBinding = (trust: ConnectDeviceTrust.ConnectDeviceTrustShape, folder: boolean) =>
  Effect.gen(function* () {
    const key = yield* currentRequestDevice;
    const device = key === null ? undefined : yield* trust.bindingFor(key);
    if (device === null || !(yield* trust.requiresBoundTransfer)) return device;
    const invocation = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    const client = Option.isSome(invocation) ? invocation.value.client : undefined;
    const caller = client
      ? { kind: "worker" as const, sessionId: client.sessionId }
      : yield* ConnectDeviceTrust.RequestTransferSession;
    // Desktop URLs stay local. Only an explicit local app request may issue a
    // cross-machine copy, and a missing request context confers no authority.
    if (!caller || (!folder && caller.kind === "owner")) return device;
    const sessionId = decodeId(caller.sessionId);
    if (
      Option.isNone(sessionId) ||
      !(yield* trust.transferSessionActive(sessionId.value, caller.kind))
    )
      return null;
    return {
      key: sessionKey,
      approval: encodeSession({
        sessionId: sessionId.value,
        kind: caller.kind,
        ...(device ? { device } : {}),
      }),
    };
  });

export const requestDeviceBinding = (trust: ConnectDeviceTrust.ConnectDeviceTrustShape) =>
  requestBinding(trust, true);

export const requestDeviceClaim = (trust: ConnectDeviceTrust.ConnectDeviceTrustShape) =>
  requestBinding(trust, false).pipe(
    Effect.map((binding) => (binding === null ? { key: sessionKey, approval: "" } : binding)),
  );

/** True when a credential carries a binding this machine no longer honours. */
export const bindingRefused = (
  trust: ConnectDeviceTrust.ConnectDeviceTrustShape,
  binding: ConnectDeviceTrust.DeviceBinding | undefined,
) =>
  Effect.gen(function* () {
    if (binding?.key === sessionKey) {
      const claim = decodeSession(binding.approval);
      if (Option.isNone(claim)) return true;
      const { sessionId, kind, device } = claim.value;
      if (device && (yield* trust.checkBinding(device))._tag === "refused") return true;
      return !(yield* trust.transferSessionActive(sessionId, kind));
    }
    if (binding !== undefined) return (yield* trust.checkBinding(binding))._tag === "refused";
    if (!(yield* trust.requiresBoundTransfer)) return false;
    // A legacy URL or copy bearer is not proof of independent approval.
    // Unbound desktop assets remain available over a direct local connection.
    const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
    return Option.isNone(request) || !arrivedFromThisMachine(request.value);
  });

const OPERATION_PATH = /^\/([a-f0-9-]{36})\//;

/** True when the request names a copy whose device's approval no longer stands. */
export const transferRefusedForDevice = (
  trust: ConnectDeviceTrust.ConnectDeviceTrustShape,
  read: (
    operationId: string,
  ) => Promise<{ readonly device?: ConnectDeviceTrust.DeviceBinding } | null>,
  path: string,
) =>
  Effect.gen(function* () {
    const operationId = OPERATION_PATH.exec(path)?.[1];
    if (operationId === undefined) return false;
    const record = yield* Effect.promise(() => read(operationId).catch(() => null));
    return yield* bindingRefused(trust, record?.device);
  });
