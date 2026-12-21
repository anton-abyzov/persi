import type { McpServer } from "@specweave-studio/effect-acp/compat";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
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
export type RemoteMcpProbe = (
  server: RemoteMcpServer,
) => Effect.Effect<boolean, never, Crypto.Crypto>;

const PROBE_TIMEOUT = Duration.seconds(4);
const PROBE_CACHE_MS = 2 * 60 * 1000;
/** Keyed by a SHA-256 of the URL and headers, so no header value is kept. */
const probeCache = new Map<string, { readonly ok: boolean; readonly at: number }>();
/** A redirect is a refusal: following one would turn the POST into a GET and could carry headers to another host. */
const NO_REDIRECTS: RequestInit = { redirect: "manual" };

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

const probeCacheKey = (server: RemoteMcpServer) =>
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto;
    const material = [server.url, ...server.headers.flatMap(({ name, value }) => [name, value])];
    const digest = yield* crypto.digest(
      "SHA-256",
      new TextEncoder().encode(material.join("\u0000")),
    );
    return Hex.encode(digest);
  }).pipe(Effect.orElseSucceed(() => undefined));

/**
 * Sends the `initialize` request the Antigravity agent would send first.
 * The agent stops the whole session when one configured server fails to
 * start, so a server that refuses it (no sign-in, wrong URL, offline) is
 * left out rather than breaking every thread. Results are cached briefly so
 * respawns do not repeat the request. Requests are not traced, because the
 * URL and headers can carry credentials.
 */
export const checkRemoteMcpServer = (server: RemoteMcpServer) =>
  Effect.gen(function* () {
    const key = yield* probeCacheKey(server);
    const now = yield* Clock.currentTimeMillis;
    for (const [entry, value] of probeCache)
      if (now < value.at || now - value.at >= PROBE_CACHE_MS) probeCache.delete(entry);
    const cached = key === undefined ? undefined : probeCache.get(key);
    if (cached) return cached.ok;
    const http = HttpClient.withScope(yield* HttpClient.HttpClient);
    const headers: Record<string, string> = { accept: "application/json, text/event-stream" };
    for (const header of server.headers) headers[header.name] = header.value;
    const { ok, session } = yield* http
      .execute(
        HttpClientRequest.post(server.url).pipe(
          HttpClientRequest.setHeaders(headers),
          HttpClientRequest.bodyText(initializeRequest, "application/json"),
        ),
      )
      .pipe(
        Effect.map((response) => {
          const accepted = response.status >= 200 && response.status < 300;
          return {
            ok: accepted,
            session: accepted ? response.headers["mcp-session-id"] : undefined,
          };
        }),
        Effect.scoped,
        Effect.timeout(PROBE_TIMEOUT),
        // Any failure, including a crashed transport, means the agent would fail too.
        Effect.catchCause(() => Effect.succeed({ ok: false, session: undefined })),
      );
    if (session) {
      // Close the probe's session on its own short budget; failures here do not matter.
      yield* http
        .execute(
          HttpClientRequest.delete(server.url).pipe(
            HttpClientRequest.setHeaders({ ...headers, "mcp-session-id": session }),
          ),
        )
        .pipe(Effect.scoped, Effect.timeout(Duration.seconds(1)), Effect.ignore);
    }
    if (key !== undefined) probeCache.set(key, { ok, at: now });
    return ok;
  }).pipe(
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECTS),
  );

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
                `Left out Antigravity MCP server "${target.name}": it did not accept an MCP connection (no sign-in, offline, redirected or too slow).`,
              ),
        ),
        Effect.map((ok) => (ok ? server : undefined)),
      );
    },
    { concurrency: "unbounded" },
  );
  return checked.filter((server): server is McpServer => server !== undefined);
});
