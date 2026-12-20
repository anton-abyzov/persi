import type { McpServer } from "@specweave-studio/effect-acp/compat";
import * as Effect from "effect/Effect";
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
