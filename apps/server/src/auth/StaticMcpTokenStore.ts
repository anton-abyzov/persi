/**
 * Zero-migration metadata sidecar for static MCP client tokens (2154 AC-03).
 *
 * Persists non-secret metadata (sessionId, label, access ceiling, tokenType,
 * optional project allowlist, explicit fleet permission, revocation and
 * replacement timestamps) in `<stateDir>/static-mcp-tokens.json` (mode 0600).
 * Never stores bearer or DPoP token secrets.
 *
 * Also recognizes pre-hardening static MCP sessions that predate this file,
 * surfacing them as narrowed so an owner can inspect and reissue each in one
 * action.
 *
 * @module StaticMcpTokenStore
 */
import {
  type AuthClientMetadata,
  type AuthClientSession,
  type AuthMcpClientAccess,
  type AuthMcpTokenMetadata,
  AuthOrchestrationOperateScope,
  type AuthPrincipal,
  AuthSessionId,
  type AuthStaticMcpTokenNotice,
  type AuthStaticMcpTokenNoticeReason,
  ProjectId,
  type ServerAuthSessionMethod,
} from "@specweave-studio/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

const SIDECAR_FILENAME = "static-mcp-tokens.json";
const MAX_RECORDS = 500;
const REVOKED_NOTICE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface StaticMcpTokenRecord {
  readonly sessionId: AuthSessionId;
  readonly label: string;
  readonly access: AuthMcpClientAccess;
  readonly tokenType: "Bearer" | "DPoP";
  readonly projectIds?: ReadonlyArray<ProjectId>;
  readonly allowFleet: boolean;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly revokedAtMs?: number;
  readonly replacedBySessionId?: AuthSessionId;
}

const StaticMcpTokenRecordSchema = Schema.Struct({
  sessionId: AuthSessionId,
  label: Schema.String,
  access: Schema.Literals([
    "read-only",
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
  ]),
  tokenType: Schema.Literals(["Bearer", "DPoP"]),
  projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
  allowFleet: Schema.Boolean,
  issuedAtMs: Schema.Number,
  expiresAtMs: Schema.Number,
  revokedAtMs: Schema.optionalKey(Schema.Number),
  replacedBySessionId: Schema.optionalKey(AuthSessionId),
});

const SidecarFileSchema = Schema.Struct({
  version: Schema.Literal(1),
  records: Schema.Array(StaticMcpTokenRecordSchema),
});

const decodeSidecar = Schema.decodeUnknownSync(Schema.fromJsonString(SidecarFileSchema));

/**
 * Recognizes a pre-2154 static MCP token session that predates the `src`
 * signed claim and metadata sidecar. OAuth MCP sign-ins carry client request
 * metadata (IP / userAgent / OS / browser) from the token endpoint, and fleet
 * worker grants carry a `coordinator` principal.
 */
export function isLegacyStaticMcpSession(session: {
  readonly subject: string;
  readonly principal?: AuthPrincipal;
  readonly client: AuthClientMetadata;
}): boolean {
  if (session.subject !== "mcp-client") return false;
  if (session.principal?.kind === "coordinator") return false;
  if (session.client.deviceType !== "bot") return false;
  return (
    session.client.userAgent === undefined &&
    session.client.ipAddress === undefined &&
    session.client.os === undefined &&
    session.client.browser === undefined
  );
}

const inferredAccessFromScopes = (scopes: ReadonlyArray<string>): AuthMcpClientAccess =>
  scopes.includes(AuthOrchestrationOperateScope) ? "auto" : "read-only";

const narrowedReasonsForRecorded = (
  record: StaticMcpTokenRecord,
): ReadonlyArray<AuthStaticMcpTokenNoticeReason> => {
  const reasons: Array<AuthStaticMcpTokenNoticeReason> = [];
  if (record.tokenType === "Bearer" && record.access === "full-access") {
    reasons.push("connect_dpop_required");
  }
  return reasons;
};

const narrowedReasonsForLegacy = (session: {
  readonly method: ServerAuthSessionMethod;
  readonly scopes: ReadonlyArray<string>;
}): ReadonlyArray<AuthStaticMcpTokenNoticeReason> => {
  const reasons: Array<AuthStaticMcpTokenNoticeReason> = ["fleet_disabled_by_default"];
  if (
    session.method === "bearer-access-token" &&
    session.scopes.includes(AuthOrchestrationOperateScope)
  ) {
    reasons.push("connect_dpop_required");
  }
  return reasons;
};

export interface RecordRevokedSessionHint {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly principal?: AuthPrincipal;
  readonly method: ServerAuthSessionMethod;
  readonly scopes: ReadonlyArray<string>;
  readonly client: AuthClientMetadata;
  readonly issuedAt: DateTime.DateTime;
  readonly expiresAt: DateTime.DateTime;
}

export class StaticMcpTokenStore extends Context.Service<
  StaticMcpTokenStore,
  {
    readonly recordIssued: (input: {
      readonly sessionId: AuthSessionId;
      readonly label: string;
      readonly access: AuthMcpClientAccess;
      readonly tokenType: "Bearer" | "DPoP";
      readonly projectIds?: ReadonlyArray<ProjectId>;
      readonly allowFleet: boolean;
      readonly issuedAt: DateTime.DateTime;
      readonly expiresAt: DateTime.DateTime;
      readonly replacesSessionId?: AuthSessionId;
    }) => Effect.Effect<void>;
    readonly markRevoked: (
      hints: ReadonlyArray<RecordRevokedSessionHint>,
      revokedAt: DateTime.DateTime,
    ) => Effect.Effect<void>;
    readonly hasSession: (sessionId: AuthSessionId) => Effect.Effect<boolean>;
    readonly enrichClientSessions: (
      sessions: ReadonlyArray<AuthClientSession>,
    ) => Effect.Effect<ReadonlyArray<AuthClientSession>>;
    readonly listNotices: (
      activeSessions: ReadonlyArray<AuthClientSession>,
    ) => Effect.Effect<ReadonlyArray<AuthStaticMcpTokenNotice>>;
  }
>()("specweave-studio/auth/StaticMcpTokenStore") {}

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(config.stateDir, SIDECAR_FILENAME);
  const lock = yield* Semaphore.make(1);

  const readRecordsUnlocked = Effect.gen(function* () {
    const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => null));
    if (raw === null) return [] as ReadonlyArray<StaticMcpTokenRecord>;
    try {
      return decodeSidecar(raw).records;
    } catch {
      return [] as ReadonlyArray<StaticMcpTokenRecord>;
    }
  });

  const writeRecordsUnlocked = (records: ReadonlyArray<StaticMcpTokenRecord>) =>
    Effect.gen(function* () {
      const pruned = records
        .toSorted((left, right) => right.issuedAtMs - left.issuedAtMs)
        .slice(0, MAX_RECORDS);
      // @effect-diagnostics-next-line preferSchemaOverJson:off -- Sidecar uses deterministic pretty-printed JSON.
      const payload = JSON.stringify({ version: 1, records: pruned }, null, 2);
      const dir = path.dirname(filePath);
      yield* fs.makeDirectory(dir, { recursive: true });
      const nowMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const tmpPath = `${filePath}.tmp.${process.pid}.${nowMs}`;
      yield* fs.writeFileString(tmpPath, payload, { mode: 0o600 });
      yield* fs.chmod(tmpPath, 0o600).pipe(Effect.ignore);
      yield* fs.rename(tmpPath, filePath);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to persist static MCP token metadata sidecar.", { cause }),
      ),
    );

  const mutateRecords = (
    updater: (records: ReadonlyArray<StaticMcpTokenRecord>) => ReadonlyArray<StaticMcpTokenRecord>,
  ) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readRecordsUnlocked;
        const next = updater(current);
        yield* writeRecordsUnlocked(next);
      }),
    );

  const recordIssued: StaticMcpTokenStore["Service"]["recordIssued"] = (input) =>
    mutateRecords((records) => {
      const nowMs = input.issuedAt.epochMilliseconds;
      let matchedReplaced = false;
      const updated = records
        .filter((record) => record.sessionId !== input.sessionId)
        .map((record) => {
          if (
            input.replacesSessionId !== undefined &&
            record.sessionId === input.replacesSessionId
          ) {
            matchedReplaced = true;
            return {
              ...record,
              revokedAtMs: record.revokedAtMs ?? nowMs,
              replacedBySessionId: input.sessionId,
            };
          }
          return record;
        });
      const extras: Array<StaticMcpTokenRecord> = [];
      if (input.replacesSessionId !== undefined && !matchedReplaced) {
        // Tombstone for a replaced pre-hardening legacy static token so it never reappears.
        extras.push({
          sessionId: input.replacesSessionId,
          label: input.label,
          access: input.access,
          tokenType: input.tokenType,
          allowFleet: false,
          issuedAtMs: nowMs,
          expiresAtMs: nowMs,
          revokedAtMs: nowMs,
          replacedBySessionId: input.sessionId,
        });
      }
      const nextRecord: StaticMcpTokenRecord = {
        sessionId: input.sessionId,
        label: input.label,
        access: input.access,
        tokenType: input.tokenType,
        ...(input.projectIds !== undefined && input.projectIds.length > 0
          ? { projectIds: input.projectIds }
          : {}),
        allowFleet: input.allowFleet,
        issuedAtMs: input.issuedAt.epochMilliseconds,
        expiresAtMs: input.expiresAt.epochMilliseconds,
      };
      return [nextRecord, ...updated, ...extras];
    });

  const markRevoked: StaticMcpTokenStore["Service"]["markRevoked"] = (hints, revokedAt) => {
    if (hints.length === 0) return Effect.void;
    const revokedAtMs = revokedAt.epochMilliseconds;
    return mutateRecords((records) => {
      const byId = new Map(records.map((record) => [record.sessionId, record]));
      let changed = false;
      for (const hint of hints) {
        const existing = byId.get(hint.sessionId);
        if (existing !== undefined) {
          if (existing.revokedAtMs === undefined) {
            byId.set(hint.sessionId, { ...existing, revokedAtMs });
            changed = true;
          }
        } else if (isLegacyStaticMcpSession(hint)) {
          byId.set(hint.sessionId, {
            sessionId: hint.sessionId,
            label: hint.client.label ?? "MCP client",
            access: inferredAccessFromScopes(hint.scopes),
            tokenType: hint.method === "dpop-access-token" ? "DPoP" : "Bearer",
            allowFleet: false,
            issuedAtMs: hint.issuedAt.epochMilliseconds,
            expiresAtMs: hint.expiresAt.epochMilliseconds,
            revokedAtMs,
          });
          changed = true;
        }
      }
      return changed ? Array.from(byId.values()) : records;
    });
  };

  const hasSession: StaticMcpTokenStore["Service"]["hasSession"] = (sessionId) =>
    lock.withPermits(1)(
      readRecordsUnlocked.pipe(
        Effect.map((records) => records.some((record) => record.sessionId === sessionId)),
      ),
    );

  const enrichClientSessions: StaticMcpTokenStore["Service"]["enrichClientSessions"] = (sessions) =>
    lock.withPermits(1)(
      readRecordsUnlocked.pipe(
        Effect.map((records) => {
          const byId = new Map(records.map((record) => [record.sessionId, record]));
          return sessions.map((session): AuthClientSession => {
            const recorded = byId.get(session.sessionId);
            if (recorded !== undefined) {
              const narrowedReasons = narrowedReasonsForRecorded(recorded);
              const mcpToken: AuthMcpTokenMetadata = {
                staticToken: true,
                access: recorded.access,
                ...(recorded.projectIds !== undefined ? { projectIds: recorded.projectIds } : {}),
                allowFleet: recorded.allowFleet,
                ...(narrowedReasons.length > 0 ? { narrowedReasons } : {}),
              };
              return { ...session, mcpToken };
            }
            if (isLegacyStaticMcpSession(session)) {
              const narrowedReasons = narrowedReasonsForLegacy(session);
              const mcpToken: AuthMcpTokenMetadata = {
                staticToken: true,
                access: inferredAccessFromScopes(session.scopes),
                allowFleet: false,
                narrowedReasons,
              };
              return { ...session, mcpToken };
            }
            return session;
          });
        }),
      ),
    );

  const listNotices: StaticMcpTokenStore["Service"]["listNotices"] = (activeSessions) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const records = yield* readRecordsUnlocked;
        const nowMs = (yield* DateTime.now).epochMilliseconds;
        const byId = new Map(records.map((record) => [record.sessionId, record]));
        const notices: Array<AuthStaticMcpTokenNotice> = [];

        // 1. Active static tokens that were narrowed by hardening rules.
        for (const session of activeSessions) {
          const recorded = byId.get(session.sessionId);
          if (recorded !== undefined) {
            const reasons = narrowedReasonsForRecorded(recorded);
            if (reasons.length > 0 && recorded.replacedBySessionId === undefined) {
              notices.push({
                sessionId: recorded.sessionId,
                label: recorded.label,
                access: recorded.access,
                tokenType: recorded.tokenType,
                ...(recorded.projectIds !== undefined ? { projectIds: recorded.projectIds } : {}),
                allowFleet: recorded.allowFleet,
                status: "narrowed",
                reasons,
                issuedAt: DateTime.makeUnsafe(recorded.issuedAtMs),
                expiresAt: DateTime.makeUnsafe(recorded.expiresAtMs),
              });
            }
          } else if (isLegacyStaticMcpSession(session)) {
            const reasons = narrowedReasonsForLegacy(session);
            notices.push({
              sessionId: session.sessionId,
              label: session.client.label ?? "MCP client",
              access: inferredAccessFromScopes(session.scopes),
              tokenType: session.method === "dpop-access-token" ? "DPoP" : "Bearer",
              allowFleet: false,
              status: "narrowed",
              reasons,
              issuedAt: session.issuedAt,
              expiresAt: session.expiresAt,
            });
          }
        }

        // 2. Recently revoked static tokens that have not been reissued yet.
        const activeIds = new Set(activeSessions.map((session) => session.sessionId));
        for (const record of records) {
          if (record.replacedBySessionId !== undefined) continue;
          if (record.revokedAtMs === undefined) continue;
          if (activeIds.has(record.sessionId)) continue;
          if (nowMs - record.revokedAtMs > REVOKED_NOTICE_RETENTION_MS) continue;
          notices.push({
            sessionId: record.sessionId,
            label: record.label,
            access: record.access,
            tokenType: record.tokenType,
            ...(record.projectIds !== undefined ? { projectIds: record.projectIds } : {}),
            allowFleet: record.allowFleet,
            status: "revoked",
            reasons: ["revoked"],
            issuedAt: DateTime.makeUnsafe(record.issuedAtMs),
            expiresAt: DateTime.makeUnsafe(record.expiresAtMs),
            revokedAt: DateTime.makeUnsafe(record.revokedAtMs),
          });
        }

        return notices.toSorted(
          (left, right) =>
            (right.revokedAt?.epochMilliseconds ?? right.issuedAt.epochMilliseconds) -
            (left.revokedAt?.epochMilliseconds ?? left.issuedAt.epochMilliseconds),
        );
      }),
    );

  return StaticMcpTokenStore.of({
    recordIssued,
    markRevoked,
    hasSession,
    enrichClientSessions,
    listNotices,
  });
});

export const layer = Layer.effect(StaticMcpTokenStore, make);
