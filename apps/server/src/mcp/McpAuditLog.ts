// @effect-diagnostics-next-line nodeBuiltinImport:off -- Append-only 0o600 JSONL audit log with atomic size rotation.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- File path joins for audit log rotation.
import * as NodePath from "node:path";

import * as McpInvocationContext from "./McpInvocationContext.ts";

export const MCP_AUDIT_LOG_FILENAME = "mcp-audit.jsonl";
export const MCP_AUDIT_MAX_BYTES = 10 * 1024 * 1024;
export const MCP_AUDIT_MAX_ROTATIONS = 3;

export type McpAuditCallerKind =
  | "thread"
  | "cli"
  | "static-token"
  | "oauth"
  | "coordinator"
  | "unknown";

export type McpAuditOutcome = "ok" | "refused" | "error";

export interface McpAuditRecord {
  readonly ts: string;
  readonly tool: string;
  readonly callerKind: McpAuditCallerKind;
  readonly sessionId: string | null;
  readonly label: string | null;
  readonly threadId: string | null;
  readonly projectId: string | null;
  readonly access: string | null;
  readonly outcome: McpAuditOutcome;
  readonly code: string | null;
  readonly durationMs: number;
}

const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:Bearer|DPoP|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g,
  /\b(?:sk|pk|rk)-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g,
  /\b(?:token|secret|password|apikey|api_key|authorization)=[^\s&;]{4,}/gi,
];

const MAX_FIELD_CHARS = 200;

/** Removes credential-like tokens and bounds length before persisting audit fields. */
export function redactAuditString(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  let cleaned = Array.from(value, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? " " : ch;
  })
    .join("")
    .trim();
  if (cleaned.length === 0) return null;
  for (const pattern of SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, "[redacted]");
  }
  return cleaned.length > MAX_FIELD_CHARS ? `${cleaned.slice(0, MAX_FIELD_CHARS)}…` : cleaned;
}

export function classifyAuditCaller(
  scope: McpInvocationContext.McpInvocationScope | undefined,
): McpAuditCallerKind {
  if (scope === undefined) return "unknown";
  if (McpInvocationContext.isCliCredential(scope)) return "cli";
  if (scope.client !== undefined) {
    if (scope.client.principal?.kind === "coordinator") return "coordinator";
    if (scope.client.staticToken === true) return "static-token";
    return "oauth";
  }
  if (scope.thread !== undefined) return "thread";
  return "unknown";
}

export function extractAuditProjectId(
  scope: McpInvocationContext.McpInvocationScope | undefined,
  params: unknown,
): string | null {
  if (typeof params === "object" && params !== null) {
    const candidate = Reflect.get(params, "projectId");
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return redactAuditString(candidate);
    }
  }
  if (scope?.client?.projectIds !== undefined && scope.client.projectIds.length === 1) {
    return redactAuditString(scope.client.projectIds[0]);
  }
  return null;
}

export function buildMcpAuditRecord(input: {
  readonly ts: string;
  readonly tool: string;
  readonly scope: McpInvocationContext.McpInvocationScope | undefined;
  readonly params?: unknown;
  readonly outcome: McpAuditOutcome;
  readonly code?: string | null | undefined;
  readonly durationMs: number;
}): McpAuditRecord {
  const { scope } = input;
  return {
    ts: input.ts,
    tool: redactAuditString(input.tool) ?? "unknown",
    callerKind: classifyAuditCaller(scope),
    sessionId: redactAuditString(scope?.client?.sessionId ?? null),
    label: redactAuditString(scope?.client?.label ?? null),
    threadId: redactAuditString(scope?.thread?.threadId ?? null),
    projectId: extractAuditProjectId(scope, input.params),
    access: redactAuditString(scope?.client?.access ?? null),
    outcome: input.outcome,
    code: redactAuditString(input.code ?? null),
    durationMs: Math.max(0, Math.round(input.durationMs)),
  };
}

function rotateIfNeeded(filePath: string, maxBytes: number, maxRotations: number): void {
  let size = 0;
  try {
    size = NodeFS.statSync(filePath).size;
  } catch {
    return;
  }
  if (size < maxBytes) return;
  for (let index = maxRotations; index >= 1; index -= 1) {
    const src = index === 1 ? filePath : `${filePath}.${index - 1}`;
    const dst = `${filePath}.${index}`;
    try {
      if (NodeFS.existsSync(src)) {
        NodeFS.renameSync(src, dst);
      }
    } catch {
      // Best-effort rotation.
    }
  }
}

/**
 * Durably appends one redacted JSONL audit entry to `<stateDir>/mcp-audit.jsonl`
 * (mode `0o600`), independent of Team rules. Never throws into the MCP call path.
 */
export function writeMcpAuditRecordSync(
  stateDir: string,
  record: McpAuditRecord,
  options?: {
    readonly maxBytes?: number | undefined;
    readonly maxRotations?: number | undefined;
  },
): void {
  try {
    NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const filePath = NodePath.join(stateDir, MCP_AUDIT_LOG_FILENAME);
    rotateIfNeeded(
      filePath,
      options?.maxBytes ?? MCP_AUDIT_MAX_BYTES,
      options?.maxRotations ?? MCP_AUDIT_MAX_ROTATIONS,
    );
    const line = `${JSON.stringify(record)}\n`;
    const fd = NodeFS.openSync(filePath, "a", 0o600);
    try {
      NodeFS.writeSync(fd, line, null, "utf8");
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {
    // Audit write failures must not take down MCP requests.
  }
}
