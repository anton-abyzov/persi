import { windowsPowerShellPath } from "../process/windowsSystemTools.ts";
import type { BootServiceStep } from "./bootService.ts";

/** PowerShell reads `-EncodedCommand` as base64 UTF-16LE, which sidesteps command-line quoting. */
export function encodePowerShell(script: string): string {
  let binary = "";
  for (let index = 0; index < script.length; index += 1) {
    const code = script.charCodeAt(index);
    binary += String.fromCharCode(code & 0xff, code >> 8);
  }
  return btoa(binary);
}

export function quotePowerShell(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function powerShellStep(
  step: string,
  script: string,
  options?: Pick<BootServiceStep, "optional" | "timeout">,
): BootServiceStep {
  return {
    step,
    command: windowsPowerShellPath(),
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encodePowerShell(script),
    ],
    ...options,
  };
}
