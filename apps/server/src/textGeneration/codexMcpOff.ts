import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { TextGenerationError } from "@specweave-studio/contracts";
import { resolveSpawnCommand } from "@specweave-studio/shared/shell";

import { withAgentSandboxEnv, wrapCommandWithAgentSandbox } from "../provider/AgentSandbox.ts";

/**
 * How long one `codex mcp list` may take; it answers in about 20 ms once
 * {@link MCP_LIST_OAUTH_STORE_OFF} keeps it off the network.
 */
export const CODEX_MCP_LIST_TIMEOUT = "30 seconds";

/**
 * Without this, `codex mcp list` probes every enabled HTTP server that has no
 * bearer token, Authorization header or stored login for OAuth: 8 GETs sent
 * with the server's configured headers, each waiting up to 5 s. With OAuth
 * storage off, Codex reports such a server's auth as unsupported without a
 * request or a keyring read, and lists the same servers. It goes after the
 * launch args because the last `-c` for a key wins; exec keeps the user's value.
 */
const MCP_LIST_OAUTH_STORE_OFF = ["--config", 'mcp_oauth_credentials_store="disabled"'];

/**
 * Names that may go on the command line: the names Codex accepts
 * (`validate_mcp_server_name`). None of these characters is a quote, a
 * backslash or a cmd.exe metacharacter, which matters for the Windows
 * `codex.cmd` shim, so a name needs no escaping inside a TOML string.
 */
const CODEX_MCP_SERVER_NAME = /^[a-zA-Z0-9_:@/.-]+$/;

const McpServerList = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String, enabled: Schema.Boolean })),
);
const decodeMcpServerList = Schema.decodeUnknownEffect(McpServerList);

const byCodeUnit = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** `codex mcp list` takes every flag exec's launch args pass but `--strict-config`. */
const mcpListFlags = (execFlags: ReadonlyArray<string>) =>
  execFlags.filter((arg) => arg !== "--strict-config");

/**
 * `--config` overrides that keep MCP servers and the `notify` command from
 * starting for one `codex exec` run, while every other key of the user's and
 * the project's config still applies (provider, login and workspace locks,
 * privacy and permission settings).
 *
 * Codex has no switch that turns configured MCP servers off, and which
 * servers it loads depends on CODEX_HOME, the project layers it trusts from
 * cwd up to the project root and the launch flags. So Codex names them:
 * `codex mcp list --json` runs with exec's binary, cwd, environment and
 * flags, and each server it lists as enabled gets `enabled = false`. Every
 * listed name comes from a layer Codex loaded, so the entry merges into that
 * layer's transport and needs no placeholder. The table goes in one value
 * because Codex splits `-c` keys on every dot.
 *
 * A second `codex mcp list` with the overrides must list no enabled server.
 * When either call fails, times out or prints something that is not a server
 * list, or a server to turn off has a name that cannot go on the command
 * line, this fails with a {@link TextGenerationError} and exec does not run.
 */
export const codexMcpAndNotifyOff = Effect.fn("codexMcpAndNotifyOff")(function* (input: {
  readonly operation: string;
  readonly binaryPath: string;
  /** The flags exec gets ahead of its own: launch args and the features kept off. */
  readonly execFlags: ReadonlyArray<string>;
  /** The environment `resolveSpawnCommand` resolves the binary with, as for exec. */
  readonly spawnEnvironment: NodeJS.ProcessEnv;
  /** The child's environment, as for exec. */
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const failClosed = (reason: string, cause?: unknown) =>
    new TextGenerationError({
      operation: input.operation,
      detail: `Codex MCP servers could not be turned off for text generation: ${reason}`,
      ...(cause === undefined ? {} : { cause }),
    });
  const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (text, chunk) => text + chunk,
      ),
    );

  const listServers = (overrides: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const spawnCommand = yield* resolveSpawnCommand(
        input.binaryPath,
        [
          "mcp",
          "list",
          "--json",
          ...mcpListFlags(input.execFlags),
          ...MCP_LIST_OAUTH_STORE_OFF,
          ...overrides,
        ],
        { env: input.spawnEnvironment },
      );
      const sandboxed = yield* wrapCommandWithAgentSandbox({
        command: spawnCommand.command,
        args: spawnCommand.args,
        shell: spawnCommand.shell,
      });
      const child = yield* spawner.spawn(
        ChildProcess.make(sandboxed.command, sandboxed.args, {
          env: withAgentSandboxEnv(input.environment, sandboxed.sandboxKind),
          cwd: input.cwd,
          shell: sandboxed.shell,
          stdin: "ignore",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collect(child.stdout), collect(child.stderr), child.exitCode],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode };
    }).pipe(
      Effect.scoped,
      Effect.mapError((cause) => failClosed("codex mcp list could not run", cause)),
      Effect.timeoutOption(CODEX_MCP_LIST_TIMEOUT),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(failClosed("codex mcp list timed out")),
          onSome: ({ stdout, stderr, exitCode }) =>
            exitCode === 0
              ? decodeMcpServerList(stdout).pipe(
                  Effect.mapError((cause) =>
                    failClosed("codex mcp list did not print a server list", cause),
                  ),
                )
              : Effect.fail(
                  failClosed(`codex mcp list failed: ${stderr.trim() || `exit code ${exitCode}`}`),
                ),
        }),
      ),
    );

  const enabled = [
    ...new Set(
      (yield* listServers([])).filter((server) => server.enabled).map((server) => server.name),
    ),
  ].sort(byCodeUnit);
  const badName = enabled.find((name) => !CODEX_MCP_SERVER_NAME.test(name));
  if (badName !== undefined) {
    return yield* failClosed(`the server name '${badName}' cannot go on the command line`);
  }
  const notifyOff = ["--config", "notify=[]"];
  if (enabled.length === 0) return notifyOff;

  const overrides = [
    "--config",
    `mcp_servers={${enabled.map((name) => `"${name}"={enabled=false}`).join(",")}}`,
    ...notifyOff,
  ];
  const stillOn = (yield* listServers(overrides)).filter((server) => server.enabled);
  if (stillOn.length > 0) {
    return yield* failClosed(
      `codex mcp list still shows ${stillOn.map((server) => `'${server.name}'`).join(", ")} on`,
    );
  }
  return overrides;
});
