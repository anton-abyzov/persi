import type { McpServer } from "@specweave-studio/effect-acp/compat";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import { parseJson } from "../../json.ts";

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function pairs(value: unknown = {}) {
  if (!record(value)) return undefined;
  const result: { name: string; value: string }[] = [];
  for (const [name, item] of Object.entries(value)) {
    if (typeof item !== "string" || !name.trim()) return undefined;
    result.push({ name, value: item });
  }
  return result;
}

function declaration(name: string, entry: unknown): McpServer | undefined {
  if (!name.trim() || !record(entry) || entry.disabled === true || entry.type === "sse") return;
  const url = entry.serverUrl ?? entry.url ?? entry.httpUrl;
  if (url !== undefined) {
    const headers = pairs(entry.headers);
    if (
      entry.command !== undefined ||
      !headers ||
      typeof url !== "string" ||
      !/^https?:\/\//iu.test(url) ||
      !URL.canParse(url)
    )
      return;
    return { type: "http", name, url, headers };
  }
  const { command, args = [] } = entry;
  const env = pairs(entry.env);
  if (
    typeof command !== "string" ||
    !command.trim() ||
    !Array.isArray(args) ||
    !args.every((arg) => typeof arg === "string") ||
    !env
  )
    return;
  return { name, command, args, env };
}

/** The current CLI file takes precedence even when its entry disables a legacy server. */
export const readAntigravityMcpServers = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  home: string,
) {
  const seen = new Set(["studio-code"]);
  const servers: McpServer[] = [];
  for (const folder of ["config", "antigravity"]) {
    const file = path.join(home, ".gemini", folder, "mcp_config.json");
    // Match the server library's 2 MiB file limit and skip special files.
    const info = yield* fs.stat(file).pipe(Effect.orElseSucceed(() => undefined));
    if (info?.type !== "File" || Number(info.size) > 2 * 1024 * 1024) continue;
    const config: unknown = yield* fs.readFileString(file).pipe(
      Effect.flatMap((text) => Effect.try(() => parseJson(text))),
      Effect.orElseSucceed(() => undefined),
    );
    if (!record(config) || !record(config.mcpServers)) continue;
    for (const [name, entry] of Object.entries(config.mcpServers)) {
      if (seen.has(name)) continue;
      seen.add(name);
      const server = declaration(name, entry);
      if (server) servers.push(server);
    }
  }
  return servers;
});

interface RemoteMcpServer {
  readonly name: string;
  readonly url: string;
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

/** True when the remote server answers an MCP `initialize` with a 2xx status. */
export type RemoteMcpProbe = (server: RemoteMcpServer) => Effect.Effect<boolean>;

const PROBE_TIMEOUT = Duration.seconds(4);
const PROBE_CACHE_MS = 2 * 60 * 1000;
const probeCache = new Map<string, { readonly ok: boolean; readonly at: number }>();

const initializeRequest = JSON.stringify({
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "persi-mcp-check", version: "1" },
  },
});

/**
 * Sends the `initialize` request the Antigravity agent would send first.
 * The agent stops the whole session when one configured server fails to
 * start, so a server that refuses it (no sign-in, wrong URL, offline) is
 * left out rather than breaking every thread. Results are cached briefly so
 * respawns do not repeat the request.
 */
export const checkRemoteMcpServer = (server: RemoteMcpServer) =>
  Effect.gen(function* () {
    const key = [server.url, ...server.headers.map(({ name, value }) => `${name}\n${value}`)].join(
      "\u0000",
    );
    const cached = probeCache.get(key);
    const now = yield* Clock.currentTimeMillis;
    if (cached && now - cached.at < PROBE_CACHE_MS) return cached.ok;
    const http = yield* HttpClient.HttpClient;
    const headers: Record<string, string> = { accept: "application/json, text/event-stream" };
    for (const header of server.headers) headers[header.name] = header.value;
    const ok = yield* Effect.gen(function* () {
      const response = yield* http.execute(
        HttpClientRequest.post(server.url).pipe(
          HttpClientRequest.setHeaders(headers),
          HttpClientRequest.bodyText(initializeRequest, "application/json"),
        ),
      );
      const accepted = response.status >= 200 && response.status < 300;
      const session = response.headers["mcp-session-id"];
      if (accepted && session) {
        // Close the probe's session; failures here do not matter.
        yield* http
          .execute(
            HttpClientRequest.delete(server.url).pipe(
              HttpClientRequest.setHeaders({ ...headers, "mcp-session-id": session }),
            ),
          )
          .pipe(Effect.timeout(Duration.seconds(1)), Effect.ignore);
      }
      return accepted;
    }).pipe(
      Effect.scoped,
      Effect.timeout(PROBE_TIMEOUT),
      // Any failure, including a crashed transport, means the agent would fail too.
      Effect.catchCause(() => Effect.succeed(false)),
    );
    probeCache.set(key, { ok, at: now });
    return ok;
  });

export const probeRemoteMcpServer: RemoteMcpProbe = (server) =>
  checkRemoteMcpServer(server).pipe(Effect.provide(FetchHttpClient.layer));

/** The remote servers here come from `declaration`, so their fields are strings. */
function remoteServer(server: McpServer): RemoteMcpServer | undefined {
  if (!("type" in server) || server.type !== "http") return undefined;
  const {
    name,
    url,
    headers = [],
  } = server as {
    readonly name: string;
    readonly url: string;
    readonly headers?: RemoteMcpServer["headers"];
  };
  return { name, url, headers };
}

/** Keeps local servers and the remote servers that accept `initialize`. */
export const reachableAntigravityMcpServers = Effect.fnUntraced(function* (
  servers: ReadonlyArray<McpServer>,
  probe: RemoteMcpProbe = probeRemoteMcpServer,
) {
  const checked = yield* Effect.forEach(
    servers,
    (server) => {
      const target = remoteServer(server);
      if (!target) return Effect.succeed(server);
      return probe(target).pipe(
        Effect.tap((ok) =>
          ok
            ? Effect.void
            : Effect.logWarning(
                `Left out Antigravity MCP server "${target.name}": it did not accept a connection without a sign-in.`,
              ),
        ),
        Effect.map((ok) => (ok ? server : undefined)),
      );
    },
    { concurrency: "unbounded" },
  );
  return checked.filter((server): server is McpServer => server !== undefined);
});
