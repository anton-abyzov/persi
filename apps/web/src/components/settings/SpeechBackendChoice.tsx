import { LIVE_AGENT_NAME } from "@specweave-studio/shared/liveAgent/names";
import { DownloadIcon } from "lucide-react";
import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { EnvironmentId, SpeechModelStatus } from "@specweave-studio/contracts";
import {
  LIVE_AGENT_CLOUD_SPEECH,
  LIVE_AGENT_LIVE_VOICE,
  LIVE_AGENT_LIVE_VOICE_BACKEND,
  LIVE_AGENT_LOCAL_SPEECH_BACKEND,
  LIVE_AGENT_PLAN_VOICE,
  LIVE_AGENT_PLAN_VOICE_BACKEND,
  liveModelOf,
  speechBackendOf,
  type LiveAgentConfig,
  type LiveAgentConfigPatch,
  type LiveAgentPlatform,
  type LiveAgentSpeechBackend,
} from "@specweave-studio/shared/liveAgent/protocol";
import {
  parsePlanVoiceCheck,
  type LiveAgentPlanVoiceCheck,
  LIVE_AGENT_PLAN_VOICE_CHECK_STEPS,
  type LiveAgentPlanVoiceCheckStep,
} from "@specweave-studio/shared/liveAgent/voiceSession";

import { requestConfirmDialog } from "../../confirmDialog";
import { useTx } from "../../i18n";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { Button } from "../ui/button";
import {
  LIVE_MODEL_OPTIONS,
  LIVE_VOICE_DETAIL,
  LIVE_VOICE_LABEL,
  LIVE_VOICE_QUIET,
  liveVoiceBilling,
  liveVoiceFallback,
  liveVoiceMinimum,
  OPENAI_SPEECH_DETAIL,
  OPENAI_SPEECH_LABEL,
  PLAN_VOICE_DETAIL,
  PLAN_VOICE_LABEL,
  hasSpeechKey,
  planVoiceBilling,
  planVoiceFallback,
  planVoiceTested,
  speechBilling,
  speechKeySource,
  usesSpeechKey,
} from "./jarvisSpeech";
import { forPlatform, platformTx, type HandsBridge } from "./liveAgentBridge";
import { ChoiceRow, KeyRow } from "./LiveAgentSettings";
import {
  LocalSpeechSeam,
  retryLocalSpeech,
  useHostSpeechModel,
  type LocalSpeechModel,
  type SpeechRecommendation,
} from "./LocalSpeechModel";
import { SettingsRow } from "./settingsLayout";
import { SpeechKeyWhy } from "./SpeechKeyWhy";
import { RecommendedBadge, speechModelSize } from "./SpeechModelList";

type Tx = (phrase: string, values?: Record<string, string>) => string;

const ON_THIS_MAC = {
  label: "On this Mac",
  hint: "Apple speech recognition. Your audio never leaves this Mac.",
};

const BACKENDS: ReadonlyArray<{
  readonly value: LiveAgentSpeechBackend;
  readonly label: string;
  readonly hint: string;
}> = [
  { value: "apple", ...ON_THIS_MAC },
  {
    value: "openai-realtime",
    label: OPENAI_SPEECH_LABEL,
    hint: OPENAI_SPEECH_DETAIL,
  },
];

const LIVE_VOICE = {
  value: LIVE_AGENT_LIVE_VOICE_BACKEND,
  label: LIVE_VOICE_LABEL,
  hint: LIVE_VOICE_DETAIL,
} as const;

const PLAN_VOICE = {
  value: LIVE_AGENT_PLAN_VOICE_BACKEND,
  label: PLAN_VOICE_LABEL,
  hint: PLAN_VOICE_DETAIL,
} as const;

/** The ChatGPT voice check as Settings sees it. */
export type PlanVoiceCheckView =
  /** This desktop build has no check, so the choice cannot be made. */
  | { readonly kind: "unsupported" }
  | { readonly kind: "reading" }
  | {
      readonly kind: "checking";
      readonly last: LiveAgentPlanVoiceCheck | null;
      /** The step the running check is on, once the desktop named one. */
      readonly step?: LiveAgentPlanVoiceCheckStep;
    }
  | { readonly kind: "read"; readonly check: LiveAgentPlanVoiceCheck }
  /** The answer could not be read. Nothing is selectable until one is. */
  | { readonly kind: "failed" };

/**
 * Reads the last ChatGPT voice check once `wanted` turns on. A new check runs only from `check`,
 * a click, because it uses some of the plan's voice allowance. Only the latest answer shows.
 */
export function usePlanVoiceCheck(bridge: HandsBridge, wanted: boolean) {
  const supported = typeof bridge.planVoiceCheck === "function";
  const [view, setView] = useState<PlanVoiceCheckView>(
    supported ? { kind: "reading" } : { kind: "unsupported" },
  );
  const ticket = useRef(0);
  const run = useCallback(
    async (go: boolean) => {
      const ask = bridge.planVoiceCheck;
      if (!ask) return;
      const mine = ++ticket.current;
      setView((previous) =>
        go
          ? {
              kind: "checking",
              last:
                previous.kind === "read"
                  ? previous.check
                  : previous.kind === "checking"
                    ? previous.last
                    : null,
            }
          : { kind: "reading" },
      );
      // Each step the desktop names shows while this check is the latest one.
      const onStep = (step: string) => {
        if (ticket.current !== mine) return;
        const known = LIVE_AGENT_PLAN_VOICE_CHECK_STEPS.find((name) => name === step);
        if (known !== undefined)
          setView((previous) =>
            previous.kind === "checking" ? { ...previous, step: known } : previous,
          );
      };
      try {
        const result = go ? await ask(true, onStep) : await ask(false);
        if (ticket.current !== mine) return;
        const check = result.ok ? parsePlanVoiceCheck(result.value) : null;
        setView(check ? { kind: "read", check } : { kind: "failed" });
      } catch {
        if (ticket.current === mine) setView({ kind: "failed" });
      }
    },
    [bridge],
  );
  const started = useRef(false);
  useEffect(() => {
    if (!wanted || !supported || started.current) return;
    started.current = true;
    void run(false);
  }, [wanted, supported, run]);
  useEffect(
    () => () => {
      ticket.current++;
    },
    [],
  );
  const check = useCallback(() => void run(true), [run]);
  return { view, check } as const;
}

/** The check result shown now: the one read, or the last one while a new check runs. */
const shownCheck = (view: PlanVoiceCheckView | undefined): LiveAgentPlanVoiceCheck | null =>
  view?.kind === "read" ? view.check : view?.kind === "checking" ? view.last : null;

/** Whether ChatGPT voice can be chosen: only after the check passed for this Mac as it is now. */
export const planVoiceSelectable = (view: PlanVoiceCheckView | undefined) =>
  shownCheck(view)?.state === "passed";

/** One plain line on where the check stands. Never a reason code. */
export function planVoiceCheckNote(view: PlanVoiceCheckView | undefined, tx: Tx): string {
  if (view === undefined || view.kind === "unsupported")
    return tx(
      "This version of the Persi app cannot check ChatGPT voice yet, so it cannot be chosen.",
    );
  if (view.kind === "reading") return tx("Reading the ChatGPT voice check…");
  if (view.kind === "checking")
    switch (view.step) {
      case "starting":
        return tx("Checking ChatGPT voice: starting Codex…");
      case "connecting":
        return tx("Checking ChatGPT voice: connecting…");
      case "listening":
        return tx("Checking ChatGPT voice: playing a test sentence…");
      case "stopping":
        return tx("Checking ChatGPT voice: stopping…");
      default:
        return tx("Checking ChatGPT voice. This takes about 20 seconds…");
    }
  if (view.kind === "failed") return tx("Persi could not read the ChatGPT voice check. Try again.");
  const { state, version } = view.check;
  switch (state) {
    case "passed":
      return version
        ? tx("ChatGPT voice passed its check on this Mac with Codex {version}.", { version })
        : tx("ChatGPT voice passed its check on this Mac.");
    case "needed":
      return tx(
        "Check ChatGPT voice before you use it. The check uses a little of your plan's voice allowance and no microphone.",
      );
    case "failed":
      return planVoiceFailureNote(view.check.failure, tx);
    case "codex_missing":
      return tx(
        "ChatGPT voice needs the Codex CLI on this Mac. Install it in Settings > Providers > Codex, then check again.",
      );
    case "signed_out":
      return tx(
        "Codex is not signed in. Run codex login in Terminal, choose Sign in with ChatGPT, then check again.",
      );
    case "not_chatgpt":
      return tx(
        "Codex is not signed in with ChatGPT. Run codex login in Terminal, choose Sign in with ChatGPT, then check again.",
      );
    case "untested_version":
      return version
        ? tx("Codex {version} was not checked with ChatGPT voice, so it is off.", { version })
        : tx("This Codex version was not checked with ChatGPT voice, so it is off.");
    case "not_isolated":
      return tx(
        "ChatGPT voice is off. Persi turns off your Codex MCP servers for voice, but one would still start, your Codex config.toml changes its realtime settings, or a .env file in the Codex home folder could add an API key. Rename any MCP server whose name has a character other than letters, digits, hyphens and underscores, such as a dot. Remove those realtime settings or the .env file, then check again.",
      );
  }
}

/** Why the last check did not pass, in plain words, and what the person can do. */
function planVoiceFailureNote(failure: LiveAgentPlanVoiceCheck["failure"], tx: Tx): string {
  switch (failure) {
    case "start":
      return tx(
        "The last check did not pass: Codex did not start ChatGPT voice, so it is off. You can check again.",
      );
    case "credits":
      return tx(
        "The check stopped: your ChatGPT plan could charge credits for voice, so ChatGPT voice is off.",
      );
    case "limit_reached":
      return tx(
        "The check stopped: your ChatGPT plan's voice limit is reached. Check again after it resets.",
      );
    case "connect":
      return tx(
        "The last check did not pass: the voice connection did not open on this Mac. Check your network, then check again.",
      );
    case "not_heard":
      return tx(
        "The last check did not pass: ChatGPT voice did not hear the test sentence as it was said. You can check again.",
      );
    case "handoff":
      return tx(
        "The last check did not pass: Codex took the test sentence as a task and did not stop at once, so ChatGPT voice is off.",
      );
    case "stop":
      return tx(
        "The last check did not pass: ChatGPT voice or Codex did not stop cleanly, so it is off. You can check again.",
      );
    default:
      return tx("The last check did not pass, so ChatGPT voice is off. You can check again.");
  }
}

type SpeechBackendChoiceProps = {
  readonly config: LiveAgentConfig;
  readonly busy: boolean;
  readonly save: (patch: LiveAgentConfigPatch) => Promise<boolean>;
  readonly cloud?: boolean;
  /** Whether this build offers GPT-Live voice; tests set it so they do not depend on the build. */
  readonly live?: boolean;
  /** Whether this build offers ChatGPT voice; tests set it so they do not depend on the build. */
  readonly plan?: boolean;
  /** The ChatGPT voice check (`usePlanVoiceCheck`). Without it the choice cannot be made. */
  readonly planCheck?: { readonly view: PlanVoiceCheckView; readonly check: () => void };
  /**
   * More options after "On this Mac", such as the local model where it can work. Each `below`
   * shows under the choice, outside the radio labels. `recommendation` marks this option, which
   * then comes first, or "On this Mac".
   */
  readonly extra?: ReadonlyArray<{
    readonly value: string;
    readonly label: string;
    readonly hint: string;
    readonly disabled?: boolean;
    readonly below?: ReactNode;
    readonly recommendation?: SpeechRecommendation | null;
  }>;
  /**
   * The helper's platform. Absent or "macos" renders the Mac row exactly as before; "windows"
   * renders the PC form, where the local model is the on-device default.
   */
  readonly platform?: LiveAgentPlatform;
  /**
   * Windows only: the local model as the host's speech model service reports it. When absent the
   * row reads it from the primary environment itself (or from `LocalSpeechSeam` in tests).
   */
  readonly localModel?: LocalSpeechModel | null;
};

/**
 * Speech to text: Apple's recognizer on this Mac, OpenAI's real-time transcription, or GPT-Live
 * voice, each only by an explicit choice. With every other choice off in this build there is
 * nothing to choose, so the row only states where speech runs. On Windows (`platform`) the
 * local model takes the place of Apple's recognizer and is the default.
 */
export function SpeechBackendChoice(props: SpeechBackendChoiceProps) {
  return props.platform === "windows" ? (
    <PcSpeechChoice {...props} />
  ) : (
    <MacSpeechChoice {...props} />
  );
}

function MacSpeechChoice(props: SpeechBackendChoiceProps) {
  const tx = useTx();
  const cloud = props.cloud ?? LIVE_AGENT_CLOUD_SPEECH;
  const live = props.live ?? LIVE_AGENT_LIVE_VOICE;
  const plan = props.plan ?? LIVE_AGENT_PLAN_VOICE;
  const extra = props.extra ?? [];
  const title = tx("Speech to text");
  if (!cloud && !live && !plan && extra.length === 0)
    return (
      <SettingsRow
        id="live-agent-speech"
        title={title}
        literal
        description={tx(ON_THIS_MAC.hint)}
        control={<span className="text-sm font-medium">{tx(ON_THIS_MAC.label)}</span>}
      />
    );
  const saved: string = speechBackendOf(props.config, cloud, extra.length > 0, live, plan);
  const checkView = props.planCheck?.view;
  const planReady = plan && planVoiceSelectable(checkView);
  // A saved option that cannot run now (the local model is missing) is not what runs: Apple's
  // recognizer is, and the option's `below` says why. A saved ChatGPT voice stays shown as
  // chosen even when its check no longer covers this Mac: nothing falls back to this Mac for
  // that, so the row never claims the audio stays here. Its note says how to stop it.
  const backend = extra.some((option) => option.value === saved && option.disabled === true)
    ? "apple"
    : saved;
  const openai = backend === "openai-realtime";
  const talking = backend === LIVE_AGENT_LIVE_VOICE_BACKEND;
  const planTalking = backend === LIVE_AGENT_PLAN_VOICE_BACKEND;
  const keyed = cloud || live;
  const [apple, ...others] = BACKENDS;
  const advice = extra.find((option) => option.recommendation)?.recommendation ?? null;
  const recommended = <Option extends { readonly hint: string }>(option: Option, marked: boolean) =>
    marked && advice
      ? { ...option, hint: `${tx(option.hint)} ${advice.why}`, badge: <RecommendedBadge /> }
      : option;
  const onMac = [
    recommended(apple!, advice?.local === false),
    ...extra.map(({ below: _below, recommendation, ...option }) =>
      recommended(option, recommendation?.local === true),
    ),
  ];
  const options = [
    ...(advice?.local ? onMac.toReversed() : onMac),
    ...(cloud ? others : []),
    ...(live ? [LIVE_VOICE] : []),
    // Shown only while this build offers it; chosen only after its check passed on this Mac.
    ...(plan ? [planReady ? PLAN_VOICE : { ...PLAN_VOICE, disabled: true }] : []),
  ];
  const checking = checkView?.kind === "checking" || checkView?.kind === "reading";
  const lastCheck = shownCheck(checkView);
  const model = liveModelOf(props.config);
  return (
    <>
      <ChoiceRow
        id="live-agent-speech"
        title={title}
        description={
          live
            ? tx("Choose how {name} hears you. Your model stays the same.", {
                name: LIVE_AGENT_NAME,
              })
            : tx("Choose how {name} hears you. Your model and spoken replies stay the same.", {
                name: LIVE_AGENT_NAME,
              })
        }
        value={backend}
        options={options.map((option) => ({
          ...option,
          label: tx(option.label),
          hint:
            option.value === "openai-realtime"
              ? [tx(option.hint), speechBilling(tx)].join(" ")
              : option.value === LIVE_AGENT_LIVE_VOICE_BACKEND
                ? [tx(option.hint), liveVoiceBilling(tx)].join(" ")
                : option.value === LIVE_AGENT_PLAN_VOICE_BACKEND
                  ? [tx(option.hint), planVoiceBilling(tx)].join(" ")
                  : tx(option.hint),
        }))}
        disabled={props.busy}
        onChange={(speechBackend) => void props.save({ speechBackend })}
      />
      {extra.map((option) =>
        option.below ? (
          <div key={option.value} data-speech-option={option.value} className="px-3 pb-3 sm:px-4">
            {option.below}
          </div>
        ) : null,
      )}
      {plan ? (
        <div
          data-speech-option={LIVE_AGENT_PLAN_VOICE_BACKEND}
          className="max-w-xl space-y-1 px-3 pb-3 text-xs leading-normal text-muted-foreground sm:px-4"
        >
          <p>{planVoiceTested(tx)}</p>
          <p role="status">{planVoiceCheckNote(checkView, tx)}</p>
          {planTalking && !planReady ? (
            <p className="text-warning-foreground">
              {tx(
                "ChatGPT voice is still chosen, but its check has not passed on this Mac as it is now. Check again, or choose On this Mac.",
              )}
            </p>
          ) : null}
          {planTalking ? <p>{planVoiceFallback(tx)}</p> : null}
          {planTalking && !props.config.speak ? (
            <p>{tx("Speak replies is off, so replies show as text.")}</p>
          ) : null}
          {props.planCheck && checkView?.kind !== "unsupported" ? (
            <Button
              size="xs"
              variant="outline"
              disabled={props.busy || checking}
              onClick={props.planCheck.check}
            >
              {lastCheck !== null && lastCheck.state !== "needed"
                ? tx("Check again")
                : tx("Check ChatGPT voice")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {talking ? (
        // The model is saved alone: it keeps the recipient, the audio and the price, so it never
        // asks for consent again.
        <ChoiceRow
          id="live-agent-live-model"
          title={tx("GPT-Live model")}
          description={tx("Both cost the same. You can change it at any time.")}
          value={model}
          options={LIVE_MODEL_OPTIONS.map((option) => ({
            ...option,
            label: tx(option.label),
            hint: tx(option.hint),
          }))}
          disabled={props.busy}
          onChange={(liveModel) => void props.save({ liveModel })}
        />
      ) : null}
      {/* A saved key stays visible and removable after switching back to this Mac. */}
      {keyed && (usesSpeechKey(backend) || props.config.hasSpeechKey === true) ? (
        <KeyRow
          id="live-agent-speech-key"
          title={tx("OpenAI API key for speech")}
          description={tx(
            "Kept in this Mac's secret store and sent only to OpenAI for speech. It is never shown again.",
          )}
          hasKey={props.config.hasSpeechKey === true}
          emptyLabel={hasSpeechKey(props.config) ? tx("No separate key saved") : undefined}
          disabled={props.busy}
          onSave={(speechApiKey) => props.save({ speechApiKey })}
        />
      ) : null}
      {openai || talking ? (
        <div
          data-speech-notes
          className="max-w-xl space-y-1 px-3 pb-3 text-xs leading-normal text-muted-foreground sm:px-4"
        >
          {talking && !props.config.speak ? (
            // Offered here, where GPT-Live was chosen, and changed only by this click.
            <p data-speak-offer className="flex flex-wrap items-center gap-2">
              <span>{tx(LIVE_VOICE_QUIET)}</span>
              <Button
                size="xs"
                variant="outline"
                disabled={props.busy}
                onClick={() => void props.save({ speak: true })}
              >
                {tx("Turn on Speak replies")}
              </Button>
            </p>
          ) : null}
          <p>
            {talking && !props.config.speak && hasSpeechKey(props.config)
              ? tx("With Speak replies on: {details}", {
                  details: speechKeySource(props.config, tx),
                })
              : speechKeySource(props.config, tx)}
          </p>
          {openai ? <SpeechKeyWhy config={props.config} /> : null}
          {talking ? <p>{liveVoiceMinimum(tx)}</p> : null}
          <p>
            {talking
              ? liveVoiceFallback(tx)
              : tx(
                  "When OpenAI cannot transcribe a request, {name} uses speech recognition on this Mac for that request and shows a note.",
                  { name: LIVE_AGENT_NAME },
                )}
          </p>
        </div>
      ) : keyed && props.config.hasSpeechKey === true ? (
        <p className="max-w-xl px-3 pb-3 text-xs leading-normal text-muted-foreground sm:px-4">
          {planTalking
            ? tx(
                "Not used now: ChatGPT voice uses your ChatGPT plan, not this OpenAI API key. Remove it if you no longer need it.",
              )
            : tx("Not used now: speech runs on this Mac. Remove it if you no longer need it.")}
        </p>
      ) : null}
    </>
  );
}

// Windows ---------------------------------------------------------------------------------------

/**
 * Speech to text on a PC. Windows has no recognizer the app can use, so the on-device choice is
 * the local model, run by the helper, and it is the default; OpenAI's real-time transcription is
 * the only other choice. GPT-Live voice and ChatGPT voice are not offered on a PC in this pass,
 * whatever `live` and `plan` say.
 */
function PcSpeechChoice(props: SpeechBackendChoiceProps) {
  const seam = useContext(LocalSpeechSeam);
  const given = props.localModel !== undefined ? props.localModel : seam?.model;
  if (given !== undefined) return <PcSpeechRows {...props} model={given} />;
  return <PcHostModel {...props} />;
}

/** Reads the model from the primary environment's speech model service. */
function PcHostModel(props: SpeechBackendChoiceProps) {
  const environmentId = usePrimaryEnvironmentId();
  if (environmentId === null) return <PcSpeechRows {...props} model={null} />;
  return <PcHostRead key={environmentId} environmentId={environmentId} {...props} />;
}

function PcHostRead({
  environmentId,
  ...props
}: SpeechBackendChoiceProps & { readonly environmentId: EnvironmentId }) {
  return <PcSpeechRows {...props} model={useHostSpeechModel(environmentId)} />;
}

const PC_LOCAL_LABEL = "On this Mac (local model)";
const PC_LOCAL_HINT = "NVIDIA Parakeet, run by the app. Your audio never leaves this Mac.";

/** The local model can hear now. Unknown (no read yet) is not ready. */
const modelReady = (model: LocalSpeechModel | null) => model?.status?.state === "ready";

function PcSpeechRows(
  props: SpeechBackendChoiceProps & { readonly model: LocalSpeechModel | null },
) {
  const tx = useTx();
  // The Mac sentences with "PC" for "Mac", as the rest of the PC settings say it.
  const pc = platformTx(tx, "windows");
  const cloud = props.cloud ?? LIVE_AGENT_CLOUD_SPEECH;
  const backend = speechBackendOf(props.config, cloud, true, false, false, "windows");
  const openai = backend === "openai-realtime";
  const status = props.model?.status ?? null;
  const total = status && status.totalBytes > 0 ? speechModelSize(status.totalBytes) : null;
  const base = pc(PC_LOCAL_HINT);
  const localHint = modelReady(props.model)
    ? total
      ? `${base} ${tx("Uses {size}.", { size: total })}`
      : base
    : total
      ? `${base} ${tx("Needs a one-time {size} download.", { size: total })}`
      : `${base} ${tx("Needs a one-time download.")}`;
  const title = tx("Speech to text");
  const panel = props.model ? (
    <div data-speech-option={LIVE_AGENT_LOCAL_SPEECH_BACKEND} className="px-3 pb-3 sm:px-4">
      <PcModelPanel model={props.model} inUse={!openai} />
    </div>
  ) : null;
  if (!cloud)
    return (
      <>
        <SettingsRow
          id="live-agent-speech"
          title={title}
          literal
          description={localHint}
          control={<span className="text-sm font-medium">{pc(PC_LOCAL_LABEL)}</span>}
        />
        {panel}
      </>
    );
  const [, openaiOption] = BACKENDS;
  // The local model stays selectable while it downloads: it is the default, and the panel under
  // it says what it still needs.
  const options = [
    { value: LIVE_AGENT_LOCAL_SPEECH_BACKEND, label: pc(PC_LOCAL_LABEL), hint: localHint },
    {
      value: openaiOption!.value,
      label: tx(openaiOption!.label),
      hint: [tx(openaiOption!.hint), speechBilling(tx)].join(" "),
    },
  ];
  return (
    <>
      <ChoiceRow
        id="live-agent-speech"
        title={title}
        description={tx(
          "Choose how {name} hears you. Your model and spoken replies stay the same.",
          {
            name: LIVE_AGENT_NAME,
          },
        )}
        value={backend}
        options={options}
        disabled={props.busy}
        onChange={(speechBackend) => void props.save({ speechBackend })}
      />
      {panel}
      {usesSpeechKey(backend) || props.config.hasSpeechKey === true ? (
        <KeyRow
          id="live-agent-speech-key"
          title={tx("OpenAI API key for speech")}
          description={pc(
            "Kept in this Mac's secret store and sent only to OpenAI for speech. It is never shown again.",
          )}
          hasKey={props.config.hasSpeechKey === true}
          emptyLabel={hasSpeechKey(props.config) ? tx("No separate key saved") : undefined}
          disabled={props.busy}
          onSave={(speechApiKey) => props.save({ speechApiKey })}
        />
      ) : null}
      {openai ? (
        <div
          data-speech-notes
          className="max-w-xl space-y-1 px-3 pb-3 text-xs leading-normal text-muted-foreground sm:px-4"
        >
          <p>{speechKeySource(props.config, tx, "windows")}</p>
          <SpeechKeyWhy config={props.config} />
          <p>
            {/* A PC has no second recognizer to catch a request OpenAI missed. */}
            {tx(
              "When OpenAI cannot transcribe a request, {name} shows a note. Say it again or type it.",
              { name: LIVE_AGENT_NAME },
            )}
          </p>
        </div>
      ) : props.config.hasSpeechKey === true ? (
        <p className="max-w-xl px-3 pb-3 text-xs leading-normal text-muted-foreground sm:px-4">
          {pc("Not used now: speech runs on this Mac. Remove it if you no longer need it.")}
        </p>
      ) : null}
    </>
  );
}

const pcPercent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 0 });

const pcFraction = (status: SpeechModelStatus) =>
  status.totalBytes > 0 ? Math.min(1, status.receivedBytes / status.totalBytes) : 0;

/**
 * Under the PC option: the download state from the host's speech model service, with download,
 * progress, cancel, the last error and remove. Every sentence names this PC.
 */
function PcModelPanel(props: { readonly model: LocalSpeechModel; readonly inUse: boolean }) {
  const tx = useTx();
  const pc = platformTx(tx, "windows");
  const { model } = props;
  const status = model.status;
  const state = status?.state ?? null;
  const busy = model.pending;
  const noChange = model.canRead
    ? pc("Your access to this Mac does not include downloading the model.")
    : pc("Your access to this Mac does not include the local speech model.");
  const action = (label: string, onClick: () => void, icon = false) => (
    <Button size="sm" variant="outline" disabled={busy} onClick={onClick}>
      {icon && <DownloadIcon aria-hidden className="size-3.5" />}
      {label}
    </Button>
  );
  const remove = () => void confirmPcRemove(model, pc);
  // `unavailable`: the host's service does not offer the model on this PC (a CPU the Windows
  // helper is not built for, or a home that is no drive path). A PC it serves offers Download.
  const unavailable = state === "failed" && status?.error?.code === "unavailable";
  let body: ReactNode = null;
  if (status === null) {
    body = (
      <p className="text-muted-foreground">
        {!model.canRead
          ? noChange
          : model.failure === null
            ? pc("Checking this Mac for the model.")
            : null}
      </p>
    );
  } else if (state === "downloading") {
    const done = pcFraction(status);
    body = (
      <div className="flex flex-wrap items-center gap-3">
        <span
          role="progressbar"
          aria-label={tx("Downloading {name}", { name: "NVIDIA Parakeet" })}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(done * 100)}
          className="h-1 min-w-32 flex-1 overflow-hidden rounded-full bg-muted"
        >
          <span
            className="block h-full rounded-full bg-primary motion-safe:transition-[width] motion-safe:duration-300"
            style={{ width: `${done * 100}%` }}
          />
        </span>
        <span className="text-muted-foreground tabular-nums">
          {status.totalBytes > 0
            ? tx("{percent} of {size}", {
                percent: pcPercent.format(done),
                size: speechModelSize(status.totalBytes),
              })
            : pcPercent.format(done)}
        </span>
        {model.canChange && action(tx("Cancel"), model.cancel)}
      </div>
    );
  } else if (state === "verifying") {
    body = <p className="text-muted-foreground">{tx("Checking the download")}</p>;
  } else if (state === "failed") {
    // A retry cannot help where the model is not offered: the row says so instead of the
    // service's sentence.
    body = (
      <div className="grid gap-2">
        <p className="text-error-foreground">
          {unavailable
            ? tx("This PC cannot use the local speech model. You can still type your requests.")
            : forPlatform(status.error?.message ?? "", "windows")}
        </p>
        {model.canChange ? (
          <div className="flex flex-wrap gap-2">
            {!unavailable && action(tx("Try again"), () => retryLocalSpeech(model))}
            {status.receivedBytes > 0 && action(tx("Remove"), remove)}
          </div>
        ) : (
          <p className="text-muted-foreground">{noChange}</p>
        )}
      </div>
    );
  } else if (state === "absent") {
    const resumed =
      status.receivedBytes > 0
        ? status.totalBytes > 0
          ? tx("Stopped at {received} of {total}. Download continues from there.", {
              received: speechModelSize(status.receivedBytes),
              total: speechModelSize(status.totalBytes),
            })
          : tx("Download continues from where it stopped.")
        : null;
    body = (
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-muted-foreground">
          {resumed ??
            (status.totalBytes > 0
              ? tx("{size} download.", { size: speechModelSize(status.totalBytes) })
              : tx("Not downloaded yet."))}
        </span>
        {model.canChange ? (
          action(tx("Download"), model.download, true)
        ) : (
          <span className="text-muted-foreground">{noChange}</span>
        )}
      </div>
    );
  } else if (state === "ready" && !props.inUse && model.canChange) {
    body = (
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-muted-foreground">{pc("Downloaded to this Mac.")}</span>
        {action(tx("Remove"), remove)}
      </div>
    );
  }
  // Chosen but not on this PC yet: the helper cannot hear until it is, and typing still works. A
  // model this PC cannot use is never "downloaded" later, so that note is not shown.
  const waiting = props.inUse && (state === "absent" || (state === "failed" && !unavailable));
  if (!waiting && body === null && model.failure === null) return null;
  return (
    <div data-local-speech={state ?? "unknown"} className="grid gap-2 text-xs">
      {waiting ? (
        <p data-local-speech-missing className="text-warning-foreground">
          {tx(
            "{name} hears you on this PC once the local speech model is downloaded. Until then, type your requests.",
            { name: LIVE_AGENT_NAME },
          )}
        </p>
      ) : null}
      {model.failure !== null && (
        <p className="text-error-foreground">{forPlatform(model.failure, "windows")}</p>
      )}
      {body}
    </div>
  );
}

/** Removing frees the space; the model then needs the full download again. */
async function confirmPcRemove(model: LocalSpeechModel, pc: Tx): Promise<void> {
  const message = pc(
    "Remove the local speech model from this Mac? Using it again needs the full download.",
  );
  const confirmed =
    (await requestConfirmDialog(message, {
      variant: "destructive",
      confirmLabel: pc("Remove"),
    })) ?? window.confirm(message);
  if (confirmed) model.remove();
}
