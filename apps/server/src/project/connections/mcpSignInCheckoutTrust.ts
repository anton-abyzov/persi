/**
 * MCP sign-in and "Trust this checkout's agent settings". `claude mcp get`
 * and `claude mcp login` run in the project's folder so Claude Code finds the
 * project's own servers, and there it also loads the checkout's .claude
 * settings and .mcp.json. For a checkout the person does not trust, Claude
 * Code runs from the home folder instead, as for no project; a session there
 * loads none of the checkout's servers either. Other tools keep the folder.
 */
import type { McpSignInEntry, McpSignInTool } from "@specweave-studio/contracts";

type Server = { readonly tool: McpSignInTool; readonly name: string };

/** Where `tool` runs for a project at `folder`. */
export const signInFolder = (
  tool: McpSignInTool,
  where: { readonly folder: string; readonly untrusted: boolean; readonly home: string },
): string => (tool === "claude" && where.untrusted ? where.home : where.folder);

/** `check` with each server run in its tool's folder, answered in the order asked. */
export async function checkInSignInFolders(
  check: (servers: ReadonlyArray<Server>, cwd: string) => Promise<ReadonlyArray<McpSignInEntry>>,
  servers: ReadonlyArray<Server>,
  where: { readonly folder: string; readonly untrusted: boolean; readonly home: string },
): Promise<ReadonlyArray<McpSignInEntry>> {
  if (!where.untrusted) return check(servers, where.folder);
  const claude = servers.filter((server) => server.tool === "claude");
  const others = servers.filter((server) => server.tool !== "claude");
  const answered = [
    ...(claude.length === 0 ? [] : await check(claude, where.home)),
    ...(others.length === 0 ? [] : await check(others, where.folder)),
  ];
  const key = (server: Server) => `${server.tool}\u0000${server.name}`;
  const byKey = new Map(answered.map((entry) => [key(entry), entry] as const));
  return [
    ...new Map(
      servers.flatMap((server) => {
        const entry = byKey.get(key(server));
        return entry === undefined ? [] : [[key(server), entry] as const];
      }),
    ).values(),
  ];
}
