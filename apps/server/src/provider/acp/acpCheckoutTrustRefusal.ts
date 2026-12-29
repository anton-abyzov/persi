/**
 * Claude Agent and Cursor through the ACP Registry, and "Trust this checkout's
 * agent settings". Over ACP Persi has no setting that keeps either from
 * loading the checkout's own .claude or .cursor settings, hooks and MCP
 * servers, so in a checkout the person does not trust they do not start.
 */
import type { AcpRegistrySettings } from "@specweave-studio/contracts";

const REGISTRY_AGENTS: Readonly<Record<string, string>> = {
  "claude-acp": "Claude Agent",
  cursor: "Cursor",
};

// A local command by its program or package name, wherever it sits in the
// command line, also inside a shell string: claude-agent-acp,
// @zed-industries/claude-code-acp, cursor-agent. Cursor's installer names its
// command `agent` (cursor-agent is an alias), so `agent` counts as Cursor when
// it is the program or is followed by `acp`.
const LOCAL_CLAUDE = /(?:^|[\\/@])claude-(?:agent|code)-acp(?:$|[\\/@.])/iu;
const LOCAL_CURSOR = /(?:^|[\\/])cursor-agent(?:$|[\\/.])/iu;
const CURSOR_AGENT_PROGRAM = /(?:^|[\\/])agent(?:\.(?:exe|cmd|bat|ps1))?$/iu;

const localAgentName = (settings: AcpRegistrySettings): string | undefined => {
  const program = settings.commandPath.trim();
  const words = [program, ...settings.commandArgs].flatMap((word) =>
    word.split(/[\s'"]+/u).filter((token) => token.length > 0),
  );
  if (words.some((word) => LOCAL_CLAUDE.test(word))) return "Claude Agent";
  if (words.some((word) => LOCAL_CURSOR.test(word))) return "Cursor";
  if (CURSOR_AGENT_PROGRAM.test(program)) return "Cursor";
  const agentThenAcp = words.some(
    (word, index) => CURSOR_AGENT_PROGRAM.test(word) && words[index + 1]?.toLowerCase() === "acp",
  );
  return agentThenAcp ? "Cursor" : undefined;
};

/** Why this ACP agent may not start in an untrusted checkout, or null when it may. */
export const acpCheckoutTrustRefusal = (
  settings: AcpRegistrySettings,
  untrustedCheckout: boolean,
): string | null => {
  if (!untrustedCheckout) return null;
  const name =
    settings.source === "local"
      ? localAgentName(settings)
      : Object.hasOwn(REGISTRY_AGENTS, settings.agentId)
        ? REGISTRY_AGENTS[settings.agentId]
        : undefined;
  return name === undefined
    ? null
    : `${name} through ACP loads this checkout's own agent settings, hooks and MCP servers, which Persi cannot turn off for it. Turn on "Trust this checkout's agent settings" in Settings > Projects > Project, or use the ${name === "Cursor" ? "Cursor" : "Claude"} provider, to use it here.`;
};
