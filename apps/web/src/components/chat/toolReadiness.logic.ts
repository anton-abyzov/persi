/**
 * Whether agents in a thread can use computer use and the signed-in Chrome on
 * the thread's execution machine, and why not. One pure function, so the
 * composer chip and its popover never disagree. Messages carry `{machine}`
 * for the machine's name; the view fills it in.
 *
 * A fact this window cannot read is `unknown`, never guessed: the viewer's own
 * Mac permissions say nothing about another machine.
 */
import {
  computerUseHostPlatformFor,
  computerUseUnsupportedPlatformReason,
  isComputerUseSupportedHostPlatform,
  type ComputerUsePermissions,
  type RuntimeMode,
  type SystemSettingsPane,
} from "@specweave-studio/contracts";

import type { ChromeRowStateKind } from "../../onboarding/chromeRowState.logic";

export type ToolReadinessLevel = "ready" | "restricted" | "unavailable" | "unknown";
export type ToolReadinessTool = "computer-use" | "chrome";

export interface ToolReadinessInput {
  /** The execution machine's connection is up. */
  readonly online: boolean;
  /** The execution machine's server OS (`darwin`, `win32`, `linux`); undefined until known. */
  readonly os: string | undefined;
  readonly runtimeMode: RuntimeMode;
  /** Plan mode: Full access covers apps only in the Default (Build) interaction mode. */
  readonly planMode: boolean;
  /** The viewer may change that machine's access (owner). Only owners get pane steps. */
  readonly owner: boolean;
  readonly computer: {
    /** Settings > Agent computer access on that machine; undefined until known. */
    readonly enabled: boolean | undefined;
    readonly teamRulesLocked: boolean;
    /**
     * The macOS permissions of SpecWithCode on that machine, readable only when
     * this window is the desktop app on that same Mac. Null when not readable
     * from here or not read yet.
     */
    readonly permissions: ComputerUsePermissions | null;
    /** This window is the desktop app on the execution machine. */
    readonly local: boolean;
    /** The Mac's screen is locked. Undefined when no source reports it. */
    readonly screenLocked?: boolean | undefined;
  };
  readonly chrome: {
    readonly kind: ChromeRowStateKind;
    /** Connected SpecWithCode Browser profiles on that machine. */
    readonly profiles: readonly string[];
  };
}

export interface ToolReadinessPaneStep {
  readonly pane: SystemSettingsPane;
  /** A click opens the pane: this window is the desktop app on that Mac. */
  readonly opensHere: boolean;
}

export interface ToolReadinessItem {
  readonly tool: ToolReadinessTool;
  readonly level: ToolReadinessLevel;
  /** One line, with `{machine}`. */
  readonly summary: string;
  /** What to do about it, with `{machine}`; null when nothing is needed. */
  readonly detail: string | null;
  /** macOS panes the owner allows SpecWithCode in. Empty for everyone else. */
  readonly panes: readonly ToolReadinessPaneStep[];
  /** Where in Settings this is fixed; null when Settings cannot help. */
  readonly settings: "computer-access" | "chrome" | null;
}

export interface ToolReadiness {
  readonly level: ToolReadinessLevel;
  /** How the access mode treats these tools, with `{machine}`. */
  readonly modeNote: string;
  readonly items: readonly ToolReadinessItem[];
}

const PANES_FOR_MISSING: ReadonlyArray<{
  readonly pane: SystemSettingsPane;
  readonly key: keyof ComputerUsePermissions;
  readonly title: string;
}> = [
  { pane: "screen-recording", key: "screenRecording", title: "Screen Recording" },
  { pane: "accessibility", key: "accessibility", title: "Accessibility" },
];

export const NOT_OWNER_PANE_NOTE =
  "Only the owner of {machine} can allow this in macOS System Settings.";

function computerItem(input: ToolReadinessInput, fullAccess: boolean): ToolReadinessItem {
  const base = { tool: "computer-use" as const, panes: [], settings: null, detail: null };
  if (!input.online) {
    return {
      ...base,
      level: "unknown",
      summary: "{machine} is offline, so its status is unknown.",
    };
  }
  if (input.os === undefined) {
    return { ...base, level: "unknown", summary: "Checking {machine}." };
  }
  const platform = computerUseHostPlatformFor(input.os);
  if (!isComputerUseSupportedHostPlatform(platform)) {
    return {
      ...base,
      level: "unavailable",
      summary: computerUseUnsupportedPlatformReason(platform),
    };
  }
  if (input.computer.teamRulesLocked) {
    return {
      ...base,
      level: "unavailable",
      summary: "Team rules turn computer use off on {machine}.",
    };
  }
  if (input.computer.enabled === undefined) {
    return { ...base, level: "unknown", summary: "Checking {machine}." };
  }
  if (!input.computer.enabled) {
    return {
      ...base,
      level: "restricted",
      summary: "Agent computer access is off on {machine}.",
      detail: input.owner ? "Turn it on in Settings > Agent access." : null,
      settings: input.owner ? "computer-access" : null,
    };
  }
  if (input.computer.screenLocked === true) {
    return {
      ...base,
      level: "restricted",
      summary: "{machine} is locked, so agents cannot control it.",
      detail: "Unlock it on {machine}. Agents never type the password.",
    };
  }
  const ownerPanes = (panes: readonly SystemSettingsPane[], opensHere: boolean) =>
    input.owner ? panes.map((pane) => ({ pane, opensHere })) : [];
  if (!input.computer.local) {
    return {
      ...base,
      level: "unknown",
      summary: "Screen Recording and Accessibility can be read only on {machine} itself.",
      detail: input.owner
        ? "On {machine}: open the SpecWithCode app and check both are allowed in System Settings > Privacy & Security."
        : NOT_OWNER_PANE_NOTE,
      panes: ownerPanes(["screen-recording", "accessibility"], false),
    };
  }
  if (input.computer.permissions === null) {
    return { ...base, level: "unknown", summary: "Checking macOS permissions on {machine}." };
  }
  const permissions = input.computer.permissions;
  const missing = PANES_FOR_MISSING.filter((entry) => !permissions[entry.key]);
  if (missing.length > 0) {
    return {
      ...base,
      level: "restricted",
      summary: `SpecWithCode needs ${missing.map((entry) => entry.title).join(" and ")} on {machine}.`,
      detail: input.owner
        ? "Turn SpecWithCode on in the list System Settings opens."
        : NOT_OWNER_PANE_NOTE,
      panes: ownerPanes(
        missing.map((entry) => entry.pane),
        true,
      ),
    };
  }
  return {
    ...base,
    level: "ready",
    summary: fullAccess
      ? "Agents can see and control ordinary apps on {machine} without an app card."
      : "Agents can see and control apps on {machine} once you allow each app on a card.",
  };
}

export const CHROME_PAIRING_STEPS =
  "On {machine}: add SpecWithCode Browser to the Chrome profile agents should use, copy the pairing code from Settings > Chrome and paste it into the extension's popup.";

function chromeItem(input: ToolReadinessInput): ToolReadinessItem {
  const base = { tool: "chrome" as const, panes: [], settings: null, detail: null };
  switch (input.chrome.kind) {
    case "offline":
      return {
        ...base,
        level: "unknown",
        summary: "{machine} is offline, so Chrome's status is unknown.",
      };
    case "loading":
      return { ...base, level: "unknown", summary: "Checking Chrome on {machine}." };
    case "not-allowed":
      return {
        ...base,
        level: "unknown",
        summary: "You cannot read Chrome's status on {machine}.",
      };
    case "team-rules":
      return { ...base, level: "unavailable", summary: "Team rules turn Chrome off on {machine}." };
    case "chrome-missing":
      return {
        ...base,
        level: "unavailable",
        summary: "Google Chrome is not installed on {machine}.",
        detail: "Install Chrome on {machine}, then pair a profile.",
      };
    case "approval":
      // A pending request from another machine does not stop a connected profile.
      if (input.chrome.profiles.length > 0) return chromePaired(input);
      return {
        ...base,
        level: "restricted",
        summary: "Another machine is asking to use Chrome on {machine}.",
        detail: "Answer it in Settings > Chrome.",
        settings: "chrome",
      };
    case "not-answering":
      return {
        ...base,
        level: "restricted",
        summary: "A Chrome profile is paired on {machine} but not connected.",
        detail: "On {machine}: open Chrome in that profile.",
        settings: "chrome",
      };
    case "waiting":
    case "not-set-up":
      return {
        ...base,
        level: "restricted",
        summary: "No Chrome profile is paired on {machine}.",
        detail: CHROME_PAIRING_STEPS,
        settings: "chrome",
      };
    case "paired":
      return chromePaired(input);
  }
}

function chromePaired(input: ToolReadinessInput): ToolReadinessItem {
  return {
    tool: "chrome",
    level: "ready",
    summary: `Agents use Chrome (${input.chrome.profiles.join(", ")}) on {machine}.`,
    detail: null,
    panes: [],
    settings: null,
  };
}

const SEVERITY: Record<ToolReadinessLevel, number> = {
  ready: 0,
  unknown: 1,
  unavailable: 2,
  restricted: 3,
};

export function toolReadiness(input: ToolReadinessInput): ToolReadiness {
  // T-01's gate: Full access stands in for the app card only in the Default
  // interaction mode, and never for credential apps or sign-in prompts.
  const fullAccess = input.runtimeMode === "full-access" && !input.planMode;
  const items = [computerItem(input, fullAccess), chromeItem(input)];
  // The chip shows the state that needs attention: a fixable restriction first.
  const level = items.reduce<ToolReadinessLevel>(
    (worst, item) => (SEVERITY[item.level] > SEVERITY[worst] ? item.level : worst),
    "ready",
  );
  return {
    level,
    modeNote: fullAccess
      ? "Full access: agents use ordinary apps on {machine} without an app card. Keychain Access, Passwords and sign-in prompts still need you, and so do payments, public posts and deletions."
      : input.runtimeMode === "full-access"
        ? "Full access skips app cards only in Build mode. In Plan mode, each app asks on a card before agents use it on {machine}."
        : "Each app asks on a card before agents use it on {machine}. Full access skips that card for ordinary apps.",
    items,
  };
}
