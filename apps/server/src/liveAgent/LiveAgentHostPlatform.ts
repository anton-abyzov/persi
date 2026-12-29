import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import {
  LIVE_AGENT_WINDOWS,
  liveAgentPlatformOf,
  type LiveAgentPlatform,
} from "@specweave-studio/shared/liveAgent/protocol";
import * as Context from "effect/Context";

/**
 * The Windows build switch the Persi Jarvis routes and the settings store read. It is
 * LIVE_AGENT_WINDOWS everywhere; tests set it on to drive a PC through the routes without changing
 * the constant.
 */
export class LiveAgentWindowsBuild extends Context.Reference<boolean>(
  "specweave-studio/liveAgent/LiveAgentWindowsBuild",
  { defaultValue: () => LIVE_AGENT_WINDOWS },
) {}

/**
 * The Node platform name of the machine this server runs on. Every Persi Jarvis route answers only
 * the desktop main process of this same machine (its owner proof), so this is also the desktop's
 * platform for a request that names none: a settings save or a status read. It starts from the
 * host process's platform; tests inject `win32` here, so nothing else in the server reads a PC.
 */
export class LiveAgentHostPlatform extends Context.Reference<string>(
  "specweave-studio/liveAgent/LiveAgentHostPlatform",
  { defaultValue: () => HostProcessPlatform.defaultValue() },
) {}

/**
 * The desktop platform for a request that names none: this machine's, and Windows only while the
 * build switch is on. Anything else, Linux included, is the Mac, as before increment 1954.
 */
export function hostPlatform(
  host: string,
  windows: boolean = LIVE_AGENT_WINDOWS,
): LiveAgentPlatform {
  return windows && liveAgentPlatformOf(host) === "windows" ? "windows" : "macos";
}
