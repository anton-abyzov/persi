import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@specweave-studio/contracts";

import * as McpProviderSession from "../../mcp/McpProviderSession.ts";
import * as AcpAdapterV2 from "./AcpAdapterV2.ts";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";

// 1716 AC-01: a thread's shell gets its CLI credential, never the agent's own.
// Inert fixture values: two distinct headers, neither a real credential.
const NATIVE = "Bearer fixture-native";
const CLI = "Bearer fixture-cli";
const ENDPOINT = "http://127.0.0.1:43123/mcp";

const withSession = (threadId: ThreadId, instance: string, run: () => void) => {
  McpProviderSession.setMcpProviderSession({
    environmentId: EnvironmentId.make("environment-delivery"),
    threadId,
    providerSessionId: `mcp-session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make(instance),
    endpoint: ENDPOINT,
    authorizationHeader: NATIVE,
    cliAuthorizationHeader: CLI,
    browserToolsAvailable: false,
  });
  try {
    run();
  } finally {
    McpProviderSession.clearMcpProviderSession(threadId);
  }
};

const cliPair = {
  [McpProviderSession.THREAD_CLI_MCP_URL_ENV]: ENDPOINT,
  [McpProviderSession.THREAD_CLI_MCP_AUTHORIZATION_ENV]: CLI,
};

describe("thread CLI credential delivery", () => {
  it("Claude: the query environment carries the CLI pair beside the agent's own header", () => {
    const threadId = ThreadId.make("thread-delivery-claude");
    withSession(threadId, "claudeAgent", () => {
      const overrides = ClaudeAdapterV2.claudeMcpQueryOverrides({
        threadId,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        readOnlySandbox: false,
      });
      assert.deepEqual(overrides.mcpEnvironment, {
        [ClaudeAdapterV2.CLAUDE_STUDIO_MCP_AUTHORIZATION_ENV]: NATIVE,
        ...cliPair,
      });
    });
  });

  it("Codex: per-thread shell config carries the CLI pair, never the agent's header", () => {
    const threadId = ThreadId.make("thread-delivery-codex");
    withSession(threadId, "codex", () => {
      const { config } = CodexAdapterV2.codexThreadRuntimeParams({
        threadId,
        modelSelection: { model: "gpt-5.4" },
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/w" },
      });
      const shellValues = Object.entries(config)
        .filter(([key]) => key.startsWith("shell_environment_policy.set."))
        .map(([, value]) => value);
      assert.include(shellValues, CLI);
      assert.notInclude(shellValues, NATIVE);
      assert.equal(
        config[
          `shell_environment_policy.set.${McpProviderSession.THREAD_CLI_MCP_AUTHORIZATION_ENV}`
        ],
        CLI,
      );
    });
  });

  it("ACP: terminals carry the CLI pair; the native pair stays the agent's", () => {
    const threadId = ThreadId.make("thread-delivery-acp");
    withSession(threadId, "copilot", () => {
      const environment = AcpAdapterV2.acpTerminalEnvironment(
        threadId,
        { command: "/usr/bin/node", entrypoint: "/app/bin.js" },
        { driver: ProviderDriverKind.make("copilot"), specweaveTool: "copilot" },
        undefined,
        ProviderInstanceId.make("copilot"),
        undefined,
      );
      assert.equal(environment?.[McpProviderSession.THREAD_CLI_MCP_AUTHORIZATION_ENV], CLI);
      assert.equal(environment?.[McpProviderSession.THREAD_CLI_MCP_URL_ENV], ENDPOINT);
    });
  });

  it("no CLI credential in the session means no CLI variables at all", () => {
    assert.deepEqual(McpProviderSession.threadCliCredentialEnvironment({ endpoint: ENDPOINT }), {});
  });
});
