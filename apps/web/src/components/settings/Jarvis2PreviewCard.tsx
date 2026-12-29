/**
 * Settings and live control panel for Jarvis 2 (2069), shown as Persi Jarvis (new).
 *
 * - On by default for macOS (the server resolves the effective `previewEnabled`). The visible
 *   "Use classic Persi Jarvis" switch records an explicit off and hands over to classic Persi
 *   Jarvis, whose settings stay untouched; switching it back restores Jarvis 2.
 * - Completely isolated from `LiveAgentSettings.tsx` (zero imports from `liveAgent`).
 * - Spawns zero native helpers while preview is off (never calls `permissions()` when off).
 * - Exposes replaceable Model / Speech Input / Text Parser / Output Voice selectors with honest
 *   capability badges, explicit recipient consent approval, non-prompting macOS permission chips,
 *   visible live event stream, always-clickable Stop control, and physical-click-only approval
 *   for irreversible actions.
 */
import type { DesktopJarvis2Bridge, DesktopJarvis2Event } from "@specweave-studio/contracts";
import {
  JARVIS2_DEFAULT_CONFIG,
  JARVIS2_MODEL_CATALOG,
  JARVIS2_SPEECH_INPUT_CATALOG,
  JARVIS2_TEXT_PARSER_CATALOG,
  JARVIS2_VOICE_OUTPUT_CATALOG,
  type Jarvis2CapabilityState,
  type Jarvis2Config,
  type Jarvis2ModelProviderId,
  type Jarvis2SecretSlot,
  type Jarvis2SpeechInputId,
  type Jarvis2SpeedMode,
  type Jarvis2TalkShortcutPreference,
  type Jarvis2TalkShortcutSource,
  type Jarvis2TextParserId,
  type Jarvis2VoiceOutputId,
} from "@specweave-studio/shared/jarvis2/protocol";
import { useCallback, useEffect, useRef, useState } from "react";

import { useTx } from "../../i18n";
import { cloudVoiceBilling, optionNames, speechNotes, parserNotes } from "./jarvis2SettingsCopy";
import { SettingsGroup } from "./SettingsGroup";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { jarvis2ErrorDetail, jarvis2ErrorText, jarvis2TurnViewOf } from "./jarvis2Messages";
import { SettingsRow, SettingsSection } from "./settingsLayout";

interface Jarvis2PermissionSnapshot {
  readonly accessibility: string;
  readonly screenRecording: string;
  readonly microphone: string;
  readonly speechRecognition: string;
}

interface Jarvis2ConfigResponse {
  readonly config: Jarvis2Config;
  readonly keys: Readonly<Record<Jarvis2SecretSlot, boolean>>;
  readonly consentValid?: boolean;
  readonly recipients?: readonly string[];
  readonly talkShortcut?: Jarvis2TalkShortcutPreference;
  readonly spend?: Jarvis2SpendView | null;
  readonly timings?: Readonly<
    Record<string, { readonly count: number; readonly p50Ms: number; readonly p90Ms: number }>
  > | null;
}

interface Jarvis2TalkShortcutRuntime {
  readonly accelerator: string | null;
  readonly source: Jarvis2TalkShortcutSource | null;
  readonly state: "off" | "active" | "held_by_persi_jarvis" | "in_use";
  readonly message: string | null;
}

interface Jarvis2SpendView {
  readonly month: string;
  readonly usd: number;
  readonly reservedUsd: number;
  readonly calls: number;
}

const TIMING_STAGE_LABELS: readonly (readonly [string, string])[] = [
  ["speech", "Speech"],
  ["capture", "Look"],
  ["planner", "Planner"],
  ["action", "Each action"],
  ["total", "Total"],
];

interface Jarvis2RuntimeStatus {
  readonly enabled: boolean;
  readonly previewEnabled: boolean;
  readonly running: boolean;
  readonly listening: boolean;
  readonly speaking: boolean;
  readonly lockOwner: "none" | "legacy" | "jarvis2";
  readonly talkShortcut?: Jarvis2TalkShortcutRuntime;
}

function talkShortcutSourceLabel(source: Jarvis2TalkShortcutSource): string {
  switch (source) {
    case "jarvis2":
      return "Custom";
    case "persi-jarvis":
      return "From classic";
    case "default":
      return "Default";
  }
}

function talkShortcutStateBadge(state: Jarvis2TalkShortcutRuntime["state"] | undefined): {
  readonly label: string;
  readonly variant: "success" | "warning" | "secondary";
} {
  switch (state) {
    case "active":
      return { label: "Shortcut active", variant: "success" };
    case "held_by_persi_jarvis":
      return { label: "Used by classic", variant: "warning" };
    case "in_use":
      return { label: "Shortcut in use", variant: "warning" };
    default:
      return { label: "Not registered", variant: "secondary" };
  }
}

function getJarvis2Bridge(): DesktopJarvis2Bridge | undefined {
  return typeof window !== "undefined" ? window.desktopBridge?.jarvis2 : undefined;
}

function capabilityBadgeVariant(
  state: Jarvis2CapabilityState,
): "success" | "warning" | "error" | "secondary" {
  switch (state) {
    case "verified":
      return "success";
    case "unverified_unknown":
      return "warning";
    case "blocked_tos":
      return "error";
    default:
      return "secondary";
  }
}

function capabilityLabel(state: Jarvis2CapabilityState): string {
  switch (state) {
    case "verified":
      return "Verified";
    case "unverified_unknown":
      return "Unverified";
    case "blocked_tos":
      return "Blocked (ToS)";
    case "not_installed":
      return "Not installed";
    case "unsupported":
      return "Unsupported";
  }
}

function permissionBadgeVariant(state: string): "success" | "warning" | "error" | "secondary" {
  if (state === "granted") return "success";
  if (state === "denied" || state === "restricted") return "error";
  if (state === "not_determined") return "warning";
  return "secondary";
}

/** One isolated secret slot: paste and save a key, or remove the saved one. */
function Jarvis2KeyRow({
  title,
  description,
  ariaLabel,
  slot,
  configured,
  draft,
  busy,
  onDraftChange,
  onSave,
  onRemove,
}: {
  readonly title: string;
  readonly description: string;
  readonly ariaLabel: string;
  readonly slot: Jarvis2SecretSlot;
  readonly configured: boolean;
  readonly draft: string;
  readonly busy: boolean;
  readonly onDraftChange: (value: string) => void;
  readonly onSave: () => void;
  readonly onRemove: () => void;
}) {
  const tx = useTx();
  const replacementHint = configured ? tx("Saved (enter to replace)") : undefined;
  return (
    <SettingsRow
      title={title}
      description={description}
      control={
        <div className="flex min-w-0 flex-wrap items-center gap-1.5" data-jarvis2-key-slot={slot}>
          <Input
            type="password"
            className={configured ? "min-w-28 flex-1" : "min-w-40 flex-1"}
            size="sm"
            aria-label={tx(ariaLabel)}
            autoComplete="off"
            placeholder={tx(configured ? "Saved" : "Paste key")}
            title={replacementHint}
            aria-description={replacementHint}
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              disabled={busy || draft.trim().length === 0}
              onClick={onSave}
            >
              {tx("Save")}
            </Button>
            {configured ? (
              <Button size="sm" variant="destructive-outline" disabled={busy} onClick={onRemove}>
                {tx("Remove")}
              </Button>
            ) : null}
          </div>
        </div>
      }
    />
  );
}

export function Jarvis2PreviewCard({
  onThisMac,
  bridgeOverride,
}: {
  readonly onThisMac: boolean;
  readonly bridgeOverride?: DesktopJarvis2Bridge;
}) {
  const tx = useTx();
  const bridge = bridgeOverride ?? getJarvis2Bridge();
  const [config, setConfig] = useState<Jarvis2Config>(JARVIS2_DEFAULT_CONFIG);
  const [keys, setKeys] = useState<Readonly<Record<Jarvis2SecretSlot, boolean>> | null>(null);
  const [consentValid, setConsentValid] = useState(true);
  const [recipients, setRecipients] = useState<readonly string[]>([]);
  const [talkShortcut, setTalkShortcut] = useState<Jarvis2TalkShortcutPreference | null>(null);
  const [shortcutDraft, setShortcutDraft] = useState("");
  const [spend, setSpend] = useState<Jarvis2SpendView | null>(null);
  const [timings, setTimings] = useState<Jarvis2ConfigResponse["timings"]>(null);
  const [capDraft, setCapDraft] = useState<string | null>(null);
  const [status, setStatus] = useState<Jarvis2RuntimeStatus | null>(null);
  const [permissions, setPermissions] = useState<Jarvis2PermissionSnapshot | null>(null);
  const [events, setEvents] = useState<
    readonly { readonly seqId: number; readonly event: DesktopJarvis2Event }[]
  >([]);
  const eventSeqRef = useRef(0);
  const [pendingApproval, setPendingApproval] = useState<DesktopJarvis2Event["approval"] | null>(
    null,
  );
  const [turnInput, setTurnInput] = useState("");
  // One draft per isolated slot, so a key typed for one slot can never be saved into another.
  const [keyDrafts, setKeyDrafts] = useState<Partial<Record<Jarvis2SecretSlot, string>>>({});
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [turnRefusal, setTurnRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [turnRunning, setTurnRunning] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadedOnceRef = useRef(false);
  const loadAll = useCallback(async () => {
    if (!bridge || !onThisMac) return;
    // Before the first good read the card cannot tell which Persi Jarvis is in use, so it shows
    // an error with Retry; a later failed refresh keeps the last settings and says so.
    const loadFailed = () => {
      if (loadedOnceRef.current) {
        setErrorMsg("Could not refresh Persi Jarvis settings. Click Refresh to try again.");
      } else {
        setLoadState("error");
      }
    };
    let cfgRes: Awaited<ReturnType<DesktopJarvis2Bridge["getConfig"]>>;
    let statusRes: Awaited<ReturnType<DesktopJarvis2Bridge["status"]>>;
    try {
      [cfgRes, statusRes] = await Promise.all([bridge.getConfig(), bridge.status()]);
    } catch {
      loadFailed();
      return;
    }
    let previewOn = false;
    const parsedConfig =
      cfgRes.ok && typeof cfgRes.value === "object" && cfgRes.value !== null
        ? (cfgRes.value as Jarvis2ConfigResponse)
        : null;
    if (!parsedConfig?.config) {
      loadFailed();
      return;
    }
    loadedOnceRef.current = true;
    setLoadState("ready");
    setConfig(parsedConfig.config);
    previewOn = parsedConfig.config.previewEnabled;
    if (parsedConfig.keys) setKeys(parsedConfig.keys);
    setConsentValid(parsedConfig.consentValid ?? true);
    setRecipients(Array.isArray(parsedConfig.recipients) ? parsedConfig.recipients : []);
    setTalkShortcut(parsedConfig.talkShortcut ?? null);
    setSpend(parsedConfig.spend ?? null);
    setTimings(parsedConfig.timings ?? null);
    if (statusRes.ok && typeof statusRes.value === "object" && statusRes.value !== null) {
      const parsedStatus = statusRes.value as Jarvis2RuntimeStatus;
      setStatus(parsedStatus);
      if (parsedStatus.previewEnabled) previewOn = true;
    }
    if (!previewOn) {
      setPermissions(null);
      return;
    }
    let permRes: Awaited<ReturnType<DesktopJarvis2Bridge["permissions"]>>;
    try {
      permRes = await bridge.permissions();
    } catch {
      return;
    }
    if (permRes.ok && typeof permRes.value === "object" && permRes.value !== null) {
      setPermissions(permRes.value as Jarvis2PermissionSnapshot);
    }
  }, [bridge, onThisMac]);

  useEffect(() => {
    let active = true;
    const run = async () => {
      if (!active) return;
      await loadAll();
    };
    void run();
    return () => {
      active = false;
    };
  }, [loadAll]);

  useEffect(() => {
    if (!bridge || !onThisMac) return;
    return bridge.onEvent((event) => {
      const seqId = ++eventSeqRef.current;
      setEvents((prev) => [{ seqId, event }, ...prev].slice(0, 20));
      if (event.kind === "approval_needed" && event.approval) {
        setPendingApproval(event.approval);
      } else if (event.kind === "takeover" || event.kind === "turn_result") {
        setPendingApproval(null);
      }
      if (event.state) {
        setStatus((prev) =>
          prev
            ? {
                ...prev,
                running: event.state!.running,
                listening: event.state!.listening,
                speaking: event.state!.speaking,
              }
            : prev,
        );
      }
    });
  }, [bridge, onThisMac]);

  if (!onThisMac || !bridge) {
    return (
      <SettingsSection title="Persi Jarvis (new)">
        <SettingsRow title="Mac only" description="Open Persi on this Mac to use Jarvis 2." />
      </SettingsSection>
    );
  }

  if (loadState !== "ready") {
    return (
      <SettingsSection title="Persi Jarvis (new)">
        {loadState === "error" ? (
          <SettingsRow
            title="Could Not Load Persi Jarvis Settings"
            description="Persi could not read which Persi Jarvis is in use on this Mac. Nothing was changed. Try again."
            status={
              <span role="alert" className="text-2xs text-destructive-foreground">
                {tx("Settings unavailable")}
              </span>
            }
            control={
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setLoadState("loading");
                  void loadAll();
                }}
              >
                {tx("Retry")}
              </Button>
            }
          />
        ) : (
          <SettingsRow
            title="Loading Persi Jarvis Settings"
            description="Reading the saved Persi Jarvis settings on this Mac."
            control={<Badge variant="secondary">{tx("Loading")}</Badge>}
          />
        )}
      </SettingsSection>
    );
  }

  /** Saves a patch; true only when it was saved, so callers keep a draft that failed to save. */
  const patchConfig = async (patch: Readonly<Record<string, unknown>>): Promise<boolean> => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await bridge.saveConfig(patch);
      if (!res.ok) {
        setErrorMsg(
          `Could not save Persi Jarvis setting: ${jarvis2ErrorDetail(res.error, res.refusedReason)}`,
        );
        return false;
      }
      await loadAll();
      return true;
    } catch {
      setErrorMsg("Could not save Persi Jarvis setting.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const selectedModelDesc = JARVIS2_MODEL_CATALOG[config.modelProvider];
  const activeSecretSlot = selectedModelDesc.secretSlot;
  const activeSlotConfigured = activeSecretSlot !== null && keys?.[activeSecretSlot] === true;

  const speechInputSlot = JARVIS2_SPEECH_INPUT_CATALOG[config.speechInput].secretSlot;
  const voiceOutputSlot = JARVIS2_VOICE_OUTPUT_CATALOG[config.voiceOutput].secretSlot;
  const draftOf = (slot: Jarvis2SecretSlot) => keyDrafts[slot] ?? "";
  const setDraft = (slot: Jarvis2SecretSlot, value: string) =>
    setKeyDrafts((prev) => ({ ...prev, [slot]: value }));
  const clearDraft = (slot: Jarvis2SecretSlot | null) => {
    if (slot === null) return;
    setKeyDrafts((prev) => {
      const { [slot]: _dropped, ...rest } = prev;
      return rest;
    });
  };

  /** Stores the draft key, or removes the saved one (null), in the given isolated slot. */
  const handleSetApiKey = async (slot: Jarvis2SecretSlot | null, value: string | null) => {
    if (!slot) return;
    const trimmed = value?.trim() ?? null;
    if (trimmed === "") return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await bridge.setKey(slot, trimmed);
      if (!res.ok) {
        setErrorMsg(
          trimmed === null
            ? `Could not remove API key: ${res.error}`
            : `Could not store API key: ${res.error}`,
        );
      } else {
        clearDraft(slot);
        await loadAll();
      }
    } catch {
      setErrorMsg(trimmed === null ? "Could not remove API key." : "Could not store API key.");
    } finally {
      setBusy(false);
    }
  };

  const handleStart = async (listen: boolean) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await bridge.start({ listen });
      if (!res.ok && res.error !== "cancelled_during_startup") {
        setErrorMsg(
          res.error === "old_jarvis_running"
            ? "Stop Classic Persi Jarvis below before starting Persi Jarvis (new). Only one voice controller can run at once."
            : `Could not start Persi Jarvis: ${jarvis2ErrorDetail(res.error, res.refusedReason)}`,
        );
      }
      await loadAll();
    } catch {
      setErrorMsg("Could not start Persi Jarvis.");
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    setErrorMsg(null);
    try {
      await bridge.stop();
      setPendingApproval(null);
      setTurnRunning(false);
      await loadAll();
    } catch {
      // Stop is best-effort and always clickable.
    }
  };

  const handleRunTurn = async () => {
    if (busy) return;
    const text = turnInput.trim();
    if (!text) return;
    setBusy(true);
    setTurnRunning(true);
    setErrorMsg(null);
    setTurnRefusal(null);
    try {
      const res = await bridge.runTurn(text);
      if (!res.ok) {
        setErrorMsg(`Turn failed: ${jarvis2ErrorDetail(res.error, res.refusedReason)}`);
      } else {
        const view = jarvis2TurnViewOf(res.value);
        // A refused or stopped turn keeps the command for another try.
        if (view.kind === "refused") setTurnRefusal(view.text);
        else setTurnInput("");
        await loadAll();
      }
    } catch {
      setErrorMsg("Turn failed.");
    } finally {
      setTurnRunning(false);
      setBusy(false);
    }
  };

  const handleApproval = async (approved: boolean) => {
    if (!pendingApproval) return;
    const shown = pendingApproval;
    setPendingApproval(null);
    let failure: string | null = null;
    try {
      const res = await bridge.approveAction(shown.id, approved);
      failure = res.ok ? null : res.error;
    } catch {
      failure = "failed";
    }
    if (failure !== null) {
      // Put the card back unless a newer approval or the end of the turn replaced it meanwhile.
      setPendingApproval((current) => current ?? shown);
      setErrorMsg(
        failure === "approve_on_native_panel" || failure === "forbidden"
          ? jarvis2ErrorText(failure)
          : "Could not cancel the action. Click Stop Persi Jarvis to halt it.",
      );
    }
  };

  const handleOpenPermissionSettings = async (
    pane: "microphone" | "speech-recognition" | "screen-recording" | "accessibility",
  ) => {
    setErrorMsg(null);
    try {
      if (bridge.openPermissionSettings) {
        const res = await bridge.openPermissionSettings(pane);
        if (!res.ok) {
          setErrorMsg(`Could not open System Settings (${pane}): ${res.error}`);
        }
        return;
      }
      const opened = await window.desktopBridge?.openSystemSettings?.({ pane });
      if (opened === false) {
        setErrorMsg(`Could not open System Settings (${pane}).`);
      }
    } catch {
      setErrorMsg(`Could not open System Settings (${pane}).`);
    }
  };

  const isRunning = status?.running === true;
  const showStopControl = isRunning || turnRunning;

  return (
    <>
      <SettingsSection
        title="Persi Jarvis (new)"
        headerAction={
          <Badge variant={config.previewEnabled ? (isRunning ? "success" : "info") : "secondary"}>
            {tx(!config.previewEnabled ? "Off" : isRunning ? "Active" : "On")}
          </Badge>
        }
      >
        <SettingsRow
          title="Use classic Persi Jarvis"
          description={
            config.previewEnabled
              ? "Switch versions without losing your settings. Only one can run at a time."
              : "Classic is selected. Switch this off to use Jarvis 2."
          }
          control={
            <Switch
              aria-label={tx("Use classic Persi Jarvis")}
              checked={!config.previewEnabled}
              disabled={busy}
              onCheckedChange={(checked) => {
                void patchConfig({ previewEnabled: !checked });
              }}
            />
          }
        />

        {errorMsg ? (
          <div
            role="alert"
            className="mx-3 mb-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground sm:mx-4"
          >
            {errorMsg}
          </div>
        ) : null}

        {config.previewEnabled ? (
          <>
            {!consentValid && recipients.length > 0 ? (
              <div
                role="region"
                aria-label={tx("Persi Jarvis recipient consent")}
                className="mx-3 my-2 rounded-lg border border-warning/50 bg-warning/10 p-3 text-xs sm:mx-4"
              >
                <div className="font-medium text-foreground">
                  {tx("Approve Screen & Audio Data Recipients")}
                </div>
                <div className="mt-1 text-muted-foreground">
                  {tx(
                    "When you make a request, screenshots or audio may go to {recipients}. A new provider requires approval again.",
                    { recipients: recipients.join(", ") },
                  )}
                </div>
                <div className="mt-2">
                  <Button
                    size="sm"
                    variant="default"
                    disabled={busy}
                    onClick={() => void patchConfig({ agreeRecipients: true })}
                  >
                    {tx("Approve Screen & Audio Recipients")}
                  </Button>
                </div>
              </div>
            ) : null}

            <SettingsRow
              title="Session"
              description="Press Esc twice or move the mouse to stop. A screen change cancels the action."
              control={
                <div className="flex flex-wrap items-center gap-1.5">
                  {!showStopControl ? (
                    <>
                      <Button
                        size="sm"
                        variant="default"
                        disabled={busy}
                        onClick={() => void handleStart(false)}
                      >
                        {tx("Start")}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void handleStart(true)}
                      >
                        {tx("Start with Mic")}
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" variant="destructive" onClick={() => void handleStop()}>
                      {tx("Stop Persi Jarvis")}
                    </Button>
                  )}
                </div>
              }
            />

            {pendingApproval ? (
              <div
                role="alert"
                className="mx-3 my-2 rounded-lg border border-warning/50 bg-warning/10 p-3 text-xs sm:mx-4"
              >
                <div className="max-h-40 overflow-y-auto whitespace-pre-wrap break-all font-medium text-foreground">
                  {tx("Physical Click Required")}: {pendingApproval.summary}
                </div>
                <div className="mt-1 text-muted-foreground">
                  {pendingApproval.reason}{" "}
                  {tx(
                    "Click Approve on the floating Persi Jarvis panel. Voice cannot approve irreversible actions.",
                  )}
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <Button size="sm" variant="outline" onClick={() => void handleApproval(false)}>
                    {tx("Cancel Action")}
                  </Button>
                </div>
              </div>
            ) : null}

            <SettingsRow
              title="Type a request"
              description="Press Enter to run without a microphone."
              control={
                <div className="flex w-full min-w-0 items-center gap-1.5">
                  <Input
                    size="sm"
                    aria-label={tx("Persi Jarvis command input")}
                    placeholder={tx("Open Calculator")}
                    readOnly={busy}
                    value={turnInput}
                    onChange={(e) => setTurnInput(e.target.value)}
                    onKeyDown={(e) => {
                      // Enter that confirms an input-method composition is not a submit.
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && !busy) {
                        void handleRunTurn();
                      }
                    }}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || turnInput.trim().length === 0}
                    onClick={() => void handleRunTurn()}
                  >
                    {tx("Run")}
                  </Button>
                </div>
              }
            />

            {turnRefusal ? (
              <div
                role="status"
                data-jarvis2-refusal=""
                className="mx-3 my-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-xs text-foreground sm:mx-4"
              >
                {turnRefusal}
              </div>
            ) : null}

            {events.length > 0 ? (
              <div className="mx-3 mb-3 rounded-lg border border-border/60 bg-muted/20 p-2.5 text-xs sm:mx-4">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="font-medium text-foreground">{tx("Recent activity")}</span>
                  <Button size="xs" variant="outline" onClick={() => setEvents([])}>
                    {tx("Clear")}
                  </Button>
                </div>
                <ul className="space-y-1 font-mono text-2xs text-muted-foreground">
                  {events.slice(0, 8).map(({ seqId, event }) => (
                    <li key={seqId}>
                      [{event.kind}] {event.detail}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <SettingsRow
              title="Talk shortcut"
              description={
                talkShortcut
                  ? tx("{shortcut} starts or stops listening from any app.", {
                      shortcut: talkShortcut.accelerator,
                    })
                  : tx("Start or stop listening from any app.")
              }
              status={
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <Badge
                    size="sm"
                    variant={talkShortcutStateBadge(status?.talkShortcut?.state).variant}
                  >
                    {tx(talkShortcutStateBadge(status?.talkShortcut?.state).label)}
                  </Badge>
                  {talkShortcut ? (
                    <span>{tx(talkShortcutSourceLabel(talkShortcut.source))}</span>
                  ) : null}
                  {status?.talkShortcut?.message ? (
                    <span className="text-2xs text-muted-foreground">
                      {status.talkShortcut.message} {tx("The File menu and this page still work.")}
                    </span>
                  ) : null}
                </span>
              }
              control={
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <Input
                    className="min-w-28 flex-1"
                    size="sm"
                    aria-label={tx("Persi Jarvis talk shortcut")}
                    placeholder={talkShortcut?.accelerator ?? "Control+Alt+H"}
                    value={shortcutDraft}
                    onChange={(e) => setShortcutDraft(e.target.value)}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || shortcutDraft.trim().length === 0}
                    onClick={() => {
                      const next = shortcutDraft.trim();
                      void patchConfig({ talkShortcut: next }).then((saved) => {
                        if (saved) setShortcutDraft("");
                      });
                    }}
                  >
                    {tx("Save")}
                  </Button>
                  {talkShortcut?.source === "jarvis2" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void patchConfig({ talkShortcut: null })}
                    >
                      {tx("Reset")}
                    </Button>
                  ) : null}
                </div>
              }
            />

            <SettingsRow
              title="Mac permissions"
              description="Screenshots are on demand. Refresh never asks for access. Start with Mic may ask for microphone and speech access."
              status={
                permissions ? (
                  <div className="space-y-2 pt-1">
                    <div className="flex flex-wrap gap-1.5">
                      <Badge size="sm" variant={permissionBadgeVariant(permissions.accessibility)}>
                        {tx("Accessibility")}:{" "}
                        {tx(
                          permissions.accessibility === "not_determined"
                            ? "Not requested"
                            : permissions.accessibility,
                        )}
                      </Badge>
                      <Badge
                        size="sm"
                        variant={permissionBadgeVariant(permissions.screenRecording)}
                      >
                        {tx("Screen")}:{" "}
                        {tx(
                          permissions.screenRecording === "not_determined"
                            ? "Not requested"
                            : permissions.screenRecording,
                        )}
                      </Badge>
                      <Badge size="sm" variant={permissionBadgeVariant(permissions.microphone)}>
                        {tx("Mic")}:{" "}
                        {tx(
                          permissions.microphone === "not_determined"
                            ? "Not requested"
                            : permissions.microphone,
                        )}
                      </Badge>
                      <Badge
                        size="sm"
                        variant={permissionBadgeVariant(permissions.speechRecognition)}
                      >
                        {tx("Speech")}:{" "}
                        {tx(
                          permissions.speechRecognition === "not_determined"
                            ? "Not requested"
                            : permissions.speechRecognition,
                        )}
                      </Badge>
                    </div>
                    {permissions.microphone === "denied" ||
                    permissions.speechRecognition === "denied" ? (
                      <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                        <span>
                          {tx(
                            "Allow voice access in System Settings, then click Refresh. You can still type.",
                          )}
                        </span>
                        {permissions.microphone === "denied" ? (
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => void handleOpenPermissionSettings("microphone")}
                          >
                            {tx("Open Microphone Settings")}
                          </Button>
                        ) : null}
                        {permissions.speechRecognition === "denied" ? (
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => void handleOpenPermissionSettings("speech-recognition")}
                          >
                            {tx("Open Speech Settings")}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                    {permissions.microphone === "restricted" ||
                    permissions.speechRecognition === "restricted" ? (
                      <div className="text-2xs text-muted-foreground">
                        {tx("Voice access is restricted by macOS policy. You can still type.")}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  tx("Checking macOS permissions...")
                )
              }
              control={
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void loadAll()}>
                  {tx("Refresh")}
                </Button>
              }
            />
          </>
        ) : null}
      </SettingsSection>
      {config.previewEnabled ? (
        <>
          <SettingsSection title="Model and speed">
            <SettingsRow
              title="Planning model"
              description={<span>{config.modelName}</span>}
              status={
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <Badge size="sm" variant={capabilityBadgeVariant(selectedModelDesc.status)}>
                    {tx(capabilityLabel(selectedModelDesc.status))}
                  </Badge>
                  <Badge size="sm" variant="outline">
                    {tx(
                      selectedModelDesc.billing === "subscription"
                        ? "Included in your plan"
                        : selectedModelDesc.billing === "local_free"
                          ? "Local free"
                          : activeSlotConfigured
                            ? "Key saved"
                            : "Key required",
                    )}
                  </Badge>
                </span>
              }
              control={
                <select
                  aria-label={tx("Persi Jarvis planner model provider")}
                  className="h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  disabled={busy}
                  value={config.modelProvider}
                  onChange={(e) => {
                    const provider = e.target.value as Jarvis2ModelProviderId;
                    const desc = JARVIS2_MODEL_CATALOG[provider];
                    if (desc.status === "blocked_tos") {
                      setErrorMsg(desc.notes);
                      return;
                    }
                    // A key typed for one provider must never be saved into another's slot.
                    clearDraft(activeSecretSlot);
                    void patchConfig({
                      modelProvider: provider,
                      modelName: desc.defaultModel,
                    });
                  }}
                >
                  {(Object.keys(JARVIS2_MODEL_CATALOG) as Jarvis2ModelProviderId[]).map((id) => {
                    const item = JARVIS2_MODEL_CATALOG[id];
                    return (
                      <option key={id} value={id} disabled={item.status === "blocked_tos"}>
                        {tx(optionNames[id])}
                        {item.status === "verified" ? "" : ` (${tx(capabilityLabel(item.status))})`}
                      </option>
                    );
                  })}
                </select>
              }
            />

            {activeSecretSlot !== null ? (
              <Jarvis2KeyRow
                title="Provider API key"
                description={tx(
                  "Only used for {service}. Persi never switches providers automatically.",
                  { service: selectedModelDesc.recipient },
                )}
                ariaLabel="Persi Jarvis provider API key"
                slot={activeSecretSlot}
                configured={activeSlotConfigured}
                draft={draftOf(activeSecretSlot)}
                busy={busy}
                onDraftChange={(value) => setDraft(activeSecretSlot, value)}
                onSave={() => void handleSetApiKey(activeSecretSlot, draftOf(activeSecretSlot))}
                onRemove={() => void handleSetApiKey(activeSecretSlot, null)}
              />
            ) : null}

            {selectedModelDesc.billing === "api_key" ? (
              <SettingsRow
                title="Monthly spend cap"
                description={
                  <span className="grid gap-1">
                    <span>
                      {tx(
                        "This cap covers per-token planner calls only. $0 blocks them. Persi rejects unpriced calls and calls that could exceed the cap.",
                      )}
                    </span>
                    <span>
                      {tx("Estimated this month: ${amount} ({count} calls).", {
                        amount: (spend?.usd ?? 0).toFixed(2),
                        count: spend?.calls ?? 0,
                      })}
                    </span>
                    <span>{tx(cloudVoiceBilling)}</span>
                  </span>
                }
                control={
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Input
                      aria-label={tx("Persi Jarvis monthly spend cap in US dollars")}
                      type="number"
                      size="sm"
                      min={0}
                      step={1}
                      value={capDraft ?? String(config.monthlySpendCapUsd)}
                      onChange={(e) => setCapDraft(e.target.value)}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || capDraft === null || capDraft.trim() === ""}
                      onClick={() => {
                        const next = Number(capDraft);
                        if (!Number.isFinite(next) || next < 0) {
                          setErrorMsg(tx("Enter a spend cap of $0 or more."));
                          return;
                        }
                        // The draft stays when the save fails, so the field does not jump back.
                        void patchConfig({ monthlySpendCapUsd: next }).then((saved) => {
                          if (saved) setCapDraft(null);
                        });
                      }}
                    >
                      {tx("Save")}
                    </Button>
                  </div>
                }
              />
            ) : null}

            <SettingsRow
              title="Model speed"
              description="Ultra Fast requests a faster tier when available. Actual speed varies."
              control={
                <select
                  aria-label={tx("Persi Jarvis speed mode")}
                  className="h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  disabled={busy}
                  value={config.speedMode}
                  onChange={(e) =>
                    void patchConfig({ speedMode: e.target.value as Jarvis2SpeedMode })
                  }
                >
                  <option value="balanced">{tx("Balanced (Verified)")}</option>
                  <option value="ultra-fast">{tx("Ultra Fast (Unverified)")}</option>
                </select>
              }
            />
          </SettingsSection>
          <SettingsSection title="Voice">
            <SettingsRow
              title="Speech to text"
              description={tx(speechNotes[config.speechInput])}
              control={
                <select
                  aria-label={tx("Persi Jarvis speech input")}
                  className="h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  disabled={busy}
                  value={config.speechInput}
                  onChange={(e) =>
                    void patchConfig({ speechInput: e.target.value as Jarvis2SpeechInputId })
                  }
                >
                  {(Object.keys(JARVIS2_SPEECH_INPUT_CATALOG) as Jarvis2SpeechInputId[]).map(
                    (id) => {
                      const item = JARVIS2_SPEECH_INPUT_CATALOG[id];
                      return (
                        <option key={id} value={id}>
                          {tx(optionNames[id])} ({tx(capabilityLabel(item.status))})
                        </option>
                      );
                    },
                  )}
                </select>
              }
            />

            {speechInputSlot !== null ? (
              <Jarvis2KeyRow
                title="Speech API key"
                description={tx(
                  "Only used for {service}. Persi never switches providers automatically.",
                  { service: JARVIS2_SPEECH_INPUT_CATALOG[config.speechInput].recipient },
                )}
                ariaLabel="Persi Jarvis speech input API key"
                slot={speechInputSlot}
                configured={keys?.[speechInputSlot] === true}
                draft={draftOf(speechInputSlot)}
                busy={busy}
                onDraftChange={(value) => setDraft(speechInputSlot, value)}
                onSave={() => void handleSetApiKey(speechInputSlot, draftOf(speechInputSlot))}
                onRemove={() => void handleSetApiKey(speechInputSlot, null)}
              />
            ) : null}

            <SettingsRow
              title="Reply voice"
              description={
                voiceOutputSlot
                  ? tx(cloudVoiceBilling)
                  : tx(
                      config.voiceOutput === "macos-avspeech"
                        ? "Uses the built-in Mac voice."
                        : "Requires a local voice model.",
                    )
              }
              control={
                <select
                  aria-label={tx("Persi Jarvis output voice")}
                  className="h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  disabled={busy}
                  value={config.voiceOutput}
                  onChange={(e) =>
                    void patchConfig({ voiceOutput: e.target.value as Jarvis2VoiceOutputId })
                  }
                >
                  {(Object.keys(JARVIS2_VOICE_OUTPUT_CATALOG) as Jarvis2VoiceOutputId[]).map(
                    (id) => {
                      const item = JARVIS2_VOICE_OUTPUT_CATALOG[id];
                      return (
                        <option key={id} value={id}>
                          {tx(optionNames[id])} ({tx(capabilityLabel(item.status))})
                        </option>
                      );
                    },
                  )}
                </select>
              }
            />

            {voiceOutputSlot !== null ? (
              <Jarvis2KeyRow
                title="Voice API key"
                description={tx(
                  "Only used for {service}. Persi never switches providers automatically.",
                  { service: JARVIS2_VOICE_OUTPUT_CATALOG[config.voiceOutput].recipient },
                )}
                ariaLabel="Persi Jarvis output voice API key"
                slot={voiceOutputSlot}
                configured={keys?.[voiceOutputSlot] === true}
                draft={draftOf(voiceOutputSlot)}
                busy={busy}
                onDraftChange={(value) => setDraft(voiceOutputSlot, value)}
                onSave={() => void handleSetApiKey(voiceOutputSlot, draftOf(voiceOutputSlot))}
                onRemove={() => void handleSetApiKey(voiceOutputSlot, null)}
              />
            ) : null}
          </SettingsSection>
          <details id="jarvis2-advanced" className="min-w-0">
            <summary className="cursor-pointer rounded-md px-3 py-2 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-ring sm:px-4">
              {tx("Advanced")}
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                {timings?.total?.count ? tx("Text parser and timing") : tx("Text parser")}
              </span>
            </summary>
            <SettingsGroup className="mt-2">
              <SettingsRow
                title="Text parser"
                description={tx(parserNotes[config.textParser])}
                control={
                  <select
                    aria-label={tx("Persi Jarvis text parser")}
                    className="h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                    disabled={busy}
                    value={config.textParser}
                    onChange={(e) =>
                      void patchConfig({ textParser: e.target.value as Jarvis2TextParserId })
                    }
                  >
                    {(Object.keys(JARVIS2_TEXT_PARSER_CATALOG) as Jarvis2TextParserId[]).map(
                      (id) => {
                        const item = JARVIS2_TEXT_PARSER_CATALOG[id];
                        return (
                          <option key={id} value={id}>
                            {tx(optionNames[id])} ({tx(capabilityLabel(item.status))})
                          </option>
                        );
                      },
                    )}
                  </select>
                }
              />

              {timings && (timings.total?.count ?? 0) > 0 ? (
                <SettingsRow
                  title="Response time"
                  description={TIMING_STAGE_LABELS.filter(([key]) => (timings[key]?.count ?? 0) > 0)
                    .map(
                      ([key, label]) =>
                        `${tx(label)} p50 ${timings[key]!.p50Ms} ms, p90 ${timings[key]!.p90Ms} ms`,
                    )
                    .join(" · ")}
                  control={
                    <Badge variant="outline">
                      {tx("Requests: {count}", { count: timings.total!.count })}
                    </Badge>
                  }
                />
              ) : null}
            </SettingsGroup>
          </details>
        </>
      ) : null}
    </>
  );
}
