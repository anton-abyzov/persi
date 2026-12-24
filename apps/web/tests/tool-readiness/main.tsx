// The composer's computer use and Chrome readiness over fixture facts. Query:
//   ?state=<name>   one of STATES below
//   ?theme=light|dark
// The chip renders open, so the popover shows in the screenshot.
import { EnvironmentId } from "@specweave-studio/contracts";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { CompactComposerControlsMenu } from "../../src/components/chat/CompactComposerControlsMenu";
import { ToolReadinessControl } from "../../src/components/chat/ToolReadinessView";
import {
  toolReadiness,
  type ToolReadinessInput,
} from "../../src/components/chat/toolReadiness.logic";
import "./fixture.css";

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
window.fixtureCalls = [];

const READY: ToolReadinessInput = {
  online: true,
  os: "darwin",
  runtimeMode: "full-access",
  planMode: false,
  owner: true,
  computer: {
    enabled: true,
    teamRulesLocked: false,
    server: null,
    permissions: { screenRecording: true, accessibility: true },
    local: true,
  },
  chrome: { kind: "paired", profiles: ["Work"] },
};
const computer = (patch: Partial<ToolReadinessInput["computer"]>): ToolReadinessInput => ({
  ...READY,
  computer: { ...READY.computer, ...patch },
});
const unpaired = { kind: "not-set-up", profiles: [] } as const;

const STATES: Record<string, ToolReadinessInput> = {
  ready: READY,
  "ready-supervised": { ...READY, runtimeMode: "approval-required" },
  "full-access-plan": { ...READY, planMode: true },
  windows: { ...READY, os: "win32", chrome: unpaired },
  "computer-off": computer({ enabled: false }),
  "missing-permissions": {
    ...computer({ permissions: { screenRecording: false, accessibility: false } }),
    chrome: unpaired,
  },
  "remote-mac": computer({
    local: false,
    permissions: null,
    server: {
      state: "ready",
      platform: "macos",
      permissions: { screenRecording: false, accessibility: false },
      checkedAt: "2026-12-08T00:00:00.000Z",
    },
  }),
  "no-desktop-app": computer({
    local: false,
    permissions: null,
    server: { state: "no-host", platform: "macos", checkedAt: "2026-12-08T00:00:00.000Z" },
  }),
  "chrome-via-peer": {
    ...READY,
    chrome: {
      kind: "not-set-up",
      profiles: [],
      peers: [{ machine: "Desk Mac", state: "allowed", profiles: ["Work"] }],
    },
  },
  "chrome-peer-waiting": {
    ...READY,
    chrome: {
      kind: "not-set-up",
      profiles: [],
      peers: [{ machine: "Desk Mac", state: "pending", profiles: [] }],
    },
  },
  "not-owner": {
    ...computer({ permissions: { screenRecording: false, accessibility: true } }),
    owner: false,
  },
  locked: computer({
    server: {
      state: "ready",
      platform: "macos",
      locked: true,
      checkedAt: "2026-12-08T00:00:00.000Z",
    },
  }),
  "chrome-not-connected": { ...READY, chrome: { kind: "not-answering", profiles: [] } },
  "chrome-missing": { ...READY, chrome: { kind: "chrome-missing", profiles: [] } },
  offline: { ...READY, online: false, chrome: { kind: "offline", profiles: [] } },
};

function Fixture() {
  const input = STATES[params.get("state") ?? "ready"] ?? READY;
  const [open, setOpen] = useState(true);
  return (
    <div className="flex min-h-screen items-end p-4 pt-96">
      <div className="flex items-center gap-1 rounded-lg border border-border px-2 py-1">
        <span className="text-sm text-muted-foreground">Full access</span>
        <ToolReadinessControl
          readiness={toolReadiness(input)}
          machine="Office Mac"
          environmentId={EnvironmentId.make("fixture")}
          open={open}
          onOpenChange={setOpen}
        />
      </div>
    </div>
  );
}

/**
 * The overflow menu as the composer shows it when the access block no longer
 * fits: the real menu and readiness hook over the stand-in machines in mocks.
 */
function Overflow() {
  return (
    <div className="flex min-h-screen items-end p-4 pt-96">
      <div className="flex items-center gap-1 rounded-lg border border-border px-2 py-1">
        <CompactComposerControlsMenu
          interactionMode="default"
          runtimeMode="full-access"
          runtimeModeOptions={[{ mode: "full-access", label: "Full access" }]}
          showInteractionModeToggle={false}
          onToggleInteractionMode={() => {}}
          onRuntimeModeChange={() => {}}
          toolReadinessEnvironmentId={EnvironmentId.make("exec")}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  params.get("view") === "overflow" ? <Overflow /> : <Fixture />,
);
