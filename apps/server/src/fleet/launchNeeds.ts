/**
 * Placing work that needs a particular kind of machine, such as an iOS
 * Simulator, on one that has it. Pure: the caller gathers what each machine
 * reported and launches where this says; the machine chosen still authorizes
 * the launch itself.
 */
import * as Schema from "effect/Schema";
import { MachineProgram, MachineProgramObservation } from "@specweave-studio/contracts";
import type {
  ExecutionEnvironmentPlatform,
  OrchestratorMcpLaunchNeed,
  OrchestratorMcpMachinePlatform,
} from "@specweave-studio/contracts";

/** Whether a machine meets a need: "unknown" when it has not said (an older version). */
export type NeedFit = "yes" | "no" | "unknown";

const OS_NAMES: Record<string, string> = { darwin: "macOS", linux: "Linux", windows: "Windows" };
const OS_VALUES = new Set(["darwin", "linux", "windows", "unknown"]);
const ARCH_VALUES = new Set(["arm64", "x64", "other"]);

const NEED_TEXT: Record<OrchestratorMcpLaunchNeed, string> = {
  ios_simulator: "an iOS Simulator (a Mac with Xcode)",
  macos: "macOS",
  linux: "Linux",
  windows: "Windows",
  xcode: "full Xcode",
  skydive: "Skydive",
  blender: "Blender",
  ffmpeg: "FFmpeg",
};

const supported: Record<MachineProgram, readonly string[]> = {
  skydive: ["darwin"],
  blender: ["darwin", "linux", "windows"],
  ffmpeg: ["darwin", "linux", "windows"],
};
export const programsFor = (needs: readonly OrchestratorMcpLaunchNeed[], os: string) =>
  needs.filter(Schema.is(MachineProgram)).filter((name) => supported[name].includes(os));

/** Recognize direct use, not every mention of a product in a brief or prior thread. */
export function resolveNeeds(
  declared: readonly OrchestratorMcpLaunchNeed[] | undefined,
  title: string | undefined,
  message: string | undefined,
) {
  const needs = new Set(declared);
  let unknown: string | undefined;
  // Keep a negative or a reference in one clause from affecting the next action.
  const clauses = [title, message].join("\n").split(/[\n;!?]|[.,](?=\s)|\b(?:but|instead)\b/iu);
  for (const clause of clauses) {
    const text = clause.replace(/[‘’]/gu, "'").replace(/[\x60*]/gu, "");
    const reference =
      /\b(?:compare|comparison|alternatives?|document(?:ation)?|docs?|write about|describe how to|explain how to)\b/iu;
    const negative = /\b(?:not|no|never|avoid|without|don't|doesn't|isn't|cannot|can't|skip)\b/iu;
    // Do not interpret generic nouns in "use the installed dependencies/CLI" as program IDs.
    const requirement =
      /\b(?:required (?:program|app|executable|tool)\s*:\s*|(?:use|using|inspect|open|run|requires?|needs?) (?:the )?installed copy of )([a-z0-9_.+-]+)\b|\b(?:open|launch|run|inspect|use) (?:the )?([a-z0-9_+-]+)\.app\b/giu;
    for (const match of text.matchAll(requirement)) {
      if (negative.test(text.slice(0, match.index))) continue;
      const program = (match[1] ?? match[2])!.toLowerCase().replace(/\.app$/u, "");
      if (Schema.is(MachineProgram)(program) || program === "xcode") needs.add(program);
      else unknown ??= program;
    }
    if (negative.test(text) || reference.test(text)) continue;
    // A named installed app outside the catalog cannot safely be assigned by load.
    // Require a proper name here, not nouns such as "dependencies" or "CLI".
    const named =
      /\b(?:(?:[Uu]se|[Uu]sing|[Rr]un|[Oo]pen|[Ii]nspect|[Rr]equires?|[Nn]eeds?) (?:the )?installed |(?:[Rr]equires?|[Nn]eeds?) (?:the )?(?:program|app|executable) )([A-Z][a-z][a-zA-Z0-9_-]*)\b/gu;
    for (const match of text.matchAll(named)) {
      const name = match[1]!.toLowerCase();
      if (!Schema.is(MachineProgram)(name) && name !== "xcode") unknown ??= name;
    }
    for (const match of text.matchAll(/\b(skydive|ffmpeg|blender|xcode)\b/giu)) {
      const before = text.slice(Math.max(0, match.index - 96), match.index);
      const after = text.slice(match.index + match[0].length, match.index + match[0].length + 64);
      const action =
        /\b(?:use|using|run|launch|open|inspect|execute|requires?|needs?|with|via|installed|inside|in)\s+(?:the\s+)?(?:(?:installed|local)\s+)?(?:copy of\s+)?$/iu;
      const artifact =
        /^(?:\.app\b|(?:'s)?\s+(?:internals|binary|executable|debugger)\b|\s+(?:is )?(?:required|needed|installed)\b)/iu;
      if (action.test(before) || artifact.test(after)) {
        const name = match[0].toLowerCase();
        if (Schema.is(MachineProgram)(name) || name === "xcode") needs.add(name);
      }
    }
    if (/\b(?:run|build with|use)\s+xcodebuild\b|\bxcode build\b/iu.test(text)) needs.add("xcode");
    if (/\b(?:run|test|launch|boot)\b.{0,60}\bios simulator\b/iu.test(text))
      needs.add("ios_simulator");
    for (const os of ["macos", "linux", "windows"] as const)
      if (
        new RegExp(
          "\\b(?:requires? |must run on |OS: )" + os + "\\b|\\b" + os + "-only\\b",
          "iu",
        ).test(text)
      )
        needs.add(os);
    if (/\b(?:mac-only|requires? (?:a )?mac|must run on (?:a )?mac)\b/iu.test(text))
      needs.add("macos");
  }
  return { needs: [...needs], unknown };
}

/** This machine's own report, from its descriptor and the simulator and Xcode checks. */
export const localMachinePlatform = (
  platform: Pick<ExecutionEnvironmentPlatform, "os" | "arch">,
  iosSimulators: boolean | undefined,
  xcodeBuild?: boolean | undefined,
): OrchestratorMcpMachinePlatform => ({
  os: platform.os,
  arch: platform.arch,
  ...(iosSimulators === undefined
    ? {}
    : { iosSimulators: platform.os === "darwin" && iosSimulators }),
  ...(xcodeBuild === undefined ? {} : { xcodeBuild: platform.os === "darwin" && xcodeBuild }),
});

/**
 * What another machine reported in `orchestrator_capabilities`, read
 * leniently: missing or malformed means unknown, and an operating system this
 * build does not know is "unknown", never a "no".
 */
export const readMachinePlatform = (
  capabilities: unknown,
  requestedAt?: number,
): OrchestratorMcpMachinePlatform | undefined => {
  if (typeof capabilities !== "object" || capabilities === null) return undefined;
  const platform = (capabilities as { readonly platform?: unknown }).platform;
  if (typeof platform !== "object" || platform === null) return undefined;
  const { os, arch, iosSimulators, xcodeBuild, programs, checksNeeds, sampledAt } =
    platform as Record<string, unknown>;
  if (typeof os !== "string") return undefined;
  return {
    os: OS_VALUES.has(os) ? (os as OrchestratorMcpMachinePlatform["os"]) : "unknown",
    arch:
      typeof arch === "string" && ARCH_VALUES.has(arch)
        ? (arch as OrchestratorMcpMachinePlatform["arch"])
        : "other",
    ...(typeof iosSimulators === "boolean" ? { iosSimulators } : {}),
    ...(typeof checksNeeds === "boolean" ? { checksNeeds } : {}),
    // Only a fresh, requested check is evidence. Start its age on this machine
    // before the round trip, so the peer's wall clock cannot bias eligibility.
    ...(requestedAt !== undefined &&
    typeof sampledAt === "number" &&
    Number.isFinite(sampledAt) &&
    Array.isArray(programs) &&
    programs.length <= 8 &&
    programs.every(Schema.is(MachineProgramObservation)) &&
    programs.every(
      (program) => sampledAt >= program.observedAt && sampledAt - program.observedAt <= 60_000,
    )
      ? {
          programs: programs.map(({ name, status }) => ({ name, status, observedAt: requestedAt })),
        }
      : {}),
    ...(typeof xcodeBuild === "boolean" ? { xcodeBuild } : {}),
  };
};

type Mismatch = { readonly fit: "unknown" | "no"; readonly reason: string };
const missing = (
  need: OrchestratorMcpLaunchNeed,
  platform: OrchestratorMcpMachinePlatform | undefined,
  now: number | undefined,
): Mismatch | undefined => {
  const name = NEED_TEXT[need];
  const unknown: Mismatch = { fit: "unknown", reason: name + " status unknown" };
  const no = (reason: string): Mismatch => ({ fit: "no", reason });
  if (!platform || platform.os === "unknown") return unknown;
  if (need === "linux" || need === "windows" || need === "macos") {
    if (platform.os !== (need === "macos" ? "darwin" : need)) return no("requires " + name);
  } else if (need === "ios_simulator" || need === "xcode") {
    if (platform.os !== "darwin") return no(name + " requires macOS");
  } else if (!supported[need].includes(platform.os)) {
    return no(name + " unavailable on " + OS_NAMES[platform.os]);
  }
  if (platform.checksNeeds === false && need !== "macos")
    return {
      fit: "unknown",
      reason: name + " status unknown (update Persi to check this requirement)",
    };
  if (need === "linux" || need === "windows" || need === "macos") return undefined;
  if (need === "ios_simulator" || need === "xcode") {
    const ready = need === "xcode" ? platform.xcodeBuild : platform.iosSimulators;
    return ready === undefined ? unknown : ready ? undefined : no(name + " unavailable");
  }
  const found = platform.programs?.filter((result) => result.name === need);
  const observation = found?.[0];
  if (!observation || found?.length !== 1 || !Schema.is(MachineProgramObservation)(observation))
    return unknown;
  if (now === undefined || now < observation.observedAt || now - observation.observedAt > 60000)
    return { fit: "unknown", reason: name + " status unknown (stale observation)" };
  switch (observation.status) {
    case "enabled":
      return undefined;
    case "missing":
      return no(name + " not installed");
    case "disabled":
      return no(name + " disabled");
    case "unknown":
      return unknown;
  }
};

export const unmetNeeds = (
  needs: readonly OrchestratorMcpLaunchNeed[],
  platform: OrchestratorMcpMachinePlatform | undefined,
  now?: number,
) =>
  needs.flatMap((need) => {
    const issue = missing(need, platform, now);
    return issue ? [issue.reason] : [];
  });

/**
 * How well a Mac that meets the needs suits Mac work: 0 with full Xcode, 1
 * when it has not said (an older version), 2 without it. A Mac without Xcode
 * still runs Mac-only work that is not an Xcode build, so it is used last, not
 * refused. Other needs do not care, so their machines are all 0.
 */
const xcodeRank = (
  needs: ReadonlyArray<OrchestratorMcpLaunchNeed>,
  platform: OrchestratorMcpMachinePlatform | undefined,
): number => {
  if (!needs.includes("macos") || platform?.os !== "darwin") return 0;
  return platform.xcodeBuild === undefined ? 1 : platform.xcodeBuild ? 0 : 2;
};

/** Added to the note of a chosen Mac that reported it has no full Xcode. */
export const NO_XCODE_NOTE = "This Mac has no full Xcode; an Xcode build will fail there.";

const withXcodeNote = <T>(
  needs: ReadonlyArray<OrchestratorMcpLaunchNeed>,
  choice: NeedsChoice<T>,
): NeedsChoice<T> =>
  xcodeRank(needs, choice.candidate.platform) === 2
    ? { ...choice, note: `${choice.note} ${NO_XCODE_NOTE}` }
    : choice;

export const needsFit = (
  needs: ReadonlyArray<OrchestratorMcpLaunchNeed>,
  platform: OrchestratorMcpMachinePlatform | undefined,
  now?: number,
): NeedFit => {
  const issues = needs.map((need) => missing(need, platform, now));
  if (issues.some((issue) => issue?.fit === "no")) return "no";
  return issues.some(Boolean) ? "unknown" : "yes";
};

/** "Linux", "macOS without a working Xcode simctl", or "an unknown system". */
export const platformDescription = (platform: OrchestratorMcpMachinePlatform | undefined) => {
  if (platform === undefined || platform.os === "unknown") return "an unknown system";
  const name = OS_NAMES[platform.os] ?? "an unknown system";
  if (platform.os !== "darwin") return name;
  return platform.iosSimulators === false ? `${name} without a working Xcode simctl` : name;
};

const needsText = (needs: ReadonlyArray<OrchestratorMcpLaunchNeed>) =>
  [...new Set(needs)].map((need) => NEED_TEXT[need]).join(" and ");

export interface NeedsCandidate<T> {
  /** Identifies one machine, so a machine listed twice is tried once. */
  readonly key: string;
  readonly label: string;
  readonly platform: OrchestratorMcpMachinePlatform | undefined;
  readonly unavailable?: string | undefined;
  readonly value: T;
}

export interface NeedsChoice<T> {
  readonly candidate: NeedsCandidate<T>;
  readonly fit: NeedFit;
  /** Why this machine, for the launch result. */
  readonly note: string;
}

export type NeedsPlacement<T> =
  | {
      readonly ok: true;
      /** Verified machines only, best first. */
      readonly chosen: ReadonlyArray<NeedsChoice<T>>;
      readonly skipped: ReadonlyArray<{ readonly machine: string; readonly reason: string }>;
    }
  | { readonly ok: false; readonly message: string };

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const listing = (labels: ReadonlyArray<string>) =>
  labels.length <= 1
    ? (labels[0] ?? "")
    : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;

/** Eligibility precedes preference and load, including for a named machine. */
export const chooseForNeeds = <T>(input: {
  readonly now?: number;
  readonly needs: ReadonlyArray<OrchestratorMcpLaunchNeed>;
  readonly explicit?: NeedsCandidate<T> | undefined;
  readonly preferred: ReadonlyArray<NeedsCandidate<T>>;
  readonly fallback?: ReadonlyArray<NeedsCandidate<T>> | undefined;
}): NeedsPlacement<T> => {
  const needs = input.needs;
  const wanted = needsText(needs);
  const seen = new Set<string>();
  const unique = (candidates: ReadonlyArray<NeedsCandidate<T>>) =>
    candidates.filter((candidate) => {
      if (seen.has(candidate.key)) return false;
      seen.add(candidate.key);
      return true;
    });
  const primary = unique(input.preferred);
  const extra = unique(input.fallback ?? []);
  const fits = (candidate: NeedsCandidate<T>) =>
    !candidate.unavailable && needsFit(needs, candidate.platform, input.now) === "yes";
  const reason = (candidate: NeedsCandidate<T>) =>
    candidate.unavailable ??
    "is " +
      platformDescription(candidate.platform) +
      " (" +
      unmetNeeds(needs, candidate.platform, input.now).join(", ") +
      ")";
  const qualifying = [...primary, ...extra].filter((candidate) => fits(candidate));
  const others =
    qualifying.length === 0
      ? ""
      : ` Machines that can: ${listing(qualifying.map((candidate) => candidate.label))}.`;
  if (input.explicit !== undefined) {
    const explicit = input.explicit;
    if (!fits(explicit))
      return {
        ok: false,
        message:
          sentence(explicit.label) +
          " cannot run this work: it needs " +
          wanted +
          ", and " +
          explicit.label +
          " " +
          reason(explicit) +
          "." +
          others +
          " Nothing was started.",
      };
    return {
      ok: true,
      chosen: [
        withXcodeNote(needs, {
          candidate: explicit,
          fit: "yes",
          note: sentence(explicit.label) + " was named and has " + wanted + ".",
        }),
      ],
      skipped: [],
    };
  }
  // The usual machines keep the work whenever one of them reports the need,
  // unless every Mac among them reports it has no full Xcode.
  const usualQualifies = primary.filter((candidate) => fits(candidate));
  const outside = usualQualifies.some((candidate) => xcodeRank(needs, candidate.platform) < 2)
    ? []
    : extra;
  const usual = listing(primary.map((candidate) => candidate.label));
  const missing = usualQualifies.length > 0 ? "full Xcode" : wanted;
  const outsideNote = (candidate: NeedsCandidate<T>, has: string) =>
    `Chosen outside the usual machines (${usual || "none"}) because none of them reports ${missing}; ${candidate.label} ${has}.`;
  const skipped = [...primary, ...outside]
    .filter((candidate) => !fits(candidate))
    .map((candidate) => ({
      machine: candidate.label,
      reason: "It " + reason(candidate) + ".",
    }));
  // Among machines that qualify, a Mac with full Xcode comes first and one
  // without it last; the sort is stable, so the usual order holds otherwise.
  const qualified: Array<NeedsChoice<T>> = [
    ...usualQualifies.map((candidate) => ({
      candidate,
      fit: "yes" as const,
      note: `Chosen because this work needs ${wanted} and ${candidate.label} has it.`,
    })),
    ...outside
      .filter((candidate) => fits(candidate))
      .map((candidate) => ({
        candidate,
        fit: "yes" as const,
        note: outsideNote(candidate, "has it"),
      })),
  ].toSorted(
    (left, right) =>
      xcodeRank(needs, left.candidate.platform) - xcodeRank(needs, right.candidate.platform),
  );
  const chosen = qualified.map((choice) => withXcodeNote(needs, choice));
  if (chosen.length > 0) return { ok: true, chosen, skipped };
  const described = [...primary, ...outside].map(
    (candidate) => `${candidate.label} ${reason(candidate)}`,
  );
  return {
    ok: false,
    message: `No connected machine can run this work: it needs ${wanted}${described.length > 0 ? `, and ${listing(described)}` : ""}. Nothing was started. Check Settings > Machines and the required programs before trying again.`,
  };
};

/**
 * Added to a device tool's error on a machine that cannot run iOS Simulators
 * and has no device host: which connected Macs can, and how work gets there.
 */
export const iosSimulatorElsewhereHint = (macs: ReadonlyArray<string>) =>
  macs.length === 0
    ? "This machine cannot run iOS Simulators and has no device host set up, and no connected Mac reports that it can. The user can add a Mac in Settings > Machines, or set up a device host in the Device panel."
    : `This machine cannot run iOS Simulators and has no device host set up. Connected ${macs.length === 1 ? "Mac that can" : "Macs that can"}: ${listing(macs)}. Run this work there: start it with studio_thread_launch and needs:["ios_simulator"] (or machine:"${macs[0]}"), or move this thread with studio_thread_migrate. If this thread may not do either, end your turn and say which Mac to use.`;
