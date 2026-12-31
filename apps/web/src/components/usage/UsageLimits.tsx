import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderConsumeResetCreditOutcome,
  ProviderConsumeResetCreditInput,
  ServerProvider,
  ServerProviderResetCredits,
  ServerProviderUsageWindow,
  UsageProviderKind,
} from "@specweave-studio/contracts";
import { blockingWindow, isLiveWindow, windowTitle } from "@specweave-studio/shared/usageWindows";
import {
  elapsedShare,
  formatDuration,
  formatResetsIn,
  type LimitPace,
  paceOf,
  remainingPercent,
} from "@specweave-studio/shared/usageLimits";
import { GaugeIcon, TrendingDownIcon, TrendingUpIcon } from "lucide-react";
import { Fragment, useRef, useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { blockedLabel, usageToneTextClassOfUsed } from "../../studio/usageIndicatorModel";
import { useEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PROVIDER_PRESENTATION } from "./usageProviders";
import { WindowLabel } from "./WindowLabel";

const PACE: Record<LimitPace, { readonly label: string; readonly icon: typeof GaugeIcon }> = {
  ahead: { label: "Ahead of pace: spending faster than the window elapses", icon: TrendingUpIcon },
  on: { label: "On pace with the window", icon: GaugeIcon },
  under: { label: "Under pace: headroom left for the rest of the window", icon: TrendingDownIcon },
};

/** The series colour the cost chart uses for this driver, so the two views read as one. */
export function barColor(
  driver: ServerProvider["driver"],
  openModelPreset?: string | null,
): string {
  // An open model on Claude Code is not Claude: DeepSeek keeps its blue, the rest stay neutral.
  if (driver === "claudeAgent" && openModelPreset)
    return openModelPreset === "deepseek"
      ? PROVIDER_PRESENTATION.deepseek.color
      : "var(--foreground)";
  const kind: UsageProviderKind | undefined =
    driver === "codex" ? "codex" : driver === "claudeAgent" ? "claude" : undefined;
  return kind ? PROVIDER_PRESENTATION[kind].color : "var(--foreground)";
}

/** Pace as a glyph with the words on hover. */
export function PaceIcon({ pace }: { readonly pace: LimitPace }) {
  const Icon = PACE[pace].icon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label={PACE[pace].label}
            className="inline-flex text-muted-foreground"
          />
        }
      >
        <Icon className="size-3.5" aria-hidden />
      </TooltipTrigger>
      <TooltipPopup side="top">{PACE[pace].label}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * One window as a full-width bar from the moment it opened to its reset.
 * The fill is the share of quota spent; the hairline is how far into the
 * window the clock is, which is also where even spending would have put the
 * fill. Hover for the exact figures and reset time.
 */
function WindowBar({
  color,
  window,
  now,
}: {
  readonly color: string;
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const remaining = remainingPercent(window);
  const elapsed = elapsedShare(window, now);
  // The fill is quota left, so the even-spending mark is the time left.
  const timeLeft = elapsed === null ? null : Math.round((1 - elapsed) * 100);
  const resetsIn = formatResetsIn(window, now);
  const resetsAt = window.resetsAt
    ? formatUpcomingTimestamp(window.resetsAt, timestampFormat, now)
    : null;
  const summary = `${windowTitle(window)}: ${remaining}% left${
    timeLeft === null ? "" : `, ${timeLeft}% of the window left`
  }${resetsIn ? `, ${resetsIn}` : ""}`;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            role="img"
            aria-label={summary}
            tabIndex={0}
            className="relative h-6 cursor-default rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          />
        }
      >
        <div className="absolute inset-x-0 inset-y-1.5 rounded-full bg-muted" />
        {remaining > 0 ? (
          <div
            className="absolute inset-y-1.5 left-0 rounded-full"
            style={{ width: `${remaining}%`, backgroundColor: color }}
          />
        ) : null}
        {timeLeft !== null ? (
          <span
            aria-hidden
            className="absolute inset-y-0.5 w-px -translate-x-1/2 bg-foreground/60"
            style={{ left: `${timeLeft}%` }}
          />
        ) : null}
      </TooltipTrigger>
      <TooltipPopup side="top">
        <div className="flex flex-col gap-0.5">
          <span className="text-foreground">
            {remaining}% left{timeLeft !== null ? ` · ${timeLeft}% of the window left` : ""}
          </span>
          {timeLeft !== null ? (
            <span className="text-muted-foreground">The line is where even spending would be.</span>
          ) : null}
          {resetsAt ? (
            <span className="text-muted-foreground">
              Resets {resetsAt}
              {resetsIn ? ` · ${resetsIn}` : ""}
            </span>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

/**
 * One account's windows as rows: label and percent, bar, pace and countdown.
 * Compact rows fit the composer panel with narrower columns.
 */
export function LimitWindows({
  driver,
  openModelPreset,
  windows,
  now,
  compact = false,
}: {
  readonly driver: ServerProvider["driver"];
  /** An open model on Claude Code draws its vendor's colour, not Claude's. */
  readonly openModelPreset?: string | null | undefined;
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  readonly now: number;
  readonly compact?: boolean;
}) {
  const color = barColor(driver, openModelPreset);
  return (
    <div
      className={
        compact
          ? // The label column is never narrower than a window's own name and its
            // percent; in a panel too narrow for all three, the reset time gives way.
            "grid grid-cols-[minmax(min-content,9rem)_minmax(1.5rem,1fr)_minmax(0,auto)] gap-x-3 gap-y-0.5"
          : "grid grid-cols-[11rem_minmax(0,1fr)_7rem] gap-x-4 gap-y-1"
      }
    >
      {windows.map((window) => {
        const pace = paceOf(window, now);
        const resetsIn = formatResetsIn(window, now);
        const blocker = blockingWindow(
          window,
          windows.filter((other) => isLiveWindow(other, now)),
          now,
        );
        if (blocker) {
          const at = blocker.resetsAt === undefined ? NaN : Date.parse(blocker.resetsAt);
          return (
            <Fragment key={window.id}>
              <span className="flex min-w-0 items-center gap-2 text-xs opacity-60">
                <WindowLabel title={windowTitle(window)} />
              </span>
              <div className="opacity-40">
                <WindowBar color={color} window={window} now={now} />
              </div>
              <span className="truncate text-xs text-muted-foreground">
                {blockedLabel(
                  { label: windowTitle(blocker), resetsAt: Number.isFinite(at) ? at : null },
                  now,
                )}
              </span>
            </Fragment>
          );
        }
        return (
          <Fragment key={window.id}>
            <span className="flex min-w-0 items-center gap-2 text-xs">
              <WindowLabel title={windowTitle(window)} />
              <span
                className={`ms-auto shrink-0 font-medium tabular-nums ${usageToneTextClassOfUsed(window.usedPercent)}`}
              >
                {window.usedPercent >= 100 ? "Limit reached" : `${remainingPercent(window)}% left`}
              </span>
            </span>
            <WindowBar color={color} window={window} now={now} />
            <span className="flex min-w-0 items-center gap-2 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
              {pace ? <PaceIcon pace={pace} /> : null}
              <span className="ms-auto min-w-0 truncate">{resetsIn ?? ""}</span>
            </span>
          </Fragment>
        );
      })}
    </div>
  );
}

const OUTCOME_TEXT: Record<ProviderConsumeResetCreditOutcome, string> = {
  reset: "Reset applied. Your windows have cleared.",
  nothingToReset: "Nothing to reset right now.",
  noCredit: "No reset credit left.",
  alreadyRedeemed: "That credit was already redeemed.",
};

/** Everything a redeem needs: where to send it and what to say afterwards. */
export function useResetCredit(
  environmentId: EnvironmentId,
  input: ProviderConsumeResetCreditInput,
) {
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const consume = useAtomCommand(serverEnvironment.consumeResetCredit, { reportFailure: false });
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ProviderConsumeResetCreditOutcome | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  // State is a render late, so a second click in the same moment is stopped here.
  const sending = useRef(false);

  const redeem = async () => {
    setConfirming(false);
    if (sending.current || !readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    sending.current = true;
    setBusy(true);
    setStatus(null);
    setOutcome(null);
    setWarning(null);
    const result = await consume({ environmentId, input }).finally(() => {
      sending.current = false;
    });
    setBusy(false);
    if (result._tag === "Success") {
      setOutcome(result.value.outcome);
      setWarning(result.value.warning ?? null);
      setStatus(result.value.warning ?? OUTCOME_TEXT[result.value.outcome]);
      return;
    }
    setStatus(
      "error" in result.cause && result.cause.error instanceof Error
        ? result.cause.error.message
        : "Could not use the reset credit.",
    );
  };

  return { canManageProviders, confirming, setConfirming, busy, status, outcome, warning, redeem };
}

/**
 * A redeem whose confirmation holds only for what was on show when it was
 * asked. When the target or the balance changes, or there is nothing on show
 * to spend, the confirmation is over: nothing is sent, and it does not come
 * back if the old target does.
 */
export function useConfirmedReset(
  environmentId: EnvironmentId,
  input: ProviderConsumeResetCreditInput,
  /** The balance on show; undefined while it is hidden. */
  credits: ServerProviderResetCredits | undefined,
  /** The next expiry, when the balance leaves it out. */
  hiddenExpiresAt?: string,
) {
  const { confirming, setConfirming, redeem, ...reset } = useResetCredit(environmentId, input);
  const [asked, setAsked] = useState<string | null>(null);
  const target = JSON.stringify([environmentId, input, credits, hiddenExpiresAt]);
  const open = confirming && asked === target && (credits?.availableCount ?? 0) > 0;
  if (confirming && !open) setConfirming(false);
  return {
    ...reset,
    confirming: open,
    ask: () => {
      if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
      setAsked(target);
      setConfirming(true);
    },
    cancel: () => setConfirming(false),
    // The closing dialog can still take a click, which confirms nothing.
    confirm: () => {
      if (open) void redeem();
    },
  };
}

/**
 * The confirm for a redeem. Redeeming spends a credit the provider granted the
 * user, so it never fires on a bare click. Mount it outside any popover that
 * holds the button: dialogs stack under popovers, and closing the popover
 * would unmount a dialog rendered inside it.
 */
export function ResetCreditDialog({
  reset,
}: {
  readonly reset: ReturnType<typeof useConfirmedReset>;
}) {
  return (
    <AlertDialog open={reset.confirming} onOpenChange={(open) => !open && reset.cancel()}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>Use a reset credit?</AlertDialogTitle>
          <AlertDialogDescription>
            This redeems one credit on your account and clears the current rate-limit windows. It
            cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <Button disabled={!reset.canManageProviders} onClick={reset.confirm}>
            Use credit
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** `2 reset credits banked · next expires in 27d 23h`, or the short form for a popover. */
export function resetCreditsSummary(
  credits: ServerProviderResetCredits,
  now: number,
  compact = false,
): string {
  const expiresIn = credits.nextExpiresAt
    ? formatDuration(Date.parse(credits.nextExpiresAt) - now)
    : null;
  if (credits.availableCount === 0) return "No reset credits banked";
  if (compact)
    return `${credits.availableCount} banked${expiresIn ? ` · expires in ${expiresIn}` : ""}`;
  return `${credits.availableCount} ${credits.availableCount === 1 ? "reset credit" : "reset credits"} banked${
    expiresIn ? ` · next expires in ${expiresIn}` : ""
  }`;
}

/** Banked reset credits with the redeem button and its confirm, self-contained. */
export function ResetCredits({
  environmentId,
  input,
  credits,
  now,
  banner,
}: {
  readonly environmentId: EnvironmentId;
  readonly input: ProviderConsumeResetCreditInput;
  readonly credits: ServerProviderResetCredits;
  readonly now: number;
  readonly banner?: { label: string; message: string | null };
}) {
  const showCredit = credits.availableCount > 0 && (!banner || banner.message !== null);
  const reset = useConfirmedReset(environmentId, input, showCredit ? credits : undefined);
  const { canManageProviders, busy, status } = reset;
  if (!showCredit && status === null && !busy) return null;
  return (
    <div
      role={banner ? "status" : undefined}
      className={
        banner
          ? "flex flex-wrap items-center gap-3 rounded-lg border border-warning/40 bg-warning/8 p-3 text-xs"
          : "flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
      }
    >
      {banner ? <span className="font-medium">{banner.label}</span> : null}
      {(!banner || banner.message) && (
        <span className="tabular-nums">
          {banner ? banner.message : resetCreditsSummary(credits, now)}
        </span>
      )}
      {showCredit ? (
        <Button
          size="xs"
          variant="outline"
          disabled={busy || !canManageProviders}
          onClick={reset.ask}
        >
          {busy ? "Using…" : "Use reset"}
        </Button>
      ) : null}
      {status ? <span className="text-foreground">{status}</span> : null}
      <ResetCreditDialog reset={reset} />
    </div>
  );
}
