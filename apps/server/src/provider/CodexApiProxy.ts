// @effect-diagnostics nodeBuiltinImport:off -- Ephemeral loopback HTTP CONNECT proxy for Codex macOS Seatbelt network confinement.
import * as NodeDns from "node:dns";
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
  let trimmed = raw.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    trimmed = trimmed.slice(1, -1);
  }
  const zoneIndex = trimmed.indexOf("%");
  if (zoneIndex >= 0) {
    trimmed = trimmed.slice(0, zoneIndex);
  }
  return trimmed.toLowerCase().replace(/\.+$/, "");
}

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: Array<number> = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isPrivateOrMetadataIpv4(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / shared address space
  if (a === 169 && b === 254) return true; // link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments (192.0.0.0/24)
  if (a === 192 && b === 168) return true;
  return false;
}

function expandIpv6Hextets(rawIp: string): ReadonlyArray<number> | null {
  if (!rawIp.includes(":")) return null;
  let ip = rawIp;
  const lastColon = ip.lastIndexOf(":");
  const tail = ip.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4Octets(tail);
    if (v4 === null) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const parseGroup = (part: string): ReadonlyArray<number> | null => {
    if (part.length === 0) return [];
    const tokens = part.split(":");
    const values: Array<number> = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      values.push(Number.parseInt(token, 16));
    }
    return values;
  };
  const left = parseGroup(halves[0]!);
  if (left === null) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseGroup(halves[1]!);
  if (right === null) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

export function isPrivateOrMetadataHost(host: string): boolean {
  const normalized = normalizeHost(host);
  if (
    normalized.length === 0 ||
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "metadata.google.internal" ||
    normalized === "metadata"
  ) {
    return true;
  }
  const v4 = parseIpv4Octets(normalized);
  if (v4 !== null) {
    return isPrivateOrMetadataIpv4(v4[0], v4[1], v4[2], v4[3]);
  }
  const v6 = expandIpv6Hextets(normalized);
  if (v6 !== null) {
    const allZero = v6.every((h) => h === 0);
    if (allZero) return true; // :: unspecified
    const isLoopback = v6.slice(0, 7).every((h) => h === 0) && v6[7] === 1;
    if (isLoopback) return true; // ::1 (including expanded 0:0:0:0:0:0:0:1)
    if ((v6[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((v6[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((v6[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
    if ((v6[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (v6[0] === 0x2002) return true; // 2002::/16 6to4 (can encapsulate private IPv4)
    if (v6[0] === 0x0064 && v6[1] === 0xff9b && v6[2] === 0x0001) return true; // 64:ff9b:1::/48 local-use NAT64
    // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), and NAT64 well-known (64:ff9b::/96)
    const isV4Mapped = v6.slice(0, 5).every((h) => h === 0) && v6[5] === 0xffff;
    const isV4Compat = v6.slice(0, 6).every((h) => h === 0);
    const isNat64 = v6[0] === 0x0064 && v6[1] === 0xff9b && v6.slice(2, 6).every((h) => h === 0);
    if (isV4Mapped || isV4Compat || isNat64) {
      const a = (v6[6]! >> 8) & 0xff;
      const b = v6[6]! & 0xff;
      const c = (v6[7]! >> 8) & 0xff;
      const d = v6[7]! & 0xff;
      return isPrivateOrMetadataIpv4(a, b, c, d);
    }
    return false;
  }
  // Reject malformed colon-containing hostnames defensively.
  if (normalized.includes(":")) return true;
  return false;
}

export function extractEnvBaseUrlTargets(
  environment: NodeJS.ProcessEnv | undefined,
): ReadonlyArray<CodexApiProxyTarget> {
  if (environment === undefined) return [];
  const targets: Array<CodexApiProxyTarget> = [];
  for (const key of ["OPENAI_BASE_URL", "CODEX_BASE_URL"] as const) {
    const raw = environment[key]?.trim();
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      // Only HTTPS CONNECT targets are routed through HTTPS_PROXY.
      if (parsed.protocol !== "https:") continue;
      const host = normalizeHost(parsed.hostname);
      if (host.length === 0 || isPrivateOrMetadataHost(host)) continue;
      const port = parsed.port.length > 0 ? Number(parsed.port) : 443;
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

export function createSafeDnsLookup(
  baseLookup: NodeNet.LookupFunction = NodeDns.lookup,
): NodeNet.LookupFunction {
  return (hostname, options, callback) => {
    baseLookup(hostname, options, (err, address, family) => {
      if (err !== null) {
        callback(err, "", 4);
        return;
      }
      if (Array.isArray(address)) {
        const safe = address.filter((entry) => !isPrivateOrMetadataHost(entry.address));
        if (safe.length === 0) {
          callback(
            Object.assign(new Error(`Refused private/metadata resolved address for ${hostname}`), {
              code: "EACCES",
            }),
            [],
          );
          return;
        }
        callback(null, safe);
        return;
      }
      if (isPrivateOrMetadataHost(address)) {
        callback(
          Object.assign(
            new Error(`Refused private/metadata resolved address ${address} for ${hostname}`),
            { code: "EACCES" },
          ),
          "",
          family,
        );
        return;
      }
      callback(null, address, family);
    });
  };
}

const safeDnsLookup: NodeNet.LookupFunction = createSafeDnsLookup();

function startCodexApiProxyImpl(input: {
  readonly scope: Scope.Scope;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly connectTimeoutMs: number;
  readonly lookup: NodeNet.LookupFunction;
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
          timeout: input.connectTimeoutMs,
          lookup: input.lookup,
        });
        sockets.add(upstream);
        const cleanup = () => {
          sockets.delete(upstream);
          if (!upstream.destroyed) upstream.destroy();
          if (!clientSocket.destroyed) clientSocket.destroy();
        };
        upstream.once("connect", () => {
          // Clear the TCP connect timeout once the tunnel is established so quiet
          // SSE reasoning streams, websockets, and keep-alive sockets are not severed.
          upstream.setTimeout(0);
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length > 0) {
            upstream.write(head);
          }
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        upstream.once("timeout", cleanup);
        upstream.once("error", (err: Error & { readonly code?: string }) => {
          if (!clientSocket.destroyed) {
            const reason =
              err.code === "EACCES"
                ? "Upstream target resolved to a blocked private or metadata address.\n"
                : "Upstream connection failed.\n";
            clientSocket.write(
              `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${reason}`,
            );
          }
          cleanup();
        });
        clientSocket.once("error", cleanup);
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

/**
 * Starts a loopback-only HTTP CONNECT proxy scoped to `scope` so macOS Codex
 * sessions with `networkAccess: false` can reach OpenAI/ChatGPT API endpoints
 * while the kernel Seatbelt profile denies all non-localhost outbound traffic
 * (including direct `*:443` and DNS `*:53`).
 */
export function startCodexApiProxy(input: {
  readonly scope: Scope.Scope;
  readonly environment?: NodeJS.ProcessEnv | undefined;
}): Effect.Effect<CodexApiProxyHandle, CodexApiProxyError> {
  return startCodexApiProxyImpl({
    scope: input.scope,
    environment: input.environment,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    lookup: safeDnsLookup,
  });
}

/** @internal Test-only hook for exercising tunnel idle timeouts and DNS filtering. */
export function startCodexApiProxyForTest(input: {
  readonly scope: Scope.Scope;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly connectTimeoutMs?: number | undefined;
  readonly lookup?: NodeNet.LookupFunction | undefined;
}): Effect.Effect<CodexApiProxyHandle, CodexApiProxyError> {
  return startCodexApiProxyImpl({
    scope: input.scope,
    environment: input.environment,
    connectTimeoutMs: input.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
    lookup: input.lookup ?? safeDnsLookup,
  });
}
