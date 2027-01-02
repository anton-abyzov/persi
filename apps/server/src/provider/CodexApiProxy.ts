// @effect-diagnostics nodeBuiltinImport:off -- Ephemeral loopback HTTP CONNECT proxy for Codex macOS Seatbelt network confinement.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

const DEFAULT_ALLOWED_EXACT_HOSTS: ReadonlySet<string> = new Set([
  "api.openai.com",
  "auth.openai.com",
  "auth0.openai.com",
  "chatgpt.com",
  "ab.chatgpt.com",
  "cdn.openai.com",
]);

const DEFAULT_ALLOWED_SUFFIXES: ReadonlyArray<string> = [
  ".openai.com",
  ".chatgpt.com",
  ".oaiusercontent.com",
];

const CONNECT_TIMEOUT_MS = 15_000;

export interface CodexApiProxyTarget {
  readonly host: string;
  readonly port: number;
}

export class CodexApiProxyError extends Schema.TaggedError<CodexApiProxyError>()(
  "CodexApiProxyError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface CodexApiProxyHandle {
  readonly proxyUrl: string;
  readonly port: number;
  readonly allowedTargets: ReadonlyArray<string>;
}

function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

function isPrivateOrMetadataHost(host: string): boolean {
  const normalized = normalizeHost(host);
  if (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "0.0.0.0" ||
    normalized === "169.254.169.254" ||
    normalized === "metadata.google.internal"
  ) {
    return true;
  }
  if (normalized.startsWith("10.") || normalized.startsWith("127.")) return true;
  if (normalized.startsWith("169.254.") || normalized.startsWith("192.168.")) return true;
  const match172 = /^172\.(\d+)\./.exec(normalized);
  if (match172 !== null) {
    const second = Number(match172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (normalized.startsWith("fc") || normalized.startsWith("fd") || normalized.startsWith("fe80")) {
    return true;
  }
  return false;
}

function extractEnvBaseUrlTargets(
  environment: NodeJS.ProcessEnv | undefined,
): ReadonlyArray<CodexApiProxyTarget> {
  if (environment === undefined) return [];
  const targets: Array<CodexApiProxyTarget> = [];
  for (const key of ["OPENAI_BASE_URL", "CODEX_BASE_URL"] as const) {
    const raw = environment[key]?.trim();
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
      const host = normalizeHost(parsed.hostname);
      if (host.length === 0 || isPrivateOrMetadataHost(host)) continue;
      const port =
        parsed.port.length > 0 ? Number(parsed.port) : parsed.protocol === "http:" ? 80 : 443;
      if (!Number.isInteger(port) || port < 1 || port > 65_535) continue;
      targets.push({ host, port });
    } catch {
      // Ignore malformed custom base URLs; fail closed.
    }
  }
  return targets;
}

export function isCodexApiProxyTargetAllowed(
  rawHost: string,
  port: number,
  extraTargets: ReadonlyArray<CodexApiProxyTarget> = [],
): boolean {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return false;
  const host = normalizeHost(rawHost);
  if (host.length === 0 || isPrivateOrMetadataHost(host)) return false;
  if (extraTargets.some((target) => normalizeHost(target.host) === host && target.port === port)) {
    return true;
  }
  if (port !== 443) return false;
  if (NodeNet.isIP(host) !== 0) return false;
  if (DEFAULT_ALLOWED_EXACT_HOSTS.has(host)) return true;
  return DEFAULT_ALLOWED_SUFFIXES.some(
    (suffix) => host.length > suffix.length && host.endsWith(suffix),
  );
}

function parseConnectAuthority(authority: string): CodexApiProxyTarget | null {
  const trimmed = authority.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith("[")) {
    const closing = trimmed.indexOf("]");
    if (closing <= 1 || trimmed[closing + 1] !== ":") return null;
    const host = trimmed.slice(1, closing);
    const port = Number(trimmed.slice(closing + 2));
    return Number.isInteger(port) ? { host, port } : null;
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon <= 0) return null;
  const host = trimmed.slice(0, colon);
  const port = Number(trimmed.slice(colon + 1));
  return Number.isInteger(port) ? { host, port } : null;
}

/**
 * Starts a loopback-only HTTP CONNECT proxy scoped to `scope` so macOS Codex
 * sessions with `networkAccess: false` can reach OpenAI/ChatGPT API endpoints
 * while the kernel Seatbelt profile denies all non-localhost outbound traffic
 * (including direct `*:443` and DNS `*:53` exfiltration).
 */
export function startCodexApiProxy(input: {
  readonly scope: Scope.Scope;
  readonly environment?: NodeJS.ProcessEnv | undefined;
}): Effect.Effect<CodexApiProxyHandle, CodexApiProxyError> {
  const extraTargets = extractEnvBaseUrlTargets(input.environment);
  return Effect.acquireRelease(
    Effect.callback<
      {
        readonly server: NodeHttp.Server;
        readonly sockets: Set<NodeNet.Socket>;
        readonly handle: CodexApiProxyHandle;
      },
      CodexApiProxyError
    >((resume) => {
      const sockets = new Set<NodeNet.Socket>();
      const server = NodeHttp.createServer((_req, res) => {
        res.writeHead(405, { "Content-Type": "text/plain" });
        res.end("Only HTTPS CONNECT to allowlisted Codex API hosts is permitted.\n");
      });

      server.on("connection", (socket) => {
        sockets.add(socket);
        socket.on("close", () => {
          sockets.delete(socket);
        });
      });

      server.on("connect", (req, clientSocket, head) => {
        const parsed = parseConnectAuthority(req.url ?? "");
        if (
          parsed === null ||
          !isCodexApiProxyTargetAllowed(parsed.host, parsed.port, extraTargets)
        ) {
          clientSocket.write(
            "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nHost not allowed by Persi Codex network policy.\n",
          );
          clientSocket.destroy();
          return;
        }
        const upstream = NodeNet.connect({
          host: parsed.host,
          port: parsed.port,
          timeout: CONNECT_TIMEOUT_MS,
        });
        sockets.add(upstream);
        const cleanup = () => {
          sockets.delete(upstream);
          if (!upstream.destroyed) upstream.destroy();
          if (!clientSocket.destroyed) clientSocket.destroy();
        };
        upstream.on("connect", () => {
          upstream.setTimeout(0);
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length > 0) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        upstream.on("timeout", cleanup);
        upstream.on("error", () => {
          if (!clientSocket.destroyed) {
            clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
          }
          cleanup();
        });
        clientSocket.on("error", cleanup);
        clientSocket.on("close", () => {
          if (!upstream.destroyed) upstream.destroy();
        });
        upstream.on("close", () => {
          sockets.delete(upstream);
          if (!clientSocket.destroyed) clientSocket.destroy();
        });
      });

      server.once("error", (err) => {
        resume(
          Effect.fail(
            new CodexApiProxyError({
              detail: `Codex API proxy failed to listen: ${String(err)}`,
              cause: err,
            }),
          ),
        );
      });

      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address === null || typeof address === "string") {
          server.close();
          resume(
            Effect.fail(
              new CodexApiProxyError({
                detail: "Codex API proxy failed to bind a TCP loopback port.",
              }),
            ),
          );
          return;
        }
        const port = address.port;
        resume(
          Effect.succeed({
            server,
            sockets,
            handle: {
              proxyUrl: `http://127.0.0.1:${port}`,
              port,
              allowedTargets: [
                ...DEFAULT_ALLOWED_EXACT_HOSTS,
                ...DEFAULT_ALLOWED_SUFFIXES.map((suffix) => `*${suffix}`),
                ...extraTargets.map((target) => `${target.host}:${target.port}`),
              ],
            },
          }),
        );
      });
    }),
    ({ server, sockets }) =>
      Effect.sync(() => {
        for (const socket of sockets) {
          socket.destroy();
        }
        sockets.clear();
        server.close();
      }),
  ).pipe(
    Effect.provideService(Scope.Scope, input.scope),
    Effect.map((entry) => entry.handle),
  );
}
