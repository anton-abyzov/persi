import type {
  EnvironmentId,
  ProjectCopiesDiscoverResult,
  ProjectCopyCandidate,
  ProjectId,
} from "@specweave-studio/contracts";
import { Fragment, useState } from "react";

import { useTx } from "../../i18n";
import {
  machineSyncWords,
  type MachineSyncFact,
  type MachineSyncStatus,
} from "../../studio/machineRowState";
import {
  compareCopyWithSource,
  discoveryLimitNote,
  type ProjectCopiesUnavailableError,
} from "../../studio/projectCopiesState";
import { RemoteFolderBrowser } from "../studio/RemoteFolderBrowser";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";

const SYNC_TONE_CLASS: Record<MachineSyncFact["tone"], string> = {
  same: "border-success/40 text-success-foreground",
  differs: "border-border text-foreground",
  limited: "border-warning/40 bg-warning/10 text-warning-foreground",
  unknown: "border-border text-muted-foreground",
};

/** Breaks long paths only after a separator so narrow 390px layouts never clip or wrap mid-name. */
export function BreakablePath({
  path,
  className = "",
}: {
  readonly path: string;
  readonly className?: string;
}) {
  return (
    <span className={`break-words font-mono text-xs ${className}`}>
      {path.split("/").map((segment, index, segments) => (
        <Fragment key={index}>
          {segment}
          {index < segments.length - 1 && (
            <>
              /<wbr />
            </>
          )}
        </Fragment>
      ))}
    </span>
  );
}

/** Collapsible search bounds and checked roots for destination copy discovery (AC-01, AC-08). */
export function DiscoveryDetails(props: {
  readonly result: ProjectCopiesDiscoverResult;
  readonly busy?: boolean;
  readonly onRecheck?: () => void;
}) {
  const tx = useTx();
  const limit = discoveryLimitNote(props.result.limitedBy);
  return (
    <details
      className="rounded-lg border border-border/70 px-3 py-2 text-xs text-muted-foreground"
      data-slot="discovery-details"
    >
      <summary className="cursor-pointer select-none font-medium text-foreground">
        {tx("Details")}
      </summary>
      <div className="mt-2 space-y-2">
        {props.result.checkedRoots.length > 0 && (
          <div className="space-y-1">
            <p className="font-medium text-foreground">{tx("Checked folders")}</p>
            <ul className="space-y-0.5">
              {props.result.checkedRoots.map((root) => (
                <li key={root}>
                  <BreakablePath path={root} className="text-muted-foreground" />
                </li>
              ))}
            </ul>
          </div>
        )}
        <p
          className="text-muted-foreground"
          data-slot="discovery-timing"
          data-checked-at={props.result.checkedAt}
        >
          {props.result.complete
            ? tx("Checked in {ms} ms", { ms: props.result.readMs })
            : tx("Stopped after {ms} ms", { ms: props.result.readMs })}
        </p>
        {limit && (
          <p className="text-warning-foreground" data-slot="discovery-limit">
            {tx(limit.text, limit.values)}
          </p>
        )}
        {props.onRecheck && (
          <div>
            <Button
              size="xs"
              variant="outline"
              disabled={props.busy}
              onClick={props.onRecheck}
              data-slot="discovery-recheck"
            >
              {tx("Check again")}
            </Button>
          </div>
        )}
      </div>
    </details>
  );
}

export function ExistingProjectCheckingView(props: {
  readonly title: string;
  readonly destName: string;
  readonly onCancel: () => void;
}) {
  const tx = useTx();
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {tx("Checking {project} on {machine}", {
            project: props.title,
            machine: props.destName,
          })}
        </DialogTitle>
        <DialogDescription>
          {tx(
            "Looking for an existing checkout of this repository on {machine}. Nothing is copied or changed.",
            { machine: props.destName },
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div
          className="flex items-center gap-2.5 rounded-lg border px-3 py-3 text-sm text-muted-foreground"
          role="status"
          aria-live="polite"
          data-slot="existing-copy-checking"
        >
          <Spinner className="size-4 shrink-0" />
          <span>
            {tx("Checking {project} on {machine}", {
              project: props.title,
              machine: props.destName,
            })}
          </span>
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={props.onCancel}>
          {tx("Cancel")}
        </Button>
        <Button disabled>
          {tx("Use existing folder on {machine}", { machine: props.destName })}
        </Button>
      </DialogFooter>
    </>
  );
}

export function ExistingProjectComparingView(props: {
  readonly title: string;
  readonly destName: string;
  readonly onCancel: () => void;
}) {
  const tx = useTx();
  return (
    <>
      <DialogHeader>
        <DialogTitle>{tx("Comparing files on {machine}", { machine: props.destName })}</DialogTitle>
        <DialogDescription>
          {tx(
            "Scanning {project} to compare local files with {machine}. Nothing is copied or changed.",
            { project: props.title, machine: props.destName },
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div
          className="flex items-center gap-2.5 rounded-lg border px-3 py-3 text-sm text-muted-foreground"
          role="status"
          aria-live="polite"
          data-slot="existing-copy-comparing"
        >
          <Spinner className="size-4 shrink-0" />
          <span>{tx("Comparing files on {machine}", { machine: props.destName })}</span>
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={props.onCancel}>
          {tx("Cancel")}
        </Button>
      </DialogFooter>
    </>
  );
}

export function ExistingProjectUnavailableView(props: {
  readonly destName: string;
  readonly error: ProjectCopiesUnavailableError;
  readonly busy?: boolean;
  readonly onCopyWholeFolder?: () => void;
  readonly onRetry?: () => void;
  readonly onCancel: () => void;
}) {
  const tx = useTx();
  const detail =
    props.error.kind === "offline"
      ? tx("{machine} is not connected. Connect it, then try again.", {
          machine: props.destName,
        })
      : props.error.kind === "needs-update"
        ? tx("Update Persi on {machine} to check for existing folders.", {
            machine: props.destName,
          })
        : props.error.kind === "denied"
          ? props.error.message &&
            !props.error.message.startsWith("This window does not have permission")
            ? props.error.message
            : tx("This window does not have permission to inspect folders on {machine}.", {
                machine: props.destName,
              })
          : props.error.message && !props.error.message.startsWith("Could not check ")
            ? props.error.message
            : tx("Could not check {machine} for existing copies.", { machine: props.destName });
  return (
    <>
      <DialogHeader>
        <DialogTitle>{tx("Could not check {machine}", { machine: props.destName })}</DialogTitle>
        <DialogDescription>
          {tx(
            "Existing folders on {machine} could not be checked right now. Nothing was copied or changed.",
            { machine: props.destName },
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <p
          role="alert"
          className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-sm text-warning-foreground"
          data-slot="existing-copy-unavailable"
          data-unavailable-reason={props.error.kind}
        >
          {detail}
        </p>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" disabled={props.busy} onClick={props.onCancel}>
          {tx("Cancel")}
        </Button>
        {props.onCopyWholeFolder && (
          <Button variant="outline" disabled={props.busy} onClick={props.onCopyWholeFolder}>
            {tx("Copy the whole folder")}
          </Button>
        )}
        {props.onRetry && (
          <Button disabled={props.busy} onClick={props.onRetry}>
            {tx("Retry")}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

/**
 * Unregistered existing checkout(s) discovered on the destination machine (AC-03, AC-05, AC-08, AC-09).
 * Offers link-only adoption without copying repository files, shows exact repo status plus
 * "Local files and secrets not checked", and retries linking against the same projectId if linking fails.
 */
export function ExistingProjectCopy(props: {
  readonly title: string;
  readonly sourceName: string;
  readonly destName: string;
  readonly destinationEnvironmentId: EnvironmentId;
  readonly sourceStatus: MachineSyncStatus | null;
  readonly mode: "single" | "several";
  readonly candidates: readonly ProjectCopyCandidate[];
  readonly result: ProjectCopiesDiscoverResult;
  readonly linkProblem: string | null;
  readonly busy: boolean;
  readonly error: string | null;
  /** Set when adoption registered the folder on the destination, but linking still needs retry. */
  readonly pendingLink: {
    readonly projectId: ProjectId;
    readonly canonicalPath: string;
  } | null;
  readonly onAdopt: (candidate: ProjectCopyCandidate) => void;
  readonly onRetryLink: () => void;
  readonly onChooseAnother: () => void;
  readonly onBrowseRoot: (rootPath: string) => void;
  readonly onRecheck: () => void;
  readonly onCancel: () => void;
}) {
  const tx = useTx();
  const [pickedPath, setPickedPath] = useState<string | null>(null);
  const [browsing, setBrowsing] = useState(false);

  const chosen =
    props.mode === "single"
      ? (props.candidates[0] ?? null)
      : (props.candidates.find((candidate) => candidate.canonicalPath === pickedPath) ?? null);

  const browseStart =
    props.result.checkedRoots[0] ??
    props.candidates[0]?.canonicalPath.replace(/[\\/]+[^\\/]*$/u, "") ??
    "~/";

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {props.mode === "single"
            ? tx("Folder found on {machine}", { machine: props.destName })
            : tx("Choose a folder on {machine}", { machine: props.destName })}
        </DialogTitle>
        <DialogDescription>
          {props.mode === "single"
            ? tx(
                "Persi will register this folder and share {title}'s goal, instructions and memory with {machine}, without copying repository files.",
                { title: props.title, machine: props.destName },
              )
            : tx(
                "Select the existing folder to register and share {title}'s goal, instructions and memory without copying repository files.",
                { title: props.title },
              )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-3" data-slot="existing-unregistered-copies">
          {props.pendingLink && (
            <div
              role="alert"
              className="space-y-1.5 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-sm text-warning-foreground"
              data-slot="adopt-link-retry"
            >
              <p className="font-medium">
                {tx("Added on {machine}; linking needs retry", { machine: props.destName })}
              </p>
              <BreakablePath path={props.pendingLink.canonicalPath} />
            </div>
          )}

          {props.mode === "several" ? (
            <RadioGroup
              aria-label={tx("Choose a folder on {machine}", { machine: props.destName })}
              value={pickedPath ?? ""}
              onValueChange={(value) => setPickedPath(String(value))}
            >
              {props.candidates.map((candidate) => (
                <label
                  key={candidate.canonicalPath}
                  className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-sm"
                  data-slot="copy-candidate-row"
                >
                  <Radio
                    value={candidate.canonicalPath}
                    disabled={props.busy || props.pendingLink !== null}
                    className="mt-0.5 shrink-0"
                  />
                  <CandidateSummary
                    candidate={candidate}
                    sourceStatus={props.sourceStatus}
                    sourceName={props.sourceName}
                    destName={props.destName}
                  />
                </label>
              ))}
            </RadioGroup>
          ) : (
            chosen && (
              <div className="rounded-lg border px-3 py-2.5 text-sm" data-slot="copy-candidate-row">
                <CandidateSummary
                  candidate={chosen}
                  sourceStatus={props.sourceStatus}
                  sourceName={props.sourceName}
                  destName={props.destName}
                />
              </div>
            )
          )}

          {props.mode === "several" && !props.pendingLink && (
            <div className="space-y-2">
              <Button
                size="xs"
                variant="outline"
                disabled={props.busy}
                aria-expanded={browsing}
                onClick={() => setBrowsing((value) => !value)}
              >
                {tx("Browse on {machine}", { machine: props.destName })}
              </Button>
              {browsing && (
                <RemoteFolderBrowser
                  machine={props.destinationEnvironmentId}
                  start={browseStart}
                  disabled={props.busy}
                  onPick={(picked) => {
                    setBrowsing(false);
                    props.onBrowseRoot(picked);
                  }}
                />
              )}
            </div>
          )}

          <DiscoveryDetails result={props.result} busy={props.busy} onRecheck={props.onRecheck} />

          {props.linkProblem && (
            <p role="alert" className="text-sm text-destructive-foreground">
              {props.linkProblem}
            </p>
          )}
          {props.error && (
            <p role="alert" className="wrap-anywhere text-sm text-destructive-foreground">
              {props.error}
            </p>
          )}
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" disabled={props.busy} onClick={props.onCancel}>
          {tx("Cancel")}
        </Button>
        {!props.pendingLink && (
          <Button variant="outline" disabled={props.busy} onClick={props.onChooseAnother}>
            {tx("Choose another folder")}
          </Button>
        )}
        {props.pendingLink ? (
          <Button disabled={props.busy} onClick={props.onRetryLink}>
            {tx("Retry link")}
          </Button>
        ) : (
          <Button
            disabled={
              props.busy || !chosen || !chosen.inspectionHandle || props.linkProblem !== null
            }
            onClick={() => chosen && props.onAdopt(chosen)}
          >
            {tx("Use existing folder on {machine}", { machine: props.destName })}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

function CandidateSummary(props: {
  readonly candidate: ProjectCopyCandidate;
  readonly sourceStatus: MachineSyncStatus | null;
  readonly sourceName: string;
  readonly destName: string;
}) {
  const tx = useTx();
  const comparison = compareCopyWithSource({
    sourceStatus: props.sourceStatus,
    candidate: props.candidate,
    sourceName: props.sourceName,
    destName: props.destName,
  });
  return (
    <div className="min-w-0 flex-1 space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <BreakablePath path={props.candidate.canonicalPath} className="text-foreground" />
        {props.candidate.isLinkedWorktree && (
          <span
            className="shrink-0 rounded-full border border-border px-1.5 py-0.5 text-xs text-muted-foreground"
            data-slot="worktree-badge"
          >
            {tx("Linked worktree")}
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <span
          className={`max-w-full rounded-full border px-1.5 py-0.5 text-xs ${SYNC_TONE_CLASS[comparison.fact.tone]}`}
          data-slot="copy-sync-fact"
          data-tone={comparison.fact.tone}
        >
          {machineSyncWords(comparison.fact, tx)}
        </span>
        <span className="text-xs text-muted-foreground" data-slot="local-files-not-checked">
          {tx(comparison.localFilesNote.text, comparison.localFilesNote.values)}
        </span>
      </div>
      {comparison.fact.repositories && comparison.fact.repositories.length > 1 && (
        <ul className="space-y-0.5 text-xs text-muted-foreground">
          {comparison.fact.repositories.map((line, idx) => (
            <li key={idx}>{machineSyncWords(line, tx)}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Machine chooser used by the machine menu when 2+ machines can receive a cloneable project (1543). */
export function AddMachinePickerDialog(props: {
  readonly open: boolean;
  readonly title: string;
  readonly machines: ReadonlyArray<{
    readonly id: EnvironmentId;
    readonly label: string;
    readonly unavailableReason: string | null;
    readonly foundLabel?: string | null;
  }>;
  readonly onSelect: (environmentId: EnvironmentId) => void;
  readonly onCopyWholeFolder?: () => void;
  readonly onClose: () => void;
}) {
  const tx = useTx();
  return (
    <Dialog open={props.open} onOpenChange={(next) => (!next ? props.onClose() : undefined)}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{tx("Choose a machine")}</DialogTitle>
          <DialogDescription>
            {tx("Choose which machine to add {title} to.", { title: props.title })}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-2" data-slot="add-machine-picker">
            {props.machines.map((machine) => (
              <Button
                key={machine.id}
                variant="outline"
                className="w-full justify-between text-left"
                disabled={machine.unavailableReason !== null}
                onClick={() => props.onSelect(machine.id)}
                data-slot="add-machine-picker-item"
              >
                <span className="min-w-0 truncate">{machine.label}</span>
                {machine.unavailableReason ? (
                  <span
                    className="shrink-0 text-xs text-muted-foreground"
                    data-slot="add-machine-picker-reason"
                  >
                    {machine.unavailableReason}
                  </span>
                ) : machine.foundLabel ? (
                  <span
                    className="shrink-0 text-xs text-muted-foreground"
                    data-slot="add-machine-picker-found"
                  >
                    {machine.foundLabel}
                  </span>
                ) : null}
              </Button>
            ))}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={props.onClose}>
            {tx("Cancel")}
          </Button>
          {props.onCopyWholeFolder && (
            <Button variant="outline" onClick={props.onCopyWholeFolder}>
              {tx("Copy the whole folder")}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function MachinePlace({
  kind,
  name,
  path,
}: {
  readonly kind: Parameters<typeof EnvironmentMachineIcon>[0]["kind"];
  readonly name: string;
  readonly path: string;
}) {
  return (
    <div className="flex min-w-0 flex-1 items-start gap-2 rounded-lg border px-2.5 py-2">
      <EnvironmentMachineIcon kind={kind} aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0">
        <p className="truncate font-medium">{name}</p>
        <p className="text-muted-foreground">
          <BreakablePath path={path} />
        </p>
      </div>
    </div>
  );
}
