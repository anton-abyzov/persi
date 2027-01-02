// @effect-diagnostics-next-line nodeBuiltinImport:off -- Test inspects real temp files and permissions.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Test builds temp file paths.
import * as NodePath from "node:path";

import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@specweave-studio/contracts";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../config.ts";
import {
  MCP_AUDIT_LOG_FILENAME,
  buildMcpAuditRecord,
  redactAuditString,
  writeMcpAuditRecordSync,
  writeMcpCliRefusalAuditSync,
  writeMcpHttpAuthAuditSync,
  type McpAuditRecord,
} from "./McpAuditLog.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";

const AuditTestToolkit = Toolkit.make(
  Tool.make("audit_read_tool", {
    description: "Read-only test tool",
    parameters: Schema.Struct({ projectId: Schema.optional(Schema.String) }),
    success: Schema.Struct({ ok: Schema.Boolean }),
    failure: OrchestratorMcpFailure,
  }).annotate(Tool.Readonly, true),
  Tool.make("audit_refuse_tool", {
    description: "Refusal test tool",
    parameters: Schema.Struct({ projectId: Schema.optional(Schema.String) }),
    success: Schema.Struct({ ok: Schema.Boolean }),
    failure: OrchestratorMcpFailure,
  }).annotate(Tool.Readonly, true),
);

function readAuditRecords(stateDir: string): ReadonlyArray<McpAuditRecord> {
  const filePath = NodePath.join(stateDir, MCP_AUDIT_LOG_FILENAME);
  const raw = NodeFS.readFileSync(filePath, "utf8").trim();
  if (raw.length === 0) return [];
  return raw.split("\n").map((line) => JSON.parse(line) as McpAuditRecord);
}

describe("McpAuditLog", () => {
  it("redacts bearer tokens, JWTs, provider API keys, and query secrets while keeping benign labels", () => {
    assert.strictEqual(
      redactAuditString(
        "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc12345",
      ),
      "[redacted]",
    );
    assert.strictEqual(
      redactAuditString("client sk-proj-abcdefghijklmnop and ghp_1234567890abcdef1234"),
      "client [redacted] and [redacted]",
    );
    assert.strictEqual(
      redactAuditString("label token=supersecretvalue123\nnewline"),
      "label [redacted] newline",
    );
    assert.strictEqual(redactAuditString("CI deploy bot"), "CI deploy bot");
    assert.strictEqual(redactAuditString("   "), null);
  });

  it("rotates mcp-audit.jsonl when file size crosses maxBytes", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-audit-rotate-"));
    try {
      for (let i = 0; i < 6; i += 1) {
        writeMcpAuditRecordSync(
          dir,
          buildMcpAuditRecord({
            ts: DateTime.formatIso(DateTime.makeUnsafe(1_700_000_000_000 + i * 1_000)),
            tool: `tool_${i}`,
            scope: undefined,
            outcome: "ok",
            durationMs: 5,
          }),
          { maxBytes: 120, maxRotations: 2 },
        );
      }
      const primary = NodePath.join(dir, MCP_AUDIT_LOG_FILENAME);
      assert.isTrue(NodeFS.existsSync(primary));
      assert.isTrue(NodeFS.existsSync(`${primary}.1`));
      assert.isTrue(NodeFS.existsSync(`${primary}.2`));
      assert.isFalse(NodeFS.existsSync(`${primary}.3`));
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.effect(
    "writes durable 0o600 redacted JSONL records for every /mcp call without Team rules",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-mcp-audit-"));
        try {
          const configLayer = ServerConfig.layerTest(root, { prefix: "persi-mcp-audit-cfg-" }).pipe(
            Layer.provide(NodeServices.layer),
          );

          const handlersLayer = McpToolAccess.HandlersLayer.layer(
            McpToolAccess.toLayer(AuditTestToolkit, {
              audit_read_tool: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
              audit_refuse_tool: McpToolAccess.reads(() =>
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "capability_denied",
                    message: "Denied for test.",
                  }),
                ),
              ),
            }),
          );

          const envLayer = Layer.provideMerge(handlersLayer, configLayer);
          yield* Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            const kit = yield* AuditTestToolkit;

            const staticScope: McpInvocationContext.McpInvocationScope = {
              environmentId: EnvironmentId.make("environment"),
              requestNamespace: "client:tok_audit_1",
              thread: undefined,
              client: {
                staticToken: true,
                sessionId: "tok_audit_1",
                label: "Runner Bearer secret_token_12345678",
                access: "auto",
                projectIds: [ProjectId.make("proj-allowed")],
                allowFleet: false,
              },
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            };
            const cliScope: McpInvocationContext.McpInvocationScope = {
              environmentId: EnvironmentId.make("environment"),
              requestNamespace: "cli:thr_cli_1",
              thread: {
                threadId: ThreadId.make("thr_cli_1"),
                providerSessionId: "provider:thr_cli_1",
                providerInstanceId: ProviderInstanceId.make("codex"),
                credential: "cli",
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            };

            const okParts = yield* kit
              .handle("audit_read_tool", { projectId: "proj-allowed" })
              .pipe(
                Stream.unwrap,
                Stream.runCollect,
                Effect.provideService(McpInvocationContext.McpInvocationContext, staticScope),
              );
            assert.deepStrictEqual(okParts.at(-1)?.result, { ok: true });

            const refusedExit = yield* Effect.exit(
              kit
                .handle("audit_refuse_tool", { projectId: "proj-cli" })
                .pipe(
                  Stream.unwrap,
                  Stream.runCollect,
                  Effect.provideService(McpInvocationContext.McpInvocationContext, cliScope),
                ),
            );
            assert.isTrue(Exit.isFailure(refusedExit));

            const logPath = NodePath.join(config.stateDir, MCP_AUDIT_LOG_FILENAME);
            assert.isTrue(NodeFS.existsSync(logPath));
            if ((yield* HostProcessPlatform) !== "win32") {
              const mode = NodeFS.statSync(logPath).mode & 0o777;
              assert.strictEqual(mode, 0o600);
            }

            const records = readAuditRecords(config.stateDir);
            assert.strictEqual(records.length, 2);

            const [first, second] = records;
            assert.strictEqual(first!.tool, "audit_read_tool");
            assert.strictEqual(first!.callerKind, "static-token");
            assert.strictEqual(first!.sessionId, "tok_audit_1");
            assert.strictEqual(first!.projectId, "proj-allowed");
            assert.strictEqual(first!.access, "auto");
            assert.strictEqual(first!.outcome, "ok");
            assert.strictEqual(first!.code, null);
            assert.strictEqual(first!.label, "Runner [redacted]");
            assert.isFalse(first!.label!.includes("secret_token_12345678"));

            assert.strictEqual(second!.tool, "audit_refuse_tool");
            assert.strictEqual(second!.callerKind, "cli");
            assert.strictEqual(second!.threadId, "thr_cli_1");
            assert.strictEqual(second!.projectId, "proj-cli");
            assert.strictEqual(second!.outcome, "refused");
            assert.strictEqual(second!.code, "capability_denied");
          }).pipe(Effect.provide(envLayer));
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
  );

  it("tightens pre-existing looser audit log permissions to 0o600 and writes redacted HTTP/CLI refusal entries", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-audit-chmod-"));
    try {
      const filePath = NodePath.join(dir, MCP_AUDIT_LOG_FILENAME);
      NodeFS.writeFileSync(filePath, "", { mode: 0o644 });
      if (HostProcessPlatform.defaultValue() !== "win32") {
        NodeFS.chmodSync(filePath, 0o644);
      }

      writeMcpHttpAuthAuditSync(dir, {
        ts: "2027-01-02T00:00:00.000Z",
        code: "dpop_missing_proof Bearer secret_raw_token_12345678",
      });
      writeMcpCliRefusalAuditSync(dir, {
        ts: "2027-01-02T00:00:01.000Z",
        tool: "preview_snapshot",
        scope: {
          environmentId: EnvironmentId.make("environment"),
          requestNamespace: "cli:thr_cli_img",
          thread: {
            threadId: ThreadId.make("thr_cli_img"),
            providerSessionId: "provider:thr_cli_img",
            providerInstanceId: ProviderInstanceId.make("codex"),
            credential: "cli",
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        params: { projectId: "proj-1" },
      });

      if (HostProcessPlatform.defaultValue() !== "win32") {
        assert.strictEqual(NodeFS.statSync(filePath).mode & 0o777, 0o600);
      }
      const records = readAuditRecords(dir);
      assert.strictEqual(records.length, 2);
      assert.strictEqual(records[0]!.tool, "mcp.http.auth");
      assert.strictEqual(records[0]!.outcome, "refused");
      assert.strictEqual(records[0]!.code, "dpop_missing_proof [redacted]");
      assert.strictEqual(records[1]!.tool, "preview_snapshot");
      assert.strictEqual(records[1]!.callerKind, "cli");
      assert.strictEqual(records[1]!.code, "cli_credential_denied");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
