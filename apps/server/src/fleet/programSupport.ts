// @effect-diagnostics nodeBuiltinImport:off -- read-only executable lookup, never launch an application.
import { access, constants, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { MachineProgram, MachineProgramObservation } from "@specweave-studio/contracts";
import * as Context from "effect/Context";

type Status = MachineProgramObservation["status"];
const binaries = {
  skydive: [
    "Skydive.app/Contents/MacOS/Skydive",
    "ChatGPT.app/Contents/Resources/Skydive.app/Contents/MacOS/Skydive",
  ],
  blender: ["Blender.app/Contents/MacOS/Blender"],
  ffmpeg: [],
} as const;

export async function checkExecutable(file: string): Promise<Status> {
  let found = false;
  try {
    if (!(await stat(file)).isFile()) return "missing";
    found = true;
    await access(file, constants.X_OK);
    return "enabled";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    // An inaccessible directory does not prove that the program is installed.
    return found && (code === "EACCES" || code === "EPERM") ? "disabled" : "unknown";
  }
}

export const programFiles = (name: MachineProgram, os: string, home: string, path: string) => [
  ...(os === "darwin"
    ? ["/Applications", join(home, "Applications")].flatMap((root) =>
        binaries[name].map((file) => join(root, file)),
      )
    : []),
  ...(name === "skydive"
    ? []
    : [
        ...new Set([
          ...path.split(delimiter).filter(isAbsolute),
          // A Finder launch can have a shorter search path than a terminal.
          ...(os === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
        ]),
      ].map((root) => join(root, os === "windows" ? name + ".exe" : name))),
];

export const ProgramSupport = Context.Reference<{
  readonly check: (name: MachineProgram, os: string) => Promise<Status>;
}>("specweave-studio/fleet/ProgramSupport", {
  defaultValue: () => ({
    check: async (name, os) => {
      const files = programFiles(name, os, homedir(), process.env.PATH ?? "");
      const results = await Promise.all(files.map(checkExecutable));
      if (results.includes("enabled")) return "enabled";
      if (results.includes("unknown")) return "unknown";
      return results.includes("disabled") ? "disabled" : "missing";
    },
  }),
});
