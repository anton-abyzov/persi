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
  type ComputerUseReadiness,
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
    /** Settings > Integrations > Agent access on that machine; undefined until known. */
    readonly enabled: boolean | undefined;
    readonly teamRulesLocked: boolean;
    /**
     * That machine's own `computerUse.readiness` answer: host, permissions and
     * lock state. Null until it answers; "failed" when it could not be read,
     * for example from a server that predates the method.
     */
    readonly server: ComputerUseReadiness | null | "failed";
    /**
     * The permissions this window's desktop app reads on its own Mac: a
     * fallback when the server cannot say. Null when not local or not read.
     */
    readonly permissions: ComputerUsePermissions | null;
    /** This window is the desktop app on the execution machine. */
    readonly local: boolean;
  };
  readonly chrome: {
    /** Settings > Integrations > Agent access (Agent browser access); defaults to enabled when omitted. */
    readonly enabled?: boolean | undefined;
    readonly kind: ChromeRowStateKind;
    /** Connected Persi Browser profiles on that machine. */
    readonly profiles: readonly string[];
    /**
     * Other machines this window reads whose Chrome has answered a request
     * from the execution machine: the owner's answer there and its connected
     * profiles. Only machines this window is connected to are listed.
     */
    readonly peers?: readonly ToolReadinessChromePeer[];
  };
}

export interface ToolReadinessChromePeer {
  readonly machine: string;
  readonly state: "allowed" | "pending" | "declined";
  readonly profiles: readonly string[];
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
  /** macOS panes the owner allows Persi in. Empty for everyone else. */
  readonly panes: readonly ToolReadinessPaneStep[];
  /** Where in Settings this is fixed; null when Settings cannot help. */
  readonly settings: "computer-access" | "browser-access" | "chrome" | null;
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
      detail: input.owner ? "Turn it on in Settings > Integrations > Agent access." : null,
      settings: input.owner ? "computer-access" : null,
    };
  }
  const server = input.computer.server;
  if (server !== null && server !== "failed") {
    if (server.state === "team-rules") {
      return {
        ...base,
        level: "unavailable",
        summary: "Team rules turn computer use off on {machine}.",
      };
    }
    if (server.state === "unsupported") {
      return {
        ...base,
        level: "unavailable",
        summary: computerUseUnsupportedPlatformReason(server.platform),
      };
    }
    if (server.state === "no-host") {
      return {
        ...base,
        level: "restricted",
        summary:
          "The Persi app is not open on {machine}, so there is no desktop to control.",
        detail: "On {machine}: open the Persi app.",
      };
    }
  }
  const reading = server !== null && server !== "failed" ? server : null;
  if (reading?.locked === true) {
    return {
      ...base,
      level: "restricted",
      summary: "{machine} is locked, so agents cannot control it.",
      detail: "Unlock it on {machine}. Agents never type the password.",
    };
  }
  if (reading?.screenSaver === true) {
    return {
      ...base,
      level: "restricted",
      summary: "The screen saver is on at {machine}.",
      detail: "Wake {machine}. If it asks for the password, the owner types it there.",
    };
  }
  if (reading?.state === "error") {
    return {
      ...base,
      level: "unknown",
      summary: "The Persi app on {machine} did not answer the status check.",
    };
  }
  const ownerPanes = (panes: readonly SystemSettingsPane[], opensHere: boolean) =>
    input.owner ? panes.map((pane) => ({ pane, opensHere })) : [];
  const permissions =
    reading?.permissions ?? (input.computer.local ? input.computer.permissions : null);
  if (permissions === null || permissions === undefined) {
    if (reading?.state === "busy") {
      return {
        ...base,
        level: "unknown",
        summary: "An agent is using the desktop on {machine}. Checking again shortly.",
      };
    }
    if (server === "failed") {
      return {
        ...base,
        level: "unknown",
        summary: "{machine} did not report its computer use status.",
        detail: "If Persi on {machine} is older than this window, update it there.",
      };
    }
    return { ...base, level: "unknown", summary: "Checking macOS permissions on {machine}." };
  }
  const missing = PANES_FOR_MISSING.filter((entry) => !permissions[entry.key]);
  if (missing.length > 0) {
    return {
      ...base,
      level: "restricted",
      summary: `Persi needs ${missing.map((entry) => entry.title).join(" and ")} on {machine}.`,
      detail: !input.owner
        ? NOT_OWNER_PANE_NOTE
        : input.computer.local
          ? "Turn Persi on in the list System Settings opens."
          : "On {machine}: turn Persi on in System Settings > Privacy & Security.",
      panes: ownerPanes(
        missing.map((entry) => entry.pane),
        input.computer.local,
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
  "On {machine}: add Persi Browser to the Chrome profile agents should use, copy the pairing code from Settings > Machines > Chrome and paste it into the extension's popup.";

function chromeItem(input: ToolReadinessInput): ToolReadinessItem {
  const local = chromeLocalItem(input);
  if (
    local.level === "ready" ||
    input.chrome.enabled === false ||
    input.chrome.kind === "offline" ||
    input.chrome.kind === "loading" ||
    input.chrome.kind === "not-allowed" ||
    input.chrome.kind === "team-rules"
  ) {
    return local;
  }
  return chromeThroughPeer(local, input.chrome.peers ?? [], input.chrome.kind === "approval");
}

/**
 * No profile here, but another machine's Chrome has answered this one. Its
 * owner's Allow is proven; whether this machine reaches it now is not, so a
 * peer never makes the row Ready.
 */
function chromeThroughPeer(
  local: ToolReadinessItem,
  peers: readonly ToolReadinessChromePeer[],
  preserveLocalOnNoAllow: boolean,
): ToolReadinessItem {
  const allowed = peers.filter((peer) => peer.state === "allowed" && peer.profiles.length > 0);
  if (allowed.length > 0) {
    const where = allowed.map((peer) => `${peer.machine} (${peer.profiles.join(", ")})`).join(", ");
    return {
      ...local,
      level: "unknown",
      summary: `No Chrome profile is paired on {machine}. Chrome on ${where} has allowed {machine}, so agents use it there while that machine is reachable.`,
    };
  }
  if (preserveLocalOnNoAllow) return local;
  const pending = peers.find((peer) => peer.state === "pending");
  if (pending) {
    return {
      ...local,
      detail:
        `Chrome on ${pending.machine} is waiting for its owner to allow {machine}: choose Allow in Settings > Machines > Chrome on ${pending.machine}. Or pair a profile here. ${local.detail ?? ""}`.trim(),
    };
  }
  const declined = peers.find((peer) => peer.state === "declined");
  if (declined) {
    return {
      ...local,
      detail:
        `The owner declined Chrome on ${declined.machine} for {machine}. ${local.detail ?? ""}`.trim(),
    };
  }
  return local;
}

function chromeLocalItem(input: ToolReadinessInput): ToolReadinessItem {
  const base = { tool: "chrome" as const, panes: [], settings: null, detail: null };
  if (input.chrome.kind === "offline") {
    return {
      ...base,
      level: "unknown",
      summary: "{machine} is offline, so Chrome's status is unknown.",
    };
  }
  if (input.chrome.kind === "team-rules") {
    return { ...base, level: "unavailable", summary: "Team rules turn Chrome off on {machine}." };
  }
  if (input.chrome.enabled === false) {
    return {
      ...base,
      level: "restricted",
      summary: "Agent browser access is off on {machine}.",
      detail: input.owner ? "Turn it on in Settings > Integrations > Agent access." : null,
      settings: input.owner ? "browser-access" : null,
    };
  }
  switch (input.chrome.kind) {
    case "loading":
      return { ...base, level: "unknown", summary: "Checking Chrome on {machine}." };
    case "not-allowed":
      return {
        ...base,
        level: "unknown",
        summary: "You cannot read Chrome's status on {machine}.",
      };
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
        detail: "Answer it in Settings > Machines > Chrome.",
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
  // interaction mode, and never for credential apps, simulators or sign-in prompts.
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
      ? "Full access: agents use ordinary apps on {machine} without an app card. System Settings, Keychain Access, Passwords and devices still ask; sign-in prompts are owner-only, and payments, public posts and deletions still ask."
      : input.runtimeMode === "full-access"
        ? "Full access skips app cards only in Build mode. In Plan mode, each app asks on a card before agents use it on {machine}."
        : "Each app asks on a card before agents use it on {machine}. Full access skips that card for ordinary apps.",
    items,
  };
}

/**
 * What one other machine's `browserExtension.status` says about the execution
 * machine: the owner's newest answer to it and the profiles connected there.
 * Rows without an environment id (older servers) are not matched; null when
 * that machine never heard from the execution machine.
 */
export function chromePeerFor(
  status: {
    readonly profiles: readonly { readonly label: string }[];
    readonly peers?: readonly {
      readonly environmentId?: string;
      readonly state: ToolReadinessChromePeer["state"];
      readonly requestedAt: string;
    }[];
  },
  executionEnvironmentId: string,
  machine: string,
): ToolReadinessChromePeer | null {
  const rows = (status.peers ?? []).filter((peer) => peer.environmentId === executionEnvironmentId);
  if (rows.length === 0) return null;
  const newest = rows.reduce((a, b) => (b.requestedAt > a.requestedAt ? b : a));
  return { machine, state: newest.state, profiles: status.profiles.map((p) => p.label) };
}
