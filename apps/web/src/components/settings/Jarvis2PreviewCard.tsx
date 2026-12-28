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
  JARVIS2_CLOUD_VOICE_BILLING_NOTE,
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
      return "Persi Jarvis setting";
    case "persi-jarvis":
      return "Kept from Persi Jarvis";
    case "default":
      return "Default";
  }
}

function talkShortcutStateBadge(
  state: Jarvis2TalkShortcutRuntime["state"] | undefined,
): { readonly label: string; readonly variant: "success" | "warning" | "secondary" } {
  switch (state) {
    case "active":
      return { label: "Active", variant: "success" };
    case "held_by_persi_jarvis":
      return { label: "Used by Persi Jarvis", variant: "warning" };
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
  return (
    <SettingsRow
      title={title}
      description={description}
      control={
        <div className="flex items-center gap-1.5" data-jarvis2-key-slot={slot}>
          <Input
            type="password"
            size="sm"
            aria-label={ariaLabel}
            autoComplete="off"
            placeholder={configured ? "Saved (enter to replace)" : "Paste key"}
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={busy || draft.trim().length === 0}
            onClick={onSave}
          >
            Save
          </Button>
          {configured ? (
            <Button size="sm" variant="destructive-outline" disabled={busy} onClick={onRemove}>
              Remove
            </Button>
          ) : null}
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
        <SettingsRow
          title="Mac Only for Now"
          description="Available only in the Persi desktop app on macOS. Windows and Linux follow after Mac verification."
          control={<Badge variant="secondary">Mac first</Badge>}
        />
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
                Settings unavailable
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
                Retry
              </Button>
            }
          />
        ) : (
          <SettingsRow
            title="Loading Persi Jarvis Settings"
            description="Reading the saved Persi Jarvis settings on this Mac."
            control={<Badge variant="secondary">Loading</Badge>}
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
        setErrorMsg(`Could not save Persi Jarvis setting: ${jarvis2ErrorDetail(res.error, res.refusedReason)}`);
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
    <SettingsSection
      title="Persi Jarvis (new)"
      headerAction={
        <Badge variant={config.previewEnabled ? (isRunning ? "success" : "info") : "secondary"}>
          {!config.previewEnabled ? "Off" : isRunning ? "Active" : "Ready"}
        </Badge>
      }
    >
      <SettingsRow
        title="Use Classic Persi Jarvis"
        description={
          config.previewEnabled
            ? "The new Persi Jarvis is the default on this Mac. Switch this on to go back to Classic Persi Jarvis; its settings stay exactly as you left them, and only one of the two runs at a time."
            : "Classic Persi Jarvis is in use. Switch this off to use the new Persi Jarvis again."
        }
        control={
          <Switch
            aria-label="Use classic Persi Jarvis"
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
              aria-label="Persi Jarvis recipient consent"
              className="mx-3 mb-2 rounded-lg border border-warning/50 bg-warning/10 p-3 text-xs sm:mx-4"
            >
              <div className="font-medium text-foreground">
                Approve Screen &amp; Audio Data Recipients
              </div>
              <div className="mt-1 text-muted-foreground">
                Visual turns and cloud voice send screenshots or audio only when you trigger a turn
                to: <span className="font-medium text-foreground">{recipients.join(", ")}</span>.
                Switching to a new provider clears approval and asks again.
              </div>
              <div className="mt-2">
                <Button
                  size="sm"
                  variant="default"
                  disabled={busy}
                  onClick={() => void patchConfig({ agreeRecipients: true })}
                >
                  Approve Screen &amp; Audio Recipients
                </Button>
              </div>
            </div>
          ) : null}

          <SettingsRow
            title="Planner Model (Replaceable)"
            description={selectedModelDesc.notes}
            status={
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <Badge size="sm" variant={capabilityBadgeVariant(selectedModelDesc.status)}>
                  {capabilityLabel(selectedModelDesc.status)}
                </Badge>
                <Badge size="sm" variant="outline">
                  {selectedModelDesc.billing === "subscription"
                    ? "Machine plan (no API spend)"
                    : selectedModelDesc.billing === "local_free"
                      ? "Local free"
                      : activeSlotConfigured
                        ? "Isolated key saved"
                        : "Key required"}
                </Badge>
              </span>
            }
            control={
              <select
                aria-label="Persi Jarvis planner model provider"
                className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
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
                      {item.label} ({capabilityLabel(item.status)})
                    </option>
                  );
                })}
              </select>
            }
          />

          {activeSecretSlot !== null ? (
            <Jarvis2KeyRow
              title="Isolated Provider API Key"
              description={`Stored only in isolated slot ${activeSecretSlot}. Zero silent fallback to other providers.`}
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
              title="Monthly Spend Cap"
              description={`This cap covers per-token planner calls only. They are off until you set a cap above $0. Persi Jarvis refuses a planner call before sending it when its worst case at the model's list rates would pass this cap, and refuses models with no listed price. This month (estimate): $${(spend?.usd ?? 0).toFixed(2)} over ${spend?.calls ?? 0} planner calls. The ChatGPT plan and local models are not metered. ${JARVIS2_CLOUD_VOICE_BILLING_NOTE}`}
              control={
                <div className="flex items-center gap-1.5">
                  <Input
                    aria-label="Persi Jarvis monthly spend cap in US dollars"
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
                        setErrorMsg("Enter a spend cap of $0 or more.");
                        return;
                      }
                      // The draft stays when the save fails, so the field does not jump back.
                      void patchConfig({ monthlySpendCapUsd: next }).then((saved) => {
                        if (saved) setCapDraft(null);
                      });
                    }}
                  >
                    Save
                  </Button>
                </div>
              }
            />
          ) : null}

          {timings && (timings.total?.count ?? 0) > 0 ? (
            <SettingsRow
              title="Stage Timings"
              description={TIMING_STAGE_LABELS.filter(([key]) => (timings[key]?.count ?? 0) > 0)
                .map(
                  ([key, label]) =>
                    `${label} p50 ${timings[key]!.p50Ms} ms, p90 ${timings[key]!.p90Ms} ms`,
                )
                .join(" · ")}
              control={<Badge variant="outline">{timings.total!.count} turns</Badge>}
            />
          ) : null}

          <SettingsRow
            title="Speed Mode"
            description="Ultra Fast mode requests fast tier when supported; sustained throughput on real visual loops is still unverified."
            control={
              <select
                aria-label="Persi Jarvis speed mode"
                className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                disabled={busy}
                value={config.speedMode}
                onChange={(e) =>
                  void patchConfig({ speedMode: e.target.value as Jarvis2SpeedMode })
                }
              >
                <option value="balanced">Balanced (Verified)</option>
                <option value="ultra-fast">Ultra Fast (Unverified)</option>
              </select>
            }
          />

          <SettingsRow
            title="Speech Input (Replaceable)"
            description={JARVIS2_SPEECH_INPUT_CATALOG[config.speechInput].notes}
            control={
              <select
                aria-label="Persi Jarvis speech input"
                className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                disabled={busy}
                value={config.speechInput}
                onChange={(e) =>
                  void patchConfig({ speechInput: e.target.value as Jarvis2SpeechInputId })
                }
              >
                {(Object.keys(JARVIS2_SPEECH_INPUT_CATALOG) as Jarvis2SpeechInputId[]).map((id) => {
                  const item = JARVIS2_SPEECH_INPUT_CATALOG[id];
                  return (
                    <option key={id} value={id}>
                      {item.label} ({capabilityLabel(item.status)})
                    </option>
                  );
                })}
              </select>
            }
          />

          {speechInputSlot !== null ? (
            <Jarvis2KeyRow
              title="Speech Input API Key"
              description={`Stored only in isolated slot ${speechInputSlot}. Zero silent fallback to other providers.`}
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
            title="Text Parser (Replaceable)"
            description={JARVIS2_TEXT_PARSER_CATALOG[config.textParser].notes}
            control={
              <select
                aria-label="Persi Jarvis text parser"
                className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                disabled={busy}
                value={config.textParser}
                onChange={(e) =>
                  void patchConfig({ textParser: e.target.value as Jarvis2TextParserId })
                }
              >
                {(Object.keys(JARVIS2_TEXT_PARSER_CATALOG) as Jarvis2TextParserId[]).map((id) => {
                  const item = JARVIS2_TEXT_PARSER_CATALOG[id];
                  return (
                    <option key={id} value={id}>
                      {item.label} ({capabilityLabel(item.status)})
                    </option>
                  );
                })}
              </select>
            }
          />

          <SettingsRow
            title="Output Voice (Replaceable)"
            description={JARVIS2_VOICE_OUTPUT_CATALOG[config.voiceOutput].notes}
            control={
              <select
                aria-label="Persi Jarvis output voice"
                className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                disabled={busy}
                value={config.voiceOutput}
                onChange={(e) =>
                  void patchConfig({ voiceOutput: e.target.value as Jarvis2VoiceOutputId })
                }
              >
                {(Object.keys(JARVIS2_VOICE_OUTPUT_CATALOG) as Jarvis2VoiceOutputId[]).map((id) => {
                  const item = JARVIS2_VOICE_OUTPUT_CATALOG[id];
                  return (
                    <option key={id} value={id}>
                      {item.label} ({capabilityLabel(item.status)})
                    </option>
                  );
                })}
              </select>
            }
          />

          {voiceOutputSlot !== null ? (
            <Jarvis2KeyRow
              title="Output Voice API Key"
              description={`Stored only in isolated slot ${voiceOutputSlot}. Zero silent fallback to other providers.`}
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

          <SettingsRow
            title="Mac Permissions (Read-Only Check)"
            description="Screenshots run only on demand, never continuously. Checking permissions never opens macOS prompts; Start with Mic asks macOS only when Microphone or Speech is not yet determined."
            status={
              permissions ? (
                <div className="space-y-2 pt-1">
                  <div className="flex flex-wrap gap-1.5">
                    <Badge size="sm" variant={permissionBadgeVariant(permissions.accessibility)}>
                      Accessibility: {permissions.accessibility}
                    </Badge>
                    <Badge size="sm" variant={permissionBadgeVariant(permissions.screenRecording)}>
                      Screen: {permissions.screenRecording}
                    </Badge>
                    <Badge size="sm" variant={permissionBadgeVariant(permissions.microphone)}>
                      Mic: {permissions.microphone}
                    </Badge>
                    <Badge size="sm" variant={permissionBadgeVariant(permissions.speechRecognition)}>
                      Speech: {permissions.speechRecognition}
                    </Badge>
                  </div>
                  {permissions.microphone === "denied" || permissions.speechRecognition === "denied" ? (
                    <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                      <span>
                        Voice permission denied in macOS. Allow Persi in System Settings, then click
                        Refresh; text-turn mode stays available.
                      </span>
                      {permissions.microphone === "denied" ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => void handleOpenPermissionSettings("microphone")}
                        >
                          Open Microphone Settings
                        </Button>
                      ) : null}
                      {permissions.speechRecognition === "denied" ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => void handleOpenPermissionSettings("speech-recognition")}
                        >
                          Open Speech Settings
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                  {permissions.microphone === "restricted" ||
                  permissions.speechRecognition === "restricted" ? (
                    <div className="text-2xs text-muted-foreground">
                      Voice permission is restricted by macOS policy on this Mac; text-turn mode
                      stays available.
                    </div>
                  ) : null}
                </div>
              ) : (
                "Checking macOS permissions..."
              )
            }
            control={
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void loadAll()}>
                Refresh
              </Button>
            }
          />

          <SettingsRow
            title="Talk Shortcut"
            description={
              talkShortcut
                ? `${talkShortcut.accelerator} (${talkShortcutSourceLabel(talkShortcut.source)}). Press it anywhere to start or stop listening; the File menu has Talk to Persi Jarvis and Type a request too. Changing it here never changes Persi Jarvis.`
                : "Press it anywhere to start or stop listening; the File menu has Talk to Persi Jarvis and Type a request too."
            }
            status={
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <Badge
                  size="sm"
                  variant={talkShortcutStateBadge(status?.talkShortcut?.state).variant}
                >
                  {talkShortcutStateBadge(status?.talkShortcut?.state).label}
                </Badge>
                {status?.talkShortcut?.message ? (
                  <span className="text-2xs text-muted-foreground">
                    {status.talkShortcut.message} The File menu and this page still work.
                  </span>
                ) : null}
              </span>
            }
            control={
              <div className="flex items-center gap-1.5">
                <Input
                  size="sm"
                  aria-label="Persi Jarvis talk shortcut"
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
                  Save
                </Button>
                {talkShortcut?.source === "jarvis2" ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void patchConfig({ talkShortcut: null })}
                  >
                    Reset
                  </Button>
                ) : null}
              </div>
            }
          />

          <SettingsRow
            title="Live Preview Session"
            description="Esc twice, moving the mouse, or clicking Stop halts immediately. Actions cancel automatically if the screen changes."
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
                      Start Preview
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void handleStart(true)}
                    >
                      Start with Mic
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant="destructive" onClick={() => void handleStop()}>
                    Stop Persi Jarvis
                  </Button>
                )}
              </div>
            }
          />

          {pendingApproval ? (
            <div
              role="alert"
              className="mx-3 mb-2 rounded-lg border border-warning/50 bg-warning/10 p-3 text-xs sm:mx-4"
            >
              <div className="max-h-40 overflow-y-auto whitespace-pre-wrap break-all font-medium text-foreground">
                Physical Click Required: {pendingApproval.summary}
              </div>
              <div className="mt-1 text-muted-foreground">
                {pendingApproval.reason} Click Approve on the floating Persi Jarvis HUD panel at the top
                of the screen so the active app keeps focus. Voice approval is disabled for
                irreversible actions.
              </div>
              <div className="mt-2 flex items-center gap-2">
                <Button size="sm" variant="outline" onClick={() => void handleApproval(false)}>
                  Cancel Action
                </Button>
              </div>
            </div>
          ) : null}

          <SettingsRow
            title="Run One Preview Command"
            description='Try an instant command like "Open Calculator" or a visual turn on the active window.'
            control={
              <div className="flex w-full items-center gap-1.5">
                <Input
                  size="sm"
                  aria-label="Persi Jarvis command input"
                  placeholder="Open Calculator"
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
                  Run
                </Button>
              </div>
            }
          />

          {turnRefusal ? (
            <div
              role="status"
              data-jarvis2-refusal=""
              className="mx-3 mb-2 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-xs text-foreground sm:mx-4"
            >
              {turnRefusal}
            </div>
          ) : null}

          {events.length > 0 ? (
            <div className="mx-3 mb-3 rounded-lg border border-border/60 bg-muted/20 p-2.5 text-xs sm:mx-4">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="font-medium text-foreground">Visible Activity Stream</span>
                <Button size="xs" variant="outline" onClick={() => setEvents([])}>
                  Clear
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
        </>
      ) : null}
    </SettingsSection>
  );
}
