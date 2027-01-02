import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  THREAD_CLI_MCP_AUTHORIZATION_ENV,
  THREAD_CLI_MCP_URL_ENV,
  threadCliCredentialEnvironment,
} from "../mcp/McpProviderSession.ts";
import {
  codexShellEnvironmentArgs,
  codexThreadShellEnvironmentConfig,
} from "../provider/RuntimeInstructions.ts";
import { inheritableAgentEnvironment } from "../provider/ProviderInstanceEnvironment.ts";

import {
  chooseLocalCredential,
  CLI_MCP_DEFAULT_ACCESS,
  threadCredentialFromVariables,
  decodeToolResult,
  mcpEndpointUrl,
  openStudioMcpSession,
  parseTokenCache,
  pickCachedToken,
  type StudioMcpError,
  withCachedToken,
} from "./studioMcpClient.ts";
import { refuse, withFakeStudio } from "./studioMcp.testkit.ts";

const target = (studio: { readonly url: string; readonly token: string }) => ({
  endpoint: `${studio.url}/mcp`,
  authorization: `Bearer ${studio.token}`,
});

/** The error a call failed with; a call that succeeded fails the test. */
const refusalOf = (call: Effect.Effect<unknown, StudioMcpError>) =>
  call.pipe(
    Effect.match({
      onFailure: (error) => error,
      onSuccess: () => assert.fail("The call was expected to be refused."),
    }),
  );

describe("studioMcpClient", () => {
  it("turns an origin into its /mcp URL and keeps a URL that has a path", () => {
    assert.strictEqual(mcpEndpointUrl("http://127.0.0.1:3773"), "http://127.0.0.1:3773/mcp");
    assert.strictEqual(mcpEndpointUrl("https://host.example/"), "https://host.example/mcp");
    assert.strictEqual(mcpEndpointUrl("https://host.example/x/mcp"), "https://host.example/x/mcp");
  });

  it("reads a tool result as a value or a refusal", () => {
    assert.deepStrictEqual(decodeToolResult({ structuredContent: { a: 1 }, content: [] }), {
      ok: true,
      value: { a: 1 },
    });
    assert.deepStrictEqual(decodeToolResult({ content: [{ type: "text", text: '{"b":2}' }] }), {
      ok: true,
      value: { b: 2 },
    });
    assert.deepStrictEqual(decodeToolResult({ content: [{ type: "text", text: "plain" }] }), {
      ok: true,
      value: "plain",
    });
    assert.deepStrictEqual(
      decodeToolResult({
        isError: true,
        content: [{ type: "text", text: '{"code":"capability_denied","message":"Read only."}' }],
      }),
      { ok: false, code: "capability_denied", message: "Read only." },
    );
    assert.deepStrictEqual(
      decodeToolResult({ isError: true, content: [{ type: "text", text: "boom" }] }),
      { ok: false, code: "tool_error", message: "boom" },
    );
    assert.strictEqual(decodeToolResult(undefined).ok, false);
  });

  it.effect("lists tools and calls one over JSON answers", () =>
    withFakeStudio({ studio_thread_list: (args) => ({ echoed: args }) }, (studio) =>
      Effect.gen(function* () {
        const session = yield* openStudioMcpSession(target(studio));
        const tools = yield* session.listTools;
        assert.deepStrictEqual(
          tools.map((tool) => [tool.name, tool.readOnly]),
          [["studio_thread_list", true]],
        );
        const result = yield* session.callTool("studio_thread_list", { projectId: "p" });
        assert.deepStrictEqual(result, { echoed: { projectId: "p" } });
        assert.deepStrictEqual(
          studio.requests.map((request) => request.method),
          ["initialize", "notifications/initialized", "tools/list", "tools/call"],
        );
      }),
    ),
  );

  it.effect("reads an event-stream answer", () =>
    withFakeStudio(
      { ping_tool: () => ({ ok: true }) },
      (studio) =>
        Effect.gen(function* () {
          const session = yield* openStudioMcpSession(target(studio));
          assert.deepStrictEqual(yield* session.callTool("ping_tool"), { ok: true });
        }),
      { eventStream: true },
    ),
  );

  it.effect("fails with the tool's own code and message on a refusal", () =>
    withFakeStudio({ schedule_task: () => refuse("capability_denied", "Read only.") }, (studio) =>
      Effect.gen(function* () {
        const session = yield* openStudioMcpSession(target(studio));
        const error = yield* refusalOf(session.callTool("schedule_task", {}));
        assert.strictEqual(error.kind, "tool");
        assert.strictEqual(error.code, "capability_denied");
        assert.strictEqual(error.message, "Read only. (capability_denied)");
      }),
    ),
  );

  it.effect("reports a refused token as unauthorized and an unknown tool as a protocol error", () =>
    withFakeStudio({}, (studio) =>
      Effect.gen(function* () {
        const refused = yield* Effect.flip(
          openStudioMcpSession({ endpoint: `${studio.url}/mcp`, authorization: "Bearer wrong" }),
        );
        assert.strictEqual(refused.kind, "unauthorized");
        const session = yield* openStudioMcpSession(target(studio));
        const unknown = yield* refusalOf(session.callTool("nope"));
        assert.strictEqual(unknown.kind, "protocol");
        assert.include(unknown.message, "not found");
      }),
    ),
  );

  it.effect("says nothing answers when the port is closed", () =>
    Effect.gen(function* () {
      // A port that was just free: the fake app's, after it has closed.
      const url = yield* withFakeStudio({}, (studio) => Effect.succeed(studio.url));
      const error = yield* Effect.flip(
        openStudioMcpSession({ endpoint: `${url}/mcp`, authorization: "Bearer x" }),
      );
      assert.strictEqual(error.kind, "not_running");
    }),
  );

  it("keeps one cached token per access level and never offers another service's", () => {
    const entry = { token: "t-full", sessionId: "s1", expiresAtMs: 10 * 60 * 60 * 1000 };
    const cache = withCachedToken({
      cache: undefined,
      environmentId: "env-a",
      access: "full-access",
      entry,
    });
    const both = withCachedToken({
      cache,
      environmentId: "env-a",
      access: "read-only",
      entry: { ...entry, token: "t-read" },
    });
    const roundTrip = parseTokenCache(JSON.stringify(both));
    const pick = (environmentId: string, access: "full-access" | "read-only", nowMs: number) =>
      pickCachedToken({ cache: roundTrip, environmentId, access, nowMs })?.token;
    assert.strictEqual(pick("env-a", "full-access", 0), "t-full");
    assert.strictEqual(pick("env-a", "read-only", 0), "t-read");
    assert.strictEqual(pick("env-b", "full-access", 0), undefined);
    // Inside the last five minutes it is replaced, not used.
    assert.strictEqual(pick("env-a", "full-access", entry.expiresAtMs - 60_000), undefined);
    assert.strictEqual(parseTokenCache("not json"), undefined);
    assert.strictEqual(parseTokenCache('{"entries":{}}'), undefined);
    // Another service's entries are dropped when a new one is saved.
    const replaced = withCachedToken({
      cache: both,
      environmentId: "env-b",
      access: "auto",
      entry,
    });
    assert.deepStrictEqual(Object.keys(replaced.entries), ["auto"]);
  });

  describe("thread CLI credentials", () => {
    // Inert fixture values: no real credential or endpoint.
    const fixture = {
      endpoint: "http://127.0.0.1:1/mcp",
      authorizationHeader: "Bearer fixture-thread-a",
      cliAuthorizationHeader: "Bearer fixture-thread-a",
    };
    const noThread = { threadId: undefined, url: undefined, authorization: undefined };
    const threadA = {
      threadId: "thread-a",
      url: fixture.endpoint,
      authorization: fixture.authorizationHeader,
    };

    it("uses the thread's own credential inside a thread and mints nothing", () => {
      const choice = chooseLocalCredential({ access: Option.none(), thread: threadA });
      assert.deepStrictEqual(choice, {
        kind: "thread",
        target: { endpoint: fixture.endpoint, authorization: fixture.authorizationHeader },
      });
      // A bare token and an origin are normalised, as ACP's pair may be either.
      assert.deepStrictEqual(
        chooseLocalCredential({
          access: Option.none(),
          thread: { threadId: "t", url: "http://127.0.0.1:1", authorization: "bare" },
        }),
        {
          kind: "thread",
          target: { endpoint: "http://127.0.0.1:1/mcp", authorization: "Bearer bare" },
        },
      );
    });

    it("never presents an ACP agent's own MCP credential, which only marks the shell", () => {
      const none = Option.none<string>();
      const acpOnly = threadCredentialFromVariables({
        threadId: none,
        url: none,
        authorization: Option.some("  "),
        acpUrl: Option.some(fixture.endpoint),
        acpAuthorization: Option.some("Bearer fixture-native"),
      });
      assert.deepStrictEqual(acpOnly, {
        threadId: "acp-session",
        url: undefined,
        authorization: undefined,
      });
      // In a thread with no CLI credential: refused, not minted, and the native token is unused.
      const choice = chooseLocalCredential({ access: Option.none(), thread: acpOnly });
      assert.strictEqual(choice.kind, "refuse");
      assert.notInclude(JSON.stringify(choice), "fixture-native");
      // The CLI pair the app gives ACP threads is what gets presented.
      assert.strictEqual(
        threadCredentialFromVariables({
          threadId: Option.some("thread-acp"),
          url: Option.some("http://127.0.0.1:2/mcp"),
          authorization: Option.some("Bearer fixture-cli"),
          acpUrl: Option.some(fixture.endpoint),
          acpAuthorization: Option.some("Bearer fixture-native"),
        }).authorization,
        "Bearer fixture-cli",
      );
    });

    it("hands the CLI only its own credential class, never the agent's", () => {
      assert.deepStrictEqual(
        threadCliCredentialEnvironment({
          endpoint: fixture.endpoint,
          cliAuthorizationHeader: "Bearer fixture-cli",
        }),
        {
          [THREAD_CLI_MCP_URL_ENV]: fixture.endpoint,
          [THREAD_CLI_MCP_AUTHORIZATION_ENV]: "Bearer fixture-cli",
        },
      );
      // A session without a CLI credential hands the shell nothing, not the native token.
      assert.deepStrictEqual(threadCliCredentialEnvironment({ endpoint: fixture.endpoint }), {});
    });

    it("gives each thread its own credential, never another thread's", () => {
      const threadB = { ...threadA, threadId: "thread-b", authorization: "Bearer fixture-b" };
      const a = chooseLocalCredential({ access: Option.none(), thread: threadA });
      const b = chooseLocalCredential({ access: Option.none(), thread: threadB });
      assert.strictEqual(a.kind === "thread" && a.target.authorization, "Bearer fixture-thread-a");
      assert.strictEqual(b.kind === "thread" && b.target.authorization, "Bearer fixture-b");
    });

    it("refuses --access inside a thread, full access included", () => {
      for (const access of ["full-access", "auto", "read-only"] as const) {
        const choice = chooseLocalCredential({ access: Option.some(access), thread: threadA });
        assert.strictEqual(choice.kind, "refuse");
      }
    });

    it("refuses a thread shell without a credential instead of minting one", () => {
      for (const thread of [
        { ...noThread, threadId: "thread-a" },
        { ...noThread, threadId: "thread-a", url: fixture.endpoint },
        { ...noThread, authorization: fixture.authorizationHeader },
      ]) {
        const choice = chooseLocalCredential({ access: Option.none(), thread });
        assert.strictEqual(choice.kind, "refuse");
        assert.notInclude(JSON.stringify(choice), "fixture-thread-a");
      }
    });

    it("never mints full access for the owner unless it is named", () => {
      assert.notStrictEqual(CLI_MCP_DEFAULT_ACCESS, "full-access");
      assert.deepStrictEqual(chooseLocalCredential({ access: Option.none(), thread: noThread }), {
        kind: "mint",
        access: "auto",
      });
      // The owner's explicit workflows outside a thread keep working.
      for (const access of ["full-access", "read-only"] as const) {
        assert.deepStrictEqual(
          chooseLocalCredential({ access: Option.some(access), thread: noThread }),
          { kind: "mint", access },
        );
      }
    });

    it("hands Codex the credential over per-thread config, never on its command line", () => {
      const config = codexThreadShellEnvironmentConfig(
        { threadId: "thread-a", tool: "codex" },
        fixture,
      );
      assert.strictEqual(
        config[`shell_environment_policy.set.${THREAD_CLI_MCP_AUTHORIZATION_ENV}`],
        fixture.authorizationHeader,
      );
      assert.strictEqual(
        config[`shell_environment_policy.set.${THREAD_CLI_MCP_URL_ENV}`],
        fixture.endpoint,
      );
      const args = codexShellEnvironmentArgs({ threadId: "thread-a", tool: "codex" }).join(" ");
      assert.notInclude(args, "fixture-thread-a");
      assert.notInclude(args, THREAD_CLI_MCP_AUTHORIZATION_ENV);
      // Without a session the thread gets no credential variables at all.
      assert.deepStrictEqual(threadCliCredentialEnvironment(undefined), {});
      assert.notProperty(
        codexThreadShellEnvironmentConfig({ threadId: "thread-a", tool: "codex" }),
        `shell_environment_policy.set.${THREAD_CLI_MCP_AUTHORIZATION_ENV}`,
      );
    });

    it("drops another thread's CLI credential from an inherited environment", () => {
      const inherited = inheritableAgentEnvironment(
        {
          PATH: "/usr/bin",
          ...threadCliCredentialEnvironment(fixture),
          SPECWITHCODE_STUDIO_MCP_AUTHORIZATION: fixture.authorizationHeader,
        },
        "linux",
      );
      assert.deepStrictEqual(inherited, { PATH: "/usr/bin" });
    });
  });
});
