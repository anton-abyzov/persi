/**
 * Gemini CLI and "Trust this checkout's agent settings". A session in a
 * checkout the person does not trust starts Gemini with
 * GEMINI_CLI_TRUST_WORKSPACE=false (AcpRegistryAdapterV2), so it loads none of
 * the folder's .gemini settings, MCP servers or hooks. Every other Gemini
 * start in that folder, such as session list and delete, gets the same.
 */
import type { AcpRegistrySettings } from "@specweave-studio/contracts";

import type { AcpSpawnInput } from "./AcpSessionRuntime.ts";

/** Gemini CLI as a session judges it: the registry agent, or a local command named gemini. */
export const isGeminiCliAgent = (settings: AcpRegistrySettings): boolean =>
  settings.source === "local"
    ? /^gemini(?:\.(?:exe|cmd|bat))?$/iu.test(settings.commandPath.split(/[\\/]/u).pop() ?? "")
    : settings.agentId === "gemini";

/** `spawn`, with Gemini told the folder is untrusted when the person does not trust it. */
export const withUntrustedCheckoutSpawn = (
  settings: AcpRegistrySettings,
  spawn: AcpSpawnInput,
  untrustedCheckout: boolean,
): AcpSpawnInput =>
  untrustedCheckout && isGeminiCliAgent(settings)
    ? { ...spawn, env: { ...spawn.env, GEMINI_CLI_TRUST_WORKSPACE: "false" } }
    : spawn;
