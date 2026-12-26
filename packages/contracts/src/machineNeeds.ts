import * as Schema from "effect/Schema";

// Only reviewed identifiers cross a grant boundary. Never accept commands or paths.
export const MachineProgram = Schema.Literals(["skydive", "blender", "ffmpeg"]);
export type MachineProgram = typeof MachineProgram.Type;
export const MachineProgramObservation = Schema.Struct({
  name: MachineProgram,
  status: Schema.Literals(["enabled", "disabled", "missing", "unknown"]),
  observedAt: Schema.Finite,
});
export type MachineProgramObservation = typeof MachineProgramObservation.Type;

export const OrchestratorMcpLaunchNeed = Schema.Union([
  Schema.Literals(["macos", "linux", "windows", "ios_simulator", "xcode"]),
  MachineProgram,
]);
export type OrchestratorMcpLaunchNeed = typeof OrchestratorMcpLaunchNeed.Type;

export const MachineNeeds = Schema.Array(OrchestratorMcpLaunchNeed)
  .check(Schema.isMinLength(1), Schema.isMaxLength(8))
  .annotate({
    description:
      "All required operating system and program IDs. Use xcode for builds, macos for any Mac, ios_simulator for simulator work. Include every required program, even on a named machine. An unverified requirement prevents launch.",
  });
export type MachineNeeds = typeof MachineNeeds.Type;
