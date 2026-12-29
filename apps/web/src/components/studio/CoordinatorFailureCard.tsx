import { useParams } from "@tanstack/react-router";
import { Check, Copy } from "lucide";
import { RotateCcwIcon, TriangleAlertIcon } from "lucide-react";

import { MorphIcon } from "~/components/MorphIcon";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";

import { useClientSettings } from "../../hooks/useSettings";
import {
  coordinatorFailureActions,
  coordinatorFailureResetAt,
  coordinatorFailureText,
  coordinatorFailureTitle,
  type CoordinatorFixAction,
} from "../../studio/coordinatorFailure";
import type { CoordinatorTurnFailure } from "../../studio/coordinatorTurnState";
import { requestProjectSettings } from "../../studio/projectSettingsRequests";
import { useNowUntil } from "../chat/UsageLimitRecoveryBanner";
import { Button } from "../ui/button";

/** The one-click fix for the coordinator's provider, and how it is going. */
export interface CoordinatorFix {
  readonly action: CoordinatorFixAction;
  readonly run: () => void;
  readonly pending: boolean;
  readonly error: string | null;
  /** The install finished and the provider can run now. */
  readonly done: boolean;
  /** This viewer may change providers on that machine. */
  readonly allowed: boolean;
}

/**
 * The fix button beside a coordinator error: install, sign in or open setup,
 * named for the machine. Shown with a failed run and with a refused send.
 */
export function CoordinatorFixButton({
  fix,
  variant = "default",
  doneText = "Installed. Retry to send it again.",
}: {
  readonly fix: CoordinatorFix;
  readonly variant?: "default" | "outline";
  /** What to say once the install finished. */
  readonly doneText?: string;
}) {
  if (fix.done)
    return (
      <span className="text-xs text-muted-foreground" role="status" data-coordinator-fix-done="">
        {doneText}
      </span>
    );
  const busyLabel = fix.action.kind === "install" ? "Installing…" : fix.action.label;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        variant={variant}
        size="sm"
        disabled={!fix.allowed || fix.pending}
        aria-busy={fix.pending}
        title={fix.allowed ? undefined : "You cannot change providers on that machine."}
        data-coordinator-fix={fix.action.kind}
        onClick={fix.run}
      >
        {fix.pending ? busyLabel : fix.action.label}
      </Button>
      {fix.error ? (
        <span className="text-xs text-destructive-foreground" role="alert">
          {fix.error}
        </span>
      ) : null}
    </span>
  );
}

/** Opens the settings of the project page this card is on, at its Project folder row. */
function RelinkProjectFolderButton() {
  const projectKey = useParams({
    strict: false,
    select: (params) => params.projectKey ?? null,
  });
  if (projectKey === null) return null;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-coordinator-relink=""
      onClick={() =>
        requestProjectSettings(projectKey, Date.now(), {
          tab: "environment",
          row: "project-folder",
        })
      }
    >
      Relink…
    </Button>
  );
}

/** "The coordinator did not answer.": why in one sentence, the fix, a retry, and the run's ID to copy. */
export function CoordinatorFailureCard({
  failure,
  machineLabel,
  profileLabel,
  onRetry,
  onSwitchModel,
  switchDisabled,
  retrying,
  retryDisabled,
  fix,
}: {
  readonly failure: CoordinatorTurnFailure;
  readonly machineLabel: string | null;
  /** The profile and model the failed run used, such as "Claude Code · Opus 5.5". */
  readonly profileLabel: string | null;
  readonly onRetry: () => void;
  readonly onSwitchModel?: (() => void) | undefined;
  readonly switchDisabled?: boolean;
  readonly retrying: boolean;
  readonly retryDisabled: boolean;
  readonly fix?: CoordinatorFix | null;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const resetAt = coordinatorFailureResetAt(failure);
  // Ticks while the reset is ahead, so "in 1d 9h" stays true.
  const nowMs = useNowUntil(resetAt ? Date.parse(resetAt) : Number.NaN);
  const actions = coordinatorFailureActions(failure, Boolean(onSwitchModel));
  const text = coordinatorFailureText({
    failure,
    machineLabel,
    profileLabel,
    nowMs,
    dates: { timestampFormat },
    canSwitchModel: Boolean(onSwitchModel),
  });
  const { copyToClipboard, isCopied } = useCopyToClipboard({ timeout: 1500, target: "run ID" });
  return (
    <div
      className="rounded-xl border border-destructive/25 bg-destructive/5 p-4 text-sm"
      role="alert"
      data-coordinator-failure=""
      data-coordinator-failure-class={failure.errorClass ?? undefined}
    >
      <div className="flex items-start gap-3">
        <TriangleAlertIcon
          className="mt-0.5 size-4 shrink-0 text-destructive-foreground"
          aria-hidden
        />
        <div className="min-w-0 flex-1 space-y-3">
          <div>
            <p className="font-medium" data-coordinator-failure-title="">
              {coordinatorFailureTitle(failure)}
            </p>
            <p
              className="mt-1 leading-relaxed text-muted-foreground"
              data-coordinator-failure-body=""
            >
              {text.body}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {fix ? <CoordinatorFixButton fix={fix} /> : null}
            {actions.retryLabel === null ? null : (
              <Button
                variant="outline"
                size="sm"
                disabled={retryDisabled || retrying || fix?.pending === true}
                aria-busy={retrying}
                onClick={onRetry}
              >
                <RotateCcwIcon aria-hidden />
                {retrying ? "Checking and retrying…" : actions.retryLabel}
              </Button>
            )}
            {actions.relink ? <RelinkProjectFolderButton /> : null}
            {actions.switchModel ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-switch-coordinator-model=""
                disabled={switchDisabled || retrying || fix?.pending === true}
                onClick={onSwitchModel}
              >
                Switch model
              </Button>
            ) : null}
          </div>
          <details className="text-muted-foreground">
            <summary className="w-fit cursor-pointer rounded-sm text-xs underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring">
              Error details
            </summary>
            {text.detail ? (
              <p
                className="mt-2 whitespace-pre-wrap break-words text-xs"
                data-coordinator-failure-detail=""
              >
                {text.detail}
              </p>
            ) : null}
            <Button
              variant="outline"
              size="xs"
              className="mt-2"
              title={failure.runId}
              aria-label="Copy run ID"
              data-coordinator-copy-run=""
              onClick={() => copyToClipboard(failure.runId, undefined)}
            >
              <MorphIcon className="size-3.5" icon={isCopied ? Check : Copy} />
              {isCopied ? "Copied" : "Copy run ID"}
            </Button>
          </details>
        </div>
      </div>
    </div>
  );
}
