/**
 * Gemini CLI and "Trust this checkout's agent settings". An ACP agent started
 * in a checkout the person does not trust gets GEMINI_CLI_TRUST_WORKSPACE=false,
 * so Gemini loads none of the folder's .gemini settings, MCP servers or hooks.
 * Every agent gets it, not only one Persi recognises as Gemini: Gemini started
 * another way (npx, node .../gemini.js) trusts every folder by default, and
 * other agents ignore the variable. Sessions (AcpRegistryAdapterV2) and every
 * other start in that folder, such as session list and delete, get the same.
 */
import type { AcpSpawnInput } from "./AcpSessionRuntime.ts";

/** `spawn`, with the folder marked untrusted for Gemini when the person does not trust it. */
export const withUntrustedCheckoutSpawn = (
  spawn: AcpSpawnInput,
  untrustedCheckout: boolean,
): AcpSpawnInput =>
  untrustedCheckout
    ? { ...spawn, env: { ...spawn.env, GEMINI_CLI_TRUST_WORKSPACE: "false" } }
    : spawn;
